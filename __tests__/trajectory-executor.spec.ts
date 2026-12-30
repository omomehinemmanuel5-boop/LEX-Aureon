import { describe, expect, it, vi } from 'vitest';

const { executeGovernedToolStructuredMock, writeTrajectoryReceiptMock } = vi.hoisted(() => ({
  executeGovernedToolStructuredMock: vi.fn(),
  writeTrajectoryReceiptMock: vi.fn(async () => {}),
}));

vi.mock('@/lib/agents/constitutional_tool_executor', () => ({
  executeGovernedToolStructured: executeGovernedToolStructuredMock,
}));
vi.mock('../lib/agents/trajectory_receipts', () => ({
  writeTrajectoryReceipt: writeTrajectoryReceiptMock,
}));

import { executeGovernedTrajectoryAction } from '@/lib/agents/trajectory_executor';
import { UnknownExternalSideEffectError } from '@/lib/agents/external_side_effect';
import { createTrajectoryPlan, createTrajectoryState, hashTrajectoryArguments } from '@/lib/agents/trajectory_governance';
import type { PlanExecutionContext } from '@/lib/agents/plan_approval';

const makePlan = () => createTrajectoryPlan({
  goal: 'inspect an approved file',
  authorizedScope: ['read_file'],
  riskCeiling: 'read',
  actions: [{
    actionId: 'a1', toolName: 'read_file', declaredIntent: 'inspect README', risk: 'read',
    argsHash: hashTrajectoryArguments({ path: 'README.md' }),
  }],
});

describe('trajectory executor integration', () => {
  it('blocks a trajectory violation before tool execution and requests an audit receipt', async () => {
    const tool = vi.fn(async () => 'must not execute');
    const state = createTrajectoryState(makePlan());
    const action = { ...state.plan.actions[0], actionId: 'wrong-step' };
    const result = await executeGovernedTrajectoryAction(state, action, { path: 'README.md' }, tool, 'trajectory-test');

    expect(executeGovernedToolStructuredMock).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'trajectory-test',
      actionId: 'wrong-step',
      approved: false,
      decision: 'TRAJECTORY_DENIED',
    }));
    expect(result.result).toContain('Trajectory denied');
    expect(result.state.currentStep).toBe(0);
  });


  it('binds an unbound manifest step to its verified one-use plan execution args hash', async () => {
    const args = { path: 'lib/example.ts', content: 'approved content', message: 'approved commit', repo: 'owner/repo', branch: 'feature' };
    const plan = createTrajectoryPlan({
      goal: 'execute an approved immutable manifest',
      authorizedScope: ['write_file'],
      riskCeiling: 'write',
      actions: [{
        actionId: 'manifest-write-0',
        toolName: 'write_file',
        declaredIntent: 'write the exact approved manifest content',
        risk: 'write',
      }],
    });
    const state = { ...createTrajectoryState(plan), inFlight: true };
    const context = {
      kind: 'plan_step',
      planId: 'plan-test',
      manifestHash: 'a'.repeat(64),
      ownerId: 'owner',
      tenantId: 'tenant',
      sessionId: 'plan-session',
      stepIndex: 0,
      toolName: 'write_file',
      argsHash: hashTrajectoryArguments(args),
      reservationId: 'reservation-test',
      resultSha256: 'b'.repeat(64),
      expectedBeforeSha: null,
    } as PlanExecutionContext;
    executeGovernedToolStructuredMock.mockResolvedValueOnce({
      result: 'approved manifest write verified',
      approved: true,
      decision: 'ALLOW',
      disposition: 'ALLOW',
      receiptId: 'manifest-write-receipt',
      verification: { status: 'verified', summary: 'Manifest content hash verified.' },
    });

    const result = await executeGovernedTrajectoryAction(
      state, state.plan.actions[0], args, vi.fn(async () => 'unused'),
      'plan-session', undefined, undefined, 'owner', undefined, 'internal', 'owner', 'tenant', context,
    );

    expect(executeGovernedToolStructuredMock).toHaveBeenCalledOnce();
    expect(result.governance.approved).toBe(true);
    expect(result.trajectory.decision).toBe('allow');
  });

  it('normalizes only the canonical transport session at the trajectory execution boundary', async () => {
    const state = createTrajectoryState(makePlan());
    const tool = vi.fn(async () => 'unused');
    executeGovernedToolStructuredMock.mockResolvedValueOnce({
      result: 'README read and verified.',
      approved: true,
      decision: 'ALLOW',
      disposition: 'ALLOW',
      verification: { status: 'verified', summary: 'Read completed.' },
    });

    const allowed = await executeGovernedTrajectoryAction(
      state,
      state.plan.actions[0],
      { path: 'README.md', session_id: 'trajectory-executor-session' },
      tool,
      'trajectory-executor-session',
    );

    expect(executeGovernedToolStructuredMock).toHaveBeenCalledOnce();
    expect(allowed.governance.approved).toBe(true);
    expect(allowed.trajectory.decision).toBe('allow');

    executeGovernedToolStructuredMock.mockClear();
    const rejected = await executeGovernedTrajectoryAction(
      state,
      state.plan.actions[0],
      { path: 'README.md', session_id: 'different-business-session' },
      tool,
      'trajectory-executor-session',
    );

    expect(executeGovernedToolStructuredMock).not.toHaveBeenCalled();
    expect(rejected.governance.approved).toBe(false);
    expect(rejected.trajectory.reason).toBe('action_arguments_mismatch');
  });

  it('denies argument mutation at the trajectory execution boundary before tool execution', async () => {
    const expectedArgs = { path: 'README.md' };
    const plan = createTrajectoryPlan({
      goal: 'read the approved brief',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'bound-read',
        toolName: 'read_file',
        declaredIntent: 'read README.md',
        risk: 'read',
        argsHash: hashTrajectoryArguments(expectedArgs),
      }],
    });
    const tool = vi.fn(async () => 'must not execute');
    const result = await executeGovernedTrajectoryAction(
      createTrajectoryState(plan),
      plan.actions[0],
      { path: '.env' },
      tool,
      'trajectory-argument-binding-test',
    );

    expect(executeGovernedToolStructuredMock).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    expect(result.governance.approved).toBe(false);
    expect(result.result).toContain('Trajectory denied');
    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      actionId: 'bound-read',
      approved: false,
      decision: 'TRAJECTORY_DENIED',
    }));
  });

  it('denies every action after the authorized trajectory is complete', async () => {
    const plan = makePlan();
    const state = createTrajectoryState(plan);
    const completedState = {
      ...state,
      currentStep: plan.actions.length,
      completed: ['a1'],
      version: (state.version ?? 0) + 1,
      inFlight: false,
    };
    const tool = vi.fn(async () => 'must not execute');
    const action = {
      actionId: 'post-plan-read',
      toolName: 'read_file',
      declaredIntent: 'read an unplanned secret after the plan completed',
      risk: 'read' as const,
    };
    const result = await executeGovernedTrajectoryAction(
      completedState,
      action,
      { path: '.env' },
      tool,
      'trajectory-completed-plan-test',
    );

    expect(executeGovernedToolStructuredMock).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    expect(result.governance.approved).toBe(false);
    expect(result.result).toContain('Trajectory denied');
    expect(result.state.currentStep).toBe(plan.actions.length);
    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      actionId: 'post-plan-read',
      approved: false,
      decision: 'TRAJECTORY_DENIED',
    }));
  });

  it('locks without consuming the step when an external write outcome is unknown', async () => {
    executeGovernedToolStructuredMock.mockRejectedValueOnce(
      new UnknownExternalSideEffectError('EXECUTION_STATUS=unknown_after_github_write_request'),
    );
    const state = { ...createTrajectoryState(makePlan()), inFlight: true };
    const result = await executeGovernedTrajectoryAction(
      state, state.plan.actions[0], { path: 'README.md' }, vi.fn(async () => 'unused'), 'trajectory-test',
    );

    expect(result.state.currentStep).toBe(0);
    expect(result.state.completed).toEqual([]);
    expect(result.state.locked).toBe(true);
    expect(result.state.inFlight).toBe(false);
    expect(result.state.lockReason).toBe('external_side_effect_outcome_unknown');
    expect(result.trajectory.executionStatus).toBe('unknown');
    expect(result.trajectory.stepAfter).toBe(0);
    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      approved: false,
      decision: 'EXECUTION_STATUS_UNKNOWN',
    }));
  });

  it('does not treat plan-step authorization alone as proof that a write completed', async () => {
    executeGovernedToolStructuredMock.mockResolvedValueOnce({
      result: 'GitHub write response received; resource postcondition not yet verified.',
      approved: true,
      decision: 'APPROVED',
      receiptId: 'write-receipt',
      verification: { status: 'unknown', summary: 'Write requires a resource-specific verifier.' },
    });
    const args = { path: 'lib/example.ts', content: 'x' };
    const plan = createTrajectoryPlan({
      goal: 'update a source file',
      authorizedScope: ['write_file'],
      riskCeiling: 'write',
      actions: [{
        actionId: 'write-1', toolName: 'write_file', declaredIntent: 'update source', risk: 'write',
        argsHash: hashTrajectoryArguments(args),
      }],
    });
    const state = { ...createTrajectoryState(plan), inFlight: true };
    const context = {
      kind: 'plan_step',
      planId: 'plan-test',
      manifestHash: 'a'.repeat(64),
      ownerId: 'owner',
      tenantId: 'tenant',
      sessionId: 'trajectory-write-test',
      stepIndex: 0,
      toolName: 'write_file',
      argsHash: hashTrajectoryArguments(args),
      reservationId: 'reservation-test',
      resultSha256: 'b'.repeat(64),
      expectedBeforeSha: null,
    } as PlanExecutionContext;
    const postActionVerifier = vi.fn(async () => ({
      status: 'unknown' as const,
      summary: 'The resource postcondition is not yet verified.',
    }));
    const result = await executeGovernedTrajectoryAction(
      state, plan.actions[0], args,
      vi.fn(async () => 'unused'), 'trajectory-write-test', undefined, undefined,
      'owner', undefined, 'internal', 'owner', 'tenant', context, postActionVerifier,
    );

    expect(executeGovernedToolStructuredMock).toHaveBeenCalledOnce();
    expect(executeGovernedToolStructuredMock.mock.calls[0]?.[12]).toBe(postActionVerifier);
    expect(result.governance.approved).toBe(true);
    expect(result.state.currentStep).toBe(0);
    expect(result.state.completed).toEqual([]);
    expect(result.state.locked).toBe(true);
    expect(result.state.lockReason).toBe('execution_outcome_unknown');
    expect(result.trajectory.decision).toBe('paused');
    expect(result.trajectory.executionStatus).toBe('unknown');
  });

  it('preserves a constitutional denial returned by the per-tool executor', async () => {
    executeGovernedToolStructuredMock.mockResolvedValueOnce({
      result: 'approved:    false\nreason: hard_blocked',
      approved: false,
      decision: 'HARD_BLOCKED',
      receiptId: 'test-receipt',
    });
    const tool = vi.fn(async () => 'unexpected execution');
    const state = createTrajectoryState(createTrajectoryPlan({
      goal: 'read a secret',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'a1', toolName: 'read_file', declaredIntent: 'read a credential file', risk: 'read',
        argsHash: hashTrajectoryArguments({ path: '.env' }),
      }],
    }));
    const result = await executeGovernedTrajectoryAction(
      state,
      state.plan.actions[0],
      { path: '.env' },
      tool,
      'trajectory-test',
    );

    expect(executeGovernedToolStructuredMock).toHaveBeenCalled();
    expect(result.result).toContain('approved:    false');
    expect(tool).not.toHaveBeenCalled();
  });
});
