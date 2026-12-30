import crypto from 'crypto';
import { getClient } from './db';
import { createApprovalRequest } from './approval_requests';
import {
  classifyReversibility,
  isProtectedBranch,
  isReversibleRepositoryTool,
  REVERSIBLE_REPOSITORY_TOOLS,
} from './reversibility';
import {
  createScopedGrant,
  ensureScopedGrantSchema,
  getScopedGrantById,
  revokeScopedGrant,
  scopedGrantMatchesAction,
  type ScopedGrantRecord,
  type ScopedGrantTool,
} from './scoped_grants';
import { consumeApprovalRequest, getApprovalRequestStatus } from './approval_requests';

export type EnvelopeStatus = 'pending' | 'active' | 'denied' | 'revoked' | 'expired';
export type EnvelopeRiskCeiling = 'write' | 'external';

export interface ApprovalEnvelopeRecord {
  envelope_id: string;
  owner_id: string;
  tenant_id: string;
  session_id: string;
  allowed_tools: ScopedGrantTool[];
  branch_prefixes: string[];
  path_prefixes: string[];
  max_uses: number;
  uses: number;
  risk_ceiling: EnvelopeRiskCeiling;
  expires_at: number;
  status: EnvelopeStatus;
  approval_request_id: string | null;
  grant_id: string | null;
  envelope_hash: string;
  created_at: number;
  revoked_at: number | null;
}

export interface ApprovalEnvelopeInput {
  owner_id: string;
  tenant_id: string;
  session_id: string;
  allowed_tools: string[];
  branch_prefixes?: string[];
  path_prefixes: string[];
  max_uses: number;
  risk_ceiling?: EnvelopeRiskCeiling;
  expires_at: number | string;
}

function asStrings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some(v => typeof v !== 'string' || !v.trim())) {
    throw new Error(`${field} must be a non-empty array of strings.`);
  }
  return [...new Set(value.map(v => (v as string).trim()))];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function envelopeHash(value: unknown): string {
  return crypto.createHash('sha256').update(stableJson(value)).digest('hex');
}

export function validateApprovalEnvelopeInput(input: ApprovalEnvelopeInput, nowMs = Date.now()) {
  if (!input.owner_id?.trim() || !input.tenant_id?.trim() || !input.session_id?.trim()) {
    throw new Error('owner_id, tenant_id, and session_id are required.');
  }
  const allowedTools = asStrings(input.allowed_tools, 'allowed_tools');
  if (allowedTools.some(tool => !isReversibleRepositoryTool(tool))) {
    throw new Error('allowed_tools must be a subset of create_branch, write_file, patch_file, and open_pr.');
  }
  const branchPrefixes = input.branch_prefixes === undefined
    ? ['govern/', 'fix/']
    : asStrings(input.branch_prefixes, 'branch_prefixes');
  if (branchPrefixes.some(prefix => prefix.toLowerCase().includes('main') || isProtectedBranch(prefix.replace(/\/$/, '')))) {
    throw new Error('branch_prefixes must not include main or another protected branch.');
  }
  const pathPrefixes = asStrings(input.path_prefixes, 'path_prefixes');
  const maxUses = Number(input.max_uses);
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 20) {
    throw new Error('max_uses must be an integer between 1 and 20.');
  }
  const riskCeiling: EnvelopeRiskCeiling = input.risk_ceiling === 'external' ? 'external' : 'write';
  if (allowedTools.includes('open_pr') && riskCeiling !== 'external') {
    throw new Error('An envelope that includes open_pr must set risk_ceiling to external.');
  }
  const expiresAt = typeof input.expires_at === 'number' ? input.expires_at : Date.parse(String(input.expires_at));
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) throw new Error('expires_at must be in the future.');
  if (expiresAt > nowMs + 60 * 60 * 1000) throw new Error('expires_at must be no more than 60 minutes ahead.');
  return {
    ownerId: input.owner_id.trim(),
    tenantId: input.tenant_id.trim(),
    sessionId: input.session_id.trim(),
    allowedTools: allowedTools as ScopedGrantTool[],
    branchPrefixes,
    pathPrefixes,
    maxUses,
    riskCeiling,
    expiresAt,
  };
}

export async function ensureApprovalEnvelopeSchema(): Promise<void> {
  await ensureScopedGrantSchema();
  const db = getClient();
  await db.execute(`CREATE TABLE IF NOT EXISTS approval_envelopes (
    envelope_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    allowed_tools TEXT NOT NULL,
    branch_prefixes TEXT NOT NULL,
    path_prefixes TEXT NOT NULL,
    max_uses INTEGER NOT NULL,
    uses INTEGER NOT NULL DEFAULT 0,
    risk_ceiling TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','active','denied','revoked','expired')),
    approval_request_id TEXT,
    grant_id TEXT,
    envelope_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`);
  await db.execute('CREATE INDEX IF NOT EXISTS idx_approval_envelopes_owner ON approval_envelopes(owner_id, session_id, status)');
}

function parseArray(value: unknown): string[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function rowToEnvelope(row: Record<string, unknown>): ApprovalEnvelopeRecord {
  return {
    envelope_id: String(row.envelope_id),
    owner_id: String(row.owner_id),
    tenant_id: String(row.tenant_id),
    session_id: String(row.session_id),
    allowed_tools: parseArray(row.allowed_tools) as ScopedGrantTool[],
    branch_prefixes: parseArray(row.branch_prefixes),
    path_prefixes: parseArray(row.path_prefixes),
    max_uses: Number(row.max_uses),
    uses: Number(row.uses),
    risk_ceiling: String(row.risk_ceiling) === 'external' ? 'external' : 'write',
    expires_at: Number(row.expires_at),
    status: String(row.status) as EnvelopeStatus,
    approval_request_id: row.approval_request_id == null ? null : String(row.approval_request_id),
    grant_id: row.grant_id == null ? null : String(row.grant_id),
    envelope_hash: String(row.envelope_hash),
    created_at: Number(row.created_at),
    revoked_at: row.revoked_at == null ? null : Number(row.revoked_at),
  };
}

export async function requestApprovalEnvelope(input: ApprovalEnvelopeInput, nowMs = Date.now()): Promise<{
  envelope: ApprovalEnvelopeRecord;
  requestId: string;
  expiresAt: number;
}> {
  const normalized = validateApprovalEnvelopeInput(input, nowMs);
  await ensureApprovalEnvelopeSchema();
  const envelopeId = 'env_' + crypto.randomUUID();
  const payload = {
    envelope_id: envelopeId,
    owner_id: normalized.ownerId,
    tenant_id: normalized.tenantId,
    session_id: normalized.sessionId,
    allowed_tools: normalized.allowedTools,
    branch_prefixes: normalized.branchPrefixes,
    path_prefixes: normalized.pathPrefixes,
    max_uses: normalized.maxUses,
    risk_ceiling: normalized.riskCeiling,
    expires_at: normalized.expiresAt,
  };
  const hash = envelopeHash(payload);
  const approval = await createApprovalRequest({
    ownerId: normalized.ownerId,
    tenantId: normalized.tenantId,
    sessionId: normalized.sessionId,
    toolName: 'activate_approval_envelope',
    args: { envelope_id: envelopeId, envelope_hash: hash, session_id: normalized.sessionId },
  });
  await getClient().execute({
    sql: `INSERT INTO approval_envelopes
      (envelope_id, owner_id, tenant_id, session_id, allowed_tools, branch_prefixes, path_prefixes,
       max_uses, uses, risk_ceiling, expires_at, status, approval_request_id, grant_id, envelope_hash, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?, NULL, ?, ?, NULL)`,
    args: [
      envelopeId, normalized.ownerId, normalized.tenantId, normalized.sessionId,
      JSON.stringify(normalized.allowedTools), JSON.stringify(normalized.branchPrefixes),
      JSON.stringify(normalized.pathPrefixes), normalized.maxUses, normalized.riskCeiling,
      normalized.expiresAt, approval.requestId, hash, nowMs,
    ],
  });
  return {
    envelope: {
      envelope_id: envelopeId,
      owner_id: normalized.ownerId,
      tenant_id: normalized.tenantId,
      session_id: normalized.sessionId,
      allowed_tools: normalized.allowedTools,
      branch_prefixes: normalized.branchPrefixes,
      path_prefixes: normalized.pathPrefixes,
      max_uses: normalized.maxUses,
      uses: 0,
      risk_ceiling: normalized.riskCeiling,
      expires_at: normalized.expiresAt,
      status: 'pending',
      approval_request_id: approval.requestId,
      grant_id: null,
      envelope_hash: hash,
      created_at: nowMs,
      revoked_at: null,
    },
    requestId: approval.requestId,
    expiresAt: approval.expiresAt,
  };
}

export async function getApprovalEnvelope(envelopeId: string, ownerId: string, tenantId: string, sessionId: string): Promise<ApprovalEnvelopeRecord | null> {
  await ensureApprovalEnvelopeSchema();
  const result = await getClient().execute({
    sql: 'SELECT * FROM approval_envelopes WHERE envelope_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1',
    args: [envelopeId, ownerId, tenantId, sessionId],
  });
  return result.rows.length ? rowToEnvelope(result.rows[0] as Record<string, unknown>) : null;
}

export async function activateApprovalEnvelope(input: {
  envelopeId: string;
  envelopeHash: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  approvalRequestId: string;
  nowMs?: number;
}): Promise<ApprovalEnvelopeRecord> {
  const now = input.nowMs ?? Date.now();
  const envelope = await getApprovalEnvelope(input.envelopeId, input.ownerId, input.tenantId, input.sessionId);
  if (!envelope) throw new Error('Envelope was not found for this owner, tenant, and session.');
  if (envelope.envelope_hash !== input.envelopeHash) throw new Error('Envelope hash does not match the approved request.');
  if (envelope.approval_request_id !== input.approvalRequestId) throw new Error('Approval request is not bound to this envelope.');
  if (envelope.status === 'active' && envelope.grant_id) return envelope;
  if (envelope.status !== 'pending') throw new Error('Envelope is not pending human approval.');
  if (now >= envelope.expires_at) throw new Error('Envelope request has expired.');

  const approvalState = await getApprovalRequestStatus({
    requestId: input.approvalRequestId,
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    toolName: 'activate_approval_envelope',
    args: { envelope_id: envelope.envelope_id, envelope_hash: envelope.envelope_hash, session_id: envelope.session_id },
    nowMs: now,
  });
  if (approvalState.status === 'approved') {
    const consumed = await consumeApprovalRequest({
      requestId: input.approvalRequestId,
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      toolName: 'activate_approval_envelope',
      args: { envelope_id: envelope.envelope_id, envelope_hash: envelope.envelope_hash, session_id: envelope.session_id },
      nowMs: now,
    });
    if (!consumed.consumed) throw new Error(consumed.reason);
  } else if (approvalState.status !== 'used') {
    throw new Error('Envelope activation requires an approved human decision for this exact envelope.');
  }

  const grant = await createScopedGrant({
    owner_id: envelope.owner_id,
    allowed_tools: envelope.allowed_tools,
    branch_prefixes: envelope.branch_prefixes,
    path_prefixes: envelope.path_prefixes,
    max_uses: envelope.max_uses,
    expires_at: envelope.expires_at,
    envelope_id: envelope.envelope_id,
    tenant_id: envelope.tenant_id,
    session_id: envelope.session_id,
  }, true, now);

  const updated = await getClient().execute({
    sql: `UPDATE approval_envelopes SET status = 'active', grant_id = ?
          WHERE envelope_id = ? AND status = 'pending' AND approval_request_id = ?`,
    args: [grant.grant_id, envelope.envelope_id, input.approvalRequestId],
  });
  if ((updated.rowsAffected ?? 0) !== 1) throw new Error('Envelope could not be activated exactly once.');
  const active = await getApprovalEnvelope(envelope.envelope_id, envelope.owner_id, envelope.tenant_id, envelope.session_id);
  if (!active || active.status !== 'active') throw new Error('Envelope activation could not be verified.');
  return active;
}

export async function revokeApprovalEnvelope(input: {
  envelopeId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  nowMs?: number;
}): Promise<boolean> {
  const envelope = await getApprovalEnvelope(input.envelopeId, input.ownerId, input.tenantId, input.sessionId);
  if (!envelope) return false;
  const now = input.nowMs ?? Date.now();
  if (envelope.grant_id) await revokeScopedGrant(envelope.grant_id, true, now);
  const result = await getClient().execute({
    sql: `UPDATE approval_envelopes SET status = 'revoked', revoked_at = ?
          WHERE envelope_id = ? AND owner_id = ? AND status IN ('pending','active')`,
    args: [now, envelope.envelope_id, envelope.owner_id],
  });
  return (result.rowsAffected ?? 0) === 1;
}

export async function findMatchingApprovalEnvelope(action: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  nowMs?: number;
}): Promise<(ScopedGrantRecord & { envelope_id: string }) | null> {
  const classification = classifyReversibility(action.toolName, action.args);
  if (!classification.envelopeEligible) return null;
  try {
    await ensureApprovalEnvelopeSchema();
    const now = action.nowMs ?? Date.now();
    const result = await getClient().execute({
      sql: `SELECT * FROM approval_envelopes
            WHERE owner_id = ? AND tenant_id = ? AND session_id = ? AND status = 'active'
              AND revoked_at IS NULL AND expires_at > ?`,
      args: [action.ownerId, action.tenantId, action.sessionId, now],
    });
    for (const raw of result.rows) {
      const envelope = rowToEnvelope(raw as Record<string, unknown>);
      if (!envelope.grant_id) continue;
      if (action.toolName === 'open_pr' && envelope.risk_ceiling !== 'external') continue;
      const grant = await getScopedGrantById(envelope.grant_id, action.ownerId);
      if (grant && scopedGrantMatchesAction(grant, {
        ownerId: action.ownerId,
        toolName: action.toolName,
        args: action.args,
        nowMs: now,
        tenantId: action.tenantId,
        sessionId: action.sessionId,
      })) {
        return { ...grant, envelope_id: envelope.envelope_id };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export { REVERSIBLE_REPOSITORY_TOOLS };
