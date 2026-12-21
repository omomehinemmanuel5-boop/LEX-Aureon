import crypto from 'crypto';
import { getClient } from '../db';
import { env } from '../env';

export type AutonomousRunStatus = 'active' | 'paused' | 'completed' | 'failed' | 'expired';

export interface RunCheckpoint {
  trajectoryState?: unknown;
  cursor?: string;
  metadata?: Record<string, unknown>;
}

export interface AutonomousRun {
  runId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  status: AutonomousRunStatus;
  checkpoint: RunCheckpoint;
  checkpointVersion: number;
  actionsUsed: number;
  actionBudget: number;
  riskUsed: number;
  riskBudget: number;
  leaseExpiresAt: number;
  wallDeadline: number;
}

export interface RunLease {
  runId: string;
  leaseToken: string;
}

export interface CreateRunInput {
  ownerId: string;
  tenantId?: string | null;
  sessionId: string;
  actionBudget?: number;
  riskBudget?: number;
  maxRuntimeMs?: number;
  leaseTtlMs?: number;
  checkpoint?: RunCheckpoint;
}

export interface ReservedAction {
  runId: string;
  idempotencyKey: string;
  status: 'reserved' | 'completed' | 'failed' | 'blocked';
  replay: boolean;
  result?: string;
  resultTruncated?: boolean;
  receiptId?: string;
  governance?: {
    approved: boolean;
    decision: string;
    receiptId?: string;
    disposition?: 'ALLOW' | 'DENY' | 'DEFER' | 'NEEDS_HUMAN';
  };
  actionState?: unknown;
  actionsUsed: number;
  attempt: number;
  retry: boolean;
  previousResult?: string;
  previousResultTruncated?: boolean;
  previousGovernance?: ReservedAction['governance'];
  previousActionState?: unknown;
}

export class RunGovernanceError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'RunGovernanceError';
  }
}

const DEFAULT_ACTION_BUDGET = 10_000;
const DEFAULT_RISK_BUDGET = 10_000;
const DEFAULT_RUNTIME_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000;
const MAX_BLOCKED_ACTION_ATTEMPTS = 3;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function now(): number { return Date.now(); }

// Serialize writes for the same run within one process. Database transactions
// and conditional updates remain authoritative across processes; this queue
// only prevents avoidable SQLITE_BUSY collisions between local callers.
const runWriteQueues = new Map<string, Promise<void>>();

async function withRunWriteLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
  const previous = runWriteQueues.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  runWriteQueues.set(runId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (runWriteQueues.get(runId) === current) runWriteQueues.delete(runId);
  }
}

function checkpointKey(): Buffer {
  const secret = env.MCP_SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new RunGovernanceError('checkpoint_encryption_unavailable', 'Durable run encryption is unavailable; checkpoint persistence is denied.');
  }
  return crypto.createHash('sha256').update('lex-agent-run-checkpoint:v1:' + secret).digest();
}

const MAX_ENCRYPTED_CHECKPOINT_BYTES = 1_000_000;

function encryptJson(value: unknown, aad: string): string {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') {
    throw new RunGovernanceError('checkpoint_serialization_failed', 'Durable run state could not be serialized safely.');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ENCRYPTED_CHECKPOINT_BYTES) {
    throw new RunGovernanceError('checkpoint_too_large', 'Durable run checkpoint exceeds the 1 MB safety limit.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', checkpointKey(), iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
  return 'v1.' + iv.toString('base64url') + '.' + cipher.getAuthTag().toString('base64url') + '.' + ciphertext.toString('base64url');
}

function decryptJson<T>(value: string, aad: string): T {
  if (!value.startsWith('v1.')) {
    if (value === '{}') return {} as T;
    throw new RunGovernanceError('legacy_checkpoint_untrusted', 'Legacy unencrypted run checkpoints cannot be resumed safely.');
  }
  const parts = value.split('.');
  if (parts.length !== 4 || !parts[1] || !parts[2]) {
    throw new RunGovernanceError('checkpoint_corrupt', 'Stored run checkpoint is malformed.');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', checkpointKey(), Buffer.from(parts[1], 'base64url'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parts[3], 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext) as T;
  } catch {
    throw new RunGovernanceError('checkpoint_decryption_failed', 'Stored run checkpoint could not be authenticated.');
  }
}

function rowToRun(row: Record<string, unknown>): AutonomousRun {
  const runId = String(row.run_id);
  const checkpointVersion = Number(row.checkpoint_version ?? 0);
  return {
    runId, ownerId: String(row.owner_id), tenantId: String(row.tenant_id ?? ''), sessionId: String(row.session_id),
    status: String(row.status) as AutonomousRunStatus,
    checkpoint: decryptJson<RunCheckpoint>(String(row.checkpoint_json ?? '{}'), `run:${runId}:checkpoint:${checkpointVersion}`),
    checkpointVersion,
    actionsUsed: Number(row.actions_used ?? 0), actionBudget: Number(row.action_budget),
    riskUsed: Number(row.risk_used ?? 0), riskBudget: Number(row.risk_budget),
    leaseExpiresAt: Number(row.lease_expires_at), wallDeadline: Number(row.wall_deadline),
  };
}

let schemaReady = false;

async function ensureSchema(): Promise<void> {
  if (schemaReady) return;
  const db = getClient();
  await db.batch([
    { sql: `CREATE TABLE IF NOT EXISTS autonomous_runs (
      run_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL,
      status TEXT NOT NULL, lease_token_hash TEXT NOT NULL, lease_expires_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL, wall_deadline INTEGER NOT NULL, checkpoint_json TEXT NOT NULL,
      checkpoint_version INTEGER NOT NULL DEFAULT 0, actions_used INTEGER NOT NULL DEFAULT 0,
      action_budget INTEGER NOT NULL, risk_used REAL NOT NULL DEFAULT 0,
      risk_budget REAL NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`, args: [] },
    { sql: `CREATE TABLE IF NOT EXISTS autonomous_actions (
      run_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, tool_name TEXT NOT NULL,
      args_hash TEXT NOT NULL, status TEXT NOT NULL, result_hash TEXT,
      receipt_id TEXT, result_json TEXT, attempts INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, completed_at INTEGER,
      PRIMARY KEY (run_id, idempotency_key)
    )`, args: [] },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_autonomous_runs_status ON autonomous_runs(status, lease_expires_at)', args: [] },
  ], 'write');
  const runColumns = await db.execute({ sql: 'PRAGMA table_info(autonomous_runs)', args: [] });
  if (!runColumns.rows.some(row => String(row.name) === 'tenant_id')) {
    try {
      await db.execute({ sql: "ALTER TABLE autonomous_runs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT ''", args: [] });
    } catch (error) {
      const refreshed = await db.execute({ sql: 'PRAGMA table_info(autonomous_runs)', args: [] });
      if (!refreshed.rows.some(row => String(row.name) === 'tenant_id')) throw error;
    }
  }
  const actionColumns = await db.execute({ sql: 'PRAGMA table_info(autonomous_actions)', args: [] });
  if (!actionColumns.rows.some(row => String(row.name) === 'result_json')) {
    try {
      await db.execute({ sql: 'ALTER TABLE autonomous_actions ADD COLUMN result_json TEXT', args: [] });
    } catch (error) {
      const refreshed = await db.execute({ sql: 'PRAGMA table_info(autonomous_actions)', args: [] });
      if (!refreshed.rows.some(row => String(row.name) === 'result_json')) throw error;
    }
  }
  const refreshedActionColumns = await db.execute({ sql: 'PRAGMA table_info(autonomous_actions)', args: [] });
  if (!refreshedActionColumns.rows.some(row => String(row.name) === 'attempts')) {
    try {
      await db.execute({ sql: 'ALTER TABLE autonomous_actions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1', args: [] });
    } catch (error) {
      const refreshed = await db.execute({ sql: 'PRAGMA table_info(autonomous_actions)', args: [] });
      if (!refreshed.rows.some(row => String(row.name) === 'attempts')) throw error;
    }
  }
  schemaReady = true;
}

async function readRun(runId: string): Promise<AutonomousRun | undefined> {
  await ensureSchema();
  const result = await getClient().execute({
    sql: 'SELECT * FROM autonomous_runs WHERE run_id = ?', args: [runId],
  });
  return result.rows.length ? rowToRun(result.rows[0] as Record<string, unknown>) : undefined;
}

function assertLease(run: AutonomousRun | undefined, lease: RunLease, timestamp = now()): AutonomousRun {
  if (!run) throw new RunGovernanceError('run_not_found', 'Autonomous run does not exist.');
  if (run.status !== 'active') throw new RunGovernanceError('run_not_active', `Run is ${run.status}.`);
  if (run.leaseExpiresAt <= timestamp) throw new RunGovernanceError('lease_expired', 'Run lease has expired.');
  if (run.wallDeadline <= timestamp) throw new RunGovernanceError('run_deadline_exceeded', 'Run wall-clock deadline exceeded.');
  return run;
}

export async function createAutonomousRun(input: CreateRunInput): Promise<{ run: AutonomousRun; lease: RunLease }> {
  await ensureSchema();
  const timestamp = now();
  const runId = `run_${crypto.randomUUID()}`;
  const leaseToken = crypto.randomBytes(32).toString('base64url');
  const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const maxRuntimeMs = input.maxRuntimeMs ?? DEFAULT_RUNTIME_MS;
  if (!input.ownerId.trim() || !input.sessionId.trim() ||
      !Number.isSafeInteger(input.actionBudget ?? DEFAULT_ACTION_BUDGET) ||
      (input.actionBudget ?? DEFAULT_ACTION_BUDGET) <= 0 ||
      !Number.isFinite(input.riskBudget ?? DEFAULT_RISK_BUDGET) ||
      (input.riskBudget ?? DEFAULT_RISK_BUDGET) < 0 ||
      !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0 ||
      !Number.isFinite(maxRuntimeMs) || maxRuntimeMs <= 0) {
    throw new RunGovernanceError('invalid_run_budget', 'Run identity, budgets, and lease/runtime bounds must be valid.');
  }
  const run: AutonomousRun = {
    runId, ownerId: input.ownerId, tenantId: input.tenantId ?? '', sessionId: input.sessionId, status: 'active',
    checkpoint: input.checkpoint ?? {}, checkpointVersion: 0, actionsUsed: 0,
    actionBudget: input.actionBudget ?? DEFAULT_ACTION_BUDGET, riskUsed: 0,
    riskBudget: input.riskBudget ?? DEFAULT_RISK_BUDGET,
    leaseExpiresAt: timestamp + leaseTtlMs, wallDeadline: timestamp + maxRuntimeMs,
  };
  if (run.actionBudget <= 0 || run.riskBudget < 0 || run.wallDeadline <= timestamp) {
    throw new RunGovernanceError('invalid_run_budget', 'Run budgets and runtime must be positive.');
  }
  await getClient().execute({
    sql: `INSERT INTO autonomous_runs
      (run_id, owner_id, tenant_id, session_id, status, lease_token_hash, lease_expires_at,
       heartbeat_at, wall_deadline, checkpoint_json, checkpoint_version, actions_used,
       action_budget, risk_used, risk_budget, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?)`,
    args: [runId, input.ownerId, run.tenantId, input.sessionId, hashToken(leaseToken), run.leaseExpiresAt,
      timestamp, run.wallDeadline, encryptJson(run.checkpoint, `run:${runId}:checkpoint:0`), run.actionBudget,
      run.riskBudget, timestamp, timestamp],
  });
  return { run, lease: { runId, leaseToken } };
}

export async function heartbeatRun(lease: RunLease, ttlMs = DEFAULT_LEASE_TTL_MS): Promise<AutonomousRun> {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RunGovernanceError('invalid_lease_ttl', 'Lease TTL must be positive and finite.');
  const timestamp = now();
  await ensureSchema();
  const result = await getClient().execute({
    sql: `UPDATE autonomous_runs SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
          WHERE run_id = ? AND lease_token_hash = ? AND status = 'active'
            AND lease_expires_at > ? AND wall_deadline > ?`,
    args: [timestamp + ttlMs, timestamp, timestamp, lease.runId, hashToken(lease.leaseToken), timestamp, timestamp],
  });
  if ((result.rowsAffected ?? 0) !== 1) {
    const run = await readRun(lease.runId);
    if (run?.wallDeadline && run.wallDeadline <= timestamp) throw new RunGovernanceError('run_deadline_exceeded', 'Run wall-clock deadline exceeded.');
    throw new RunGovernanceError('lease_rejected', 'Lease heartbeat rejected.');
  }
  return (await readRun(lease.runId))!;
}

async function resumeAutonomousRunAttempt(
  runId: string,
  identity: { ownerId: string; tenantId?: string | null; sessionId: string },
  ttlMs = DEFAULT_LEASE_TTL_MS,
): Promise<{ run: AutonomousRun; lease: RunLease }> {
  if (!identity.ownerId.trim() || !identity.sessionId.trim() || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RunGovernanceError('invalid_resume_identity', 'Resume identity and lease TTL must be valid.');
  }
  await ensureSchema();
  const timestamp = now();
  const leaseToken = crypto.randomBytes(32).toString('base64url');
  const result = await getClient().execute({
    sql: `UPDATE autonomous_runs SET status = 'active', lease_token_hash = ?,
          lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
          WHERE run_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ?
            AND status = 'paused' AND wall_deadline > ?`,
    args: [hashToken(leaseToken), timestamp + ttlMs, timestamp, timestamp, runId, identity.ownerId, identity.tenantId ?? '', identity.sessionId, timestamp],
  });
  if ((result.rowsAffected ?? 0) !== 1) {
    throw new RunGovernanceError('resume_rejected', 'Run cannot be resumed by this owner or its wall-clock deadline has passed.');
  }
  return { run: (await readRun(runId))!, lease: { runId, leaseToken } };
}

export async function resumeAutonomousRun(
  runId: string,
  identity: { ownerId: string; tenantId?: string | null; sessionId: string },
  ttlMs = DEFAULT_LEASE_TTL_MS,
): Promise<{ run: AutonomousRun; lease: RunLease }> {
  return withRunWriteLock(runId, () => resumeAutonomousRunAttempt(runId, identity, ttlMs));
}

async function reserveRunActionAttempt(
  lease: RunLease,
  idempotencyKey: string,
  toolName: string,
  argsHash: string,
  riskCost: number,
  profileActionsUsed = 0,
): Promise<ReservedAction> {
  if (!idempotencyKey.trim() || idempotencyKey.length > 512) throw new RunGovernanceError('idempotency_required', 'Every autonomous action requires a bounded idempotency key.');
  if (!toolName.trim() || !argsHash.trim()) throw new RunGovernanceError('action_identity_required', 'Every autonomous action requires a tool name and argument hash.');
  if (!Number.isFinite(riskCost) || riskCost < 0) throw new RunGovernanceError('invalid_risk_cost', 'Risk cost must be a non-negative finite number.');
  await ensureSchema();
  const db = getClient();
  const tx = await db.transaction('write');
  const timestamp = now();
  try {
    const rows = await tx.execute({
      sql: `SELECT run_id, owner_id, tenant_id, session_id, status, lease_token_hash,
                   lease_expires_at, wall_deadline, actions_used, action_budget, risk_used, risk_budget
            FROM autonomous_runs WHERE run_id = ?`,
      args: [lease.runId],
    });
    const runRow = rows.rows[0] as Record<string, unknown> | undefined;
    const run = runRow ? rowToRun(runRow) : undefined;
    if (!runRow || String(runRow.lease_token_hash) !== hashToken(lease.leaseToken)) {
      throw new RunGovernanceError('lease_rejected', 'Action reservation requires the current run lease.');
    }
    assertLease(run, lease, timestamp);
    const existing = await tx.execute({
      sql: 'SELECT status, tool_name, args_hash, result_json, receipt_id, attempts FROM autonomous_actions WHERE run_id = ? AND idempotency_key = ?',
      args: [lease.runId, idempotencyKey],
    });
    if (existing.rows.length) {
      if (String(existing.rows[0].tool_name) !== toolName || String(existing.rows[0].args_hash) !== argsHash) {
        throw new RunGovernanceError('idempotency_key_reused', 'Idempotency key cannot be reused for different tool arguments.');
      }
      const status = String(existing.rows[0].status) as ReservedAction['status'];
      const attempt = Number(existing.rows[0].attempts ?? 1);
      const storedResult = existing.rows[0].result_json == null ? undefined : String(existing.rows[0].result_json);
      const payload = (status === 'completed' || status === 'blocked' || (status === 'reserved' && attempt > 1)) && storedResult
        ? decryptJson<{
            result: string; resultTruncated?: boolean; governance?: ReservedAction['governance'];
            actionState?: unknown;
          }>(storedResult, `run:${lease.runId}:action:${idempotencyKey}:${toolName}:${argsHash}`)
        : undefined;

      if (status === 'blocked' && attempt < MAX_BLOCKED_ACTION_ATTEMPTS) {
        const retry = await tx.execute({
          sql: `UPDATE autonomous_actions SET status = 'reserved', attempts = attempts + 1
                WHERE run_id = ? AND idempotency_key = ? AND status = 'blocked' AND attempts = ?`,
          args: [lease.runId, idempotencyKey, attempt],
        });
        if ((retry.rowsAffected ?? 0) !== 1) throw new RunGovernanceError('reservation_conflict', 'Blocked action retry lost a concurrent state transition.');
        await tx.commit();
        return {
          runId: lease.runId, idempotencyKey, status: 'reserved', replay: false,
          actionsUsed: run!.actionsUsed, attempt: attempt + 1, retry: true,
          ...(payload ? {
            previousResult: payload.result, previousResultTruncated: payload.resultTruncated,
            previousGovernance: payload.governance, previousActionState: payload.actionState,
          } : {}),
        };
      }

      await tx.commit();
      const common = {
        runId: lease.runId, idempotencyKey, status, actionsUsed: run!.actionsUsed, attempt, retry: false,
        ...(existing.rows[0].receipt_id ? { receiptId: String(existing.rows[0].receipt_id) } : {}),
      };
      if (status === 'reserved') {
        return {
          ...common, replay: true,
          ...(payload ? {
            previousResult: payload.result, previousResultTruncated: payload.resultTruncated,
            previousGovernance: payload.governance, previousActionState: payload.actionState,
          } : {}),
        };
      }
      return {
        ...common, replay: true,
        ...(payload ? {
          result: payload.result, resultTruncated: payload.resultTruncated,
          governance: payload.governance, actionState: payload.actionState,
        } : {}),
      };
    }
    if (Math.max(run!.actionsUsed, profileActionsUsed) >= run!.actionBudget) {
      throw new RunGovernanceError('action_budget_exhausted', 'Autonomous action budget exhausted.');
    }
    if (run!.riskUsed + riskCost > run!.riskBudget) throw new RunGovernanceError('risk_budget_exhausted', 'Autonomous risk budget exhausted.');
    await tx.execute({
      sql: `INSERT INTO autonomous_actions
        (run_id, idempotency_key, tool_name, args_hash, status, attempts, created_at)
        VALUES (?, ?, ?, ?, 'reserved', 1, ?)`,
      args: [lease.runId, idempotencyKey, toolName, argsHash, timestamp],
    });
    const updated = await tx.execute({
      sql: `UPDATE autonomous_runs SET actions_used = actions_used + 1,
        risk_used = risk_used + ?, heartbeat_at = ?, updated_at = ?
        WHERE run_id = ? AND lease_token_hash = ? AND status = 'active'
          AND lease_expires_at > ? AND wall_deadline > ?
          AND actions_used < action_budget AND risk_used + ? <= risk_budget`,
      args: [riskCost, timestamp, timestamp, lease.runId, hashToken(lease.leaseToken), timestamp, timestamp, riskCost],
    });
    if ((updated.rowsAffected ?? 0) !== 1) throw new RunGovernanceError('reservation_conflict', 'Action reservation lost a concurrent lease or budget race.');
    await tx.commit();
    return {
      runId: lease.runId, idempotencyKey, status: 'reserved', replay: false,
      actionsUsed: run!.actionsUsed + 1, attempt: 1, retry: false,
    };
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}


function isSqliteBusyError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof candidate.code === 'string' ? candidate.code : '';
    const message = typeof candidate.message === 'string' ? candidate.message : '';
    if (code === 'SQLITE_BUSY' || /SQLITE_BUSY|database is locked/i.test(message)) return true;
    current = candidate.cause;
  }
  return typeof error === 'string' && /SQLITE_BUSY|database is locked/i.test(error);
}

/**
 * libSQL can return SQLITE_BUSY while acquiring a write transaction even
 * though the reservation itself is safe to retry. Each attempt rolls back
 * before returning; the unique action key and transactional budget update
 * remain the source of truth. Never retry governance/lease/budget failures.
 */
export async function reserveRunAction(
  lease: RunLease,
  idempotencyKey: string,
  toolName: string,
  argsHash: string,
  riskCost: number,
  profileActionsUsed = 0,
): Promise<ReservedAction> {
  return withRunWriteLock(lease.runId, async () => {
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await reserveRunActionAttempt(
          lease, idempotencyKey, toolName, argsHash, riskCost, profileActionsUsed,
        );
      } catch (error) {
        if (!isSqliteBusyError(error) || attempt === maxAttempts - 1) throw error;
        const backoffMs = Math.min(25 * (2 ** attempt), 400);
        await new Promise<void>(resolve => setTimeout(resolve, backoffMs));
      }
    }
    throw new RunGovernanceError('reservation_contention', 'Action reservation could not acquire the database write lock.');
  });
}

export async function completeRunAction(
  lease: RunLease, idempotencyKey: string, success: boolean, resultHash: string,
  receiptId?: string, resultText?: string, governance?: ReservedAction['governance'],
  resultTruncated = false, actionState?: unknown,
  toolName?: string, argsHash?: string, blocked = false,
): Promise<void> {
  if (!idempotencyKey.trim() || !resultHash.trim()) {
    throw new RunGovernanceError('invalid_action_completion', 'Action completion requires an idempotency key and result hash.');
  }
  await ensureSchema();
  const timestamp = now();
  let actionToolName = toolName;
  let actionArgsHash = argsHash;
  if (!actionToolName || !actionArgsHash) {
    const identity = await getClient().execute({
      sql: `SELECT a.tool_name, a.args_hash FROM autonomous_actions a
            INNER JOIN autonomous_runs r ON r.run_id = a.run_id
            WHERE a.run_id = ? AND a.idempotency_key = ? AND a.status = 'reserved'
              AND r.lease_token_hash = ? AND r.status = 'active'
              AND r.lease_expires_at > ? AND r.wall_deadline > ?`,
      args: [lease.runId, idempotencyKey, hashToken(lease.leaseToken), timestamp, timestamp],
    });
    if (!identity.rows.length) {
      throw new RunGovernanceError('action_not_reserved', 'Action identity could not be resolved for completion.');
    }
    actionToolName = actionToolName ?? String(identity.rows[0].tool_name);
    actionArgsHash = actionArgsHash ?? String(identity.rows[0].args_hash);
  }
  if (!actionToolName || !actionArgsHash) {
    throw new RunGovernanceError('action_identity_required', 'Action completion identity is incomplete.');
  }
  const result = await getClient().execute({
    sql: `UPDATE autonomous_actions SET status = ?, result_hash = ?, receipt_id = ?, result_json = ?, completed_at = ?
          WHERE run_id = ? AND idempotency_key = ? AND tool_name = ? AND args_hash = ? AND status = 'reserved'
            AND EXISTS (SELECT 1 FROM autonomous_runs
                        WHERE run_id = ? AND lease_token_hash = ? AND status = 'active'
                          AND lease_expires_at > ? AND wall_deadline > ?)`,
    args: [blocked ? 'blocked' : success ? 'completed' : 'failed', resultHash, receiptId ?? null, resultText === undefined ? null : encryptJson(
        { result: resultText, governance, resultTruncated, actionState },
        `run:${lease.runId}:action:${idempotencyKey}:${actionToolName}:${actionArgsHash}`,
      ), timestamp,
      lease.runId, idempotencyKey, actionToolName, actionArgsHash, lease.runId, hashToken(lease.leaseToken), timestamp, timestamp],
  });
  if ((result.rowsAffected ?? 0) !== 1) {
    const run = await readRun(lease.runId);
    assertLease(run, lease, timestamp);
    throw new RunGovernanceError('action_not_reserved', 'Action was not reserved or was already finalized.');
  }
}

export async function checkpointRun(
  lease: RunLease, checkpoint: RunCheckpoint, expectedVersion: number,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
): Promise<{ checkpointVersion: number }> {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new RunGovernanceError('invalid_checkpoint_version', 'Checkpoint version must be a non-negative safe integer.');
  }
  if (!Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw new RunGovernanceError('invalid_lease_ttl', 'Checkpoint lease TTL must be positive and finite.');
  }
  await ensureSchema();
  const timestamp = now();
  const result = await getClient().execute({
    sql: `UPDATE autonomous_runs SET checkpoint_json = ?, checkpoint_version = checkpoint_version + 1,
          lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
          WHERE run_id = ? AND lease_token_hash = ? AND status = 'active'
            AND checkpoint_version = ? AND lease_expires_at > ? AND wall_deadline > ?`,
    args: [
      encryptJson(checkpoint, `run:${lease.runId}:checkpoint:${expectedVersion + 1}`),
      timestamp + leaseTtlMs, timestamp, timestamp, lease.runId, hashToken(lease.leaseToken),
      expectedVersion, timestamp, timestamp,
    ],
  });
  if ((result.rowsAffected ?? 0) !== 1) throw new RunGovernanceError('checkpoint_conflict', 'Checkpoint rejected because the run is stale, expired, or concurrently updated.');
  return { checkpointVersion: expectedVersion + 1 };
}

export async function recoverExpiredRun(runId: string): Promise<AutonomousRun | undefined> {
  await ensureSchema();
  const timestamp = now();
  await getClient().execute({
    sql: `UPDATE autonomous_runs SET status = CASE WHEN wall_deadline <= ? THEN 'expired' ELSE 'paused' END,
          updated_at = ? WHERE run_id = ? AND status = 'active' AND (lease_expires_at <= ? OR wall_deadline <= ?)`,
    args: [timestamp, timestamp, runId, timestamp, timestamp],
  });
  return readRun(runId);
}

export async function pauseAutonomousRun(lease: RunLease): Promise<void> {
  await ensureSchema();
  const timestamp = now();
  const result = await getClient().execute({
    sql: `UPDATE autonomous_runs SET status = 'paused', updated_at = ?
          WHERE run_id = ? AND lease_token_hash = ? AND status = 'active'
            AND lease_expires_at > ? AND wall_deadline > ?`,
    args: [timestamp, lease.runId, hashToken(lease.leaseToken), timestamp, timestamp],
  });
  if ((result.rowsAffected ?? 0) !== 1) throw new RunGovernanceError('pause_rejected', 'Run could not be paused with this live lease.');
}

export async function completeAutonomousRun(lease: RunLease): Promise<void> {
  await ensureSchema();
  const timestamp = now();
  const result = await getClient().execute({
    sql: `UPDATE autonomous_runs SET status = 'completed', updated_at = ?
          WHERE run_id = ? AND lease_token_hash = ? AND status = 'active'
            AND lease_expires_at > ? AND wall_deadline > ?
            AND NOT EXISTS (
              SELECT 1 FROM autonomous_actions
              WHERE autonomous_actions.run_id = autonomous_runs.run_id
                AND autonomous_actions.status = 'reserved'
            )`,
    args: [timestamp, lease.runId, hashToken(lease.leaseToken), timestamp, timestamp],
  });
  if ((result.rowsAffected ?? 0) !== 1) {
    const run = await readRun(lease.runId);
    assertLease(run, lease, timestamp);
    const unresolved = await getClient().execute({
      sql: "SELECT COUNT(*) AS count FROM autonomous_actions WHERE run_id = ? AND status = 'reserved'",
      args: [lease.runId],
    });
    if (Number(unresolved.rows[0]?.count ?? 0) > 0) {
      throw new RunGovernanceError('unresolved_actions', 'Run cannot complete while an action has an unresolved dispatch outcome.');
    }
    throw new RunGovernanceError('complete_rejected', 'Run could not be completed with this live lease.');
  }
}

export async function getAutonomousRunForOwner(
  runId: string, identity: { ownerId: string; tenantId?: string | null; sessionId?: string },
): Promise<AutonomousRun | undefined> {
  await ensureSchema();
  const result = await getClient().execute({
    sql: identity.sessionId
      ? 'SELECT * FROM autonomous_runs WHERE run_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ?'
      : 'SELECT * FROM autonomous_runs WHERE run_id = ? AND owner_id = ? AND tenant_id = ?',
    args: identity.sessionId
      ? [runId, identity.ownerId, identity.tenantId ?? '', identity.sessionId]
      : [runId, identity.ownerId, identity.tenantId ?? ''],
  });
  return result.rows.length ? rowToRun(result.rows[0] as Record<string, unknown>) : undefined;
}

export async function getAutonomousRun(runId: string): Promise<AutonomousRun | undefined> {
  return readRun(runId);
}
