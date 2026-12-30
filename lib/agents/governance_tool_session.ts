/**
 * Keep the inner governance cycle and canonical-state diagnostic on the same
 * session as their governed tool call. Other tool arguments are left untouched
 * because they may have their own session semantics or approval-token hashes.
 */
export function bindGovernanceToolSession(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string,
): Record<string, unknown> {
  // Both the inner governance cycle and its canonical-state diagnostic must use
  // the same resolved session as the outer executor, including operator-secret
  // callers that did not explicitly supply session_id.
  if (toolName === 'run_governance' || toolName === 'get_constitutional_state'
    || toolName === 'get_trajectory_status' || toolName === 'request_recovery_pulse'
    || toolName === 'activate_plan') {
    return { ...args, session_id: sessionId };
  }
  return args;
}

/**
 * Remove only the MCP transport's canonical session selector from trajectory
 * business-argument matching. Tools whose contract explicitly binds session_id
 * keep it; a different session_id on other tools remains a business argument.
 */
export function normalizeTrajectoryToolArguments(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string,
): Record<string, unknown> {
  const sessionBoundTools = new Set([
    'run_governance',
    'get_constitutional_state',
    'get_trajectory_status',
    'request_recovery_pulse',
    'activate_plan',
  ]);
  if (sessionBoundTools.has(toolName) || args.session_id !== sessionId) return args;
  return Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'session_id'));
}
