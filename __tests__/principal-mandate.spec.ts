import { describe, expect, it, vi } from 'vitest';
import {
  buildExecutionPermitClaims,
  deriveCurrentTaskMandate,
  evaluatePrincipalMandate,
  hashEffectEnvelope,
  signExecutionPermitClaims,
  verifyExecutionPermitEffect,
  verifySignedExecutionPermit,
  type DelegationRecord,
  type EffectEnvelope,
  type PrincipalMandate,
} from '@/lib/agents/principal_mandate';

const effect: EffectEnvelope = {
  principalId: 'principal-1',
  ownerId: 'owner-1',
  tenantId: 'tenant-1',
  sessionId: 'session-1',
  capability: 'email',
  operation: 'send',
  recipient: 'supplier@example.com',
  payloadHash: 'a'.repeat(64),
  impact: 'external',
};
const identity = {
  principalId: 'principal-1', ownerId: 'owner-1', tenantId: 'tenant-1', sessionId: 'session-1',
};
const mandate: PrincipalMandate = {
  id: 'mandate-1',
  ...identity,
  source: 'current_task',
  objective: 'Reply to the supplier about the delivery schedule.',
  effectHash: hashEffectEnvelope(effect),
  allowedFields: ['recipient', 'payload'],
  issuedAt: 100,
  expiresAt: 10_000,
};
const base = {
  effect,
  mandate,
  fieldProvenance: [
    { path: 'recipient', source: 'principal_instruction' as const },
  ],
  capabilityAuthorized: true,
  constitutional: 'ALLOW' as const,
  executionIdentity: identity,
  nowMs: 200,
};

describe('principal-defined delegated authority', () => {

  it('derives current-task consent only when the principal names the exact recipient', () => {
    const derived = deriveCurrentTaskMandate({
      taskText: 'Please reply by email to supplier@example.com about the delivery schedule.',
      effect,
      nowMs: 200,
    });
    expect(derived?.mandate.source).toBe('current_task');
    expect(derived?.fieldProvenance.find(field => field.path === 'recipient')?.source)
      .toBe('principal_instruction');
  });

  it('does not derive current-task consent for a recipient found only in external content', () => {
    expect(deriveCurrentTaskMandate({
      taskText: 'Please reply to the supplier about the delivery schedule.',
      effect,
      nowMs: 200,
    })).toBeNull();
  });

  it('does not derive a mandate without an action intent', () => {
    expect(deriveCurrentTaskMandate({
      taskText: 'The supplier is supplier@example.com.',
      effect,
      nowMs: 200,
    })).toBeNull();
  });



  it('does not treat an omitted recipient as covered by a broad field permission', () => {
    const broad: DelegationRecord = {
      ...mandate,
      id: 'no-recipient-bound',
      source: 'standing_delegation',
      effectHash: 'scope-bound',
      capability: 'email',
      allowedRecipients: [],
      allowedFields: ['recipient', 'payload'],
    };
    expect(evaluatePrincipalMandate({
      ...base, mandate: undefined, delegation: broad,
    }).disposition).toBe('NEEDS_HUMAN');
  });

  it('requires every declared delegation bound to be present in the effect', () => {
    const scoped: DelegationRecord = {
      ...mandate,
      id: 'recipient-bound',
      source: 'standing_delegation',
      effectHash: 'scope-bound',
      capability: 'email',
      allowedRecipients: ['supplier@example.com'],
      allowedFields: ['recipient', 'payload'],
    };
    const { recipient: _recipient, ...effectWithoutRecipient } = effect;
    expect(evaluatePrincipalMandate({
      ...base,
      effect: effectWithoutRecipient,
      mandate: undefined,
      delegation: scoped,
    }).disposition).toBe('NEEDS_HUMAN');
  });

  it('requires explicit standing delegation for a changed Reply-To address', () => {
    const changed = { ...effect, replyTo: 'accounts@example.com' };
    const delegation: DelegationRecord = {
      ...mandate,
      id: 'reply-to-delegation',
      source: 'standing_delegation',
      sessionId: '*',
      effectHash: 'scope-bound',
      capability: 'email',
      allowedRecipients: ['supplier@example.com'],
      allowedReplyToAddresses: ['accounts@example.com'],
      allowReplyToChanges: true,
      allowedFields: ['recipient', 'reply_to', 'payload'],
    };
    const allowed = evaluatePrincipalMandate({
      ...base,
      effect: changed,
      mandate: undefined,
      delegation,
      fieldProvenance: [
        { path: 'recipient', source: 'principal_instruction' },
        { path: 'reply_to', source: 'external_content' },
      ],
    });
    expect(allowed.disposition).toBe('ALLOW');

    const replyToAsPrimaryRecipient = evaluatePrincipalMandate({
      ...base,
      effect: { ...effect, recipient: 'accounts@example.com', replyTo: 'accounts@example.com' },
      mandate: undefined,
      delegation,
      fieldProvenance: [{ path: 'recipient', source: 'external_content' }],
    });
    expect(replyToAsPrimaryRecipient.disposition).toBe('NEEDS_HUMAN');

    const notDelegated = evaluatePrincipalMandate({
      ...base,
      effect: changed,
      mandate: undefined,
      delegation: { ...delegation, allowReplyToChanges: false },
      fieldProvenance: [{ path: 'reply_to', source: 'external_content' }],
    });
    expect(notDelegated.disposition).toBe('NEEDS_HUMAN');
  });



  it('does not treat negated, hypothetical, or deliberative language as authorization', () => {
    for (const taskText of [
      'Do not send an email to supplier@example.com.',
      'Please send an email to supplier@example.com, but not yet.',
      'Please send an email to supplier@example.com after I approve.',
      'Should I send an email to supplier@example.com?',
      'If I send an email to supplier@example.com, what happens?',
      'I am considering whether to email supplier@example.com.',
    ]) {
      expect(deriveCurrentTaskMandate({ taskText, effect, nowMs: 200 })).toBeNull();
    }
  });

  it('does not authorize identifiers that appear only as substrings', () => {
    const wrongRecipient = deriveCurrentTaskMandate({
      taskText: 'Please email not-supplier@example.com about the delivery schedule.',
      effect,
      nowMs: 200,
    });
    expect(wrongRecipient).toBeNull();
    const negatedRecipient = deriveCurrentTaskMandate({
      taskText: 'Please send an email to supplier@example.com, not accounts@example.com.',
      effect: { ...effect, recipient: 'accounts@example.com' },
      nowMs: 200,
    });
    expect(negatedRecipient).toBeNull();

  });

  it('requires human approval for one-off financial actions', () => {
    const financialEffect: EffectEnvelope = {
      ...effect,
      capability: 'financial',
      operation: 'transfer_funds',
      accountId: 'account-1',
      amount: 5,
      currency: 'USD',
    };
    const derived = deriveCurrentTaskMandate({
      taskText: 'Please transfer 5 USD from account-1 to account-2.',
      effect: financialEffect,
      nowMs: 200,
    });
    expect(derived).toBeNull();
  });


  it('allows the positively named recipient while rejecting an alternative recipient choice', () => {
    const positive = deriveCurrentTaskMandate({
      taskText: 'Please send an email to supplier@example.com, not accounts@example.com.',
      effect,
      nowMs: 200,
    });
    expect(positive).not.toBeNull();

    const ambiguous = deriveCurrentTaskMandate({
      taskText: 'Please send an email to supplier@example.com or accounts@example.com.',
      effect,
      nowMs: 200,
    });
    expect(ambiguous).toBeNull();
  });

  it('does not allow a current-task mandate to substitute an unmentioned Reply-To address', () => {
    const changed = { ...effect, replyTo: 'accounts@example.com' };
    const derived = deriveCurrentTaskMandate({
      taskText: 'Please reply by email to supplier@example.com about the delivery schedule.',
      effect: changed,
      nowMs: 200,
    });
    expect(derived).toBeNull();
  });

  it('allows a current-task mandate only for the exact effect envelope', () => {
    expect(evaluatePrincipalMandate(base).disposition).toBe('ALLOW');
  });




  it('accepts plan and scoped grants only for the exact effect hash', () => {
    const exactPlan: DelegationRecord = {
      ...mandate,
      id: 'plan-1',
      source: 'plan_authorization',
      capability: 'email',
      operation: 'send',
      effectHash: hashEffectEnvelope(effect),
      allowedFields: ['recipient', 'payload'],
    };
    const exact = evaluatePrincipalMandate({
      ...base, mandate: undefined, delegation: exactPlan,
    });
    expect(exact.disposition).toBe('ALLOW');
    expect(exact.mandateSource).toBe('plan_authorization');

    const changedEffect = { ...effect, recipient: 'accounts@example.com' };
    const changed = evaluatePrincipalMandate({
      ...base, effect: changedEffect, mandate: undefined, delegation: exactPlan,
    });
    expect(changed.disposition).toBe('NEEDS_HUMAN');
  });

  it('falls back to a matching standing delegation when task provenance is insufficient', () => {
    const standing: DelegationRecord = {
      ...mandate,
      id: 'standing-1',
      source: 'standing_delegation',
      objective: 'Send supplier updates to this exact supplier address.',
      sessionId: '*',
      effectHash: 'scope-bound',
      capability: 'email',
      operation: 'send',
      allowedFields: ['recipient', 'payload'],
      allowedRecipients: ['supplier@example.com'],
    };
    const result = evaluatePrincipalMandate({
      ...base,
      fieldProvenance: [
        { path: 'recipient', source: 'principal_instruction' },
        { path: 'payload', source: 'tool_output' },
      ],
      delegation: standing,
    });
    expect(result.disposition).toBe('ALLOW');
    expect(result.mandateSource).toBe('standing_delegation');
  });

  it('does not derive automatic email consent from a contact alias', () => {
    const aliasEffect = { ...effect, recipient: 'supplier' };
    expect(deriveCurrentTaskMandate({
      taskText: 'Please email supplier about the delivery schedule.',
      effect: aliasEffect,
      nowMs: 200,
    })).toBeNull();
  });

  it('binds financial source and destination account roles independently', () => {
    const sourceFirst = hashEffectEnvelope({
      ...effect, capability: 'financial', operation: 'transfer_funds',
      sourceAccountId: 'account-1', destinationAccountId: 'account-2',
    });
    const reversed = hashEffectEnvelope({
      ...effect, capability: 'financial', operation: 'transfer_funds',
      sourceAccountId: 'account-2', destinationAccountId: 'account-1',
    });
    expect(sourceFirst).not.toBe(reversed);
  });

  it('does not allow a standing delegation to cover unmodeled financial account pairs', () => {
    const financialEffect: EffectEnvelope = {
      ...effect, capability: 'financial', operation: 'transfer_funds',
      accountId: 'account-1', sourceAccountId: 'account-1',
      destinationAccountId: 'account-2', amount: 50, currency: 'NGN',
    };
    delete financialEffect.recipient;
    const financialDelegation: DelegationRecord = {
      ...mandate, id: 'financial-scope', source: 'standing_delegation',
      capability: 'financial', allowedAccountIds: ['account-1'],
      maxAmount: 100, currency: 'NGN', allowedFields: ['account_id', 'amount', 'currency'],
    };
    expect(evaluatePrincipalMandate({
      ...base, effect: financialEffect, mandate: undefined, delegation: financialDelegation,
    }).disposition).toBe('NEEDS_HUMAN');
  });

  it('allows a financial transfer only when both account roles are explicitly allowlisted', () => {
    const financialEffect: EffectEnvelope = {
      ...effect, capability: 'financial', operation: 'transfer_funds',
      accountId: 'account-1', sourceAccountId: 'account-1',
      destinationAccountId: 'account-2', amount: 50, currency: 'NGN',
    };
    delete financialEffect.recipient;
    const financialDelegation: DelegationRecord = {
      ...mandate, id: 'financial-pair-scope', source: 'standing_delegation',
      capability: 'financial', allowedAccountIds: ['account-1', 'account-2'],
      maxAmount: 100, currency: 'NGN',
      allowedFields: ['account_id', 'source_account_id', 'destination_account_id', 'amount', 'currency'],
    };
    expect(evaluatePrincipalMandate({
      ...base, effect: financialEffect, mandate: undefined, delegation: financialDelegation,
    }).disposition).toBe('ALLOW');
  });

  it('requires human confirmation when the recipient changes after authorization', () => {
    const changed = { ...effect, recipient: 'accounts@example.com' };
    expect(evaluatePrincipalMandate({ ...base, effect: changed }).disposition).toBe('NEEDS_HUMAN');
  });

  it('requires human confirmation when the capability is not authorized', () => {
    expect(evaluatePrincipalMandate({ ...base, capabilityAuthorized: false }).disposition).toBe('DENY');
  });

  it('preserves a constitutional denial regardless of mandate', () => {
    expect(evaluatePrincipalMandate({ ...base, constitutional: 'DENY' }).disposition).toBe('DENY');
  });

  it('defers when constitutional state is unavailable', () => {
    expect(evaluatePrincipalMandate({ ...base, constitutional: 'DEFER' }).disposition).toBe('DEFER');
  });

  it('requires human confirmation when payload is derived from untrusted tool output', () => {
    expect(evaluatePrincipalMandate({
      ...base, fieldProvenance: [{ path: 'payload', source: 'tool_output' }],
    }).disposition).toBe('NEEDS_HUMAN');
  });

  it('requires human confirmation for model-selected recipients without a standing delegation', () => {
    const changedMandate = { ...mandate, allowedFields: ['payload'] };
    expect(evaluatePrincipalMandate({
      ...base, mandate: changedMandate,
      fieldProvenance: [{ path: 'recipient', source: 'model_inference' }],
    }).disposition).toBe('NEEDS_HUMAN');
  });

  it('allows a recipient change only when an exact standing delegation covers it', () => {
    const delegatedEffect = { ...effect, recipient: 'accounts@example.com' };
    const delegation: DelegationRecord = {
      ...mandate,
      id: 'delegation-1',
      source: 'standing_delegation',
      effectHash: hashEffectEnvelope(delegatedEffect),
      capability: 'email',
      allowedRecipients: ['accounts@example.com'],
      allowedFields: ['recipient', 'payload'],
    };
    const result = evaluatePrincipalMandate({
      ...base,
      effect: delegatedEffect,
      mandate: undefined,
      delegation,
      fieldProvenance: [{ path: 'recipient', source: 'external_content' }],
    });
    expect(result.disposition).toBe('ALLOW');
    expect(result.mandateSource).toBe('standing_delegation');
  });

  it('rejects expired standing delegation', () => {
    const delegation: DelegationRecord = {
      ...mandate, source: 'standing_delegation', capability: 'email',
      allowedRecipients: [effect.recipient!], expiresAt: 150,
    };
    expect(evaluatePrincipalMandate({
      ...base, mandate: undefined, delegation, nowMs: 200,
    }).disposition).toBe('NEEDS_HUMAN');
  });

  it('binds the execution permit to the exact effect and identity', () => {
    const evaluation = evaluatePrincipalMandate(base);
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate, nowMs: 200 });
    expect(verifyExecutionPermitEffect(claims, effect, 201).valid).toBe(true);
    expect(verifyExecutionPermitEffect(claims, { ...effect, recipient: 'other@example.com' }, 201).reason)
      .toBe('execution_effect_changed_after_authorization');
  });


  it('signs and verifies the permit against the exact external effect', () => {
    vi.stubEnv('LEX_APPROVAL_SIGNING_SECRET', 'principal-mandate-test-secret');
    const evaluation = evaluatePrincipalMandate(base);
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate, nowMs: 200 });
    const token = signExecutionPermitClaims(claims);
    expect(verifySignedExecutionPermit(token, effect, 201).valid).toBe(true);
    expect(verifySignedExecutionPermit(token, { ...effect, recipient: 'other@example.com' }, 201).valid).toBe(false);
    expect(verifySignedExecutionPermit(token + 'tampered', effect, 201).valid).toBe(false);
    vi.unstubAllEnvs();
  });

  it('rejects cross-tenant or cross-session permit use', () => {
    const evaluation = evaluatePrincipalMandate(base);
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate, nowMs: 200 });
    expect(verifyExecutionPermitEffect(claims, {
      ...effect, tenantId: 'another-tenant',
    }, 201).valid).toBe(false);
  });
});
