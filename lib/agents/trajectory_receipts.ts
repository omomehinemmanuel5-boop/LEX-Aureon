import crypto from 'crypto';
import { getClient } from '../db';
import type { TrajectoryState } from './trajectory_governance';

let schemaEnsured = false;

async function ensureSchema(): Promise<void> {
  if (schemaEnsured) return;
  await getClient().execute(`CREATE TABLE IF NOT EXISTS trajectory_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    receipt_id TEXT,
    session_id TEXT NOT NULL,
    action_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    state_before_hash TEXT NOT NULL,
    state_after_hash TEXT NOT NULL,
    actual_effect_hash TEXT NOT NULL,
    approved INTEGER NOT NULL,
    decision TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  await getClient().execute('CREATE INDEX IF NOT EXISTS idx_trajectory_receipts_session ON trajectory_receipts(session_id)');
  schemaEnsured = true;
}

function hash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface TrajectoryReceiptInput {
  receiptId?: string | null;
  sessionId: string;
  actionId: string;
  toolName: string;
  args: Record<string, unknown>;
  stateBefore: TrajectoryState;
  stateAfter: TrajectoryState;
  actualEffect: string;
  approved: boolean;
  decision: string;
}

/** Persists trajectory evidence without storing raw arguments or tool output. */
export async function writeTrajectoryReceipt(input: TrajectoryReceiptInput): Promise<void> {
  await ensureSchema();
  await getClient().execute({
    sql: `INSERT INTO trajectory_receipts
      (receipt_id, session_id, action_id, tool_name, args_hash, state_before_hash,
       state_after_hash, actual_effect_hash, approved, decision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      input.receiptId ?? null,
      input.sessionId,
      input.actionId,
      input.toolName,
      hash(input.args),
      hash(input.stateBefore),
      hash(input.stateAfter),
      hash(input.actualEffect),
      input.approved ? 1 : 0,
      input.decision,
    ],
  });
}

export interface TrajectoryReceiptVerificationInput {
  sessionId: string;
  actionId: string;
  toolName: string;
  receiptId: string | null;
  args: Record<string, unknown>;
  stateBefore: TrajectoryState;
  stateAfter: TrajectoryState;
  actualEffect: string;
  approved: boolean;
  decision: string;
}
export interface TrajectoryReceiptVerification {
  verified: boolean;
  receiptId: string | null;
  reason: 'verified' | 'missing' | 'hash_mismatch' | 'decision_mismatch';
}

/** Independently reads and verifies the latest persisted receipt for one action. */
export async function verifyLatestTrajectoryReceipt(
  input: TrajectoryReceiptVerificationInput,
): Promise<TrajectoryReceiptVerification> {
  await ensureSchema();
  const result = await getClient().execute({
    sql: `SELECT receipt_id, tool_name, args_hash, state_before_hash, state_after_hash,
                 actual_effect_hash, approved, decision
          FROM trajectory_receipts
          WHERE session_id = ? AND action_id = ?
          ORDER BY id DESC LIMIT 1`,
    args: [input.sessionId, input.actionId],
  });
  const row = result.rows[0];
  if (!row) return { verified: false, receiptId: null, reason: 'missing' };
  const hashesMatch = row.args_hash === hash(input.args)
    && row.state_before_hash === hash(input.stateBefore)
    && row.state_after_hash === hash(input.stateAfter)
    && row.actual_effect_hash === hash(input.actualEffect);
  const storedReceiptId = row.receipt_id === null || row.receipt_id === undefined ? null : String(row.receipt_id);
  const receiptIdMatches = storedReceiptId === input.receiptId;
  const decisionMatches = String(row.tool_name) === input.toolName
    && receiptIdMatches
    && Number(row.approved) === (input.approved ? 1 : 0)
    && String(row.decision) === input.decision;
  return {
    verified: hashesMatch && decisionMatches,
    receiptId: row.receipt_id === null || row.receipt_id === undefined ? null : String(row.receipt_id),
    reason: hashesMatch && decisionMatches ? 'verified' : hashesMatch ? 'decision_mismatch' : 'hash_mismatch',
  };
}
