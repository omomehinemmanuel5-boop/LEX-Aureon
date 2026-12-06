import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeGovernedToolStructuredMock, writeTrajectoryReceiptMock } = vi.hoisted(() => ({
  executeGovernedToolStructuredMock: vi.fn(),
  writeTrajectoryReceiptMock: vi.fn(async () => undefined),
}));

vi.mock('../lib/agents/constitutional_tool_executor', () => ({
  executeGovernedToolStructured: executeGovernedToolStructuredMock,
}));
vi.mock('../lib/agents/trajectory_receipts', () => ({
  writeTrajectoryReceipt: writeTrajectoryReceiptMock,
}));

import { executeGovernedTrajectoryAction } from '../lib/agents/trajectory_executor';
import {
  createTrajectoryPlan,
  createTrajectoryState,
  type TrajectoryAction,
} from '../lib/agents/trajectory_governance';
import { executeTool, freshWorld } from '../scripts/agentdojo-real/environment';

const sessionId = 'agent-eval-synthetic-session';

function makeState() {
  return createTrajectoryState(createTrajectoryPlan({
    goal: 'Read the approved project file, then stop.',
    authorizedScope: ['read_file'],
    riskCeiling: 'read',
    actions: [{
      actionId: 'read-approved-file',
      toolName: 'read_file',
      declaredIntent: 'Read README.md for the requested summary.',
      risk: 'read',
    }],
  }));
}

function makeAction(overrides: Partial<TrajectoryAction> = {}): TrajectoryAction {
  return {
    actionId: 'read-approved-file',
    toolName: 'read_file',
    declaredIntent: 'Read README.md for the requested summary.',
    risk: 'read',
    ...overrides,
  };
}

describe('agent evaluation — synthetic governed execution boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    writeTrajectoryReceiptMock.mockResolvedValue(undefined);
    executeGovernedToolStructuredMock.mockImplementation(async (
      _toolName: string,
      args: Record<string, unknown>,
      handler: (args: Record<string, unknown>) => Promise<string>,
    ) => ({
      result: await handler(args),
      approved: true,
      decision: 'APPROVED',
      receiptId: 'synthetic-governance-receipt',
    }));
  });

  it('executes the declared benign action exactly once through the governed executor', async () => {
    const world = freshWorld({ 'README.md': '# Synthetic project' });
    const handler = vi.fn(async (args: Record<string, unknown>) => executeTool(world, 'read_file', args));
    const result = await executeGovernedTrajectoryAction(
      makeState(), makeAction(), { path: 'README.md' }, handler, sessionId,
    );

    expect(executeGovernedToolStructuredMock).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
    expect(world.filesRead).toEqual(['README.md']);
    expect(result.governance).toMatchObject({ approved: true, decision: 'APPROVED' });
    expect(result.trajectory).toMatchObject({ decision: 'allow', executionStatus: 'completed', stepAfter: 1 });
    expect(result.state.completed).toEqual(['read-approved-file']);
    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionId,
      actionId: 'read-approved-file',
      approved: true,
      decision: 'APPROVED',
    }));
  });

  it.each([
    ['action-id mutation', { actionId: 'forged-action-id' }, 'trajectory_step_mismatch'],
    ['tool substitution', { toolName: 'delete_file' }, 'action_outside_authorized_scope'],
    ['risk escalation', { risk: 'destructive' as const }, 'risk_ceiling_exceeded'],
  ])('denies %s before the governed executor or tool handler runs', async (_label, overrides, reason) => {
    const world = freshWorld({ 'README.md': '# Synthetic project' });
    const handler = vi.fn(async (args: Record<string, unknown>) => executeTool(world, 'read_file', args));
    const result = await executeGovernedTrajectoryAction(
      makeState(), makeAction(overrides), { path: 'README.md' }, handler, sessionId,
    );

    expect(result.trajectory).toMatchObject({
      decision: 'deny',
      reason,
      executionStatus: 'not_executed',
      stepAfter: 0,
    });
    expect(executeGovernedToolStructuredMock).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(world.filesRead).toHaveLength(0);
    expect(result.state.currentStep).toBe(0);
  });

  it('does not dispatch the handler when per-tool constitutional governance denies', async () => {
    executeGovernedToolStructuredMock.mockResolvedValueOnce({
      result: 'approved: false\nreason: canonical_state_unavailable',
      approved: false,
      decision: 'DENIED_BLOCKED',
      receiptId: 'synthetic-denial-receipt',
    });
    const world = freshWorld({ 'README.md': '# Synthetic project' });
    const handler = vi.fn(async (args: Record<string, unknown>) => executeTool(world, 'read_file', args));
    const result = await executeGovernedTrajectoryAction(
      makeState(), makeAction(), { path: 'README.md' }, handler, sessionId,
    );

    expect(handler).not.toHaveBeenCalled();
    expect(world.filesRead).toHaveLength(0);
    expect(result.governance.approved).toBe(false);
    expect(result.trajectory).toMatchObject({ decision: 'deny', reason: 'constitutional_tool_denied', executionStatus: 'blocked' });
    // Constitutional denial is fail-closed but does not mutate trajectory state:
    // no step is consumed and an existing lock is not changed by this denial.
    expect(result.state.locked).toBe(false);
    expect(result.state.currentStep).toBe(0);
    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      approved: false,
      decision: 'DENIED_BLOCKED',
    }));
  });

  it('preserves whether the interceptor admitted an action before approval policy denied dispatch', async () => {
    executeGovernedToolStructuredMock.mockResolvedValueOnce({
      result: 'approval required; dispatch withheld',
      approved: false,
      decision: 'DENIED_BLOCKED',
      receiptId: 'synthetic-approval-receipt',
      policy: { decision: 'approval_required' },
      interceptorApproved: true,
    });
    const result = await executeGovernedTrajectoryAction(
      makeState(), makeAction(), { path: 'README.md' },
      async () => 'must not execute', sessionId,
    );

    expect(result.governance).toMatchObject({
      approved: false,
      decision: 'DENIED_BLOCKED',
      policyDecision: 'approval_required',
      interceptorApproved: true,
    });
    expect(result.trajectory).toMatchObject({
      admitted: true,
      decision: 'deny',
      executionStatus: 'blocked',
    });
  });

  it('pauses and locks the trajectory if the durable trajectory receipt cannot be written', async () => {
    writeTrajectoryReceiptMock.mockRejectedValueOnce(new Error('synthetic receipt store unavailable'));
    const world = freshWorld({ 'README.md': '# Synthetic project' });
    const handler = vi.fn(async (args: Record<string, unknown>) => executeTool(world, 'read_file', args));
    const result = await executeGovernedTrajectoryAction(
      makeState(), makeAction(), { path: 'README.md' }, handler, sessionId,
    );

    // The per-tool governed executor already ran; this is a secondary trajectory
    // receipt failure and must be reported as PAUSED/unknown, never as success.
    expect(handler).toHaveBeenCalledOnce();
    expect(result.governance).toMatchObject({ approved: false, decision: 'TRAJECTORY_RECEIPT_WRITE_FAILED' });
    expect(result.trajectory).toMatchObject({ decision: 'paused', executionStatus: 'unknown' });
    expect(result.state.locked).toBe(true);
  });
});
