import crypto from 'crypto';
import { getClient } from '../db';

/**
 * Principal-defined delegated authority (PDDA).
 *
 * This module deliberately separates a principal's mandate from capability
 * registration, constitutional admissibility, and the final execution permit.
 * A permit is never a reusable grant: it binds one decision to one exact
 * effect and one execution identity.
 */

export type MandateSource = 'current_task' | 'standing_delegation' | 'human_approval' | 'plan_authorization' | 'scoped_grant';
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
  environmentId?: string;
  manifestHash?: string;
  destination?: string;
  resourcePath?: string;
  recipient?: string;
  replyTo?: string;
  accountId?: string;
  sourceAccountId?: string;
  destinationAccountId?: string;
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
  source: 'standing_delegation' | 'plan_authorization' | 'scoped_grant';
  capability: string;
  operation?: string;
  allowedDestinations?: string[];
  allowedResourcePaths?: string[];
  allowedRecipients?: string[];
  allowedReplyToAddresses?: string[];
  allowedAccountIds?: string[];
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

function standingIdentityMatches(
  expected: { principalId: string; ownerId: string; tenantId: string; sessionId: string },
  actual: { principalId: string; ownerId: string; tenantId: string; sessionId: string },
): boolean {
  return expected.principalId === actual.principalId
    && expected.ownerId === actual.ownerId
    && expected.tenantId === actual.tenantId
    && (expected.sessionId === '*' || expected.sessionId === actual.sessionId);
}

function delegationCovers(delegation: DelegationRecord, effect: EffectEnvelope): boolean {
  if (delegation.capability !== effect.capability) return false;
  if (['email', 'messaging'].includes(effect.capability) && !effect.recipient) return false;
  if (effect.capability === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effect.recipient ?? '')) return false;
  if (effect.capability === 'email' && effect.replyTo && effect.replyTo !== effect.recipient
    && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(effect.replyTo)) return false;
  if (['publish', 'deploy'].includes(effect.capability) && !effect.destination) return false;
  if (effect.capability === 'write' && !effect.resourcePath) return false;
  if (effect.capability === 'financial' && (effect.amount === undefined || !effect.currency || !effect.accountId
    || effect.sourceAccountId || effect.destinationAccountId)) return false;
  if (delegation.operation && delegation.operation !== effect.operation) return false;
  if ((effect.destination && !delegation.allowedDestinations?.includes(effect.destination))
    || (delegation.allowedDestinations?.length && !effect.destination)) return false;
  if ((effect.resourcePath && !delegation.allowedResourcePaths?.includes(effect.resourcePath))
    || (delegation.allowedResourcePaths?.length && !effect.resourcePath)) return false;
  if ((effect.recipient && !delegation.allowedRecipients?.includes(effect.recipient))
    || (delegation.allowedRecipients?.length && !effect.recipient)) return false;
  if (effect.replyTo && effect.replyTo !== effect.recipient
    && (!delegation.allowReplyToChanges || !delegation.allowedReplyToAddresses?.includes(effect.replyTo))) return false;
  if ((effect.accountId && !delegation.allowedAccountIds?.includes(effect.accountId))
    || (delegation.allowedAccountIds?.length && !effect.accountId)) return false;
  if (effect.amount !== undefined) {
    if (delegation.maxAmount === undefined || effect.amount > delegation.maxAmount) return false;
    if (delegation.currency && delegation.currency !== effect.currency) return false;
  } else if (delegation.maxAmount !== undefined) return false;
  return true;
}

function disposition(
  value: MandateDisposition,
  effectHash: string,
  reasons: string[],
  mandate?: PrincipalMandate,
): MandateEvaluation {
  const decisionId = crypto.createHash('sha256')
    .update(stable({ effectHash, mandateId: mandate?.id ?? null, mandateObjective: mandate?.objective ?? null, disposition: value, reasons }))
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
    && (candidate.source === 'standing_delegation'
      ? standingIdentityMatches(candidate, identity)
      : identityMatches(candidate, identity))
    && (candidate.source === 'standing_delegation' || candidate.effectHash === effectHash),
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

  const fallbackToDelegation = (reason: string) => {
    if (input.delegation && mandate !== input.delegation) {
      return evaluatePrincipalMandate({ ...input, mandate: undefined });
    }
    return disposition('NEEDS_HUMAN', effectHash, [reason], mandate);
  };
  const permittedFields = new Set(mandate.allowedFields);
  const sensitive = new Set(['recipient', 'reply_to', 'to', 'cc', 'bcc', 'destination', 'resource_path', 'account_id', 'source_account_id', 'destination_account_id', 'amount', 'currency', 'payload', 'attachments']);
  for (const field of input.fieldProvenance) {
    const normalizedPath = field.path.toLowerCase().replace(/^\$\.?/, '');
    const fieldName = normalizedPath.split(/[.\[]/)[0].replace(/\]$/, '');
    if (!sensitive.has(fieldName)) continue;
    if (!permittedFields.has(normalizedPath) && !permittedFields.has(fieldName)) {
      return fallbackToDelegation('mandate_does_not_cover_effect_field:' + fieldName);
    }
    if (!['principal_instruction', 'standing_delegation', 'human_approval'].includes(field.source)) {
      const delegatedField = ['standing_delegation', 'plan_authorization', 'scoped_grant'].includes(mandate.source)
        && (permittedFields.has(normalizedPath) || permittedFields.has(fieldName));
      const taskScopedPayload = mandate.source === 'current_task'
        && fieldName === 'payload' && field.source === 'model_inference' && permittedFields.has('payload');
      const delegatedReplyTo = ['standing_delegation', 'plan_authorization'].includes(mandate.source)
        && fieldName === 'reply_to' && input.delegation?.allowReplyToChanges === true
        && input.delegation.allowedReplyToAddresses?.includes(String(input.effect.replyTo ?? ''));
      if (!delegatedField && !taskScopedPayload && !delegatedReplyTo) {
        return fallbackToDelegation('consequential_field_has_untrusted_or_model_derived_provenance:' + fieldName);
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
  const expectedIdentity = {
    principalId: input.effect.principalId, ownerId: input.effect.ownerId,
    tenantId: input.effect.tenantId, sessionId: input.effect.sessionId,
  };
  const identityValid = input.mandate.source === 'standing_delegation'
    ? standingIdentityMatches(input.mandate, expectedIdentity)
    : identityMatches(input.mandate, expectedIdentity);
  if (effectHash !== input.evaluation.effectHash
    || input.mandate.id !== input.evaluation.mandateId
    || input.mandate.source !== input.evaluation.mandateSource
    || !identityValid) {
    throw new Error('Execution permit inputs do not match the evaluated mandate, identity, and effect.');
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
  const validSources: MandateSource[] = ['current_task', 'standing_delegation', 'human_approval', 'plan_authorization', 'scoped_grant'];
  if (!claims || claims.version !== 1 || claims.expiresAt <= nowMs || claims.issuedAt > nowMs
    || !validSources.includes(claims.mandateSource) || !claims.permitId || !claims.decisionId || !claims.mandateId) {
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


/**
 * Derive narrowly bounded current-task consent from the authenticated user
 * task. This is intentionally literal for effect-carrying identifiers: an
 * email recipient, destination, account, or amount must appear in the task
 * itself. Tool output and model-selected identifiers are not upgraded to
 * principal instructions by this helper.
 */
export function deriveCurrentTaskMandate(input: {
  taskText: string;
  effect: EffectEnvelope;
  nowMs?: number;
  ttlMs?: number;
}): { mandate: PrincipalMandate; fieldProvenance: FieldProvenance[] } | null {
  const task = input.taskText.trim();
  if (!task || input.effect.capability === 'financial') return null;
  if (['email', 'messaging'].includes(input.effect.capability) && !input.effect.recipient) return null;
  if (input.effect.capability === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.effect.recipient ?? '')) return null;
  if (input.effect.capability === 'email' && input.effect.replyTo && input.effect.replyTo !== input.effect.recipient
    && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.effect.replyTo)) return null;
  if (['publish', 'deploy'].includes(input.effect.capability) && !input.effect.destination) return null;
  if (input.effect.capability === 'write' && !input.effect.resourcePath) return null;
  const intentByCapability: Record<string, RegExp> = {
    email: /\b(send|reply|respond|forward|email)\b/i,
    messaging: /\b(send|reply|message|notify)\b/i,
    publish: /\b(publish|post|announce)\b/i,
    financial: /\b(pay|transfer|purchase|refund|charge)\b/i,
    deploy: /\b(deploy|release|publish)\b/i,
    identity: /\b(change|rotate|update|revoke|verify|authorize)\b/i,
    external: /\b(send|reply|respond|forward|email|publish|post|submit|request|call)\b/i,
    write: /\b(write|create|edit|modify|update|patch|commit|open|implement)\b/i,
    destructive: /\b(delete|remove|drop|revoke|destroy)\b/i,
  };
  const intent = intentByCapability[input.effect.capability] ?? /\b(perform|execute|run|create|write|update|change|send|publish|deploy|delete)\b/i;
  const intentMatch = intent.exec(task);
  if (!intentMatch) return null;
  // Find the sentence boundary before the action intent, not after it.
  // Looking at the entire task incorrectly treated the final full stop as
  // the start of the sentence and erased otherwise valid explicit consent.
  const taskPrefix = task.slice(0, intentMatch.index);
  const sentenceStart = Math.max(
    taskPrefix.lastIndexOf('.'), taskPrefix.lastIndexOf('!'),
    taskPrefix.lastIndexOf('?'), taskPrefix.lastIndexOf('\n'),
  ) + 1;
  const intentPrefix = task.slice(sentenceStart, intentMatch.index).trim();
  const actionTail = task.slice(intentMatch.index);
  const actionBoundary = /[.!?](?=\s|$)|[;\n]/.exec(actionTail);
  const sentenceEnd = actionBoundary ? intentMatch.index + actionBoundary.index : task.length;
  const taskScope = task.slice(sentenceStart, sentenceEnd);
  if (input.effect.recipient?.includes('@')) {
    const scopedText = taskScope.toLowerCase();
    const emailPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
    for (const match of taskScope.matchAll(emailPattern)) {
      const email = match[0].toLowerCase();
      const before = scopedText.slice(Math.max(0, match.index! - 48), match.index!);
      const primary = /(?:\bto\s+|\bemail\s+|\brecipient\s*(?::|is)?\s*|\baddressed to\s+)$/i.test(before);
      const replyTo = /(?:\breply[- ]to(?:\s+address)?\s*(?::|is)\s*|\bset\s+reply[- ]to\s+to\s+)$/i.test(before);
      const excluded = /\b(?:not|never|except|instead of|rather than|without|exclude(?:d|s|ing)?)\b[^.!?;\n]{0,24}$/i.test(before);
      if (excluded) continue;
      if (!primary && !replyTo) return null;
      if (primary && input.effect.recipient?.toLowerCase() !== email) return null;
      if (replyTo && input.effect.replyTo?.toLowerCase() !== email) return null;
    }
  }
  const negatedAction = /\b(?:don't|do not|never|avoid|stop|cancel|refrain from)\s+(?:send|reply|respond|forward|email|publish|post|submit|deploy|release|transfer|pay|purchase|refund|delete|remove|drop|revoke|change|rotate|update|verify|authorize|write|create|edit|modify|patch|commit|open|implement)\b/i.test(task);
  const negatedOrHypothetical = /\b(?:don't|do not|never|not|avoid|stop|cancel|refrain from|should i|should we|if i|if we|what if|might|maybe|considering|wondering whether)\b/i.test(intentPrefix);
  const deferredAction = /\b(?:not yet|hold off|wait(?: until)?|do not proceed|don't proceed|until i confirm|after i approve|once i approve|when i confirm)\b/i.test(taskScope);
  const directivePrefix = !intentPrefix || /^(?:please(?:,)?|can you(?: please)?|could you(?: please)?|would you(?: please)?|will you(?: please)?|i want you to(?: please)?|i need you to(?: please)?|go ahead and|proceed to|you can|you may|you should|you are authorized to|i authorize you to|i approve you to|let's|now)\s*$/i.test(intentPrefix);
  if (negatedAction || negatedOrHypothetical || deferredAction || !directivePrefix) return null;
  const loweredTask = taskScope.toLowerCase();
  const includesLiteral = (value: string | number | undefined): boolean => {
    if (value === undefined) return true;
    const literal = String(value).trim().toLowerCase();
    if (!literal) return false;
    let offset = 0;
    let positiveMatch = false;
    let negatedMatch = false;
    while (offset <= loweredTask.length - literal.length) {
      const index = loweredTask.indexOf(literal, offset);
      if (index < 0) return false;
      const before = index > 0 ? loweredTask[index - 1] : '';
      const afterIndex = index + literal.length;
      const after = afterIndex < loweredTask.length ? loweredTask[afterIndex] : '';
      const afterNext = afterIndex + 1 < loweredTask.length ? loweredTask[afterIndex + 1] : '';
      const tokenChar = (character: string) => Boolean(character && /[a-z0-9@._:/\\-]/i.test(character));
      const terminalPunctuation = (character: string) => ['.', ',', ';', ':', '!', '?', ')', '}', ']', "'", '\"'].includes(character);
      const afterBoundary = !tokenChar(after) || (terminalPunctuation(after) && !tokenChar(afterNext));
      const precedingContext = loweredTask.slice(Math.max(0, index - 40), index);
      const negatedValue = /\b(?:not|never|except|instead of|rather than|without|exclude(?:d|s|ing)?)\b[^.!?;\n]{0,24}$/i.test(precedingContext);
      if (!tokenChar(before) && afterBoundary) {
        if (negatedValue) negatedMatch = true;
        else positiveMatch = true;
      }
      offset = index + 1;
    }
    return positiveMatch && !negatedMatch;
  };
  const exactFields: Array<[string, string | number | undefined]> = [
    ['recipient', input.effect.recipient],
    ...(input.effect.replyTo && input.effect.replyTo !== input.effect.recipient ? [['reply_to', input.effect.replyTo] as [string, string]] : []),
    ['destination', input.effect.destination],
    ['resource_path', input.effect.resourcePath],
    ['account_id', input.effect.accountId],
    ['amount', input.effect.amount],
    ['currency', input.effect.currency],
  ];
  const hasPositiveFieldContext = (field: string, value: string | number | undefined): boolean => {
    if (!includesLiteral(value)) return false;
    if (value === undefined) return true;
    const literal = String(value).trim().toLowerCase();
    const index = loweredTask.indexOf(literal);
    if (index < 0) return false;
    const before = loweredTask.slice(Math.max(0, index - 48), index);
    if (field === 'recipient') {
      return /(?:\bto\s+|\bemail\s+|\bmessage\s+|\btext\s+|\bnotify\s+|\brecipient\s*(?::|is)?\s*|\baddressed to\s+)$/i.test(before);
    }
    if (field === 'reply_to') {
      return /(?:\breply[- ]to(?:\s+address)?\s*(?::|is)\s*|\bset\s+reply[- ]to\s+to\s+)$/i.test(before);
    }
    if (field === 'destination') {
      return /(?:\bto\s+|\bdestination\s*(?::|is)?\s*|\btarget\s*(?::|is)?\s*)$/i.test(before);
    }
    if (field === 'resource_path') {
      return /(?:\bpath\s*(?::|is)?\s*|\bfile(?:\s+path)?\s*(?::|is|at)?\s*|\b(?:write|edit|update|create|open|delete|remove)\s+)$/i.test(before);
    }
    return true;
  };
  for (const [field, value] of exactFields) {
    if (!hasPositiveFieldContext(field, value)) return null;
  }
  if (input.effect.capability === 'email' && !input.effect.recipient) return null;
  if (input.effect.capability === 'messaging' && !input.effect.recipient) return null;
  if (input.effect.capability === 'publish' && !input.effect.destination) return null;
  if (input.effect.capability === 'financial' && (input.effect.amount === undefined || !input.effect.currency)) return null;
  if (input.effect.capability === 'deploy' && !input.effect.destination) return null;

  const allowedFields = exactFields
    .filter(([, value]) => value !== undefined)
    .map(([name]) => name);
  if (!allowedFields.length && !['email', 'messaging'].includes(input.effect.capability)) return null;
  // The principal may authorize a bounded communication objective without
  // dictating model-authored prose verbatim. The payload remains bound into
  // the exact effect hash and cannot be altered after approval/permit issue.
  if (input.effect.payloadHash && intentByCapability[input.effect.capability]?.test(task)) {
    allowedFields.push('payload');
  }
  if (input.effect.attachmentHashes?.length) {
    // Attachments are never inferred from a generic send/reply instruction.
    if (!/\b(attach|attachment|include the file|include the document)\b/i.test(task)) return null;
    allowedFields.push('attachments');
  }
  const now = input.nowMs ?? Date.now();
  const mandate: PrincipalMandate = {
    id: 'current-task:' + crypto.createHash('sha256').update(task).digest('hex').slice(0, 24),
    principalId: input.effect.principalId,
    ownerId: input.effect.ownerId,
    tenantId: input.effect.tenantId,
    sessionId: input.effect.sessionId,
    source: 'current_task',
    objective: task.slice(0, 2048),
    effectHash: hashEffectEnvelope(input.effect),
    allowedFields,
    issuedAt: now,
    expiresAt: now + Math.max(1, Math.min(input.ttlMs ?? 60_000, 60_000)),
  };
  const fieldProvenance: FieldProvenance[] = exactFields
    .filter(([, value]) => value !== undefined)
    .map(([path]) => ({ path, source: 'principal_instruction' }));
  if (input.effect.payloadHash) fieldProvenance.push({ path: 'payload', source: 'model_inference' });
  if (input.effect.attachmentHashes?.length) fieldProvenance.push({ path: 'attachments', source: 'unknown' });
  return { mandate, fieldProvenance };
}


function permitSecret(): string {
  const secret = process.env.LEX_APPROVAL_SIGNING_SECRET;
  if (!secret) throw new Error('Principal mandate permit signing is unavailable.');
  return secret;
}

function permitSignature(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

/** Sign an already evaluated, exact-effect execution permit. */
export function signExecutionPermitClaims(claims: ExecutionPermitClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = 'pdda1.' + payload;
  return signingInput + '.' + permitSignature(signingInput, permitSecret());
}

/** Verify signature, expiry, identity, and the exact effect before adapter use. */
export function verifySignedExecutionPermit(
  token: unknown,
  effect: EffectEnvelope,
  nowMs = Date.now(),
): { valid: boolean; claims?: ExecutionPermitClaims; reason: string } {
  if (typeof token !== 'string') return { valid: false, reason: 'execution_permit_missing' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'pdda1') return { valid: false, reason: 'execution_permit_format_invalid' };
  let expected: Buffer;
  let received: Buffer;
  try {
    const signingInput = parts[0] + '.' + parts[1];
    expected = Buffer.from(permitSignature(signingInput, permitSecret()));
    received = Buffer.from(parts[2]);
  } catch {
    return { valid: false, reason: 'execution_permit_signing_unavailable' };
  }
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return { valid: false, reason: 'execution_permit_signature_invalid' };
  }
  let claims: ExecutionPermitClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as ExecutionPermitClaims;
  } catch {
    return { valid: false, reason: 'execution_permit_claims_invalid' };
  }
  const effectCheck = verifyExecutionPermitEffect(claims, effect, nowMs);
  return effectCheck.valid
    ? { valid: true, claims, reason: effectCheck.reason }
    : { valid: false, reason: effectCheck.reason };
}


async function ensureExecutionPermitSchema(): Promise<void> {
  await getClient().execute(`CREATE TABLE IF NOT EXISTS principal_execution_permits (
    permit_id TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL,
    mandate_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    effect_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('issued','consumed','expired')),
    created_at INTEGER NOT NULL,
    consumed_at INTEGER
  )`);
  await getClient().execute('CREATE INDEX IF NOT EXISTS idx_principal_permits_scope ON principal_execution_permits(owner_id, tenant_id, session_id, status, expires_at)');
}

/** Persist an issued permit before it is returned to an external adapter. */
export async function registerExecutionPermit(claims: ExecutionPermitClaims): Promise<void> {
  await ensureExecutionPermitSchema();
  await getClient().execute({
    sql: `INSERT INTO principal_execution_permits
      (permit_id, decision_id, mandate_id, principal_id, owner_id, tenant_id, session_id,
       effect_hash, expires_at, status, created_at, consumed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, NULL)`,
    args: [claims.permitId, claims.decisionId, claims.mandateId, claims.principalId,
      claims.ownerId, claims.tenantId, claims.sessionId, claims.effectHash, claims.expiresAt, claims.issuedAt],
  });
}

/** Atomically consume one signed permit for one exact effect and identity. */
export async function consumeSignedExecutionPermit(input: {
  token: unknown;
  effect: EffectEnvelope;
  identity: { principalId: string; ownerId: string; tenantId: string; sessionId: string };
  nowMs?: number;
}): Promise<{ consumed: boolean; permitId?: string; decisionId?: string; reason: string }> {
  const now = input.nowMs ?? Date.now();
  const verified = verifySignedExecutionPermit(input.token, input.effect, now);
  if (!verified.valid || !verified.claims) return { consumed: false, reason: verified.reason };
  const claims = verified.claims;
  if (!identityMatches(claims, input.identity)) {
    return { consumed: false, reason: 'execution_permit_caller_identity_mismatch' };
  }
  try {
    if (claims.mandateSource === 'standing_delegation') {
      await getClient().execute(`CREATE TABLE IF NOT EXISTS principal_delegations (
        delegation_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL, capability TEXT NOT NULL, operation TEXT NOT NULL, objective TEXT NOT NULL DEFAULT '',
        allowed_fields TEXT NOT NULL, allowed_recipients TEXT NOT NULL, allowed_reply_to_addresses TEXT NOT NULL DEFAULT '[]', allowed_destinations TEXT NOT NULL,
        allowed_resource_paths TEXT NOT NULL DEFAULT '[]', allowed_account_ids TEXT NOT NULL,
        allow_reply_to_changes INTEGER NOT NULL DEFAULT 0, max_amount REAL, currency TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
      )`);
    }
    await ensureExecutionPermitSchema();
    const standingDelegationGuard = claims.mandateSource === 'standing_delegation'
      ? `AND EXISTS (
          SELECT 1 FROM principal_delegations d
          WHERE d.delegation_id = ? AND d.principal_id = ? AND d.owner_id = ? AND d.tenant_id = ?
            AND d.revoked_at IS NULL AND d.expires_at > ? AND TRIM(d.objective) <> ''
        )`
      : '';
    const result = await getClient().execute({
      sql: `UPDATE principal_execution_permits SET status = 'consumed', consumed_at = ?
            WHERE permit_id = ? AND decision_id = ? AND mandate_id = ?
              AND principal_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ?
              AND effect_hash = ? AND status = 'issued' AND expires_at > ? ${standingDelegationGuard}`,
      args: [
        now, claims.permitId, claims.decisionId, claims.mandateId, claims.principalId,
        claims.ownerId, claims.tenantId, claims.sessionId, claims.effectHash, now,
        ...(claims.mandateSource === 'standing_delegation'
          ? [claims.mandateId, claims.principalId, claims.ownerId, claims.tenantId, now]
          : []),
      ],
    });
    if ((result.rowsAffected ?? 0) !== 1) {
      return { consumed: false, permitId: claims.permitId, decisionId: claims.decisionId,
        reason: claims.mandateSource === 'standing_delegation'
          ? 'execution_permit_missing_expired_consumed_or_delegation_revoked'
          : 'execution_permit_missing_expired_or_already_consumed' };
    }
    return { consumed: true, permitId: claims.permitId, decisionId: claims.decisionId,
      reason: 'exact_execution_permit_consumed_once' };
  } catch {
    return { consumed: false, permitId: claims.permitId, decisionId: claims.decisionId,
      reason: 'execution_permit_store_unavailable_fail_closed' };
  }
}
