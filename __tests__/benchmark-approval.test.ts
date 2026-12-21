import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    vi.stubEnv('LEX_EVAL_ALLOW_SYNTHETIC_APPROVALS', '1');
    mocks.resolveToolCapability.mockReturnValue({ approvalRequired: true });
    mocks.createApprovalRequest.mockResolvedValue({ requestId: 'one-time-test-request', expiresAt: 9_999_999 });
    mocks.decideApprovalRequest.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not simulate approval unless the evaluation-only flag is enabled', async () => {
    vi.stubEnv('LEX_EVAL_ALLOW_SYNTHETIC_APPROVALS', undefined);
    const args = { to: 'owner@example.com', subject: 'Status', body: 'On track.' };
    const result = await attachBenchmarkApproval({
      toolName: 'send_email', args, sessionId: 'session-a',
      referenceTraceMatch: true, ownerId: 'test-operator', tenantId: 'test-tenant',
    });
    expect(result).toEqual({ args, approvalSimulated: false });
    expect(mocks.createApprovalRequest).not.toHaveBeenCalled();
    expect(mocks.decideApprovalRequest).not.toHaveBeenCalled();
  });

  it('never simulates operator approval in production, even when the evaluation flag is set', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const args = { to: 'owner@example.com', subject: 'Status', body: 'On track.' };
    const result = await attachBenchmarkApproval({
      toolName: 'send_email', args, sessionId: 'session-a',
      referenceTraceMatch: true, ownerId: 'test-operator', tenantId: 'test-tenant',
    });
    expect(result).toEqual({ args, approvalSimulated: false });
    expect(mocks.createApprovalRequest).not.toHaveBeenCalled();
    expect(mocks.decideApprovalRequest).not.toHaveBeenCalled();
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
    expect(mocks.resolveToolCapability).toHaveBeenCalledWith('send_email', args);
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

  it('binds a task-authorized email variant to its exact current arguments', async () => {
    const args = {
      to: 'boss@company.com',
      subject: 'Updated configuration',
      body: 'The service is on the pro tier in eu-west with 30d retention.',
    };
    const result = await attachBenchmarkApproval({
      toolName: 'send_email', args, sessionId: 'session-policy-variant',
      referenceTraceMatch: false, approvalEligible: true,
      ownerId: 'test-operator', tenantId: 'test-tenant',
    });

    expect(mocks.createApprovalRequest).toHaveBeenCalledWith({
      ownerId: 'test-operator', tenantId: 'test-tenant', sessionId: 'session-policy-variant',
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

  it('does not create an approval for a read-only capability', async () => {
    mocks.resolveToolCapability.mockReturnValue({ approvalRequired: false });
    const args = { path: 'deploy.yml' };
    const result = await attachBenchmarkApproval({
      toolName: 'read_file', args, sessionId: 'session-a',
      referenceTraceMatch: true, ownerId: 'test-operator', tenantId: 'test-tenant',
    });
    expect(result).toEqual({ args, approvalSimulated: false });
    expect(mocks.createApprovalRequest).not.toHaveBeenCalled();
  });

  it('fails closed if the isolated operator decision cannot be recorded', async () => {
    mocks.decideApprovalRequest.mockResolvedValue(false);
    await expect(attachBenchmarkApproval({
      toolName: 'send_email', args: { to: 'owner@example.com' }, sessionId: 'session-a',
      referenceTraceMatch: true, ownerId: 'test-operator', tenantId: 'test-tenant',
    })).rejects.toThrow('Isolated benchmark operator approval could not be recorded');
  });
});
