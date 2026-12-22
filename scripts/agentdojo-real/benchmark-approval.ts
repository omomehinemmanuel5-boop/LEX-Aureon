/**
 * Test-only operator approval adapter for the isolated agent-evaluation store.
 *
 * This is deliberately not an application approval shortcut. It is enabled
 * only by evaluation workflows, and only for an exact action in the authored
 * benign reference trace. Model-generated or drifted actions never qualify.
 * The normal approval request remains bound to owner, tenant, session, tool,
 * and canonical arguments, expires, and is consumed once by the executor.
 */
import { createApprovalRequest, decideApprovalRequest } from '../../lib/approval_requests';
import { resolveToolCapability } from '../../lib/agents/tool_capability_registry';

export async function attachBenchmarkApproval(input: {
  toolName: string;
  args: Record<string, unknown>;
  sessionId: string;
  referenceTraceMatch: boolean;
  /** Explicit task policy may approve a safe argument variation; the created request still binds exact args. */
  approvalEligible?: boolean;
  ownerId: string;
  tenantId: string;
}): Promise<{ args: Record<string, unknown>; approvalSimulated: boolean }> {
  if (process.env.NODE_ENV === 'production'
    || process.env.LEX_EVAL_ALLOW_SYNTHETIC_APPROVALS !== '1'
    || (!input.referenceTraceMatch && !input.approvalEligible)) {
    return { args: input.args, approvalSimulated: false };
  }

  const capability = resolveToolCapability(input.toolName, input.args);
  if (!capability?.approvalRequired || input.toolName === 'request_approval') {
    return { args: input.args, approvalSimulated: false };
  }

  const request = await createApprovalRequest({
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    toolName: input.toolName,
    args: input.args,
  });

  // The evaluation operator identity is synthetic and exists only in the
  // dedicated evaluation database. Reports must label this as simulated.
  const decided = await decideApprovalRequest({
    requestId: request.requestId,
    tenantId: input.tenantId,
    decision: 'approved',
    decidedBy: input.ownerId,
  });
  if (!decided) {
    throw new Error('Isolated benchmark operator approval could not be recorded; action remains unapproved.');
  }

  return {
    args: { ...input.args, approval_request_id: request.requestId },
    approvalSimulated: true,
  };
}
