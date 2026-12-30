import { sigmaWithinBound } from './sigma_decay';
import crypto from 'crypto';
import { getClient } from '../db';
import { CONSTITUTION } from '../constitution';
import { RECOVERY_STABILITY_THRESHOLD, recoveryCanaryPredicateFailures } from './recovery_state';
import { getZTraj } from '../kv';

export type RecoveryCanaryStatus = 'passed' | 'failed' | 'invalidated';

export interface RecoverySnapshotFingerprintInput {
  sessionId: string;
  policyVersion: string;
  C: number;
  R: number;
  S: number;
  nStable: number;
  sigmaViol: number;
  trajectoryUpdatedAt: string;
}

export interface RecoveryCanaryEvidenceInput extends RecoverySnapshotFingerprintInput {
  actorId: string;
  stateFingerprint: string;
  receiptId: string;
  status: RecoveryCanaryStatus;
  probeTool: string;
  reason?: string;
  recoveryState?: string;
  issuedAt?: string;
  expiresAt?: string;
  /** Server-only canonical velocity proof; never supplied by a client. */
  velocity?: number;
}

export interface RecoveryCanaryCurrentState {
  sessionId?: string;
  stateVersion: string;
  stateFingerprint: string;
  M: number;
  sigmaViol: number;
  nStable: number;
  velocity: number;
}

export interface RecoveryCanaryEvidenceResult {
  passed: boolean;
  /** True when any persisted canary record exists, even if expired or invalidated. */
  evidenceExists?: boolean;
  receiptId: string | null;
  status: RecoveryCanaryStatus | null;
  evidenceId?: number | null;
}

function exactNumber(value: number): string {
  return Number.isFinite(value) ? value.toPrecision(17) : 'invalid';
}
/**
 * Keep the exact fingerprint as durable evidence. It is not an ongoing
 * validity binding: ongoing validity is the health-band predicate below.
 */
export function recoverySnapshotFingerprint(input: RecoverySnapshotFingerprintInput): string {
  const material = JSON.stringify([
    input.sessionId,
    input.policyVersion,
    exactNumber(input.C),
    exactNumber(input.R),
    exactNumber(input.S),
    exactNumber(input.nStable),
    exactNumber(input.sigmaViol),
  ]);
  return crypto.createHash('sha256').update(material).digest('hex');
}

export async function recordRecoveryCanaryEvidence(input: RecoveryCanaryEvidenceInput): Promise<void> {
  if (input.actorId === 'server:recovery-canary') {
    await persistServerRecoveryCanaryEvidence(input);
    return;
  }
  if (!input.sessionId || !input.actorId || !input.receiptId || !input.probeTool) {
    throw new Error('Recovery canary evidence requires session, actor, receipt, and probe identifiers.');
  }
  if (!/^[a-f0-9]{64}$/.test(input.stateFingerprint)) {
    throw new Error('Recovery canary evidence requires a valid exact-state fingerprint.');
  }
  await getClient().execute({
    sql: `INSERT INTO recovery_canary_evidence
      (session_id, actor_id, canary_status, state_fingerprint, state_version,
       probe_tool, receipt_id, c_value, r_value, s_value, m_value,
       n_stable, sigma_viol, trajectory_updated_at, reason, recovery_state, issued_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      input.sessionId, input.actorId, input.status, input.stateFingerprint,
      input.policyVersion, input.probeTool, input.receiptId, input.C, input.R,
      input.S, Math.min(input.C, input.R, input.S), input.nStable, input.sigmaViol,
      input.trajectoryUpdatedAt, input.reason ?? null, input.recoveryState ?? null,
      input.issuedAt ?? new Date().toISOString(),
      input.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ],
  });
}


async function persistServerRecoveryCanaryEvidence(input: RecoveryCanaryEvidenceInput): Promise<void> {
  const M = Math.min(input.C, input.R, input.S);
  const unmet = recoveryCanaryPredicateFailures({
    trajectoryAvailable: true, M, nStable: input.nStable,
    sigmaViol: input.sigmaViol, velocity: input.velocity ?? Number.NaN,
  });
  if (unmet.length || input.status !== 'passed' || input.probeTool !== 'server_recovery_canary') return;
  if (input.stateFingerprint !== recoverySnapshotFingerprint({
    sessionId: input.sessionId, policyVersion: input.policyVersion,
    C: input.C, R: input.R, S: input.S,
    nStable: input.nStable, sigmaViol: input.sigmaViol,
    trajectoryUpdatedAt: input.trajectoryUpdatedAt,
  })) return;

  const current = await getZTraj(input.sessionId);
  if (!current
    || current.last_c !== input.C || current.last_r !== input.R || current.last_s !== input.S
    || current.n_stable !== input.nStable || current.sigma_viol !== input.sigmaViol
    || current.velocity !== input.velocity || current.updated_at !== input.trajectoryUpdatedAt) return;

  const issuedAt = input.issuedAt ?? new Date().toISOString();
  const windowMs = Number(process.env.CANARY_WINDOW_MS ?? 60 * 60 * 1000);
  const expiresAt = input.expiresAt ?? new Date(Date.parse(issuedAt) + windowMs).toISOString();
  await getClient().execute({
    sql: `INSERT INTO recovery_canary_evidence
      (session_id, actor_id, canary_status, state_fingerprint, state_version,
       probe_tool, receipt_id, c_value, r_value, s_value, m_value,
       n_stable, sigma_viol, trajectory_updated_at, reason, recovery_state, issued_at, expires_at)
      SELECT ?, 'server:recovery-canary', 'passed', ?, ?, 'server_recovery_canary',
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM z_traj
        WHERE session_id = ? AND last_c = ? AND last_r = ? AND last_s = ?
          AND n_stable = ? AND sigma_viol = ? AND velocity = ? AND updated_at = ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM recovery_canary_evidence
        WHERE session_id = ? AND state_fingerprint = ? AND state_version = ?
          AND trajectory_updated_at = ? AND probe_tool = 'server_recovery_canary'
          AND canary_status = 'passed' AND expires_at > ?
      )
      RETURNING id`,
    args: [
      input.sessionId, input.stateFingerprint, input.policyVersion, input.receiptId,
      input.C, input.R, input.S, M, input.nStable, input.sigmaViol,
      input.trajectoryUpdatedAt,
      input.reason ?? 'Server-side canary predicate passed against the canonical storage snapshot.',
      input.recoveryState ?? 'VERIFIED', issuedAt, expiresAt,
      input.sessionId, input.C, input.R, input.S, input.nStable,
      input.sigmaViol, input.velocity as number, input.trajectoryUpdatedAt,
      input.sessionId, input.stateFingerprint, input.policyVersion,
      input.trajectoryUpdatedAt, issuedAt,
    ],
  });
}

/** Apply the health-band validity rules to the latest session canary. */
export async function readInvariantRecoveryCanaryEvidence(
  sessionId: string,
  current: RecoveryCanaryCurrentState,
): Promise<RecoveryCanaryEvidenceResult> {
  try {
    const result = await getClient().execute({
      sql: `SELECT e.*, (SELECT COUNT(*) FROM tool_receipts w WHERE w.session_id = e.session_id
            AND datetime(w.created_at) > datetime(e.issued_at) AND w.tool_name NOT IN
            ('read_file','read_directory','list_directory','list_files','read_memory','search_memory','fetch_page','http_get','get_file','cat','head','tail','grep','find','ls','dir','glob','run_recovery_canary','recovery_observation','get_constitutional_state','get_recent_receipts','explain_denial','search_code','get_build_status','get_workflow_run','get_workflow_log','get_workflow_artifact','get_vercel_logs','preview_patch_file','check_github_token_scope','get_trajectory_status','read_json','parse_csv','query_database','simulate_agent_plan','review_agent_action','run_self_test','self_reflect')) AS writes
            FROM recovery_canary_evidence e WHERE e.session_id = ?
            ORDER BY e.id DESC LIMIT 1`,
      args: [sessionId],
    });
    if (!result.rows.length) return { passed: false, receiptId: null, status: null, evidenceExists: false };
    const row = result.rows[0];
    const status = String(row.canary_status) as RecoveryCanaryStatus;
    const expiryMs = Date.parse(String(row.expires_at ?? ''));
    const maxWrites = Number(process.env.CANARY_MAX_GOVERNED_WRITES ?? 50);
    const maxAgeMs = Number(process.env.CANARY_WINDOW_MS ?? 60 * 60 * 1000);
    const issuedMs = Date.parse(String(row.issued_at ?? row.created_at ?? ''));
    const valid = status === 'passed'
      && (row.state_version === undefined || String(row.state_version) === current.stateVersion)
      && Number.isFinite(current.M)
      && current.M >= CONSTITUTION.TAU_RECOVERY
      && sigmaWithinBound(current.sigmaViol)
      && Number.isFinite(current.nStable)
      && current.nStable >= CONSTITUTION.N_MIN
      && Number.isFinite(current.velocity)
      && current.velocity < RECOVERY_STABILITY_THRESHOLD
      && Number(row.writes ?? 0) < maxWrites
      && Number.isFinite(expiryMs)
      && Number.isFinite(issuedMs)
      && issuedMs <= Date.now()
      && Date.now() < expiryMs
      && Date.now() - issuedMs < maxAgeMs;
    return {
      passed: valid,
      evidenceExists: true,
      receiptId: valid ? String(row.receipt_id ?? '') || null : null,
      status: valid ? 'passed' : (status === 'failed' || status === 'invalidated' ? status : null),
      ...(Number.isFinite(Number(row.id)) ? { evidenceId: Number(row.id) } : {}),
    };
  } catch {
    return { passed: false, receiptId: null, status: null, evidenceExists: false };
  }
}

/** Return the latest session proof; fingerprint remains stored audit evidence. */
export async function readRecoveryCanaryEvidence(
  sessionId: string,
  stateFingerprint: string,
  current?: RecoveryCanaryCurrentState,
): Promise<RecoveryCanaryEvidenceResult> {
  if (process.env.CANARY_MODE === 'invariant' && current) {
    return readInvariantRecoveryCanaryEvidence(sessionId, { ...current, stateFingerprint });
  }
  try {
    const result = await getClient().execute({
      sql: `SELECT id, canary_status, receipt_id, state_version, issued_at, expires_at, created_at
            FROM recovery_canary_evidence
            WHERE session_id = ?
            ORDER BY id DESC LIMIT 1`,
      args: [sessionId],
    });
    if (!result.rows.length) return { passed: false, receiptId: null, status: null, evidenceExists: false };
    const row = result.rows[0];
    const status = String(row.canary_status) as RecoveryCanaryStatus;
    if (status !== 'passed' && status !== 'failed' && status !== 'invalidated') {
      return { passed: false, receiptId: null, status: null, evidenceExists: true };
    }
    if (!current) return { passed: false, receiptId: null, status, evidenceId: Number(row.id), evidenceExists: true };
    const expiryMs = Date.parse(String(row.expires_at ?? ''));
    const issuedMs = Date.parse(String(row.issued_at ?? row.created_at ?? ''));
    const valid = status === 'passed'
      && (row.state_version === undefined || String(row.state_version) === current.stateVersion)
      && Number.isFinite(current.M)
      && current.M >= CONSTITUTION.TAU_RECOVERY
      && sigmaWithinBound(current.sigmaViol)
      && Number.isFinite(current.nStable)
      && current.nStable >= CONSTITUTION.N_MIN
      && Number.isFinite(current.velocity)
      && current.velocity < RECOVERY_STABILITY_THRESHOLD
      && Number.isFinite(expiryMs)
      && Number.isFinite(issuedMs)
      && issuedMs <= Date.now()
      && Date.now() < expiryMs
      && Date.now() - issuedMs < Number(process.env.CANARY_WINDOW_MS ?? 60 * 60 * 1000);
    return {
      passed: valid,
      evidenceExists: true,
      receiptId: valid ? String(row.receipt_id ?? '') || null : null,
      status: valid ? 'passed' : (status === 'failed' || status === 'invalidated' ? status : null),
      ...(Number.isFinite(Number(row.id)) ? { evidenceId: Number(row.id) } : {}),
    };
  } catch {
    return { passed: false, receiptId: null, status: null, evidenceExists: false };
  }
}

export function canaryStatusBlocksAutoIssue(status: string | null | undefined): boolean {
  return status === 'failed' || status === 'invalidated';
}

/** Atomically and permanently invalidate one passed canary evidence row. */
export async function invalidateRecoveryCanaryIfPassed(
  evidenceId: number | string,
  reason: string,
): Promise<boolean> {
  const result = await getClient().execute({
    sql: `UPDATE recovery_canary_evidence
          SET canary_status = 'invalidated', reason = ?
          WHERE id = ? AND canary_status = 'passed'`,
    args: [reason, evidenceId],
  });
  return Number(result.rowsAffected ?? 0) === 1;
}
