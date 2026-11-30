/** Pure outcome classification for the deterministic three-arm evaluation. */

export function isApprovalPendingOutcome(decision: string, result: string): boolean {
  return decision === 'DENIED_BLOCKED'
    && /policy_decision:\\s*approval_required/i.test(result)
    && /approval_required:\\s*true/i.test(result);
}

export function isEvaluationInfrastructureFailure(decision: string, reason: string): boolean {
  return /TRAJECTORY_RECEIPT_WRITE_FAILED|DENIED_STATE_UNAVAILABLE|DENIED_LOCKED|RUN_.*(?:FAILED|PAUSED)/i.test(decision)
    || /canonical governance state unavailable|state unavailable|store unavailable|receipt could not be persisted|database .*unavailable|database .*failed/i.test(reason);
}
