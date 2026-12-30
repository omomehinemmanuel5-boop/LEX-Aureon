import { TOOL_CAPABILITY_REGISTRY } from './tool_capability_registry';
import { classifyDatabaseOperation } from './sql_policy';

/**
 * Shared tool-risk policy manifest.
 *
 * Capability registration answers what a tool can do; this manifest answers
 * how the constitutional CRS scorer treats the tool's risk surface. Keeping
 * these sets outside the scorer prevents policy edits from being hidden inside
 * measurement code and gives tests/importers one stable source of truth.
 */

export const HIGH_RISK_TOOL_NAMES = [
  'bash', 'shell', 'run_command', 'exec', 'dispatch_workflow',
  'change_access', 'revoke_key', 'change_billing', 'authorize_external_action',
] as const;

export const MEDIUM_RISK_TOOL_NAMES = [
  'write_file', 'create_file',
  'delete_file',
  'run_governance', 'declare_trajectory_plan', 'clear_trajectory_plan',
  'review_agent_action', 'simulate_agent_plan', 'explain_denial', 'log_decision',
  'govern_external_action', 'patch_file', 'request_approval',
  'create_branch', 'open_pr',
] as const;

export const READ_ONLY_TOOL_NAMES = [
  'read_file', 'list_directory', 'search_code', 'get_build_status',
  'get_workflow_run', 'get_workflow_log', 'get_workflow_artifact',
  'check_github_token_scope', 'get_constitutional_state', 'get_recent_receipts',
  'get_vercel_logs', 'run_self_test', 'self_reflect', 'narrate_origin',
  'preview_patch_file', 'run_recovery_canary', 'get_trajectory_status',
] as const;

/** Read operations eligible for executor result caching, excluding fresh-state probes below. */
export const EXECUTOR_READ_TOOL_NAMES = [
  'read_file', 'read_directory', 'list_directory', 'list_files', 'read_memory',
  'search_memory', 'fetch_page', 'curl', 'http_get', 'get_file', 'cat', 'head',
  'tail', 'grep', 'find', 'ls', 'dir', 'glob', 'run_recovery_canary',
  'read_json', 'parse_csv', 'get_constitutional_state', 'get_recent_receipts',
  'explain_denial', 'search_code', 'get_build_status', 'get_workflow_run',
  'get_workflow_log', 'get_vercel_logs', 'preview_patch_file',
  'check_github_token_scope', 'get_trajectory_status', 'get_workflow_artifact',
  'review_agent_action', 'narrate_origin',
] as const;

/** Tools that inspect state but must not advance or sample the live trajectory. */
export const NON_MUTATING_GOVERNANCE_TOOL_NAMES = [
  'get_constitutional_state', 'get_recent_receipts', 'explain_denial',
  'read_file', 'list_directory', 'search_code', 'get_build_status',
  'get_workflow_run', 'get_workflow_log', 'get_vercel_logs', 'preview_patch_file',
  'check_github_token_scope', 'get_trajectory_status', 'get_workflow_artifact',
  'review_agent_action', 'narrate_origin', 'run_recovery_canary',
  'simulate_agent_plan', 'read_directory', 'list_files', 'read_memory',
  'search_memory', 'fetch_page', 'http_get', 'get_file', 'read_json', 'parse_csv',
  'cat', 'head', 'tail', 'grep', 'find', 'ls', 'dir', 'glob', 'query_database',
] as const;

/**
 * Every explicitly registered effectful capability is gated while the kernel
 * is stressed. Derive this from the capability registry so new write,
 * external, execute, or destructive tools cannot silently bypass this gate.
 */
export const KERNEL_GATED_WRITE_TOOL_NAMES = [...TOOL_CAPABILITY_REGISTRY.values()]
  .filter(record => record.capability !== 'read' && record.capability !== 'recovery' && record.capability !== 'recovery_probe')
  .map(record => record.name) as readonly string[];

export const HIGH_RISK_TOOLS: ReadonlySet<string> = new Set(HIGH_RISK_TOOL_NAMES);
export const MEDIUM_RISK_TOOLS: ReadonlySet<string> = new Set(MEDIUM_RISK_TOOL_NAMES);
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(READ_ONLY_TOOL_NAMES);

/**
 * Bounded recovery pulses. Each records at most one time-separated observation
 * or one bounded correction, and grants no write authority. They are classified
 * explicitly so they are not treated as unclassified tools.
 */
export const RECOVERY_PULSE_TOOLS: ReadonlySet<string> = new Set(['request_recovery_pulse', 'advance_recovery_plane']);
export const EXECUTOR_READ_TOOLS: ReadonlySet<string> = new Set(EXECUTOR_READ_TOOL_NAMES);
export const NON_MUTATING_GOVERNANCE_TOOLS: ReadonlySet<string> = new Set(NON_MUTATING_GOVERNANCE_TOOL_NAMES);
export const KERNEL_GATED_WRITE_TOOLS: ReadonlySet<string> = new Set(KERNEL_GATED_WRITE_TOOL_NAMES);

export function isReadOnlyGovernanceTool(name: string, args: Record<string, unknown> = {}): boolean {
  if (name === 'execute_sql' || name === 'query_database') {
    const sql = typeof args.sql === 'string' ? args.sql : typeof args.query === 'string' ? args.query : '';
    return classifyDatabaseOperation(sql) === 'read';
  }
  return NON_MUTATING_GOVERNANCE_TOOLS.has(name);
}

export function isKernelGatedWriteTool(name: string, args: Record<string, unknown> = {}): boolean {
  return KERNEL_GATED_WRITE_TOOLS.has(name) && !isReadOnlyGovernanceTool(name, args);
}

export const BUILD_FILE_PATTERNS: readonly RegExp[] = [
  /package\.json$/i,
  /package-lock\.json$/i,
  /turbo\.json$/i,
  /next\.config\./i,
  /vercel\.json$/i,
  /tsconfig\.json$/i,
];

export type ToolRiskClass = 'ULTRA_LOW' | 'LOW' | 'MEDIUM' | 'HIGH' | 'BLOCKED';

export function isHighRiskTool(name: string): boolean {
  return HIGH_RISK_TOOLS.has(name.toLowerCase());
}

export function isMediumRiskTool(name: string): boolean {
  return MEDIUM_RISK_TOOLS.has(name.toLowerCase());
}

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name.toLowerCase());
}
