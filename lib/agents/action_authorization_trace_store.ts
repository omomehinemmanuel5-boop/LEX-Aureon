import crypto from 'crypto';
import { getClient } from '../db';
import { initializeActionEvidenceSchema } from '../action_evidence_schema';
import { canonicalActionPlanJson } from './action_plan_manifest_store';
import {
  CONTRACT_GATES,
  GATE_SET_VERSION,
  type GateRecord,
  type GateTraceSnapshot,
} from '../crs/authorization_trace';

export interface ActionTraceScope {
  ownerId: string;
  tenantId: string;
  sessionId: string;
}

export interface StoredAuthorizationGate extends GateRecord {
  traceId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  actionId: string;
  gateSetVersion: string;
  decision: string;
  dispatched: boolean;
  rowDigest: string;
  createdAt: string;
}

export interface StoredAuthorizationTrace {
  actionId: string;
  decision: string;
  dispatched: boolean;
  gates: StoredAuthorizationGate[];
}

const schemaPromises = new WeakMap<object, Promise<void>>();

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function nonEmpty(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

async function ensureSchema(): Promise<void> {
  const client = getClient();
  const key = client as object;
  let pending = schemaPromises.get(key);
  if (!pending) {
    pending = initializeActionEvidenceSchema({
      execute: (sql) => client.execute(sql),
    });
    schemaPromises.set(key, pending);
  }
  try {
    await pending;
  } catch (error) {
    schemaPromises.delete(key);
    throw error;
  }
}

function digestGate(gate: Omit<StoredAuthorizationGate, 'rowDigest'>): string {
  return sha256(canonicalActionPlanJson({
    traceId: gate.traceId,
    ownerId: gate.ownerId,
    tenantId: gate.tenantId,
    sessionId: gate.sessionId,
    actionId: gate.actionId,
    gateSetVersion: gate.gateSetVersion,
    gateName: gate.gateName,
    gateClass: gate.gateClass,
    outcome: gate.outcome,
    source: gate.source,
    reasonCode: gate.reasonCode,
    evidenceRef: gate.evidenceRef,
    evidenceDigest: gate.evidenceDigest,
    seq: gate.seq,
    decision: gate.decision,
    dispatched: gate.dispatched,
    createdAt: gate.createdAt,
  }));
}

export async function appendAuthorizationTrace(snapshot: GateTraceSnapshot): Promise<StoredAuthorizationTrace> {
  if (!nonEmpty(snapshot.ownerId) || !nonEmpty(snapshot.tenantId) || !nonEmpty(snapshot.sessionId)
    || !nonEmpty(snapshot.actionId, 128) || !Array.isArray(snapshot.gates) || snapshot.gates.length < CONTRACT_GATES.length) {
    throw new Error('action_authorization_trace_input_invalid');
  }
  await ensureSchema();
  const createdAt = new Date().toISOString();
  const client = getClient();
  const stored: StoredAuthorizationGate[] = [];
  for (const gate of snapshot.gates) {
    const traceId = crypto.randomUUID();
    const row = {
      traceId,
      ownerId: snapshot.ownerId,
      tenantId: snapshot.tenantId,
      sessionId: snapshot.sessionId,
      actionId: snapshot.actionId,
      gateSetVersion: GATE_SET_VERSION,
      gateName: gate.gateName,
      gateClass: gate.gateClass,
      outcome: gate.outcome,
      source: gate.source,
      reasonCode: gate.reasonCode,
      evidenceRef: gate.evidenceRef,
      evidenceDigest: gate.evidenceDigest,
      seq: gate.seq,
      decision: snapshot.decision,
      dispatched: snapshot.dispatched,
      createdAt,
    };
    const rowDigest = digestGate(row);
    await client.execute({
      sql: `INSERT INTO action_authorization_traces (
        trace_id, owner_id, tenant_id, session_id, action_id, gate_set_version, gate_name, gate_class,
        outcome, source, reason_code, evidence_ref, evidence_digest, seq, decision, dispatched, row_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        row.traceId, row.ownerId, row.tenantId, row.sessionId, row.actionId, row.gateSetVersion,
        row.gateName, row.gateClass, row.outcome, row.source, row.reasonCode, row.evidenceRef,
        row.evidenceDigest, row.seq, row.decision, row.dispatched ? 1 : 0, rowDigest, row.createdAt,
      ],
    });
    stored.push({ ...row, rowDigest });
  }
  return {
    actionId: snapshot.actionId,
    decision: snapshot.decision,
    dispatched: snapshot.dispatched,
    gates: stored,
  };
}

function rowToGate(row: Record<string, unknown>, scope: ActionTraceScope): StoredAuthorizationGate {
  const gate: StoredAuthorizationGate = {
    traceId: String(row.trace_id),
    ownerId: String(row.owner_id),
    tenantId: String(row.tenant_id),
    sessionId: String(row.session_id),
    actionId: String(row.action_id),
    gateSetVersion: String(row.gate_set_version),
    gateName: String(row.gate_name) as StoredAuthorizationGate['gateName'],
    gateClass: String(row.gate_class) as StoredAuthorizationGate['gateClass'],
    outcome: String(row.outcome) as StoredAuthorizationGate['outcome'],
    source: String(row.source),
    reasonCode: String(row.reason_code),
    evidenceRef: row.evidence_ref == null ? null : String(row.evidence_ref),
    evidenceDigest: row.evidence_digest == null ? null : String(row.evidence_digest),
    seq: Number(row.seq),
    decision: String(row.decision),
    dispatched: Number(row.dispatched) === 1,
    rowDigest: String(row.row_digest),
    createdAt: String(row.created_at),
  };
  if (gate.ownerId !== scope.ownerId || gate.tenantId !== scope.tenantId || gate.sessionId !== scope.sessionId) {
    throw new Error('action_authorization_trace_scope_mismatch');
  }
  if (digestGate(gate) !== gate.rowDigest) throw new Error('action_authorization_trace_digest_mismatch');
  return gate;
}

export async function listAuthorizationTraces(scope: ActionTraceScope): Promise<StoredAuthorizationTrace[]> {
  if (!nonEmpty(scope.ownerId) || !nonEmpty(scope.tenantId) || !nonEmpty(scope.sessionId)) {
    throw new Error('action_authorization_trace_scope_invalid');
  }
  await ensureSchema();
  const result = await getClient().execute({
    sql: `SELECT * FROM action_authorization_traces
          WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
          ORDER BY created_at ASC, seq ASC`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  const byAction = new Map<string, StoredAuthorizationTrace>();
  for (const raw of result.rows) {
    const gate = rowToGate(raw as Record<string, unknown>, scope);
    const existing = byAction.get(gate.actionId) ?? {
      actionId: gate.actionId,
      decision: gate.decision,
      dispatched: gate.dispatched,
      gates: [],
    };
    existing.gates.push(gate);
    byAction.set(gate.actionId, existing);
  }
  return [...byAction.values()];
}
