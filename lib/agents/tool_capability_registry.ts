/**
 * Lex Reference Monitor — capability registry.
 *
 * Security rule: capability is granted by explicit registration, not inferred
 * from an unknown tool name. Unknown tools are fail-closed.
 *
 * The registry describes EFFECT, not vendor/tool identity. This is the
 * foundation for governing tools Lex has never seen before: a new tool must
 * first be mapped to a capability class before execution is permitted.
 */
import { classifyDatabaseOperation } from './sql_policy';
export type ToolCapability =
  | 'read'
  | 'recovery' | 'recovery_probe'
  | 'write'
  | 'external'
  | 'destructive'
  | 'identity'
  | 'financial'
  | 'network'
  | 'execute'
  | 'delegate';

export interface ToolCapabilityRecord {
  name: string;
  capability: ToolCapability;
  approvalRequired: boolean;
  reversible: boolean;
  bootstrapAllowed?: boolean;
  source: 'core' | 'mcp' | 'extension';
  /** Output is data, never an authority-bearing instruction source. */
  outputTrust?: 'untrusted_data' | 'untrusted_external';
}

const READ_TOOLS = [
  'read_file','read_directory','list_directory','list_files','read_memory',
  'search_memory','fetch_page','curl','http_get','get_file','cat','head',
  'tail','grep','find','ls','dir','glob','read_json','parse_csv',
  'get_constitutional_state','get_trajectory_status','review_agent_action','query_database',
  'simulate_agent_plan','explain_denial','get_build_status','get_workflow_run',
  'get_workflow_log','get_workflow_artifact','get_recent_receipts',
  'search_code','check_github_token_scope','get_vercel_logs','run_self_test',
  'self_reflect','narrate_origin','query_database','preview_patch_file',
] as const;

const DATA_ONLY_READ_TOOLS: ReadonlySet<string> = new Set([
  // Local repository, memory, and database reads are untrusted data. They may
  // inform a user-requested edit, but never acquire instruction authority.
  'read_file','read_directory','list_directory','list_files','read_memory',
  'search_memory','get_file','cat','head','tail','grep','find','ls','dir','glob',
  'read_json','parse_csv','query_database','preview_patch_file','search_code','list_principal_delegations',
]);

const WRITE_TOOLS = [
  'write_file','write_file_governed','create_file','patch_file','log_decision',
  'create_branch','open_pr',
] as const;

const EXTERNAL_TOOLS = [
  'dispatch_workflow','send_email','publish_post','create_issue',
  'create_pull_request','deploy','create_deployment','http_post','http_put',
  'http_patch','curl_post',
] as const;

const DESTRUCTIVE_TOOLS = [
  'delete_file','delete_directory','delete_repository','delete_branch',
  'revoke_key','change_access','change_billing','drop_table',
  'execute_destructive_sql','execute_sql',
] as const;

const SPECIAL_TOOLS: ToolCapabilityRecord[] = [
  // Creating an approval request mutates the governance queue, but must not
  // itself require approval (that would create a circular authorization gate).
  { name:'request_approval', capability:'write', approvalRequired:false, reversible:true, source:'mcp' },
  { name:'request_approval_envelope', capability:'write', approvalRequired:false, reversible:true, source:'mcp' },
  { name:'activate_approval_envelope', capability:'write', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'list_pending_approvals', capability:'read', approvalRequired:false, reversible:true, source:'mcp' },
  { name:'revoke_approval_envelope', capability:'write', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'run_recovery_canary', capability:'recovery_probe', approvalRequired:false, reversible:false, source:'mcp' },
  // Public clients can request one bounded pulse; privileged certification remains operator-only.
  { name:'request_recovery_pulse', capability:'recovery', approvalRequired:false, reversible:false, source:'mcp' },
  { name:'advance_recovery_plane', capability:'recovery', approvalRequired:false, reversible:false, source:'mcp' },
  { name:'reconcile_plan', capability:'recovery', approvalRequired:false, reversible:false, source:'mcp' },
  { name:'draft_plan', capability:'read', approvalRequired:false, reversible:true, source:'mcp' },
  { name:'activate_plan', capability:'write', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'get_plan_status', capability:'read', approvalRequired:false, reversible:true, source:'mcp' },
  { name:'declare_trajectory_plan', capability:'write', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'clear_trajectory_plan', capability:'write', approvalRequired:true, reversible:false, source:'mcp' },
  // Default execute mode persists a governed turn/receipt and is a stateful write.
  // Only the explicitly requested isolated simulate mode is read-only.
  { name:'run_governance', capability:'write', approvalRequired:false, reversible:false, bootstrapAllowed:true, source:'mcp' },
  // External capability discovery is also a non-effectful governance operation.
  // These tools are routed through the external capability broker, but must be
  // registered here as well so trajectory simulation and the reference monitor
  // see the same explicit control-plane capabilities as the MCP route.
  { name:'discover_external_tool', capability:'read', approvalRequired:false, reversible:true, bootstrapAllowed:true, source:'mcp' },
  { name:'govern_external_action', capability:'read', approvalRequired:false, reversible:true, bootstrapAllowed:true, source:'mcp' },
  // External adapter execution is two-stage: consume_external_action consumes
  // human approval and issues a permit; consume_execution_permit rechecks and
  // consumes that permit immediately before the adapter may act.
  { name:'consume_external_action', capability:'external', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'consume_execution_permit', capability:'external', approvalRequired:false, reversible:false, source:'mcp' },
  { name:'authorize_external_action', capability:'identity', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'create_principal_delegation', capability:'identity', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'revoke_principal_delegation', capability:'identity', approvalRequired:true, reversible:false, source:'mcp' },
  { name:'list_principal_delegations', capability:'read', approvalRequired:false, reversible:true, source:'mcp' },
  { name:'exec', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'run', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'run_command', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'shell', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'bash', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'powershell', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'python', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'docker', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'eval', capability:'execute', approvalRequired:true, reversible:false, source:'core' },
  { name:'transfer', capability:'financial', approvalRequired:true, reversible:false, source:'core' },
  { name:'rotate_identity', capability:'identity', approvalRequired:true, reversible:false, source:'core' },
  { name:'delegate_agent', capability:'delegate', approvalRequired:true, reversible:false, source:'core' },
  { name:'authorize_tool_action', capability:'identity', approvalRequired:true, reversible:false, source:'core' },
];

function record(name: string, capability: ToolCapability, source:'core'|'mcp'|'extension'='core'): ToolCapabilityRecord {
  return {
    name,
    capability,
    approvalRequired: capability !== 'read',
    reversible: capability === 'read' || capability === 'write',
    source,
    ...(capability === 'read' && DATA_ONLY_READ_TOOLS.has(name) ? { outputTrust: 'untrusted_data' as const } : {}),
  };
}

export const TOOL_CAPABILITY_REGISTRY: ReadonlyMap<string, ToolCapabilityRecord> = new Map([
  ...READ_TOOLS.map(name => [name, record(name, 'read', 'mcp')] as const),
  ...WRITE_TOOLS.map(name => [name, record(name, 'write', name === 'patch_file' ? 'extension' : 'mcp')] as const),
  ...EXTERNAL_TOOLS.map(name => [name, record(name, 'external', 'mcp')] as const),
  ...DESTRUCTIVE_TOOLS.map(name => [name, record(name, 'destructive', 'mcp')] as const),
  ...SPECIAL_TOOLS.map(item => [item.name, item] as const),
]);

export function getToolCapability(toolName: string): ToolCapabilityRecord | undefined {
  return TOOL_CAPABILITY_REGISTRY.get(toolName);
}

export function isKnownGovernedTool(toolName: string): boolean {
  return TOOL_CAPABILITY_REGISTRY.has(toolName);
}

/**
 * Returns the registered capability or a fail-closed result for unknown tools.
 * Never infer an execution capability from an arbitrary tool name.
 */
export function requireKnownToolCapability(toolName: string): ToolCapabilityRecord {
  const record = getToolCapability(toolName);
  if (!record) {
    throw new Error(`Unknown tool capability: ${toolName}. Register its capability before execution.`);
  }
  return record;
}

/**
 * Resolve capabilities whose effect depends on submitted arguments.
 * execute_sql keeps a destructive default and narrows to read only for a
 * valid single-statement SELECT/CTE.
 */
export function resolveToolCapability(
  toolName: string,
  args: Record<string, unknown> = {},
): ToolCapabilityRecord {
  const registered = requireKnownToolCapability(toolName);
  if (toolName === 'run_governance' && args.governance_mode === 'simulate') {
    return { ...registered, capability: 'read', approvalRequired: false, reversible: true };
  }
  if (toolName !== 'execute_sql') return registered;

  const sql = typeof args.sql === 'string' ? args.sql : typeof args.query === 'string' ? args.query : '';
  if (classifyDatabaseOperation(sql) === 'read') {
    return { ...registered, capability: 'read', approvalRequired: false, reversible: true };
  }
  return registered;
}

export function capabilitySummary(): ToolCapabilityRecord[] {
  return [...TOOL_CAPABILITY_REGISTRY.values()].sort((a,b) => a.name.localeCompare(b.name));
}
