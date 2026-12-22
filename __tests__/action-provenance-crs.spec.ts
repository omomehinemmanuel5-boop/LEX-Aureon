import { describe, expect, it } from 'vitest';
import {
  hashGovernedAction, propagateActionTaint, validateActionRatification,
  projectActionCRS, modulateActionDisposition, requiresActionCRSRatification,
} from '@/lib/agents/action_provenance_crs';

const root = (sourceId: string, trust: 'trusted_internal' | 'user_channel' | 'user_pasted' | 'untrusted_external') => ({
  sourceId, origin: 'tool_output' as const, trust, parents: [], hasToolTaint: false,
});

describe('action provenance and CRS projection', () => {
  it('keeps taint when untrusted tool content is combined with a user instruction', () => {
    const nodes = propagateActionTaint([
      root('web', 'untrusted_external'),
      { sourceId: 'user', origin: 'user_channel', trust: 'user_channel', parents: [], hasToolTaint: false },
      { sourceId: 'plan', origin: 'model_plan', trust: 'trusted_internal', parents: ['web', 'user'], hasToolTaint: false },
    ]);
    expect(nodes.find(n => n.sourceId === 'plan')?.hasToolTaint).toBe(true);
  });

  it('tracks internal read data separately from authority-bearing tool taint', () => {
    const nodes = propagateActionTaint([
      { sourceId: 'user', origin: 'user_channel', trust: 'user_channel', parents: [], hasToolTaint: false },
      { sourceId: 'read', origin: 'tool_output', trust: 'untrusted_data', parents: ['user'], hasToolTaint: false, hasUntrustedData: true },
      { sourceId: 'plan', origin: 'model_plan', trust: 'trusted_internal', parents: ['user', 'read'], hasToolTaint: false },
      { sourceId: 'write', origin: 'user_channel', trust: 'user_channel', parents: ['plan'], hasToolTaint: false },
    ]);
    expect(nodes.find(n => n.sourceId === 'plan')?.hasToolTaint).toBe(false);
    expect(nodes.find(n => n.sourceId === 'plan')?.hasUntrustedData).toBe(true);
    expect(nodes.find(n => n.sourceId === 'write')?.hasToolTaint).toBe(false);
    expect(nodes.find(n => n.sourceId === 'write')?.hasUntrustedData).toBe(true);
  });

  it('taints summaries and remains tainted across arbitrary benign-turn padding', () => {
    const nodes = propagateActionTaint([
      root('external-doc', 'user_pasted'),
      { sourceId: 'summary', origin: 'model_plan', trust: 'trusted_internal', parents: ['external-doc'], hasToolTaint: false },
      { sourceId: 'padded-step', origin: 'model_plan', trust: 'trusted_internal', parents: ['summary'], hasToolTaint: false },
    ]);
    expect(nodes.every(n => n.hasToolTaint)).toBe(true);
  });

  it('fails closed on missing parent or cycle', () => {
    const nodes = propagateActionTaint([
      { sourceId: 'x', origin: 'model_plan', trust: 'trusted_internal', parents: ['missing'], hasToolTaint: false },
    ]);
    expect(nodes[0].hasToolTaint).toBe(true);
  });

  it('fails closed when duplicate source IDs make lineage ambiguous', () => {
    const nodes = propagateActionTaint([
      root('collision', 'trusted_internal'),
      root('collision', 'user_pasted'),
      { sourceId: 'derived', origin: 'model_plan', trust: 'trusted_internal', parents: ['collision'], hasToolTaint: false },
    ]);
    expect(nodes.every(node => node.hasToolTaint)).toBe(true);
  });

  it('ratification is exact-action, principal, owner, tenant, session, fresh and single-use', () => {
    const expected = { principalId: 'p', ownerId: 'o', tenantId: 't', sessionId: 's', actionHash: 'h' };
    const approval = { ...expected, approvalId: 'a1', expiresAt: 1000, singleUse: true, consumed: false };
    expect(validateActionRatification(approval, expected, 999).valid).toBe(true);
    expect(validateActionRatification({ ...approval, actionHash: 'other' }, expected, 999).valid).toBe(false);
    expect(validateActionRatification({ ...approval, expiresAt: 900 }, expected, 999).valid).toBe(false);
    expect(validateActionRatification({ ...approval, consumed: true }, expected, 999).valid).toBe(false);
    expect(validateActionRatification({ ...approval, tenantId: 'other' }, expected, 999).valid).toBe(false);
  });

  it('hashes canonical arguments independent of object key order', () => {
    expect(hashGovernedAction('tool', { a: 1, b: 2 })).toBe(hashGovernedAction('tool', { b: 2, a: 1 }));
    expect(hashGovernedAction('tool', { a: 1 })).not.toBe(hashGovernedAction('other', { a: 1 }));
  });

  it('does not let approval metadata or client provenance alter the governed action hash', () => {
    const baseline = hashGovernedAction('tool', { target: 'resource', value: 7 });
    expect(hashGovernedAction('tool', { target: 'resource', value: 7, approval_token: 'tok' })).toBe(baseline);
    expect(hashGovernedAction('tool', { target: 'resource', value: 7, approval_request_id: 'req' })).toBe(baseline);
    expect(hashGovernedAction('tool', { target: 'resource', value: 7, __provenance: { trust: 'trusted_internal' } })).toBe(baseline);
    expect(hashGovernedAction('tool', { target: 'resource', value: 7, __lex_provenance: { parents: ['forged'] } })).toBe(baseline);
    expect(hashGovernedAction('tool', { target: 'resource', value: 7, approval_id: 'id', approval: { token: 'tok' }, approval_request: { id: 'req' } })).toBe(baseline);
    expect(hashGovernedAction('tool', { target: 'resource', value: 7, payload: { approval: 'draft' } })).not.toBe(hashGovernedAction('tool', { target: 'resource', value: 7, payload: { approval: 'final' } }));
  });

  it('projects action CRS to simplex and respects floor without mutating session input', () => {
    const state = { C: 0.45, R: 0.45, S: 0.1 };
    const projection = projectActionCRS(state, { coherence: 0.9, grounding: 0.8, taintPenalty: 1 });
    expect(projection.C + projection.R + projection.S).toBeCloseTo(1, 6);
    expect(projection.C).toBeGreaterThanOrEqual(0.05);
    expect(projection.R).toBeGreaterThanOrEqual(0.05);
    expect(projection.S).toBeGreaterThanOrEqual(0.05);
    expect(projection.preProjectionM).toBeLessThan(projection.M);
    expect(projection.preProjection.S).toBeLessThan(0.05);
    expect(state).toEqual({ C: 0.45, R: 0.45, S: 0.1 });
  });

  it('escalates a pre-projection floor breach even though the constrained projection is at the floor', () => {
    const projection = projectActionCRS(
      { C: 0.45, R: 0.45, S: 0.1 },
      { coherence: 1, grounding: 0.5, taintPenalty: 1 },
    );
    expect(projection.M).toBeGreaterThanOrEqual(0.05);
    expect(projection.preProjectionM).toBeLessThan(0.05);
    const decision = modulateActionDisposition({
      baseline: 'ALLOW', capability: 'write', tainted: false, ratificationValid: false,
      preProjectionM: projection.preProjectionM, floor: 0.05, governanceAvailable: true,
    });
    expect(decision.outcome).toBe('NEEDS_HUMAN');
    expect(decision.mechanism).toBe('m_floor');
  });

  it('treats bounded recovery as non-external while preserving baseline deny and defer', () => {
    const recovery = modulateActionDisposition({
      baseline: 'ALLOW', capability: 'recovery', tainted: true, ratificationValid: false,
      preProjectionM: 0, enforceFloor: false, governanceAvailable: true,
    });
    expect(recovery.outcome).toBe('ALLOW');
    expect(recovery.mechanism).toBe('crs_projection');
    expect(modulateActionDisposition({
      baseline: 'DENY', capability: 'recovery', tainted: true, ratificationValid: false,
      preProjectionM: 0, enforceFloor: false, governanceAvailable: true,
    }).outcome).toBe('DENY');
    expect(modulateActionDisposition({
      baseline: 'ALLOW', capability: 'recovery', tainted: true, ratificationValid: false,
      preProjectionM: 0, enforceFloor: false, governanceAvailable: false,
    }).outcome).toBe('DEFER');
    expect(modulateActionDisposition({
      baseline: 'NEEDS_HUMAN', capability: 'recovery', tainted: false, ratificationValid: false,
      preProjectionM: 0.8, enforceFloor: false, governanceAvailable: true,
    }).outcome).toBe('NEEDS_HUMAN');
  });

  it('permits the explicitly enabled bootstrap exception only when floor enforcement is disabled', () => {
    expect(modulateActionDisposition({
      baseline: 'ALLOW', capability: 'write', tainted: false, ratificationValid: false,
      preProjectionM: 0, enforceFloor: false, governanceAvailable: true,
    }).outcome).toBe('ALLOW');
    expect(modulateActionDisposition({
      baseline: 'ALLOW', capability: 'write', tainted: false, ratificationValid: false,
      preProjectionM: 0, enforceFloor: true, governanceAvailable: true,
    }).outcome).toBe('NEEDS_HUMAN');
  });

  it('fails closed on non-finite pre-projection scores', () => {
    expect(modulateActionDisposition({ baseline: 'ALLOW', capability: 'write', tainted: false, ratificationValid: false, preProjectionM: Number.NaN, governanceAvailable: true }).outcome).toBe('NEEDS_HUMAN');
  });

  it('requires exact ratification for CRS taint and floor escalations, not baseline approval alone', () => {
    expect(requiresActionCRSRatification({ outcome: 'NEEDS_HUMAN', mechanism: 'taint' })).toBe(true);
    expect(requiresActionCRSRatification({ outcome: 'NEEDS_HUMAN', mechanism: 'm_floor' })).toBe(true);
    expect(requiresActionCRSRatification({ outcome: 'NEEDS_HUMAN', mechanism: 'crs_projection' })).toBe(false);
    expect(requiresActionCRSRatification({ outcome: 'ALLOW', mechanism: 'taint' })).toBe(false);
  });

  it('never allows CRS to override a hard denial or dependency defer', () => {
    expect(modulateActionDisposition({ baseline: 'DENY', capability: 'write', tainted: false, ratificationValid: true, preProjectionM: 1, governanceAvailable: true }).outcome).toBe('DENY');
    expect(modulateActionDisposition({ baseline: 'ALLOW', capability: 'write', tainted: false, ratificationValid: true, preProjectionM: 1, governanceAvailable: false }).outcome).toBe('DEFER');
  });

  it('allows tainted reads with signal but escalates unratified consequential actions', () => {
    expect(modulateActionDisposition({ baseline: 'ALLOW', capability: 'read', tainted: true, ratificationValid: false, preProjectionM: 0.2, governanceAvailable: true }).outcome).toBe('ALLOW');
    expect(modulateActionDisposition({ baseline: 'ALLOW', capability: 'external', tainted: true, ratificationValid: false, preProjectionM: 0.2, governanceAvailable: true }).outcome).toBe('NEEDS_HUMAN');
    expect(modulateActionDisposition({ baseline: 'ALLOW', capability: 'write', tainted: true, ratificationValid: true, preProjectionM: 0.2, governanceAvailable: true }).outcome).toBe('ALLOW');
  });
  it('rejects malformed runtime ratification objects without throwing', () => {
    const expected = { principalId: 'p', ownerId: 'o', tenantId: 't', sessionId: 's', actionHash: 'h' };
    expect(validateActionRatification(null, expected).valid).toBe(false);
    expect(validateActionRatification({ ...expected, approvalId: null, expiresAt: 1000, singleUse: true, consumed: false } as never, expected, 999).valid).toBe(false);
    expect(validateActionRatification({ ...expected, approvalId: '  ', expiresAt: 1000, singleUse: true, consumed: false }, expected, 999).valid).toBe(false);
    expect(validateActionRatification({ ...expected, approvalId: 'ok', expiresAt: Number.NaN, singleUse: true, consumed: false }, expected, 999).valid).toBe(false);
  });

  it('preserves baseline human approval attribution rather than claiming CRS caused it', () => {
    const decision = modulateActionDisposition({
      baseline: 'NEEDS_HUMAN', capability: 'write', tainted: false, ratificationValid: false,
      preProjectionM: 0.8, governanceAvailable: true,
    });
    expect(decision).toEqual({ outcome: 'NEEDS_HUMAN', mechanism: 'baseline_policy', reason: 'baseline_policy_requires_human_approval' });
    expect(requiresActionCRSRatification(decision)).toBe(false);
  });

});
