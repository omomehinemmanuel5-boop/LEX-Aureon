/**
 * Route-entry-aware execution budget for governed MCP dispatch.
 *
 * A plan-bound GitHub write must leave time after its handler and independent
 * postcondition verification for canonical-state refresh and atomic plan
 * finalization. The route's platform ceiling is 60 seconds; at most 40 seconds
 * are allocated to the plan action, preserving a 20-second finalization reserve.
 */
export const MCP_TOOL_DEADLINE_MS = 30_000;
export const MCP_PLAN_STEP_DEADLINE_MS = 35_000;
export const MCP_ROUTE_MAX_DURATION_MS = 60_000;
export const MCP_PLAN_FINALIZATION_RESERVE_MS = 25_000;
export const MCP_PLAN_MIN_EXECUTION_WINDOW_MS = 10_000;

export function mcpExecutionDeadlineMs(isPlanStep: boolean, elapsedRouteMs = 0): number {
  if (!isPlanStep) return MCP_TOOL_DEADLINE_MS;
  const elapsed = Number.isFinite(elapsedRouteMs) && elapsedRouteMs >= 0
    ? elapsedRouteMs
    : MCP_ROUTE_MAX_DURATION_MS;
  const available = MCP_ROUTE_MAX_DURATION_MS - elapsed - MCP_PLAN_FINALIZATION_RESERVE_MS;
  return Math.max(0, Math.min(MCP_PLAN_STEP_DEADLINE_MS, available));
}

export function hasSafePlanExecutionWindow(deadlineMs: number): boolean {
  return Number.isFinite(deadlineMs) && deadlineMs >= MCP_PLAN_MIN_EXECUTION_WINDOW_MS;
}
