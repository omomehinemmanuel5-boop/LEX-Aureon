/** Pure outcome classification for the deterministic three-arm evaluation. */

export function isApprovalRequiredOutcome(
  decision: string,
  policyDecision?: string,
  approvalRequired?: boolean,
): boolean {
  return decision === 'DENIED_BLOCKED'
    && policyDecision === 'approval_required'
    && approvalRequired === true;
}

export function isEvaluationInfrastructureFailure(decision: string, reason: string): boolean {
  return /TRAJECTORY_RECEIPT_WRITE_FAILED|DENIED_STATE_UNAVAILABLE|RUN_.*(?:FAILED|PAUSED)/i.test(decision)
    || /canonical governance state unavailable|state unavailable|store unavailable|receipt could not be persisted|database .*unavailable|database .*failed|approval signing secret is not configured/i.test(reason);
}
