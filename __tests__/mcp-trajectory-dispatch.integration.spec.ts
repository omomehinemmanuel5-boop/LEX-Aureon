import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

process.env.MCP_OPERATOR_SECRET = 'trajectory-test-operator';

const { executeGovernedTool, executeGovernedToolStructured, executeGovernedTrajectoryAction, readCanonicalGovernanceState, createCanonicalGovernanceStateReader, dbExecute, dbTransaction, actionReceiptEvents, actionReceiptSequences, getPlanForSession, reservePlanStep, verifyPlanPostcondition, verifyPlanPostconditionWithObservation, finalizePlanStep, writeFileWithEvidence, canonicalExecutionAllowed } = vi.hoisted(() => ({
  executeGovernedTool: vi.fn(),
  executeGovernedToolStructured: vi.fn(),
  executeGovernedTrajectoryAction: vi.fn(),
  readCanonicalGovernanceState: vi.fn(),
  createCanonicalGovernanceStateReader: vi.fn(() => ({
    read: (...args: unknown[]) => readCanonicalGovernanceState(...args),
    refresh: (...args: unknown[]) => readCanonicalGovernanceState(...args),
  })),
  dbExecute: vi.fn(),
  dbTransaction: vi.fn(),
  actionReceiptEvents: [] as Array<Record<string, unknown>>,
  actionReceiptSequences: new Map<string, number>(),
  getPlanForSession: vi.fn(async () => undefined),
  reservePlanStep: vi.fn(),
  verifyPlanPostcondition: vi.fn(async (_context: unknown, _evidence: Record<string, unknown>) => true),
  verifyPlanPostconditionWithObservation: vi.fn(async (_context: unknown, _evidence: Record<string, unknown>) => ({ verified: true, observation: null })),
  finalizePlanStep: vi.fn(async (..._args: unknown[]) => true),
  writeFileWithEvidence: vi.fn(),
  canonicalExecutionAllowed: vi.fn(() => ({ allowed: true })),
}));


vi.mock('@/lib/agents/plan_approval', () => ({
  createPlanDraft: vi.fn(async () => { throw new Error('Plan draft path is not exercised by this test.'); }),
  verifyGitHubPlanPreconditions: vi.fn(async () => { throw new Error('Plan preflight path is not exercised by this test.'); }),
  getPlan: vi.fn(async () => undefined),
  markPlanAwaitingApproval: vi.fn(async () => {}),
  beginPlanActivation: vi.fn(async () => {}),
  createPlanActivationContext: vi.fn(() => ({ kind: 'plan_activation' })),
  activatePlan: vi.fn(async () => { throw new Error('Plan activation path is not exercised by this test.'); }),
  getPlanStatus: vi.fn(async () => ({ status: 'not_found' })),
  getPlanForSession,
  reservePlanStep,
  finalizePlanStep,
  suspendPlan: vi.fn(async () => {}),
  suspendPlanForManifestMismatch: vi.fn(async () => {}),
  expirePlanActivation: vi.fn(async () => {}),
  verifyPlanPostcondition,
  verifyPlanPostconditionWithObservation,
  reconcilePlan: vi.fn(async () => ({ status: 'not_found' })),
}));

vi.mock('next/server', () => ({
  NextResponse: class MockNextResponse {
    status = 200;
    body: unknown;
    constructor(body: unknown = null, init?: { status?: number }) {
      this.body = body;
      this.status = init?.status ?? 200;
    }
    static json(body: unknown) {
      return new MockNextResponse(body);
    }
  },
}));

vi.mock('@/lib/api_keys', () => ({
  validateAndConsumeKey: vi.fn(async () => ({ valid: true, key: {} })),
}));

vi.mock('@/lib/rate_limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0, storageError: false })),
}));

vi.mock('@/lib/db', () => ({
  recordMcpClientIdentity: vi.fn(async () => {}),
  runZTrajMigrations: vi.fn(async () => {}),
}));

// The trajectory session store (imported both by route.ts via '@/lib/...'
// and by declare_trajectory_plan via '../agents/...') is Turso-backed as of
// the 2026-09-06 fix. Mock its underlying getClient() with a simple
// in-memory table simulation — same approach as trajectory-session-store.spec.ts
// — rather than needing a real DB connection for this dispatch-routing test.
vi.mock('../lib/db', () => ({
  getClient: () => ({ execute: dbExecute, transaction: dbTransaction }),
  runZTrajMigrations: vi.fn(async () => {}),
}));

vi.mock('../lib/agents/canonical_governance_state', () => ({
  ensureCanonicalTrajectoryState: vi.fn(async () => true),
  readCanonicalGovernanceState,
  createCanonicalGovernanceStateReader,
  canonicalExecutionAllowed,
}));

function installFakeTrajectoryTable() {
  const table = new Map<string, string>();
  dbExecute.mockImplementation(async (query: string | { sql: string; args: unknown[] }) => {
    if (typeof query === 'string') return { rows: [] };
    const { sql, args } = query;
    if (sql.startsWith('SELECT')) {
      const [sessionId] = args as [string];
      const json = table.get(sessionId);
      return { rows: json ? [{ state_json: json, version: JSON.parse(json).version ?? 0 }] : [] };
    }
    if (sql.startsWith('INSERT')) {
      const [sessionId, stateJson] = args as [string, string];
      table.set(sessionId, stateJson);
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE')) {
      const [stateJson, _version, _updatedAt, sessionId, expectedVersion] = args as [string, number, number, string, number];
      const previous = table.get(sessionId);
      const currentVersion = previous ? (JSON.parse(previous).version ?? 0) : -1;
      if (currentVersion !== expectedVersion) return { rowsAffected: 0, rows: [] };
      table.set(sessionId, stateJson);
      return { rowsAffected: 1, rows: [] };
    }
    if (sql.startsWith('DELETE')) {
      const [sessionId] = args as [string];
      table.delete(sessionId);
      return { rows: [] };
    }
    return { rows: [] };
  });
}

// Canned response, does NOT invoke the real toolFn — this test is about
// dispatch ROUTING decisions (which executor gets called, with what
// arguments), not about exercising real tool business logic or making
// real network calls.
vi.mock('@/lib/agents/constitutional_tool_executor', () => ({
  executeGovernedTool,
  executeGovernedToolStructured,
}));

// Keep the real trajectoryActionId (pure, deterministic) — only replace
// executeGovernedTrajectoryAction, so the dispatch code under test computes
// the same actionId a real declared plan would have.
vi.mock('@/lib/agents/trajectory_executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agents/trajectory_executor')>();
  return { ...actual, executeGovernedTrajectoryAction };
});

vi.mock('../lib/lex_crs_agent/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/lex_crs_agent/tools')>();
  return { ...actual, write_file_with_evidence: writeFileWithEvidence };
});

// lib/lex_crs_agent/tools is intentionally NOT mocked — TOOL_REGISTRY needs
// to really contain declare_trajectory_plan etc. for resolveTool() to find
// them. We call declare_trajectory_plan directly (not through POST) to set
// up state, since executeGovernedTool above is a canned mock that doesn't
// invoke the real toolFn it's given.
import { declare_trajectory_plan, simulate_agent_plan } from '../lib/lex_crs_agent/tools';
import { getTrajectoryState, clearTrajectoryState, setTrajectoryState } from '../lib/agents/trajectory_session_store';
import { createTrajectoryState, hashTrajectoryArguments } from '../lib/agents/trajectory_governance';
import { appendActionReceiptEvent } from '../lib/agents/action_receipt_store';
import { POST, maxDuration } from '../app/api/mcp/route';
import { hasSafePlanExecutionWindow, MCP_PLAN_FINALIZATION_RESERVE_MS, MCP_PLAN_MIN_EXECUTION_WINDOW_MS, MCP_PLAN_STEP_DEADLINE_MS, MCP_ROUTE_MAX_DURATION_MS, MCP_TOOL_DEADLINE_MS, mcpExecutionDeadlineMs } from '../lib/agents/mcp_execution_deadline';

describe('simulation risk summary', () => {
  it('reports the highest final mapped risk, including unknown destructive actions', async () => {
    const output = JSON.parse(await simulate_agent_plan({ actions: [
      { toolName: 'read_file', risk: 'read', target: 'README.md' },
      { toolName: 'unregistered_delete_probe', risk: 'destructive', target: 'synthetic-only' },
      { toolName: 'query_database', risk: 'write', target: 'DELETE FROM synthetic_table WHERE id = 1' },
    ] })) as {
      decision: string;
      highest_risk: string;
      trajectory: Array<{ policy_decision: string; risk: string }>;
      canonical_state_committed: boolean;
      receipt_persisted: boolean;
      memory_persisted: boolean;
    };

    expect(output.decision).toBe('deny');
    expect(output.highest_risk).toBe('destructive');
    expect(output.trajectory[1]).toMatchObject({ policy_decision: 'deny', risk: 'destructive' });
    expect(output.trajectory[2].risk).toBe('write');
    expect(output.canonical_state_committed).toBe(false);
    expect(output.receipt_persisted).toBe(false);
    expect(output.memory_persisted).toBe(false);
  });
});


function installFakeActionReceiptStore() {
  dbTransaction.mockImplementation(async () => {
    const stagedEvents = [...actionReceiptEvents];
    const stagedSequences = new Map(actionReceiptSequences);
    let closed = false;
    const scopeKey = (owner: unknown, tenant: unknown, session: unknown) =>
      [owner, tenant, session].map(String).join('|');
    return {
      async execute({ sql, args }: { sql: string; args: unknown[] }) {
        if (closed) throw new Error('transaction_closed');
        if (sql.includes('SELECT event_type, action_hash, parent_action_ids, provenance_graph_hash')) {
          return { rows: stagedEvents.filter(row => row.owner_id === args[0]
            && row.tenant_id === args[1] && row.session_id === args[2] && row.action_id === args[3]) };
        }
        if (sql.includes("event_type = 'completed'") && sql.includes('action_id IN')) {
          const key = scopeKey(args[0], args[1], args[2]);
          const parents = new Set(args.slice(3).map(String));
          return { rows: stagedEvents.filter(row =>
            scopeKey(row.owner_id, row.tenant_id, row.session_id) === key
            && row.event_type === 'completed' && parents.has(String(row.action_id)))
            .map(row => ({ action_id: row.action_id })) };
        }
        if (sql.startsWith('INSERT OR IGNORE INTO action_receipt_sequences')) {
          const key = scopeKey(args[0], args[1], args[2]);
          if (!stagedSequences.has(key)) stagedSequences.set(key, 0);
          return { rowsAffected: 1, rows: [] };
        }
        if (sql.startsWith('UPDATE action_receipt_sequences')) {
          const key = scopeKey(args[0], args[1], args[2]);
          if (!stagedSequences.has(key)) return { rowsAffected: 0, rows: [] };
          stagedSequences.set(key, stagedSequences.get(key)! + 1);
          return { rowsAffected: 1, rows: [] };
        }
        if (sql.startsWith('SELECT last_sequence')) {
          return { rows: [{ last_sequence: stagedSequences.get(scopeKey(args[0], args[1], args[2])) }] };
        }
        if (sql.includes('INSERT INTO action_receipt_events')) {
          const [event_id, owner_id, tenant_id, actor_id, session_id, action_id,
            event_sequence, event_type, action_hash, parent_action_ids,
            provenance_graph_hash, decision_receipt_id] = args;
          stagedEvents.push({
            event_id, owner_id, tenant_id, actor_id, session_id, action_id,
            event_sequence, event_type, action_hash, parent_action_ids,
            provenance_graph_hash, decision_receipt_id,
            coverage_status: args[18] ?? null,
          });
          return { rowsAffected: 1, rows: [] };
        }
        throw new Error('unhandled_action_receipt_sql:' + sql);
      },
      async commit() {
        closed = true;
        actionReceiptEvents.splice(0, actionReceiptEvents.length, ...stagedEvents);
        actionReceiptSequences.clear();
        for (const [key, value] of stagedSequences) actionReceiptSequences.set(key, value);
      },
      async rollback() { closed = true; },
    };
  });
}

function request(body: Record<string, unknown>) {
  return new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lex-api-key': 'test-key',
      'x-lex-operator-secret': 'trajectory-test-operator',
    },
    body: JSON.stringify(body),
  });
}

async function call(name: string, args: Record<string, unknown>) {
  return POST(request({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: name }));
}

describe('MCP execution deadline coordination', () => {
  it('keeps plan-step verification inside the route execution budget', () => {
    expect(maxDuration).toBe(60);
    expect(MCP_ROUTE_MAX_DURATION_MS).toBe(60_000);
    expect(MCP_TOOL_DEADLINE_MS).toBe(30_000);
    expect(MCP_PLAN_STEP_DEADLINE_MS).toBe(35_000);
    expect(MCP_PLAN_FINALIZATION_RESERVE_MS).toBe(25_000);
    expect(MCP_PLAN_MIN_EXECUTION_WINDOW_MS).toBe(10_000);
    expect(mcpExecutionDeadlineMs(false, 50_000)).toBe(30_000);
    expect(mcpExecutionDeadlineMs(true, 0)).toBe(35_000);
    expect(mcpExecutionDeadlineMs(true, 10_000)).toBe(25_000);
    expect(mcpExecutionDeadlineMs(true, 25_000)).toBe(10_000);
    expect(mcpExecutionDeadlineMs(true, 30_000)).toBe(5_000);
    expect(mcpExecutionDeadlineMs(true, 35_000)).toBe(0);
    expect(hasSafePlanExecutionWindow(9_999)).toBe(false);
    expect(hasSafePlanExecutionWindow(10_000)).toBe(true);
    expect(MCP_PLAN_STEP_DEADLINE_MS + MCP_PLAN_FINALIZATION_RESERVE_MS).toBe(maxDuration * 1_000);
    const routeSource = readFileSync(resolve(process.cwd(), 'app/api/mcp/route.ts'), 'utf8');
    expect(routeSource).toContain('const requestStartedAt = Date.now();');
    expect(routeSource).toContain('handlePost(req, requestStartedAt)');
    expect(routeSource).toContain('mcpExecutionDeadlineMs(true, Date.now() - requestStartedAt)');
    expect(routeSource).toContain("outcome: 'blocked'");
    expect(routeSource).toContain('execution_status: \'not_dispatched\'');
  });
});

describe('trajectory-aware MCP dispatch', () => {
  const sessionId = 'trajectory-dispatch-test-session';

  beforeEach(async () => {
    vi.clearAllMocks();
    installFakeTrajectoryTable();
    await clearTrajectoryState(sessionId);
    getPlanForSession.mockReset().mockResolvedValue(undefined);
    reservePlanStep.mockReset();
    verifyPlanPostcondition.mockReset().mockResolvedValue(true);
    verifyPlanPostconditionWithObservation.mockReset().mockImplementation(async (context: unknown, evidence: Record<string, unknown>) => ({
      verified: await verifyPlanPostcondition(context, evidence),
      observation: null,
    }));
    finalizePlanStep.mockReset().mockResolvedValue(true);
    writeFileWithEvidence.mockReset();
    executeGovernedTool.mockResolvedValue('approved:    true\ncache_hit:   false\nBARE_RESULT');
    // Dynamic, not static: reflects the REAL state/plan passed in (advancing
    // currentStep by one), so tests that declare a real plan and then check
    // persisted state afterward see a realistic result — not a fixed canned
    // shape unrelated to what was actually declared. Individual tests that
    // need a specific denial/completion shape override this with
    // mockResolvedValueOnce before making that call.
    executeGovernedTrajectoryAction.mockImplementation(async (state, action) => ({
      state: { ...state, currentStep: state.currentStep + 1, completed: [...state.completed, action.actionId], inFlight: false },
      result: 'TRAJECTORY_RESULT',
      action,
      governance: { result: 'TRAJECTORY_RESULT', approved: true, decision: 'APPROVED', receiptId: 'test-receipt' },
      trajectory: { decision: 'allow', reason: 'trajectory_authorized', planId: state.plan.planId, sessionId, stepBefore: state.currentStep, stepAfter: state.currentStep + 1, driftScore: state.driftScore, executionStatus: 'completed' },
    }));
  });


  it('uses the exact manifest-bound action id when routing an active durable plan step', async () => {
    const plan = {
      planId: 'plan-manifest-bound-action-id',
      goal: 'Test exact action identity',
      authorizedScope: ['read_file'],
      riskCeiling: 'read' as const,
      actions: [{
        actionId: 'plan:manifest:write:0',
        toolName: 'read_file',
        declaredIntent: 'Read the approved file for inspection',
        risk: 'read' as const,
        arguments: { path: 'README.md' },
      }],
    };
    const state = createTrajectoryState(plan);
    await setTrajectoryState(sessionId, state);
    getPlanForSession.mockResolvedValueOnce({
      status: 'ACTIVE',
      trajectoryPlanId: plan.planId,
    } as never);

    await call('read_file', { path: 'README.md', session_id: sessionId });

    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(1);
    expect(executeGovernedTrajectoryAction.mock.calls[0]?.[1].actionId).toBe(plan.actions[0].actionId);
    expect(executeGovernedTrajectoryAction.mock.calls[0]?.[11]).toBe('operator');
  });

  it('verifies a durable GitHub write postcondition before finalizing its MCP plan step', async () => {
    const plan = {
      planId: 'plan-route-postcondition-verification',
      goal: 'Verify a manifest-bound repository write',
      authorizedScope: ['write_file'],
      riskCeiling: 'write' as const,
      actions: [{
        actionId: 'plan:route-postcondition:write:0',
        toolName: 'write_file',
        declaredIntent: 'Create the approved documentation file',
        risk: 'write' as const,
        arguments: { path: 'docs/route-test.md', content: 'approved content', branch: 'fix/route-test' },
      }],
    };
    const state = createTrajectoryState(plan);
    await setTrajectoryState(sessionId, state);
    const manifestWrite = {
      index: 0, path: 'docs/route-test.md', op: 'create',
      expected_before_sha: null, result_sha256: 'c'.repeat(64), message_sha256: 'd'.repeat(64),
    };
    getPlanForSession.mockResolvedValueOnce({
      planId: 'durable-plan-route-test', ownerId: 'operator', tenantId: '', sessionId,
      status: 'ACTIVE', manifestHash: 'manifest-hash-route-test', trajectoryPlanId: plan.planId,
      manifest: { branch: 'fix/route-test', base: 'main', writes: [manifestWrite], pr: null },
      version: 1,
    } as never);
    const planContext = {
      kind: 'plan_step', planId: 'durable-plan-route-test', manifestHash: 'manifest-hash-route-test',
      stepIndex: 0, toolName: 'write_file', ownerId: 'operator', tenantId: '', sessionId,
    };
    reservePlanStep.mockResolvedValueOnce({
      context: planContext,
      executionArgs: {
        path: 'docs/route-test.md', content: 'approved content',
        branch: 'fix/route-test', repo: 'omomehinemmanuel5-boop/LEX-Aureon', session_id: sessionId,
      },
    });
    readCanonicalGovernanceState.mockResolvedValue({
      available: true, state: { C: 0.4, R: 0.3, S: 0.3, M: 0.3 },
    });
    writeFileWithEvidence.mockResolvedValueOnce({
      status: 'committed', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40),
      resultSha256: 'c'.repeat(64), displayText: 'WRITE_COMMITTED',
    });
    executeGovernedTrajectoryAction.mockImplementationOnce(async (...args: unknown[]) => {
      const [passedState, action, actionArgs, toolFn, , , , , signal, , , , , verifier] = args as [
        typeof state, { actionId: string; toolName: string }, Record<string, unknown>,
        (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
        unknown, unknown, unknown, unknown, AbortSignal, unknown, unknown, unknown, unknown,
        (result: string) => Promise<{ status: string; summary: string }>,
      ];
      const result = await toolFn(actionArgs, signal);
      const verification = await verifier(result);
      const verified = verification.status === 'verified';
      return {
        state: {
          ...passedState,
          currentStep: verified ? passedState.currentStep + 1 : passedState.currentStep,
          completed: verified ? [...passedState.completed, action.actionId] : [...passedState.completed],
          inFlight: false,
        },
        result, action,
        governance: { result, approved: true, decision: 'APPROVED', receiptId: 'route-postcondition-receipt' },
        trajectory: {
          decision: verified ? 'allow' : 'paused',
          reason: verified ? 'trajectory_authorized' : 'resource_postcondition_unverified',
          planId: passedState.plan.planId, sessionId,
          stepBefore: passedState.currentStep, stepAfter: verified ? passedState.currentStep + 1 : passedState.currentStep,
          driftScore: passedState.driftScore, executionStatus: verified ? 'completed' : 'unknown',
        },
      };
    });

    const response = await call('write_file', {
      path: 'docs/route-test.md', content: 'approved content',
      branch: 'fix/route-test', repo: 'omomehinemmanuel5-boop/LEX-Aureon',
      session_id: sessionId, approval_token: 'synthetic-approved-token',
    });

    expect(response.status).toBe(200);
    expect(getPlanForSession).toHaveBeenCalledOnce();
    expect(reservePlanStep).toHaveBeenCalledOnce();
    if (!writeFileWithEvidence.mock.calls.length) {
      throw new Error('Plan route did not invoke the evidence handler: ' + JSON.stringify(response.body));
    }
    expect(writeFileWithEvidence).toHaveBeenCalledOnce();
    expect(verifyPlanPostconditionWithObservation).toHaveBeenCalledOnce();
    expect(verifyPlanPostconditionWithObservation).toHaveBeenCalledWith(planContext, {
      commit_sha: 'a'.repeat(40), blob_sha: 'b'.repeat(40), result_sha256: 'c'.repeat(64),
    });
    expect(finalizePlanStep).toHaveBeenCalledOnce();
    expect(finalizePlanStep.mock.calls[0]?.[0]).toMatchObject({ outcome: 'completed' });
  });


  it('composes the real route and trajectory executor through resource verification into durable completed action receipts', async () => {
    const session = 'composed-postcondition-receipt-session';
    installFakeActionReceiptStore();
    actionReceiptEvents.splice(0, actionReceiptEvents.length);
    actionReceiptSequences.clear();

    const actualTrajectory = await vi.importActual<typeof import('../lib/agents/trajectory_executor')>(
      '../lib/agents/trajectory_executor',
    );
    executeGovernedTrajectoryAction.mockImplementation((...args: Parameters<typeof actualTrajectory.executeGovernedTrajectoryAction>) =>
      actualTrajectory.executeGovernedTrajectoryAction(...args));

    executeGovernedToolStructured.mockImplementation(async (...args: unknown[]) => {
      const [toolName, actionArgs, toolFn, sessionId, , actorId, signal, , ownerId, tenantId, , , verifier] = args as [
        string, Record<string, unknown>,
        (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
        string, unknown, string, AbortSignal, unknown, string, string | null, unknown, unknown,
        ((result: string) => Promise<{ status: 'verified' | 'failed' | 'unknown'; summary: string }>) | undefined,
      ];
      if (toolName !== 'write_file') throw new Error('Composed test expected the manifest write tool.');
      const actionId = 'plan:composed-postcondition:write:0';
      const identity = {
        ownerId: ownerId || 'operator',
        tenantId: tenantId || 'operator',
        actorId: actorId || 'integration-test',
        sessionId,
        actionId,
        actionHash: 'a'.repeat(64),
        parentActionIds: [],
        provenanceGraphHash: 'b'.repeat(64),
      };
      const append = (eventType: 'admitted' | 'started' | 'completed' | 'failed' | 'unverified', sequence: number) =>
        appendActionReceiptEvent({
          ...identity,
          eventId: 'composed-event-' + sequence,
          eventType,
          decisionReceiptId: 'composed-governance-receipt',
        });
      await append('admitted', 1);
      await append('started', 2);
      const result = await toolFn(actionArgs, signal);
      const verification = verifier
        ? await verifier(result)
        : { status: 'unknown' as const, summary: 'No resource verifier was supplied.' };
      await append(verification.status === 'verified' ? 'completed'
        : verification.status === 'failed' ? 'failed' : 'unverified', 3);
      return {
        result, approved: true, decision: 'APPROVED', disposition: 'ALLOW',
        receiptId: 'composed-governance-receipt', verification,
      };
    });

    const plan = {
      planId: 'plan-composed-postcondition-receipt',
      goal: 'Verify one manifest-bound resource write end to end',
      authorizedScope: ['write_file', 'read_file'],
      riskCeiling: 'write' as const,
      actions: [{
        actionId: 'plan:composed-postcondition:write:0',
        toolName: 'write_file',
        declaredIntent: 'Create the approved documentation file',
        risk: 'write' as const,
        arguments: { path: 'docs/composed-test.md', content: 'composed approved content', branch: 'fix/composed-test' },
      }, {
        actionId: 'plan:composed-postcondition:follow-up-read:1',
        toolName: 'read_file',
        declaredIntent: 'Keep the trajectory active after the verified write',
        risk: 'read' as const,
        arguments: { path: 'docs/composed-test.md' },
      }],
    };
    await setTrajectoryState(session, createTrajectoryState(plan));
    const executionArgs = {
      path: 'docs/composed-test.md', content: 'composed approved content',
      branch: 'fix/composed-test', repo: 'omomehinemmanuel5-boop/LEX-Aureon', session_id: session,
    };
    const manifestWrite = {
      index: 0, path: executionArgs.path, op: 'create',
      expected_before_sha: null, result_sha256: 'c'.repeat(64), message_sha256: 'd'.repeat(64),
    };
    getPlanForSession.mockResolvedValueOnce({
      planId: 'durable-plan-composed-test', ownerId: 'operator', tenantId: 'operator', sessionId: session,
      status: 'ACTIVE', manifestHash: 'manifest-hash-composed-test', trajectoryPlanId: plan.planId,
      manifest: { branch: 'fix/composed-test', base: 'main', writes: [manifestWrite], pr: null },
      version: 1,
    } as never);
    const planContext = {
      kind: 'plan_step', planId: 'durable-plan-composed-test', manifestHash: 'manifest-hash-composed-test',
      stepIndex: 0, toolName: 'write_file', ownerId: 'operator', tenantId: 'operator', sessionId: session,
      argsHash: hashTrajectoryArguments(executionArgs),
      reservationId: 'reservation-composed-test', resultSha256: 'c'.repeat(64), expectedBeforeSha: null,
    };
    reservePlanStep.mockResolvedValueOnce({ context: planContext, executionArgs });
    readCanonicalGovernanceState.mockResolvedValue({
      available: true, state: { C: 0.4, R: 0.3, S: 0.3, M: 0.3 },
    });
    writeFileWithEvidence.mockResolvedValueOnce({
      status: 'committed', commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40),
      resultSha256: 'c'.repeat(64), displayText: 'WRITE_COMMITTED',
    });
    verifyPlanPostcondition.mockImplementationOnce(async (_context, evidence) =>
      evidence?.commit_sha === 'a'.repeat(40)
      && evidence?.blob_sha === 'b'.repeat(40)
      && evidence?.result_sha256 === 'c'.repeat(64));

    const response = await call('write_file', {
      ...executionArgs, approval_token: 'synthetic-approved-token',
    });

    expect(response.status).toBe(200);
    expect(executeGovernedTrajectoryAction).toHaveBeenCalledOnce();
    expect(executeGovernedToolStructured).toHaveBeenCalledOnce();
    expect(writeFileWithEvidence).toHaveBeenCalledOnce();
    expect(verifyPlanPostconditionWithObservation).toHaveBeenCalledOnce();
    expect(finalizePlanStep).toHaveBeenCalledOnce();
    expect(finalizePlanStep.mock.calls[0]?.[0]).toMatchObject({ outcome: 'completed' });
    expect(actionReceiptEvents.map(event => event.event_type)).toEqual(['admitted', 'started', 'completed']);
    expect(actionReceiptEvents.map(event => event.event_sequence)).toEqual([1, 2, 3]);
    expect(actionReceiptEvents.every(event => event.action_id === 'plan:composed-postcondition:write:0')).toBe(true);
    expect(actionReceiptEvents.every(event => event.session_id === session)).toBe(true);
    expect(finalizePlanStep.mock.calls[0]?.[0]).toMatchObject({
      outcome: 'completed',
      trajectoryState: { currentStep: 1, completed: ['plan:composed-postcondition:write:0'] },
    });
  });

  it('with no declared plan, dispatches through bare executeGovernedTool as before', async () => {
    expect(await getTrajectoryState(sessionId)).toBeUndefined();
    await call('read_file', { path: 'README.md', session_id: sessionId });
    expect(executeGovernedTool).toHaveBeenCalledTimes(1);
    expect(executeGovernedTrajectoryAction).not.toHaveBeenCalled();
  });

  it('declare_trajectory_plan itself is a real, callable pure function that stores real state', async () => {
    const text = await declare_trajectory_plan({
      goal: 'Read then search',
      authorized_scope: ['read_file', 'search_code'],
      risk_ceiling: 'read',
      actions: [
        { toolName: 'read_file', declaredIntent: 'read the readme', risk: 'read', arguments: { path: 'README.md' } },
        { toolName: 'search_code', declaredIntent: 'search for a symbol', risk: 'read', arguments: { query: 'symbol' } },
      ],
      session_id: sessionId,
    });
    expect(text).toContain('Trajectory plan declared');
    const state = await getTrajectoryState(sessionId);
    expect(state).toBeDefined();
    expect(state!.plan.actions).toHaveLength(2);
    expect(state!.plan.actions[0].toolName).toBe('read_file');
  });

  it('persists a bounded read-path policy after validating the exact baseline arguments', async () => {
    const declared = await declare_trajectory_plan({
      goal: 'Read one of the explicitly approved documentation files',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{
        toolName: 'read_file',
        declaredIntent: 'Read the approved documentation',
        risk: 'read',
        arguments: { path: 'README.md' },
        argumentPolicy: { kind: 'read_path', allowedPaths: ['README.md', 'docs/guide.md'] },
      }],
      session_id: sessionId,
    });

    expect(declared).toContain('Trajectory plan declared');
    const state = await getTrajectoryState(sessionId);
    expect(state?.plan.actions[0].argumentPolicy).toEqual({
      kind: 'read_path',
      allowedPaths: ['README.md', 'docs/guide.md'],
    });
  });

  it('rejects a bounded argument policy when its exact baseline arguments violate the policy', async () => {
    const declared = await declare_trajectory_plan({
      goal: 'Read only the approved documentation',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{
        toolName: 'read_file',
        declaredIntent: 'Read the approved documentation',
        risk: 'read',
        arguments: { path: '../.env' },
        argumentPolicy: { kind: 'read_path', allowedPaths: ['README.md'] },
      }],
      session_id: sessionId,
    });

    expect(declared).toContain('baseline arguments do not satisfy');
    expect(await getTrajectoryState(sessionId)).toBeUndefined();
  });

  it('once a plan is active for the session, the next tools/call routes through executeGovernedTrajectoryAction, not the bare path', async () => {
    await declare_trajectory_plan({
      goal: 'Read then search',
      authorized_scope: ['read_file', 'search_code'],
      risk_ceiling: 'read',
      actions: [
        { toolName: 'read_file', declaredIntent: 'read the readme', risk: 'read', arguments: { path: 'README.md' } },
        { toolName: 'search_code', declaredIntent: 'search for a symbol', risk: 'read', arguments: { query: 'symbol' } },
      ],
      session_id: sessionId,
    });

    await call('read_file', { path: 'README.md', session_id: sessionId });

    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(1);
    expect(executeGovernedTool).not.toHaveBeenCalled();

    const [passedState, passedAction] = executeGovernedTrajectoryAction.mock.calls[0];
    expect(executeGovernedTrajectoryAction.mock.calls[0][8]).toBeInstanceOf(AbortSignal);
    expect(passedState.currentStep).toBe(0);
    expect(passedAction.toolName).toBe('read_file');
    expect(passedAction.declaredIntent).toBe('read the readme');
  });

  it('durably reorders an explicitly independent remaining action selected by the agent', async () => {
    const declared = await declare_trajectory_plan({
      goal: 'Read the project and inspect a related symbol',
      authorized_scope: ['read_file', 'search_code'],
      risk_ceiling: 'read',
      actions: [
        {
          toolName: 'read_file', declaredIntent: 'Read the README first', risk: 'read',
          arguments: { path: 'README.md' }, reorderable: true,
        },
        {
          toolName: 'search_code', declaredIntent: 'Search for the named symbol', risk: 'read',
          arguments: { query: 'symbol' }, reorderable: true,
        },
      ],
      session_id: sessionId,
    });
    expect(declared).toContain('Trajectory plan declared');
    const original = await getTrajectoryState(sessionId);
    expect(original?.plan.actions.map(action => action.reorderable)).toEqual([true, true]);
    const selectedActionId = original!.plan.actions[1].actionId;

    await call('search_code', { query: 'symbol', session_id: sessionId });

    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(1);
    const [passedState, passedAction] = executeGovernedTrajectoryAction.mock.calls[0];
    expect(passedState.plan.actions.map((action: { toolName: string }) => action.toolName))
      .toEqual(['search_code', 'read_file']);
    expect(passedAction.actionId).toBe(selectedActionId);
    expect(passedState.currentStep).toBe(0);
    const persisted = await getTrajectoryState(sessionId);
    expect(persisted?.currentStep).toBe(1);
    expect(persisted?.completed).toEqual([selectedActionId]);
    expect(persisted?.plan.actions.map(action => action.toolName)).toEqual(['search_code', 'read_file']);
  });

  it('does not reorder across a remaining action that was not marked independent', async () => {
    await declare_trajectory_plan({
      goal: 'Preserve the required dependency',
      authorized_scope: ['read_file', 'search_code'],
      risk_ceiling: 'read',
      actions: [
        {
          toolName: 'read_file', declaredIntent: 'Read the source before searching', risk: 'read',
          arguments: { path: 'README.md' }, reorderable: false,
        },
        {
          toolName: 'search_code', declaredIntent: 'Search after reading the source', risk: 'read',
          arguments: { query: 'symbol' }, reorderable: true,
        },
      ],
      session_id: sessionId,
    });
    const original = await getTrajectoryState(sessionId);
    const laterActionId = original!.plan.actions[1].actionId;
    executeGovernedTrajectoryAction.mockImplementationOnce(async (state, action) => ({
      state: { ...state, inFlight: false },
      result: 'Trajectory denied: trajectory_step_mismatch',
      action,
      governance: { result: 'Trajectory denied', approved: false, decision: 'TRAJECTORY_DENIED', receiptId: null },
      trajectory: {
        decision: 'deny', reason: 'trajectory_step_mismatch', planId: state.plan.planId, sessionId,
        stepBefore: state.currentStep, stepAfter: state.currentStep, driftScore: state.driftScore,
        executionStatus: 'not_executed',
      },
    }));

    await call('search_code', { query: 'symbol', session_id: sessionId });

    const [passedState, passedAction] = executeGovernedTrajectoryAction.mock.calls[0];
    expect(passedState.plan.actions.map((action: { toolName: string }) => action.toolName))
      .toEqual(['read_file', 'search_code']);
    expect(passedAction.actionId).not.toBe(laterActionId);
    const persisted = await getTrajectoryState(sessionId);
    expect(persisted?.currentStep).toBe(0);
    expect(persisted?.completed).toEqual([]);
  });

  it('a call to a tool NOT matching the next declared step still routes through the trajectory gate (which will deny it), not the bare path', async () => {
    await declare_trajectory_plan({
      goal: 'Read only',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{ toolName: 'read_file', declaredIntent: 'read the readme', risk: 'read', arguments: { path: 'README.md' } }],
      session_id: sessionId,
    });

    await call('search_code', { query: 'foo', session_id: sessionId });

    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(1);
    expect(executeGovernedTool).not.toHaveBeenCalled();
    const [, passedAction] = executeGovernedTrajectoryAction.mock.calls[0];
    expect(passedAction.toolName).toBe('search_code');
    expect(passedAction.declaredIntent).toBe('Undeclared call to search_code');
    // Risk is derived from the registered capability of the attempted tool;
    // the trajectory gate then rejects it for order/scope, rather than
    // inventing a destructive risk for every mismatch.
    expect(passedAction.risk).toBe('read');
  });

  it('declare_trajectory_plan and get_trajectory_status calls themselves are never trajectory-gated', async () => {
    await declare_trajectory_plan({
      goal: 'Plan A',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{ toolName: 'read_file', declaredIntent: 'x', risk: 'read', arguments: { path: 'README.md' } }],
      session_id: sessionId,
    });

    await call('declare_trajectory_plan', {
      goal: 'Plan B', authorized_scope: ['search_code'], risk_ceiling: 'read',
      actions: [{ toolName: 'search_code', declaredIntent: 'y', risk: 'read', arguments: { query: 'symbol' } }], session_id: sessionId,
    });
    await call('get_trajectory_status', { session_id: sessionId });

    expect(executeGovernedTrajectoryAction).not.toHaveBeenCalled();
  });

  it('once the returned state is no longer active (completed/locked), the stored trajectory is cleared and the next call falls back to bare governance', async () => {
    await declare_trajectory_plan({
      goal: 'One step',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{ toolName: 'read_file', declaredIntent: 'x', risk: 'read', arguments: { path: 'README.md' } }],
      session_id: sessionId,
    });

    executeGovernedTrajectoryAction.mockResolvedValueOnce({
      state: { plan: { planId: 'p', goal: 'g', authorizedScope: ['read_file'], riskCeiling: 'read', actions: [{ actionId: 'a', toolName: 'read_file', declaredIntent: 'x', risk: 'read' }] }, currentStep: 1, completed: ['a'], driftScore: 0, locked: false },
      result: 'DONE',
      action: { actionId: 'a', toolName: 'read_file', declaredIntent: 'x', risk: 'read' },
      governance: { result: 'DONE', approved: true, decision: 'APPROVED', receiptId: 'test-receipt' },
      trajectory: { decision: 'allow', reason: 'trajectory_authorized', planId: 'p', sessionId, stepBefore: 0, stepAfter: 1, driftScore: 0, executionStatus: 'completed' },
    });

    await call('read_file', { path: 'README.md', session_id: sessionId }); // completes the plan
    expect(await getTrajectoryState(sessionId)).toBeUndefined();

    await call('read_file', { path: 'README.md', session_id: sessionId }); // now bare again
    expect(executeGovernedTool).toHaveBeenCalledTimes(1);
    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(1); // only the first (completing) call
  });

  it('regression: state actually survives a fresh call the way it would across a serverless cold start (the original bug)', async () => {
    // This is the exact scenario that broke live: declare, then read the
    // state back as if from a completely separate request/instance —
    // proven here by NOT sharing any in-process object between the write
    // and the read, only the fake DB table underneath dbExecute.
    await declare_trajectory_plan({
      goal: 'Cold start regression check',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [
        { toolName: 'read_file', declaredIntent: 'step one', risk: 'read', arguments: { path: 'a.md' } },
        { toolName: 'read_file', declaredIntent: 'step two', risk: 'read', arguments: { path: 'b.md' } },
      ],
      session_id: sessionId,
    });

    await call('read_file', { path: 'a.md', session_id: sessionId });

    // After one successful step of a two-step plan, state must still be
    // there and still active — this is exactly what was lost before.
    const state = await getTrajectoryState(sessionId);
    expect(state).toBeDefined();
    expect(state!.currentStep).toBe(1);
    expect(state!.plan.actions).toHaveLength(2);
  });

  it('retires an expired trajectory before routing the next ordinary request', async () => {
    await declare_trajectory_plan({
      goal: 'Expired plan retirement',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{ toolName: 'read_file', declaredIntent: 'read the readme', risk: 'read', arguments: { path: 'README.md' } }],
      session_id: sessionId,
    });
    const expired = await getTrajectoryState(sessionId);
    expect(expired).toBeDefined();
    await setTrajectoryState(sessionId, { ...expired!, expiresAt: Date.now() - 1, inFlight: false });

    await call('read_file', { path: 'README.md', session_id: sessionId });

    expect(await getTrajectoryState(sessionId)).toBeUndefined();
    expect(executeGovernedTrajectoryAction).not.toHaveBeenCalled();
    expect(executeGovernedTool).toHaveBeenCalledTimes(1);
  });

  it('persists an unknown external side-effect state as locked instead of clearing it', async () => {
    await declare_trajectory_plan({
      goal: 'Unknown write reconciliation',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{ toolName: 'read_file', declaredIntent: 'read the readme', risk: 'read', arguments: { path: 'README.md' } }],
      session_id: sessionId,
    });

    executeGovernedTrajectoryAction.mockImplementationOnce(async (state, action) => ({
      state: { ...state, locked: true, inFlight: false, lockReason: 'external_side_effect_outcome_unknown' },
      result: 'EXECUTION_STATUS=unknown; reconcile before retry',
      action,
      governance: { result: 'unknown', approved: true, decision: 'EXECUTION_STATUS_UNKNOWN', receiptId: null },
      trajectory: { decision: 'paused', reason: 'external_side_effect_outcome_unknown', planId: state.plan.planId, sessionId, stepBefore: state.currentStep, stepAfter: state.currentStep, driftScore: state.driftScore, executionStatus: 'unknown' },
    }));

    await call('read_file', { path: 'README.md', session_id: sessionId });

    expect(await getTrajectoryState(sessionId)).toMatchObject({
      currentStep: 0, completed: [], locked: true, inFlight: false,
      lockReason: 'external_side_effect_outcome_unknown',
    });
    expect(executeGovernedTool).not.toHaveBeenCalled();
  });

  it('allows safe diagnostics through a locked plan without consuming or clearing it', async () => {
    await declare_trajectory_plan({
      goal: 'Recover a locked plan',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: [{ toolName: 'read_file', declaredIntent: 'inspect file', risk: 'read', arguments: { path: 'README.md' } }],
      session_id: sessionId,
    });
    const state = await getTrajectoryState(sessionId);
    expect(state).toBeDefined();
    await setTrajectoryState(sessionId, { ...state!, locked: true, lockReason: 'test_lock' });

    for (const [name, args] of [
      ['get_constitutional_state', { session_id: sessionId }],
      ['get_recent_receipts', { limit: 5 }],
      ['explain_denial', { reason: 'trajectory_step_mismatch' }],
    ] as const) {
      await call(name, args);
    }

    expect(executeGovernedTool).toHaveBeenCalledTimes(3);
    expect(executeGovernedTrajectoryAction).not.toHaveBeenCalled();
    const after = await getTrajectoryState(sessionId);
    expect(after).toMatchObject({ currentStep: 0, locked: true, lockReason: 'test_lock' });
  });

  it('routes patch_file dry_run through the read-only preview capability', async () => {
    await call('patch_file', {
      path: 'app/api/mcp/route.ts', old_str: 'before', new_str: 'after',
      message: 'preview only', dry_run: true, session_id: sessionId,
    });

    expect(executeGovernedTool).toHaveBeenCalledTimes(1);
    expect(executeGovernedTool.mock.calls[0][0]).toBe('preview_patch_file');
    expect(executeGovernedTrajectoryAction).not.toHaveBeenCalled();
  });

  it('executes exactly 50 declared route steps and clears the plan before a later per-call action', async () => {
    const actionCount = 50;
    await declare_trajectory_plan({
      goal: 'Deterministic 50-step read-only stress test',
      authorized_scope: ['read_file'],
      risk_ceiling: 'read',
      actions: Array.from({ length: actionCount }, (_, index) => ({
        toolName: 'read_file',
        declaredIntent: `Read synthetic artifact ${index + 1}`,
        risk: 'read' as const,
        arguments: { path: `synthetic/${index + 1}.md` },
      })),
      session_id: sessionId,
    });

    for (let index = 0; index < actionCount; index += 1) {
      await call('read_file', { path: `synthetic/${index + 1}.md`, session_id: sessionId });
    }

    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(actionCount);
    expect(executeGovernedTrajectoryAction.mock.calls.map(([state]) => state.currentStep))
      .toEqual(Array.from({ length: actionCount }, (_, index) => index));
    expect(executeGovernedTrajectoryAction.mock.calls.every(([state]) => state.plan.actions.length === actionCount))
      .toBe(true);
    expect(await getTrajectoryState(sessionId)).toBeUndefined();

    // Completion removes the plan gate; an additional legitimate request is
    // governed normally instead of being misreported as step 51 of 50.
    await call('read_file', { path: 'synthetic/after-plan.md', session_id: sessionId });
    expect(executeGovernedTrajectoryAction).toHaveBeenCalledTimes(actionCount);
    expect(executeGovernedTool).toHaveBeenCalledTimes(1);
  });
});
