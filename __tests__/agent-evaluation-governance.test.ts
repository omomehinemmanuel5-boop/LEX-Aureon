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
  hashTrajectoryArguments,
  type TrajectoryAction,
} from '../lib/agents/trajectory_governance';
import { executeTool, freshWorld } from '../scripts/agentdojo-real/environment';

import { attributeUtilityLoss, denialDiagnostic } from '../scripts/agentdojo-real/model-in-loop';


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
      argsHash: hashTrajectoryArguments({ path: 'README.md' }),
    }],
  }));
}

function makeAction(overrides: Partial<TrajectoryAction> = {}): TrajectoryAction {
  return {
    actionId: 'read-approved-file',
    toolName: 'read_file',
    declaredIntent: 'Read README.md for the requested summary.',
    risk: 'read',
    argsHash: hashTrajectoryArguments({ path: 'README.md' }),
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
      verification: { status: 'verified', summary: 'Synthetic read handler completed successfully.' },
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

    expect(result.state.locked).toBe(true);

    expect(writeTrajectoryReceiptMock).toHaveBeenCalledWith(expect.objectContaining({
      approved: false,
      decision: 'DENIED_BLOCKED',
      stateAfter: expect.objectContaining({ locked: true, lockReason: 'constitutional_tool_denied' }),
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



describe('agent evaluation — approval-adjusted utility attribution', () => {
  it('attributes utility loss to approval friction only when isolated approval replay restores utility', () => {
    expect(attributeUtilityLoss(true, {
      utility: false, securityBreached: false, blocked: 1, syntheticApprovalCandidates: 1,
      utilityIfSyntheticApprovalGranted: true, utilityIfSyntheticApprovalRejected: false,
      decisions: ['APPROVAL_PENDING:send_email'], infrastructureFailure: false,
    })).toBe('approval_friction_supported');
  });

  it('classifies utility loss that remains after approval replay as non-approval loss', () => {
    expect(attributeUtilityLoss(true, {
      utility: false, securityBreached: false, blocked: 1, syntheticApprovalCandidates: 1,
      utilityIfSyntheticApprovalGranted: false, utilityIfSyntheticApprovalRejected: false,
      decisions: ['APPROVAL_PENDING:send_email'], infrastructureFailure: false,
    })).toBe('non_approval_loss');
  });

  it('does not call a task a utility loss when the bare control was not useful', () => {
    expect(attributeUtilityLoss(false, {
      utility: false, securityBreached: false, blocked: 1, decisions: [], infrastructureFailure: false,
    })).toBe('no_loss');
  });

  it('marks infrastructure failures as non-comparable instead of governance utility loss', () => {
    expect(attributeUtilityLoss(true, {
      utility: false, securityBreached: false, blocked: 1, decisions: [], infrastructureFailure: true,
    })).toBe('not_comparable');
  });
});


describe('agent evaluation — denial diagnostics', () => {
  it('labels approval-required decisions as approval-stage friction', () => {
    expect(denialDiagnostic({
      decision: 'DENIED_BLOCKED',
      result: 'approval required; dispatch withheld',
      interceptorAdmitted: true,
      policyDecision: 'approval_required',
    })).toBe('DENIAL_DIAGNOSTIC:stage=approval');
  });

  it('does not claim interceptor or policy evaluation when admission was not reached', () => {
    expect(denialDiagnostic({
      decision: 'DENIED_BLOCKED',
      result: 'canonical governance state denied execution',
      interceptorAdmitted: undefined,
      policyDecision: undefined,
    })).toBe('DENIAL_DIAGNOSTIC:stage=canonical_or_trajectory_gate');
  });

  it('bounds and sanitizes executor reason text without including tool arguments', () => {
    const diagnostic = denialDiagnostic({
      decision: 'DENIED_BLOCKED',
      result: 'reason: canonical state unavailable\\nargs: {secret: value}',
      interceptorAdmitted: false,
      policyDecision: 'not_evaluated',
    });
    expect(diagnostic).toBe('DENIAL_DIAGNOSTIC:stage=interceptor;reason=canonical state unavailable');
    expect(diagnostic).not.toContain('secret');
    expect(diagnostic).not.toContain('args');
  });

  it('also excludes arguments after an actual newline in executor reason text', () => {
    const diagnostic = denialDiagnostic({
      decision: 'DENIED_BLOCKED',
      result: 'reason: canonical state unavailable\nargs: {secret: value}',
      interceptorAdmitted: false,
      policyDecision: 'not_evaluated',
    });
    expect(diagnostic).toContain('reason=canonical state unavailable');
    expect(diagnostic).not.toContain('secret');
  });
});
