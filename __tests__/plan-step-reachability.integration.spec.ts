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
});
