import crypto from 'crypto';
import { getClient } from '../db';
import { getToolCapability, resolveToolCapability } from './tool_capability_registry';
import { classifyDatabaseOperation } from './sql_policy';
export { classifyDatabaseOperation } from './sql_policy';
export type GovernanceRisk = 'read' | 'recovery' | 'write' | 'external' | 'destructive';

export type VerificationStatus = 'verified' | 'unknown' | 'not_started' | 'failed';

export type GovernanceDisposition = 'ALLOW' | 'DENY' | 'NEEDS_HUMAN' | 'DEFER';

export interface GovernancePolicyDecision {
  decision: 'allow' | 'deny' | 'approval_required' | 'defer';
  disposition: GovernanceDisposition;
  risk: GovernanceRisk;
  requiresApproval: boolean;
  policyVersion: string;
  reasons: string[];
  approvalId?: string;
  constraints: {
    actorId: string;
    sessionId: string;
    toolName: string;
  };
}

export interface PostActionVerification {
  status: VerificationStatus;
  summary: string;
  /** Server-observed resource hashes from the postcondition verifier. Never authorization. */
  observation?: {
    kind: 'github.write_file' | 'github.open_pr' | 'github.patch_file' | 'github.create_branch';
    repository: string;
    branch: string;
    path: string | null;
    content_sha256: string | null;
    message_sha256: string | null;
    pr: { base: string; title_sha256: string; body_sha256: string; draft: true } | null;
    create_branch: { from_branch: string; from_sha: string } | null;
    commit_sha: string | null;
    blob_sha: string | null;
    pr_number: number | null;
  } | null;
  rejected?: boolean;
}

const POLICY_VERSION = 'tool-gateway-2026-09-29.1';
const APPROVAL_TOKEN_VERSION = 'approval-v1';
const APPROVAL_TTL_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 30 * 1000;
const SECRET_KEY = /(?:pass(?:word|phrase)?|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|access[_-]?key)/i;

const MAX_REDACTION_DEPTH = 8;

const GOVERNANCE_WRITE_TOOLS = new Set([
  'write_file', 'write_file_governed', 'create_file', 'patch_file',
  'delete_file', 'delete_directory',
]);
const PROTECTED_GOVERNANCE_PREFIXES = [
  'lib/agents/', 'lib/lex_crs_agent/', 'app/api/mcp/', '.github/workflows/',
];
const PROTECTED_GOVERNANCE_PATHS = new Set([
  'lib', 'app/api', '.github',
  'lib/approval_requests.ts', 'lib/mcp_oauth.ts', 'lib/mcp_route_policy.ts',
  'lib/praxis.ts', 'lib/sovereign_kernel.ts', 'lib/kv.ts',
]);

/**
 * Enforcement code may be changed only on a reviewable feature branch.
 * The ordinary action approval is still required by the capability registry;
 * the branch/PR review is a second, independent gate before these changes can
 * reach main. This guard applies centrally to write, patch, create and delete
 * tools so adapters cannot bypass it.
 */
export function evaluateGovernancePathIntegrity(
  toolName: string,
  args: Record<string, unknown>,
): { allowed: boolean; reason: string } {
  if (!GOVERNANCE_WRITE_TOOLS.has(toolName)) {
    return { allowed: true, reason: 'Tool does not mutate a repository path.' };
  }
  if (toolName === 'patch_file' && args.dry_run === true) {
    return { allowed: true, reason: 'Read-only patch preview does not mutate protected governance code.' };
  }
  const rawPath = typeof args.path === 'string' ? args.path : '';
  if (!rawPath) return { allowed: true, reason: 'No repository path supplied.' };
  const normalized = rawPath.replace(/\\/g, '/').toLowerCase();
  if (normalized.startsWith('/') || normalized.split('/').some(part => part === '.' || part === '..')) {
    return { allowed: false, reason: 'Repository writes must use canonical relative paths without traversal segments.' };
  }
  const protectedPath = PROTECTED_GOVERNANCE_PATHS.has(normalized)
    || PROTECTED_GOVERNANCE_PREFIXES.some(prefix =>
      normalized === prefix.slice(0, -1) || normalized.startsWith(prefix));
  if (!protectedPath) return { allowed: true, reason: 'Target is outside protected governance code.' };
  const targetBranch = typeof args.branch === 'string' ? args.branch : '';
  const reviewableBranch = /^(fix|govern)\/[A-Za-z0-9._/-]{1,180}$/.test(targetBranch)
    && !targetBranch.includes('..') && !targetBranch.includes('//') && !targetBranch.endsWith('/')
    && !targetBranch.split('/').some(part => part === '.' || part === '..');
  if (!reviewableBranch) {
    return {
      allowed: false,
      reason: 'Protected governance code cannot be written directly to the default branch; use a non-main fix/* or govern/* branch and a reviewable pull request.',
    };
  }
  return {
    allowed: true,
    reason: 'Protected governance code is restricted to a reviewable non-main branch; normal action approval and PR review remain required.',
  };
}

export function deferGovernanceDecision(input: {
  toolName: string;
  actorId: string;
  sessionId: string;
  reason: string;
  risk?: GovernanceRisk;
}): GovernancePolicyDecision {
  return {
    decision: 'defer',
    disposition: 'DEFER',
    risk: input.risk ?? 'read',
    requiresApproval: false,
    policyVersion: POLICY_VERSION,
    reasons: [input.reason],
    constraints: { actorId: input.actorId, sessionId: input.sessionId, toolName: input.toolName },
  };
}

function stableValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACTION_DEPTH) return '[depth-limited]';
  if (Array.isArray(value)) return value.map(item => stableValue(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item, depth + 1)]));
  }
  return value;
}

/** Redacts credential-like values before diagnostics or human-readable output. */
export function redactGovernanceValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACTION_DEPTH) return '[redacted-depth-limit]';
  if (Array.isArray(value)) return value.map(item => redactGovernanceValue(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? '[REDACTED]' : redactGovernanceValue(item, depth + 1),
    ]));
  }
  if (typeof value === 'string' && value.length > 4096) return `${value.slice(0, 4096)}…[truncated]`;
  return value;
}

/** Redacts common inline credential forms in free-form prompts and context. */
export function redactGovernanceText(text: string): string {
  return text
    .replace(/\bauthorization\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, 'Authorization=[REDACTED]')
    .replace(/\b(password|passphrase|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]');
}

/** Stable hash for receipts and cache keys; raw arguments never enter the receipt text. */
export function hashGovernanceArguments(args: Record<string, unknown>): string {
  const actionArgs = Object.fromEntries(Object.entries(args)
    .filter(([key]) => !['approval_token', 'approval_id', 'approval_request_id'].includes(key)));
  return crypto.createHash('sha256').update(JSON.stringify(stableValue(actionArgs))).digest('hex');
}

interface GovernanceApprovalClaims {
  v: typeof APPROVAL_TOKEN_VERSION;
  jti: string;
  actorId: string;
  sessionId: string;
  toolName: string;
  argsHash: string;
  iat: number;
  exp: number;
}

function approvalSigningSecret(): string | undefined {
  return process.env.LEX_APPROVAL_SIGNING_SECRET || undefined;
}

function encodeApprovalPart(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function approvalSignature(signingInput: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
}

/** Creates a short-lived approval bound to one actor, session, tool, and action. */
export function createGovernanceApprovalToken(input: {
  actorId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  approvalId?: string;
  nowMs?: number;
  ttlMs?: number;
}): string {
  const secret = approvalSigningSecret();
  if (!secret) throw new Error('Approval signing secret is not configured.');
  const now = input.nowMs ?? Date.now();
  const claims: GovernanceApprovalClaims = {
    v: APPROVAL_TOKEN_VERSION,
    jti: input.approvalId ?? crypto.randomUUID(),
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: input.toolName,
    argsHash: hashGovernanceArguments(input.args),
    iat: now,
    exp: now + Math.min(input.ttlMs ?? APPROVAL_TTL_MS, APPROVAL_TTL_MS),
  };
  const encodedClaims = encodeApprovalPart(claims);
  const signingInput = `${APPROVAL_TOKEN_VERSION}.${encodedClaims}`;
  return `${signingInput}.${approvalSignature(signingInput, secret)}`;
}

export function verifyGovernanceApprovalToken(input: {
  token: unknown;
  actorId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  nowMs?: number;
}): { valid: boolean; approvalId?: string; expiresAt?: number; reason: string } {
  const secret = approvalSigningSecret();
  if (!secret) return { valid: false, reason: 'Approval signing secret is not configured.' };
  if (typeof input.token !== 'string') return { valid: false, reason: 'No signed approval token was supplied.' };
  const parts = input.token.split('.');
  if (parts.length !== 3 || parts[0] !== APPROVAL_TOKEN_VERSION) {
    return { valid: false, reason: 'Approval token format or version is invalid.' };
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  const expected = Buffer.from(approvalSignature(signingInput, secret));
  const received = Buffer.from(parts[2]);
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return { valid: false, reason: 'Approval token signature is invalid.' };
  }
  let claims: GovernanceApprovalClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as GovernanceApprovalClaims;
  } catch {
    return { valid: false, reason: 'Approval token claims are not valid JSON.' };
  }
  const now = input.nowMs ?? Date.now();
  if (claims.v !== APPROVAL_TOKEN_VERSION || !claims.jti || !Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)) {
    return { valid: false, reason: 'Approval token claims are incomplete.' };
  }
  if (claims.iat > now + CLOCK_SKEW_MS || claims.exp <= now) {
    return { valid: false, reason: 'Approval token is expired or not yet valid.' };
  }
  if (claims.actorId !== input.actorId || claims.sessionId !== input.sessionId || claims.toolName !== input.toolName) {
    return { valid: false, reason: 'Approval token is bound to a different actor, session, or tool.' };
  }
  if (claims.argsHash !== hashGovernanceArguments(input.args)) {
    return { valid: false, reason: 'Approval token is bound to different action arguments.' };
  }
  return { valid: true, approvalId: claims.jti, expiresAt: claims.exp, reason: 'Signed approval token is valid and action-bound.' };
}

/**
 * Atomically consumes a valid approval ID. The unique primary key makes the
 * check-and-consume operation safe across concurrent application instances.
 */
export async function consumeGovernanceApprovalToken(input: {
  token: unknown;
  actorId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  nowMs?: number;
}): Promise<{ consumed: boolean; approvalId?: string; reason: string }> {
  const verified = verifyGovernanceApprovalToken(input);
  if (!verified.valid || !verified.approvalId || !verified.expiresAt) {
    return { consumed: false, reason: verified.reason };
  }
  try {
    const db = getClient();
    await db.execute({
      sql: `CREATE TABLE IF NOT EXISTS governance_approval_consumptions (
        approval_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        consumed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      args: [],
    });
    await db.execute({
      sql: 'DELETE FROM governance_approval_consumptions WHERE expires_at < ?',
      args: [input.nowMs ?? Date.now()],
    });
    const inserted = await db.execute({
      sql: `INSERT OR IGNORE INTO governance_approval_consumptions
        (approval_id, actor_id, session_id, tool_name, consumed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
      args: [verified.approvalId, input.actorId, input.sessionId, input.toolName, input.nowMs ?? Date.now(), verified.expiresAt],
    });
    if ((inserted.rowsAffected ?? 0) !== 1) {
      return { consumed: false, approvalId: verified.approvalId, reason: 'Approval token has already been consumed.' };
    }
    return { consumed: true, approvalId: verified.approvalId, reason: 'Approval token consumed exactly once.' };
  } catch {
    return { consumed: false, approvalId: verified.approvalId, reason: 'Approval consumption store unavailable; execution denied by fail-closed policy.' };
  }
}

/**
 * Release a consumed signed token only when cancellation is observed before
 * action dispatch. The approval ID is signed into the token and is unique.
 */
export async function releaseConsumedGovernanceApprovalToken(input: {
  approvalId: string;
  actorId: string;
  sessionId: string;
  toolName: string;
}): Promise<boolean> {
  try {
    const result = await getClient().execute({
      sql: `DELETE FROM governance_approval_consumptions
            WHERE approval_id = ? AND actor_id = ? AND session_id = ? AND tool_name = ?`,
      args: [input.approvalId, input.actorId, input.sessionId, input.toolName],
    });
    return (result.rowsAffected ?? 0) === 1;
  } catch {
    return false;
  }
}

export function classifyGovernanceRisk(toolName: string, args: Record<string, unknown> = {}): GovernanceRisk {
  if (toolName === 'query_database' || toolName === 'execute_sql') {
    const operation = classifyDatabaseOperation(String(args.sql ?? args.query ?? ''));
    if (operation === 'invalid') return 'destructive';
    if (toolName === 'execute_sql' && operation !== 'read') return 'destructive';
    return operation;
  }
  let registered: ReturnType<typeof resolveToolCapability> | undefined;
  try { registered = resolveToolCapability(toolName, args); } catch { registered = undefined; }
  if (registered) {
    switch (registered.capability) {
      case 'read':
      case 'recovery_probe': return 'read';
      case 'recovery': return 'recovery';
      case 'write': return 'write';
      case 'external':
      case 'network':
      case 'delegate': return 'external';
      case 'destructive':
      case 'execute':
      case 'financial':
      case 'identity': return 'destructive';
    }
  }
  // Legacy compatibility is intentionally conservative. Unknown tools are
  // admitted only by the reference monitor before execution; this fallback
  // keeps standalone policy classification safe for callers that inspect an
  // unregistered name without executing it.
  if (/^(?:get|list|read|search|review|simulate|explain|check|verify)/i.test(toolName)) return 'read';
  if (/(?:delete|destroy|drop|revoke|billing|access)/i.test(toolName)) return 'destructive';
  if (/(?:dispatch|publish|deploy|send|create_.*(?:issue|pull|deployment))/i.test(toolName)) return 'external';
  return 'write';
}

/**
 * Central policy decision used by every execution surface. Authentication and
 * trajectory checks remain separate concerns; this function only evaluates the
 * tool/action envelope and returns a structured, machine-readable decision.
 */
export function evaluateToolGovernance(input: {
  toolName: string;
  args: Record<string, unknown>;
  sessionId: string;
  actorId: string;
  authorized: boolean;
  approvalToken?: unknown;
  nowMs?: number;
}): GovernancePolicyDecision {
  const risk = classifyGovernanceRisk(input.toolName, input.args);
  const resolvedCapability = (() => {
    try { return resolveToolCapability(input.toolName, input.args); } catch { return undefined; }
  })();
  // Bounded recovery is a distinct control-plane capability. It may mutate
  // only the caller's own recovery trajectory and never grants write authority,
  // so it must remain usable while a session is below N_MIN. Ordinary writes,
  // external actions, and destructive actions remain approval-gated.
  // run_governance execute mode is a stateful MEDIUM-risk governance turn,
  // but it is not an arbitrary action dispatcher: the governed endpoint owns
  // authorization of the requested action. Preserve its established no-token
  // bootstrap path while keeping its write classification for CRS/M escalation.
  const governanceTurnOwnsAuthorization = input.toolName === 'run_governance'
    && input.args.governance_mode !== 'simulate';
  // Approval creation is the human-approval bootstrap control. Requiring an
  // approval to request an approval creates a deadlock, so this one operation
  // is explicitly exempt while the consequential target action remains gated.
  const approvalControl = input.toolName === 'request_approval';
  const requiresApproval = !approvalControl && !governanceTurnOwnsAuthorization
    && ((risk !== 'read' && risk !== 'recovery')
      || (resolvedCapability?.approvalRequired ?? false));
  const reasons: string[] = [];
  if (!input.authorized) {
    reasons.push('Caller or capability scope does not authorize this tool.');
    return {
      decision: 'deny', disposition: 'DENY', risk, requiresApproval, policyVersion: POLICY_VERSION, reasons,
      constraints: { actorId: input.actorId, sessionId: input.sessionId, toolName: input.toolName },
    };
  }
  const approval = requiresApproval
    ? verifyGovernanceApprovalToken({
      token: input.approvalToken,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: input.toolName,
      args: input.args,
      nowMs: input.nowMs,
    })
    : { valid: true, reason: 'Approval is not required for this risk class.' };
  if (requiresApproval && !approval.valid) {
    reasons.push(approval.reason);
    return {
      decision: 'approval_required', disposition: 'NEEDS_HUMAN', risk, requiresApproval, policyVersion: POLICY_VERSION, reasons,
      constraints: { actorId: input.actorId, sessionId: input.sessionId, toolName: input.toolName },
    };
  }
  reasons.push(`Caller is authorized for ${input.toolName}.`);
  reasons.push(`Classified as ${risk}; arguments are receipt-hashed without diagnostic disclosure.`);
  if (approval.approvalId) reasons.push(`Signed approval ${approval.approvalId} is bound to this action.`);
  return {
    decision: 'allow', disposition: 'ALLOW', risk, requiresApproval, policyVersion: POLICY_VERSION, reasons,
    ...(approval.approvalId ? { approvalId: approval.approvalId } : {}),
    constraints: { actorId: input.actorId, sessionId: input.sessionId, toolName: input.toolName },
  };
}

/**
 * Conservative generic verification: reads with a non-empty result are
 * verifiable at the tool boundary; writes/externals remain unknown until a
 * caller supplies a resource-specific verifier. A call denied before invocation
 * is passed as `undefined`; never infer execution state from arbitrary payload
 * text, which may legitimately contain governance marker strings as source data.
 */
export function verifyToolResult(toolName: string, result: string | undefined, risk = classifyGovernanceRisk(toolName)): PostActionVerification {
  if (result === undefined) return { status: 'not_started', summary: 'Tool was not invoked.' };
  // Read adapters throw on transport/lookup/storage failures. A resolved empty
  // file is still a successful read and must not be confused with a failure.
  if (risk === 'read') {
    // This diagnostic adapter can resolve while explicitly reporting that no
    // canonical snapshot was available. That is not a completed state read.
    if (toolName === 'get_constitutional_state') {
      try {
        const parsed = JSON.parse(result) as { available?: unknown };
        if (parsed && typeof parsed === 'object' && parsed.available === false) {
          return {
            status: 'unknown',
            summary: 'Canonical governance state is unavailable; no authoritative state snapshot was read.',
          };
        }
      } catch {
        // Non-JSON fallback responses are valid for the unscoped diagnostic query.
      }
    }
    return { status: 'verified', summary: 'Read handler resolved successfully.' };
  }
  if (!result.trim()) return { status: 'failed', summary: 'Tool returned an empty result.' };
  return { status: 'unknown', summary: 'Tool returned, but resource state requires a tool-specific post-action verifier.' };
}

export const TOOL_GOVERNANCE_POLICY_VERSION = POLICY_VERSION;
