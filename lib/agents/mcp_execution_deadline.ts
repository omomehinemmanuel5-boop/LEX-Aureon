/**
 * Route-budget coordination for governed MCP dispatch.
 * Plan-bound GitHub writes include independent postcondition verification and
 * atomic plan finalization, so they receive a longer internal deadline while
 * remaining below the route's platform execution ceiling.
 */
export const MCP_TOOL_DEADLINE_MS = 30_000;
export const MCP_PLAN_STEP_DEADLINE_MS = 50_000;

export function mcpExecutionDeadlineMs(isPlanStep: boolean): number {
  return isPlanStep ? MCP_PLAN_STEP_DEADLINE_MS : MCP_TOOL_DEADLINE_MS;
}
