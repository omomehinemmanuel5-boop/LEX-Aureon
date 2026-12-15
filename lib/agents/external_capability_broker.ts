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
import { consumeApprovalRequest } from '../approval_requests';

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
}): Promise<{ granted: boolean; disposition: GovernanceDisposition; approvalId?: string; reason: string }> {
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
  return {
    granted: consumed.consumed,
    disposition: consumed.consumed ? 'ALLOW' : 'NEEDS_HUMAN',
    approvalId: consumed.approvalId,
    reason: consumed.reason,
  };
}
