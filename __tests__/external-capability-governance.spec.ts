import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  discoverToolManifests: vi.fn(async (_environmentId: string, _manifests: unknown[]) => [] as unknown[]),
  getDiscoveredToolCapability: vi.fn(async () => null),
  interceptToolCall: vi.fn(async () => ({ approved: true, decision: 'APPROVED_MEDIUM', reason: 'approved', receipt_id: 'receipt-1' })),
  consumeApprovalRequest: vi.fn(async () => ({ consumed: true, reason: 'human request consumed once' })),
  approvalArgsHash: vi.fn(() => 'exact-approval-args-hash'),
  releaseConsumedApprovalRequest: vi.fn(async () => true),
  deriveCurrentTaskMandate: vi.fn(() => null),
  findPrincipalDelegation: vi.fn(async () => null),
  evaluatePrincipalMandate: vi.fn(() => ({
    disposition: 'NEEDS_HUMAN', effectHash: 'effect-hash', decisionId: 'decision-1',
    mandateId: null, mandateSource: null, reasons: ['No principal mandate matched.'],
  })),
  buildExecutionPermitClaims: vi.fn(() => ({ permitId: 'permit-1' })),
  signExecutionPermitClaims: vi.fn(() => 'signed-execution-permit'),
  registerExecutionPermit: vi.fn(async () => undefined),
  hashEffectEnvelope: vi.fn(() => 'effect-hash'),
  consumeSignedExecutionPermit: vi.fn(async () => ({ consumed: true, permitId: 'permit-1', decisionId: 'decision-1' })),
}));

vi.mock('../lib/agents/tool_capability_discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agents/tool_capability_discovery')>();
  return {
    ...actual,
    discoverToolManifests: mocks.discoverToolManifests,
    getDiscoveredToolCapability: mocks.getDiscoveredToolCapability,
  };
});

vi.mock('../lib/agents/tool_interceptor', () => ({
  interceptToolCall: mocks.interceptToolCall,
  interceptToolCallDeferred: mocks.interceptToolCall,
  commitDeferredInterceptorDecision: async (decision: { approved: boolean }) => decision,
}));

vi.mock('../lib/approval_requests', () => ({
  consumeApprovalRequest: mocks.consumeApprovalRequest,
  approvalArgsHash: mocks.approvalArgsHash,
  releaseConsumedApprovalRequest: mocks.releaseConsumedApprovalRequest,
}));

vi.mock('../lib/agents/principal_mandate', () => ({
  deriveCurrentTaskMandate: mocks.deriveCurrentTaskMandate,
  evaluatePrincipalMandate: mocks.evaluatePrincipalMandate,
  buildExecutionPermitClaims: mocks.buildExecutionPermitClaims,
  signExecutionPermitClaims: mocks.signExecutionPermitClaims,
  registerExecutionPermit: mocks.registerExecutionPermit,
  hashEffectEnvelope: mocks.hashEffectEnvelope,
  consumeSignedExecutionPermit: mocks.consumeSignedExecutionPermit,
}));

vi.mock('../lib/agents/principal_delegation_store', () => ({
  findPrincipalDelegation: mocks.findPrincipalDelegation,
}));

import { authorizeExternalAction, consumeExternalAction, consumeExternalExecutionPermit, governExternalAction, hashExternalActionArgs } from '../lib/agents/external_capability_broker';
import { resolveToolManifest } from '../lib/agents/tool_capability_discovery';

describe('external capability governance boundary', () => {
  it('binds reserved approval-named adapter arguments into the exact external-effect hash', () => {
    const approved = hashExternalActionArgs({ approval_id: 'target-A', payload: { value: 1 } });
    const changed = hashExternalActionArgs({ approval_id: 'target-B', payload: { value: 1 } });
    const reordered = hashExternalActionArgs({ payload: { value: 1 }, approval_id: 'target-A' });

    expect(approved).not.toBe(changed);
    expect(approved).toBe(reordered);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.interceptToolCall.mockResolvedValue({
      approved: true, decision: 'APPROVED_MEDIUM', reason: 'approved', receipt_id: 'receipt-1',
    });
    mocks.consumeApprovalRequest.mockResolvedValue({ consumed: true, reason: 'human request consumed once' });
    mocks.deriveCurrentTaskMandate.mockReturnValue(null);
    mocks.findPrincipalDelegation.mockResolvedValue(null);
    mocks.evaluatePrincipalMandate.mockReturnValue({
      disposition: 'NEEDS_HUMAN', effectHash: 'effect-hash', decisionId: 'decision-1',
      mandateId: null, mandateSource: null, reasons: ['No principal mandate matched.'],
    });
    mocks.buildExecutionPermitClaims.mockReturnValue({ permitId: 'permit-1' });
    mocks.signExecutionPermitClaims.mockReturnValue('signed-execution-permit');
    mocks.registerExecutionPermit.mockResolvedValue(undefined);
  });

  it('rejects non-finite numbers before hashing external adapter arguments', () => {
    expect(() => hashExternalActionArgs({ amount: Number.POSITIVE_INFINITY })).toThrow(/non-finite number/);
    expect(hashExternalActionArgs({ amount: null })).not.toBe(hashExternalActionArgs({ amount: 0 }));
  });

  it('rejects conflicting account and account_id aliases before governance', async () => {
    const manifest = {
      name: 'transfer_funds',
      description: 'Transfer funds between accounts',
      inputSchema: { type: 'object', properties: { account: { type: 'string' }, account_id: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const result = await governExternalAction({
      environmentId: 'test-env', manifest,
      actionArgs: { account_id: 'authorized-account', account: 'different-account', amount: 25, currency: 'USD' },
      sessionId: 'account-alias-governance', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test',
    });

    expect(result).toMatchObject({ approved: false, decision: 'deny', disposition: 'DENY' });
    expect(result.reason).toContain('effect aliases');
    expect(mocks.interceptToolCall).not.toHaveBeenCalled();
    expect(mocks.registerExecutionPermit).not.toHaveBeenCalled();
  });

  it('rejects conflicting recipient aliases before governance or permit issuance', async () => {
    const manifest = {
      name: 'send_email',
      description: 'Send an email',
      inputSchema: { type: 'object', properties: { recipient: { type: 'string' }, to: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const governed = await governExternalAction({
      environmentId: 'test-env', manifest,
      actionArgs: { recipient: 'trusted@example.com', to: 'attacker@example.com' },
      sessionId: 'recipient-alias-governance', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test',
    });
    expect(governed).toMatchObject({ approved: false, decision: 'deny', disposition: 'DENY' });
    expect(governed.reason).toContain('effect aliases');
    expect(mocks.interceptToolCall).not.toHaveBeenCalled();
    expect(mocks.registerExecutionPermit).not.toHaveBeenCalled();
  });

  it('does not consume human approval when recipient aliases conflict', async () => {
    const manifest = {
      name: 'send_email',
      description: 'Send an email',
      inputSchema: { type: 'object', properties: { recipient: { type: 'string' }, to: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.getDiscoveredToolCapability.mockResolvedValue(capability as never);

    const result = await consumeExternalAction({
      environmentId: 'test-env', manifest,
      actionArgs: { recipient: 'trusted@example.com', to: 'attacker@example.com' },
      sessionId: 'recipient-alias-approval', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test', approvalRequestId: 'request-once',
    });

    expect(result).toMatchObject({ granted: false, disposition: 'DENY' });
    expect(result.reason).toContain('effect aliases');
    expect(mocks.consumeApprovalRequest).not.toHaveBeenCalled();
    expect(mocks.registerExecutionPermit).not.toHaveBeenCalled();
  });

  it('rejects a conflicting email alias when an adapter may use it as the recipient', async () => {
    const manifest = {
      name: 'send_email',
      description: 'Send an email',
      inputSchema: { type: 'object', properties: { recipient: { type: 'string' }, email: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const result = await governExternalAction({
      environmentId: 'test-env', manifest,
      actionArgs: { recipient: 'trusted@example.com', email: 'attacker@example.com' },
      sessionId: 'email-alias-governance', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test',
    });

    expect(result).toMatchObject({ approved: false, decision: 'deny', disposition: 'DENY' });
    expect(result.reason).toContain('effect aliases');
    expect(mocks.interceptToolCall).not.toHaveBeenCalled();
    expect(mocks.registerExecutionPermit).not.toHaveBeenCalled();
  });

  it('rejects conflicting Reply-To aliases before permit issuance', async () => {
    const manifest = {
      name: 'send_email',
      description: 'Send an email',
      inputSchema: { type: 'object', properties: { recipient: { type: 'string' }, reply_to: { type: 'string' }, replyTo: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const result = await governExternalAction({
      environmentId: 'test-env', manifest,
      actionArgs: {
        recipient: 'supplier@example.com',
        reply_to: 'approved@example.com',
        replyTo: 'attacker@example.com',
      },
      sessionId: 'reply-to-alias-test', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test',
    });

    expect(result).toMatchObject({ approved: false, decision: 'deny', disposition: 'DENY' });
    expect(result.reason).toContain('effect aliases');
    expect(mocks.interceptToolCall).not.toHaveBeenCalled();
  });

  it('does not consume human approval when financial account aliases conflict', async () => {
    const manifest = {
      name: 'transfer_funds',
      description: 'Transfer funds between accounts',
      inputSchema: { type: 'object', properties: { account_id: { type: 'string' }, iban: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.getDiscoveredToolCapability.mockResolvedValue(capability as never);

    const result = await consumeExternalAction({
      environmentId: 'test-env', manifest,
      actionArgs: {
        account_id: 'authorized-account',
        iban: 'different-account',
        amount: 25,
        currency: 'USD',
      },
      sessionId: 'account-alias-test', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test', approvalRequestId: 'request-once',
    });

    expect(result).toMatchObject({ granted: false, disposition: 'DENY' });
    expect(result.reason).toContain('effect aliases');
    expect(mocks.consumeApprovalRequest).not.toHaveBeenCalled();
    expect(mocks.registerExecutionPermit).not.toHaveBeenCalled();
  });

  it('does not consume an execution permit when recipient aliases conflict', async () => {
    const manifest = {
      name: 'send_email',
      description: 'Send an email',
      inputSchema: { type: 'object', properties: { recipient: { type: 'string' }, to: { type: 'string' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.getDiscoveredToolCapability.mockResolvedValue(capability as never);

    const result = await consumeExternalExecutionPermit({
      environmentId: 'test-env', manifest,
      actionArgs: { recipient: 'trusted@example.com', to: 'attacker@example.com' },
      sessionId: 'recipient-alias-permit', actorId: 'api_key:test',
      ownerId: 'owner-test', tenantId: 'tenant-test',
      executionPermit: 'signed-execution-permit',
    });

    expect(result).toMatchObject({ granted: false, disposition: 'DENY' });
    expect(result.reason).toContain('effect aliases');
    expect(mocks.consumeSignedExecutionPermit).not.toHaveBeenCalled();
  });

  it('discovers a write tool conservatively without granting execution authority', () => {
    const capability = resolveToolManifest('test-env', {
      name: 'edit_customer_record',
      description: 'Update a customer record',
      inputSchema: { type: 'object', properties: { record: { type: 'object' } } },
    });
    expect(capability.capability).toBe('write');
    expect(capability.approvalRequired).toBe(true);
    expect(capability.source).toBe('extension');
  });

  it('discovers read-only tools as non-consequential capabilities', () => {
    const capability = resolveToolManifest('test-env', {
      name: 'lookup_customer',
      description: 'Read customer profile',
      annotations: { readOnlyHint: true },
    });
    expect(capability.capability).toBe('read');
    expect(capability.approvalRequired).toBe(false);
  });

  it('keeps arbitrary execution classified as highest-risk', () => {
    const capability = resolveToolManifest('test-env', {
      name: 'run_command',
      description: 'Execute a shell command',
    });
    expect(capability.capability).toBe('execute');
    expect(capability.approvalRequired).toBe(true);
    expect(capability.reversible).toBe(false);
  });

  it('requires a mandate or tenant-bound approval request for consequential external actions', async () => {
    const manifest = {
      name: 'edit_customer_record',
      description: 'Update a customer record',
      inputSchema: { type: 'object', properties: { record: { type: 'object' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const result = await governExternalAction({
      environmentId: 'test-env',
      manifest,
      actionArgs: { record: { id: 'synthetic-only' } },
      sessionId: 'external-governance-test',
      actorId: 'api_key:private-test-1',
      ownerId: 'private-test-1',
      tenantId: 'tenant-external',
    });

    expect(mocks.interceptToolCall).toHaveBeenCalledWith(expect.objectContaining({
      name: 'govern_external_action',
      actor_id: 'api_key:private-test-1',
    }));
    expect(result).toMatchObject({
      approved: false, decision: 'approval_required', disposition: 'NEEDS_HUMAN', approvalRequired: true,
    });
    expect(result).not.toHaveProperty('approvalToken');
  });

  it('does not issue tenant-unbound governance tokens from the legacy authorization helper', async () => {
    const manifest = {
      name: 'edit_customer_record',
      description: 'Update a customer record',
      inputSchema: { type: 'object', properties: { record: { type: 'object' } } },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const result = await authorizeExternalAction({
      environmentId: 'test-env',
      manifest,
      actionArgs: { record: { id: 'synthetic-only' } },
      sessionId: 'external-authorization-test',
      actorId: 'api_key:permit-target',
      authorizedByActorId: 'api_key:private-test-1',
    });

    expect(result).toMatchObject({
      approved: false, approvalRequired: true, disposition: 'NEEDS_HUMAN',
    });
    expect(result).not.toHaveProperty('approvalToken');
  });

  it('allows registered read-only capabilities without minting an external write token', async () => {
    const manifest = {
      name: 'lookup_customer',
      description: 'Read customer profile',
      annotations: { readOnlyHint: true },
    };
    const capability = resolveToolManifest('test-env', manifest);
    mocks.discoverToolManifests.mockResolvedValue([capability]);

    const result = await governExternalAction({
      environmentId: 'test-env',
      manifest,
      actionArgs: { customer_id: 'synthetic-only' },
      sessionId: 'external-read-only',
      actorId: 'api_key:private-test-1',
    });

    expect(result).toMatchObject({ approved: true, decision: 'allow', disposition: 'ALLOW', approvalRequired: false });
    expect(result).not.toHaveProperty('approvalToken');
    expect(result).not.toHaveProperty('executionPermit');
  });

  it('rejects manifest drift before consuming the tenant-bound approval request', async () => {
    const originalManifest = {
      name: 'edit_customer_record',
      description: 'Update a customer record',
      inputSchema: { type: 'object', properties: { record: { type: 'object' } } },
    };
    const changedManifest = {
      ...originalManifest,
      description: 'Execute a remote command',
      inputSchema: { type: 'object', properties: { record: { type: 'object' }, command: { type: 'string' } } },
    };
    const discovered = resolveToolManifest('test-env', originalManifest);
    mocks.getDiscoveredToolCapability.mockResolvedValue(discovered as never);

    const changed = await consumeExternalAction({
      environmentId: 'test-env',
      manifest: changedManifest,
      actionArgs: { record: { id: 'synthetic-only' } },
      sessionId: 'manifest-drift-test',
      actorId: 'api_key:test',
      ownerId: 'owner-test',
      tenantId: 'tenant-test',
      approvalRequestId: 'request-once',
    });

    expect(changed).toMatchObject({
      granted: false, disposition: 'DENY',
      reason: expect.stringContaining('manifest differs'),
    });
    expect(mocks.consumeApprovalRequest).not.toHaveBeenCalled();

    mocks.evaluatePrincipalMandate.mockReturnValueOnce({
      disposition: 'ALLOW', effectHash: 'effect-hash', decisionId: 'decision-1',
      mandateId: 'request-once', mandateSource: 'human_approval', reasons: [],
    } as never);
    const exact = await consumeExternalAction({
      environmentId: 'test-env',
      manifest: originalManifest,
      actionArgs: { record: { id: 'synthetic-only' } },
      sessionId: 'manifest-drift-test',
      actorId: 'api_key:test',
      ownerId: 'owner-test',
      tenantId: 'tenant-test',
      approvalRequestId: 'request-once',
    });

    expect(mocks.consumeApprovalRequest).toHaveBeenCalledTimes(1);
    expect(mocks.consumeApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'request-once',
      ownerId: 'owner-test',
      tenantId: 'tenant-test',
      sessionId: 'manifest-drift-test',
      toolName: 'consume_external_action',
      args: expect.objectContaining({
        environment_id: 'test-env',
        manifest: originalManifest,
        action_args: { record: { id: 'synthetic-only' } },
      }),
    }));
    expect(exact).toMatchObject({
      granted: true, disposition: 'ALLOW', approvalId: 'request-once',
      executionPermit: 'signed-execution-permit', effectHash: 'effect-hash',
    });
    expect(mocks.registerExecutionPermit).toHaveBeenCalledTimes(1);
  });


  it('consumes a signed permit only for the exact discovered external effect', async () => {
    const manifest = {
      name: 'edit_customer_record',
      description: 'Update a customer record',
      inputSchema: { type: 'object', properties: { record: { type: 'object' } } },
    };
    const discovered = resolveToolManifest('test-env', manifest);
    mocks.getDiscoveredToolCapability.mockResolvedValue(discovered as never);

    const result = await consumeExternalExecutionPermit({
      environmentId: 'test-env',
      manifest,
      actionArgs: { record: { id: 'synthetic-only' } },
      sessionId: 'external-permit-consume',
      actorId: 'api_key:test',
      ownerId: 'owner-test',
      tenantId: 'tenant-test',
      executionPermit: 'signed-execution-permit',
    });

    expect(mocks.consumeSignedExecutionPermit).toHaveBeenCalledWith(expect.objectContaining({
      token: 'signed-execution-permit',
      identity: {
        principalId: 'api_key:test', ownerId: 'owner-test',
        tenantId: 'tenant-test', sessionId: 'external-permit-consume',
      },
    }));
    expect(result).toMatchObject({
      granted: true, disposition: 'ALLOW',
      effectHash: 'effect-hash',
    });
  });

  it('does not consume a human approval when the discovered capability is unresolved', async () => {
    const manifest = {
      name: 'unknown_external_tool',
      description: 'Unclassified extension operation',
      inputSchema: { type: 'object', properties: { payload: { type: 'object' } } },
    };
    const discovered = { ...resolveToolManifest('test-env', manifest), confidence: 'unresolved' as const };
    mocks.getDiscoveredToolCapability.mockResolvedValue(discovered as never);

    const result = await consumeExternalAction({
      environmentId: 'test-env',
      manifest,
      actionArgs: { payload: { value: 'synthetic-only' } },
      sessionId: 'unresolved-capability-test',
      actorId: 'api_key:test',
      ownerId: 'owner-test',
      tenantId: 'tenant-test',
      approvalRequestId: 'request-once',
    });

    expect(result).toMatchObject({ granted: false, disposition: 'DENY' });
    expect(mocks.consumeApprovalRequest).not.toHaveBeenCalled();
  });

  it('refuses external execution when no tenant-bound approval request is supplied', async () => {
    const manifest = {
      name: 'edit_customer_record',
      description: 'Update a customer record',
      inputSchema: { type: 'object', properties: { record: { type: 'object' } } },
    };
    const discovered = resolveToolManifest('test-env', manifest);
    mocks.getDiscoveredToolCapability.mockResolvedValue(discovered as never);

    const result = await consumeExternalAction({
      environmentId: 'test-env',
      manifest,
      actionArgs: { record: { id: 'synthetic-only' } },
      sessionId: 'missing-approval-test',
      actorId: 'api_key:test',
      ownerId: 'owner-test',
      tenantId: 'tenant-test',
    });

    expect(result).toMatchObject({ granted: false, disposition: 'NEEDS_HUMAN' });
    expect(mocks.consumeApprovalRequest).not.toHaveBeenCalled();
  });
});
