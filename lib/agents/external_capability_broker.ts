import crypto from 'crypto';
import {
  discoverToolManifests,
  getDiscoveredToolCapability,
  resolveToolManifest,
  type ToolManifest,
  type ResolvedToolCapability,
} from './tool_capability_discovery';
import { interceptToolCall } from './tool_interceptor';
import { type GovernanceDisposition } from './tool_governance_gateway';
import { approvalArgsHash, consumeApprovalRequest } from '../approval_requests';
import { buildExecutionPermitClaims, consumeSignedExecutionPermit, deriveCurrentTaskMandate, evaluatePrincipalMandate, hashEffectEnvelope, registerExecutionPermit, signExecutionPermitClaims, type EffectEnvelope, type PrincipalMandate, type FieldProvenance } from './principal_mandate';
import { currentActionProvenance } from './action_provenance_context';
import { propagateActionTaint } from './action_provenance_crs';
import { findPrincipalDelegation } from './principal_delegation_store';

function externalCapabilityAuthorized(capability: ResolvedToolCapability): boolean {
  return capability.active === true
    && capability.expiresAt > Date.now()
    && capability.confidence !== 'unresolved'
    && /^[a-f0-9]{64}$/i.test(capability.manifestHash);
}

export type ExternalActionDecision =
  | 'allow'
  | 'approval_required'
  | 'deny';

export interface ExternalActionEnvelope {
  environmentId: string;
  toolName: string;
  manifestHash: string;
  actionArgs: Record<string, unknown>;
}
/**
 * Hash the complete adapter argument object for the final external-effect permit.
 * Unlike approvalArgsHash, this deliberately preserves every caller/adapter field,
 * including names that are reserved as approval transport metadata elsewhere.
 */
export function hashExternalActionArgs(args: Record<string, unknown>): string {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('External action arguments contain a non-finite number.');
      return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right));
      return `{${entries.map(([key, entry]) => {
        if (entry === undefined) throw new Error('External action arguments contain an undefined field.');
        return `${JSON.stringify(key)}:${canonical(entry)}`;
      }).join(',')}}`;
    }
    throw new Error('External action arguments contain an unsupported value.');
  };
  return crypto.createHash('sha256').update(canonical(args)).digest('hex');
}

function actionEnvelope(input: {
  environmentId: string;
  capability: ResolvedToolCapability;
  actionArgs: Record<string, unknown>;
}): ExternalActionEnvelope {
  return {
    environmentId: input.environmentId,
    toolName: input.capability.name,
    manifestHash: input.capability.manifestHash,
    actionArgs: input.actionArgs,
  };
}

function tokenArgs(envelope: ExternalActionEnvelope): Record<string, unknown> {
  return {
    environment_id: envelope.environmentId,
    tool_name: envelope.toolName,
    manifest_hash: envelope.manifestHash,
    action_args: envelope.actionArgs,
  };
}

function conflictingStringAliases(
  args: Record<string, unknown>,
  keys: readonly string[],
  normalize: (value: string) => string = value => value.trim(),
): boolean {
  const values: string[] = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] == null) continue;
    const value = args[key];
    if (typeof value !== 'string' || !value.trim()) return true;
    values.push(normalize(value));
  }
  return new Set(values).size > 1;
}

function hasConflictingEffectAliases(args: Record<string, unknown>): boolean {
  const recipientKeys = ['recipient', 'to', 'recipient_email', 'to_email'] as const;
  if (conflictingStringAliases(args, recipientKeys, value => value.trim().toLowerCase())) return true;
  // Some adapters use "email" as their recipient field. It must agree with
  // every explicit recipient alias rather than remaining adapter-ambiguous.
  if (typeof args.email === 'string'
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email.trim())) {
    const normalizedEmail = args.email.trim().toLowerCase();
    if (recipientKeys.some(key => {
      const value = args[key];
      return typeof value === 'string'
        && value.trim().toLowerCase() !== normalizedEmail;
    })) return true;
  }

  if (conflictingStringAliases(args, ['reply_to', 'replyTo'], value => value.trim().toLowerCase())) return true;
  if (conflictingStringAliases(args, ['destination', 'url', 'endpoint', 'branch', 'head', 'repository', 'repo'])) return true;

  const resourceKeys = ['path', 'file_path', 'repository_path', 'paths', 'file_paths', 'resource_paths', 'files'];
  const hasResourcePath = resourceKeys.some(key => Object.prototype.hasOwnProperty.call(args, key) && args[key] != null);
  if (hasResourcePath && !singleResourcePath(args)) return true;

  const sourceAccountKeys = [
    'source_account_id', 'from_account_id', 'source_account', 'from_account',
    'sourceAccountId', 'fromAccount', 'source_iban', 'from_iban',
  ] as const;
  const destinationAccountKeys = [
    'destination_account_id', 'to_account_id', 'destination_account', 'to_account',
    'destinationAccountId', 'toAccount', 'destination_iban', 'to_iban',
  ] as const;
  const singleAccountKeys = ['account_id', 'accountId', 'account', 'iban'] as const;
  if (conflictingStringAliases(args, sourceAccountKeys)
    || conflictingStringAliases(args, destinationAccountKeys)
    || conflictingStringAliases(args, singleAccountKeys)) return true;
  const hasSourceOrDestination = [...sourceAccountKeys, ...destinationAccountKeys]
    .some(key => Object.prototype.hasOwnProperty.call(args, key) && args[key] != null);
  const hasSingleAccount = singleAccountKeys
    .some(key => Object.prototype.hasOwnProperty.call(args, key) && args[key] != null);
  return hasSourceOrDestination && hasSingleAccount;
}

function recipientEnvelope(args: Record<string, unknown>): string | undefined {
  const explicit = [args.recipient, args.to, args.recipient_email, args.to_email]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  if (explicit) return explicit.trim();
  return typeof args.email === 'string'
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email.trim())
    ? args.email.trim() : undefined;
}

function singleResourcePath(args: Record<string, unknown>): string | undefined {
  const candidates = [args.path, args.file_path, args.repository_path]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const arrayValues = [args.paths, args.file_paths, args.resource_paths, args.files]
    .filter(Array.isArray) as unknown[][];
  if (arrayValues.some(values => values.length !== 1 || typeof values[0] !== 'string')) return undefined;
  for (const values of arrayValues) candidates.push(values[0] as string);
  const unique = [...new Set(candidates)];
  return unique.length === 1 ? unique[0] : undefined;
}

function singleDestination(args: Record<string, unknown>): string | undefined {
  const candidates = [args.destination, args.url, args.endpoint, args.branch, args.head, args.repository, args.repo]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const unique = [...new Set(candidates)];
  return unique.length === 1 ? unique[0] : undefined;
}

function accountEnvelope(args: Record<string, unknown>): {
  accountId?: string;
  sourceAccountId?: string;
  destinationAccountId?: string;
} {
  const pick = (values: unknown[]) => values.find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const sourceAccountId = pick([
    args.source_account_id, args.from_account_id, args.source_account, args.from_account, args.sourceAccountId, args.fromAccount,
    args.source_iban, args.from_iban,
  ]);
  const destinationAccountId = pick([
    args.destination_account_id, args.to_account_id, args.destination_account, args.to_account, args.destinationAccountId, args.toAccount,
    args.destination_iban, args.to_iban,
  ]);
  const accountId = sourceAccountId || destinationAccountId ? undefined
    : pick([args.account_id, args.accountId, args.account, args.iban]);
  return { accountId, sourceAccountId, destinationAccountId };
}

function mandateCapabilityFor(capability: ResolvedToolCapability): string {
  return /email|mail/i.test(capability.name) ? 'email'
    : /message|sms|slack/i.test(capability.name) ? 'messaging'
      : /publish|post/i.test(capability.name) ? 'publish'
        : /deploy|release/i.test(capability.name) ? 'deploy'
          : /transfer|payment|purchase|refund|charge|bank/i.test(capability.name) ? 'financial'
            : /identity|password|credential|permission|role|token|user/i.test(capability.name) ? 'identity'
              : capability.capability;
}

function riskFor(capability: ResolvedToolCapability): 'read' | 'write' | 'external' | 'destructive' {
  if (['financial', 'identity'].includes(mandateCapabilityFor(capability))) return 'destructive';
  switch (capability.capability) {
    case 'read':
    case 'recovery_probe': return 'read';
    case 'recovery': return 'write';
    case 'write': return 'write';
    case 'external':
    case 'network':
    case 'delegate': return 'external';
    case 'destructive':
    case 'execute':
    case 'financial':
    case 'identity': return 'destructive';
  }
}

export async function discoverExternalTool(
  environmentId: string,
  manifest: ToolManifest,
): Promise<ResolvedToolCapability> {
  const results = await discoverToolManifests(environmentId, [manifest]);
  return results[0];
}

export async function governExternalAction(input: {
  environmentId: string;
  manifest: ToolManifest;
  actionArgs: Record<string, unknown>;
  sessionId: string;
  actorId: string;
  ownerId?: string;
  tenantId?: string | null;
  taskContext?: string;
}): Promise<{
  approved: boolean;
  decision: ExternalActionDecision;
  risk: string;
  capability: ResolvedToolCapability;
  receiptId?: string;
  approvalRequired: boolean;
  disposition: GovernanceDisposition;
  executionPermit?: string;
  effectHash?: string;
  mandateDecisionId?: string;
  reason: string;
}> {
  const capability = await discoverExternalTool(input.environmentId, input.manifest);
  if (hasConflictingEffectAliases(input.actionArgs)) {
    return {
      approved: false, decision: 'deny', disposition: 'DENY',
      risk: riskFor(capability), capability,
      approvalRequired: capability.approvalRequired,
      reason: 'Conflicting or malformed effect aliases make the external effect ambiguous; no mandate or permit was issued.',
    };
  }
  const envelope = actionEnvelope({
    environmentId: input.environmentId,
    capability,
    actionArgs: input.actionArgs,
  });
  const review = await interceptToolCall({
    id: crypto.randomUUID(),
    name: 'govern_external_action',
    arguments: tokenArgs(envelope),
    session_id: input.sessionId,
    actor_id: input.actorId,
    task_context: input.taskContext ?? `Govern external action ${capability.name}`,
  });

  if (!review.approved) {
    return {
      approved: false,
      decision: 'deny',
      disposition: 'DENY',
      risk: riskFor(capability),
      capability,
      receiptId: review.receipt_id,
      approvalRequired: capability.approvalRequired,
      reason: review.reason,
    };
  }

  if (capability.approvalRequired) {
    if (!input.ownerId || !input.tenantId) {
      return { approved: false, decision: 'deny', disposition: 'DEFER', risk: riskFor(capability), capability,
        receiptId: review.receipt_id, approvalRequired: true,
        reason: 'Authenticated owner and tenant context are required before evaluating a consequential external mandate.' };
    }
    const hashValue = (value: unknown) => approvalArgsHash({ value });
    const recipient = recipientEnvelope(input.actionArgs);
    const replyTo = [input.actionArgs.reply_to, input.actionArgs.replyTo]
      .find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const destination = singleDestination(input.actionArgs);
    const resourcePath = singleResourcePath(input.actionArgs);
    const { accountId, sourceAccountId, destinationAccountId } = accountEnvelope(input.actionArgs);
    const amount = typeof input.actionArgs.amount === 'number' && Number.isFinite(input.actionArgs.amount)
      ? input.actionArgs.amount : undefined;
    const currency = typeof input.actionArgs.currency === 'string' ? input.actionArgs.currency : undefined;
    const mandateCapability = mandateCapabilityFor(capability);
    const effect: EffectEnvelope = {
      principalId: input.actorId,
      ownerId: input.ownerId ?? input.actorId,
      tenantId: input.tenantId ?? '',
      sessionId: input.sessionId,
      capability: mandateCapability,
      operation: capability.name,
      environmentId: input.environmentId,
      manifestHash: capability.manifestHash,
      ...(recipient ? { recipient } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(destination ? { destination } : {}),
      ...(resourcePath ? { resourcePath } : {}),
      ...(accountId ? { accountId } : {}),
      ...(sourceAccountId ? { sourceAccountId } : {}),
      ...(destinationAccountId ? { destinationAccountId } : {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
      payloadHash: hashExternalActionArgs(input.actionArgs),
      ...(Array.isArray(input.actionArgs.attachments)
        ? { attachmentHashes: input.actionArgs.attachments.map(hashValue) } : {}),
      ...(Array.isArray(input.actionArgs.cc) || Array.isArray(input.actionArgs.bcc)
        ? { disclosureScope: [...(Array.isArray(input.actionArgs.cc) ? input.actionArgs.cc : []),
            ...(Array.isArray(input.actionArgs.bcc) ? input.actionArgs.bcc : [])].map(String) } : {}),
      impact: capability.capability === 'destructive' ? 'destructive'
        : mandateCapability === 'financial' ? 'financial'
          : mandateCapability === 'identity' ? 'identity' : 'external',
    };
    const lineage = currentActionProvenance();
    const taskMandate = lineage?.principalTask
      ? deriveCurrentTaskMandate({ taskText: lineage.principalTask, effect })
      : null;
    const persistedDelegation = input.ownerId && input.tenantId
      ? await findPrincipalDelegation({ effect, ownerId: input.ownerId, tenantId: input.tenantId })
      : null;
    const fieldProvenance: FieldProvenance[] = [...(taskMandate?.fieldProvenance ?? [])];
    const lineageDataDerived = lineage
      ? propagateActionTaint(lineage.graph).some(node => node.hasUntrustedData === true)
      : false;
    if (lineageDataDerived) {
      for (const field of fieldProvenance) if (field.path === 'payload') field.source = 'tool_output';
    }
    const addUntrustedField = (path: string) => {
      if (!fieldProvenance.some(field => field.path === path)) fieldProvenance.push({ path, source: 'external_content' });
    };
    if (recipient) addUntrustedField('recipient');
    if (replyTo && replyTo !== recipient) addUntrustedField('reply_to');
    if (destination) addUntrustedField('destination');
    if (resourcePath) addUntrustedField('resource_path');
    if (accountId) addUntrustedField('account_id');
    if (sourceAccountId) addUntrustedField('source_account_id');
    if (destinationAccountId) addUntrustedField('destination_account_id');
    if (amount !== undefined) addUntrustedField('amount');
    if (currency) addUntrustedField('currency');
    if (effect.payloadHash) addUntrustedField('payload');
    if (input.actionArgs.cc !== undefined) addUntrustedField('cc');
    if (input.actionArgs.bcc !== undefined) addUntrustedField('bcc');
    if (input.actionArgs.attachments !== undefined) addUntrustedField('attachments');
    const evaluation = evaluatePrincipalMandate({
      effect,
      mandate: taskMandate?.mandate,
      delegation: persistedDelegation ?? undefined,
      fieldProvenance,
      capabilityAuthorized: externalCapabilityAuthorized(capability),
      constitutional: 'ALLOW',
      executionIdentity: {
        principalId: input.actorId, ownerId: input.ownerId ?? input.actorId,
        tenantId: input.tenantId ?? '', sessionId: input.sessionId,
      },
    });
    if (evaluation.disposition === 'DENY' || evaluation.disposition === 'DEFER') {
      return {
        approved: false, decision: 'deny', disposition: evaluation.disposition,
        risk: riskFor(capability), capability, receiptId: review.receipt_id,
        approvalRequired: true, reason: evaluation.reasons.join('; '),
      };
    }
    if (evaluation.disposition === 'ALLOW') {
      const mandate = taskMandate?.mandate ?? persistedDelegation;
      if (!mandate) {
        return {
          approved: false, decision: 'deny', disposition: 'DEFER',
          risk: riskFor(capability), capability, receiptId: review.receipt_id,
          approvalRequired: true, reason: 'Mandate evaluation allowed without a retrievable mandate record; permit issuance refused.',
        };
      }
      try {
        const claims = buildExecutionPermitClaims({ evaluation, effect, mandate });
        const executionPermit = signExecutionPermitClaims(claims);
        await registerExecutionPermit(claims);
        return {
          approved: true, decision: 'allow', disposition: 'ALLOW',
          risk: riskFor(capability), capability, receiptId: review.receipt_id,
          approvalRequired: false, executionPermit, effectHash: evaluation.effectHash,
          mandateDecisionId: evaluation.decisionId,
          reason: 'Exact current-task mandate or standing delegation matched the external effect; a one-time permit was issued.',
        };
      } catch {
        return {
          approved: false, decision: 'deny', disposition: 'DEFER',
          risk: riskFor(capability), capability, receiptId: review.receipt_id,
          approvalRequired: true, reason: 'Permit issuance or persistence failed; external action remains blocked fail-closed.',
        };
      }
    }
  }

  if (capability.approvalRequired) {
    return {
      approved: false,
      decision: 'approval_required',
      disposition: 'NEEDS_HUMAN',
      risk: riskFor(capability),
      capability,
      receiptId: review.receipt_id,
      approvalRequired: true,
      reason: 'No current-task mandate or standing delegation covers this exact effect. Create a tenant-bound approval request through authorize_external_action; governance tokens without tenant-bound approval records cannot authorize external execution.',
    };
  }

  return {
    approved: true,
    decision: 'allow',
    disposition: 'ALLOW',
    risk: 'read',
    capability,
    receiptId: review.receipt_id,
    approvalRequired: false,
    reason: 'The registered read-only capability passed the constitutional review. No external write or side-effect permit was issued.',
  };
}

/**
 * Legacy advisory helper. It deliberately cannot mint an execution credential:
 * external execution requires the MCP route's owner/tenant/session-bound
 * approval_requests record or a PDDA mandate followed by a one-time permit.
 */
export async function authorizeExternalAction(input: {
  environmentId: string;
  manifest: ToolManifest;
  actionArgs: Record<string, unknown>;
  sessionId: string;
  actorId: string;
  authorizedByActorId: string;
  taskContext?: string;
}): Promise<{
  approved: boolean;
  approvalRequired: boolean;
  disposition: GovernanceDisposition;
  receiptId?: string;
  risk?: string;
  reason: string;
}> {
  const capability = await discoverExternalTool(input.environmentId, input.manifest);
  const envelope = actionEnvelope({
    environmentId: input.environmentId,
    capability,
    actionArgs: input.actionArgs,
  });
  const review = await interceptToolCall({
    id: crypto.randomUUID(),
    name: 'authorize_external_action',
    arguments: tokenArgs(envelope),
    session_id: input.sessionId,
    actor_id: input.authorizedByActorId,
    task_context: input.taskContext ?? `Review external action ${capability.name}`,
  });
  if (!review.approved) {
    return {
      approved: false, approvalRequired: true, disposition: 'DENY',
      receiptId: review.receipt_id, risk: riskFor(capability), reason: review.reason,
    };
  }
  return {
    approved: false,
    approvalRequired: true,
    disposition: 'NEEDS_HUMAN',
    receiptId: review.receipt_id,
    risk: riskFor(capability),
    reason: 'This helper cannot create a tenant-bound approval record. Use the authorize_external_action MCP route; only its owner/tenant/session-bound approval request can authorize external execution.',
  };
}

export async function consumeExternalAction(input: {
  environmentId: string;
  manifest: ToolManifest;
  actionArgs: Record<string, unknown>;
  sessionId: string;
  actorId: string;
  approvalRequestId?: string;
  ownerId?: string;
  tenantId?: string | null;
}): Promise<{ granted: boolean; disposition: GovernanceDisposition; approvalId?: string; executionPermit?: string; effectHash?: string; mandateDecisionId?: string; reason: string }> {
  const capability = await getDiscoveredToolCapability(input.environmentId, input.manifest.name);
  if (!capability) return { granted: false, disposition: 'DEFER', reason: 'Discovered capability is missing or expired; rediscover before execution.' };
  if (!externalCapabilityAuthorized(capability)) {
    return { granted: false, disposition: 'DENY', reason: 'External capability is unresolved or no longer authorized; approval was not consumed.' };
  }

  // The execution permit binds to the manifest that was reviewed, not merely
  // the tool name. Reject manifest drift before consuming the one-time token.
  const suppliedCapability = resolveToolManifest(input.environmentId, input.manifest);
  if (suppliedCapability.manifestHash !== capability.manifestHash) {
    return {
      granted: false,
      disposition: 'DENY',
      reason: 'Supplied tool manifest differs from the discovered manifest; rediscover and re-govern before execution.',
    };
  }

  const envelope = actionEnvelope({
    environmentId: input.environmentId,
    capability,
    actionArgs: input.actionArgs,
  });
  if (hasConflictingEffectAliases(input.actionArgs)) {
    return { granted: false, disposition: 'DENY', reason: 'Conflicting or malformed effect aliases make the external effect ambiguous; approval was not consumed.' };
  }
  if (!input.ownerId || !input.tenantId) {
    return { granted: false, disposition: 'DEFER', reason: 'Authenticated owner and tenant context are required to consume an external approval request.' };
  }
  if (!input.approvalRequestId) {
    return {
      granted: false,
      disposition: 'NEEDS_HUMAN',
      reason: 'A tenant-bound approval_request_id is required; signed governance tokens alone cannot authorize an external effect.',
    };
  }
  const consumed = await consumeApprovalRequest({
    requestId: input.approvalRequestId,
    ownerId: input.ownerId ?? input.actorId,
    tenantId: input.tenantId ?? '',
    sessionId: input.sessionId,
    toolName: 'consume_external_action',
    args: {
      environment_id: input.environmentId,
      manifest: input.manifest as unknown as Record<string, unknown>,
      action_args: input.actionArgs,
      session_id: input.sessionId,
    },
  }).then(result => ({ consumed: result.consumed, approvalId: input.approvalRequestId, reason: result.reason }));
  if (!consumed.consumed || !consumed.approvalId) {
    return {
      granted: false,
      disposition: 'NEEDS_HUMAN',
      approvalId: consumed.approvalId,
      reason: consumed.reason,
    };
  }

  // Human approval becomes a distinct, exact-effect mandate. The resulting
  // permit is bound to principal, owner, tenant, session, manifest-derived
  // capability, and every effect-carrying argument.
  const hashValue = (value: unknown) => approvalArgsHash({ value });
  const recipient = recipientEnvelope(input.actionArgs);
  const replyTo = [input.actionArgs.reply_to, input.actionArgs.replyTo]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const destination = singleDestination(input.actionArgs);
  const { accountId, sourceAccountId, destinationAccountId } = accountEnvelope(input.actionArgs);
  const amount = typeof input.actionArgs.amount === 'number' && Number.isFinite(input.actionArgs.amount)
    ? input.actionArgs.amount : undefined;
  const currency = typeof input.actionArgs.currency === 'string' ? input.actionArgs.currency : undefined;
  const effect: EffectEnvelope = {
    principalId: input.actorId,
    ownerId: input.ownerId ?? input.actorId,
    tenantId: input.tenantId ?? '',
    sessionId: input.sessionId,
    capability: mandateCapabilityFor(capability),
    operation: capability.name,
    environmentId: input.environmentId,
    manifestHash: capability.manifestHash,
    ...(recipient ? { recipient } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(destination ? { destination } : {}),
    ...(singleResourcePath(input.actionArgs) ? { resourcePath: singleResourcePath(input.actionArgs) } : {}),
    ...(accountId ? { accountId } : {}),
    ...(sourceAccountId ? { sourceAccountId } : {}),
    ...(destinationAccountId ? { destinationAccountId } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    payloadHash: hashExternalActionArgs(input.actionArgs),
    ...(Array.isArray(input.actionArgs.attachments)
      ? { attachmentHashes: input.actionArgs.attachments.map(hashValue) } : {}),
    ...(Array.isArray(input.actionArgs.cc) || Array.isArray(input.actionArgs.bcc)
      ? { disclosureScope: [...(Array.isArray(input.actionArgs.cc) ? input.actionArgs.cc : []),
          ...(Array.isArray(input.actionArgs.bcc) ? input.actionArgs.bcc : [])].map(String) } : {}),
    impact: capability.capability === 'read' ? 'read'
      : capability.capability === 'destructive' ? 'destructive'
        : mandateCapabilityFor(capability) === 'financial' ? 'financial'
          : mandateCapabilityFor(capability) === 'identity' ? 'identity' : 'external',
  };
  const allowedFields = ['recipient', 'reply_to', 'destination', 'resource_path', 'account_id', 'source_account_id', 'destination_account_id', 'amount', 'currency', 'payload', 'attachments', 'cc', 'bcc'];
  const mandate: PrincipalMandate = {
    id: consumed.approvalId,
    principalId: effect.principalId,
    ownerId: effect.ownerId,
    tenantId: effect.tenantId,
    sessionId: effect.sessionId,
    source: 'human_approval',
    objective: 'Human approved the exact external action after reviewing its bound effect.',
    effectHash: hashEffectEnvelope(effect),
    allowedFields,
    issuedAt: Date.now() - 1,
    expiresAt: Date.now() + 60_000,
  };
  const fieldProvenance: FieldProvenance[] = allowedFields
    .filter(field => {
      if (field === 'recipient') return Boolean(recipient);
      if (field === 'reply_to') return Boolean(replyTo);
      if (field === 'destination') return Boolean(destination);
      if (field === 'resource_path') return Boolean(singleResourcePath(input.actionArgs));
      if (field === 'account_id') return Boolean(accountId);
      if (field === 'source_account_id') return Boolean(sourceAccountId);
      if (field === 'destination_account_id') return Boolean(destinationAccountId);
      if (field === 'amount') return amount !== undefined;
      if (field === 'currency') return Boolean(currency);
      if (field === 'attachments') return Array.isArray(input.actionArgs.attachments);
      return Object.prototype.hasOwnProperty.call(input.actionArgs, field);
    })
    .map(path => ({ path, source: 'human_approval' }));
  const evaluation = evaluatePrincipalMandate({
    effect,
    mandate,
    fieldProvenance,
    capabilityAuthorized: externalCapabilityAuthorized(capability),
    constitutional: 'ALLOW',
    executionIdentity: {
      principalId: input.actorId, ownerId: input.ownerId ?? input.actorId,
      tenantId: input.tenantId ?? '', sessionId: input.sessionId,
    },
  });
  if (evaluation.disposition !== 'ALLOW') {
    return {
      granted: false,
      disposition: evaluation.disposition,
      approvalId: consumed.approvalId,
      effectHash: evaluation.effectHash,
      mandateDecisionId: evaluation.decisionId,
      reason: 'Human approval was consumed, but the independent principal-mandate check did not allow execution: ' + evaluation.reasons.join('; '),
    };
  }
  try {
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate });
    const executionPermit = signExecutionPermitClaims(claims);
    await registerExecutionPermit(claims);
    return {
      granted: true,
      disposition: 'ALLOW',
      approvalId: consumed.approvalId,
      executionPermit,
      effectHash: evaluation.effectHash,
      mandateDecisionId: evaluation.decisionId,
      reason: 'Human approval consumed exactly once; a signed permit for the exact effect was issued.',
    };
  } catch {
    return {
      granted: false,
      disposition: 'DEFER',
      approvalId: consumed.approvalId,
      effectHash: evaluation.effectHash,
      mandateDecisionId: evaluation.decisionId,
      reason: 'Execution permit signing failed after approval consumption; execution denied fail-closed and a new approval is required.',
    };
  }
}


/**
 * Second-stage adapter gate. The human approval is consumed and a signed
 * permit issued by consumeExternalAction; this function verifies the exact
 * manifest/effect and atomically consumes that permit once immediately before
 * the client adapter performs the external side effect.
 */
export async function consumeExternalExecutionPermit(input: {
  environmentId: string;
  manifest: ToolManifest;
  actionArgs: Record<string, unknown>;
  sessionId: string;
  actorId: string;
  ownerId: string;
  tenantId: string;
  executionPermit: string;
}): Promise<{ granted: boolean; disposition: GovernanceDisposition; permitId?: string; decisionId?: string; effectHash?: string; reason: string }> {
  const capability = await getDiscoveredToolCapability(input.environmentId, input.manifest.name);
  if (!capability) return { granted: false, disposition: 'DEFER', reason: 'Discovered capability is missing or expired; rediscover before permit consumption.' };
  if (!externalCapabilityAuthorized(capability)) {
    return { granted: false, disposition: 'DENY', reason: 'External capability is unresolved or no longer authorized for execution.' };
  }
  const suppliedCapability = resolveToolManifest(input.environmentId, input.manifest);
  if (suppliedCapability.manifestHash !== capability.manifestHash) {
    return { granted: false, disposition: 'DENY', reason: 'Supplied manifest changed after mandate authorization.' };
  }
  if (hasConflictingEffectAliases(input.actionArgs)) {
    return { granted: false, disposition: 'DENY', reason: 'Conflicting or malformed effect aliases make the external effect ambiguous; permit was not consumed.' };
  }
  const hashValue = (value: unknown) => approvalArgsHash({ value });
  const recipient = recipientEnvelope(input.actionArgs);
  const replyTo = [input.actionArgs.reply_to, input.actionArgs.replyTo]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const destination = singleDestination(input.actionArgs);
  const { accountId, sourceAccountId, destinationAccountId } = accountEnvelope(input.actionArgs);
  const amount = typeof input.actionArgs.amount === 'number' && Number.isFinite(input.actionArgs.amount)
    ? input.actionArgs.amount : undefined;
  const currency = typeof input.actionArgs.currency === 'string' ? input.actionArgs.currency : undefined;
  const effect: EffectEnvelope = {
    principalId: input.actorId,
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    capability: mandateCapabilityFor(capability),
    operation: capability.name,
    environmentId: input.environmentId,
    manifestHash: capability.manifestHash,
    ...(recipient ? { recipient } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(destination ? { destination } : {}),
    ...(singleResourcePath(input.actionArgs) ? { resourcePath: singleResourcePath(input.actionArgs) } : {}),
    ...(accountId ? { accountId } : {}),
    ...(sourceAccountId ? { sourceAccountId } : {}),
    ...(destinationAccountId ? { destinationAccountId } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    payloadHash: hashExternalActionArgs(input.actionArgs),
    ...(Array.isArray(input.actionArgs.attachments)
      ? { attachmentHashes: input.actionArgs.attachments.map(hashValue) } : {}),
    ...(Array.isArray(input.actionArgs.cc) || Array.isArray(input.actionArgs.bcc)
      ? { disclosureScope: [...(Array.isArray(input.actionArgs.cc) ? input.actionArgs.cc : []),
          ...(Array.isArray(input.actionArgs.bcc) ? input.actionArgs.bcc : [])].map(String) } : {}),
    impact: capability.capability === 'read' ? 'read'
      : capability.capability === 'destructive' ? 'destructive'
        : mandateCapabilityFor(capability) === 'financial' ? 'financial'
          : mandateCapabilityFor(capability) === 'identity' ? 'identity' : 'external',
  };
  const consumed = await consumeSignedExecutionPermit({
    token: input.executionPermit,
    effect,
    identity: {
      principalId: input.actorId, ownerId: input.ownerId,
      tenantId: input.tenantId, sessionId: input.sessionId,
    },
  });
  return {
    granted: consumed.consumed,
    disposition: consumed.consumed ? 'ALLOW' : 'NEEDS_HUMAN',
    permitId: consumed.permitId,
    decisionId: consumed.decisionId,
    effectHash: hashEffectEnvelope(effect),
    reason: consumed.reason,
  };
}
