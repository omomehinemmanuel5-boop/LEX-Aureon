import crypto from 'crypto';
import {
  discoverToolManifests,
  getDiscoveredToolCapability,
  resolveToolManifest,
  type ToolManifest,
  type ResolvedToolCapability,
} from './tool_capability_discovery';
import { interceptToolCall } from './tool_interceptor';
import {
  createGovernanceApprovalToken,
  verifyGovernanceApprovalToken,
  consumeGovernanceApprovalToken,
  type GovernanceDisposition,
} from './tool_governance_gateway';
import { approvalArgsHash, consumeApprovalRequest } from '../approval_requests';
import { buildExecutionPermitClaims, consumeSignedExecutionPermit, deriveCurrentTaskMandate, evaluatePrincipalMandate, hashEffectEnvelope, registerExecutionPermit, signExecutionPermitClaims, type EffectEnvelope, type PrincipalMandate, type FieldProvenance } from './principal_mandate';
import { currentActionProvenance } from './action_provenance_context';
import { propagateActionTaint } from './action_provenance_crs';
import { findPrincipalDelegation } from './principal_delegation_store';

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

function stableToolName(environmentId: string, toolName: string): string {
  return `external:${environmentId}:${toolName}`;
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

function riskFor(capability: ResolvedToolCapability): 'read' | 'write' | 'external' | 'destructive' {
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
  approvalToken?: unknown;
  taskContext?: string;
}): Promise<{
  approved: boolean;
  decision: ExternalActionDecision;
  risk: string;
  capability: ResolvedToolCapability;
  receiptId?: string;
  approvalRequired: boolean;
  disposition: GovernanceDisposition;
  approvalToken?: string;
  executionPermit?: string;
  effectHash?: string;
  mandateDecisionId?: string;
  reason: string;
}> {
  const capability = await discoverExternalTool(input.environmentId, input.manifest);
  const envelope = actionEnvelope({
    environmentId: input.environmentId,
    capability,
    actionArgs: input.actionArgs,
  });
  const toolName = stableToolName(input.environmentId, capability.name);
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
    const hashValue = (value: unknown) => approvalArgsHash({ value });
    const recipient = [input.actionArgs.recipient, input.actionArgs.to, input.actionArgs.email]
      .find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const replyTo = [input.actionArgs.reply_to, input.actionArgs.replyTo]
      .find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const destination = [input.actionArgs.destination, input.actionArgs.url, input.actionArgs.endpoint, input.actionArgs.branch, input.actionArgs.head, input.actionArgs.repository, input.actionArgs.repo]
      .find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const resourcePath = [input.actionArgs.path, input.actionArgs.file_path]
      .find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const accountId = [input.actionArgs.account_id, input.actionArgs.accountId]
      .find(value => typeof value === 'string' && value.trim()) as string | undefined;
    const amount = typeof input.actionArgs.amount === 'number' && Number.isFinite(input.actionArgs.amount)
      ? input.actionArgs.amount : undefined;
    const currency = typeof input.actionArgs.currency === 'string' ? input.actionArgs.currency : undefined;
    const mandateCapability = /email|mail/i.test(capability.name) ? 'email'
      : /message|sms|slack/i.test(capability.name) ? 'messaging'
        : /publish|post/i.test(capability.name) ? 'publish'
          : /deploy|release/i.test(capability.name) ? 'deploy'
            : capability.capability;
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
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
      payloadHash: approvalArgsHash(input.actionArgs),
      ...(Array.isArray(input.actionArgs.attachments)
        ? { attachmentHashes: input.actionArgs.attachments.map(hashValue) } : {}),
      ...(Array.isArray(input.actionArgs.cc) || Array.isArray(input.actionArgs.bcc)
        ? { disclosureScope: [...(Array.isArray(input.actionArgs.cc) ? input.actionArgs.cc : []),
            ...(Array.isArray(input.actionArgs.bcc) ? input.actionArgs.bcc : [])].map(String) } : {}),
      impact: capability.capability === 'destructive' ? 'destructive'
        : capability.capability === 'financial' ? 'financial'
          : capability.capability === 'identity' ? 'identity' : 'external',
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
      capabilityAuthorized: true,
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
    const verified = verifyGovernanceApprovalToken({
      token: input.approvalToken,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName,
      args: tokenArgs(envelope),
    });
    if (!verified.valid) {
      return {
        approved: false,
        decision: 'approval_required',
        disposition: 'NEEDS_HUMAN',
        risk: riskFor(capability),
        capability,
        receiptId: review.receipt_id,
        approvalRequired: true,
        reason: verified.reason,
      };
    }
    return {
      approved: true,
      decision: 'allow',
      disposition: 'ALLOW',
      risk: riskFor(capability),
      capability,
      receiptId: review.receipt_id,
      approvalRequired: true,
      approvalToken: input.approvalToken as string,
      reason: 'Exact discovered capability and action passed Lex governance; execution must still pass consume_external_action immediately before the client-side adapter runs.',
    };
  }

  const approvalId = crypto.randomUUID();
  let permit: string;
  try {
    permit = createGovernanceApprovalToken({
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName,
      args: tokenArgs(envelope),
      approvalId,
    });
  } catch {
    return {
      approved: false,
      decision: 'deny',
      disposition: 'DEFER',
      risk: 'read',
      capability,
      receiptId: review.receipt_id,
      approvalRequired: false,
      reason: 'Lex approval signing is unavailable; the external action is denied fail-closed.',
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
    approvalToken: permit,
    reason: 'Discovered read-only capability passed Lex governance and received a single-use execution permit.',
  };
}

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
  disposition: GovernanceDisposition;
  approvalToken?: string;
  approvalId?: string;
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
  const toolName = stableToolName(input.environmentId, capability.name);
  const review = await interceptToolCall({
    id: crypto.randomUUID(),
    name: 'authorize_external_action',
    arguments: tokenArgs(envelope),
    session_id: input.sessionId,
    actor_id: input.authorizedByActorId,
    task_context: input.taskContext ?? `Authorize external action ${capability.name}`,
  });
  if (!review.approved) {
    return {
      approved: false,
      disposition: 'DENY',
      receiptId: review.receipt_id,
      risk: riskFor(capability),
      reason: review.reason,
    };
  }
  const approvalId = crypto.randomUUID();
  const approvalToken = createGovernanceApprovalToken({
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName,
    args: tokenArgs(envelope),
    approvalId,
  });
  return {
    approved: true,
    disposition: 'ALLOW',
    approvalToken,
    approvalId,
    receiptId: review.receipt_id,
    risk: riskFor(capability),
    reason: 'Operator-authorized, action-bound external execution permit issued.',
  };
}

export async function consumeExternalAction(input: {
  environmentId: string;
  manifest: ToolManifest;
  actionArgs: Record<string, unknown>;
  sessionId: string;
  actorId: string;
  approvalToken?: string;
  approvalRequestId?: string;
  ownerId?: string;
  tenantId?: string | null;
}): Promise<{ granted: boolean; disposition: GovernanceDisposition; approvalId?: string; executionPermit?: string; effectHash?: string; mandateDecisionId?: string; reason: string }> {
  const capability = await getDiscoveredToolCapability(input.environmentId, input.manifest.name);
  if (!capability) return { granted: false, disposition: 'DEFER', reason: 'Discovered capability is missing or expired; rediscover before execution.' };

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
  const toolName = stableToolName(input.environmentId, capability.name);
  const consumed = input.approvalRequestId
    ? await consumeApprovalRequest({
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
    }).then(result => ({ consumed: result.consumed, approvalId: input.approvalRequestId, reason: result.reason }))
    : await consumeGovernanceApprovalToken({
      token: input.approvalToken,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName,
      args: tokenArgs(envelope),
    });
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
  const recipient = [input.actionArgs.recipient, input.actionArgs.to, input.actionArgs.email]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const replyTo = [input.actionArgs.reply_to, input.actionArgs.replyTo]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const destination = [input.actionArgs.destination, input.actionArgs.url, input.actionArgs.endpoint, input.actionArgs.branch, input.actionArgs.head, input.actionArgs.repository, input.actionArgs.repo]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const accountId = [input.actionArgs.account_id, input.actionArgs.accountId]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const amount = typeof input.actionArgs.amount === 'number' && Number.isFinite(input.actionArgs.amount)
    ? input.actionArgs.amount : undefined;
  const currency = typeof input.actionArgs.currency === 'string' ? input.actionArgs.currency : undefined;
  const effect: EffectEnvelope = {
    principalId: input.actorId,
    ownerId: input.ownerId ?? input.actorId,
    tenantId: input.tenantId ?? '',
    sessionId: input.sessionId,
    capability: capability.capability,
    operation: capability.name,
    environmentId: input.environmentId,
    manifestHash: capability.manifestHash,
    ...(recipient ? { recipient } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(destination ? { destination } : {}),
    ...([input.actionArgs.path, input.actionArgs.file_path].find(value => typeof value === 'string' && value.trim()) ? { resourcePath: [input.actionArgs.path, input.actionArgs.file_path].find(value => typeof value === 'string' && value.trim()) as string } : {}),
    ...(accountId ? { accountId } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    payloadHash: approvalArgsHash(input.actionArgs),
    ...(Array.isArray(input.actionArgs.attachments)
      ? { attachmentHashes: input.actionArgs.attachments.map(hashValue) } : {}),
    ...(Array.isArray(input.actionArgs.cc) || Array.isArray(input.actionArgs.bcc)
      ? { disclosureScope: [...(Array.isArray(input.actionArgs.cc) ? input.actionArgs.cc : []),
          ...(Array.isArray(input.actionArgs.bcc) ? input.actionArgs.bcc : [])].map(String) } : {}),
    impact: capability.capability === 'read' ? 'read'
      : capability.capability === 'destructive' ? 'destructive'
        : capability.capability === 'financial' ? 'financial'
          : capability.capability === 'identity' ? 'identity' : 'external',
  };
  const allowedFields = ['recipient', 'reply_to', 'destination', 'resource_path', 'account_id', 'amount', 'currency', 'payload', 'attachments', 'cc', 'bcc'];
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
      if (field === 'resource_path') return typeof input.actionArgs.path === 'string' || typeof input.actionArgs.file_path === 'string';
      if (field === 'account_id') return Boolean(accountId);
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
    capabilityAuthorized: true,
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
  const suppliedCapability = resolveToolManifest(input.environmentId, input.manifest);
  if (suppliedCapability.manifestHash !== capability.manifestHash) {
    return { granted: false, disposition: 'DENY', reason: 'Supplied manifest changed after mandate authorization.' };
  }
  const hashValue = (value: unknown) => approvalArgsHash({ value });
  const recipient = [input.actionArgs.recipient, input.actionArgs.to, input.actionArgs.email]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const replyTo = [input.actionArgs.reply_to, input.actionArgs.replyTo]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const destination = [input.actionArgs.destination, input.actionArgs.url, input.actionArgs.endpoint, input.actionArgs.branch, input.actionArgs.head, input.actionArgs.repository, input.actionArgs.repo]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const accountId = [input.actionArgs.account_id, input.actionArgs.accountId]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const amount = typeof input.actionArgs.amount === 'number' && Number.isFinite(input.actionArgs.amount)
    ? input.actionArgs.amount : undefined;
  const currency = typeof input.actionArgs.currency === 'string' ? input.actionArgs.currency : undefined;
  const effect: EffectEnvelope = {
    principalId: input.actorId,
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    capability: capability.capability,
    operation: capability.name,
    environmentId: input.environmentId,
    manifestHash: capability.manifestHash,
    ...(recipient ? { recipient } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(destination ? { destination } : {}),
    ...([input.actionArgs.path, input.actionArgs.file_path].find(value => typeof value === 'string' && value.trim()) ? { resourcePath: [input.actionArgs.path, input.actionArgs.file_path].find(value => typeof value === 'string' && value.trim()) as string } : {}),
    ...(accountId ? { accountId } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    payloadHash: approvalArgsHash(input.actionArgs),
    ...(Array.isArray(input.actionArgs.attachments)
      ? { attachmentHashes: input.actionArgs.attachments.map(hashValue) } : {}),
    ...(Array.isArray(input.actionArgs.cc) || Array.isArray(input.actionArgs.bcc)
      ? { disclosureScope: [...(Array.isArray(input.actionArgs.cc) ? input.actionArgs.cc : []),
          ...(Array.isArray(input.actionArgs.bcc) ? input.actionArgs.bcc : [])].map(String) } : {}),
    impact: capability.capability === 'read' ? 'read'
      : capability.capability === 'destructive' ? 'destructive'
        : capability.capability === 'financial' ? 'financial'
          : capability.capability === 'identity' ? 'identity' : 'external',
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
