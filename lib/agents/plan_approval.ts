import crypto from 'crypto';
import { getClient } from '../db';
import { env } from '../env';
import { createTrajectoryPlan, createTrajectoryState, hashTrajectoryArguments, type TrajectoryAction, type TrajectoryState } from './trajectory_governance';
import { getTrajectoryState } from './trajectory_session_store';
import { writeTrajectoryReceipt } from './trajectory_receipts';

export type PlanStatus = 'DRAFT' | 'AWAITING_APPROVAL' | 'ACTIVATING' | 'ACTIVE' | 'SUSPENDED' | 'COMPLETED' | 'EXPIRED';
export interface PlanWrite {
  index: number;
  path: string;
  op: 'create' | 'replace';
  expected_before_sha: string | null | 'previous_step';
  result_sha256: string;
  /** SHA-256 of the effective Git commit message, including the adapter's '[Lex CRS Agent] ' prefix. */
  message_sha256: string;
}
export interface PlanPr {
  draft: true;
  base: string;
  title_sha256: string;
  body_sha256: string;
}
export interface PlanPatch {
  index: number;
  path: string;
  expected_before_sha: string;
  old_sha256: string;
  new_sha256: string;
  result_sha256: string;
  message_sha256: string;
}
export interface PlanCreateBranch {
  from_branch: string;
  from_sha: string;
}
export type PlanStepTool = 'create_branch' | 'write_file' | 'patch_file' | 'open_pr';
export interface PlanManifest {
  schema_version: 1;
  plan_id: string;
  owner_id: string;
  tenant_id: string;
  session_id: string;
  repository: string;
  branch: string;
  branch_head_sha: string;
  base: string;
  base_head_sha: string;
  pr_base_head_sha?: string;
  created_at: number;
  execution_ttl_ms: number;
  max_writes: 20;
  max_files: 10;
  writes: PlanWrite[];
  patches?: PlanPatch[];
  create_branch?: PlanCreateBranch;
  pr?: PlanPr;
}
export interface PlanRecord {
  planId: string; ownerId: string; tenantId: string; sessionId: string;
  status: PlanStatus; manifest: PlanManifest; manifestHash: string;
  approvalRequestId: string | null; activationRequestId: string | null;
  trajectoryPlanId: string | null; createdAt: number;
  approvalExpiresAt: number | null; expiresAt: number | null; version: number;
}
export interface PlanExecutionContext {
  readonly kind: 'plan_step'; readonly planId: string; readonly manifestHash: string;
  readonly ownerId: string; readonly tenantId: string; readonly sessionId: string;
  readonly stepIndex: number; readonly toolName: PlanStepTool;
  readonly argsHash: string; readonly reservationId: string; readonly resultSha256: string | null;
  readonly expectedBeforeSha: string | null;
}
export interface PlanActivationContext {
  readonly kind: 'plan_activation'; readonly planId: string; readonly manifestHash: string;
  readonly ownerId: string; readonly tenantId: string; readonly sessionId: string;
  readonly activationRequestId: string;
}

const PLAN_REPOSITORY = 'omomehinemmanuel5-boop/LEX-Aureon';
const MAX_WRITES = 20;
const MAX_FILES = 10;
const EXECUTION_TTL_MS = 60 * 60 * 1000;
const APPROVAL_TTL_MS = 15 * 60 * 1000;
const stepContexts = new WeakSet<object>();
const activationContexts = new WeakSet<object>();

function hash(value: string): string { return crypto.createHash('sha256').update(value, 'utf8').digest('hex'); }
function stable(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Manifest contains a non-finite number.');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => {
      const entry = record[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' || typeof entry === 'bigint') {
        throw new Error('Manifest contains an unsupported value.');
      }
      return JSON.stringify(key) + ':' + stable(entry);
    }).join(',') + '}';
  }
  throw new Error('Manifest contains an unsupported value.');
}
export function canonicalPlanJson(value: unknown): string { return stable(value); }
export function planManifestHash(value: unknown): string { return hash(stable(value)); }
function isSha1(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value); }
function isSha256(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value); }
function branch(value: string, field: string): void {
  if (value === 'main' || !/^(fix|govern)\/[A-Za-z0-9._/-]{1,180}$/.test(value)
    || value.includes('..') || value.endsWith('/') || value.includes('//')) {
    throw new Error(field + ' must be a non-main fix/* or govern/* branch.');
  }
}
export function planStepCount(manifest: PlanManifest): number {
  return (manifest.create_branch ? 1 : 0) + manifest.writes.length + (manifest.patches?.length ?? 0) + (manifest.pr ? 1 : 0);
}
export function planStepToolAt(manifest: PlanManifest, index: number): PlanStepTool | null {
  let cursor = 0;
  if (manifest.create_branch) {
    if (index === cursor) return 'create_branch';
    cursor += 1;
  }
  if (index < cursor + manifest.writes.length) return 'write_file';
  cursor += manifest.writes.length;
  const patches = manifest.patches ?? [];
  if (index < cursor + patches.length) return 'patch_file';
  cursor += patches.length;
  if (manifest.pr && index === cursor) return 'open_pr';
  return null;
}
function path(value: string): void {
  if (typeof value !== 'string' || !value || value !== value.normalize('NFC')
    || value.startsWith('/') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Plan path is not canonical or contains traversal/unsafe characters.');
  }
  if (!(value.startsWith('docs/') || value.startsWith('__tests__/'))) {
    throw new Error('Plan path is outside the Tier 1 docs/** and __tests__/** allowlist.');
  }
}
function rowToPlan(row: Record<string, unknown>): PlanRecord {
  return {
    planId: String(row.plan_id), ownerId: String(row.owner_id), tenantId: String(row.tenant_id),
    sessionId: String(row.session_id), status: String(row.status) as PlanStatus,
    manifest: JSON.parse(String(row.manifest_json)) as PlanManifest, manifestHash: String(row.manifest_hash),
    approvalRequestId: row.approval_request_id == null ? null : String(row.approval_request_id),
    activationRequestId: row.activation_request_id == null ? null : String(row.activation_request_id),
    trajectoryPlanId: row.trajectory_plan_id == null ? null : String(row.trajectory_plan_id),
    createdAt: Number(row.created_at), approvalExpiresAt: row.approval_expires_at == null ? null : Number(row.approval_expires_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at), version: Number(row.version ?? 0),
  };
}
const planSchemaPromises = new WeakMap<object, Promise<void>>();

async function ensureSchema(): Promise<void> {
  const client = getClient();
  const key = client as object;
  let schemaPromise = planSchemaPromises.get(key);
  if (!schemaPromise) {
    schemaPromise = client.batch([
    { sql: "CREATE TABLE IF NOT EXISTS agent_plans (plan_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('DRAFT','AWAITING_APPROVAL','ACTIVATING','ACTIVE','SUSPENDED','COMPLETED','EXPIRED')), manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL, approval_request_id TEXT, activation_request_id TEXT, trajectory_plan_id TEXT, created_at INTEGER NOT NULL, approval_expires_at INTEGER, activated_at INTEGER, expires_at INTEGER, version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)", args: [] },
    { sql: "CREATE TABLE IF NOT EXISTS plan_step_reservations (reservation_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, step_index INTEGER NOT NULL, tool_name TEXT NOT NULL, args_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('reserved','completed','failed','unknown')), expected_before_sha TEXT, result_sha256 TEXT, evidence_json TEXT, created_at INTEGER NOT NULL, completed_at INTEGER, UNIQUE(plan_id, step_index))", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS idx_agent_plans_owner_status ON agent_plans(owner_id, status, created_at DESC)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS idx_agent_plans_session ON agent_plans(owner_id, tenant_id, session_id, created_at DESC)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS idx_plan_reservations_plan ON plan_step_reservations(plan_id, step_index)", args: [] },
    { sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_plans_single_execution ON agent_plans(owner_id) WHERE status IN ('ACTIVATING','ACTIVE','SUSPENDED')", args: [] },
    ], 'write').then(() => undefined);
    planSchemaPromises.set(key, schemaPromise);
  }
  try {
    await schemaPromise;
  } catch (error) {
    planSchemaPromises.delete(key);
    throw error;
  }
}

export async function verifyGitHubPlanPreconditions(input: { branch: string; base: string; writes: PlanWrite[]; prBase?: string }): Promise<{ branchHeadSha: string; baseHeadSha: string; prBaseHeadSha?: string }> {
  branch(input.branch, 'branch');
  if (input.base !== 'main') branch(input.base, 'base');
  if (input.branch === input.base) throw new Error('Plan branch and base branch must differ.');
  if (!env.GITHUB_TOKEN) throw new Error('GitHub credential unavailable; plan draft was not created.');
  const headers = { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const repo = 'omomehinemmanuel5-boop/LEX-Aureon';
  const ref = (name: string) => name.split('/').map(encodeURIComponent).join('/');
  const refs = await Promise.all([
    fetch('https://api.github.com/repos/' + repo + '/git/ref/heads/' + ref(input.branch), { headers }),
    fetch('https://api.github.com/repos/' + repo + '/git/ref/heads/' + ref(input.base), { headers }),
  ]);
  if (!refs[0].ok) throw new Error('Target branch could not be verified (GitHub ' + refs[0].status + ').');
  if (!refs[1].ok) throw new Error('Base branch could not be verified (GitHub ' + refs[1].status + ').');
  const refData = await refs[0].json() as { object?: { sha?: string } };
  const baseData = await refs[1].json() as { object?: { sha?: string } };
  if (!refData.object?.sha || !baseData.object?.sha) throw new Error('GitHub returned no branch/base SHA.');
  const ancestry = await fetch('https://api.github.com/repos/' + repo + '/compare/' + encodeURIComponent(baseData.object.sha) + '...' + encodeURIComponent(refData.object.sha), { headers });
  if (!ancestry.ok) throw new Error('Branch ancestry could not be verified (GitHub ' + ancestry.status + ').');
  const ancestryData = await ancestry.json() as { status?: string; merge_base_commit?: { sha?: string } };
  if (!['ahead', 'identical'].includes(String(ancestryData.status)) || ancestryData.merge_base_commit?.sha !== baseData.object.sha) {
    throw new Error('Target branch must descend from the declared base branch; rebase/update it before drafting a plan.');
  }
  let prBaseHeadSha: string | undefined;
  if (input.prBase) {
    if (input.prBase === 'main') throw new Error('Optional draft PR may not target main.');
    branch(input.prBase, 'PR base');
    const prRef = await fetch('https://api.github.com/repos/' + repo + '/git/ref/heads/' + ref(input.prBase), { headers });
    if (!prRef.ok) throw new Error('Draft PR base could not be verified (GitHub ' + prRef.status + ').');
    const prData = await prRef.json() as { object?: { sha?: string } };
    if (!prData.object?.sha) throw new Error('GitHub returned no draft PR base SHA.');
    prBaseHeadSha = prData.object.sha;
    const prCompare = await fetch('https://api.github.com/repos/' + repo + '/compare/' + encodeURIComponent(prData.object.sha) + '...' + encodeURIComponent(refData.object.sha), { headers });
    if (!prCompare.ok) throw new Error('Draft PR branch ancestry could not be verified (GitHub ' + prCompare.status + ').');
    const prCompareData = await prCompare.json() as { status?: string; merge_base_commit?: { sha?: string } };
    if (!['ahead', 'identical'].includes(String(prCompareData.status)) || prCompareData.merge_base_commit?.sha !== prData.object.sha) {
      throw new Error('Target branch must descend from the declared draft PR base.');
    }
    const existingPulls = new URL('https://api.github.com/repos/' + repo + '/pulls');
    existingPulls.searchParams.set('head', 'omomehinemmanuel5-boop:' + input.branch);
    existingPulls.searchParams.set('base', input.prBase);
    existingPulls.searchParams.set('state', 'open');
    existingPulls.searchParams.set('per_page', '100');
    const existingPullsResponse = await fetch(existingPulls, { headers });
    if (!existingPullsResponse.ok) throw new Error('Existing draft PR state could not be verified (GitHub ' + existingPullsResponse.status + ').');
    const existingPullsData = await existingPullsResponse.json() as Array<{ head?: { ref?: string }; base?: { ref?: string } }>;
    if (existingPullsData.some(pr => pr.head?.ref === input.branch && pr.base?.ref === input.prBase)) {
      throw new Error('An open pull request already exists for this head/base pair; do not create a duplicate.');
    }
  }
  const treeResponse = await fetch('https://api.github.com/repos/' + repo + '/git/trees/' + encodeURIComponent(refData.object.sha) + '?recursive=1', { headers });
  if (!treeResponse.ok) throw new Error('Repository tree could not be verified (GitHub ' + treeResponse.status + ').');
  const tree = await treeResponse.json() as { truncated?: boolean; tree?: Array<{ path?: string; mode?: string; type?: string; sha?: string }> };
  if (tree.truncated || !Array.isArray(tree.tree)) throw new Error('GitHub returned an incomplete repository tree; plan draft failed closed.');
  const entries = new Map<string, { mode: string; type: string; sha: string }>();
  const folded = new Map<string, string>();
  for (const entry of tree.tree) {
    if (!entry.path) continue;
    const lower = entry.path.toLocaleLowerCase('en-US');
    const prior = folded.get(lower);
    if (prior && prior !== entry.path) throw new Error('Repository contains a case-fold path collision.');
    folded.set(lower, entry.path);
    entries.set(entry.path, { mode: String(entry.mode ?? ''), type: String(entry.type ?? ''), sha: String(entry.sha ?? '') });
  }
  const seenPaths = new Set<string>();
  for (const write of input.writes) {
    path(write.path);
    const lower = write.path.toLocaleLowerCase('en-US');
    const parts = write.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = entries.get(parts.slice(0, i).join('/'));
      if (ancestor?.mode === '120000') throw new Error('Plan path resolves through a repository symlink.');
      if (ancestor && ancestor.type !== 'tree') throw new Error('A plan path ancestor is not a repository directory.');
    }
    if (entries.get(write.path)?.mode === '120000') throw new Error('Plan target path is a repository symlink.');
    const live = entries.get(write.path);
    if (seenPaths.has(lower)) {
      if (write.op !== 'replace' || write.expected_before_sha !== 'previous_step') {
        throw new Error('Repeated path must derive its expected blob SHA from the previous approved write.');
      }
    } else if (write.op === 'create') {
      if (write.expected_before_sha !== null || live) throw new Error('Create requires confirmed absence on the target branch.');
    } else if (!isSha1(write.expected_before_sha) || !live || live.type !== 'blob'
      || live.mode === '120000' || live.sha.toLowerCase() !== write.expected_before_sha.toLowerCase()) {
      throw new Error('Replace requires an exact live Git blob SHA match.');
    }
    seenPaths.add(lower);
  }
  return { branchHeadSha: refData.object.sha, baseHeadSha: baseData.object.sha, ...(prBaseHeadSha ? { prBaseHeadSha } : {}) };
}

export function validatePlanDraftInput(input: {
  branch: string; base: string; writes: PlanWrite[]; patches?: PlanPatch[]; create_branch?: PlanCreateBranch; pr?: PlanPr;
}): void {
  branch(input.branch, 'branch');
  if (input.base !== 'main') branch(input.base, 'base');
  if (input.branch === input.base) throw new Error('Plan branch and base branch must differ.');
  const writes = Array.isArray(input.writes) ? input.writes : [];
  const patches = Array.isArray(input.patches) ? input.patches : [];
  if (writes.length + patches.length < 1 && !input.create_branch) throw new Error('Plan requires 1–20 writes.');
  if (writes.length + patches.length > MAX_WRITES) throw new Error('Plan requires 1–20 writes.');
  if (writes.some(item => !item || typeof item !== 'object' || !Number.isInteger(item.index)
    || typeof item.path !== 'string' || !['create', 'replace'].includes(item.op))) {
    throw new Error('Every plan write must be a valid create/replace record with an integer index and path.');
  }
  if (patches.some(item => !item || typeof item !== 'object' || !Number.isInteger(item.index)
    || typeof item.path !== 'string' || !isSha1(item.expected_before_sha)
    || !isSha256(item.old_sha256) || !isSha256(item.new_sha256)
    || !isSha256(item.result_sha256) || !isSha256(item.message_sha256))) {
    throw new Error('Every plan patch must bind path, prior blob SHA, old/new/result hashes, and commit-message hash.');
  }
  if (input.create_branch) {
    if (typeof input.create_branch.from_branch !== 'string' || !input.create_branch.from_branch.trim()) {
      throw new Error('create_branch plans must bind from_branch.');
    }
    if (!isSha1(input.create_branch.from_sha)) throw new Error('create_branch plans must bind the source branch head SHA.');
  }
  const uniquePaths = new Set([
    ...writes.map(item => item.path.toLocaleLowerCase('en-US')),
    ...patches.map(item => item.path.toLocaleLowerCase('en-US')),
  ]);
  if (uniquePaths.size > MAX_FILES) throw new Error('Plan may touch at most 10 unique files.');
  if (input.pr) {
    if (input.pr.draft !== true || input.pr.base === 'main' || input.pr.base === input.branch) throw new Error('Optional PR must be draft and must not target main or the plan branch.');
    branch(input.pr.base, 'PR base');
    if (!isSha256(input.pr.title_sha256) || !isSha256(input.pr.body_sha256)) throw new Error('PR title/body SHA-256 values are required.');
  }
  patches.forEach((patchStep, index) => {
    if (patchStep.index !== index) throw new Error('Patch indices must be contiguous and zero-based.');
    path(patchStep.path);
  });
  const priorPaths = new Map<string, string>();
  writes.forEach((write, index) => {
    if (write.index !== index) throw new Error('Write indices must be contiguous and zero-based.');
    path(write.path);
    const folded = write.path.toLocaleLowerCase('en-US');
    const priorPath = priorPaths.get(folded);
    if (priorPath && priorPath !== write.path) throw new Error('Case-fold-colliding plan paths are not allowed.');
    if (!isSha256(write.result_sha256) || !isSha256(write.message_sha256)) throw new Error('Every write must bind content and commit-message SHA-256.');
    if (!priorPath) {
      if (write.op === 'create' && write.expected_before_sha !== null) throw new Error('First create must bind expected absence.');
      if (write.op === 'replace' && !isSha1(write.expected_before_sha)) throw new Error('First replace must bind expected Git blob SHA-1.');
    } else if (write.op !== 'replace' || write.expected_before_sha !== 'previous_step') {
      throw new Error('A repeated path must be a replace bound to the previous approved step for that path.');
    }
    priorPaths.set(folded, write.path);
  });
}

export async function createPlanDraft(input: {
  ownerId: string; tenantId: string; sessionId: string; branch: string; base: string;
  branchHeadSha: string; baseHeadSha: string; prBaseHeadSha?: string;
  writes: PlanWrite[]; patches?: PlanPatch[]; create_branch?: PlanCreateBranch; pr?: PlanPr;
}): Promise<PlanRecord> {
  if (!input.ownerId || !input.tenantId || !input.sessionId) throw new Error('Authenticated owner, tenant, and session are required.');
  if (!isSha1(input.branchHeadSha) || !isSha1(input.baseHeadSha)
    || (input.pr && !isSha1(input.prBaseHeadSha))) throw new Error('Plan draft requires verified branch/base commit identities.');
  validatePlanDraftInput(input);
  const now = Date.now();
  const planId = 'plan_' + crypto.randomUUID();
  const normalizedWrites: PlanWrite[] = (input.writes ?? []).map(write => ({
    index: write.index, path: write.path, op: write.op,
    expected_before_sha: write.expected_before_sha,
    result_sha256: write.result_sha256.toLowerCase(),
    message_sha256: write.message_sha256.toLowerCase(),
  }));
  const normalizedPatches: PlanPatch[] | undefined = input.patches?.map(patchStep => ({
    index: patchStep.index, path: patchStep.path,
    expected_before_sha: patchStep.expected_before_sha.toLowerCase(),
    old_sha256: patchStep.old_sha256.toLowerCase(),
    new_sha256: patchStep.new_sha256.toLowerCase(),
    result_sha256: patchStep.result_sha256.toLowerCase(),
    message_sha256: patchStep.message_sha256.toLowerCase(),
  }));
  const normalizedCreateBranch: PlanCreateBranch | undefined = input.create_branch ? {
    from_branch: input.create_branch.from_branch, from_sha: input.create_branch.from_sha.toLowerCase(),
  } : undefined;
  const normalizedPr: PlanPr | undefined = input.pr ? {
    draft: true, base: input.pr.base,
    title_sha256: input.pr.title_sha256.toLowerCase(),
    body_sha256: input.pr.body_sha256.toLowerCase(),
  } : undefined;
  const manifest: PlanManifest = {
    schema_version: 1, plan_id: planId, owner_id: input.ownerId, tenant_id: input.tenantId,
    session_id: input.sessionId, repository: PLAN_REPOSITORY, branch: input.branch,
    branch_head_sha: input.branchHeadSha.toLowerCase(), base: input.base,
    base_head_sha: input.baseHeadSha.toLowerCase(),
    ...(input.prBaseHeadSha ? { pr_base_head_sha: input.prBaseHeadSha.toLowerCase() } : {}),
    created_at: now,
    execution_ttl_ms: EXECUTION_TTL_MS, max_writes: MAX_WRITES, max_files: MAX_FILES,
    writes: normalizedWrites,
    ...(normalizedPatches?.length ? { patches: normalizedPatches } : {}),
    ...(normalizedCreateBranch ? { create_branch: normalizedCreateBranch } : {}),
    ...(normalizedPr ? { pr: normalizedPr } : {}),
  };
  const json = stable(manifest);
  const manifestHash = hash(json);
  await ensureSchema();
  await getClient().execute({
    sql: "INSERT INTO agent_plans (plan_id, owner_id, tenant_id, session_id, status, manifest_json, manifest_hash, created_at, approval_expires_at, updated_at) VALUES (?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?)",
    args: [planId, input.ownerId, input.tenantId, input.sessionId, json, manifestHash, now, now + APPROVAL_TTL_MS, now],
  });
  return {
    planId, ownerId: input.ownerId, tenantId: input.tenantId, sessionId: input.sessionId,
    status: 'DRAFT', manifest, manifestHash, approvalRequestId: null, activationRequestId: null,
    trajectoryPlanId: null, createdAt: now, approvalExpiresAt: now + APPROVAL_TTL_MS, expiresAt: null, version: 0,
  };
}

export async function getPlan(planId: string, ownerId: string, tenantId: string, sessionId: string): Promise<PlanRecord | undefined> {
  await ensureSchema();
  const result = await getClient().execute({
    sql: 'SELECT * FROM agent_plans WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1',
    args: [planId, ownerId, tenantId, sessionId],
  });
  if (!result.rows.length) return undefined;
  const plan = rowToPlan(result.rows[0] as Record<string, unknown>);
  const now = Date.now();
  if ((plan.status === 'DRAFT' || plan.status === 'AWAITING_APPROVAL') && plan.approvalExpiresAt !== null && now >= plan.approvalExpiresAt) {
    await getClient().execute({ sql: "UPDATE agent_plans SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE plan_id = ? AND status IN ('DRAFT','AWAITING_APPROVAL') AND approval_expires_at <= ?", args: [now, planId, now] });
    return { ...plan, status: 'EXPIRED' };
  }
  if (plan.status === 'ACTIVE' && plan.expiresAt !== null && now >= plan.expiresAt) {
    let unresolved = true;
    try {
      const trajectory = await getTrajectoryState(sessionId);
      const reservations = await getClient().execute({
        sql: "SELECT 1 FROM plan_step_reservations WHERE plan_id = ? AND status IN ('reserved','unknown') LIMIT 1",
        args: [planId],
      });
      unresolved = Boolean(trajectory?.inFlight || trajectory?.locked || reservations.rows.length);
    } catch {
      unresolved = true;
    }
    if (!unresolved) {
      await getClient().execute({ sql: "UPDATE agent_plans SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE plan_id = ? AND status = 'ACTIVE' AND expires_at <= ?", args: [now, planId, now] });
      return { ...plan, status: 'EXPIRED' };
    }
  }
  return plan;
}

export async function getPlanForSession(input: { ownerId: string; tenantId: string; sessionId: string }): Promise<PlanRecord | undefined> {
  await ensureSchema();
  const result = await getClient().execute({
    sql: "SELECT plan_id FROM agent_plans WHERE owner_id = ? AND tenant_id = ? AND session_id = ? AND status IN ('ACTIVATING','ACTIVE','SUSPENDED') ORDER BY created_at DESC LIMIT 1",
    args: [input.ownerId, input.tenantId, input.sessionId],
  });
  if (!result.rows.length) return undefined;
  const plan = await getPlan(String(result.rows[0].plan_id), input.ownerId, input.tenantId, input.sessionId);
  return plan && ['ACTIVATING', 'ACTIVE', 'SUSPENDED'].includes(plan.status) ? plan : undefined;
}

export async function markPlanAwaitingApproval(input: {
  planId: string; ownerId: string; tenantId: string; sessionId: string;
  manifestHash: string; approvalRequestId: string;
}): Promise<PlanRecord> {
  await ensureSchema();
  const now = Date.now();
  const updated = await getClient().execute({
    sql: "UPDATE agent_plans SET status = 'AWAITING_APPROVAL', approval_request_id = ?, approval_expires_at = ?, version = version + 1, updated_at = ? WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? AND manifest_hash = ? AND status = 'DRAFT'",
    args: [input.approvalRequestId, now + APPROVAL_TTL_MS, now, input.planId, input.ownerId, input.tenantId, input.sessionId, input.manifestHash],
  });
  if ((updated.rowsAffected ?? 0) !== 1) throw new Error('Plan draft is no longer eligible for operator approval.');
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan || plan.status !== 'AWAITING_APPROVAL') throw new Error('Plan approval state could not be read after update.');
  return plan;
}

export async function beginPlanActivation(input: {
  planId: string; ownerId: string; tenantId: string; sessionId: string;
  manifestHash: string; activationRequestId: string;
}): Promise<PlanRecord> {
  await ensureSchema();
  const existing = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!existing || existing.manifestHash !== input.manifestHash) throw new Error('Plan identity or manifest hash is invalid.');
  if (existing.status === 'ACTIVATING' && existing.activationRequestId === input.activationRequestId) return existing;
  const now = Date.now();
  if (existing.status !== 'AWAITING_APPROVAL' || !existing.approvalRequestId
    || existing.approvalRequestId !== input.activationRequestId
    || existing.approvalExpiresAt === null || now >= existing.approvalExpiresAt) {
    throw new Error('Plan is not awaiting this exact live operator approval.');
  }
  const updated = await getClient().execute({
    sql: "UPDATE agent_plans SET status = 'ACTIVATING', activation_request_id = ?, version = version + 1, updated_at = ? WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? AND manifest_hash = ? AND status = 'AWAITING_APPROVAL' AND approval_request_id = ? AND approval_expires_at > ?",
    args: [input.activationRequestId, now, input.planId, input.ownerId, input.tenantId, input.sessionId, input.manifestHash, input.activationRequestId, now],
  });
  if ((updated.rowsAffected ?? 0) !== 1) throw new Error('Plan activation checkpoint could not be acquired.');
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan || plan.status !== 'ACTIVATING' || plan.activationRequestId !== input.activationRequestId) {
    throw new Error('Plan activation checkpoint could not be verified.');
  }
  return plan;
}

export async function expirePlanActivation(input: {
  planId: string; ownerId: string; tenantId: string; sessionId: string; activationRequestId: string;
}): Promise<boolean> {
  await ensureSchema();
  const now = Date.now();
  const result = await getClient().execute({
    sql: "UPDATE agent_plans SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? AND status IN ('AWAITING_APPROVAL','ACTIVATING') AND (approval_request_id = ? OR activation_request_id = ?)",
    args: [now, input.planId, input.ownerId, input.tenantId, input.sessionId, input.activationRequestId, input.activationRequestId],
  });
  return (result.rowsAffected ?? 0) === 1;
}

export async function createPlanActivationContext(input: {
  planId: string; ownerId: string; tenantId: string; sessionId: string;
  manifestHash: string; activationRequestId: string;
}): Promise<PlanActivationContext> {
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan || plan.status !== 'ACTIVATING' || plan.manifestHash !== input.manifestHash
    || plan.activationRequestId !== input.activationRequestId) {
    throw new Error('Plan activation context is not bound to the current durable checkpoint.');
  }
  const context: PlanActivationContext = Object.freeze({
    kind: 'plan_activation',
    planId: input.planId,
    manifestHash: input.manifestHash,
    ownerId: input.ownerId,
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    activationRequestId: input.activationRequestId,
  });
  activationContexts.add(context);
  return context;
}

export async function verifyPlanActivationAuthorization(
  context: PlanActivationContext | undefined,
  input: {
    toolName: string; args: Record<string, unknown>; sessionId: string;
    ownerId: string; tenantId: string | null;
  },
): Promise<boolean> {
  if (!context || !activationContexts.has(context) || input.toolName !== 'activate_plan'
    || context.ownerId !== input.ownerId || context.tenantId !== input.tenantId
    || context.sessionId !== input.sessionId
    || input.args.plan_id !== context.planId
    || input.args.manifest_hash !== context.manifestHash
    || input.args.approval_request_id !== context.activationRequestId) return false;
  const plan = await getPlan(context.planId, context.ownerId, context.tenantId, context.sessionId);
  return Boolean(plan && plan.status === 'ACTIVATING'
    && plan.manifestHash === context.manifestHash
    && plan.activationRequestId === context.activationRequestId);
}

export async function activatePlan(input: {
  planId: string; ownerId: string; tenantId: string; sessionId: string;
  manifestHash: string; activationRequestId: string;
}): Promise<{ plan: PlanRecord; trajectoryState: TrajectoryState }> {
  await ensureSchema();
  // Ensure the trajectory table exists before the atomic plan/trajectory transaction.
  await getTrajectoryState(input.sessionId);
  const now = Date.now();
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan || plan.status !== 'ACTIVATING' || plan.manifestHash !== input.manifestHash
    || plan.activationRequestId !== input.activationRequestId) {
    throw new Error('Plan is not at the exact approved activation checkpoint.');
  }
  const actions: TrajectoryAction[] = [
    ...(plan.manifest.create_branch ? [{
      actionId: 'plan:' + plan.planId + ':create-branch',
      toolName: 'create_branch',
      declaredIntent: 'Create the approved non-protected branch ' + plan.manifest.branch,
      risk: 'write' as const,
    }] : []),
    ...plan.manifest.writes.map(write => ({
      actionId: 'plan:' + plan.planId + ':write:' + write.index,
      toolName: 'write_file',
      declaredIntent: 'Write the approved content hash to ' + write.path + ' on ' + plan.manifest.branch,
      risk: 'write' as const,
    })),
    ...(plan.manifest.patches ?? []).map(patchStep => ({
      actionId: 'plan:' + plan.planId + ':patch:' + patchStep.index,
      toolName: 'patch_file',
      declaredIntent: 'Patch the approved content hash at ' + patchStep.path + ' on ' + plan.manifest.branch,
      risk: 'write' as const,
    })),
    ...(plan.manifest.pr ? [{
      actionId: 'plan:' + plan.planId + ':draft-pr',
      toolName: 'open_pr',
      declaredIntent: 'Create the approved draft pull request to ' + plan.manifest.pr.base,
      risk: 'external' as const,
    }] : []),
  ];
  const trajectoryPlan = createTrajectoryPlan({
    goal: 'Execute the exact bounded manifest ' + plan.planId,
    authorizedScope: ['create_branch', 'write_file', 'patch_file', 'open_pr'],
    riskCeiling: plan.manifest.pr ? 'external' : 'write',
    actions,
  });
  const trajectoryState = createTrajectoryState(trajectoryPlan);
  trajectoryState.version = 0;
  trajectoryState.updatedAt = now;
  trajectoryState.expiresAt = now + EXECUTION_TTL_MS;

  // Persist and verify the CRS manifest before the plan becomes ACTIVE.
  // Manifest creation never grants write authority. A conflict fails closed.
  try {
    const { ensureApprovedDurablePlanManifest } = await import('./action_plan_manifest_producer');
    await ensureApprovedDurablePlanManifest(plan);
  } catch (error) {
    const { logManifestProducerFailure, classifyManifestProducerReason } = await import('./action_plan_manifest_producer');
    const reason = classifyManifestProducerReason(error);
    logManifestProducerFailure({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId, planId: plan.planId,
    }, reason, error);
    const { recordManifestCoverageLossBestEffort } = await import('./action_plan_manifest_producer');
    await recordManifestCoverageLossBestEffort({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
    }, reason, error);
    if (error instanceof Error && error.message === 'action_plan_manifest_conflict') {
      throw new Error('manifest_conflict');
    }
    const { planStepManifestFailureReason } = await import('./action_plan_manifest_producer');
    const failure = planStepManifestFailureReason(error);
    throw new Error(failure ?? 'manifest_store_unavailable');
  }

  const tx = await getClient().transaction('write');
  try {
    const currentPlan = await tx.execute({
      sql: 'SELECT status, manifest_hash, activation_request_id, version FROM agent_plans WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1',
      args: [input.planId, input.ownerId, input.tenantId, input.sessionId],
    });
    if (!currentPlan.rows.length || String(currentPlan.rows[0].status) !== 'ACTIVATING'
      || String(currentPlan.rows[0].manifest_hash) !== input.manifestHash
      || String(currentPlan.rows[0].activation_request_id) !== input.activationRequestId) {
      throw new Error('Plan activation state changed before trajectory creation.');
    }
    const existingTrajectory = await tx.execute({
      sql: 'SELECT state_json, version FROM trajectory_state WHERE session_id = ? LIMIT 1',
      args: [input.sessionId],
    });
    if (existingTrajectory.rows.length) {
      const existing = JSON.parse(String(existingTrajectory.rows[0].state_json)) as TrajectoryState;
      const existingActive = !existing.locked && !existing.inFlight
        && existing.currentStep < existing.plan.actions.length
        && (existing.expiresAt === undefined || now < existing.expiresAt);
      if (existing.locked || existing.inFlight || existingActive) {
        throw new Error('An existing trajectory is active, locked, or in flight; resolve it before activating a plan.');
      }
      await tx.execute({
        sql: 'DELETE FROM trajectory_state WHERE session_id = ? AND version = ?',
        args: [input.sessionId, Number(existingTrajectory.rows[0].version)],
      });
    }
    await tx.execute({
      sql: 'INSERT INTO trajectory_state (session_id, state_json, version, updated_at) VALUES (?, ?, ?, ?)',
      args: [input.sessionId, JSON.stringify(trajectoryState), 0, now],
    });
    const updatedPlan = await tx.execute({
      sql: "UPDATE agent_plans SET status = 'ACTIVE', trajectory_plan_id = ?, activated_at = ?, expires_at = ?, version = version + 1, updated_at = ? WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? AND manifest_hash = ? AND status = 'ACTIVATING' AND activation_request_id = ?",
      args: [trajectoryPlan.planId, now, trajectoryState.expiresAt, now, input.planId, input.ownerId, input.tenantId, input.sessionId, input.manifestHash, input.activationRequestId],
    });
    if ((updatedPlan.rowsAffected ?? 0) !== 1) throw new Error('Plan could not be activated atomically with its trajectory.');
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  const activated = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!activated || activated.status !== 'ACTIVE') throw new Error('Plan activation committed but status verification failed.');
  return { plan: activated, trajectoryState };
}

async function resolveExpectedBeforeSha(plan: PlanRecord, stepIndex: number, write: PlanWrite): Promise<string | null> {
  if (write.op === 'create') return null;
  if (isSha1(write.expected_before_sha)) return write.expected_before_sha.toLowerCase();
  if (write.expected_before_sha !== 'previous_step') throw new Error('Replace step has no valid expected prior blob SHA.');
  let previousIndex = -1;
  for (let i = 0; i < stepIndex; i += 1) {
    if (plan.manifest.writes[i].path === write.path) previousIndex = i;
  }
  if (previousIndex < 0) throw new Error('previous_step precondition has no earlier write for this path.');
  const previousWrite = plan.manifest.writes[previousIndex];
  const previousReservation = await getClient().execute({
    sql: "SELECT status, result_sha256, evidence_json FROM plan_step_reservations WHERE plan_id = ? AND step_index = ? LIMIT 1",
    args: [plan.planId, previousIndex],
  });
  if (!previousReservation.rows.length || String(previousReservation.rows[0].status) !== 'completed'
    || String(previousReservation.rows[0].result_sha256) !== previousWrite.result_sha256) {
    throw new Error('The prior write to this path is not durably completed.');
  }
  let evidence: Record<string, unknown> = {};
  try { evidence = JSON.parse(String(previousReservation.rows[0].evidence_json)) as Record<string, unknown>; } catch { evidence = {}; }
  const priorBlobSha = evidence.blob_sha;
  if (typeof priorBlobSha !== 'string' || !isSha1(priorBlobSha)) throw new Error('The prior write receipt has no verified Git blob SHA.');
  return priorBlobSha.toLowerCase();
}

async function expectedBranchHeadForStep(plan: PlanRecord, stepIndex: number): Promise<string> {
  if (stepIndex === 0) {
    if (plan.manifest.create_branch) {
      if (!isSha1(plan.manifest.create_branch.from_sha)) throw new Error('Manifest create_branch source head identity is invalid.');
      return plan.manifest.create_branch.from_sha;
    }
    if (!isSha1(plan.manifest.branch_head_sha)) throw new Error('Manifest branch head identity is invalid.');
    return plan.manifest.branch_head_sha;
  }
  const previous = await getClient().execute({
    sql: "SELECT status, evidence_json FROM plan_step_reservations WHERE plan_id = ? AND step_index = ? LIMIT 1",
    args: [plan.planId, stepIndex - 1],
  });
  if (!previous.rows.length || String(previous.rows[0].status) !== 'completed') {
    throw new Error('The immediately preceding plan action is not durably completed.');
  }
  let evidence: Record<string, unknown> = {};
  try { evidence = JSON.parse(String(previous.rows[0].evidence_json)) as Record<string, unknown>; } catch { evidence = {}; }
  if (!isSha1(evidence.commit_sha)) throw new Error('The previous plan receipt has no verified branch commit SHA.');
  return evidence.commit_sha.toLowerCase();
}

async function readGitHubBranchHead(branchName: string): Promise<string> {
  if (!env.GITHUB_TOKEN) throw new Error('GitHub credential unavailable; branch-head verification failed closed.');
  const url = 'https://api.github.com/repos/' + PLAN_REPOSITORY + '/git/ref/heads/'
    + branchName.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  if (!response.ok) throw new Error('GitHub branch-head verification failed (HTTP ' + response.status + ').');
  const data = await response.json() as { object?: { sha?: string } };
  if (!isSha1(data.object?.sha)) throw new Error('GitHub returned no valid branch-head SHA.');
  return data.object.sha.toLowerCase();
}

async function assertPlanBranchHead(plan: PlanRecord, stepIndex: number): Promise<string> {
  const expected = await expectedBranchHeadForStep(plan, stepIndex);
  if (planStepToolAt(plan.manifest, stepIndex) === 'create_branch' && plan.manifest.create_branch) {
    const sourceHead = await readGitHubBranchHead(plan.manifest.create_branch.from_branch);
    if (sourceHead !== plan.manifest.create_branch.from_sha.toLowerCase()) {
      throw new Error('Approved create_branch source head drifted; execution is suspended.');
    }
    try {
      await readGitHubBranchHead(plan.manifest.branch);
      throw new Error('Approved create_branch target already exists; execution is suspended.');
    } catch (error) {
      if (error instanceof Error && error.message.includes('already exists')) throw error;
    }
    return expected;
  }
  const actual = await readGitHubBranchHead(plan.manifest.branch);
  if (actual !== expected) throw new Error('Approved branch head drifted from the previous plan checkpoint; execution is suspended.');
  if (planStepToolAt(plan.manifest, stepIndex) === 'open_pr' && plan.manifest.pr) {
    if (!isSha1(plan.manifest.pr_base_head_sha)) throw new Error('Approved PR base head identity is missing.');
    const currentBase = await readGitHubBranchHead(plan.manifest.pr.base);
    if (currentBase !== plan.manifest.pr_base_head_sha.toLowerCase()) {
      throw new Error('Approved PR base branch head drifted; draft PR creation is suspended.');
    }
  }
  return expected;
}

export interface PlanPostconditionObservation {
  kind: 'github.write_file' | 'github.open_pr';
  repository: string;
  branch: string;
  path: string | null;
  content_sha256: string | null;
  message_sha256: string | null;
  pr: { base: string; title_sha256: string; body_sha256: string; draft: true } | null;
  create_branch: null;
  commit_sha: string | null;
  blob_sha: string | null;
  pr_number: number | null;
}

export async function verifyPlanPostconditionWithObservation(
  context: PlanExecutionContext,
  evidence: Record<string, unknown>,
): Promise<{ verified: boolean; observation: PlanPostconditionObservation | null }> {
  const plan = await getPlan(context.planId, context.ownerId, context.tenantId, context.sessionId);
  if (!plan || plan.status !== 'ACTIVE' || plan.manifestHash !== context.manifestHash) {
    return { verified: false, observation: null };
  }
  try {
    if (context.toolName === 'write_file') {
      const write = plan.manifest.writes[context.stepIndex];
      const expectedParentSha = await expectedBranchHeadForStep(plan, context.stepIndex);
      const commitSha = evidence.commit_sha;
      const blobSha = evidence.blob_sha;
      if (!write || typeof commitSha !== 'string' || !isSha1(commitSha)
        || typeof blobSha !== 'string' || !isSha1(blobSha)
        || evidence.result_sha256 !== context.resultSha256) {
        return { verified: false, observation: null };
      }
      const headers = {
        Authorization: 'Bearer ' + env.GITHUB_TOKEN,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      const contentUrl = 'https://api.github.com/repos/' + PLAN_REPOSITORY + '/contents/'
        + write.path.split('/').map(encodeURIComponent).join('/')
        + '?ref=' + encodeURIComponent(plan.manifest.branch);
      const [currentHead, contentResponse, commitResponse] = await Promise.all([
        readGitHubBranchHead(plan.manifest.branch),
        fetch(contentUrl, { headers }),
        fetch('https://api.github.com/repos/' + PLAN_REPOSITORY + '/commits/' + evidence.commit_sha, { headers }),
      ]);
      if (!contentResponse.ok || !commitResponse.ok) return { verified: false, observation: null };
      const file = await contentResponse.json() as { sha?: string; content?: string; encoding?: string };
      const commit = await commitResponse.json() as {
        parents?: Array<{ sha?: string }>;
        commit?: { message?: string };
        files?: Array<{ filename?: string; sha?: string }>;
      };
      const currentContent = typeof file.content === 'string' && file.encoding === 'base64'
        ? Buffer.from(file.content.replace(/\s/g, ''), 'base64').toString('utf8')
        : null;
      const observation: PlanPostconditionObservation | null = currentContent === null ? null : {
        kind: 'github.write_file',
        repository: PLAN_REPOSITORY,
        branch: plan.manifest.branch,
        path: write.path,
        content_sha256: hash(currentContent),
        message_sha256: hash(commit.commit?.message ?? ''),
        pr: null,
        create_branch: null,
        commit_sha: commitSha.toLowerCase(),
        blob_sha: isSha1(file.sha) ? file.sha.toLowerCase() : blobSha.toLowerCase(),
        pr_number: null,
      };
      if (currentHead !== commitSha.toLowerCase() || !isSha1(file.sha) || file.sha.toLowerCase() !== blobSha.toLowerCase()
        || typeof file.content !== 'string' || file.encoding !== 'base64') {
        return { verified: false, observation };
      }
      if (hash(currentContent ?? '') !== context.resultSha256) return { verified: false, observation };
      const finalHead = await readGitHubBranchHead(plan.manifest.branch);
      const verified = finalHead === commitSha.toLowerCase()
        && commit.parents?.[0]?.sha?.toLowerCase() === expectedParentSha.toLowerCase()
        && hash(commit.commit?.message ?? '') === write.message_sha256
        && Array.isArray(commit.files) && commit.files.length === 1
      && commit.files[0].filename === write.path
      && commit.files[0].sha?.toLowerCase() === blobSha.toLowerCase();
      return { verified, observation };
    }
    if (context.toolName !== 'open_pr') return { verified: false, observation: null };
    const prManifest = plan.manifest.pr;
    const expectedHead = await expectedBranchHeadForStep(plan, context.stepIndex);
    const prNumber = evidence.pr_number;
    if (!prManifest || evidence.pr_draft !== true || !isSha1(evidence.pr_head_sha)
      || evidence.pr_head_sha.toLowerCase() !== expectedHead
      || typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber < 1
      || typeof evidence.pr_url !== 'string') {
      return { verified: false, observation: null };
    }
    const headers = {
      Authorization: 'Bearer ' + env.GITHUB_TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const [currentHead, currentBase, prResponse] = await Promise.all([
      readGitHubBranchHead(plan.manifest.branch),
      readGitHubBranchHead(prManifest.base),
      fetch('https://api.github.com/repos/' + PLAN_REPOSITORY + '/pulls/' + prNumber, { headers }),
    ]);
    if (!prResponse.ok) return { verified: false, observation: null };
    const pr = await prResponse.json() as {
      number?: number; html_url?: string; title?: string; body?: string; draft?: boolean; state?: string;
      head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
      base?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
    };
    const observation: PlanPostconditionObservation = {
      kind: 'github.open_pr',
      repository: PLAN_REPOSITORY,
      branch: plan.manifest.branch,
      path: null,
      content_sha256: null,
      message_sha256: null,
      pr: {
        base: typeof pr.base?.ref === 'string' ? pr.base.ref : prManifest.base,
        title_sha256: hash(typeof pr.title === 'string' ? pr.title : ''),
        body_sha256: hash(typeof pr.body === 'string' ? pr.body : ''),
        draft: true,
      },
      create_branch: null,
      commit_sha: typeof pr.head?.sha === 'string' ? pr.head.sha.toLowerCase() : null,
      blob_sha: null,
      pr_number: typeof pr.number === 'number' ? pr.number : prNumber,
    };
    const [finalHead, finalBase] = await Promise.all([
      readGitHubBranchHead(plan.manifest.branch), readGitHubBranchHead(prManifest.base),
    ]);
    const verified = currentHead === expectedHead && finalHead === expectedHead
      && isSha1(plan.manifest.pr_base_head_sha)
      && currentBase === plan.manifest.pr_base_head_sha.toLowerCase()
      && finalBase === plan.manifest.pr_base_head_sha.toLowerCase()
      && pr.number === prNumber && pr.html_url === evidence.pr_url && pr.draft === true && pr.state === 'open'
      && pr.head?.ref === plan.manifest.branch && pr.head.sha?.toLowerCase() === expectedHead
      && pr.head.repo?.full_name === PLAN_REPOSITORY
      && pr.base?.ref === prManifest.base && pr.base.sha?.toLowerCase() === plan.manifest.pr_base_head_sha.toLowerCase()
      && pr.base.repo?.full_name === PLAN_REPOSITORY
      && typeof pr.title === 'string' && hash(pr.title) === prManifest.title_sha256
      && hash(typeof pr.body === 'string' ? pr.body : '') === prManifest.body_sha256;
    return { verified, observation };
  } catch {
    return { verified: false, observation: null };
  }
}

export async function verifyPlanPostcondition(
  context: PlanExecutionContext,
  evidence: Record<string, unknown>,
): Promise<boolean> {
  return (await verifyPlanPostconditionWithObservation(context, evidence)).verified;
}

export async function reservePlanStep(input: {
  plan: PlanRecord; trajectoryState: TrajectoryState; ownerId: string; tenantId: string; sessionId: string;
  toolName: PlanStepTool; args: Record<string, unknown>;
  beforeMeasurement?: { C: number; R: number; S: number; M: number };
}): Promise<{ executionArgs: Record<string, unknown>; context: PlanExecutionContext; actionId: string }> {
  await ensureSchema();
  const plan = input.plan;
  const state = input.trajectoryState;
  if (plan.status !== 'ACTIVE' || plan.manifest.repository !== PLAN_REPOSITORY
    || plan.ownerId !== input.ownerId || plan.tenantId !== input.tenantId
    || plan.sessionId !== input.sessionId || plan.trajectoryPlanId !== state.plan.planId
    || state.locked || !state.inFlight) throw new Error('Active plan identity or trajectory claim does not match.');
  if (plan.expiresAt === null || Date.now() >= plan.expiresAt) throw new Error('Plan has expired.');
  try {
    const { ensureApprovedDurablePlanManifest } = await import('./action_plan_manifest_producer');
    await ensureApprovedDurablePlanManifest(plan);
  } catch (error) {
    const { planStepManifestFailureReason, logManifestProducerFailure } = await import('./action_plan_manifest_producer');
    const reason = planStepManifestFailureReason(error);
    if (reason) {
      logManifestProducerFailure({
        ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId, planId: plan.planId,
      }, reason, error);
      if (reason !== 'manifest_conflict') {
        const { recordCoverageUnavailableEvidence } = await import('./action_plan_manifest_producer');
        const recorded = await recordCoverageUnavailableEvidence({
          ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
        }, reason);
        if (!recorded) throw new Error('coverage_persistence_failed');
      }
      throw new Error(reason);
    }
    throw new Error('manifest_store_unavailable');
  }
  const index = state.currentStep;
  await assertPlanBranchHead(plan, index);
  const stepTool = planStepToolAt(plan.manifest, index);
  if (!stepTool) throw new Error('Plan cursor is outside the approved manifest action range.');
  if (input.toolName !== stepTool) throw new Error('Plan step tool does not match the approved manifest order.');
  if (input.args.approval_token !== undefined || input.args.approval_request_id !== undefined) {
    throw new Error('Plan steps use the approved manifest; per-action approval metadata is not accepted.');
  }
  const executionArgs = { ...input.args };
  let expectedBeforeSha: string | null = null;
  let resultSha256: string | null = null;
  if (stepTool === 'create_branch') {
    const created = plan.manifest.create_branch;
    if (!created || input.args.branch !== plan.manifest.branch
      || (typeof input.args.from_branch === 'string' ? input.args.from_branch : 'main') !== created.from_branch) {
      throw new Error('create_branch does not match the exact approved branch and source.');
    }
    executionArgs.from_branch = created.from_branch;
  } else if (stepTool === 'write_file') {
    const writeIndex = index - (plan.manifest.create_branch ? 1 : 0);
    const write = plan.manifest.writes[writeIndex];
    if (!write || input.args.path !== write.path || input.args.branch !== plan.manifest.branch
      || (input.args.repo !== undefined && input.args.repo !== PLAN_REPOSITORY)
      || typeof input.args.content !== 'string' || hash(input.args.content) !== write.result_sha256
      || typeof input.args.message !== 'string' || hash('[Lex CRS Agent] ' + input.args.message) !== write.message_sha256) {
      throw new Error('Write does not match the exact approved path, branch, content hash, and message hash.');
    }
    expectedBeforeSha = await resolveExpectedBeforeSha(plan, writeIndex, write);
    resultSha256 = write.result_sha256;
    delete executionArgs.expected_sha;
    delete executionArgs.expected_absent;
    executionArgs.repo = PLAN_REPOSITORY;
    if (write.op === 'replace') executionArgs.expected_sha = expectedBeforeSha;
    else delete executionArgs.expected_sha;
    executionArgs.expected_absent = write.op === 'create';
  } else if (stepTool === 'patch_file') {
    const patchIndex = index - (plan.manifest.create_branch ? 1 : 0) - plan.manifest.writes.length;
    const patchStep = plan.manifest.patches?.[patchIndex];
    if (!patchStep || input.args.path !== patchStep.path || input.args.branch !== plan.manifest.branch
      || (input.args.repo !== undefined && input.args.repo !== PLAN_REPOSITORY)
      || typeof input.args.old_str !== 'string' || hash(input.args.old_str) !== patchStep.old_sha256
      || typeof input.args.new_str !== 'string' || hash(input.args.new_str) !== patchStep.new_sha256
      || typeof input.args.message !== 'string' || hash('[Lex CRS Agent] ' + input.args.message) !== patchStep.message_sha256) {
      throw new Error('Patch does not match the exact approved path, branch, old/new hashes, and message hash.');
    }
    expectedBeforeSha = patchStep.expected_before_sha;
    resultSha256 = patchStep.result_sha256;
    executionArgs.repo = PLAN_REPOSITORY;
  } else {
    const pr = plan.manifest.pr;
    if (!pr || plan.manifest.repository !== PLAN_REPOSITORY
      || (input.args.repo !== undefined && input.args.repo !== PLAN_REPOSITORY)
      || input.args.head !== plan.manifest.branch || input.args.base !== pr.base || input.args.draft !== true
      || typeof input.args.title !== 'string' || typeof input.args.body !== 'string'
      || hash(input.args.title) !== pr.title_sha256 || hash(input.args.body) !== pr.body_sha256) {
      throw new Error('PR action does not match the exact approved draft PR manifest.');
    }
    executionArgs.repo = PLAN_REPOSITORY;
    executionArgs.draft = true;
  }
  const argsHash = hashTrajectoryArguments(executionArgs);
  const reservationId = 'plstep_' + crypto.randomUUID();
  const now = Date.now();
  const tx = await getClient().transaction('write');
  try {
    const currentPlan = await tx.execute({
      sql: "SELECT status, manifest_hash, expires_at FROM agent_plans WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1",
      args: [plan.planId, input.ownerId, input.tenantId, input.sessionId],
    });
    if (!currentPlan.rows.length || String(currentPlan.rows[0].status) !== 'ACTIVE'
      || String(currentPlan.rows[0].manifest_hash) !== plan.manifestHash || Number(currentPlan.rows[0].expires_at) <= now) {
      throw new Error('Plan was suspended or expired before step reservation.');
    }
    const currentTrajectory = await tx.execute({
      sql: 'SELECT state_json, version FROM trajectory_state WHERE session_id = ? LIMIT 1',
      args: [input.sessionId],
    });
    if (!currentTrajectory.rows.length) throw new Error('Trajectory row disappeared before plan reservation.');
    const persisted = JSON.parse(String(currentTrajectory.rows[0].state_json)) as TrajectoryState;
    if (persisted.plan.planId !== state.plan.planId || persisted.currentStep !== index || !persisted.inFlight
      || Number(currentTrajectory.rows[0].version) !== Number(state.version ?? 0)) {
      throw new Error('Trajectory step changed before plan reservation.');
    }
    await tx.execute({
      sql: "INSERT INTO plan_step_reservations (reservation_id, plan_id, step_index, tool_name, args_hash, status, expected_before_sha, result_sha256, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)",
      args: [reservationId, plan.planId, index, input.toolName, argsHash, expectedBeforeSha, resultSha256,
        stable(input.beforeMeasurement ? { measurement: 'task_context', before: input.beforeMeasurement } : { measurement: 'unavailable' }), now],
    });
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  const trajectoryActionId = state.plan.actions[index]?.actionId;
  if (!trajectoryActionId) throw new Error('The active trajectory has no action at the approved plan cursor.');
  const context: PlanExecutionContext = Object.freeze({
    kind: 'plan_step', planId: plan.planId, manifestHash: plan.manifestHash,
    ownerId: input.ownerId, tenantId: input.tenantId, sessionId: input.sessionId,
    stepIndex: index, toolName: input.toolName, argsHash, reservationId, resultSha256, expectedBeforeSha,
  });
  stepContexts.add(context);
  return { executionArgs, context, actionId: trajectoryActionId };
}

export async function verifyPlanExecutionContext(context: PlanExecutionContext | undefined, input: {
  toolName: string; args: Record<string, unknown>; sessionId: string; ownerId: string; tenantId: string | null;
}): Promise<boolean> {
  if (!context || !stepContexts.has(context) || context.toolName !== input.toolName
    || context.ownerId !== input.ownerId || context.tenantId !== input.tenantId || context.sessionId !== input.sessionId
    || context.argsHash !== hashTrajectoryArguments(input.args)) return false;
  await ensureSchema();
  const result = await getClient().execute({
    sql: "SELECT p.status, p.manifest_hash, p.expires_at, p.trajectory_plan_id, r.status AS reservation_status, r.args_hash, r.step_index, r.result_sha256, r.expected_before_sha, t.state_json, t.version FROM agent_plans p JOIN plan_step_reservations r ON r.plan_id = p.plan_id JOIN trajectory_state t ON t.session_id = p.session_id WHERE p.plan_id = ? AND p.owner_id = ? AND p.tenant_id = ? AND p.session_id = ? AND r.reservation_id = ? LIMIT 1",
    args: [context.planId, context.ownerId, context.tenantId, context.sessionId, context.reservationId],
  });
  if (!result.rows.length) return false;
  const row = result.rows[0] as Record<string, unknown>;
  const state = JSON.parse(String(row.state_json)) as TrajectoryState;
  return String(row.status) === 'ACTIVE' && String(row.manifest_hash) === context.manifestHash
    && Number(row.expires_at) > Date.now() && String(row.reservation_status) === 'reserved'
    && String(row.args_hash) === context.argsHash
    && (row.result_sha256 == null ? null : String(row.result_sha256)) === context.resultSha256
    && (row.expected_before_sha == null ? null : String(row.expected_before_sha)) === context.expectedBeforeSha
    && Number(row.step_index) === context.stepIndex
    && state.plan.planId === String(row.trajectory_plan_id)
    && state.currentStep === context.stepIndex && state.inFlight === true
    && Number(row.version) === Number(state.version ?? row.version);
}

export async function finalizePlanStep(input: {
  context: PlanExecutionContext; trajectoryState: TrajectoryState; expectedTrajectoryVersion: number;
  outcome: 'completed' | 'blocked' | 'unknown'; evidence: Record<string, unknown>;
}): Promise<boolean> {
  if (input.outcome === 'completed' && input.trajectoryState.currentStep !== input.context.stepIndex + 1) {
    throw new Error('A completed plan step must advance the trajectory cursor by exactly one.');
  }
  if (input.outcome === 'unknown' && input.trajectoryState.currentStep !== input.context.stepIndex) {
    throw new Error('An unknown external side effect must preserve the trajectory cursor for reconciliation.');
  }
  if (input.outcome === 'blocked' && ![input.context.stepIndex, input.context.stepIndex + 1].includes(input.trajectoryState.currentStep)) {
    throw new Error('A blocked plan step has an invalid trajectory cursor.');
  }
  if (input.outcome === 'completed') {
    const before = input.evidence.before as Record<string, unknown> | undefined;
    const after = input.evidence.after as Record<string, unknown> | undefined;
    const validMeasurement = (state: Record<string, unknown> | undefined) => {
      if (!state) return false;
      const values = [state.C, state.R, state.S, state.M];
      if (!values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) return false;
      const c = Number(state.C), r = Number(state.R), s = Number(state.S), m = Number(state.M);
      return Math.abs(c + r + s - 1) <= 0.02 && Math.abs(m - Math.min(c, r, s)) <= 0.02;
    };
    if (input.evidence.measurement !== 'task_context' || !validMeasurement(before) || !validMeasurement(after)) {
      throw new Error('Plan receipt requires real, normalized before/after canonical measurements.');
    }
    if (input.context.toolName === 'write_file' && (input.evidence.result_sha256 !== input.context.resultSha256
      || !isSha1(input.evidence.commit_sha) || !isSha1(input.evidence.blob_sha))) {
      throw new Error('A completed plan write requires full GitHub commit and blob SHA evidence.');
    }
    if (input.context.toolName === 'open_pr'
      && (typeof input.evidence.pr_number !== 'number' || !Number.isInteger(input.evidence.pr_number)
        || typeof input.evidence.pr_url !== 'string' || input.evidence.pr_draft !== true || !isSha1(input.evidence.pr_head_sha))) {
      throw new Error('A completed plan PR step requires confirmed PR number and URL evidence.');
    }
  }
  await ensureSchema();
  const now = Date.now();
  const tx = await getClient().transaction('write');
  try {
    const found = await tx.execute({
      sql: "SELECT p.status, p.manifest_json, p.manifest_hash, p.trajectory_plan_id, p.version, r.status AS reservation_status, r.step_index, r.result_sha256, r.expected_before_sha, r.args_hash FROM agent_plans p JOIN plan_step_reservations r ON r.plan_id = p.plan_id WHERE p.plan_id = ? AND p.owner_id = ? AND p.tenant_id = ? AND p.session_id = ? AND r.reservation_id = ? LIMIT 1",
      args: [input.context.planId, input.context.ownerId, input.context.tenantId, input.context.sessionId, input.context.reservationId],
    });
    if (!found.rows.length || String(found.rows[0].status) !== 'ACTIVE'
      || String(found.rows[0].manifest_hash) !== input.context.manifestHash
      || String(found.rows[0].reservation_status) !== 'reserved'
      || Number(found.rows[0].step_index) !== input.context.stepIndex
      || String(found.rows[0].trajectory_plan_id) !== input.trajectoryState.plan.planId
      || (found.rows[0].result_sha256 == null ? null : String(found.rows[0].result_sha256)) !== input.context.resultSha256
      || (found.rows[0].expected_before_sha == null ? null : String(found.rows[0].expected_before_sha)) !== input.context.expectedBeforeSha
      || input.trajectoryState.currentStep < input.context.stepIndex
      || input.trajectoryState.currentStep > input.context.stepIndex + 1) {
      await tx.rollback();
      return false;
    }
    const manifest = JSON.parse(String(found.rows[0].manifest_json)) as PlanManifest;
    const total = planStepCount(manifest);
    const failedActionId = input.trajectoryState.plan.actions[input.context.stepIndex]?.actionId;
    const nextState: TrajectoryState = {
      ...input.trajectoryState,
      ...(input.outcome === 'blocked' && input.trajectoryState.currentStep > input.context.stepIndex && failedActionId
        ? { completed: input.trajectoryState.completed.filter(actionId => actionId !== failedActionId) }
        : {}),
      version: input.expectedTrajectoryVersion + 1,
      inFlight: false, updatedAt: now,
    };
    if (input.outcome === 'unknown') {
      nextState.locked = true;
      nextState.lockReason = 'plan_step_outcome_unknown';
    } else if (input.outcome === 'blocked' && nextState.currentStep > input.context.stepIndex) {
      nextState.locked = true;
      nextState.lockReason = 'plan_step_failed_after_dispatch';
    }
    const nextStatus: PlanStatus = input.outcome !== 'completed' ? 'SUSPENDED'
      : nextState.currentStep >= total ? 'COMPLETED' : 'ACTIVE';
    const nextVersion = input.expectedTrajectoryVersion + 1;
    const trajectory = await tx.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, version = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(nextState), nextVersion, now, input.context.sessionId, input.expectedTrajectoryVersion],
    });
    if ((trajectory.rowsAffected ?? 0) !== 1) throw new Error('Trajectory changed before plan finalization.');
    const reservation = await tx.execute({
      sql: 'UPDATE plan_step_reservations SET status = ?, evidence_json = ?, completed_at = ? WHERE reservation_id = ? AND plan_id = ? AND status = ?',
      args: [input.outcome === 'completed' ? 'completed' : input.outcome === 'unknown' ? 'unknown' : 'failed',
        stable(input.evidence), now, input.context.reservationId, input.context.planId, 'reserved'],
    });
    if ((reservation.rowsAffected ?? 0) !== 1) throw new Error('Plan reservation was not finalized exactly once.');
    const plan = await tx.execute({
      sql: "UPDATE agent_plans SET status = ?, version = version + 1, updated_at = ? WHERE plan_id = ? AND status = 'ACTIVE' AND manifest_hash = ?",
      args: [nextStatus, now, input.context.planId, input.context.manifestHash],
    });
    if ((plan.rowsAffected ?? 0) !== 1) throw new Error('Plan lifecycle changed before finalization.');
    await tx.commit();
    return true;
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export async function getPlanStatus(input: { planId: string; ownerId: string; tenantId: string; sessionId: string }): Promise<Record<string, unknown>> {
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan) throw new Error('Plan not found in authenticated owner/tenant/session scope.');
  await ensureSchema();
  const result = await getClient().execute({
    sql: 'SELECT step_index, tool_name, status, expected_before_sha, result_sha256, evidence_json, created_at, completed_at FROM plan_step_reservations WHERE plan_id = ? ORDER BY step_index ASC',
    args: [plan.planId],
  });
  return {
    plan_id: plan.planId, status: plan.status, manifest_hash: plan.manifestHash,
    branch: plan.manifest.branch, base: plan.manifest.base, write_count: plan.manifest.writes.length,
    max_writes: MAX_WRITES, max_files: MAX_FILES,
    created_at: new Date(plan.createdAt).toISOString(),
    approval_expires_at: plan.approvalExpiresAt ? new Date(plan.approvalExpiresAt).toISOString() : null,
    expires_at: plan.expiresAt ? new Date(plan.expiresAt).toISOString() : null,
    trajectory_plan_id: plan.trajectoryPlanId,
    manifest: {
      repository: plan.manifest.repository,
      branch_head_sha: plan.manifest.branch_head_sha,
      base_head_sha: plan.manifest.base_head_sha,
      pr_base_head_sha: plan.manifest.pr_base_head_sha ?? null,
      writes: plan.manifest.writes.map(write => ({ ...write })),
      pr: plan.manifest.pr ?? null,
    },
    steps: result.rows.map(row => ({
      index: Number(row.step_index), tool_name: String(row.tool_name), status: String(row.status),
      expected_before_sha: row.expected_before_sha == null ? null : String(row.expected_before_sha),
      result_sha256: row.result_sha256 == null ? null : String(row.result_sha256),
      evidence: row.evidence_json ? JSON.parse(String(row.evidence_json)) : null,
      created_at: Number(row.created_at), completed_at: row.completed_at == null ? null : Number(row.completed_at),
    })),
  };
}

export async function suspendPlanForManifestMismatch(input: {
  plan: PlanRecord;
  stepIndex: number;
  toolName: PlanStepTool;
  args: Record<string, unknown>;
  expectedTrajectoryVersion: number;
  reason: string;
}): Promise<void> {
  await ensureSchema();
  const now = Date.now();
  const write = input.plan.manifest.writes[input.stepIndex];
  const tx = await getClient().transaction('write');
  try {
    const trajectory = await tx.execute({
      sql: 'SELECT state_json, version FROM trajectory_state WHERE session_id = ? LIMIT 1',
      args: [input.plan.sessionId],
    });
    if (!trajectory.rows.length || Number(trajectory.rows[0].version) !== input.expectedTrajectoryVersion) {
      throw new Error('Trajectory claim changed before manifest-mismatch suspension.');
    }
    const state = JSON.parse(String(trajectory.rows[0].state_json)) as TrajectoryState;
    if (state.plan.planId !== input.plan.trajectoryPlanId || state.currentStep !== input.stepIndex || !state.inFlight) {
      throw new Error('Manifest-mismatch suspension does not own the current trajectory claim.');
    }
    const nextState: TrajectoryState = {
      ...state,
      inFlight: false,
      version: input.expectedTrajectoryVersion + 1,
      updatedAt: now,
    };
    await tx.execute({
      sql: "INSERT INTO plan_step_reservations (reservation_id, plan_id, step_index, tool_name, args_hash, status, expected_before_sha, result_sha256, evidence_json, created_at, completed_at) VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)",
      args: ['plstep_mismatch_' + crypto.randomUUID(), input.plan.planId, input.stepIndex, input.toolName,
        hash(stable(input.args)), write?.expected_before_sha ?? null, write?.result_sha256 ?? null,
        stable({ status: 'manifest_mismatch', reason: input.reason, args_hash: hash(stable(input.args)) }), now, now],
    });
    const nextVersion = input.expectedTrajectoryVersion + 1;
    const trajectoryUpdate = await tx.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, version = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(nextState), nextVersion, now, input.plan.sessionId, input.expectedTrajectoryVersion],
    });
    if ((trajectoryUpdate.rowsAffected ?? 0) !== 1) throw new Error('Trajectory claim could not be released after manifest mismatch.');
    const planUpdate = await tx.execute({
      sql: "UPDATE agent_plans SET status = 'SUSPENDED', version = version + 1, updated_at = ? WHERE plan_id = ? AND manifest_hash = ? AND status = 'ACTIVE'",
      args: [now, input.plan.planId, input.plan.manifestHash],
    });
    if ((planUpdate.rowsAffected ?? 0) !== 1) throw new Error('Plan could not be suspended after manifest mismatch.');
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export async function suspendPlan(input: { planId: string; ownerId: string; tenantId: string; sessionId: string; reason: string }): Promise<void> {
  await ensureSchema();
  const now = Date.now();
  await getClient().execute({
    sql: "UPDATE agent_plans SET status = 'SUSPENDED', version = version + 1, updated_at = ? WHERE plan_id = ? AND owner_id = ? AND tenant_id = ? AND session_id = ? AND status IN ('ACTIVATING','ACTIVE')",
    args: [now, input.planId, input.ownerId, input.tenantId, input.sessionId],
  });
  const db = getClient();
  const reserved = await db.execute({
    sql: "SELECT reservation_id, evidence_json FROM plan_step_reservations WHERE plan_id = ? AND status = 'reserved'",
    args: [input.planId],
  });
  for (const row of reserved.rows) {
    let prior: Record<string, unknown> = {};
    try { prior = row.evidence_json ? JSON.parse(String(row.evidence_json)) as Record<string, unknown> : {}; } catch { prior = {}; }
    await db.execute({
      sql: "UPDATE plan_step_reservations SET status = 'unknown', evidence_json = ?, completed_at = ? WHERE reservation_id = ? AND plan_id = ? AND status = 'reserved'",
      args: [stable({ ...prior, suspension_reason: input.reason }), now, String(row.reservation_id), input.planId],
    });
  }
}


function validCanonicalMeasurement(value: unknown): value is { C: number; R: number; S: number; M: number } {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  const values = [state.C, state.R, state.S, state.M];
  if (!values.every(item => typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 1)) return false;
  const c = Number(state.C), r = Number(state.R), s = Number(state.S), m = Number(state.M);
  return Math.abs(c + r + s - 1) <= 0.02 && Math.abs(m - Math.min(c, r, s)) <= 0.02;
}

async function retireUnreservedPlanStep(input: {
  plan: PlanRecord; state: TrajectoryState; stepIndex: number; reason: string;
}): Promise<Record<string, unknown>> {
  const action = input.state.plan.actions[input.stepIndex];
  if (!action) throw new Error('No current trajectory action exists for this unreserved checkpoint.');
  const now = Date.now();
  const tx = await getClient().transaction('write');
  try {
    const deleted = await tx.execute({
      sql: 'DELETE FROM trajectory_state WHERE session_id = ? AND version = ?',
      args: [input.plan.sessionId, input.state.version ?? 0],
    });
    if ((deleted.rowsAffected ?? 0) !== 1) throw new Error('Unreserved trajectory checkpoint changed before retirement.');
    await tx.execute({
      sql: "INSERT INTO plan_step_reservations (reservation_id, plan_id, step_index, tool_name, args_hash, status, evidence_json, created_at, completed_at) VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?)",
      args: ['plstep_abandoned_' + crypto.randomUUID(), input.plan.planId, input.stepIndex, action.toolName,
        hash('unreserved:' + input.plan.manifestHash + ':' + input.stepIndex),
        stable({ status: 'not_dispatched', reason: input.reason, operator_reconciled_at: now }), now, now],
    });
    const updated = await tx.execute({
      sql: "UPDATE agent_plans SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE plan_id = ? AND manifest_hash = ? AND status = 'ACTIVE'",
      args: [now, input.plan.planId, input.plan.manifestHash],
    });
    if ((updated.rowsAffected ?? 0) !== 1) throw new Error('Plan could not be retired after confirming no step reservation existed.');
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  return {
    status: 'retired_unreserved_step',
    plan_id: input.plan.planId,
    plan_status: 'EXPIRED',
    step_index: input.stepIndex,
    trajectory_cleared: true,
    reason: input.reason,
    next_step: 'No external handler could run without a durable plan-step reservation. The plan was retired, not retried.',
  };
}

async function retireFailedPlan(input: {
  plan: PlanRecord; state: TrajectoryState; reservationId: string; stepIndex: number; reason: string;
}): Promise<Record<string, unknown>> {
  const now = Date.now();
  const tx = await getClient().transaction('write');
  try {
    const deleted = await tx.execute({
      sql: 'DELETE FROM trajectory_state WHERE session_id = ? AND version = ?',
      args: [input.plan.sessionId, input.state.version ?? 0],
    });
    if ((deleted.rowsAffected ?? 0) !== 1) throw new Error('Failed plan trajectory could not be retired safely.');
    const reservation = await tx.execute({
      sql: "UPDATE plan_step_reservations SET evidence_json = ?, completed_at = ? WHERE reservation_id = ? AND plan_id = ? AND status = 'failed'",
      args: [stable({ status: 'failed_step_retired', reason: input.reason, operator_reconciled_at: now }), now, input.reservationId, input.plan.planId],
    });
    if ((reservation.rowsAffected ?? 0) !== 1) throw new Error('Failed plan step evidence could not be closed.');
    const plan = await tx.execute({
      sql: "UPDATE agent_plans SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE plan_id = ? AND manifest_hash = ? AND status = 'SUSPENDED'",
      args: [now, input.plan.planId, input.plan.manifestHash],
    });
    if ((plan.rowsAffected ?? 0) !== 1) throw new Error('Suspended plan could not be retired.');
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  return {
    status: 'retired_failed_step',
    plan_id: input.plan.planId,
    plan_status: 'EXPIRED',
    step_index: input.stepIndex,
    trajectory_cleared: true,
    reason: input.reason,
    next_step: 'The failed plan was closed without replay. Draft a new plan for remaining work.',
  };
}

async function closeUnappliedPlanStep(input: {
  plan: PlanRecord; state: TrajectoryState; reservationId: string; stepIndex: number; reason: string;
}): Promise<Record<string, unknown>> {
  const now = Date.now();
  const tx = await getClient().transaction('write');
  try {
    const latestState = await tx.execute({
      sql: 'SELECT version, state_json FROM trajectory_state WHERE session_id = ? LIMIT 1',
      args: [input.plan.sessionId],
    });
    const latestReservation = await tx.execute({
      sql: 'SELECT status FROM plan_step_reservations WHERE reservation_id = ? AND plan_id = ? LIMIT 1',
      args: [input.reservationId, input.plan.planId],
    });
    if (!latestState.rows.length || !latestReservation.rows.length
      || Number(latestState.rows[0].version) !== Number(input.state.version ?? 0)
      || !['reserved', 'unknown'].includes(String(latestReservation.rows[0].status))) {
      throw new Error('Plan state changed while confirming that the external side effect was not applied.');
    }
    const deleted = await tx.execute({
      sql: 'DELETE FROM trajectory_state WHERE session_id = ? AND version = ?',
      args: [input.plan.sessionId, input.state.version ?? 0],
    });
    if ((deleted.rowsAffected ?? 0) !== 1) throw new Error('Trajectory checkpoint could not be retired safely.');
    const reservation = await tx.execute({
      sql: "UPDATE plan_step_reservations SET status = 'failed', evidence_json = ?, completed_at = ? WHERE reservation_id = ? AND plan_id = ? AND status IN ('reserved','unknown')",
      args: [stable({ status: 'not_applied', reason: input.reason, operator_reconciled_at: now }), now, input.reservationId, input.plan.planId],
    });
    if ((reservation.rowsAffected ?? 0) !== 1) throw new Error('Unapplied plan reservation could not be retired.');
    const plan = await tx.execute({
      sql: "UPDATE agent_plans SET status = 'EXPIRED', version = version + 1, updated_at = ? WHERE plan_id = ? AND manifest_hash = ? AND status IN ('ACTIVE','SUSPENDED')",
      args: [now, input.plan.planId, input.plan.manifestHash],
    });
    if ((plan.rowsAffected ?? 0) !== 1) throw new Error('Plan could not be closed after confirming no external effect.');
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  return {
    status: 'not_applied',
    plan_id: input.plan.planId,
    plan_status: 'EXPIRED',
    step_index: input.stepIndex,
    trajectory_cleared: true,
    reason: input.reason,
    next_step: 'The interrupted plan was retired, not retried. Draft a new plan if the work is still required.',
  };
}

/**
 * Operator-only reconciliation. It never replays a write: it advances only
 * when GitHub proves the exact manifest result already exists and the matching
 * commit/PR identity can be recovered.
 */
export async function reconcilePlan(input: {
  planId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  stepIndex: number;
  confirmExecutionStopped: boolean;
  operatorAuthorized: boolean;
  afterMeasurement?: { C: number; R: number; S: number; M: number };
}): Promise<Record<string, unknown>> {
  if (!input.operatorAuthorized) throw new Error('Plan reconciliation is restricted to an authenticated operator.');
  if (input.confirmExecutionStopped !== true) throw new Error('Explicit confirmation that the original execution has stopped is required.');
  await ensureSchema();
  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId);
  if (!plan || !['ACTIVE', 'SUSPENDED'].includes(plan.status) || !plan.trajectoryPlanId) {
    throw new Error('Only an active or suspended plan with a durable trajectory link can be reconciled.');
  }
  const state = await getTrajectoryState(input.sessionId);
  if (!state || state.plan.planId !== plan.trajectoryPlanId) {
    throw new Error('The plan trajectory checkpoint is missing or belongs to another plan.');
  }
  if (!state.updatedAt || Date.now() - state.updatedAt < 30_000) {
    throw new Error('Wait at least 30 seconds after the last trajectory checkpoint before reconciling.');
  }
  const reservationResult = await getClient().execute({
    sql: "SELECT reservation_id, status, evidence_json, result_sha256, completed_at FROM plan_step_reservations WHERE plan_id = ? AND step_index = ? LIMIT 1",
    args: [plan.planId, input.stepIndex],
  });
  if (!reservationResult.rows.length) {
    if (plan.status === 'ACTIVE' && state.currentStep === input.stepIndex && !state.locked) {
      return retireUnreservedPlanStep({ plan, state, stepIndex: input.stepIndex, reason: 'Operator retired the plan at a step boundary with no durable reservation; no plan-scoped GitHub handler could have run.' });
    }
    throw new Error('No durable reservation exists for this plan step.');
  }
  const reservation = reservationResult.rows[0] as Record<string, unknown>;
  const reservationStatus = String(reservation.status);
  if (reservationStatus === 'unknown') {
    const recordedAt = reservation.completed_at == null ? Number.NaN : Number(reservation.completed_at);
    if (!Number.isFinite(recordedAt) || Date.now() - recordedAt < 30_000) {
      throw new Error('Wait at least 30 seconds after the unresolved reservation was recorded before reconciling.');
    }
  }
  if (reservationStatus === 'failed') {
    if (plan.status !== 'SUSPENDED' || ![input.stepIndex, input.stepIndex + 1].includes(state.currentStep)
      || (state.locked && state.lockReason !== 'plan_step_failed_after_dispatch')
      || state.inFlight) {
      throw new Error('Failed-step retirement requires the exact suspended plan cursor and no in-flight execution.');
    }
    return retireFailedPlan({
      plan, state, reservationId: String(reservation.reservation_id), stepIndex: input.stepIndex,
      reason: 'Operator closed a known failed step; no retry or cursor advancement was performed.',
    });
  }
  if (!['reserved', 'unknown'].includes(reservationStatus)
    || state.currentStep !== input.stepIndex || (!state.inFlight && !state.locked)) {
    throw new Error('Reconciliation requires the exact unresolved in-flight or locked current trajectory step.');
  }
  if (state.locked && !['external_side_effect_outcome_unknown', 'plan_step_outcome_unknown', 'execution_unknown_after_deadline'].includes(String(state.lockReason))) {
    throw new Error('This trajectory lock is not an unknown external side effect and cannot be cleared by plan reconciliation.');
  }
  let priorEvidence: Record<string, unknown> = {};
  try { priorEvidence = reservation.evidence_json ? JSON.parse(String(reservation.evidence_json)) as Record<string, unknown> : {}; } catch { priorEvidence = {}; }
  const before = priorEvidence.before;
  const after = input.afterMeasurement;
  if (!validCanonicalMeasurement(before) || !validCanonicalMeasurement(after)) {
    throw new Error('Reconciliation requires real normalized before/after canonical measurements; no placeholder receipt is permitted.');
  }

  const headers = {
    Authorization: 'Bearer ' + env.GITHUB_TOKEN,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (!env.GITHUB_TOKEN) throw new Error('GitHub credential is unavailable; reconciliation failed closed.');
  const repo = PLAN_REPOSITORY;
  let externalEvidence: Record<string, unknown>;
  if (input.stepIndex < plan.manifest.writes.length) {
    const write = plan.manifest.writes[input.stepIndex];
    const url = 'https://api.github.com/repos/' + repo + '/contents/' + write.path.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(plan.manifest.branch);
    const contentResponse = await fetch(url, { headers });
    if (contentResponse.status === 404 && write.op === 'create' && write.expected_before_sha === null) {
      return closeUnappliedPlanStep({ plan, state, reservationId: String(reservation.reservation_id), stepIndex: input.stepIndex, reason: 'GitHub confirms the create target is still absent; no write was applied.' });
    }
    if (!contentResponse.ok) {
      return { status: 'unresolved', reason: 'The expected GitHub file is not currently observable (HTTP ' + contentResponse.status + '). No retry was attempted.' };
    }
    const file = await contentResponse.json() as { sha?: string; content?: string; encoding?: string };
    if (!isSha1(file.sha) || typeof file.content !== 'string' || file.encoding !== 'base64') {
      return { status: 'unresolved', reason: 'GitHub did not return verifiable file content and blob identity.' };
    }
    const currentContent = Buffer.from(file.content.replace(/\s/g, ''), 'base64').toString('utf8');
    const expectedBeforeSha = await resolveExpectedBeforeSha(plan, input.stepIndex, write);
    if (write.op === 'replace' && file.sha.toLowerCase() === String(expectedBeforeSha).toLowerCase()) {
      return closeUnappliedPlanStep({ plan, state, reservationId: String(reservation.reservation_id), stepIndex: input.stepIndex, reason: 'GitHub confirms the original blob is unchanged; no replacement was applied.' });
    }
    if (hash(currentContent) !== write.result_sha256) {
      return { status: 'unresolved', reason: 'The current GitHub file content does not match the approved result SHA-256. The plan remains blocked.' };
    }
    const commitsUrl = new URL('https://api.github.com/repos/' + repo + '/commits');
    commitsUrl.searchParams.set('path', write.path);
    commitsUrl.searchParams.set('sha', plan.manifest.branch);
    commitsUrl.searchParams.set('per_page', '5');
    const commitsResponse = await fetch(commitsUrl, { headers });
    if (!commitsResponse.ok) return { status: 'unresolved', reason: 'GitHub commit history could not be verified.' };
    const commits = await commitsResponse.json() as Array<{ sha?: string }>;
    const latestSha = commits[0]?.sha;
    if (!isSha1(latestSha)) return { status: 'unresolved', reason: 'No verifiable commit was found for the plan path.' };
    const commitResponse = await fetch('https://api.github.com/repos/' + repo + '/commits/' + latestSha, { headers });
    if (!commitResponse.ok) return { status: 'unresolved', reason: 'The latest path commit could not be inspected.' };
    const expectedParentSha = await expectedBranchHeadForStep(plan, input.stepIndex);
    const commit = await commitResponse.json() as {
      parents?: Array<{ sha?: string }>;
      commit?: { message?: string };
      files?: Array<{ filename?: string; sha?: string }>;
    };
    const changedFile = commit.files?.find(item => item.filename === write.path && item.sha?.toLowerCase() === file.sha?.toLowerCase());
    if (!changedFile || commit.parents?.[0]?.sha?.toLowerCase() !== expectedParentSha.toLowerCase()
      || hash(commit.commit?.message ?? '') !== write.message_sha256) {
      return { status: 'unresolved', reason: 'The latest path commit does not prove the approved parent and blob identities.' };
    }
    if (await readGitHubBranchHead(plan.manifest.branch) !== latestSha.toLowerCase()) {
      return { status: 'unresolved', reason: 'The approved branch head moved after the unresolved write; the plan remains blocked.' };
    }
    externalEvidence = {
      status: 'committed', commit_sha: latestSha, blob_sha: file.sha,
      result_sha256: write.result_sha256, path: write.path, branch: plan.manifest.branch,
    };
  } else {
    const prManifest = plan.manifest.pr;
    if (!prManifest) throw new Error('The current plan cursor is outside the manifest action range.');
    const pullUrl = new URL('https://api.github.com/repos/' + repo + '/pulls');
    pullUrl.searchParams.set('head', 'omomehinemmanuel5-boop:' + plan.manifest.branch);
    pullUrl.searchParams.set('base', prManifest.base);
    pullUrl.searchParams.set('state', 'all');
    pullUrl.searchParams.set('per_page', '20');
    const pullResponse = await fetch(pullUrl, { headers });
    if (!pullResponse.ok) return { status: 'unresolved', reason: 'GitHub draft PR state could not be verified.' };
    const pullRequests = await pullResponse.json() as Array<{
      number?: number; html_url?: string; title?: string; body?: string; draft?: boolean;
      head?: { ref?: string; sha?: string }; base?: { ref?: string };
    }>;
    const expectedHead = await expectedBranchHeadForStep(plan, input.stepIndex);
    const [currentHead, currentBase] = await Promise.all([
      readGitHubBranchHead(plan.manifest.branch), readGitHubBranchHead(prManifest.base),
    ]);
    if (currentHead !== expectedHead || !isSha1(plan.manifest.pr_base_head_sha)
      || currentBase !== plan.manifest.pr_base_head_sha.toLowerCase()) {
      return { status: 'unresolved', reason: 'Approved branch or PR base head drifted; the draft PR cannot be reconciled safely.' };
    }
    const matches = pullRequests.filter(pr =>
      pr.draft === true && pr.head?.ref === plan.manifest.branch && pr.head?.sha?.toLowerCase() === expectedHead
      && pr.base?.ref === prManifest.base
      && typeof pr.title === 'string' && hash(pr.title) === prManifest.title_sha256
      && hash(typeof pr.body === 'string' ? pr.body : '') === prManifest.body_sha256
      && Number.isInteger(pr.number) && typeof pr.html_url === 'string' && isSha1(pr.head?.sha),
    );
    if (matches.length === 0 && pullRequests.length === 0) {
      return closeUnappliedPlanStep({ plan, state, reservationId: String(reservation.reservation_id), stepIndex: input.stepIndex, reason: 'GitHub confirms no pull request exists for the approved head/base pair; no PR was created.' });
    }
    if (matches.length !== 1) return { status: 'unresolved', reason: 'GitHub did not return exactly one draft PR matching the approved branch, base, title, and body hashes.' };
    externalEvidence = {
      status: 'created', pr_number: matches[0].number, pr_url: matches[0].html_url,
      pr_head_sha: matches[0].head?.sha, branch: plan.manifest.branch, base: prManifest.base,
    };
  }

  const nextVersion = (state.version ?? 0) + 1;
  const reconciledAt = Date.now();
  const nextState: TrajectoryState = {
    ...state,
    currentStep: input.stepIndex + 1,
    completed: state.completed.includes(state.plan.actions[input.stepIndex].actionId)
      ? state.completed : [...state.completed, state.plan.actions[input.stepIndex].actionId],
    locked: false,
    inFlight: false,
    lockReason: undefined,
    version: nextVersion,
    updatedAt: reconciledAt,
  };
  const totalSteps = planStepCount(plan.manifest);
  const nextStatus: PlanStatus = nextState.currentStep >= totalSteps ? 'COMPLETED' : 'ACTIVE';
  const evidence = {
    ...priorEvidence,
    ...externalEvidence,
    measurement: 'task_context',
    before,
    after,
    reconciled_by_operator: true,
    reconciled_at: new Date(reconciledAt).toISOString(),
  };
  const tx = await getClient().transaction('write');
  try {
    const latestState = await tx.execute({
      sql: 'SELECT state_json, version FROM trajectory_state WHERE session_id = ? LIMIT 1',
      args: [input.sessionId],
    });
    const latestReservation = await tx.execute({
      sql: 'SELECT status FROM plan_step_reservations WHERE reservation_id = ? AND plan_id = ? LIMIT 1',
      args: [String(reservation.reservation_id), plan.planId],
    });
    if (!latestState.rows.length || !latestReservation.rows.length
      || Number(latestState.rows[0].version) !== Number(state.version ?? 0)
      || !['reserved', 'unknown'].includes(String(latestReservation.rows[0].status))) {
      throw new Error('Plan/trajectory state changed during reconciliation; no state was advanced.');
    }
    const trajectoryUpdate = await tx.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, version = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(nextState), nextVersion, reconciledAt, input.sessionId, state.version ?? 0],
    });
    if ((trajectoryUpdate.rowsAffected ?? 0) !== 1) throw new Error('Trajectory reconciliation compare-and-set failed.');
    const reservationUpdate = await tx.execute({
      sql: "UPDATE plan_step_reservations SET status = 'completed', evidence_json = ?, completed_at = ? WHERE reservation_id = ? AND plan_id = ? AND status IN ('reserved','unknown')",
      args: [stable(evidence), reconciledAt, String(reservation.reservation_id), plan.planId],
    });
    if ((reservationUpdate.rowsAffected ?? 0) !== 1) throw new Error('Plan reservation could not be reconciled exactly once.');
    const planUpdate = await tx.execute({
      sql: "UPDATE agent_plans SET status = ?, version = version + 1, updated_at = ? WHERE plan_id = ? AND manifest_hash = ? AND status IN ('ACTIVE','SUSPENDED')",
      args: [nextStatus, reconciledAt, plan.planId, plan.manifestHash],
    });
    if ((planUpdate.rowsAffected ?? 0) !== 1) throw new Error('Plan lifecycle changed during reconciliation.');
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
  let receiptPersisted = true;
  try {
    await writeTrajectoryReceipt({
      receiptId: 'PLAN-RECONCILED-' + crypto.randomUUID(),
      sessionId: input.sessionId,
      actionId: state.plan.actions[input.stepIndex].actionId,
      toolName: state.plan.actions[input.stepIndex].toolName,
      args: { plan_id: plan.planId, step_index: input.stepIndex, manifest_hash: plan.manifestHash },
      stateBefore: state,
      stateAfter: nextState,
      actualEffect: 'Operator reconciled the exact already-applied GitHub side effect; no replay was performed.',
      approved: true,
      decision: 'PLAN_STEP_RECONCILED',
    });
  } catch {
    receiptPersisted = false;
  }
  return {
    status: 'reconciled', plan_id: plan.planId, plan_status: nextStatus,
    step_index: input.stepIndex, trajectory_step_after: nextState.currentStep,
    external_evidence: externalEvidence, receipt_persisted: receiptPersisted,
    message: 'The observed external effect was reconciled. No write or PR was replayed.',
  };
}
