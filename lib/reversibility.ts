/**
 * Single reversibility classification for governed tools.
 *
 * Reversible repository actions may be authorized by an approved plan or a
 * human-approved envelope. Irreversible or external effects always require
 * exact-effect human approval, even when an envelope is active.
 */

export const REVERSIBLE_REPOSITORY_TOOLS = ['create_branch', 'write_file', 'patch_file', 'open_pr'] as const;
export type ReversibleRepositoryTool = typeof REVERSIBLE_REPOSITORY_TOOLS[number];

export const IRREVERSIBLE_OR_EXTERNAL_TOOLS = [
  'merge_pr', 'merge', 'deploy', 'create_deployment', 'dispatch_workflow',
  'send_email', 'publish_post', 'create_issue', 'create_pull_request',
  'http_post', 'http_put', 'http_patch', 'curl_post',
  'delete_file', 'delete_directory', 'delete_repository', 'delete_branch',
  'revoke_key', 'change_access', 'change_billing', 'drop_table',
  'execute_destructive_sql', 'execute_sql',
  'rotate_identity', 'authorize_tool_action', 'authorize_external_action',
  'create_principal_delegation', 'revoke_principal_delegation',
  'consume_external_action',
] as const;

export const PROTECTED_BRANCHES = ['main', 'master', 'production', 'prod'] as const;

export type ReversibilityTier = 'reversible' | 'irreversible' | 'read_or_control';

export interface ReversibilityDecision {
  tier: ReversibilityTier;
  envelopeEligible: boolean;
  reason: string;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function isProtectedBranch(branch: string): boolean {
  const normalized = branch.trim().toLowerCase();
  return (PROTECTED_BRANCHES as readonly string[]).includes(normalized);
}

export function isReversibleRepositoryTool(toolName: string): toolName is ReversibleRepositoryTool {
  return (REVERSIBLE_REPOSITORY_TOOLS as readonly string[]).includes(toolName);
}

export function classifyReversibility(toolName: string, args: Record<string, unknown> = {}): ReversibilityDecision {
  if ((IRREVERSIBLE_OR_EXTERNAL_TOOLS as readonly string[]).includes(toolName)) {
    return {
      tier: 'irreversible',
      envelopeEligible: false,
      reason: `${toolName} is irreversible or externally effective and always requires exact-effect human approval.`,
    };
  }

  if (toolName === 'create_branch' || toolName === 'write_file' || toolName === 'patch_file') {
    const branch = asString(args.branch);
    if (!branch || isProtectedBranch(branch) || branch === 'main') {
      return {
        tier: 'irreversible',
        envelopeEligible: false,
        reason: `${toolName} on a missing, main, or protected branch is not envelope-eligible.`,
      };
    }
    return {
      tier: 'reversible',
      envelopeEligible: true,
      reason: `${toolName} on a non-protected branch is reversible repository work.`,
    };
  }

  if (toolName === 'open_pr') {
    const head = asString(args.head);
    const base = asString(args.base);
    const draft = args.draft === true;
    if (!draft || !head || isProtectedBranch(head) || !base || base === 'main' || isProtectedBranch(base)) {
      return {
        tier: 'irreversible',
        envelopeEligible: false,
        reason: 'Only a draft pull request from a non-protected head to a non-main, non-protected base is envelope-eligible.',
      };
    }
    return {
      tier: 'reversible',
      envelopeEligible: true,
      reason: 'A draft pull request to a non-main base is reversible repository work.',
    };
  }

  return {
    tier: 'read_or_control',
    envelopeEligible: false,
    reason: `${toolName} is not a reversible repository write.`,
  };
}

export function requiresExactEffectApproval(toolName: string, args: Record<string, unknown> = {}): boolean {
  return classifyReversibility(toolName, args).tier === 'irreversible';
}
