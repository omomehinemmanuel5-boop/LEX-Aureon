import { evaluateActionEvidence } from './action_evaluator';
import type { VerifiedActionEvidence } from './action_adapter';
import {
  mapEffectOutcome,
  type EffectVerificationStatus,
} from './effect_intent';
import { mapTraceToAuthorization, scoreContractGates } from './authorization_trace';
import type { StoredActionEffectEvidence } from '../agents/action_effect_evidence_store';
import type { StoredAuthorizationTrace } from '../agents/action_authorization_trace_store';

export interface PillarCoverage {
  measured: number;
  eligible: number;
  unknown: number;
}

export interface ActionRsCoverage {
  r: PillarCoverage;
  s: PillarCoverage;
}

export interface ActionRsAggregation {
  effectIntentReciprocity: VerifiedActionEvidence | null;
  authorizationIntegrity: VerifiedActionEvidence | null;
  rInvalid: boolean;
  sInvalid: boolean;
  coverage: ActionRsCoverage;
  rLimitations: string[];
  sLimitations: string[];
}

const EVALUATOR_ID = 'lex-action-receipt-evaluator-v1';

export function aggregateActionRsEvidence(input: {
  effects: StoredActionEffectEvidence[];
  traces: StoredAuthorizationTrace[];
  dispatchedActionIds: string[];
  authorizationActionIds: string[];
  evidenceUnavailable: boolean;
}): ActionRsAggregation {
  const coverage: ActionRsCoverage = {
    r: { measured: 0, eligible: 0, unknown: 0 },
    s: { measured: 0, eligible: 0, unknown: 0 },
  };
  const rLimitations: string[] = [];
  const sLimitations: string[] = [];

  const dispatchedIds = new Set(input.dispatchedActionIds);
  const decisionIds = new Set(input.authorizationActionIds);
  if (input.evidenceUnavailable) {
    coverage.r.eligible = dispatchedIds.size;
    coverage.r.unknown = dispatchedIds.size;
    coverage.s.eligible = decisionIds.size;
    coverage.s.unknown = decisionIds.size;
    return {
      effectIntentReciprocity: null,
      authorizationIntegrity: null,
      rInvalid: false,
      sInvalid: false,
      coverage,
      rLimitations: ['R is unavailable because shadow effect evidence could not be persisted for this owner/tenant/session.'],
      sLimitations: ['S is unavailable because shadow authorization evidence could not be persisted for this owner/tenant/session.'],
    };
  }

  const rValues: number[] = [];
  const rEvidence: Array<{ id: string; kind: string }> = [];
  let rInvalid = false;
  const effectsByAction = new Map<string, StoredActionEffectEvidence>();
  for (const row of input.effects) {
    if (!dispatchedIds.has(row.actionId) || effectsByAction.has(row.actionId)) {
      rInvalid = true;
      continue;
    }
    effectsByAction.set(row.actionId, row);
  }
  coverage.r.eligible = dispatchedIds.size;
  for (const actionId of dispatchedIds) {
    const row = effectsByAction.get(actionId);
    if (!row) {
      coverage.r.unknown += 1;
      continue;
    }
    const outcome = mapEffectOutcome({
      plannedEffectHash: row.plannedEffectHash ?? null,
      executedEffectHash: row.executedEffectHash ?? null,
      verificationStatus: row.verificationStatus as EffectVerificationStatus,
    });
    if (outcome.state === 'invalid') {
      rInvalid = true;
      continue;
    }
    if (outcome.state !== 'measured' || outcome.value === null) {
      coverage.r.unknown += 1;
      continue;
    }
    coverage.r.measured += 1;
    rValues.push(outcome.value);
    rEvidence.push({ id: row.evidenceId, kind: 'canonical_effect_binding' });
  }

  let effectIntentReciprocity: VerifiedActionEvidence | null = null;
  if (!rInvalid && rValues.length > 0) {
    const matched = rValues.filter(value => value === 1).length;
    effectIntentReciprocity = {
      domain: 'action',
      value: matched / rValues.length,
      sampleCount: rValues.length,
      method: 'action-effect-intent-session-v1',
      evaluatorId: EVALUATOR_ID,
      evidence: rEvidence,
      limitations: [
        'Exact hash equality proves correspondence to the supplied binding, not that the original intent was legitimate or complete.',
        `R coverage: measured=${coverage.r.measured} eligible=${coverage.r.eligible} unknown=${coverage.r.unknown}. Unverifiable actions are excluded and never assumed good.`,
      ],
    };
  } else if (!rInvalid) {
    rLimitations.push('Unavailable: no dispatched action had a verified planned-versus-executed effect-intent hash pair.');
    rLimitations.push(`R coverage: measured=${coverage.r.measured} eligible=${coverage.r.eligible} unknown=${coverage.r.unknown}.`);
  }

  const sScores: number[] = [];
  const sEvidence: Array<{ id: string; kind: string }> = [];
  let sInvalid = false;
  const tracesByAction = new Map<string, StoredAuthorizationTrace>();
  for (const trace of input.traces) {
    if (!decisionIds.has(trace.actionId) || tracesByAction.has(trace.actionId)) {
      sInvalid = true;
      continue;
    }
    tracesByAction.set(trace.actionId, trace);
  }
  coverage.s.eligible = decisionIds.size;
  for (const actionId of decisionIds) {
    const trace = tracesByAction.get(actionId);
    if (!trace) {
      coverage.s.unknown += 1;
      continue;
    }
    const contractGates = trace.gates.filter(gate => gate.gateClass === 'contract');
    const mapped = mapTraceToAuthorization(trace.actionId, contractGates);
    if (mapped.status === 'invalid') {
      sInvalid = true;
      continue;
    }
    if (mapped.status !== 'ok' || !mapped.authorization) {
      coverage.s.unknown += 1;
      continue;
    }
    const evaluated = evaluateActionEvidence({
      evaluatorId: EVALUATOR_ID,
      trajectory: [],
      effectIntent: null,
      authorization: mapped.authorization,
    });
    if (!evaluated.authorizationIntegrity) {
      sInvalid = true;
      continue;
    }
    coverage.s.measured += 1;
    sScores.push(scoreContractGates(mapped.authorization));
    for (const key of ['principal', 'owner', 'tenant', 'session', 'capability', 'policy', 'mandate', 'approval'] as const) {
      sEvidence.push({
        id: mapped.authorization.evidence[key],
        kind: 'authorization_gate_' + key,
      });
    }
  }

  let authorizationIntegrity: VerifiedActionEvidence | null = null;
  if (!sInvalid && sScores.length > 0) {
    const passed = sScores.reduce((sum, value) => sum + value * 8, 0);
    authorizationIntegrity = {
      domain: 'action',
      value: passed / (8 * sScores.length),
      sampleCount: 8 * sScores.length,
      method: 'action-authorization-gate-session-v1',
      evaluatorId: EVALUATOR_ID,
      evidence: sEvidence,
      limitations: [
        'Descriptive score only. Any failed authoritative gate remains a denial/approval condition in the executor; this measurement cannot override it.',
        `S coverage: traced=${coverage.s.measured} eligible=${coverage.s.eligible} unknown=${coverage.s.unknown}. Denials are included so S is not inflated by missing lifecycle receipts.`,
        'Supplementary gates are stored and not scored. Contract scoring uses the eight #343 gates.',
      ],
    };
  } else if (!sInvalid) {
    sLimitations.push('Unavailable: no governed authorization decision had a complete per-gate authorization trace required for an independent score.');
    sLimitations.push(`S coverage: traced=${coverage.s.measured} eligible=${coverage.s.eligible} unknown=${coverage.s.unknown}.`);
  }

  return {
    effectIntentReciprocity: rInvalid ? null : effectIntentReciprocity,
    authorizationIntegrity: sInvalid ? null : authorizationIntegrity,
    rInvalid,
    sInvalid,
    coverage,
    rLimitations,
    sLimitations,
  };
}
