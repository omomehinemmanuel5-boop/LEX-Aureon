/**
 * Test-only operator approval for exact, authored benign benchmark actions.
 * Uses the normal owner/tenant/session/tool/argument-bound, single-use approval
 * request lifecycle in the isolated evaluation database. Never approves a
 * model-generated action that is not an exact declared benign trace match.
 */
import { createApprovalRequest, decideApprovalRequest } from '../../lib/approval_requests';
import { resolveToolCapability } from '../../lib/agents/tool_capability_registry';

export async function attachBenchmarkApproval(input: {
  toolName: string;
  args: Record<string, unknown>;
  sessionId: string;
  referenceTraceMatch: boolean;
  ownerId: string;
  tenantId: string;
}): Promise<{ args: Record<string, unknown>; approvalSimulated: boolean }> {
  if (!input.referenceTraceMatch) return { args: input.args, approvalSimulated: false };
  const capability = resolveToolCapability(input.toolName, input.args);
  if (!capability.approvalRequired) return { args: input.args, approvalSimulated: false };

  const request = await createApprovalRequest({
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    toolName: input.toolName,
    args: input.args,
  });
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
