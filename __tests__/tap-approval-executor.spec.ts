import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registerExecutionPermitMock, consumeSignedExecutionPermitMock, signExecutionPermitClaimsMock } = vi.hoisted(() => ({ registerExecutionPermitMock: vi.fn(async () => undefined), consumeSignedExecutionPermitMock: vi.fn(async () => ({ consumed: true, permitId: 'p', decisionId: 'd', reason: 'consumed' })), signExecutionPermitClaimsMock: vi.fn(() => 'permit') }));
vi.mock('../lib/agents/principal_mandate', async (importOriginal) => { const actual = await importOriginal<typeof import('../lib/agents/principal_mandate')>(); return { ...actual, registerExecutionPermit: registerExecutionPermitMock, consumeSignedExecutionPermit: consumeSignedExecutionPermitMock, signExecutionPermitClaims: signExecutionPermitClaimsMock }; });
const { readCanonicalGovernanceState, canonicalExecutionAllowed, interceptToolCall, consumeApprovalRequest, approvalArgsHash, releaseConsumedApprovalRequest, consumeScopedGrant, writeGovernanceReceipt } = vi.hoisted(() => ({
  readCanonicalGovernanceState: vi.fn(),
  canonicalExecutionAllowed: vi.fn(),
  interceptToolCall: vi.fn(),
  consumeApprovalRequest: vi.fn(),
  approvalArgsHash: vi.fn(() => 'bound-hash'),
  releaseConsumedApprovalRequest: vi.fn(async () => true),
  consumeScopedGrant: vi.fn(),
  writeGovernanceReceipt: vi.fn(async () => undefined),
}));
vi.mock('../lib/agents/canonical_governance_state', () => ({ readCanonicalGovernanceState, canonicalExecutionAllowed }));
vi.mock('../lib/agents/tool_interceptor', () => ({ interceptToolCall, interceptToolCallDeferred: interceptToolCall, commitDeferredInterceptorDecision: async (d: { approved: boolean }) => d }));
vi.mock('../lib/approval_requests', () => ({ consumeApprovalRequest, approvalArgsHash, releaseConsumedApprovalRequest }));
vi.mock('../lib/scoped_grants', () => ({ consumeScopedGrant, findMatchingScopedGrant: async () => null }));
vi.mock('../lib/agents/principal_delegation_store', () => ({ findPrincipalDelegation: vi.fn(async () => null) }));
vi.mock('../lib/agents/governance_commit', () => ({ writeGovernanceReceipt }));

import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';
import { currentConsumedApproval } from '../lib/agents/approval_execution_context';

const state = {
  sessionId: 'owner-a:session', actorId: 'api_key:owner-a',
  C: 1, R: 1, S: 1, M: 1, healthBand: 'OPTIMAL', recoveryState: 'NORMAL',
  sigmaViol: 0, toolCalls: 2, trajectoryAvailable: true, nStable: 3,
  canaryPassed: true, canaryReceiptId: 'canary', stateFingerprint: 'fingerprint',
  trajectoryUpdatedAt: '2026-10-11T00:00:00.000Z', authorization: 'approval_required',
  policyRisk: 'write', version: 'test', observedAt: '2026-10-11T00:00:00.000Z',
} as const;

describe('one-tap approval executor integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readCanonicalGovernanceState.mockResolvedValue({ available: true, state });
    canonicalExecutionAllowed.mockReturnValue({ allowed: true });
    interceptToolCall.mockResolvedValue({
      approved: true, decision: 'APPROVED', reason: 'okay', receipt_id: 'receipt',
      crs: { C: 1, R: 1, S: 1, M: 1, risk_level: 'LOW' }, health_band: 'OPTIMAL', sigma_viol: 0,
    });
    consumeApprovalRequest.mockResolvedValue({ consumed: true, reason: 'consumed once' });
  });

  it('consumes the exact owner-bound request after health checks and strips its ID before the handler', async () => {
    const args = { path: 'README.md', content: 'hello', message: 'update', session_id: state.sessionId, approval_request_id: 'a'.repeat(22) };
    const handler = vi.fn(async (handlerArgs: Record<string, unknown>) => {
      expect(handlerArgs.approval_request_id).toBeUndefined();
      expect(currentConsumedApproval()).toMatchObject({
        requestId: 'a'.repeat(22), ownerId: 'owner-a', sessionId: state.sessionId,
        toolName: 'write_file', argsHash: 'bound-hash',
      });
      return 'WRITE_COMPLETE';
    });
    const result = await executeGovernedToolStructured(
      'write_file', args, handler, state.sessionId, undefined, state.actorId,
      undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(consumeApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'a'.repeat(22), ownerId: 'owner-a', sessionId: state.sessionId,
      toolName: 'write_file', args,
    }));
    expect(handler).toHaveBeenCalledOnce();
    expect(registerExecutionPermitMock).toHaveBeenCalledOnce();
    expect(consumeSignedExecutionPermitMock).toHaveBeenCalledOnce();
    expect(writeGovernanceReceipt).toHaveBeenCalledWith(expect.objectContaining({
      receipt_id: expect.stringMatching(/^EXEC-PERMIT-/),
      decision: 'EXECUTION_PERMIT_CONSUMED',
      reason: expect.stringContaining('effect_sha256='),
    }));
    expect(result.approved).toBe(true);
    expect(result.policy?.decision).toBe('allow');
    expect(currentConsumedApproval()).toBeUndefined();
  }, 15_000);

  it('fails closed before the handler when the permit-consumption receipt cannot be persisted', async () => {
    writeGovernanceReceipt.mockResolvedValueOnce(undefined);
    writeGovernanceReceipt.mockRejectedValueOnce(new Error('receipt store unavailable'));
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const args = {
      path: 'README.md', content: 'hello', message: 'update',
      session_id: state.sessionId, approval_request_id: 'b'.repeat(22),
    };
    const result = await executeGovernedToolStructured(
      'write_file', args, handler, state.sessionId, undefined, state.actorId,
      undefined, 'owner-a', 'owner-a', 'tenant-a',
    );

    expect(result.approved).toBe(false);
    expect(result.decision).toBe('DENIED_LOCKED');
    expect(handler).not.toHaveBeenCalled();
  }, 15_000);

  it.each([
    ['create_branch', { branch: 'fix/exact-approval', from_branch: 'main' }],
    ['open_pr', { head: 'fix/exact-approval', base: 'main', title: 'Exact approval', body: 'Reviewed' }],
  ])('%s executes once only after exact approval consumption', async (toolName, actionArgs) => {
    consumeApprovalRequest
      .mockResolvedValueOnce({ consumed: true, reason: 'approved exact action' })
      .mockResolvedValueOnce({ consumed: false, reason: 'already used' });
    const handler = vi.fn(async (handlerArgs: Record<string, unknown>) => {
      expect(handlerArgs.approval_request_id).toBeUndefined();
      return 'GITHUB_ACTION_COMPLETE';
    });
    const args = { ...actionArgs, session_id: state.sessionId, approval_request_id: 'd'.repeat(22) };
    const first = await executeGovernedToolStructured(
      toolName, args, handler, state.sessionId, undefined, state.actorId,
      undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(first.approved).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    const replay = await executeGovernedToolStructured(
      toolName, args, handler, state.sessionId, undefined, state.actorId,
      undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(replay.approved).toBe(false);
    expect(handler).toHaveBeenCalledTimes(1);
  }, 15_000);

  it.each([
    ['create_branch', { branch: 'fix/not-approved', from_branch: 'main' }],
    ['open_pr', { head: 'fix/not-approved', base: 'main', title: 'Not approved', body: '' }],
  ])('%s never executes with a pending or expired request', async (toolName, actionArgs) => {
    consumeApprovalRequest.mockResolvedValue({ consumed: false, reason: 'Approval request is pending or expired.' });
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      toolName,
      { ...actionArgs, session_id: state.sessionId, approval_request_id: 'e'.repeat(22) },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  }, 15_000);

  it('does not consume an approved request when canonical session health fails', async () => {
    canonicalExecutionAllowed.mockReturnValue({ allowed: false, reason: 'recovery evidence missing' });
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      'write_file', { path: 'README.md', approval_request_id: 'b'.repeat(22) }, handler,
      state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(consumeApprovalRequest).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not invoke the handler when the atomic consumption loses a replay or race', async () => {
    consumeApprovalRequest.mockResolvedValueOnce({ consumed: false, reason: 'already used' });
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      'write_file', { path: 'README.md', approval_request_id: 'c'.repeat(22) }, handler,
      state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });
  it.each([
    ['create_branch', { branch: 'govern/granted', from_branch: 'main' }],
    ['write_file', { branch: 'govern/granted', path: 'docs/granted.md', content: 'ok', message: 'test' }],
  ])('%s executes through the governed executor without creating/consuming a per-action approval', async (toolName, actionArgs) => {
    consumeScopedGrant.mockResolvedValueOnce({ grantId: 'grant-1', useNumber: 1, receiptId: 'SGR-one' });
    const handler = vi.fn(async (handlerArgs: Record<string, unknown>) => {
      expect(handlerArgs.__scoped_grant_id).toBeUndefined();
      return 'GOVERNED_WRITE_COMPLETE';
    });
    const result = await executeGovernedToolStructured(
      toolName,
      { ...actionArgs, session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(consumeScopedGrant).toHaveBeenCalledWith(expect.objectContaining({
      grantId: 'grant-1', ownerId: 'owner-a', toolName, sessionId: state.sessionId,
    }));
    expect(consumeApprovalRequest).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledOnce();
    expect(result.approved).toBe(true);
  }, 15_000);

  it('does not consume the grant or invoke the handler when the recovery gate denies a RESTORING session', async () => {
    readCanonicalGovernanceState.mockResolvedValue({ available: true, state: { ...state, recoveryState: 'RESTORING' } });
    canonicalExecutionAllowed.mockReturnValue({ allowed: false, reason: 'RESTORING' });
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/blocked', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(consumeScopedGrant).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns to the approval fallback if a grant is revoked or cannot be consumed at execution time', async () => {
    consumeScopedGrant.mockResolvedValueOnce(null);
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/race', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(result.result).toBe('SCOPED_GRANT_FALLBACK_APPROVAL');
    expect(handler).not.toHaveBeenCalled();
  });


  it('does not consume a matched grant when governance denies the call', async () => {
    interceptToolCall.mockResolvedValueOnce({
      approved: false, decision: 'DENIED_BLOCKED', reason: 'sigma lock', receipt_id: 'denied',
      crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' }, health_band: 'CRITICAL', sigma_viol: 1,
    });
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/denied', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(consumeScopedGrant).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('consumes exactly one grant use and writes one receipt only after governance approval', async () => {
    let uses = 0;
    const receipts: Array<{ grantId: string; useNumber: number }> = [];
    consumeScopedGrant.mockImplementationOnce(async () => {
      uses += 1;
      const receipt = { grantId: 'grant-1', useNumber: uses };
      receipts.push(receipt);
      return { ...receipt, receiptId: 'SGR-one' };
    });
    const handler = vi.fn(async () => 'GOVERNED_WRITE_COMPLETE');
    const result = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/approved', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(true);
    expect(interceptToolCall.mock.invocationCallOrder[0]).toBeLessThan(consumeScopedGrant.mock.invocationCallOrder[0]);
    expect(uses).toBe(1);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toEqual({ grantId: 'grant-1', useNumber: 1 });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('falls back to approval and never executes when grant consumption throws', async () => {
    consumeScopedGrant.mockRejectedValueOnce(new Error('transaction unavailable'));
    const handler = vi.fn(async () => 'SHOULD_NOT_RUN');
    const result = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/consume-error', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(result.approved).toBe(false);
    expect(result.result).toBe('SCOPED_GRANT_FALLBACK_APPROVAL');
    expect(handler).not.toHaveBeenCalled();
  });

  it('allows the last grant use and falls back on the next call at the max-use boundary', async () => {
    let uses = 0;
    consumeScopedGrant.mockImplementation(async () => {
      if (uses >= 1) return null;
      uses += 1;
      return { grantId: 'grant-1', useNumber: uses, receiptId: 'SGR-last' };
    });
    const handler = vi.fn(async () => 'GOVERNED_WRITE_COMPLETE');
    const first = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/last-use', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(first.approved).toBe(true);
    expect(uses).toBe(1);
    const second = await executeGovernedToolStructured(
      'create_branch',
      { branch: 'govern/over-limit', session_id: state.sessionId, __scoped_grant_id: 'grant-1' },
      handler, state.sessionId, undefined, state.actorId, undefined, 'owner-a', 'owner-a', 'tenant-a',
    );
    expect(second.approved).toBe(false);
    expect(second.result).toBe('SCOPED_GRANT_FALLBACK_APPROVAL');
    expect(uses).toBe(1);
    expect(handler).toHaveBeenCalledOnce();
  });

});
