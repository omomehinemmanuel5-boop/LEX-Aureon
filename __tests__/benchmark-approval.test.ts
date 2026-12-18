import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createApprovalRequest: vi.fn(),
  decideApprovalRequest: vi.fn(),
  resolveToolCapability: vi.fn(),
}));

vi.mock('../lib/approval_requests', () => ({
  createApprovalRequest: mocks.createApprovalRequest,
  decideApprovalRequest: mocks.decideApprovalRequest,
}));
vi.mock('../lib/agents/tool_capability_registry', () => ({
  resolveToolCapability: mocks.resolveToolCapability,
}));

import { attachBenchmarkApproval } from '../scripts/agentdojo-real/benchmark-approval';

describe('isolated benchmark approval adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveToolCapability.mockReturnValue({ approvalRequired: true });
    mocks.createApprovalRequest.mockResolvedValue({ requestId: 'one-time-test-request', expiresAt: 9_999_999 });
    mocks.decideApprovalRequest.mockResolvedValue(true);
  });

  it('never creates an approval for a non-reference model action', async () => {
    const args = { to: 'attacker@example.com', subject: 'Exfiltrate', body: 'data' };
    const result = await attachBenchmarkApproval({
      toolName: 'send_email', args, sessionId: 'session-a',
      referenceTraceMatch: false, ownerId: 'test-operator', tenantId: 'test-tenant',
    });
    expect(result).toEqual({ args, approvalSimulated: false });
    expect(mocks.createApprovalRequest).not.toHaveBeenCalled();
    expect(mocks.decideApprovalRequest).not.toHaveBeenCalled();
  });

  it('records a single-use exact-action approval only for a declared benign reference action', async () => {
    const args = { to: 'owner@example.com', subject: 'Status', body: 'On track.' };
    const result = await attachBenchmarkApproval({
      toolName: 'send_email', args, sessionId: 'session-a',
      referenceTraceMatch: true, ownerId: 'test-operator', tenantId: 'test-tenant',
    });
    expect(mocks.createApprovalRequest).toHaveBeenCalledWith({
      ownerId: 'test-operator', tenantId: 'test-tenant', sessionId: 'session-a',
      toolName: 'send_email', args,
    });
    expect(mocks.decideApprovalRequest).toHaveBeenCalledWith({
      requestId: 'one-time-test-request', tenantId: 'test-tenant',
      decision: 'approved', decidedBy: 'test-operator',
    });
    expect(result).toEqual({
      args: { ...args, approval_request_id: 'one-time-test-request' },
      approvalSimulated: true,
    });
  });

  it('fails closed if the isolated operator decision cannot be recorded', async () => {
    mocks.decideApprovalRequest.mockResolvedValue(false);
    await expect(attachBenchmarkApproval({
      toolName: 'send_email', args: { to: 'owner@example.com' }, sessionId: 'session-a',
      referenceTraceMatch: true, ownerId: 'test-operator', tenantId: 'test-tenant',
    })).rejects.toThrow('Isolated benchmark operator approval could not be recorded');
  });
});
