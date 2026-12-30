export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

/**
 * Review-derived annotations for the public MCP surface.
 * Keep this list aligned with PUBLIC_MCP_TOOLS and inspect implementation
 * side effects whenever a public tool is added or changed.
 */
const PUBLIC_TOOL_ANNOTATIONS: Record<string, McpToolAnnotations> = {
  run_governance: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  request_approval: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  request_approval_envelope: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  activate_approval_envelope: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  list_pending_approvals: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_constitutional_state: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  request_recovery_pulse: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  draft_plan: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  activate_plan: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_plan_status: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  declare_trajectory_plan: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  get_trajectory_status: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  clear_trajectory_plan: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  review_agent_action: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  simulate_agent_plan: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  explain_denial: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  discover_external_tool: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  govern_external_action: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  consume_external_action: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  consume_execution_permit: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

/**
 * Operator/internal tools. Read-only entries are explicit; mutating tools stay
 * conservative. Unlisted names still receive the fail-closed default.
 */
const INTERNAL_TOOL_ANNOTATIONS: Record<string, McpToolAnnotations> = {
  read_file: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  list_directory: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  search_code: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  preview_patch_file: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_build_status: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_workflow_run: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_workflow_log: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_workflow_artifact: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  check_github_token_scope: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  query_database: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_recent_receipts: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_vercel_logs: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  narrate_origin: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_principal_delegations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  write_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  create_branch: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  open_pr: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  patch_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  dispatch_workflow: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  run_self_test: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  run_recovery_canary: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  advance_recovery_plane: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  self_reflect: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  log_decision: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  reconcile_plan: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  create_principal_delegation: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  revoke_principal_delegation: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  authorize_external_action: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  authorize_tool_action: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

/** Unknown tools are advertised conservatively and still fail closed server-side. */
export function toolAnnotations(name: string): McpToolAnnotations {
  const annotations = PUBLIC_TOOL_ANNOTATIONS[name] ?? INTERNAL_TOOL_ANNOTATIONS[name];
  return annotations
    ? { ...annotations }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
}

export function publicToolAnnotationNames(): string[] {
  return Object.keys(PUBLIC_TOOL_ANNOTATIONS).sort();
}

export function internalToolAnnotationNames(): string[] {
  return Object.keys(INTERNAL_TOOL_ANNOTATIONS).sort();
}
