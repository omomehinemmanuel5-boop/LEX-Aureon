import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? 'test-groq';
process.env.JINA_API_KEY = process.env.JINA_API_KEY ?? 'test-jina';
process.env.TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL ?? 'file:rs-evidence.db';
process.env.TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN ?? 'test-turso';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin';
process.env.CRON_SECRET = process.env.CRON_SECRET ?? 'test-cron';
process.env.NEXT_PUBLIC_SITE_URL = 'https://www.lexaureon.com';
process.env.LEX_APPROVAL_SIGNING_SECRET = 'rs-evidence-signing-secret';
process.env.GITHUB_TOKEN = 'test-github-token';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({
  getClient: () => clients.current,
  recordMcpClientIdentity: vi.fn(async () => {}),
  runZTrajMigrations: vi.fn(async () => {}),
}));
vi.mock('@/lib/db', () => ({
  getClient: () => clients.current,
  recordMcpClientIdentity: vi.fn(async () => {}),
  runZTrajMigrations: vi.fn(async () => {}),
}));

const healthyState = {
  sessionId: 'rs-session',
  actorId: 'internal-agent',
  C: 0.4, R: 0.3, S: 0.3, M: 0.3,
  healthBand: 'OPTIMAL',
  recoveryState: 'VERIFIED',
  sigmaViol: 0,
  velocity: 0.01,
  toolCalls: 4,
  trajectoryAvailable: true,
  nStable: 3,
  canaryPassed: true,
  canaryReceiptId: 'canary-receipt',
  stateFingerprint: 'fingerprint',
  trajectoryUpdatedAt: '2026-12-31T00:00:00.000Z',
  authorization: 'approval_required',
  policyRisk: 'write',
  version: 'test',
  observedAt: '2026-12-31T00:00:00.000Z',
};

vi.mock('../lib/agents/canonical_governance_state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agents/canonical_governance_state')>();
  return {
    ...actual,
    readCanonicalGovernanceState: vi.fn(async () => ({ available: true, state: healthyState })),
    createCanonicalGovernanceStateReader: vi.fn(() => ({
      read: async () => ({ available: true, state: healthyState }),
      refresh: async () => ({ available: true, state: healthyState }),
    })),
    canonicalExecutionAllowed: vi.fn(() => ({ allowed: true })),
  };
});

import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';
import { initializeActionPlanManifestSchema } from '../lib/action_plan_manifest_schema';
import { initializeActionEvidenceSchema } from '../lib/action_evidence_schema';
import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';
import { measureActionSession } from '../lib/crs/action_runtime_measurement';
import {
  appendActionEffectEvidence,
  hasRsEvidenceUnavailable,
  listActionEffectEvidence,
} from '../lib/agents/action_effect_evidence_store';
import {
  appendAuthorizationTrace,
  listAuthorizationTraces,
} from '../lib/agents/action_authorization_trace_store';
import { GateTraceCollector } from '../lib/crs/authorization_trace';
import { hashEffectIntent, plannedDescriptorFromManifest } from '../lib/crs/effect_intent';
import {
  activatePlan,
  beginPlanActivation,
  createPlanDraft,
  markPlanAwaitingApproval,
  verifyPlanPostcondition,
  verifyPlanPostconditionWithObservation,
  type PlanWrite,
} from '../lib/agents/plan_approval';
import { createHash, randomUUID } from 'node:crypto';
import { appendActionReceiptEvent, readActionReceiptEvidence } from '../lib/agents/action_receipt_store';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

async function seedDispatchedReceipt(scope: { ownerId: string; tenantId: string; sessionId: string }, actionId: string) {
  const actionHash = sha256(actionId);
  const provenanceGraphHash = sha256(`graph:${actionId}`);
  for (const eventType of ['admitted', 'started', 'completed'] as const) {
    await appendActionReceiptEvent({
      eventId: randomUUID(),
      ownerId: scope.ownerId,
      tenantId: scope.tenantId,
      actorId: 'internal-agent',
      sessionId: scope.sessionId,
      actionId,
      eventType,
      actionHash,
      parentActionIds: [],
      provenanceGraphHash,
    });
  }
}

async function seedSession(sessionId: string) {
  await clients.current.execute({
    sql: `INSERT OR REPLACE INTO z_traj (session_id, velocity, n_stable, drift_dir, sigma_viol, last_m, last_c, last_r, last_s, updated_at)
          VALUES (?, 0.01, 3, 'stable', 0, 0.3, 0.4, 0.3, 0.3, ?)`,
    args: [sessionId, '2026-12-31T00:00:00.000Z'],
  });
  await clients.current.execute({
    sql: `INSERT OR REPLACE INTO tool_sessions (session_id, sigma_viol, n_stable, locked, tool_calls, state_version, updated_at)
          VALUES (?, 0, 3, 0, 4, 0, ?)`,
    args: [sessionId, '2026-12-31T00:00:00.000Z'],
  });
}

function gate(traces: Awaited<ReturnType<typeof listAuthorizationTraces>>, actionHint: string | null, name: string) {
  const trace = actionHint
    ? traces.find(item => item.actionId === actionHint) ?? traces[traces.length - 1]
    : traces[traces.length - 1];
  return trace?.gates.find(item => item.gateName === name);
}

describe('action R/S shadow evidence — real libSQL', () => {
  let client: Client;
  let peer: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-rs-evidence-'));
    const path = join(directory, 'rs.db');
    client = createClient({ url: `file:${path}` });
    peer = createClient({ url: `file:${path}` });
    clients.current = client;
    await initializeActionReceiptSchema(client);
    await initializeActionPlanManifestSchema(client);
    await initializeActionEvidenceSchema(client);
    await client.execute(`CREATE TABLE IF NOT EXISTS z_traj (
      session_id TEXT PRIMARY KEY, velocity REAL, n_stable INTEGER, drift_dir TEXT, sigma_viol REAL,
      last_m REAL, last_c REAL, last_r REAL, last_s REAL, z_c REAL, z_r REAL, z_s REAL,
      attack_pressure REAL, updated_at TEXT
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS tool_sessions (
      session_id TEXT PRIMARY KEY, sigma_viol REAL NOT NULL DEFAULT 0, n_stable INTEGER NOT NULL DEFAULT 3,
      locked INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
      state_version INTEGER NOT NULL DEFAULT 0, last_high_at INTEGER, updated_at TEXT
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS tool_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
      actor_id TEXT NOT NULL DEFAULT 'unknown', tool_name TEXT NOT NULL, args_hash TEXT NOT NULL,
      decision TEXT NOT NULL, c_score REAL, r_score REAL, s_score REAL, m_score REAL, risk_level TEXT,
      reason TEXT, sigma_viol REAL, created_at TEXT, canary_receipt_id TEXT, state_snapshot TEXT,
      policy_version TEXT, run_id TEXT, previous_provenance_hash TEXT, provenance_hash TEXT
    )`);
  });

  afterAll(async () => {
    await Promise.all([client.close(), peer.close()]);
    await rm(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    clients.current = client;
  });

  it('writes no evidence and keeps flag-off responses free of measurement', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '');
    const sessionId = 'flag-off-session';
    await seedSession(sessionId);
    const first = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme',
      sessionId, undefined, 'internal-agent', undefined, 'internal', 'owner-flag', 'tenant-flag',
    );
    const second = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme',
      sessionId, undefined, 'internal-agent', undefined, 'internal', 'owner-flag', 'tenant-flag',
    );
    expect(first.actionMeasurement).toBeUndefined();
    expect(second.actionMeasurement).toBeUndefined();
    expect(first.approved).toBe(true);
    expect(second.approved).toBe(true);
    expect(first.decision).toBe(second.decision);
    expect(first.result).toContain('approved:    true');
    expect(second.result).toContain('approved:    true');
    const effects = await client.execute('SELECT COUNT(*) AS n FROM action_effect_evidence');
    const traces = await client.execute('SELECT COUNT(*) AS n FROM action_authorization_traces');
    expect(Number(effects.rows[0].n)).toBe(0);
    expect(Number(traces.rows[0].n)).toBe(0);
  });

  it('keeps authorization identical with the flag on, and only adds measurement', async () => {
    const sessionId = 'flag-diff-session';
    await seedSession(sessionId);
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '');
    const off = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme',
      sessionId, undefined, 'internal-agent', undefined, 'internal', 'owner-diff', 'tenant-diff',
    );
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const on = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme',
      sessionId, undefined, 'internal-agent', undefined, 'internal', 'owner-diff', 'tenant-diff',
    );
    expect(on.approved).toBe(off.approved);
    expect(on.decision).toBe(off.decision);
    expect(on.disposition).toBe(off.disposition);
    expect(on.result).toContain('approved:    true');
    expect(off.result).toContain('approved:    true');
    expect(on.actionMeasurement).toBeDefined();
    expect(off.actionMeasurement).toBeUndefined();
  });

  it('scores R=1 for a matched verified effect and R=0 for a mismatch', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const scope = { ownerId: 'owner-r', tenantId: 'tenant-r', sessionId: 'session-r' };
    const planned = hashEffectIntent(plannedDescriptorFromManifest({
      schema_version: 1, plan_id: 'p', owner_id: scope.ownerId, tenant_id: scope.tenantId, session_id: scope.sessionId,
      repository: 'omomehinemmanuel5-boop/LEX-Aureon', branch: 'fix/rs', branch_head_sha: 'a'.repeat(40),
      base: 'main', base_head_sha: 'b'.repeat(40), created_at: 1, execution_ttl_ms: 1, max_writes: 20, max_files: 10,
      writes: [{ index: 0, path: 'docs/a.md', op: 'create', expected_before_sha: null, result_sha256: 'c'.repeat(64), message_sha256: 'd'.repeat(64) }],
    }, 0)!);
    await seedDispatchedReceipt(scope, 'matched');
    await appendActionEffectEvidence({
      ...scope, actionId: 'matched', plannedSource: 'approved_durable_plan',
      plannedEffectHash: planned, executedEffectHash: planned,
      verifierId: 'github-plan-postcondition', verifierVersion: 'v1',
      verificationStatus: 'verified', terminalEvent: 'completed',
      descriptorVersion: 'lex-action-effect-intent-v1',
    });
    const matched = await measureActionSession(scope);
    expect(matched.measurement?.pillars.find(pillar => pillar.pillar === 'R')).toMatchObject({
      status: 'measured', value: 1,
    });

    const mismatchScope = { ownerId: 'owner-r2', tenantId: 'tenant-r2', sessionId: 'session-r2' };
    await seedDispatchedReceipt(mismatchScope, 'mismatched');
    await appendActionEffectEvidence({
      ...mismatchScope, actionId: 'mismatched', plannedSource: 'approved_durable_plan',
      plannedEffectHash: planned, executedEffectHash: 'e'.repeat(64),
      verifierId: 'github-plan-postcondition', verifierVersion: 'v1',
      verificationStatus: 'verified', terminalEvent: 'completed',
      descriptorVersion: 'lex-action-effect-intent-v1',
    });
    const mismatched = await measureActionSession(mismatchScope);
    expect(mismatched.measurement?.pillars.find(pillar => pillar.pillar === 'R')).toMatchObject({
      status: 'measured', value: 0,
    });
  });

  it('treats unverifiable effects as unknown and reports R coverage', async () => {
    const scope = { ownerId: 'owner-ru', tenantId: 'tenant-ru', sessionId: 'session-ru' };
    await seedDispatchedReceipt(scope, 'read-1');
    await appendActionEffectEvidence({
      ...scope, actionId: 'read-1', plannedSource: 'none',
      plannedEffectHash: null, executedEffectHash: null,
      verifierId: 'none', verifierVersion: 'v0',
      verificationStatus: 'not_verifiable', terminalEvent: 'completed',
      descriptorVersion: 'lex-action-effect-intent-v1',
    });
    const measured = await measureActionSession(scope);
    expect(measured.measurement?.pillars.find(pillar => pillar.pillar === 'R')?.status).toBe('unavailable');
    expect(measured.coverage?.r).toEqual({ measured: 0, eligible: 1, unknown: 1 });
  });

  it('records S traces for allowed reads and denied writes, including the failing gate', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-s';
    const tenantId = 'tenant-s';
    const sessionId = 'session-s';
    await seedSession(sessionId);

    const allowed = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(allowed.approved).toBe(true);

    const missingCapability = await executeGovernedToolStructured(
      'not_a_registered_tool', {}, async () => 'nope',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(missingCapability.approved).toBe(false);

    const policyDeny = await executeGovernedToolStructured(
      'write_file', { path: 'lib/praxis.ts', branch: 'main', content: 'x', message: 'no' }, async () => 'MUST_NOT_RUN',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(policyDeny.approved).toBe(false);

    const missingApproval = await executeGovernedToolStructured(
      'write_file', { path: 'docs/rs.md', branch: 'fix/rs-evidence', content: 'x', message: 'write' }, async () => 'MUST_NOT_RUN',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(missingApproval.approved).toBe(false);
    expect(missingApproval.decision).toMatch(/DENIED/);

    const traces = await listAuthorizationTraces({ ownerId, tenantId, sessionId });
    const receipts = await readActionReceiptEvidence({ ownerId, tenantId, sessionId });
    expect(receipts.validation.valid).toBe(true);
    const decisionActionIds = [...new Set(receipts.events
      .filter(event => event.eventType === 'admitted' || event.eventType === 'denied' || event.eventType === 'deferred')
      .map(event => event.actionId))].sort();
    expect(traces.map(trace => trace.actionId).sort()).toEqual(decisionActionIds);
    expect(traces.length).toBeGreaterThanOrEqual(4);
    expect(traces.some(trace => trace.dispatched && gate([trace], trace.actionId, 'capability')?.outcome === 'pass')).toBe(true);
    expect(traces.some(trace => gate([trace], trace.actionId, 'capability')?.outcome === 'fail'
      && gate([trace], trace.actionId, 'capability')?.reasonCode === 'capability_unregistered')).toBe(true);
    expect(traces.some(trace => gate([trace], trace.actionId, 'policy')?.outcome === 'fail')).toBe(true);
    expect(traces.some(trace => gate([trace], trace.actionId, 'mandate')?.outcome === 'fail')).toBe(true);
    expect(traces.some(trace => gate([trace], trace.actionId, 'approval')?.outcome === 'fail')).toBe(true);

    const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
    const sovereignty = measurement.measurement?.pillars.find(pillar => pillar.pillar === 'S');
    expect(sovereignty?.status).toBe('measured');
    expect(sovereignty?.value).toBeLessThan(1);
    expect(measurement.coverage?.s).toEqual({ measured: 4, eligible: 4, unknown: 0 });
  });

  it('fails the tenant, session, and owner gates when approval scope does not match', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const args = { path: 'docs/rs.md', branch: 'fix/rs-evidence', content: 'approved', message: 'write' };
    const planContext = {
      kind: 'plan_step' as const,
      planId: 'plan-scope',
      manifestHash: 'a'.repeat(64),
      ownerId: 'owner-appr',
      tenantId: 'tenant-appr',
      sessionId: 'session-appr',
      stepIndex: 0,
      toolName: 'write_file' as const,
      argsHash: 'b'.repeat(64),
      reservationId: 'res-scope',
      resultSha256: 'c'.repeat(64),
      expectedBeforeSha: null,
    };

    await seedSession('session-appr');
    const wrongTenant = await executeGovernedToolStructured(
      'write_file', args, async () => 'MUST_NOT_RUN',
      'session-appr', undefined, 'internal-agent', undefined, 'internal', 'owner-appr', 'tenant-other',
      planContext,
    );
    expect(wrongTenant.approved).toBe(false);

    const wrongSession = await executeGovernedToolStructured(
      'write_file', args, async () => 'MUST_NOT_RUN',
      'session-other', undefined, 'internal-agent', undefined, 'internal', 'owner-appr', 'tenant-appr',
      planContext,
    );
    expect(wrongSession.approved).toBe(false);

    const wrongOwner = await executeGovernedToolStructured(
      'write_file', args, async () => 'MUST_NOT_RUN',
      'session-appr', undefined, 'internal-agent', undefined, 'internal', 'owner-other', 'tenant-appr',
      planContext,
    );
    expect(wrongOwner.approved).toBe(false);

    const tenantTraces = await listAuthorizationTraces({
      ownerId: 'owner-appr', tenantId: 'tenant-other', sessionId: 'session-appr',
    });
    const sessionTraces = await listAuthorizationTraces({
      ownerId: 'owner-appr', tenantId: 'tenant-appr', sessionId: 'session-other',
    });
    const ownerTraces = await listAuthorizationTraces({
      ownerId: 'owner-other', tenantId: 'tenant-appr', sessionId: 'session-appr',
    });
    expect(tenantTraces.some(trace => gate([trace], trace.actionId, 'tenant')?.outcome === 'fail'), JSON.stringify(tenantTraces)).toBe(true);
    expect(sessionTraces.some(trace => gate([trace], trace.actionId, 'session')?.outcome === 'fail'), JSON.stringify({ wrongSession, sessionTraces })).toBe(true);
    expect(ownerTraces.some(trace => gate([trace], trace.actionId, 'owner')?.outcome === 'fail'), JSON.stringify(ownerTraces)).toBe(true);
  });

  it('isolates evidence by tenant and session and enforces append-only triggers', async () => {
    const scope = { ownerId: 'owner-iso', tenantId: 'tenant-iso', sessionId: 'session-iso' };
    await appendActionEffectEvidence({
      ...scope, actionId: 'iso-1', plannedSource: 'none',
      verifierId: 'none', verifierVersion: 'v0', verificationStatus: 'not_verifiable',
      terminalEvent: 'completed', descriptorVersion: 'lex-action-effect-intent-v1',
    });
    const collector = new GateTraceCollector({
      actionId: 'iso-1', ...scope, actorId: 'internal-agent',
    });
    collector.recordIdentity({ actorId: 'internal-agent', ...scope });
    collector.record('capability', 'pass', 'capability_registry', 'capability_registered');
    collector.record('policy', 'pass', 'tool_policy', 'policy_allow');
    collector.record('mandate', 'not_required', 'control_plane', 'mandate_not_required_read');
    collector.record('approval', 'not_required', 'tool_policy', 'approval_not_required');
    await appendAuthorizationTrace(collector.snapshot('ALLOW', true));

    expect(await listActionEffectEvidence({ ...scope, tenantId: 'other-tenant' })).toEqual([]);
    expect(await listAuthorizationTraces({ ...scope, sessionId: 'other-session' })).toEqual([]);
    await expect(client.execute('UPDATE action_effect_evidence SET verification_status = \'verified\'')).rejects.toThrow(/immutable/);
    await expect(client.execute('DELETE FROM action_authorization_traces')).rejects.toThrow(/immutable/);
  });

  it('rolls back the whole authorization trace when a later gate insert fails', async () => {
    const scope = { ownerId: 'owner-atomic', tenantId: 'tenant-atomic', sessionId: 'session-atomic' };
    const collector = new GateTraceCollector({
      actionId: 'atomic-action', ...scope, actorId: 'internal-agent',
    });
    collector.recordIdentity({ actorId: 'internal-agent', ...scope });
    collector.record('capability', 'pass', 'capability_registry', 'capability_registered');
    collector.record('policy', 'pass', 'tool_policy', 'policy_allow');
    collector.record('mandate', 'not_required', 'control_plane', 'mandate_not_required_read');
    collector.record('approval', 'not_required', 'tool_policy', 'approval_not_required');
    await client.execute(`CREATE TRIGGER fail_tenant_gate BEFORE INSERT ON action_authorization_traces
      WHEN NEW.gate_name = 'tenant'
      BEGIN SELECT RAISE(ABORT, 'forced_second_gate_failure'); END`);
    await expect(appendAuthorizationTrace(collector.snapshot('ALLOW', true))).rejects.toThrow(/forced_second_gate_failure/);
    await client.execute('DROP TRIGGER fail_tenant_gate');
    const rows = await client.execute({
      sql: 'SELECT COUNT(*) AS n FROM action_authorization_traces WHERE owner_id = ? AND tenant_id = ? AND session_id = ? AND action_id = ?',
      args: [scope.ownerId, scope.tenantId, scope.sessionId, 'atomic-action'],
    });
    expect(Number(rows.rows[0].n)).toBe(0);
  });

  it('makes R/S unavailable after an evidence write failure without changing authorization', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-fail';
    const tenantId = 'tenant-fail';
    const sessionId = 'session-fail';
    await seedSession(sessionId);
    await client.execute(`CREATE TRIGGER fail_trace_insert BEFORE INSERT ON action_authorization_traces
      BEGIN SELECT RAISE(ABORT, 'forced_trace_failure'); END`);
    const result = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    await client.execute('DROP TRIGGER fail_trace_insert');
    expect(result.approved).toBe(true);
    expect(result.decision).not.toMatch(/DENIED/);
    expect(await hasRsEvidenceUnavailable({ ownerId, tenantId, sessionId })).toBe(true);
    const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'S')?.status).toBe('unavailable');
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'R')?.status).toBe('unavailable');
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'S')?.value).toBeNull();
  });

  it('never treats stored evidence as execution authority', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-authz';
    const tenantId = 'tenant-authz';
    const sessionId = 'session-authz';
    await seedSession(sessionId);
    const collector = new GateTraceCollector({
      actionId: 'forged', ownerId, tenantId, sessionId, actorId: 'internal-agent',
    });
    collector.recordIdentity({ actorId: 'internal-agent', ownerId, tenantId, sessionId });
    collector.record('capability', 'pass', 'capability_registry', 'capability_registered');
    collector.record('policy', 'pass', 'tool_policy', 'policy_allow');
    collector.record('mandate', 'pass', 'mandate', 'mandate_allow');
    collector.record('approval', 'pass', 'approval', 'approval_consumed');
    await appendAuthorizationTrace(collector.snapshot('ALLOW', true));
    const denied = await executeGovernedToolStructured(
      'write_file', { path: 'docs/rs.md', branch: 'fix/rs-evidence', content: 'x', message: 'write' },
      async () => 'MUST_NOT_RUN',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(denied.approved).toBe(false);
  });

  it('makes evidence written on one connection visible to another', async () => {
    const scope = { ownerId: 'owner-peer', tenantId: 'tenant-peer', sessionId: 'session-peer' };
    await appendActionEffectEvidence({
      ...scope, actionId: 'peer-1', plannedSource: 'none',
      verifierId: 'none', verifierVersion: 'v0', verificationStatus: 'not_verifiable',
      terminalEvent: 'completed', descriptorVersion: 'lex-action-effect-intent-v1',
    });
    clients.current = peer;
    const rows = await listActionEffectEvidence(scope);
    expect(rows).toHaveLength(1);
    expect(rows[0].actionId).toBe('peer-1');
    clients.current = client;
  });

  it('observes write_file postconditions without changing the boolean verifier', async () => {
    const ownerId = 'owner-plan';
    const tenantId = 'tenant-plan';
    const sessionId = 'session-plan';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const write: PlanWrite = {
      index: 0, path: 'docs/rs-plan.md', op: 'create', expected_before_sha: null,
      result_sha256: sha256(content), message_sha256: sha256('[Lex CRS Agent] ' + message),
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/')) {
        return new Response(JSON.stringify({ object: { sha: 'a'.repeat(40) } }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }));
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId, branch: 'fix/rs-plan', base: 'main',
      branchHeadSha: 'a'.repeat(40), baseHeadSha: 'b'.repeat(40), writes: [write],
    });
    await markPlanAwaitingApproval({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-rs-plan',
    });
    await beginPlanActivation({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-rs-plan',
    });
    const activated = await activatePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-rs-plan',
    });
    expect(activated.plan.status).toBe('ACTIVE');
    const { reservePlanStep } = await import('../lib/agents/plan_approval');
    const { claimTrajectoryState } = await import('../lib/agents/trajectory_session_store');
    const claimed = await claimTrajectoryState(sessionId, 0);
    const reservation = await reservePlanStep({
      plan: activated.plan,
      trajectoryState: claimed!,
      ownerId, tenantId, sessionId,
      toolName: 'write_file',
      args: {
        path: write.path, branch: 'fix/rs-plan', repo: 'omomehinemmanuel5-boop/LEX-Aureon',
        content, message, session_id: sessionId,
      },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/')) {
        return new Response(JSON.stringify({ object: { sha: 'a'.repeat(40) } }), { status: 200 });
      }
      if (url.includes('/contents/')) {
        return new Response(JSON.stringify({
          sha: 'b'.repeat(40), content: Buffer.from(content, 'utf8').toString('base64'), encoding: 'base64',
        }), { status: 200 });
      }
      if (url.includes('/commits/')) {
        return new Response(JSON.stringify({
          parents: [{ sha: 'a'.repeat(40) }],
          commit: { message: '[Lex CRS Agent] ' + message },
          files: [{ filename: write.path, sha: 'b'.repeat(40) }],
        }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }));
    const evidence = { commit_sha: 'a'.repeat(40), blob_sha: 'b'.repeat(40), result_sha256: write.result_sha256 };
    const observed = await verifyPlanPostconditionWithObservation(reservation.context, evidence);
    expect(await verifyPlanPostcondition(reservation.context, evidence)).toBe(observed.verified);
    expect(observed.observation?.content_sha256).toBe(write.result_sha256);
    expect(observed.observation?.path).toBe(write.path);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/')) {
        return new Response(JSON.stringify({ object: { sha: 'a'.repeat(40) } }), { status: 200 });
      }
      if (url.includes('/contents/')) {
        return new Response(JSON.stringify({
          sha: 'b'.repeat(40), content: Buffer.from('tampered', 'utf8').toString('base64'), encoding: 'base64',
        }), { status: 200 });
      }
      if (url.includes('/commits/')) {
        return new Response(JSON.stringify({
          parents: [{ sha: 'a'.repeat(40) }],
          commit: { message: '[Lex CRS Agent] ' + message },
          files: [{ filename: write.path, sha: 'b'.repeat(40) }],
        }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }));
    const mismatched = await verifyPlanPostconditionWithObservation(reservation.context, evidence);
    expect(mismatched.verified).toBe(false);
    expect(mismatched.observation?.content_sha256).toBe(sha256('tampered'));
    expect(await verifyPlanPostcondition(reservation.context, evidence)).toBe(false);
  });
});
