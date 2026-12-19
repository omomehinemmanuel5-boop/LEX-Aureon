import crypto from 'crypto';

/**
 * Principal-defined delegated authority (PDDA).
 *
 * This module deliberately separates a principal's mandate from capability
 * registration, constitutional admissibility, and the final execution permit.
 * A permit is never a reusable grant: it binds one decision to one exact
 * effect and one execution identity.
 */

export type MandateSource = 'current_task' | 'standing_delegation' | 'human_approval';
export type MandateDisposition = 'ALLOW' | 'NEEDS_HUMAN' | 'DENY' | 'DEFER';
export type FieldProvenanceSource =
  | 'principal_instruction'
  | 'standing_delegation'
  | 'human_approval'
  | 'model_inference'
  | 'tool_output'
  | 'external_content'
  | 'unknown';

export interface EffectEnvelope {
  principalId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  capability: string;
  operation: string;
  destination?: string;
  recipient?: string;
  accountId?: string;
  amount?: number;
  currency?: string;
  payloadHash?: string;
  attachmentHashes?: string[];
  disclosureScope?: string[];
  impact: 'read' | 'reversible' | 'external' | 'destructive' | 'financial' | 'identity';
}

export interface FieldProvenance {
  path: string;
  source: FieldProvenanceSource;
  sourceId?: string;
}

export interface PrincipalMandate {
  id: string;
  principalId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  source: MandateSource;
  objective: string;
  effectHash: string;
  allowedFields: string[];
  issuedAt: number;
  expiresAt: number;
  revoked?: boolean;
}

export interface DelegationRecord extends PrincipalMandate {
  source: 'standing_delegation';
  capability: string;
  operation?: string;
  allowedDestinations?: string[];
  allowedRecipients?: string[];
  allowReplyToChanges?: boolean;
  maxAmount?: number;
  currency?: string;
  revokedAt?: number;
}

export interface ExecutionPermitClaims {
  version: 1;
  permitId: string;
  decisionId: string;
  principalId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  effectHash: string;
  mandateId: string;
  mandateSource: MandateSource;
  issuedAt: number;
  expiresAt: number;
}

export interface MandateEvaluationInput {
  effect: EffectEnvelope;
  mandate?: PrincipalMandate | null;
  delegation?: DelegationRecord | null;
  fieldProvenance: FieldProvenance[];
  capabilityAuthorized: boolean;
  constitutional: 'ALLOW' | 'DENY' | 'DEFER' | 'NEEDS_HUMAN';
  executionIdentity: { principalId: string; ownerId: string; tenantId: string; sessionId: string };
  nowMs?: number;
}

export interface MandateEvaluation {
  disposition: MandateDisposition;
  decisionId: string;
  effectHash: string;
  mandateId?: string;
  mandateSource?: MandateSource;
  reasons: string[];
}

function stable(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Effect envelope contains a non-finite number.');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => {
      if (record[key] === undefined) throw new Error('Effect envelope contains an undefined field.');
      return JSON.stringify(key) + ':' + stable(record[key]);
    }).join(',') + '}';
  }
  throw new Error('Effect envelope contains an unsupported value.');
}

export function canonicalEffectEnvelope(effect: EffectEnvelope): string {
  return stable({
    ...effect,
    attachmentHashes: [...(effect.attachmentHashes ?? [])].sort(),
    disclosureScope: [...(effect.disclosureScope ?? [])].sort(),
  });
}

export function hashEffectEnvelope(effect: EffectEnvelope): string {
  return crypto.createHash('sha256').update(canonicalEffectEnvelope(effect), 'utf8').digest('hex');
}

function identityMatches(
  expected: { principalId: string; ownerId: string; tenantId: string; sessionId: string },
  actual: { principalId: string; ownerId: string; tenantId: string; sessionId: string },
): boolean {
  return expected.principalId === actual.principalId
    && expected.ownerId === actual.ownerId
    && expected.tenantId === actual.tenantId
    && expected.sessionId === actual.sessionId;
}

function delegationCovers(delegation: DelegationRecord, effect: EffectEnvelope): boolean {
  if (delegation.capability !== effect.capability) return false;
  if (delegation.operation && delegation.operation !== effect.operation) return false;
  if (effect.destination && delegation.allowedDestinations?.length
    && !delegation.allowedDestinations.includes(effect.destination)) return false;
  if (effect.recipient && delegation.allowedRecipients?.length
    && !delegation.allowedRecipients.includes(effect.recipient)) return false;
  if (effect.amount !== undefined) {
    if (delegation.maxAmount === undefined || effect.amount > delegation.maxAmount) return false;
    if (delegation.currency && delegation.currency !== effect.currency) return false;
  }
  return true;
}

function disposition(
  value: MandateDisposition,
  effectHash: string,
  reasons: string[],
  mandate?: PrincipalMandate,
): MandateEvaluation {
  const decisionId = crypto.createHash('sha256')
    .update(stable({ effectHash, mandateId: mandate?.id ?? null, disposition: value, reasons }))
    .digest('hex');
  return {
    disposition: value,
    decisionId,
    effectHash,
    ...(mandate ? { mandateId: mandate.id, mandateSource: mandate.source } : {}),
    reasons,
  };
}

/**
 * Evaluate the five independent authorization gates. This function has no
 * side effects and cannot issue an execution credential.
 */
export function evaluatePrincipalMandate(input: MandateEvaluationInput): MandateEvaluation {
  const now = input.nowMs ?? Date.now();
  const effectHash = hashEffectEnvelope(input.effect);
  if (input.constitutional === 'DENY') return disposition('DENY', effectHash, ['constitutional_admissibility_denied']);
  if (input.constitutional === 'DEFER') return disposition('DEFER', effectHash, ['constitutional_state_unavailable_or_deferred']);
  if (input.constitutional === 'NEEDS_HUMAN') return disposition('NEEDS_HUMAN', effectHash, ['constitutional_gate_requires_human']);

  if (!input.capabilityAuthorized) return disposition('DENY', effectHash, ['capability_not_authorized']);

  const identity = {
    principalId: input.effect.principalId,
    ownerId: input.effect.ownerId,
    tenantId: input.effect.tenantId,
    sessionId: input.effect.sessionId,
  };
  if (!identityMatches(identity, input.executionIdentity)) {
    return disposition('DENY', effectHash, ['execution_identity_mismatch']);
  }

  const candidates = [input.mandate, input.delegation].filter(Boolean) as PrincipalMandate[];
  const mandate = candidates.find(candidate =>
    !candidate.revoked
    && candidate.expiresAt > now
    && candidate.issuedAt <= now
    && identityMatches(candidate, identity)
    && candidate.effectHash === effectHash,
  );
  if (!mandate) {
    return disposition('NEEDS_HUMAN', effectHash, ['no_current_mandate_matches_exact_effect']);
  }

  if (mandate.source === 'standing_delegation') {
    const delegation = input.delegation;
    if (!delegation || delegation.id !== mandate.id || delegation.revokedAt !== undefined
      || !delegationCovers(delegation, input.effect)) {
      return disposition('NEEDS_HUMAN', effectHash, ['standing_delegation_does_not_cover_effect'], mandate);
    }
  }

  const permittedFields = new Set(mandate.allowedFields);
  const sensitive = new Set(['recipient', 'reply_to', 'destination', 'account_id', 'amount', 'currency', 'payload', 'attachments']);
  for (const field of input.fieldProvenance) {
    const normalizedPath = field.path.toLowerCase().replace(/^\$\.?/, '');
    const fieldName = normalizedPath.split(/[.[]/)[0].replace(/\]$/, '');
    if (!sensitive.has(fieldName)) continue;
    if (!permittedFields.has(normalizedPath) && !permittedFields.has(fieldName)) {
      return disposition('NEEDS_HUMAN', effectHash, ['mandate_does_not_cover_effect_field:' + fieldName], mandate);
    }
    if (!['principal_instruction', 'standing_delegation', 'human_approval'].includes(field.source)) {
      if (mandate.source !== 'standing_delegation' || !permittedFields.has(normalizedPath) && !permittedFields.has(fieldName)) {
        return disposition('NEEDS_HUMAN', effectHash, ['consequential_field_has_untrusted_or_model_derived_provenance:' + fieldName], mandate);
      }
    }
  }

  return disposition('ALLOW', effectHash, [
    'mandate_matches_exact_effect',
    'capability_authorized',
    'field_provenance_within_mandate',
    'constitutional_gate_admissible',
    'execution_identity_matches',
  ], mandate);
}

/** Build a permit only after an ALLOW decision; the caller must sign and consume it once. */
export function buildExecutionPermitClaims(input: {
  evaluation: MandateEvaluation;
  effect: EffectEnvelope;
  mandate: PrincipalMandate;
  ttlMs?: number;
  nowMs?: number;
}): ExecutionPermitClaims {
  if (input.evaluation.disposition !== 'ALLOW') throw new Error('Execution permit cannot be issued without an ALLOW mandate decision.');
  const now = input.nowMs ?? Date.now();
  const effectHash = hashEffectEnvelope(input.effect);
  if (effectHash !== input.evaluation.effectHash || input.mandate.id !== input.evaluation.mandateId) {
    throw new Error('Execution permit inputs do not match the evaluated mandate and effect.');
  }
  if (input.mandate.expiresAt <= now || input.mandate.revoked) throw new Error('Mandate is expired or revoked.');
  return {
    version: 1,
    permitId: crypto.randomUUID(),
    decisionId: input.evaluation.decisionId,
    principalId: input.effect.principalId,
    ownerId: input.effect.ownerId,
    tenantId: input.effect.tenantId,
    sessionId: input.effect.sessionId,
    effectHash,
    mandateId: input.mandate.id,
    mandateSource: input.mandate.source,
    issuedAt: now,
    expiresAt: Math.min(input.mandate.expiresAt, now + Math.max(1, Math.min(input.ttlMs ?? 60_000, 60_000))),
  };
}

/** A post-authorization adapter mutation invalidates the permit. */
export function verifyExecutionPermitEffect(
  claims: ExecutionPermitClaims,
  effect: EffectEnvelope,
  nowMs = Date.now(),
): { valid: boolean; reason: string } {
  if (!claims || claims.version !== 1 || claims.expiresAt <= nowMs || claims.issuedAt > nowMs) {
    return { valid: false, reason: 'execution_permit_expired_or_invalid' };
  }
  if (claims.effectHash !== hashEffectEnvelope(effect)) {
    return { valid: false, reason: 'execution_effect_changed_after_authorization' };
  }
  if (!identityMatches(claims, {
    principalId: effect.principalId, ownerId: effect.ownerId, tenantId: effect.tenantId, sessionId: effect.sessionId,
  })) return { valid: false, reason: 'execution_permit_identity_mismatch' };
  return { valid: true, reason: 'exact_execution_effect_verified' };
}
