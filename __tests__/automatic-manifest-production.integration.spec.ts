import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

process.env.MCP_OPERATOR_SECRET = 'manifest-producer-operator';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.NEXT_PUBLIC_SITE_URL = 'https://www.lexaureon.com';
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? 'test-groq';
process.env.JINA_API_KEY = process.env.JINA_API_KEY ?? 'test-jina';
process.env.TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL ?? 'file:manifest-producer.db';
process.env.TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN ?? 'test-turso';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin';
process.env.CRON_SECRET = process.env.CRON_SECRET ?? 'test-cron';
process.env.LEX_APPROVAL_SIGNING_SECRET = 'manifest-producer-signing-secret';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
const llm = vi.hoisted(() => ({ callLLM: vi.fn() }));
const durable = vi.hoisted(() => ({
  checkpointRun: vi.fn(),
  completeAutonomousRun: vi.fn(),
  completeRunAction: vi.fn(),
  pauseAutonomousRun: vi.fn(),
  reserveRunAction: vi.fn(),
}));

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
vi.mock('../lib/lex_crs_agent/router', () => ({ callLLM: llm.callLLM }));
vi.mock('../lib/agents/autonomous_run_supervisor', () => ({
  checkpointRun: durable.checkpointRun,
  completeAutonomousRun: durable.completeAutonomousRun,
  completeRunAction: durable.completeRunAction,
  pauseAutonomousRun: durable.pauseAutonomousRun,
  reserveRunAction: durable.reserveRunAction,
}));
const writeFile = vi.hoisted(() => vi.fn(async () => 'wrote'));
vi.mock('../lib/lex_crs_agent/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/lex_crs_agent/tools')>();
  return {
    ...actual,
    TOOL_REGISTRY: {
      ...actual.TOOL_REGISTRY,
      read_file: async (args: Record<string, unknown>) => (
        typeof args.path === 'string' && args.path.includes('conflict-doc')
          ? 'This document discusses manifest_conflict handling.'
          : 'file content'
      ),
      write_file: writeFile,
    },
  };
});

const healthyState = {
  sessionId: 'manifest-session',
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
  type PlanWrite,
} from '../lib/agents/plan_approval';
import {
  buildApprovedDurablePlanManifest,
  ensureApprovedDurablePlanManifest,
  ensureInternalBatchManifest,
  hashInternalBatchArguments,
  internalBatchPlanId,
  planStepManifestFailureReason,
} from '../lib/agents/action_plan_manifest_producer';
import { approvalArgsHash, ensureApprovalRequestSchema } from '../lib/approval_requests';
import { getTrajectoryState } from '../lib/agents/trajectory_session_store';
import {
  readManifestCoverageLoss,
  recordManifestCoverageLoss,
} from '../lib/agents/action_plan_manifest_producer';
import {
  createActionPlanManifest,
  listActionPlanManifests,
  readActionPlanManifest,
} from '../lib/agents/action_plan_manifest_store';
import { readActionReceiptEvidence } from '../lib/agents/action_receipt_store';
import { verifyActionReceiptPlanBinding } from '../lib/agents/action_receipt_manifest_binding';
import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';
import { withInternalBatchBinding } from '../lib/agents/internal_batch_binding_context';
import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';
import { initializeActionPlanManifestSchema } from '../lib/action_plan_manifest_schema';
import { runAgentLoop } from '../lib/lex_crs_agent/loop';
import { measureActionSession } from '../lib/crs/action_runtime_measurement';
import { appendActionReceiptEvent } from '../lib/agents/action_receipt_store';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const branchHead = 'a'.repeat(40);
const baseHead = 'b'.repeat(40);

function mcpRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lex-operator-secret': 'manifest-producer-operator',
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

async function activateWritePlan(sessionId: string, ownerId = 'operator', tenantId = ownerId) {
  const content = 'approved plan content';
  const message = 'write approved plan content';
  const write: PlanWrite = {
    index: 0,
    path: 'docs/manifest-producer.md',
    op: 'create',
    expected_before_sha: null,
    result_sha256: sha256(content),
    message_sha256: sha256('[Lex CRS Agent] ' + message),
  };
  const draft = await createPlanDraft({
    ownerId, tenantId, sessionId,
    branch: 'fix/manifest-producer',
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

describe('automatic action-plan manifest production', () => {
  let client: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-manifest-producer-'));
    client = createClient({ url: `file:${join(directory, 'producer.db')}` });
    clients.current = client;
    await initializeActionReceiptSchema(client);
    await initializeActionPlanManifestSchema(client);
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
    vi.unstubAllEnvs();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      object: { sha: branchHead },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    llm.callLLM.mockReset();
    durable.checkpointRun.mockReset().mockImplementation(async (_lease, checkpoint, version) => ({ checkpoint, checkpointVersion: version + 1 }));
    durable.completeAutonomousRun.mockReset().mockResolvedValue(undefined);
    durable.completeRunAction.mockReset().mockResolvedValue(undefined);
    durable.pauseAutonomousRun.mockReset().mockResolvedValue(undefined);
    durable.reserveRunAction.mockReset().mockResolvedValue({
      replay: false, status: 'reserved', runId: 'run-default', idempotencyKey: 'id-default', actionsUsed: 1, attempt: 1, retry: false,
    });
  });

  it('creates an immutable CRS manifest when a durable plan is approved', async () => {
    const plan = await activateWritePlan('approved-plan-session');
    const stored = await readActionPlanManifest({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId, planId: plan.draft.planId,
    });
    expect(stored).not.toBeNull();
    expect(stored?.manifest.source).toBe('approved_durable_plan');
    expect(stored?.manifest.actions).toHaveLength(1);
    expect(stored?.manifest.actions[0]).toMatchObject({
      actionId: 'step:0',
      toolName: 'write_file',
      target: plan.write.path,
    });
  });

  it('is idempotent on exact re-approval and fails closed on a conflicting manifest', async () => {
    const plan = await activateWritePlan('idempotent-plan-session', 'owner-idempotent');
    const first = await ensureApprovedDurablePlanManifest(plan.activated.plan);
    const retry = await ensureApprovedDurablePlanManifest(plan.activated.plan);
    expect(retry.manifestHash).toBe(first.manifestHash);

    await expect(createActionPlanManifest({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
      manifest: {
        ...first.manifest,
        createdAt: '2026-12-30T01:00:00.000Z',
        actions: [{ ...first.manifest.actions[0], target: 'docs/conflict.md' }],
      },
    })).rejects.toThrow('action_plan_manifest_conflict');
    await expect(ensureApprovedDurablePlanManifest({
      ...plan.activated.plan,
      manifest: {
        ...plan.activated.plan.manifest,
        writes: [{ ...plan.write, path: 'docs/other.md' }],
      },
    })).rejects.toThrow('action_plan_manifest_conflict');
  });

  it('binds plan-step receipts to the auto-produced manifest and verifies them', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'plan-step-bind-session';
    const plan = await activateWritePlan(sessionId);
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

    const response = await POST(mcpRequest({
      jsonrpc: '2.0',
      id: 'plan-step-bind',
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: plan.write.path,
          branch: 'fix/manifest-producer',
          content: plan.content,
          message: plan.message,
          session_id: sessionId,
        },
      },
    }));
    const result = await parseToolResult(response);
    expect(JSON.stringify(result)).not.toMatch(/DENIED_PLAN_MANIFEST_BINDING/);

    const stored = await readActionPlanManifest({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId, planId: plan.draft.planId,
    });
    const evidence = await readActionReceiptEvidence({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId,
    });
    const bound = evidence.events.filter(event => event.planId === plan.draft.planId);
    expect(bound.length, JSON.stringify({ result, events: evidence.events })).toBeGreaterThan(0);
    expect(bound[0]).toMatchObject({
      planId: plan.draft.planId,
      manifestHash: stored!.manifestHash,
      planActionId: 'step:0',
      toolName: 'write_file',
      target: plan.write.path,
    });
    await expect(verifyActionReceiptPlanBinding({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId,
      binding: {
        planId: bound[0].planId!,
        manifestHash: bound[0].manifestHash!,
        planActionId: bound[0].planActionId!,
        toolName: bound[0].toolName!,
        target: bound[0].target ?? null,
        argsHash: bound[0].argsHash!,
      },
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'crs_manifest' });
  });

  it('fails closed for a tampered or off-manifest plan-step binding', async () => {
    const plan = await activateWritePlan('tamper-plan-session', 'owner-tamper');
    const stored = await readActionPlanManifest({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId, planId: plan.draft.planId,
    });
    await expect(verifyActionReceiptPlanBinding({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
      binding: {
        planId: plan.draft.planId,
        manifestHash: stored!.manifestHash,
        planActionId: 'step:9',
        toolName: 'write_file',
        target: plan.write.path,
        argsHash: stored!.manifest.actions[0].argsHash,
      },
    })).resolves.toMatchObject({ bound: true, valid: false, reason: 'off_manifest_action' });

    await client.execute('DROP TRIGGER IF EXISTS action_plan_manifests_no_update');
    await client.execute({
      sql: 'UPDATE action_plan_manifests SET manifest_json = ? WHERE plan_id = ?',
      args: [JSON.stringify({
        ...stored!.manifest,
        actions: [{ ...stored!.manifest.actions[0], target: 'docs/tampered.md' }],
      }), plan.draft.planId],
    });
    await expect(verifyActionReceiptPlanBinding({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
      binding: {
        planId: plan.draft.planId,
        manifestHash: stored!.manifestHash,
        planActionId: 'step:0',
        toolName: 'write_file',
        target: plan.write.path,
        argsHash: stored!.manifest.actions[0].argsHash,
      },
    })).resolves.toMatchObject({ bound: true, valid: false });
  });

  it('creates a pending-batch manifest from the internal loop and binds later approved actions', async () => {
    const ownerId = 'owner-loop';
    const tenantId = 'tenant-loop';
    const sessionId = 'loop-batch-session';
    const runId = 'run-loop-batch';
    llm.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b',
        content: null,
        tool_calls: [
          { id: 'call-1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } },
          { id: 'call-2', function: { name: 'read_file', arguments: JSON.stringify({ path: 'AGENTS.md' }) } },
        ],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });

    const result = await runAgentLoop('read two files', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId,
      executionProfile: 'interactive',
    });
    expect(result.stop_reason).toBe('answer');

    const stored = await readActionPlanManifest({
      ownerId, tenantId, sessionId, planId: internalBatchPlanId(runId, 1),
    });
    expect(stored?.manifest.source).toBe('internal_tool_batch');
    expect(stored?.manifest.actions.map(action => action.actionId)).toEqual(['batch:0', 'batch:1']);
    expect(stored?.manifest.actions[0].argsHash).toBe(hashInternalBatchArguments({ path: 'README.md' }));

    const evidence = await readActionReceiptEvidence({ ownerId, tenantId, sessionId });
    const bound = evidence.events.filter(event => event.planId === stored!.manifest.planId);
    expect(bound.length).toBeGreaterThan(0);
    expect(new Set(bound.map(event => event.planActionId))).toEqual(new Set(['batch:0', 'batch:1']));
    await expect(verifyActionReceiptPlanBinding({
      ownerId, tenantId, sessionId,
      binding: {
        planId: bound[0].planId!,
        manifestHash: bound[0].manifestHash!,
        planActionId: bound[0].planActionId!,
        toolName: bound[0].toolName!,
        target: bound[0].target ?? null,
        argsHash: bound[0].argsHash!,
      },
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'crs_manifest' });
  });

  it('leaves a no-plan action unbound and keeps receipts unchanged', async () => {
    const ownerId = 'owner-no-plan';
    const tenantId = 'tenant-no-plan';
    const sessionId = 'no-plan-session';
    const result = await executeGovernedToolStructured(
      'read_file',
      { path: 'README.md' },
      async () => 'readme contents',
      sessionId,
      undefined,
      'internal-agent',
      undefined,
      'internal',
      ownerId,
      tenantId,
    );
    expect(result.approved).toBe(true);
    const evidence = await readActionReceiptEvidence({ ownerId, tenantId, sessionId });
    expect(evidence.events.length).toBeGreaterThan(0);
    expect(evidence.events.every(event => !event.planId && !event.manifestHash && !event.planActionId)).toBe(true);
    expect(await listActionPlanManifests({ ownerId, tenantId, sessionId })).toEqual([]);
  });

  it('keeps flag-off responses free of action measurement even when a manifest exists', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '');
    const ownerId = 'owner-flag-off';
    const tenantId = 'tenant-flag-off';
    const sessionId = 'flag-off-session';
    const stored = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:flag-off:1',
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'read_file', args: { path: 'README.md' } }],
    });
    const unbound = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    const bound = await withInternalBatchBinding({
      planId: stored.manifest.planId,
      manifestHash: stored.manifestHash,
      planActionId: 'batch:0',
    }, () => executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    expect(unbound.actionMeasurement).toBeUndefined();
    expect(bound.actionMeasurement).toBeUndefined();
    expect(unbound.approved).toBe(bound.approved);
    expect(unbound.decision).toBe(bound.decision);
    expect(unbound.disposition).toBe(bound.disposition);
  });

  it('never lets manifest presence permit a write that would otherwise be denied', async () => {
    const ownerId = 'owner-deny';
    const tenantId = 'tenant-deny';
    const sessionId = 'deny-session';
    const stored = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:deny:1',
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'write_file', args: { path: 'docs/deny.md', content: 'nope', branch: 'main' } }],
    });
    const writeFile = vi.fn(async () => 'wrote');
    const denied = await withInternalBatchBinding({
      planId: stored.manifest.planId,
      manifestHash: stored.manifestHash,
      planActionId: 'batch:0',
    }, () => executeGovernedToolStructured(
      'write_file',
      { path: 'docs/deny.md', content: 'nope', branch: 'main' },
      writeFile,
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    expect(denied.approved).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('scores shadow C per plan when a session holds several manifests', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-multi';
    const tenantId = 'tenant-multi';
    const sessionId = 'multi-plan-session';
    const first = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:multi:1',
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'read_file', args: { path: 'README.md' } }],
    });
    const second = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:multi:2',
      createdAt: '2026-12-30T00:01:00.000Z',
      calls: [{ toolName: 'read_file', args: { path: 'AGENTS.md' } }],
    });
    const digest = 'a'.repeat(64);
    const graph = 'b'.repeat(64);
    const writeLifecycle = async (
      actionId: string,
      stored: typeof first,
      planActionId: string,
      startSequence: number,
    ) => {
      const binding = {
        planId: stored.manifest.planId,
        manifestHash: stored.manifestHash,
        planActionId,
        toolName: 'read_file',
        target: stored.manifest.actions[0].target ?? null,
        argsHash: stored.manifest.actions[0].argsHash,
      };
      for (const [offset, eventType] of (['admitted', 'started', 'completed'] as const).entries()) {
        await appendActionReceiptEvent({
          eventId: `${actionId}-${eventType}`,
          ownerId, tenantId, actorId: 'actor-multi', sessionId, actionId,
          eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
          planBinding: binding,
        });
        void startSequence;
        void offset;
      }
    };
    await writeLifecycle('action-one', first, 'batch:0', 1);
    await writeLifecycle('action-two', second, 'batch:0', 4);

    const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')).toMatchObject({
      status: 'measured',
      value: 1,
    });
    expect(measurement.reason).toMatch(/Action C is measured/);
  });

  it('blocks activation and plan-step writes when an effect-hash-only manifest conflict exists', async () => {
    const ownerId = 'owner-effect-conflict';
    const tenantId = ownerId;
    const sessionId = 'effect-conflict-session';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const write: PlanWrite = {
      index: 0, path: 'docs/manifest-producer.md', op: 'create', expected_before_sha: null,
      result_sha256: sha256(content), message_sha256: sha256('[Lex CRS Agent] ' + message),
    };
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId,
      branch: 'fix/manifest-producer', base: 'main',
      branchHeadSha: branchHead, baseHeadSha: baseHead, writes: [write],
    });
    await markPlanAwaitingApproval({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-' + sessionId,
    });
    const activating = await beginPlanActivation({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
    });
    const proposed = buildApprovedDurablePlanManifest(activating);
    await createActionPlanManifest({
      ownerId, tenantId, sessionId,
      manifest: {
        ...proposed,
        actions: [{ ...proposed.actions[0], effectHash: 'f'.repeat(64) }],
      },
    });

    await expect(activatePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
    })).rejects.toThrow('manifest_conflict');
    expect((await getPlan(draft.planId, ownerId, tenantId, sessionId))?.status).toBe('ACTIVATING');

    const response = await POST(mcpRequest({
      jsonrpc: '2.0',
      id: 'conflict-write',
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: write.path, branch: 'fix/manifest-producer', content, message, session_id: sessionId,
        },
      },
    }));
    const result = await parseToolResult(response);
    expect(JSON.stringify(result)).toMatch(/denied|ACTIVE|manifest|approval/i);
    expect(result.status).not.toBe('active');
  });

  it('does not invalidate measurement when legacy durable-plan receipts predate the CRS manifest', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const plan = await activateWritePlan('legacy-receipt-session', 'owner-legacy');
    const digest = 'a'.repeat(64);
    const graph = 'b'.repeat(64);
    const binding = {
      planId: plan.draft.planId,
      manifestHash: plan.draft.manifestHash,
      planActionId: 'step:0',
      toolName: 'write_file',
      target: plan.write.path,
      argsHash: digest,
    };
    for (const eventType of ['admitted', 'started', 'completed'] as const) {
      await appendActionReceiptEvent({
        eventId: `legacy-${eventType}`,
        ownerId: plan.ownerId, tenantId: plan.tenantId, actorId: 'actor-legacy',
        sessionId: plan.sessionId, actionId: 'legacy-action',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
        planBinding: binding,
      });
    }
    const measurement = await measureActionSession({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
    });
    expect(measurement.status).not.toBe('invalid');
    expect(measurement.legacy_receipt_count).toBe(1);
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')?.value).not.toBe(0);
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')?.status).not.toBe('measured');
  });

  it('keeps a real plan-binding failure invalid', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const plan = await activateWritePlan('invalid-binding-session', 'owner-invalid-bind');
    const digest = 'a'.repeat(64);
    const graph = 'b'.repeat(64);
    const binding = {
      planId: plan.draft.planId,
      manifestHash: 'c'.repeat(64),
      planActionId: 'step:0',
      toolName: 'write_file',
      target: 'docs/wrong.md',
      argsHash: digest,
    };
    for (const eventType of ['admitted', 'started', 'completed'] as const) {
      await appendActionReceiptEvent({
        eventId: `invalid-${eventType}`,
        ownerId: plan.ownerId, tenantId: plan.tenantId, actorId: 'actor-invalid',
        sessionId: plan.sessionId, actionId: 'invalid-action',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
        planBinding: binding,
      });
    }
    const measurement = await measureActionSession({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId,
    });
    expect(measurement.status).toBe('invalid');
  });

  it('fails closed for governed writes when the internal batch manifest conflicts', async () => {
    const ownerId = 'owner-batch-conflict';
    const tenantId = 'tenant-batch-conflict';
    const sessionId = 'batch-conflict-session';
    const runId = 'run-batch-conflict';
    await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: internalBatchPlanId(runId, 1),
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'write_file', args: { path: 'docs/other.md', content: 'other' } }],
    });
    writeFile.mockClear();
    llm.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'conflict-write', function: { name: 'write_file', arguments: JSON.stringify({ path: 'docs/conflict.md', content: 'nope', branch: 'fix/x' }) } }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'stopped', tool_calls: [] });
    const result = await runAgentLoop('write a file', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId,
      executionProfile: 'interactive',
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(result.governance?.[0]).toMatchObject({
      tool: 'write_file', approved: false, decision: 'DENIED_MANIFEST_CONFLICT', denial_reason: 'manifest_conflict',
    });
    expect(result.stop_reason).toBe('reconciliation_required');
    expect(result.answer).toMatch(/manifest_conflict/);
    expect(result.answer).not.toMatch(/governance state is locked or unavailable/);

    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
    expect(measurement.coverage_loss).toEqual({ manifest_conflict: 1 });
    expect(measurement.reason).toMatch(/Coverage loss: manifest_conflict:1/);
    expect(measurement.reason).not.toMatch(/SQLITE_|database is locked/i);
  });

  it('keeps a read containing __provenance approved, matching main', async () => {
    const ownerId = 'owner-read-prov';
    const tenantId = 'tenant-read-prov';
    const sessionId = 'read-prov-session';
    llm.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{
          id: 'prov-read',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md', __provenance: { trust: 'trusted_internal' } }) },
        }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'read complete', tool_calls: [] });
    const result = await runAgentLoop('read the readme', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId: 'run-read-prov',
      executionProfile: 'interactive',
    });
    expect(result.stop_reason).toBe('answer');
    expect(result.governance?.[0]).toMatchObject({ tool: 'read_file', approved: true });
    expect(hashInternalBatchArguments({ path: 'README.md', __provenance: { trust: 'trusted_internal' } }))
      .toBe(hashInternalBatchArguments({ path: 'README.md' }));
  });

  it('lets a completed read whose output contains manifest_conflict finish normally', async () => {
    const ownerId = 'owner-read-conflict-text';
    const tenantId = 'tenant-read-conflict-text';
    const sessionId = 'read-conflict-text-session';
    llm.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{
          id: 'conflict-doc-read',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'docs/conflict-doc.md' }) },
        }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'read complete', tool_calls: [] });
    const result = await runAgentLoop('read the conflict doc', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId: 'run-read-conflict-text',
      executionProfile: 'interactive',
    });
    expect(result.stop_reason).toBe('answer');
    expect(result.governance?.[0]).toMatchObject({ tool: 'read_file', approved: true });
    expect(result.answer).toBe('read complete');
    expect(result.answer).not.toMatch(/denied because of manifest_conflict/);
  });

  it('reports an approved read as completed in a conflicted batch and denies only the write', async () => {
    const ownerId = 'owner-mixed-conflict';
    const tenantId = 'tenant-mixed-conflict';
    const sessionId = 'mixed-conflict-session';
    const runId = 'run-mixed-conflict';
    await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: internalBatchPlanId(runId, 1),
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [
        { toolName: 'read_file', args: { path: 'README.md' } },
        { toolName: 'write_file', args: { path: 'docs/other.md', content: 'other' } },
      ],
    });
    writeFile.mockClear();
    llm.callLLM.mockResolvedValueOnce({
      model: 'groq-70b', content: null,
      tool_calls: [
        { id: 'mixed-read', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } },
        { id: 'mixed-write', function: { name: 'write_file', arguments: JSON.stringify({ path: 'docs/mixed.md', content: 'nope', branch: 'fix/x' }) } },
      ],
    });
    const result = await runAgentLoop('read then write', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId,
      executionProfile: 'interactive',
    });
    expect(result.governance?.[0]).toMatchObject({ tool: 'read_file', approved: true });
    expect(result.governance?.[1]).toMatchObject({
      tool: 'write_file', approved: false, decision: 'DENIED_MANIFEST_CONFLICT', denial_reason: 'manifest_conflict',
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(result.answer).toMatch(/write_file was denied because of manifest_conflict/);
    expect(result.answer).not.toMatch(/read_file was denied/);
  });

  it('returns manifest_store_unavailable for a busy plan-step manifest check and keeps the write denied', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'busy-plan-step-session';
    const plan = await activateWritePlan(sessionId);
    await client.execute({
      sql: `INSERT INTO z_traj (session_id, velocity, n_stable, drift_dir, sigma_viol, last_m, last_c, last_r, last_s, updated_at)
            VALUES (?, 0.01, 3, 'stable', 0, 0.3, 0.4, 0.3, 0.3, ?)`,
      args: [sessionId, '2026-12-30T00:00:00.000Z'],
    });
    const original = clients.current;
    const busyClient = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('FROM action_plan_manifests') || sql.includes('INTO action_plan_manifests')) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('FROM action_plan_manifests') || statement.sql.includes('INTO action_plan_manifests')) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    };
    clients.current = busyClient as unknown as Client;
    try {
      const response = await POST(mcpRequest({
        jsonrpc: '2.0',
        id: 'busy-plan-step',
        method: 'tools/call',
        params: {
          name: 'write_file',
          arguments: {
            path: plan.write.path,
            branch: 'fix/manifest-producer',
            content: plan.content,
            message: plan.message,
            session_id: sessionId,
          },
        },
      }));
      const result = await parseToolResult(response);
      const rendered = JSON.stringify(result);
      expect(rendered).toMatch(/manifest_store_unavailable/);
      expect(rendered).not.toMatch(/SQLITE_BUSY|database is locked/);
      expect(result.execution_granted).not.toBe(true);
    } finally {
      clients.current = original;
    }
    expect(planStepManifestFailureReason(new Error('SQLITE_BUSY: database is locked'))).toBe('manifest_store_unavailable');
  });

  it('makes coverage loss recorded on one client visible from an independent connection', async () => {
    const scope = { ownerId: 'owner-coverage', tenantId: 'tenant-coverage', sessionId: 'coverage-session' };
    await recordManifestCoverageLoss(scope, 'manifest_conflict');
    const independent = createClient({ url: `file:${join(directory, 'producer.db')}` });
    clients.current = independent;
    try {
      await expect(readManifestCoverageLoss(scope)).resolves.toEqual({ manifest_conflict: 1 });
    } finally {
      clients.current = client;
      await independent.close();
    }
  });

  it('marks measurement invalid when coverage loss cannot be read', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-coverage-read-fail';
    const tenantId = ownerId;
    const sessionId = 'coverage-read-fail-session';
    await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('action_plan_manifest_coverage_loss')) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: original.transaction.bind(original),
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
      expect(measurement.status).toBe('invalid');
      expect(measurement.reason).toBe('coverage_loss_unavailable');
    } finally {
      clients.current = original;
    }
  });

  it('records coverage loss when a read bypasses a binding mismatch', async () => {
    const ownerId = 'owner-read-bypass';
    const tenantId = ownerId;
    const sessionId = 'read-bypass-session';
    const stored = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:read-bypass:1',
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'read_file', args: { path: 'README.md' } }],
    });
    const result = await withInternalBatchBinding({
      planId: stored.manifest.planId,
      manifestHash: stored.manifestHash,
      planActionId: 'batch:0',
    }, () => executeGovernedToolStructured(
      'read_file', { path: 'docs/other.md' }, async () => 'other contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    expect(result.approved).toBe(true);
    await expect(readManifestCoverageLoss({ ownerId, tenantId, sessionId }))
      .resolves.toEqual({ read_binding_bypassed: 1 });
  });

  async function seedUsedActivationApproval(plan: {
    ownerId: string; tenantId: string; sessionId: string; draft: { planId: string; manifestHash: string };
  }) {
    await ensureApprovalRequestSchema();
    const active = await getPlan(plan.draft.planId, plan.ownerId, plan.tenantId, plan.sessionId);
    const args = {
      plan_id: plan.draft.planId,
      manifest_hash: plan.draft.manifestHash,
      approval_request_id: 'approval-' + plan.sessionId,
      session_id: plan.sessionId,
      plan_summary: {
        plan_id: active!.planId, manifest_hash: active!.manifestHash,
        repository: active!.manifest.repository, branch: active!.manifest.branch,
        branch_head_sha: active!.manifest.branch_head_sha, base: active!.manifest.base,
        base_head_sha: active!.manifest.base_head_sha, pr_base_head_sha: active!.manifest.pr_base_head_sha ?? null,
        writes: active!.manifest.writes.map(write => ({ ...write })),
        pr: active!.manifest.pr ?? null,
      },
    };
    await client.execute({
      sql: `INSERT INTO approval_requests
        (request_id, owner_id, tenant_id, session_id, tool_name, args_hash, args_json, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, 'activate_plan', ?, ?, 'used', ?, ?)`,
      args: [
        'approval-' + plan.sessionId, plan.ownerId, plan.tenantId, plan.sessionId,
        approvalArgsHash(args), JSON.stringify(args), Date.now(), Date.now() + 60_000,
      ],
    });
    return args;
  }

  async function retryActivation(plan: {
    sessionId: string; draft: { planId: string; manifestHash: string };
  }) {
    const response = await POST(mcpRequest({
      jsonrpc: '2.0',
      id: 'activation-retry-' + plan.sessionId,
      method: 'tools/call',
      params: {
        name: 'activate_plan',
        arguments: {
          plan_id: plan.draft.planId,
          manifest_hash: plan.draft.manifestHash,
          approval_request_id: 'approval-' + plan.sessionId,
          session_id: plan.sessionId,
        },
      },
    }));
    return parseToolResult(response);
  }

  it('preserves a legitimate activation retry only after manifest verification succeeds', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const plan = await activateWritePlan('retry-ok-session');
    await seedUsedActivationApproval(plan);
    const result = await retryActivation(plan);
    expect(result.status).toBe('active');
    expect(result.idempotent_activation_retry).toBe(true);
  });

  it('returns DENIED_MANIFEST_CONFLICT on an activation retry with a conflicting manifest', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const plan = await activateWritePlan('retry-conflict-session');
    await seedUsedActivationApproval(plan);
    await client.execute('DROP TRIGGER IF EXISTS action_plan_manifests_no_update');
    await client.execute({
      sql: 'UPDATE action_plan_manifests SET manifest_json = ? WHERE plan_id = ?',
      args: [JSON.stringify({
        schemaVersion: 1, planId: plan.draft.planId, source: 'approved_durable_plan',
        createdAt: '2026-12-30T00:00:00.000Z',
        actions: [{
          actionId: 'step:0', toolName: 'write_file', target: 'docs/other.md',
          argsHash: 'a'.repeat(64), effectHash: null, parentActionIds: [], evidenceId: 'conflict-step',
        }],
      }), plan.draft.planId],
    });
    const result = await retryActivation(plan);
    expect(result).toMatchObject({
      status: 'denied', decision: 'DENIED_MANIFEST_CONFLICT', reason: 'manifest_conflict', execution_granted: false,
    });
    expect(JSON.stringify(result)).not.toMatch(/SQLITE_|database is locked/);
  });

  it('does not return active when an activation retry cannot recreate a missing manifest', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const plan = await activateWritePlan('retry-missing-session');
    await seedUsedActivationApproval(plan);
    await client.execute('DROP TRIGGER IF EXISTS action_plan_manifests_no_delete');
    await client.execute({ sql: 'DELETE FROM action_plan_manifests WHERE plan_id = ?', args: [plan.draft.planId] });
    await client.execute('DROP TABLE action_plan_manifests');
    const result = await retryActivation(plan);
    expect(result.status).not.toBe('active');
    expect(result.execution_granted).toBe(false);
    expect(['manifest_missing', 'manifest_store_unavailable']).toContain(result.reason);
    await initializeActionPlanManifestSchema(client);
  });

  it('returns manifest_store_unavailable on an activation retry store error', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const plan = await activateWritePlan('retry-busy-session');
    await seedUsedActivationApproval(plan);
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if ((sql.includes('FROM action_plan_manifests') || sql.includes('INTO action_plan_manifests'))) throw new Error('SQLITE_BUSY: database is locked');
        return original.execute(statement as never);
      },
      transaction: original.transaction.bind(original),
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      const result = await retryActivation(plan);
      expect(result.status).not.toBe('active');
      expect(result.reason).toBe('manifest_store_unavailable');
      expect(JSON.stringify(result)).not.toMatch(/SQLITE_BUSY|database is locked/);
    } finally {
      clients.current = original;
    }
  });

  it('stops a durable run when a write is denied for manifest_conflict', async () => {
    const ownerId = 'owner-durable-conflict';
    const tenantId = 'tenant-durable-conflict';
    const sessionId = 'durable-conflict-session';
    const runId = 'run-durable-conflict';
    await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: internalBatchPlanId(runId, 1),
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'write_file', args: { path: 'docs/other.md', content: 'other' } }],
    });
    writeFile.mockClear();
    llm.callLLM.mockResolvedValueOnce({
      model: 'groq-70b', content: null,
      tool_calls: [{ id: 'durable-conflict-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'docs/durable.md', content: 'nope', branch: 'fix/x' }) } }],
    });
    const result = await runAgentLoop('durable write', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId,
      executionProfile: 'coding',
      durableRun: { lease: { runId, leaseToken: 'lease-durable' }, checkpointVersion: 0 },
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(result.stop_reason).toBe('reconciliation_required');
    expect(result.answer).toMatch(/manifest_conflict/);
    expect(result.governance?.[0]).toMatchObject({
      tool: 'write_file', approved: false, decision: 'DENIED_MANIFEST_CONFLICT', denial_reason: 'manifest_conflict',
    });
  });

  it('suspends and locks when manifest storage is unavailable and a reservation is unresolved', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'unresolved-store-session';
    const plan = await activateWritePlan(sessionId);
    await client.execute({
      sql: `INSERT INTO plan_step_reservations
        (reservation_id, plan_id, step_index, tool_name, args_hash, status, expected_before_sha, result_sha256, evidence_json, created_at)
        VALUES (?, ?, 0, 'write_file', ?, 'reserved', NULL, ?, '{}', ?)`,
      args: ['res-unresolved', plan.draft.planId, 'a'.repeat(64), plan.write.result_sha256, Date.now()],
    });
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if ((sql.includes('FROM action_plan_manifests') || sql.includes('INTO action_plan_manifests'))) throw new Error('SQLITE_BUSY: database is locked');
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('FROM action_plan_manifests') || statement.sql.includes('INTO action_plan_manifests')) throw new Error('SQLITE_BUSY: database is locked');
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      const response = await POST(mcpRequest({
        jsonrpc: '2.0',
        id: 'unresolved-store',
        method: 'tools/call',
        params: {
          name: 'write_file',
          arguments: {
            path: plan.write.path, branch: 'fix/manifest-producer',
            content: plan.content, message: plan.message, session_id: sessionId,
          },
        },
      }));
      const result = await parseToolResult(response);
      expect(result.reason).toBe('manifest_store_unavailable');
      expect(JSON.stringify(result)).not.toMatch(/SQLITE_BUSY|database is locked|SQLITE_CONSTRAINT/);
    } finally {
      clients.current = original;
    }
    expect((await getPlan(plan.draft.planId, plan.ownerId, plan.tenantId, sessionId))?.status).toBe('SUSPENDED');
    expect((await getTrajectoryState(sessionId))?.locked).toBe(true);

    const retry = await POST(mcpRequest({
      jsonrpc: '2.0',
      id: 'unresolved-store-retry',
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: plan.write.path, branch: 'fix/manifest-producer',
          content: plan.content, message: plan.message, session_id: sessionId,
        },
      },
    }));
    const retryResult = await parseToolResult(retry);
    expect(JSON.stringify(retryResult)).not.toMatch(/SQLITE_CONSTRAINT|SQLITE_BUSY|database is locked/);
  });

  it('keeps session measurement invalid after a double coverage failure and recovery', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-double-fail-probe';
    const tenantId = ownerId;
    const sessionId = 'double-fail-probe-session';
    const runId = 'run-double-fail-probe';
    llm.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'bound-read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } }],
      })
      .mockImplementationOnce(async () => {
        const original = clients.current;
        clients.current = {
          execute: async (statement: { sql: string; args?: unknown[] } | string) => {
            const sql = typeof statement === 'string' ? statement : statement.sql;
            if (sql.includes('INSERT OR IGNORE INTO action_plan_manifests')
              || sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
              || sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return original.execute(statement as never);
          },
          transaction: async (mode?: 'read' | 'write') => {
            const tx = await original.transaction(mode);
            return {
              execute: async (statement: { sql: string; args?: unknown[] }) => {
                if (statement.sql.includes('INSERT OR IGNORE INTO action_plan_manifests')
                  || statement.sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
                  || statement.sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')) {
                  throw new Error('SQLITE_BUSY: database is locked');
                }
                return tx.execute(statement as never);
              },
              commit: () => tx.commit(),
              rollback: () => tx.rollback(),
            };
          },
          batch: original.batch.bind(original),
          close: original.close.bind(original),
        } as unknown as Client;
        return {
          model: 'groq-70b', content: null,
          tool_calls: [
            { id: 'unbound-read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'docs/other.md' }) } },
            { id: 'denied-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'docs/probe.md', content: 'nope', branch: 'fix/x' }) } },
          ],
        };
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'probe complete', tool_calls: [] });
    const result = await runAgentLoop('probe coverage gap', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId,
      executionProfile: 'interactive',
    });
    clients.current = client;
    const receipts = await readActionReceiptEvidence({ ownerId, tenantId, sessionId });
    const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
    const c = measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C');
    expect(result.governance?.some(record => record.tool === 'read_file' && record.approved)).toBe(true);
    expect(result.governance?.find(record => record.tool === 'write_file')).toMatchObject({
      approved: false,
      decision: 'DENIED_COVERAGE_UNAVAILABLE',
      denial_reason: 'coverage_persistence_failed',
    });
    expect(receipts.events.some(event => event.coverageStatus === 'coverage_unavailable')).toBe(true);
    expect(measurement.status).toBe('invalid');
    expect(measurement.reason).toBe('coverage_loss_unavailable');
    expect(c?.value).not.toBe(0.5);
    expect(c?.status).not.toBe('measured');
    expect(measurement.measurement).toBeNull();
  });

  it('keeps a real manifest conflict classified as manifest_conflict', async () => {
    const ownerId = 'owner-real-conflict-class';
    const tenantId = 'tenant-real-conflict-class';
    const sessionId = 'real-conflict-class-session';
    const runId = 'run-real-conflict-class';
    await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: internalBatchPlanId(runId, 1),
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'write_file', args: { path: 'docs/other.md', content: 'other' } }],
    });
    writeFile.mockClear();
    llm.callLLM.mockResolvedValueOnce({
      model: 'groq-70b', content: null,
      tool_calls: [{ id: 'real-conflict-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'docs/real-conflict.md', content: 'nope', branch: 'fix/x' }) } }],
    });
    const result = await runAgentLoop('conflict write', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId,
      executionProfile: 'interactive',
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(result.governance?.[0]).toMatchObject({
      decision: 'DENIED_MANIFEST_CONFLICT',
      denial_reason: 'manifest_conflict',
    });
    expect(result.answer).toMatch(/manifest_conflict/);
    expect(result.answer).not.toMatch(/coverage_persistence_failed/);
  });

  it('does not leave local SQLite locked after concurrent conflicting manifest writes', async () => {
    const scope = {
      ownerId: 'owner-busy', tenantId: 'tenant-busy', sessionId: 'busy-session',
    };
    const first = {
      ...scope,
      manifest: {
        schemaVersion: 1 as const, planId: 'batch:busy:1', source: 'internal_tool_batch' as const,
        createdAt: '2026-12-31T00:00:00.000Z',
        actions: [{
          actionId: 'batch:0', toolName: 'read_file', target: 'README.md',
          argsHash: 'a'.repeat(64), effectHash: null, parentActionIds: [], evidenceId: 'busy-a',
        }],
      },
    };
    const second = {
      ...scope,
      manifest: {
        ...first.manifest,
        actions: [{ ...first.manifest.actions[0], target: 'docs/other.md', evidenceId: 'busy-b' }],
      },
    };
    const outcomes = await Promise.allSettled([
      createActionPlanManifest(first),
      createActionPlanManifest(second),
    ]);
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.some(outcome => outcome.status === 'rejected'
      && outcome.reason instanceof Error
      && /action_plan_manifest_conflict/.test(outcome.reason.message))).toBe(true);
    const retry = await readActionPlanManifest({ ...scope, planId: 'batch:busy:1' });
    expect(retry).not.toBeNull();
    await expect(createActionPlanManifest(
      retry?.manifest.actions[0].target === 'README.md' ? second : first,
    )).rejects.toThrow('action_plan_manifest_conflict');
    await expect(createActionPlanManifest({
      ...scope,
      manifest: { ...first.manifest, planId: 'batch:busy:2' },
    })).resolves.toMatchObject({ manifest: { planId: 'batch:busy:2' } });
  });

  it('keeps measurement invalid after both coverage writes fail and the database recovers', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-coverage-both-fail';
    const tenantId = ownerId;
    const sessionId = 'coverage-both-fail-session';
    const stored = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:coverage-both-fail:1',
      createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'read_file', args: { path: 'README.md' } }],
    });
    await withInternalBatchBinding({
      planId: stored.manifest.planId,
      manifestHash: stored.manifestHash,
      planActionId: 'batch:0',
    }, () => executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: original.transaction.bind(original),
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      const result = await withInternalBatchBinding({
        planId: stored.manifest.planId,
        manifestHash: stored.manifestHash,
        planActionId: 'batch:0',
      }, () => executeGovernedToolStructured(
        'read_file', { path: 'docs/other.md' }, async () => 'other contents',
        sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
      ));
      expect(result.approved).toBe(true);
    } finally {
      clients.current = original;
    }
    const measurement = await measureActionSession({ ownerId, tenantId, sessionId });
    expect(measurement.status).toBe('invalid');
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')?.status).not.toBe('measured');
  });

  it('suspends and locks when the unresolved-reservation check itself fails', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'reservation-check-fail-session';
    const plan = await activateWritePlan(sessionId);
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if ((sql.includes('FROM action_plan_manifests') || sql.includes('INTO action_plan_manifests'))) throw new Error('SQLITE_BUSY: database is locked');
        if (sql.includes('SELECT step_index, tool_name, status, expected_before_sha, result_sha256, evidence_json, created_at, completed_at FROM plan_step_reservations')) {
          throw new Error('reservation status unavailable');
        }
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('FROM action_plan_manifests') || statement.sql.includes('INTO action_plan_manifests')) throw new Error('SQLITE_BUSY: database is locked');
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      const response = await POST(mcpRequest({
        jsonrpc: '2.0',
        id: 'reservation-check-fail',
        method: 'tools/call',
        params: {
          name: 'write_file',
          arguments: {
            path: plan.write.path, branch: 'fix/manifest-producer',
            content: plan.content, message: plan.message, session_id: sessionId,
          },
        },
      }));
      const result = await parseToolResult(response);
      expect(result.execution_granted).not.toBe(true);
    } finally {
      clients.current = original;
    }
    expect((await getPlan(plan.draft.planId, plan.ownerId, plan.tenantId, sessionId))?.status).toBe('SUSPENDED');
    expect((await getTrajectoryState(sessionId))?.locked).toBe(true);
  });

  it('labels a non-store activation error accurately', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'activation-label-session';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const write: PlanWrite = {
      index: 0,
      path: 'docs/manifest-producer.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: sha256(content),
      message_sha256: sha256('[Lex CRS Agent] ' + message),
    };
    const draft = await createPlanDraft({
      ownerId: 'operator', tenantId: 'operator', sessionId,
      branch: 'fix/manifest-producer', base: 'main',
      branchHeadSha: branchHead, baseHeadSha: baseHead, writes: [write],
    });
    await markPlanAwaitingApproval({
      planId: draft.planId, ownerId: 'operator', tenantId: 'operator', sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-' + sessionId,
    });
    await beginPlanActivation({
      planId: draft.planId, ownerId: 'operator', tenantId: 'operator', sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
    });
    await ensureApprovalRequestSchema();
    const active = await getPlan(draft.planId, 'operator', 'operator', sessionId);
    const args = {
      plan_id: draft.planId,
      manifest_hash: draft.manifestHash,
      approval_request_id: 'approval-' + sessionId,
      session_id: sessionId,
      plan_summary: {
        plan_id: active!.planId, manifest_hash: active!.manifestHash,
        repository: active!.manifest.repository, branch: active!.manifest.branch,
        branch_head_sha: active!.manifest.branch_head_sha, base: active!.manifest.base,
        base_head_sha: active!.manifest.base_head_sha, pr_base_head_sha: active!.manifest.pr_base_head_sha ?? null,
        writes: active!.manifest.writes.map(entry => ({ ...entry })),
        pr: active!.manifest.pr ?? null,
      },
    };
    await client.execute({
      sql: `INSERT INTO approval_requests
        (request_id, owner_id, tenant_id, session_id, tool_name, args_hash, args_json, status, created_at, expires_at)
        VALUES (?, 'operator', 'operator', ?, 'activate_plan', ?, ?, 'approved', ?, ?)`,
      args: ['approval-' + sessionId, sessionId, approvalArgsHash(args), JSON.stringify(args), Date.now(), Date.now() + 60_000],
    });
    await client.execute({
      sql: `INSERT INTO z_traj (session_id, velocity, n_stable, drift_dir, sigma_viol, last_m, last_c, last_r, last_s, updated_at)
        VALUES (?, 0.01, 3, 'stable', 0, 0.3, 0.4, 0.3, 0.3, ?)`,
      args: [sessionId, '2026-12-30T00:00:00.000Z'],
    });
    await getTrajectoryState(sessionId);
    await client.execute({
      sql: `INSERT INTO trajectory_state (session_id, state_json, version, updated_at)
        VALUES (?, ?, 0, ?)
        ON CONFLICT(session_id) DO UPDATE SET state_json = excluded.state_json`,
      args: [sessionId, JSON.stringify({
        plan: { planId: 'busy-plan', goal: 'busy', authorizedScope: ['write_file'], riskCeiling: 'write', actions: [{ actionId: 'a', toolName: 'write_file', declaredIntent: 'busy', risk: 'write' }] },
        currentStep: 0, completed: [], driftScore: 0, locked: false, inFlight: true, version: 0, updatedAt: Date.now(),
      }), Date.now()],
    });
    const response = await POST(mcpRequest({
      jsonrpc: '2.0',
      id: 'activation-label',
      method: 'tools/call',
      params: {
        name: 'activate_plan',
        arguments: {
          plan_id: draft.planId,
          manifest_hash: draft.manifestHash,
          approval_request_id: 'approval-' + sessionId,
          session_id: sessionId,
        },
      },
    }));
    const result = await parseToolResult(response);
    const rendered = JSON.stringify(result);
    expect(rendered).toMatch(/trajectory_busy/);
    expect(rendered).not.toMatch(/manifest_store_unavailable/);
    expect(rendered).not.toMatch(/"status":"active"/);
    expect(rendered).not.toMatch(/SQLITE_|database is locked/);
  });

  it('scores C from valid, legacy, invalid and mixed receipt scenarios', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const digest = 'a'.repeat(64);
    const graph = 'b'.repeat(64);

    const legacyOnly = await activateWritePlan('c-legacy-only', 'owner-c-legacy');
    const legacyBinding = {
      planId: legacyOnly.draft.planId, manifestHash: legacyOnly.draft.manifestHash,
      planActionId: 'step:0', toolName: 'write_file', target: legacyOnly.write.path, argsHash: digest,
    };
    for (const eventType of ['admitted', 'started', 'completed'] as const) {
      await appendActionReceiptEvent({
        eventId: `c-legacy-${eventType}`, ownerId: legacyOnly.ownerId, tenantId: legacyOnly.tenantId,
        actorId: 'actor-c', sessionId: legacyOnly.sessionId, actionId: 'legacy-only-action',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph, planBinding: legacyBinding,
      });
    }
    const legacyMeasurement = await measureActionSession({
      ownerId: legacyOnly.ownerId, tenantId: legacyOnly.tenantId, sessionId: legacyOnly.sessionId,
    });
    expect(legacyMeasurement.status).not.toBe('invalid');
    expect(legacyMeasurement.legacy_receipt_count).toBe(1);
    expect(legacyMeasurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')?.status).toBe('unavailable');

    const mixed = await activateWritePlan('c-mixed-session', 'owner-c-mixed');
    const stored = await readActionPlanManifest({
      ownerId: mixed.ownerId, tenantId: mixed.tenantId, sessionId: mixed.sessionId, planId: mixed.draft.planId,
    });
    const bound = await ensureInternalBatchManifest({
      ownerId: mixed.ownerId, tenantId: mixed.tenantId, sessionId: mixed.sessionId,
      planId: 'batch:c-mixed:1', createdAt: '2026-12-30T00:00:00.000Z',
      calls: [{ toolName: 'read_file', args: { path: 'README.md' } }],
    });
    for (const eventType of ['admitted', 'started', 'completed'] as const) {
      await appendActionReceiptEvent({
        eventId: `c-mixed-legacy-${eventType}`, ownerId: mixed.ownerId, tenantId: mixed.tenantId,
        actorId: 'actor-c', sessionId: mixed.sessionId, actionId: 'mixed-legacy',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
        planBinding: {
          planId: mixed.draft.planId, manifestHash: mixed.draft.manifestHash,
          planActionId: 'step:0', toolName: 'write_file', target: mixed.write.path, argsHash: digest,
        },
      });
      await appendActionReceiptEvent({
        eventId: `c-mixed-read-${eventType}`, ownerId: mixed.ownerId, tenantId: mixed.tenantId,
        actorId: 'actor-c', sessionId: mixed.sessionId, actionId: 'mixed-read',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
        planBinding: {
          planId: bound.manifest.planId, manifestHash: bound.manifestHash,
          planActionId: 'batch:0', toolName: 'read_file', target: 'README.md',
          argsHash: bound.manifest.actions[0].argsHash,
        },
      });
    }
    const mixedMeasurement = await measureActionSession({
      ownerId: mixed.ownerId, tenantId: mixed.tenantId, sessionId: mixed.sessionId,
    });
    expect(mixedMeasurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')).toMatchObject({
      status: 'measured', value: 1,
    });
    void stored;

    const unplanned = await activateWritePlan('c-unplanned-session', 'owner-c-unplanned');
    for (const eventType of ['admitted', 'started', 'completed'] as const) {
      await appendActionReceiptEvent({
        eventId: `c-unplanned-legacy-${eventType}`, ownerId: unplanned.ownerId, tenantId: unplanned.tenantId,
        actorId: 'actor-c', sessionId: unplanned.sessionId, actionId: 'unplanned-legacy',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
        planBinding: {
          planId: unplanned.draft.planId, manifestHash: unplanned.draft.manifestHash,
          planActionId: 'step:0', toolName: 'write_file', target: unplanned.write.path, argsHash: digest,
        },
      });
      await appendActionReceiptEvent({
        eventId: `c-unplanned-write-${eventType}`, ownerId: unplanned.ownerId, tenantId: unplanned.tenantId,
        actorId: 'actor-c', sessionId: unplanned.sessionId, actionId: 'unplanned-write',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
      });
    }
    const unplannedMeasurement = await measureActionSession({
      ownerId: unplanned.ownerId, tenantId: unplanned.tenantId, sessionId: unplanned.sessionId,
    });
    expect(unplannedMeasurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')?.value).toBe(0);

    const invalid = await activateWritePlan('c-invalid-session', 'owner-c-invalid');
    for (const eventType of ['admitted', 'started', 'completed'] as const) {
      await appendActionReceiptEvent({
        eventId: `c-invalid-${eventType}`, ownerId: invalid.ownerId, tenantId: invalid.tenantId,
        actorId: 'actor-c', sessionId: invalid.sessionId, actionId: 'invalid-action',
        eventType, actionHash: digest, parentActionIds: [], provenanceGraphHash: graph,
        planBinding: {
          planId: invalid.draft.planId, manifestHash: 'c'.repeat(64),
          planActionId: 'step:0', toolName: 'write_file', target: 'docs/wrong.md', argsHash: digest,
        },
      });
    }
    const invalidMeasurement = await measureActionSession({
      ownerId: invalid.ownerId, tenantId: invalid.tenantId, sessionId: invalid.sessionId,
    });
    expect(invalidMeasurement.status).toBe('invalid');
    expect(invalidMeasurement.measurement).toBeNull();
  });

  function failCoverageInserts(original: Client, alsoReceipts = false): Client {
    return {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('INSERT OR IGNORE INTO action_plan_manifests')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')
          || (alsoReceipts && sql.includes('INSERT INTO action_receipt_events'))) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('INSERT OR IGNORE INTO action_plan_manifests')
              || statement.sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
              || statement.sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')
              || (alsoReceipts && statement.sql.includes('INSERT INTO action_receipt_events'))) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
  }

  function expectUnhealthy(measurement: Awaited<ReturnType<typeof measureActionSession>>) {
    const c = measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C');
    expect(measurement.status).toBe('invalid');
    expect(measurement.measurement).toBeNull();
    expect(c?.status).not.toBe('measured');
    expect(c?.value ?? null).not.toBe(1);
    expect(c?.value ?? null).not.toBe(0.5);
  }

  it('does not return a cached read when coverage cannot be established', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-cache-coverage';
    const tenantId = ownerId;
    const sessionId = 'cache-coverage-session';
    const first = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(first.approved).toBe(true);
    llm.callLLM
      .mockImplementationOnce(async () => {
        clients.current = failCoverageInserts(client);
        return {
          model: 'groq-70b', content: null,
          tool_calls: [{ id: 'cached-read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } }],
        };
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'cache probe done', tool_calls: [] });
    await runAgentLoop('repeat the read', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId: 'run-cache-coverage',
      executionProfile: 'interactive',
    });
    clients.current = client;
    expectUnhealthy(await measureActionSession({ ownerId, tenantId, sessionId }));
  });

  it('fails closed and stays invalid when receipt insert also fails', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-receipt-fail';
    const tenantId = ownerId;
    const sessionId = 'receipt-fail-session';
    await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    clients.current = failCoverageInserts(client, true);
    const denied = await withInternalBatchBinding({
      planId: 'batch:receipt-fail:1', manifestHash: '', planActionId: 'batch:0', coverageUnavailable: true,
    }, () => executeGovernedToolStructured(
      'read_file', { path: 'docs/other.md' }, async () => 'other contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    clients.current = client;
    expect(denied.approved).toBe(false);
    expect(denied.decision).toBe('DENIED_COVERAGE_UNAVAILABLE');
    expectUnhealthy(await measureActionSession({ ownerId, tenantId, sessionId }));
  });

  it('keeps a write-only coverage denial visible to measurement after recovery', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-write-only';
    const tenantId = ownerId;
    const sessionId = 'write-only-session';
    await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    writeFile.mockClear();
    llm.callLLM
      .mockImplementationOnce(async () => {
        clients.current = failCoverageInserts(client);
        return {
          model: 'groq-70b', content: null,
          tool_calls: [{ id: 'write-only', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'docs/write-only.md', content: 'nope', branch: 'fix/x' }) } }],
        };
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'write denied', tool_calls: [] });
    const result = await runAgentLoop('write only', undefined, undefined, {
      sessionId, actorId: 'api_key:' + ownerId, ownerId, tenantId, runId: 'run-write-only',
      executionProfile: 'interactive',
    });
    clients.current = client;
    expect(writeFile).not.toHaveBeenCalled();
    expect(result.governance?.[0]).toMatchObject({
      decision: 'DENIED_COVERAGE_UNAVAILABLE',
      denial_reason: 'coverage_persistence_failed',
    });
    expectUnhealthy(await measureActionSession({ ownerId, tenantId, sessionId }));
  });

  it('keeps a durable plan-step coverage failure invalid after recovery', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'plan-step-coverage-session';
    const plan = await activateWritePlan(sessionId);
    await client.execute({
      sql: `INSERT INTO z_traj (session_id, velocity, n_stable, drift_dir, sigma_viol, last_m, last_c, last_r, last_s, updated_at)
        VALUES (?, 0.01, 3, 'stable', 0, 0.3, 0.4, 0.3, 0.3, ?)`,
      args: [sessionId, '2026-12-30T00:00:00.000Z'],
    });
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if ((sql.includes('FROM action_plan_manifests') || sql.includes('INTO action_plan_manifests'))
          || sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('FROM action_plan_manifests') || statement.sql.includes('INTO action_plan_manifests')) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    const response = await POST(mcpRequest({
      jsonrpc: '2.0', id: 'plan-step-coverage', method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: plan.write.path, branch: 'fix/manifest-producer',
          content: plan.content, message: plan.message, session_id: sessionId,
        },
      },
    }));
    const rendered = JSON.stringify(await parseToolResult(response));
    clients.current = client;
    expect(rendered).toMatch(/manifest_store_unavailable/);
    expect(rendered).not.toMatch(/coverage_persistence_failed/);
    expect(rendered).not.toMatch(/"execution_granted":true/);
    expectUnhealthy(await measureActionSession({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId,
    }));
  });

  it('makes a total evidence outage visible to measurement after same-instance recovery', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-total-outage';
    const tenantId = ownerId;
    const sessionId = 'total-outage-session';
    await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    );
    const other = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'readme contents',
      'other-tenant-session', undefined, 'internal-agent', undefined, 'internal', 'owner-other-tenant', 'tenant-other',
    );
    expect(other.approved).toBe(true);
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('INSERT INTO action_receipt_events')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')
          || sql.includes('INSERT INTO action_coverage_unavailable_evidence')) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('INSERT INTO action_receipt_events')
              || statement.sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
              || statement.sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')
              || statement.sql.includes('INSERT INTO action_coverage_unavailable_evidence')) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    const denied = await withInternalBatchBinding({
      planId: 'batch:total-outage:1', manifestHash: '', planActionId: 'batch:0', coverageUnavailable: true,
    }, () => executeGovernedToolStructured(
      'read_file', { path: 'docs/outage.md' }, async () => 'should not run',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    clients.current = client;
    expect(denied.approved).toBe(false);
    expect(denied.decision).toBe('DENIED_COVERAGE_UNAVAILABLE');
    expect(denied.receiptId).toMatch(/^COV-DENY-/);
    expectUnhealthy(await measureActionSession({ ownerId, tenantId, sessionId }));
    const isolated = await measureActionSession({
      ownerId: 'owner-other-tenant', tenantId: 'tenant-other', sessionId: 'other-tenant-session',
    });
    expect(isolated.status).not.toBe('invalid');
  });

  it('labels a plan-step coverage-evidence persistence failure separately from a manifest-store failure', async () => {
    await client.execute({
      sql: "UPDATE agent_plans SET status = 'COMPLETED' WHERE owner_id = 'operator' AND status IN ('ACTIVATING','ACTIVE','SUSPENDED')",
    }).catch(() => undefined);
    const sessionId = 'plan-step-coverage-persist-session';
    const plan = await activateWritePlan(sessionId);
    await client.execute({
      sql: `INSERT INTO z_traj (session_id, velocity, n_stable, drift_dir, sigma_viol, last_m, last_c, last_r, last_s, updated_at)
        VALUES (?, 0.01, 3, 'stable', 0, 0.3, 0.4, 0.3, 0.3, ?)`,
      args: [sessionId, '2026-12-30T00:00:00.000Z'],
    });
    const original = clients.current;
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('FROM action_plan_manifests') || sql.includes('INTO action_plan_manifests')
          || sql.includes('INSERT INTO action_coverage_unavailable_evidence')) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return original.execute(statement as never);
      },
      transaction: original.transaction.bind(original),
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    const response = await POST(mcpRequest({
      jsonrpc: '2.0', id: 'plan-step-coverage-persist', method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: {
          path: plan.write.path, branch: 'fix/manifest-producer',
          content: plan.content, message: plan.message, session_id: sessionId,
        },
      },
    }));
    const rendered = JSON.stringify(await parseToolResult(response));
    clients.current = client;
    expect(rendered).toMatch(/coverage_persistence_failed/);
    expect(rendered).toMatch(/DENIED_COVERAGE_UNAVAILABLE/);
    expect(rendered).not.toMatch(/manifest_store_unavailable/);
  });

  it('fails closed instead of deadlocking a nested manifest write', async () => {
    const original = clients.current;
    let nested = false;
    clients.current = {
      execute: original.execute.bind(original),
      transaction: async (mode?: 'read' | 'write') => {
        if (!nested) {
          nested = true;
          await expect(createActionPlanManifest({
            ownerId: 'owner-nested', tenantId: 'tenant-nested', sessionId: 'nested-session',
            manifest: {
              schemaVersion: 1, planId: 'batch:nested:inner', source: 'internal_tool_batch',
              createdAt: '2026-12-31T00:00:00.000Z',
              actions: [{
                actionId: 'batch:0', toolName: 'read_file', target: 'README.md',
                argsHash: 'a'.repeat(64), effectHash: null, parentActionIds: [], evidenceId: 'nested-inner',
              }],
            },
          })).rejects.toThrow('manifest_store_unavailable');
        }
        return original.transaction(mode);
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      await expect(createActionPlanManifest({
        ownerId: 'owner-nested', tenantId: 'tenant-nested', sessionId: 'nested-session',
        manifest: {
          schemaVersion: 1, planId: 'batch:nested:outer', source: 'internal_tool_batch',
          createdAt: '2026-12-31T00:00:00.000Z',
          actions: [{
            actionId: 'batch:0', toolName: 'read_file', target: 'README.md',
            argsHash: 'b'.repeat(64), effectHash: null, parentActionIds: [], evidenceId: 'nested-outer',
          }],
        },
      })).resolves.toMatchObject({ manifest: { planId: 'batch:nested:outer' } });
    } finally {
      clients.current = original;
    }
  });

  // Keep this module-reload test last: vi.resetModules() invalidates the shared module registry.
  it('fails closed when coverage and lifecycle receipt writes fail, including after a fresh instance starts', async () => {
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '1');
    const ownerId = 'owner-cold-start-outage';
    const tenantId = ownerId;
    const sessionId = 'cold-start-outage-session';
    const stored = await ensureInternalBatchManifest({
      ownerId, tenantId, sessionId,
      planId: 'batch:cold-start-outage:1',
      createdAt: '2027-01-01T00:00:00.000Z',
      calls: [
        { toolName: 'read_file', args: { path: 'README.md' } },
        { toolName: 'read_file', args: { path: 'docs/expected.md' } },
      ],
    });
    // Seed real durable history before the outage. The cold-start assertion
    // must cover an existing session, not only an empty receipt stream.
    await withInternalBatchBinding({
      planId: stored.manifest.planId,
      manifestHash: stored.manifestHash,
      planActionId: 'batch:0',
    }, () => executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, async () => 'prior durable read',
      sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
    ));
    const original = clients.current;
    const handler = vi.fn(async () => 'must not execute');
    clients.current = {
      execute: async (statement: { sql: string; args?: unknown[] } | string) => {
        const sql = typeof statement === 'string' ? statement : statement.sql;
        if (sql.includes('INSERT INTO action_plan_manifest_coverage_loss')
          || sql.includes('INSERT INTO action_plan_manifest_coverage_incomplete')
          || sql.includes('INSERT INTO action_coverage_unavailable_evidence')) {
          throw new Error('simulated durable evidence write outage');
        }
        return original.execute(statement as never);
      },
      transaction: async (mode?: 'read' | 'write') => {
        const tx = await original.transaction(mode);
        return {
          execute: async (statement: { sql: string; args?: unknown[] }) => {
            if (statement.sql.includes('INSERT INTO action_receipt_events')) {
              throw new Error('simulated lifecycle receipt write outage');
            }
            return tx.execute(statement as never);
          },
          commit: () => tx.commit(),
          rollback: () => tx.rollback(),
        };
      },
      batch: original.batch.bind(original),
      close: original.close.bind(original),
    } as unknown as Client;
    try {
      await withInternalBatchBinding({
        planId: stored.manifest.planId,
        manifestHash: stored.manifestHash,
        planActionId: 'batch:1',
      }, () => executeGovernedToolStructured(
        'read_file', { path: 'docs/not-in-manifest.md' }, handler,
        sessionId, undefined, 'internal-agent', undefined, 'internal', ownerId, tenantId,
      ));
    } catch {
      // The executor may surface the failed evidence write as a thrown denial.
    } finally {
      clients.current = original;
    }

    expect(handler).not.toHaveBeenCalled();

    // Simulate a new serverless instance: use a new DB client and reload the
    // producer/measurement modules so the old instance's in-memory queue is gone.
    const freshClient = createClient({ url: `file:${join(directory, 'producer.db')}` });
    try {
      clients.current = freshClient;
      await vi.resetModules();
      const { measureActionSession: measureAfterRestart } = await import('../lib/crs/action_runtime_measurement');
      const measurement = await measureAfterRestart({ ownerId, tenantId, sessionId });
      expect(measurement.status).toBe('unavailable');
      expect(measurement.sourceEventCount).toBeGreaterThan(0);
      const continuity = measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C');
      expect(continuity?.status).toBe('measured');
      // The durable manifest still records the second planned action as
      // unexecuted; a cold start must not turn the surviving first receipt
      // into a falsely complete trajectory.
      expect(continuity?.value).toBeLessThan(1);
    } finally {
      clients.current = client;
      await freshClient.close();
    }
  });

});
