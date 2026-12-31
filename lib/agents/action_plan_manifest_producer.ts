import {
  createActionPlanManifest,
  hashActionPlanArguments,
  readActionPlanManifest,
  type ActionPlanManifest,
  type ActionPlanManifestAction,
  type StoredActionPlanManifest,
} from './action_plan_manifest_store';
import {
  durablePlanStepActionId,
} from './action_receipt_manifest_binding';
import {
  getPlan,
  planStepCount,
  planStepToolAt,
  type PlanManifest,
  type PlanRecord,
} from './plan_approval';
import { logger, errorFields } from '../logger';
import { getClient } from '../db';
import { initializeActionPlanManifestSchema } from '../action_plan_manifest_schema';
import crypto from 'crypto';

const APPROVAL_METADATA_KEYS = new Set([
  'approval_token', 'approval_id', 'approval_request_id', 'approval', 'approval_request',
  '__provenance', '__lex_provenance',
]);
const IDENTITY_ARG_KEYS = new Set([
  'session_id', 'actor_id', 'owner_id', 'workspace_id', 'run_id', 'execution_context', '__scoped_grant_id',
]);

const coverageSchemaPromises = new WeakMap<object, Promise<void>>();

async function ensureCoverageSchema(): Promise<void> {
  const client = getClient();
  const key = client as object;
  let pending = coverageSchemaPromises.get(key);
  if (!pending) {
    pending = initializeActionPlanManifestSchema({
      execute: (sql) => client.execute(sql),
    });
    coverageSchemaPromises.set(key, pending);
  }
  try {
    await pending;
  } catch (error) {
    coverageSchemaPromises.delete(key);
    throw error;
  }
}

export function classifyManifestProducerReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message === 'action_plan_manifest_conflict' || message === 'manifest_conflict') {
    return 'manifest_conflict';
  }
  if (/SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(message)) return 'manifest_busy';
  if (message === 'batch_manifest_read_failed') return 'batch_manifest_read_failed';
  if (/hash_mismatch|payload_invalid|json_invalid|scope_mismatch|plan_id_mismatch|source_mismatch|created_at_mismatch/.test(message)) {
    return 'manifest_conflict';
  }
  if (message.startsWith('action_plan_manifest_')) return 'manifest_store_error';
  return 'manifest_producer_failed';
}

export function planStepManifestFailureReason(error: unknown): 'manifest_conflict' | 'manifest_store_unavailable' | null {
  const reason = classifyManifestProducerReason(error);
  if (reason === 'manifest_conflict') return 'manifest_conflict';
  if (reason === 'manifest_busy' || reason === 'manifest_store_error' || reason === 'manifest_producer_failed') {
    return 'manifest_store_unavailable';
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message === 'manifest_store_unavailable' || message === 'manifest_producer_failed') {
    return 'manifest_store_unavailable';
  }
  return null;
}

export async function recordManifestCoverageLoss(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  reason: string,
): Promise<void> {
  if (!scope.ownerId?.trim() || !scope.tenantId?.trim() || !scope.sessionId?.trim() || !reason.trim()) {
    throw new Error('coverage_loss_scope_invalid');
  }
  await ensureCoverageSchema();
  await getClient().execute({
    sql: `INSERT INTO action_plan_manifest_coverage_loss
      (event_id, owner_id, tenant_id, session_id, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
    args: [crypto.randomUUID(), scope.ownerId, scope.tenantId, scope.sessionId, reason, new Date().toISOString()],
  });
}

export async function readManifestCoverageLoss(
  scope: { ownerId: string; tenantId: string; sessionId: string },
): Promise<Record<string, number> | null> {
  if (!scope.ownerId?.trim() || !scope.tenantId?.trim() || !scope.sessionId?.trim()) {
    throw new Error('coverage_loss_scope_invalid');
  }
  await ensureCoverageSchema();
  const result = await getClient().execute({
    sql: `SELECT reason, COUNT(*) AS count
      FROM action_plan_manifest_coverage_loss
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      GROUP BY reason`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  const incomplete = await getClient().execute({
    sql: `SELECT reason, COUNT(*) AS count
      FROM action_plan_manifest_coverage_incomplete
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      GROUP BY reason`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  if (!result.rows.length && !incomplete.rows.length) return null;
  const counts: Record<string, number> = {};
  for (const row of result.rows) {
    counts[String(row.reason)] = Number(row.count);
  }
  for (const row of incomplete.rows) {
    const reason = String(row.reason);
    counts[reason] = (counts[reason] ?? 0) + Number(row.count);
  }
  return counts;
}

async function recordCoverageIncompleteMarker(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  reason: string,
): Promise<void> {
  await ensureCoverageSchema();
  await getClient().execute({
    sql: `INSERT INTO action_plan_manifest_coverage_incomplete
      (event_id, owner_id, tenant_id, session_id, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
    args: [crypto.randomUUID(), scope.ownerId, scope.tenantId, scope.sessionId, reason, new Date().toISOString()],
  });
}

export async function recordManifestCoverageLossBestEffort(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  reason: string,
  error?: unknown,
): Promise<boolean> {
  try {
    await recordManifestCoverageLoss(scope, reason);
    return true;
  } catch (writeError) {
    logManifestProducerFailure({ ...scope }, 'coverage_loss_persist_failed', writeError ?? error);
    try {
      // A separate append-only table survives a coverage-loss table outage.
      await recordCoverageIncompleteMarker(scope, 'coverage_tracking_incomplete');
      return false;
    } catch (markerError) {
      logManifestProducerFailure({ ...scope }, 'coverage_tracking_incomplete_persist_failed', markerError);
      return false;
    }
  }
}


const PENDING_COVERAGE_EVIDENCE_LIMIT = 256;
const pendingCoverageEvidence = new Map<string, {
  ownerId: string; tenantId: string; sessionId: string; reason: string;
}>();

function coverageScopeKey(scope: { ownerId: string; tenantId: string; sessionId: string }): string {
  return `${scope.ownerId}\0${scope.tenantId}\0${scope.sessionId}`;
}

function enqueuePendingCoverageEvidence(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  reason: string,
): void {
  const key = coverageScopeKey(scope);
  if (!pendingCoverageEvidence.has(key) && pendingCoverageEvidence.size >= PENDING_COVERAGE_EVIDENCE_LIMIT) {
    logManifestProducerFailure({ ...scope }, 'coverage_unavailable_evidence_queue_full');
    return;
  }
  pendingCoverageEvidence.set(key, { ...scope, reason });
}

async function persistCoverageUnavailableEvidenceRow(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  reason: string,
): Promise<void> {
  await ensureCoverageSchema();
  const existing = await getClient().execute({
    sql: `SELECT 1 AS present FROM action_coverage_unavailable_evidence
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  if (existing.rows.length > 0) return;
  await getClient().execute({
    sql: `INSERT INTO action_coverage_unavailable_evidence
      (event_id, owner_id, tenant_id, session_id, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
    args: [crypto.randomUUID(), scope.ownerId, scope.tenantId, scope.sessionId, reason, new Date().toISOString()],
  });
}

export async function flushPendingCoverageEvidence(
  scope: { ownerId: string; tenantId: string; sessionId: string },
): Promise<boolean> {
  const key = coverageScopeKey(scope);
  const pending = pendingCoverageEvidence.get(key);
  if (!pending) return true;
  try {
    await persistCoverageUnavailableEvidenceRow(pending, pending.reason);
    pendingCoverageEvidence.delete(key);
    return true;
  } catch (error) {
    logManifestProducerFailure({ ...scope }, 'coverage_unavailable_evidence_flush_failed', error);
    return false;
  }
}

export function hasPendingCoverageEvidence(
  scope: { ownerId: string; tenantId: string; sessionId: string },
): boolean {
  return pendingCoverageEvidence.has(coverageScopeKey(scope));
}

export async function recordCoverageUnavailableEvidence(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  reason = 'coverage_persistence_failed',
): Promise<boolean> {
  try {
    if (!scope.ownerId?.trim() || !scope.tenantId?.trim() || !scope.sessionId?.trim()) return false;
    await flushPendingCoverageEvidence(scope);
    await persistCoverageUnavailableEvidenceRow(scope, reason);
    pendingCoverageEvidence.delete(coverageScopeKey(scope));
    return true;
  } catch (error) {
    logManifestProducerFailure({ ...scope }, 'coverage_unavailable_evidence_persist_failed', error);
    enqueuePendingCoverageEvidence(scope, reason);
    return false;
  }
}

export async function hasCoverageUnavailableEvidence(
  scope: { ownerId: string; tenantId: string; sessionId: string },
): Promise<boolean> {
  if (!scope.ownerId?.trim() || !scope.tenantId?.trim() || !scope.sessionId?.trim()) {
    throw new Error('coverage_loss_scope_invalid');
  }
  const flushed = await flushPendingCoverageEvidence(scope);
  if (!flushed || hasPendingCoverageEvidence(scope)) return true;
  await ensureCoverageSchema();
  const result = await getClient().execute({
    sql: `SELECT 1 AS present FROM action_coverage_unavailable_evidence
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  return result.rows.length > 0;
}

export function logManifestProducerFailure(
  scope: { ownerId: string; tenantId: string; sessionId: string; planId?: string },
  reason: string,
  error?: unknown,
): void {
  logger.warn('action_plan_manifest_producer', reason, {
    owner_id: scope.ownerId,
    tenant_id: scope.tenantId,
    session_id: scope.sessionId,
    plan_id: scope.planId ?? null,
    ...(error !== undefined ? errorFields(error) : {}),
  });
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(message);
}

async function withBusyRetry<T>(fn: () => Promise<T>, attempts = 6): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      if (!isBusyError(error) || attempt === attempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw last;
}

export interface InternalBatchToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

function createdAtFromPlan(plan: PlanRecord): string {
  return new Date(plan.createdAt).toISOString();
}

/** Strip authorization and transport identity metadata before hashing batch args. */
export function sanitizeBatchManifestArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([key]) => !APPROVAL_METADATA_KEYS.has(key) && !IDENTITY_ARG_KEYS.has(key)),
  );
}

export function hashInternalBatchArguments(args: Record<string, unknown>): string {
  return hashActionPlanArguments(sanitizeBatchManifestArgs(args));
}

export function batchManifestTarget(toolName: string, args: Record<string, unknown>): string | null {
  const clean = sanitizeBatchManifestArgs(args);
  if (typeof clean.path === 'string' && clean.path.trim()) return clean.path;
  if (typeof clean.target === 'string' && clean.target.trim()) return clean.target;
  if (typeof clean.base === 'string' && clean.base.trim()) return clean.base;
  if (typeof clean.branch === 'string' && clean.branch.trim()) return clean.branch;
  void toolName;
  return null;
}

function durablePlanStepTarget(manifest: PlanManifest, stepIndex: number, toolName: string): string | null {
  if (toolName === 'create_branch') return manifest.branch;
  if (toolName === 'write_file') {
    const writeIndex = stepIndex - (manifest.create_branch ? 1 : 0);
    return manifest.writes[writeIndex]?.path ?? null;
  }
  if (toolName === 'patch_file') {
    const patchIndex = stepIndex - (manifest.create_branch ? 1 : 0) - manifest.writes.length;
    return manifest.patches?.[patchIndex]?.path ?? null;
  }
  if (toolName === 'open_pr') return manifest.pr?.base ?? null;
  return null;
}

/**
 * Canonical digest of the approved durable-plan step fields that
 * reservePlanStep actually checks. Live caller extras are excluded so the
 * stored hash stays stable across retries.
 */
export function approvedPlanStepArgsHash(manifest: PlanManifest, stepIndex: number): string | null {
  const toolName = planStepToolAt(manifest, stepIndex);
  if (!toolName) return null;
  if (toolName === 'create_branch') {
    const created = manifest.create_branch;
    if (!created) return null;
    return hashActionPlanArguments({
      tag: 'lex-approved-plan-step-args-v1',
      toolName,
      branch: manifest.branch,
      from_branch: created.from_branch,
      from_sha: created.from_sha,
    });
  }
  if (toolName === 'write_file') {
    const writeIndex = stepIndex - (manifest.create_branch ? 1 : 0);
    const write = manifest.writes[writeIndex];
    if (!write) return null;
    return hashActionPlanArguments({
      tag: 'lex-approved-plan-step-args-v1',
      toolName,
      path: write.path,
      branch: manifest.branch,
      op: write.op,
      expected_before_sha: write.expected_before_sha,
      result_sha256: write.result_sha256,
      message_sha256: write.message_sha256,
    });
  }
  if (toolName === 'patch_file') {
    const patchIndex = stepIndex - (manifest.create_branch ? 1 : 0) - manifest.writes.length;
    const patch = manifest.patches?.[patchIndex];
    if (!patch) return null;
    return hashActionPlanArguments({
      tag: 'lex-approved-plan-step-args-v1',
      toolName,
      path: patch.path,
      branch: manifest.branch,
      expected_before_sha: patch.expected_before_sha,
      old_sha256: patch.old_sha256,
      new_sha256: patch.new_sha256,
      result_sha256: patch.result_sha256,
      message_sha256: patch.message_sha256,
    });
  }
  const pr = manifest.pr;
  if (!pr) return null;
  return hashActionPlanArguments({
    tag: 'lex-approved-plan-step-args-v1',
    toolName: 'open_pr',
    head: manifest.branch,
    base: pr.base,
    draft: true,
    title_sha256: pr.title_sha256,
    body_sha256: pr.body_sha256,
  });
}

export function approvedPlanStepEffectHash(manifest: PlanManifest, stepIndex: number): string | null {
  const toolName = planStepToolAt(manifest, stepIndex);
  if (toolName === 'write_file') {
    const writeIndex = stepIndex - (manifest.create_branch ? 1 : 0);
    return manifest.writes[writeIndex]?.result_sha256 ?? null;
  }
  if (toolName === 'patch_file') {
    const patchIndex = stepIndex - (manifest.create_branch ? 1 : 0) - manifest.writes.length;
    return manifest.patches?.[patchIndex]?.result_sha256 ?? null;
  }
  if (toolName === 'create_branch' && manifest.create_branch) {
    return hashActionPlanArguments({
      tag: 'lex-approved-plan-step-effect-v1',
      from_branch: manifest.create_branch.from_branch,
      from_sha: manifest.create_branch.from_sha,
    });
  }
  if (toolName === 'open_pr' && manifest.pr) {
    return hashActionPlanArguments({
      tag: 'lex-approved-plan-step-effect-v1',
      base: manifest.pr.base,
      title_sha256: manifest.pr.title_sha256,
      body_sha256: manifest.pr.body_sha256,
      draft: true,
    });
  }
  return null;
}

export function buildApprovedDurablePlanManifest(plan: PlanRecord): ActionPlanManifest {
  const count = planStepCount(plan.manifest);
  const actions: ActionPlanManifestAction[] = [];
  for (let index = 0; index < count; index += 1) {
    const toolName = planStepToolAt(plan.manifest, index);
    const argsHash = approvedPlanStepArgsHash(plan.manifest, index);
    if (!toolName || !argsHash) {
      throw new Error('action_plan_manifest_input_invalid');
    }
    actions.push({
      actionId: durablePlanStepActionId(index),
      toolName,
      target: durablePlanStepTarget(plan.manifest, index, toolName),
      argsHash,
      effectHash: approvedPlanStepEffectHash(plan.manifest, index),
      parentActionIds: index === 0 ? [] : [durablePlanStepActionId(index - 1)],
      evidenceId: `plan:${plan.planId}:step:${index}`,
    });
  }
  return {
    schemaVersion: 1,
    planId: plan.planId,
    source: 'approved_durable_plan',
    createdAt: createdAtFromPlan(plan),
    actions,
  };
}

function sameManifestActions(left: ActionPlanManifest, right: ActionPlanManifest): boolean {
  return left.planId === right.planId
    && left.source === right.source
    && hashActionPlanArguments(left.actions) === hashActionPlanArguments(right.actions);
}

/**
 * Persist the immutable CRS manifest for an approved durable plan.
 * Exact retries return the stored row. A conflicting existing row fails closed.
 * This record never grants write authority.
 */
export async function ensureApprovedDurablePlanManifest(
  plan: PlanRecord,
): Promise<StoredActionPlanManifest> {
  if (!['ACTIVATING', 'ACTIVE', 'SUSPENDED', 'COMPLETED'].includes(plan.status)) {
    throw new Error('action_plan_manifest_plan_not_approved');
  }
  const proposed = buildApprovedDurablePlanManifest(plan);
  const existing = await withBusyRetry(() => readActionPlanManifest({
    ownerId: plan.ownerId,
    tenantId: plan.tenantId,
    sessionId: plan.sessionId,
    planId: plan.planId,
  }));
  if (existing) {
    if (!sameManifestActions(existing.manifest, proposed)) {
      throw new Error('action_plan_manifest_conflict');
    }
    return existing;
  }
  try {
    return await withBusyRetry(() => createActionPlanManifest({
      ownerId: plan.ownerId,
      tenantId: plan.tenantId,
      sessionId: plan.sessionId,
      manifest: proposed,
    }));
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'action_plan_manifest_conflict') throw error;
    const raced = await withBusyRetry(() => readActionPlanManifest({
      ownerId: plan.ownerId,
      tenantId: plan.tenantId,
      sessionId: plan.sessionId,
      planId: plan.planId,
    }));
    if (raced && sameManifestActions(raced.manifest, proposed)) return raced;
    throw error;
  }
}

export async function ensureApprovedDurablePlanManifestById(input: {
  planId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
}): Promise<StoredActionPlanManifest | null> {
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan) return null;
  return ensureApprovedDurablePlanManifest(plan);
}

export function internalBatchPlanId(runId: string, turns: number): string {
  return `batch:${runId}:${turns}`.slice(0, 128);
}

export function buildInternalBatchManifest(input: {
  planId: string;
  createdAt: string;
  calls: InternalBatchToolCall[];
}): ActionPlanManifest {
  if (!input.calls.length) throw new Error('action_plan_manifest_input_invalid');
  const actions: ActionPlanManifestAction[] = input.calls.map((call, index) => ({
    actionId: `batch:${index}`,
    toolName: call.toolName,
    target: batchManifestTarget(call.toolName, call.args),
    argsHash: hashInternalBatchArguments(call.args),
    effectHash: null,
    parentActionIds: index === 0 ? [] : [`batch:${index - 1}`],
    evidenceId: `${input.planId}:batch:${index}`,
  }));
  return {
    schemaVersion: 1,
    planId: input.planId,
    source: 'internal_tool_batch',
    createdAt: input.createdAt,
    actions,
  };
}

/**
 * Persist a pending internal-agent batch before the first sibling dispatch.
 * Reconstruction after a sibling has run is refused by the caller.
 */
export async function ensureInternalBatchManifest(input: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  planId: string;
  createdAt: string;
  calls: InternalBatchToolCall[];
}): Promise<StoredActionPlanManifest> {
  const proposed = buildInternalBatchManifest({
    planId: input.planId,
    createdAt: input.createdAt,
    calls: input.calls,
  });
  const existing = await withBusyRetry(() => readActionPlanManifest({
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    planId: input.planId,
  }));
  if (existing) {
    if (!sameManifestActions(existing.manifest, proposed)) {
      throw new Error('action_plan_manifest_conflict');
    }
    return existing;
  }
  try {
    return await withBusyRetry(() => createActionPlanManifest({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      manifest: proposed,
    }));
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'action_plan_manifest_conflict') throw error;
    const raced = await withBusyRetry(() => readActionPlanManifest({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      planId: input.planId,
    }));
    if (raced && sameManifestActions(raced.manifest, proposed)) return raced;
    throw error;
  }
}
