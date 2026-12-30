import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

process.env.MCP_OPERATOR_SECRET = 'plan-reachability-operator';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.NEXT_PUBLIC_SITE_URL = 'https://www.lexaureon.com';
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? 'test-groq';
process.env.JINA_API_KEY = process.env.JINA_API_KEY ?? 'test-jina';
process.env.TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL ?? 'file:plan-reachability.db';
process.env.TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN ?? 'test-turso';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin';
process.env.CRON_SECRET = process.env.CRON_SECRET ?? 'test-cron';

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

vi.mock('@/lib/rate_limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0, storageError: false })),
  checkRateLimitReserve: vi.fn(async () => ({ allowed: true, remaining: 24, retryAfter: 0, storageError: false })),
}));

const healthyState = {
  sessionId: 'plan-reach-session',
  actorId: 'operator',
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
  trajectoryUpdatedAt: '2026-12-30T00:00:00.000Z',
  authorization: 'approval_required',
  policyRisk: 'write',
  version: 'test',
  observedAt: '2026-12-30T00:00:00.000Z',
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

import { POST } from '../app/api/mcp/route';
import {
  activatePlan,
  beginPlanActivation,
  createPlanDraft,
  getPlan,
  markPlanAwaitingApproval,
  reservePlanStep,
  type PlanWrite,
} from '../lib/agents/plan_approval';
import { claimTrajectoryState, getTrajectoryState } from '../lib/agents/trajectory_session_store';
import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const branchHead = 'a'.repeat(40);
const baseHead = 'b'.repeat(40);

function request(body: Record<string, unknown>) {
  return new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lex-operator-secret': 'plan-reachability-operator',
    },
    body: JSON.stringify(body),
  });
}

async function parseToolResult(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json() as {
    result?: { content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  const text = body.result?.content?.[0]?.text;
  if (typeof text === 'string') {
    try { return JSON.parse(text) as Record<string, unknown>; } catch { return { text, error: body.error }; }
  }
  return { error: body.error, raw: body };
}

async function activateWritePlan(sessionId: string, content: string, message: string, ownerId = 'operator', tenantId = ownerId) {
  const write: PlanWrite = {
    index: 0,
    path: 'docs/plan-reachability.md',
    op: 'create',
    expected_before_sha: null,
    result_sha256: sha256(content),
    message_sha256: sha256('[Lex CRS Agent] ' + message),
  };
  const draft = await createPlanDraft({
    ownerId, tenantId, sessionId,
    branch: 'fix/plan-reachability',
    base: 'main',
    branchHeadSha: branchHead,
    baseHeadSha: baseHead,
    writes: [write],
  });
  await markPlanAwaitingApproval({
    planId: draft.planId, ownerId, tenantId, sessionId,
    manifestHash: draft.manifestHash, approvalRequestId: 'approval-' + sessionId,
  });
  await beginPlanActivation({
    planId: draft.planId, ownerId, tenantId, sessionId,
    manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
  });
  const activated = await activatePlan({
    planId: draft.planId, ownerId, tenantId, sessionId,
    manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
  });
  return { ownerId, tenantId, sessionId, write, draft, activated, content, message };
}

describe('durable plan-step reachability over MCP', () => {
  let client: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-plan-reachability-'));
    client = createClient({ url: `file:${join(directory, 'plan-reachability.db')}` });
    clients.current = client;
    await initializeActionReceiptSchema(client);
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
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      object: { sha: branchHead },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
  });

  it('lets an approved manifest-bound write_file reach reservePlanStep without per-action approval metadata', async () => {
    const sessionId = 'plan-reach-session';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const { write } = await activateWritePlan(sessionId, content, message);
    expect((await getTrajectoryState(sessionId))?.currentStep).toBe(0);

    const response = await POST(request({
      jsonrpc: '2.0',
      id: 'plan-step-without-approval',
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: write.path,
          branch: 'fix/plan-reachability',
          content,
          message,
          session_id: sessionId,
        },
      },
    }));
    const result = await parseToolResult(response);

    expect(result.status).not.toBe('approval_required');
    expect(result.decision).not.toBe('APPROVAL_REQUIRED');
    expect(JSON.stringify(result)).not.toMatch(/DENIED_PLAN_MANIFEST_BINDING/);
    expect(result.request_id).toBeUndefined();

    const pending = await client.execute({
      sql: "SELECT request_id FROM approval_requests WHERE session_id = ? AND tool_name = 'write_file'",
      args: [sessionId],
    }).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    expect(pending.rows).toHaveLength(0);

    const reservations = await client.execute({
      sql: 'SELECT reservation_id FROM plan_step_reservations WHERE step_index = 0',
    });
    expect(reservations.rows.length).toBeGreaterThan(0);
  });

  it('refuses a mismatched plan write, an expired plan, and an out-of-order step', async () => {
    const mismatch = await activateWritePlan('plan-mismatch-session', 'approved plan content', 'write approved plan content', 'owner-mismatch');
    const claimed = await claimTrajectoryState(mismatch.sessionId, 0);
    const active = await getPlan(mismatch.draft.planId, mismatch.ownerId, mismatch.tenantId, mismatch.sessionId);
    await expect(reservePlanStep({
      plan: active!,
      trajectoryState: claimed!,
      ownerId: mismatch.ownerId,
      tenantId: mismatch.tenantId,
      sessionId: mismatch.sessionId,
      toolName: 'write_file',
      args: {
        path: mismatch.write.path,
        branch: 'fix/plan-reachability',
        content: 'tampered content',
        message: mismatch.message,
        session_id: mismatch.sessionId,
      },
    })).rejects.toThrow(/exact approved path, branch, content hash/);

    const expired = await activateWritePlan('plan-expired-session', 'approved plan content', 'write approved plan content', 'owner-expired');
    const expiredPlan = await getPlan(expired.draft.planId, expired.ownerId, expired.tenantId, expired.sessionId);
    const expiredClaim = await claimTrajectoryState(expired.sessionId, 0);
    await expect(reservePlanStep({
      plan: { ...expiredPlan!, expiresAt: Date.now() - 1 },
      trajectoryState: expiredClaim!,
      ownerId: expired.ownerId,
      tenantId: expired.tenantId,
      sessionId: expired.sessionId,
      toolName: 'write_file',
      args: {
        path: expired.write.path,
        branch: 'fix/plan-reachability',
        content: expired.content,
        message: expired.message,
        session_id: expired.sessionId,
      },
    })).rejects.toThrow(/expired/i);

    const ordered = await activateWritePlan('plan-order-session', 'approved plan content', 'write approved plan content', 'owner-order');
    const orderClaim = await claimTrajectoryState(ordered.sessionId, 0);
    const orderPlan = await getPlan(ordered.draft.planId, ordered.ownerId, ordered.tenantId, ordered.sessionId);
    await expect(reservePlanStep({
      plan: orderPlan!,
      trajectoryState: { ...orderClaim!, currentStep: 1 },
      ownerId: ordered.ownerId,
      tenantId: ordered.tenantId,
      sessionId: ordered.sessionId,
      toolName: 'write_file',
      args: {
        path: ordered.write.path,
        branch: 'fix/plan-reachability',
        content: ordered.content,
        message: ordered.message,
        session_id: ordered.sessionId,
      },
    })).rejects.toThrow(/identity or trajectory claim|outside the approved|order|preceding plan action/i);
  });

  it('fails closed when a reachable plan step does not match the stored CRS manifest binding', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    });
    const sessionId = 'plan-binding-session';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const { write, draft, ownerId, tenantId } = await activateWritePlan(
      sessionId, content, message,
    );
    await client.execute({
      sql: `INSERT INTO z_traj (session_id, velocity, n_stable, drift_dir, sigma_viol, last_m, last_c, last_r, last_s, updated_at)
            VALUES (?, 0.01, 3, 'stable', 0, 0.3, 0.4, 0.3, 0.3, ?)`,
      args: [sessionId, '2026-12-30T00:00:00.000Z'],
    });
    await client.execute({
      sql: `INSERT INTO tool_sessions (session_id, sigma_viol, n_stable, locked, tool_calls, state_version, updated_at)
            VALUES (?, 0, 3, 0, 4, 0, ?)`,
      args: [sessionId, '2026-12-30T00:00:00.000Z'],
    });
    const args = {
      path: write.path,
      branch: 'fix/plan-reachability',
      content,
      message,
      session_id: sessionId,
    };
    const stored = await client.execute({
      sql: 'SELECT manifest_json FROM action_plan_manifests WHERE plan_id = ?',
      args: [draft.planId],
    });
    expect(stored.rows.length).toBe(1);
    const manifest = JSON.parse(String(stored.rows[0].manifest_json)) as {
      actions: Array<{ target?: string | null }>;
    };
    manifest.actions[0].target = 'docs/other.md';
    await client.execute('DROP TRIGGER action_plan_manifests_no_update');
    await client.execute({
      sql: 'UPDATE action_plan_manifests SET manifest_json = ? WHERE plan_id = ?',
      args: [JSON.stringify(manifest), draft.planId],
    });

    const response = await POST(request({
      jsonrpc: '2.0',
      id: 'plan-step-binding-mismatch',
      method: 'tools/call',
      params: { name: 'write_file', arguments: args },
    }));
    const result = await parseToolResult(response);
    const rendered = JSON.stringify(result);
    expect(result.status).not.toBe('approval_required');
    expect(rendered).toMatch(/DENIED_PLAN_MANIFEST_BINDING|DENIED_MANIFEST_CONFLICT|manifest_conflict|hash_mismatch/);
    const reservations = await client.execute({
      sql: 'SELECT reservation_id FROM plan_step_reservations WHERE step_index = 0 AND plan_id = ?',
      args: [draft.planId],
    });
    expect(reservations.rows.length).toBe(0);
  });
});
