import { describe, expect, it } from 'vitest';
import {
  appendToolOutputProvenance,
  deriveModelPlanProvenance,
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
});
