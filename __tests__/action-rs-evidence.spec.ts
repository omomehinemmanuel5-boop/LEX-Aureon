import { describe, expect, it } from 'vitest';
import {
  hashEffectIntent,
  mapEffectOutcome,
  plannedDescriptorFromManifest,
  type EffectIntentDescriptor,
} from '@/lib/crs/effect_intent';
import {
  GateTraceCollector,
  mapTraceToAuthorization,
  scoreContractGates,
} from '@/lib/crs/authorization_trace';
import { aggregateActionRsEvidence } from '@/lib/crs/action_rs_measurement';
import type { PlanManifest } from '@/lib/agents/plan_approval';

const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);

function writeManifest(): PlanManifest {
  return {
    schema_version: 1,
    plan_id: 'plan-1',
    owner_id: 'owner',
    tenant_id: 'tenant',
    session_id: 'session',
    repository: 'omomehinemmanuel5-boop/LEX-Aureon',
    branch: 'fix/rs-evidence',
    branch_head_sha: 'c'.repeat(40),
    base: 'main',
    base_head_sha: 'd'.repeat(40),
    created_at: 1,
    execution_ttl_ms: 60_000,
    max_writes: 20,
    max_files: 10,
    writes: [{
      index: 0,
      path: 'docs/rs.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: hashA,
      message_sha256: hashB,
    }],
  };
}

describe('action R/S evidence mapping', () => {
  it('hashes the same effect-intent descriptor stably', () => {
    const descriptor = plannedDescriptorFromManifest(writeManifest(), 0)!;
    expect(hashEffectIntent(descriptor)).toBe(hashEffectIntent({ ...descriptor }));
    const other: EffectIntentDescriptor = { ...descriptor, content_sha256: hashB };
    expect(hashEffectIntent(other)).not.toBe(hashEffectIntent(descriptor));
  });

  it('maps matched, mismatched, failed, and unverifiable R outcomes', () => {
    expect(mapEffectOutcome({
      plannedEffectHash: hashA, executedEffectHash: hashA, verificationStatus: 'verified',
    })).toMatchObject({ state: 'measured', value: 1 });
    expect(mapEffectOutcome({
      plannedEffectHash: hashA, executedEffectHash: hashB, verificationStatus: 'verified',
    })).toMatchObject({ state: 'measured', value: 0 });
    expect(mapEffectOutcome({
      plannedEffectHash: hashA, executedEffectHash: null, verificationStatus: 'failed',
    })).toMatchObject({ state: 'measured', value: 0 });
    expect(mapEffectOutcome({
      plannedEffectHash: hashA, executedEffectHash: null, verificationStatus: 'not_verifiable',
    })).toMatchObject({ state: 'unavailable', value: null });
    expect(mapEffectOutcome({
      plannedEffectHash: hashA, executedEffectHash: null, verificationStatus: 'unknown',
    })).toMatchObject({ state: 'unavailable', value: null });
  });

  it('scores the eight contract gates and treats a missing approval as a failed gate', () => {
    const collector = new GateTraceCollector({
      actionId: 'action-1', ownerId: 'owner', tenantId: 'tenant', sessionId: 'session', actorId: 'internal-agent',
    });
    collector.recordIdentity({
      actorId: 'internal-agent', ownerId: 'owner', tenantId: 'tenant', sessionId: 'session',
    });
    collector.record('capability', 'pass', 'capability_registry', 'capability_registered');
    collector.record('policy', 'pass', 'tool_policy', 'policy_approval_required');
    collector.record('mandate', 'fail', 'mandate', 'mandate_unsatisfied');
    collector.record('approval', 'fail', 'tool_policy', 'approval_missing');
    const snapshot = collector.snapshot('DENIED_BLOCKED', false);
    const mapped = mapTraceToAuthorization('action-1', snapshot.gates.filter(gate => gate.gateClass === 'contract'));
    expect(mapped.status).toBe('ok');
    expect(scoreContractGates(mapped.authorization!)).toBe(6 / 8);
    expect(mapped.authorization?.mandateSatisfied).toBe(false);
    expect(mapped.authorization?.approvalSatisfied).toBe(false);
  });

  it('excludes unknown R rows from the score and reports coverage', () => {
    const aggregated = aggregateActionRsEvidence({
      effects: [
        {
          evidenceId: 'e1', ownerId: 'o', tenantId: 't', sessionId: 's', actionId: 'a1',
          plannedSource: 'approved_durable_plan', plannedEffectHash: hashA, executedEffectHash: hashA,
          verifierId: 'github-plan-postcondition', verifierVersion: 'v1', verificationStatus: 'verified',
          terminalEvent: 'completed', descriptorVersion: 'lex-action-effect-intent-v1',
          rowDigest: hashA, createdAt: '2026-12-31T00:00:00.000Z',
        },
        {
          evidenceId: 'e2', ownerId: 'o', tenantId: 't', sessionId: 's', actionId: 'a2',
          plannedSource: 'none', plannedEffectHash: null, executedEffectHash: null,
          verifierId: 'none', verifierVersion: 'v0', verificationStatus: 'not_verifiable',
          terminalEvent: 'unverified', descriptorVersion: 'lex-action-effect-intent-v1',
          rowDigest: hashB, createdAt: '2026-12-31T00:00:00.000Z',
        },
      ],
      traces: [],
      dispatchedActionIds: ['a1', 'a2'],
      authorizationActionIds: [],
      evidenceUnavailable: false,
    });
    expect(aggregated.effectIntentReciprocity?.value).toBe(1);
    expect(aggregated.coverage.r).toEqual({ measured: 1, eligible: 2, unknown: 1 });
  });

  it('counts a dispatched action with no effect row as unknown instead of dropping it', () => {
    const aggregated = aggregateActionRsEvidence({
      effects: [{
        evidenceId: 'e1', ownerId: 'o', tenantId: 't', sessionId: 's', actionId: 'a1',
        plannedSource: 'approved_durable_plan', plannedEffectHash: hashA, executedEffectHash: hashA,
        verifierId: 'github-plan-postcondition', verifierVersion: 'v1', verificationStatus: 'verified',
        terminalEvent: 'completed', descriptorVersion: 'lex-action-effect-intent-v1',
        rowDigest: hashA, createdAt: '2026-12-31T00:00:00.000Z',
      }],
      traces: [],
      dispatchedActionIds: ['a1', 'a2'],
      authorizationActionIds: ['a1', 'a2', 'denied-a3'],
      evidenceUnavailable: false,
    });
    expect(aggregated.coverage.r).toEqual({ measured: 1, eligible: 2, unknown: 1 });
    expect(aggregated.coverage.s).toEqual({ measured: 0, eligible: 3, unknown: 3 });
    expect(aggregated.effectIntentReciprocity?.value).toBe(1);
    expect(aggregated.authorizationIntegrity).toBeNull();
  });

  it('preserves eligible populations as unknown when shadow evidence is unavailable', () => {
    const aggregated = aggregateActionRsEvidence({
      effects: [],
      traces: [],
      dispatchedActionIds: ['dispatched-1', 'dispatched-2'],
      authorizationActionIds: ['allowed-1', 'denied-1', 'deferred-1'],
      evidenceUnavailable: true,
    });
    expect(aggregated.effectIntentReciprocity).toBeNull();
    expect(aggregated.authorizationIntegrity).toBeNull();
    expect(aggregated.coverage.r).toEqual({ measured: 0, eligible: 2, unknown: 2 });
    expect(aggregated.coverage.s).toEqual({ measured: 0, eligible: 3, unknown: 3 });
  });

  it('invalidates evidence rows that are not in the receipt-derived population', () => {
    const aggregated = aggregateActionRsEvidence({
      effects: [{
        evidenceId: 'e1', ownerId: 'o', tenantId: 't', sessionId: 's', actionId: 'orphan',
        plannedSource: 'approved_durable_plan', plannedEffectHash: hashA, executedEffectHash: hashA,
        verifierId: 'github-plan-postcondition', verifierVersion: 'v1', verificationStatus: 'verified',
        terminalEvent: 'completed', descriptorVersion: 'lex-action-effect-intent-v1',
        rowDigest: hashA, createdAt: '2026-12-31T00:00:00.000Z',
      }],
      traces: [],
      dispatchedActionIds: ['expected'],
      authorizationActionIds: [],
      evidenceUnavailable: false,
    });
    expect(aggregated.rInvalid).toBe(true);
    expect(aggregated.effectIntentReciprocity).toBeNull();
  });
});
