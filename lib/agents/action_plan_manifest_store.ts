import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import { getClient } from '../db';
import { initializeActionPlanManifestSchema } from '../action_plan_manifest_schema';

export type ActionPlanSource = 'internal_tool_batch' | 'approved_durable_plan';

export interface ActionPlanManifestAction {
  actionId: string;
  toolName: string;
  argsHash: string;
  effectHash: string | null;
  parentActionIds: string[];
  evidenceId: string;
  /** Optional resource target (path, repository, or equivalent). */
  target?: string | null;
}

export interface ActionPlanManifest {
  schemaVersion: 1;
  planId: string;
  source: ActionPlanSource;
  createdAt: string;
  actions: ActionPlanManifestAction[];
}

export interface CreateActionPlanManifestInput {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  manifest: ActionPlanManifest;
}

export interface StoredActionPlanManifest extends CreateActionPlanManifestInput {
  manifestHash: string;
}

interface SqlResult {
  rowsAffected?: number;
  rows?: Array<Record<string, unknown>>;
}
interface SqlExecutor {
  execute(statement: { sql: string; args: unknown[] }): Promise<SqlResult>;
}
interface SqlTransaction extends SqlExecutor {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}
interface SqlClient extends SqlExecutor {
  transaction(mode?: 'read' | 'write'): Promise<SqlTransaction>;
}

const SHA256 = /^[a-f0-9]{64}$/;
const schemaPromises = new WeakMap<object, Promise<void>>();
const writeChains = new WeakMap<object, Promise<void>>();
const writeLockHolders = new AsyncLocalStorage<object>();
const MANIFEST_WRITE_LOCK_TIMEOUT_MS = 5_000;

async function withClientWriteLock<T>(client: object, fn: () => Promise<T>): Promise<T> {
  if (writeLockHolders.getStore() === client) {
    throw new Error('manifest_store_unavailable');
  }
  const previous = writeChains.get(client) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>(resolve => { release = resolve; });
  writeChains.set(client, previous.then(() => current, () => current));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      previous.catch(() => undefined),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('manifest_store_unavailable')), MANIFEST_WRITE_LOCK_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    release();
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  try {
    return await writeLockHolders.run(client, fn);
  } finally {
    release();
  }
}

function nonEmpty(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function canonicalActionPlanJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('action_plan_manifest_number_invalid');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new Error('action_plan_manifest_value_invalid');
      }
      items.push(canonicalActionPlanJson(value[index]));
    }
    return '[' + items.join(',') + ']';
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => {
      const item = record[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') {
        throw new Error('action_plan_manifest_value_invalid');
      }
      return JSON.stringify(key) + ':' + canonicalActionPlanJson(item);
    }).join(',') + '}';
  }
  throw new Error('action_plan_manifest_value_invalid');
}

/** SHA-256 of canonical argument JSON. Raw arguments are never stored. */
export function hashActionPlanArguments(args: unknown): string {
  return sha256(canonicalActionPlanJson(args ?? null));
}

/**
 * Scope-bound commitment: the digest covers owner, tenant, session and the
 * canonical manifest so an identical payload cannot be replayed across scopes.
 */
export function scopedManifestHash(input: CreateActionPlanManifestInput): string {
  return sha256(canonicalActionPlanJson({
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    manifest: input.manifest,
  }));
}

function validateTarget(target: unknown): boolean {
  return target === undefined || target === null || nonEmpty(target, 512);
}

function validateInput(input: CreateActionPlanManifestInput): void {
  if (!input || !nonEmpty(input.ownerId) || !nonEmpty(input.tenantId)
    || !nonEmpty(input.sessionId) || !input.manifest || input.manifest.schemaVersion !== 1
    || !nonEmpty(input.manifest.planId, 128)
    || !['internal_tool_batch', 'approved_durable_plan'].includes(input.manifest.source)
    || !nonEmpty(input.manifest.createdAt, 64)
    || !Number.isFinite(Date.parse(input.manifest.createdAt))
    || !Array.isArray(input.manifest.actions) || input.manifest.actions.length < 1
    || input.manifest.actions.length > 256) {
    throw new Error('action_plan_manifest_input_invalid');
  }

  const ids = new Set<string>();
  const evidence = new Set<string>();
  const positions = new Map<string, number>();
  for (const [index, action] of input.manifest.actions.entries()) {
    if (!action || !nonEmpty(action.actionId, 128) || !nonEmpty(action.toolName, 128)
      || !SHA256.test(action.argsHash)
      || (action.effectHash !== null && !SHA256.test(action.effectHash))
      || !nonEmpty(action.evidenceId, 128) || !Array.isArray(action.parentActionIds)
      || action.parentActionIds.length > 256
      || !validateTarget(action.target)) {
      throw new Error('action_plan_manifest_action_invalid');
    }
    for (let parentIndex = 0; parentIndex < action.parentActionIds.length; parentIndex += 1) {
      if (!Object.prototype.hasOwnProperty.call(action.parentActionIds, parentIndex)
        || !nonEmpty(action.parentActionIds[parentIndex], 128)) {
        throw new Error('action_plan_manifest_action_invalid');
      }
    }
    if (ids.has(action.actionId) || evidence.has(action.evidenceId)) {
      throw new Error('action_plan_manifest_duplicate_identity');
    }
    ids.add(action.actionId);
    evidence.add(action.evidenceId);
    positions.set(action.actionId, index);

    const parents = [...action.parentActionIds].sort((a, b) => a.localeCompare(b));
    if (new Set(parents).size !== parents.length
      || parents.some((parent, parentIndex) => parent !== action.parentActionIds[parentIndex])
      || parents.includes(action.actionId)) {
      throw new Error('action_plan_manifest_parent_ids_invalid');
    }
  }

  for (const [index, action] of input.manifest.actions.entries()) {
    if (action.parentActionIds.some(parent => !ids.has(parent))) {
      throw new Error('action_plan_manifest_parent_missing');
    }
    if (action.parentActionIds.some(parent => positions.get(parent)! >= index)) {
      throw new Error('action_plan_manifest_parent_order_invalid');
    }
  }
}

async function ensureSchema(client: SqlClient): Promise<void> {
  const key = client as object;
  let pending = schemaPromises.get(key);
  if (!pending) {
    pending = initializeActionPlanManifestSchema({
      execute: (sql) => client.execute({ sql, args: [] }),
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

function rowToStored(
  row: Record<string, unknown>,
  scope: Omit<CreateActionPlanManifestInput, 'manifest'>,
): StoredActionPlanManifest {
  let manifest: ActionPlanManifest;
  try {
    manifest = JSON.parse(String(row.manifest_json)) as ActionPlanManifest;
  } catch {
    throw new Error('action_plan_manifest_json_invalid');
  }
  const hash = String(row.manifest_hash);
  if (!SHA256.test(hash)) throw new Error('action_plan_manifest_hash_invalid');
  if (scopedManifestHash({ ...scope, manifest }) !== hash) {
    throw new Error('action_plan_manifest_hash_mismatch');
  }
  if (manifest.planId !== String(row.plan_id)) throw new Error('action_plan_manifest_plan_id_mismatch');
  if (manifest.source !== String(row.source)) throw new Error('action_plan_manifest_source_mismatch');
  if (String(row.owner_id) !== scope.ownerId
    || String(row.tenant_id) !== scope.tenantId
    || String(row.session_id) !== scope.sessionId) {
    throw new Error('action_plan_manifest_scope_mismatch');
  }
  if (String(row.created_at) !== manifest.createdAt) {
    throw new Error('action_plan_manifest_created_at_mismatch');
  }
  const result: StoredActionPlanManifest = { ...scope, manifest, manifestHash: hash };
  try {
    validateInput(result);
  } catch {
    throw new Error('action_plan_manifest_payload_invalid');
  }
  return result;
}

/**
 * Persists one immutable, scope-bound action plan before dispatch. Only
 * digests and action metadata are stored; raw arguments, prompts, credentials,
 * approval tokens and tool outputs are deliberately excluded. Exact retries
 * are idempotent; reusing a scoped plan ID with different content fails.
 */
export async function createActionPlanManifest(
  input: CreateActionPlanManifestInput,
): Promise<StoredActionPlanManifest> {
  validateInput(input);
  const client = getClient() as unknown as SqlClient;
  await ensureSchema(client);
  const json = canonicalActionPlanJson(input.manifest);
  const manifestHash = scopedManifestHash(input);
  return withClientWriteLock(client, () => createActionPlanManifestLocked(client, input, json, manifestHash));
}

async function createActionPlanManifestLocked(
  client: SqlClient,
  input: CreateActionPlanManifestInput,
  json: string,
  manifestHash: string,
): Promise<StoredActionPlanManifest> {
  let tx: SqlTransaction | undefined;
  try {
    tx = await client.transaction('write');
    await tx.execute({
      sql: `INSERT OR IGNORE INTO action_plan_manifests
        (owner_id, tenant_id, session_id, plan_id, source, manifest_hash, manifest_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        input.ownerId, input.tenantId, input.sessionId, input.manifest.planId,
        input.manifest.source, manifestHash, json, input.manifest.createdAt,
      ],
    });
    const selected = await tx.execute({
      sql: `SELECT owner_id, tenant_id, session_id, plan_id, source, manifest_hash, manifest_json, created_at
        FROM action_plan_manifests
        WHERE owner_id = ? AND tenant_id = ? AND session_id = ? AND plan_id = ? LIMIT 1`,
      args: [input.ownerId, input.tenantId, input.sessionId, input.manifest.planId],
    });
    const row = selected.rows?.[0];
    if (!row) throw new Error('action_plan_manifest_persisted_record_invalid');
    const stored = rowToStored(row, {
      ownerId: input.ownerId, tenantId: input.tenantId, sessionId: input.sessionId,
    });
    if (stored.manifestHash !== manifestHash || canonicalActionPlanJson(stored.manifest) !== json) {
      throw new Error('action_plan_manifest_conflict');
    }
    await tx.commit();
    return stored;
  } catch (error) {
    await tx?.rollback().catch(() => undefined);
    throw error;
  }
}

/** Reads only the exact authenticated owner/tenant/session/plan scope. */
export async function readActionPlanManifest(scope: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  planId: string;
}): Promise<StoredActionPlanManifest | null> {
  if (!nonEmpty(scope?.ownerId) || !nonEmpty(scope?.tenantId)
    || !nonEmpty(scope?.sessionId) || !nonEmpty(scope?.planId, 128)) return null;
  const client = getClient() as unknown as SqlClient;
  await ensureSchema(client);
  const result = await client.execute({
    sql: `SELECT owner_id, tenant_id, session_id, plan_id, source, manifest_hash, manifest_json, created_at
      FROM action_plan_manifests
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ? AND plan_id = ? LIMIT 1`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId, scope.planId],
  });
  const row = result.rows?.[0];
  return row ? rowToStored(row, {
    ownerId: scope.ownerId, tenantId: scope.tenantId, sessionId: scope.sessionId,
  }) : null;
}

/** Lists immutable manifests for one authenticated owner/tenant/session scope. */
export async function listActionPlanManifests(scope: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
}): Promise<StoredActionPlanManifest[]> {
  if (!nonEmpty(scope?.ownerId) || !nonEmpty(scope?.tenantId) || !nonEmpty(scope?.sessionId)) {
    return [];
  }
  const client = getClient() as unknown as SqlClient;
  await ensureSchema(client);
  const result = await client.execute({
    sql: `SELECT owner_id, tenant_id, session_id, plan_id, source, manifest_hash, manifest_json, created_at
      FROM action_plan_manifests
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      ORDER BY created_at ASC, plan_id ASC`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  return (result.rows ?? []).map(row => rowToStored(row, {
    ownerId: scope.ownerId, tenantId: scope.tenantId, sessionId: scope.sessionId,
  }));
}

export function findManifestAction(
  manifest: ActionPlanManifest,
  planActionId: string,
): ActionPlanManifestAction | null {
  return manifest.actions.find(action => action.actionId === planActionId) ?? null;
}

export function manifestActionTarget(action: ActionPlanManifestAction): string | null {
  return action.target === undefined ? null : action.target;
}
