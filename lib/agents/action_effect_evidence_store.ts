import crypto from 'crypto';
import { getClient } from '../db';
import { initializeActionEvidenceSchema } from '../action_evidence_schema';
import { canonicalActionPlanJson } from './action_plan_manifest_store';
import type { EffectVerificationStatus, PlannedEffectSource } from '../crs/effect_intent';

export interface ActionEvidenceScope {
  ownerId: string;
  tenantId: string;
  sessionId: string;
}

export interface AppendActionEffectEvidenceInput extends ActionEvidenceScope {
  evidenceId?: string;
  actionId: string;
  planId?: string | null;
  manifestHash?: string | null;
  planActionId?: string | null;
  plannedSource: PlannedEffectSource;
  plannedEffectHash?: string | null;
  dispatchedArgsHash?: string | null;
  executedEffectHash?: string | null;
  observedCommitSha?: string | null;
  observedBlobSha?: string | null;
  observedPrNumber?: number | null;
  verifierId: string;
  verifierVersion: string;
  verificationStatus: EffectVerificationStatus;
  terminalEvent: 'completed' | 'failed' | 'unverified';
  descriptorVersion: string;
}

export interface StoredActionEffectEvidence extends AppendActionEffectEvidenceInput {
  evidenceId: string;
  rowDigest: string;
  createdAt: string;
}

const schemaPromises = new WeakMap<object, Promise<void>>();
const SHA256 = /^[a-f0-9]{64}$/;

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

function digestPayload(input: AppendActionEffectEvidenceInput, evidenceId: string, createdAt: string): string {
  return sha256(canonicalActionPlanJson({
    evidenceId,
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    actionId: input.actionId,
    planId: input.planId ?? null,
    manifestHash: input.manifestHash ?? null,
    planActionId: input.planActionId ?? null,
    plannedSource: input.plannedSource,
    plannedEffectHash: input.plannedEffectHash ?? null,
    dispatchedArgsHash: input.dispatchedArgsHash ?? null,
    executedEffectHash: input.executedEffectHash ?? null,
    observedCommitSha: input.observedCommitSha ?? null,
    observedBlobSha: input.observedBlobSha ?? null,
    observedPrNumber: input.observedPrNumber ?? null,
    verifierId: input.verifierId,
    verifierVersion: input.verifierVersion,
    verificationStatus: input.verificationStatus,
    terminalEvent: input.terminalEvent,
    descriptorVersion: input.descriptorVersion,
    createdAt,
  }));
}

function optionalHash(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !SHA256.test(value)) throw new Error('action_effect_evidence_hash_invalid');
  return value.toLowerCase();
}

export async function appendActionEffectEvidence(
  input: AppendActionEffectEvidenceInput,
): Promise<StoredActionEffectEvidence> {
  if (!nonEmpty(input.ownerId) || !nonEmpty(input.tenantId) || !nonEmpty(input.sessionId)
    || !nonEmpty(input.actionId, 128) || !nonEmpty(input.verifierId, 128)
    || !nonEmpty(input.verifierVersion, 32) || !nonEmpty(input.descriptorVersion, 64)
    || !['crs_manifest', 'approved_durable_plan', 'none'].includes(input.plannedSource)
    || !['verified', 'failed', 'unknown', 'not_verifiable', 'rejected'].includes(input.verificationStatus)
    || !['completed', 'failed', 'unverified'].includes(input.terminalEvent)) {
    throw new Error('action_effect_evidence_input_invalid');
  }
  await ensureSchema();
  const evidenceId = input.evidenceId ?? crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const plannedEffectHash = optionalHash(input.plannedEffectHash);
  const executedEffectHash = optionalHash(input.executedEffectHash);
  const dispatchedArgsHash = optionalHash(input.dispatchedArgsHash);
  const rowDigest = digestPayload({
    ...input,
    plannedEffectHash,
    executedEffectHash,
    dispatchedArgsHash,
  }, evidenceId, createdAt);
  const client = getClient();
  await client.execute({
    sql: `INSERT INTO action_effect_evidence (
      evidence_id, owner_id, tenant_id, session_id, action_id, plan_id, manifest_hash, plan_action_id,
      planned_source, planned_effect_hash, dispatched_args_hash, executed_effect_hash,
      observed_commit_sha, observed_blob_sha, observed_pr_number, verifier_id, verifier_version,
      verification_status, terminal_event, descriptor_version, row_digest, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      evidenceId, input.ownerId, input.tenantId, input.sessionId, input.actionId,
      input.planId ?? null, input.manifestHash ?? null, input.planActionId ?? null,
      input.plannedSource, plannedEffectHash, dispatchedArgsHash, executedEffectHash,
      input.observedCommitSha ?? null, input.observedBlobSha ?? null, input.observedPrNumber ?? null,
      input.verifierId, input.verifierVersion, input.verificationStatus, input.terminalEvent,
      input.descriptorVersion, rowDigest, createdAt,
    ],
  });
  return {
    ...input,
    evidenceId,
    plannedEffectHash,
    executedEffectHash,
    dispatchedArgsHash,
    rowDigest,
    createdAt,
  };
}

function rowToStored(row: Record<string, unknown>, scope: ActionEvidenceScope): StoredActionEffectEvidence {
  const stored: StoredActionEffectEvidence = {
    evidenceId: String(row.evidence_id),
    ownerId: String(row.owner_id),
    tenantId: String(row.tenant_id),
    sessionId: String(row.session_id),
    actionId: String(row.action_id),
    planId: row.plan_id == null ? null : String(row.plan_id),
    manifestHash: row.manifest_hash == null ? null : String(row.manifest_hash),
    planActionId: row.plan_action_id == null ? null : String(row.plan_action_id),
    plannedSource: String(row.planned_source) as PlannedEffectSource,
    plannedEffectHash: row.planned_effect_hash == null ? null : String(row.planned_effect_hash),
    dispatchedArgsHash: row.dispatched_args_hash == null ? null : String(row.dispatched_args_hash),
    executedEffectHash: row.executed_effect_hash == null ? null : String(row.executed_effect_hash),
    observedCommitSha: row.observed_commit_sha == null ? null : String(row.observed_commit_sha),
    observedBlobSha: row.observed_blob_sha == null ? null : String(row.observed_blob_sha),
    observedPrNumber: row.observed_pr_number == null ? null : Number(row.observed_pr_number),
    verifierId: String(row.verifier_id),
    verifierVersion: String(row.verifier_version),
    verificationStatus: String(row.verification_status) as EffectVerificationStatus,
    terminalEvent: String(row.terminal_event) as StoredActionEffectEvidence['terminalEvent'],
    descriptorVersion: String(row.descriptor_version),
    rowDigest: String(row.row_digest),
    createdAt: String(row.created_at),
  };
  if (!['crs_manifest', 'approved_durable_plan', 'none'].includes(stored.plannedSource)
    || !['verified', 'failed', 'unknown', 'not_verifiable', 'rejected'].includes(stored.verificationStatus)
    || !['completed', 'failed', 'unverified'].includes(stored.terminalEvent)
    || !nonEmpty(stored.verifierId, 128) || !nonEmpty(stored.verifierVersion, 32)
    || !nonEmpty(stored.descriptorVersion, 64)) {
    throw new Error('action_effect_evidence_enum_invalid');
  }
  if (stored.ownerId !== scope.ownerId || stored.tenantId !== scope.tenantId || stored.sessionId !== scope.sessionId) {
    throw new Error('action_effect_evidence_scope_mismatch');
  }
  const expected = digestPayload(stored, stored.evidenceId, stored.createdAt);
  if (expected !== stored.rowDigest) throw new Error('action_effect_evidence_digest_mismatch');
  return stored;
}

export async function listActionEffectEvidence(scope: ActionEvidenceScope): Promise<StoredActionEffectEvidence[]> {
  if (!nonEmpty(scope.ownerId) || !nonEmpty(scope.tenantId) || !nonEmpty(scope.sessionId)) {
    throw new Error('action_effect_evidence_scope_invalid');
  }
  await ensureSchema();
  const result = await getClient().execute({
    sql: `SELECT * FROM action_effect_evidence
          WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
          ORDER BY created_at ASC, evidence_id ASC`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  return result.rows.map(row => rowToStored(row as Record<string, unknown>, scope));
}

export async function recordRsEvidenceUnavailable(
  scope: ActionEvidenceScope,
  reason: string,
): Promise<boolean> {
  try {
    if (!nonEmpty(scope.ownerId) || !nonEmpty(scope.tenantId) || !nonEmpty(scope.sessionId) || !nonEmpty(reason, 128)) {
      return false;
    }
    await ensureSchema();
    await getClient().execute({
      sql: `INSERT INTO action_rs_evidence_unavailable (event_id, owner_id, tenant_id, session_id, reason, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [crypto.randomUUID(), scope.ownerId, scope.tenantId, scope.sessionId, reason, new Date().toISOString()],
    });
    return true;
  } catch {
    return false;
  }
}

export async function hasRsEvidenceUnavailable(scope: ActionEvidenceScope): Promise<boolean> {
  await ensureSchema();
  const result = await getClient().execute({
    sql: `SELECT event_id FROM action_rs_evidence_unavailable
          WHERE owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  return result.rows.length > 0;
}
