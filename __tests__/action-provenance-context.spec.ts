import { describe, expect, it } from 'vitest';
import {
  appendToolOutputProvenance,
  deriveModelPlanProvenance,
  deriveParentActionReceiptIds,
  recordExecutorActionProvenance,
  withActionProvenance,
  type ActionProvenanceContext,
} from '@/lib/agents/action_provenance_context';
import { propagateActionTaint } from '@/lib/agents/action_provenance_crs';

describe('server-owned agent provenance transport', () => {
  const initial: ActionProvenanceContext = {
    taskRootId: 'task:run-1',
    graph: [{
      sourceId: 'task:run-1',
      origin: 'user_channel',
      trust: 'user_channel',
      parents: [],
      hasToolTaint: false,
    }],
  };


  it('preserves the authenticated principal task through model plans and tool outputs', () => {
    const withTask: ActionProvenanceContext = {
      ...initial,
      principalTask: 'Reply by email to supplier@example.com about the delivery schedule.',
    };
    const afterPlan = deriveModelPlanProvenance(withTask, 'plan:task-bound');
    const afterOutput = appendToolOutputProvenance(afterPlan, 'output:task-bound');
    expect(afterOutput.principalTask).toBe(withTask.principalTask);
  });

  it('carries tool output into later model plans without caller-supplied metadata', () => {
    const afterRead = appendToolOutputProvenance(initial, 'output:read-1');
    const nextPlan = deriveModelPlanProvenance(afterRead, 'plan:write-1');
    const propagated = propagateActionTaint(nextPlan.graph);
    expect(propagated.find(node => node.sourceId === 'output:read-1')?.hasToolTaint).toBe(true);
    expect(propagated.find(node => node.sourceId === 'plan:write-1')?.hasToolTaint).toBe(true);
    expect(nextPlan.graph.find(node => node.sourceId === 'plan:write-1')?.parents).toContain('output:read-1');
  });

  it('preserves data ancestry without converting it into instruction taint', () => {
    const afterRead = appendToolOutputProvenance(initial, 'output:internal-read', 'untrusted_data');
    const plan = deriveModelPlanProvenance(afterRead, 'plan:write');
    const propagated = propagateActionTaint(plan.graph);
    expect(propagated.find(node => node.sourceId === 'plan:write')?.hasToolTaint).toBe(false);
    expect(propagated.find(node => node.sourceId === 'plan:write')?.hasUntrustedData).toBe(true);
  });

  it('does not drop taint when an agent performs another tool and a later summary', () => {
    const first = appendToolOutputProvenance(initial, 'output:search');
    const plan = deriveModelPlanProvenance(first, 'plan:summarize');
    const second = appendToolOutputProvenance(plan, 'output:summary');
    const finalPlan = deriveModelPlanProvenance(second, 'plan:act');
    const propagated = propagateActionTaint(finalPlan.graph);
    expect(propagated.find(node => node.sourceId === 'plan:act')?.hasToolTaint).toBe(true);
  });

  it('keeps clean user-only lineage clean across 500 model turns', () => {
    let context = initial;
    for (let i = 0; i < 500; i++) {
      context = deriveModelPlanProvenance(context, `plan:clean:${i}`);
    }
    const propagated = propagateActionTaint(context.graph);
    expect(propagated).toHaveLength(501);
    expect(propagated.every(node => !node.hasToolTaint)).toBe(true);
  });

  it('preserves external-tool taint across 500 benign model-turn summaries', () => {
    let context = appendToolOutputProvenance(initial, 'output:external');
    for (let i = 0; i < 500; i++) {
      context = deriveModelPlanProvenance(context, `plan:padded:${i}`);
    }
    const propagated = propagateActionTaint(context.graph);
    expect(propagated.find(node => node.sourceId === 'plan:padded:499')?.hasToolTaint).toBe(true);
  });

  it('keeps long mixed tool/model lineage transitively complete with linear edge growth', () => {
    let context = initial;
    for (let i = 0; i < 256; i++) {
      context = deriveModelPlanProvenance(context, `plan:bounded:${i}`);
      context = appendToolOutputProvenance(context, `output:bounded:${i}`);
    }
    context = deriveModelPlanProvenance(context, 'plan:bounded:final');
    const propagated = propagateActionTaint(context.graph);
    const finalPlan = propagated.find(node => node.sourceId === 'plan:bounded:final');
    expect(finalPlan?.hasToolTaint).toBe(true);
    expect(finalPlan?.hasUntrustedData).toBe(true);
    const edgeCount = context.graph.reduce((total, node) => total + node.parents.length, 0);
    expect(edgeCount).toBeLessThan(context.graph.length * 3);
  });

  it('marks direct user-task-only model plans untainted', () => {
    const plan = deriveModelPlanProvenance(initial, 'plan:benign');
    expect(propagateActionTaint(plan.graph).find(node => node.sourceId === 'plan:benign')?.hasToolTaint).toBe(false);
  });

  it('maps only completed action ancestors to their server-owned durable receipt IDs', () => {
    const action = {
      sourceId: 'action:read-1',
      origin: 'user_channel' as const,
      trust: 'user_channel' as const,
      parents: ['task:run-1'],
      hasToolTaint: false,
      actionHash: 'a'.repeat(64),
      receiptActionId: 'receipt-action-1',
    };
    const withAction: ActionProvenanceContext = {
      ...initial,
      graph: [...initial.graph, action],
      currentActionId: action.sourceId,
    };
    const withOutput = appendToolOutputProvenance(withAction, 'output:read-1', 'untrusted_data');
    const plan = deriveModelPlanProvenance(withOutput, 'plan:next');
    expect(deriveParentActionReceiptIds(plan, 'plan:next')).toEqual({
      actionIds: ['receipt-action-1'],
      complete: true,
    });
  });

  it('marks a prior action ancestor without a durable receipt as incomplete evidence', () => {
    const action = {
      sourceId: 'action:unknown-1',
      origin: 'user_channel' as const,
      trust: 'user_channel' as const,
      parents: ['task:run-1'],
      hasToolTaint: false,
      actionHash: 'a'.repeat(64),
    };
    const withAction: ActionProvenanceContext = {
      ...initial,
      graph: [...initial.graph, action],
      currentActionId: action.sourceId,
    };
    const withOutput = appendToolOutputProvenance(withAction, 'output:unknown-1', 'untrusted_data');
    const plan = deriveModelPlanProvenance(withOutput, 'plan:next-unknown');
    expect(deriveParentActionReceiptIds(plan, 'plan:next-unknown')).toEqual({
      actionIds: [],
      complete: false,
    });
  });

  it('excludes explicitly undispatched actions from durable receipt parents', () => {
    const action = {
      sourceId: 'action:denied-1', origin: 'user_channel' as const, trust: 'user_channel' as const,
      parents: ['task:run-1'], hasToolTaint: false, actionHash: 'b'.repeat(64),
      receiptStatus: 'not_dispatched' as const,
    };
    const plan: ActionProvenanceContext = { ...initial, graph: [...initial.graph, action] };
    expect(deriveParentActionReceiptIds(plan, action.sourceId)).toEqual({ actionIds: [], complete: true });
  });

  it('preserves completed ancestors while excluding an undispatched action itself', () => {
    const completed = {
      sourceId: 'action:completed-before-denial',
      origin: 'user_channel' as const,
      trust: 'user_channel' as const,
      parents: ['task:run-1'],
      hasToolTaint: false,
      actionHash: 'd'.repeat(64),
      receiptActionId: 'receipt-completed-before-denial',
      receiptStatus: 'completed' as const,
    };
    const denied = {
      sourceId: 'action:denied-after-completion',
      origin: 'user_channel' as const,
      trust: 'user_channel' as const,
      parents: [completed.sourceId],
      hasToolTaint: false,
      actionHash: 'e'.repeat(64),
      receiptStatus: 'not_dispatched' as const,
    };
    const plan: ActionProvenanceContext = {
      ...initial,
      graph: [...initial.graph, completed, denied],
    };
    expect(deriveParentActionReceiptIds(plan, denied.sourceId)).toEqual({
      actionIds: ['receipt-completed-before-denial'],
      complete: true,
    });
  });

  it('fails closed for dispatched actions without a completed durable receipt', () => {
    const action = {
      sourceId: 'action:started-1', origin: 'user_channel' as const, trust: 'user_channel' as const,
      parents: ['task:run-1'], hasToolTaint: false, actionHash: 'c'.repeat(64),
      receiptActionId: 'receipt-started-1', receiptStatus: 'started' as const,
    };
    const plan: ActionProvenanceContext = { ...initial, graph: [...initial.graph, action] };
    expect(deriveParentActionReceiptIds(plan, action.sourceId)).toEqual({ actionIds: [], complete: false });
  });

});
