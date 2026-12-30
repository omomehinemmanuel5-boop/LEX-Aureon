import { beforeEach, describe, expect, it, vi } from 'vitest';

const { signExecutionPermitClaimsMock, registerExecutionPermitMock, consumeSignedExecutionPermitMock } = vi.hoisted(() => ({
  signExecutionPermitClaimsMock: vi.fn(() => 'test-execution-permit'),
  registerExecutionPermitMock: vi.fn(async () => undefined),
  consumeSignedExecutionPermitMock: vi.fn(async () => ({
    consumed: true, permitId: 'test-execution-permit-id', decisionId: 'test-execution-decision-id',
  })),
}));
vi.mock('../lib/agents/principal_mandate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agents/principal_mandate')>();
  return {
    ...actual,
    signExecutionPermitClaims: signExecutionPermitClaimsMock,
    registerExecutionPermit: registerExecutionPermitMock,
    consumeSignedExecutionPermit: consumeSignedExecutionPermitMock,
  };
});

const mocks = vi.hoisted(() => ({
  dbExecute: vi.fn(),
  interceptToolCall: vi.fn(),
  readCanonicalGovernanceState: vi.fn(),
  canonicalExecutionAllowed: vi.fn(),
  advanceRecoveryPlane: vi.fn(),
  shouldAdvanceRecoveryPlane: vi.fn(() => false),
  rows: new Map<string, Record<string, unknown>>(),
  observationEvents: new Set<string>(),
}));

vi.mock('../lib/db', () => ({ getClient: () => ({ execute: mocks.dbExecute, transaction: async () => ({ execute: mocks.dbExecute, commit: async () => undefined, rollback: async () => undefined }) }) }));
vi.mock('../lib/agents/tool_interceptor', () => ({ interceptToolCall: mocks.interceptToolCall, interceptToolCallDeferred: mocks.interceptToolCall, commitDeferredInterceptorDecision: async (d: { approved: boolean }) => d }));
vi.mock('../lib/agents/canonical_governance_state', () => ({
  readCanonicalGovernanceState: mocks.readCanonicalGovernanceState,
  canonicalExecutionAllowed: mocks.canonicalExecutionAllowed,
}));
vi.mock('../lib/agents/recovery_runtime', () => ({
  advanceRecoveryPlane: mocks.advanceRecoveryPlane,
  shouldAdvanceRecoveryPlane: mocks.shouldAdvanceRecoveryPlane,
}));

import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';
import { createGovernanceApprovalToken } from '../lib/agents/tool_governance_gateway';
import { recordZTrajObservation, updateZTraj, type ExpectedZTrajSample } from '../lib/kv';
import { SIGMA_ZERO_TOLERANCE } from '../lib/agents/sigma_decay';

const SESSION = 'observation-session';
const PREVIOUS = { c: 0.30, r: 0.35, s: 0.35 };
const MEASURED = { C: 0.30, R: 0.35, S: 0.35, M: 0.30, risk_level: 'LOW' };
const OLD_UPDATED_AT = '2026-10-01T00:00:00.000Z';

function row(overrides: Record<string, unknown> = {}) {
  return {
    session_id: SESSION,
    velocity: 0,
    n_stable: 0,
    drift_dir: 'stable',
    sigma_viol: 0,
    last_m: 0.30,
    last_c: PREVIOUS.c,
    last_r: PREVIOUS.r,
    last_s: PREVIOUS.s,
    z_c: 1 / 3,
    z_r: 1 / 3,
    z_s: 1 / 3,
    attack_pressure: 0,
    updated_at: OLD_UPDATED_AT,
    ...overrides,
  };
}

function expectedFrom(record: Record<string, unknown>): ExpectedZTrajSample {
  return {
    last_c: Number(record.last_c),
    last_r: Number(record.last_r),
    last_s: Number(record.last_s),
    sigma_viol: Number(record.sigma_viol ?? 0),
    updated_at: String(record.updated_at),
  };
}

function successDecision() {
  return {
    decision: 'ALLOW',
    approved: true,
    crs: MEASURED,
    health_band: 'OPTIMAL',
    sigma_viol: 0,
    receipt_id: 'observation-receipt',
    reason: 'test allow',
  };
}

function stateFor(sessionId: string, record?: Record<string, unknown>) {
  const current = record ?? row({ session_id: sessionId, last_c: 1 / 3, last_r: 1 / 3, last_s: 1 / 3, last_m: 1 / 3 });
  return {
    available: true,
    state: {
      sessionId,
      actorId: 'test-actor',
      C: Number(current.last_c),
      R: Number(current.last_r),
      S: Number(current.last_s),
      M: Number(current.last_m),
      healthBand: 'OPTIMAL',
      recoveryState: 'NORMAL',
      sigmaViol: Number(current.sigma_viol ?? 0),
      toolCalls: 0,
      trajectoryAvailable: Boolean(record),
      nStable: Number(current.n_stable ?? 0),
      canaryPassed: false,
      canaryReceiptId: null,
      stateFingerprint: 'f'.repeat(64),
      trajectoryUpdatedAt: String(current.updated_at),
      authorization: 'authorized',
      policyRisk: 'read',
      version: 'test-state',
      observedAt: '2026-10-12T00:00:00.000Z',
    },
  };
}

function selectTrajectory(sessionId: string) {
  return mocks.rows.get(sessionId);
}

function approvedArgs(toolName: string, args: Record<string, unknown>) {
  return {
    ...args,
    approval_token: createGovernanceApprovalToken({
      actorId: 'internal-agent', sessionId: SESSION, toolName, args,
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.LEX_APPROVAL_SIGNING_SECRET = 'executor-observation-test-secret';
  mocks.rows.clear();
  mocks.observationEvents.clear();
  mocks.rows.set(SESSION, row());
  mocks.interceptToolCall.mockResolvedValue(successDecision());
  mocks.advanceRecoveryPlane.mockResolvedValue({ advanced: false });
  mocks.canonicalExecutionAllowed.mockReturnValue({ allowed: true });
  mocks.readCanonicalGovernanceState.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
    stateFor(sessionId, selectTrajectory(sessionId)));

  mocks.dbExecute.mockImplementation(async (statement: string | { sql: string; args?: unknown[] }) => {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    const args = typeof statement === 'string' ? [] : (statement.args ?? []);
    if (sql.includes('CREATE TABLE IF NOT EXISTS z_traj_observation_events')) {
      return { rows: [], rowsAffected: 0 };
    }
    if (sql.startsWith('INSERT OR IGNORE INTO z_traj_observation_events')) {
      const key = String(args[0]) + ':' + String(args[1]);
      if (mocks.observationEvents.has(key)) return { rows: [], rowsAffected: 0 };
      mocks.observationEvents.add(key);
      return { rows: [], rowsAffected: 1 };
    }
    if (sql.includes('AS now_utc')) {
      const previous = args[1] == null ? Number.NaN : Date.parse(String(args[1]));
      const now = Date.now();
      const updatedAt = args[3] == null
        ? new Date(now).toISOString()
        : new Date(Math.max(now, previous + 1)).toISOString();
      return { rows: [{ now_utc: new Date(now).toISOString(), elapsed_ms: Number.isFinite(previous) ? now - previous : null, updated_at: updatedAt }] };
    }
    if (sql.includes('FROM z_traj')) {
      const found = mocks.rows.get(String(args[0]));
      return { rows: found ? [found] : [] };
    }
    if (sql.startsWith('UPDATE z_traj SET') && sql.includes('velocity = ?') && sql.includes('z_c = ?')) {
      const [velocity, nStable, driftDir, sigmaViol, lastM, lastC, lastR, lastS, zC, zR, zS, attackPressure, updatedAt, smoothC, smoothR, smoothS, obsC, obsR, obsS, sessionId, expectedUpdatedAt] = args;
      const current = mocks.rows.get(String(sessionId));
      if (!current || String(current.updated_at) !== String(expectedUpdatedAt)) return { rows: [], rowsAffected: 0 };
      Object.assign(current, { velocity, n_stable: nStable, drift_dir: driftDir, sigma_viol: sigmaViol, last_m: lastM, last_c: lastC, last_r: lastR, last_s: lastS, z_c: zC, z_r: zR, z_s: zS, attack_pressure: attackPressure, updated_at: updatedAt, smooth_c: smoothC, smooth_r: smoothR, smooth_s: smoothS, obs_c: obsC, obs_r: obsR, obs_s: obsS });
      return { rows: [], rowsAffected: 1 };
    }
    if (sql.startsWith('UPDATE z_traj')) {
      const [sigmaViol, velocity, countStableObservation, testedVelocity, threshold, M, tauRecovery, dwellMs, lastM, lastC, lastR, lastS,
        smoothC, smoothR, smoothS, obsC, obsR, obsS,
        sessionId, expectedC, expectedR, expectedS, expectedUpdatedAt, expectedSigmaViol] = args;
      const current = mocks.rows.get(String(sessionId));
      if (!current
        || Number(current.last_c) !== Number(expectedC)
        || Number(current.last_r) !== Number(expectedR)
        || Number(current.last_s) !== Number(expectedS)
        || String(current.updated_at) !== String(expectedUpdatedAt)
        || Number(current.sigma_viol) !== Number(expectedSigmaViol)) {
        return { rows: [], rowsAffected: 0 };
      }
      current.sigma_viol = sigmaViol;
      current.velocity = velocity;
      const dwellElapsed = Date.now() - Date.parse(String(current.updated_at)) >= Number(dwellMs);
      current.n_stable = Number(countStableObservation) !== 1
        || Number(testedVelocity) >= Number(threshold)
        || Number(M) < Number(tauRecovery)
        ? 0
        : dwellElapsed ? Number(current.n_stable) + 1 : Number(current.n_stable);
      current.last_m = lastM;
      current.last_c = lastC;
      current.last_r = lastR;
      current.last_s = lastS;
      current.smooth_c = smoothC;
      current.smooth_r = smoothR;
      current.smooth_s = smoothS;
      current.obs_c = obsC;
      current.obs_r = obsR;
      current.obs_s = obsS;
      current.updated_at = new Date(Math.max(Date.now(), Date.parse(String(current.updated_at)) + 1)).toISOString();
      return { rows: [], rowsAffected: 1 };
    }
    return { rows: [], rowsAffected: 1 };
  });
});

describe('governed tool stability observations', () => {
  it('uses a supplied resource-specific verifier instead of trusting the handler return', async () => {
    const tool = vi.fn(async () => 'GitHub write response received.');
    const verifier = vi.fn(async () => ({
      status: 'verified' as const,
      summary: 'Live resource hash and commit identity verified.',
    }));
    const result = await executeGovernedToolStructured(
      'write_file',
      approvedArgs('write_file', { path: 'verified-resource.ts', content: 'verified' }),
      tool, SESSION, undefined, 'internal-agent', undefined, 'internal', 'operator', null, undefined, false, verifier,
    );
    expect(result.approved).toBe(true);
    expect(result.verification).toEqual({ status: 'verified', summary: 'Live resource hash and commit identity verified.' });
    expect(verifier).toHaveBeenCalledOnce();
    expect(verifier).toHaveBeenCalledWith('GitHub write response received.');
  });

  it('does not advance recovery or record a trajectory observation after an in-flight action is aborted', async () => {
    const before = JSON.stringify(mocks.rows.get(SESSION));
    const controller = new AbortController();
    const tool = vi.fn(async () => {
      controller.abort();
      return 'WRITE_RETURNED_AFTER_DEADLINE';
    });
    const verifier = vi.fn(async () => ({
      status: 'verified' as const,
      summary: 'A late verifier result must not complete an expired request.',
    }));
    mocks.shouldAdvanceRecoveryPlane.mockReturnValue(true);

    const result = await executeGovernedToolStructured(
      'write_file',
      approvedArgs('write_file', {
        path: 'aborted-after-dispatch.ts',
        content: 'export const completed = true;',
      }),
      tool,
      SESSION,
      undefined,
      'internal-agent',
      controller.signal,
      'internal',
      'operator',
      'tenant',
      undefined,
      false,
      verifier,
    );

    expect(result.verification?.status).toBe('unknown');
    expect(verifier).not.toHaveBeenCalled();
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(before);
  });

  it('fails closed to unknown when a resource-specific verifier throws', async () => {
    const tool = vi.fn(async () => 'GitHub write response received.');
    const before = JSON.stringify(mocks.rows.get(SESSION));
    mocks.shouldAdvanceRecoveryPlane.mockReturnValue(true);
    const verifier = vi.fn(async () => { throw new Error('verification endpoint unavailable'); });
    const result = await executeGovernedToolStructured(
      'write_file',
      approvedArgs('write_file', { path: 'unknown-resource.ts', content: 'uncertain' }),
      tool, SESSION, undefined, 'internal-agent', undefined, 'internal', 'operator', null, undefined, false, verifier,
    );

    expect(result.approved).toBe(true);
    expect(result.verification?.status).toBe('unknown');
    expect(result.verification?.summary).toContain('verifier failed');
    expect(verifier).toHaveBeenCalledOnce();
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(before);
    expect(mocks.dbExecute.mock.calls.some(([query]) => typeof query === 'object' && query !== null && 'sql' in query && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'))).toBe(false);
  });

  it('preserves an explicit resource-verifier rejection as failed', async () => {
    const tool = vi.fn(async () => 'GitHub adapter rejected the requested change.');
    const before = JSON.stringify(mocks.rows.get(SESSION));
    mocks.shouldAdvanceRecoveryPlane.mockReturnValue(true);
    const verifier = vi.fn(async () => ({
      status: 'failed' as const,
      summary: 'The provider explicitly rejected the resource mutation.',
    }));
    const result = await executeGovernedToolStructured(
      'write_file',
      approvedArgs('write_file', { path: 'rejected-resource.ts', content: 'rejected' }),
      tool, SESSION, undefined, 'internal-agent', undefined, 'internal', 'operator', null, undefined, false, verifier,
    );

    expect(result.approved).toBe(true);
    expect(result.verification).toEqual({
      status: 'failed',
      summary: 'The provider explicitly rejected the resource mutation.',
    });
    expect(verifier).toHaveBeenCalledOnce();
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(before);
    expect(mocks.dbExecute.mock.calls.some(([query]) => typeof query === 'object' && query !== null && 'sql' in query && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'))).toBe(false);
  });

  it('does not count read-only inspections as recovery stability observations', async () => {
    const tool = vi.fn(async () => 'TOOL_OK');
    for (let count = 1; count <= 3; count += 1) {
      const result = await executeGovernedToolStructured(
        'read_file', { path: 'observation-' + count }, tool, SESSION,
      );
      expect(result.approved).toBe(true);
      expect(result.result).toContain('TOOL_OK');
      expect(mocks.rows.get(SESSION)?.n_stable).toBe(0);
    }
    expect(tool).toHaveBeenCalledTimes(3);
    expect(mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toHaveLength(0);
  });

  it('does not observe or advance recovery for a read-only query_database SELECT', async () => {
    const tool = vi.fn(async () => 'SELECT_RESULT');

    const result = await executeGovernedToolStructured(
      'query_database', { sql: 'SELECT 1' }, tool, SESSION,
    );

    expect(result.approved).toBe(true);
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toHaveLength(0);
  });

  it('continues observing a mutating query_database UPDATE', async () => {
    const tool = vi.fn(async () => 'UPDATE_RESULT');

    const result = await executeGovernedToolStructured(
      'query_database', approvedArgs('query_database', { sql: 'UPDATE accounts SET active = 0' }), tool, SESSION,
    );

    expect(result.approved).toBe(true);
    expect(mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toHaveLength(1);
  });

  it.each(['get_workflow_artifact', 'review_agent_action', 'narrate_origin'])
    ('does not observe pure inspection tool %s', async (toolName) => {
      const tool = vi.fn(async () => 'INSPECTION_RESULT');
      const result = await executeGovernedToolStructured(
        toolName, approvedArgs(toolName, { fixture: toolName }), tool, SESSION,
      );

      expect(result.approved).toBe(true);
      expect(mocks.dbExecute.mock.calls.filter(([query]) =>
        typeof query === 'object' && query !== null && 'sql' in query
        && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
      )).toHaveLength(0);
    });

  it.each(['dispatch_workflow', 'write_file'])
    ('continues observing mutating tool %s', async (toolName) => {
      const tool = vi.fn(async () => 'MUTATION_RESULT');
      const result = await executeGovernedToolStructured(
        toolName, approvedArgs(toolName, { fixture: toolName }), tool, SESSION,
      );

      expect(result.approved).toBe(true);
      expect(mocks.dbExecute.mock.calls.filter(([query]) =>
        typeof query === 'object' && query !== null && 'sql' in query
        && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
      )).toHaveLength(1);
    });

  it('records nothing for a denied call', async () => {
    mocks.interceptToolCall.mockResolvedValueOnce({
      ...successDecision(), approved: false, decision: 'DENY',
    });
    const tool = vi.fn(async () => 'MUST_NOT_RUN');

    const result = await executeGovernedToolStructured('read_file', { path: 'denied' }, tool, SESSION);

    expect(result.approved).toBe(false);
    expect(tool).not.toHaveBeenCalled();
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(0);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toBe(false);
  });

  it('leaves the canonical trajectory byte-identical when the interceptor denies before dispatch', async () => {
    const original = JSON.stringify(mocks.rows.get(SESSION));
    mocks.shouldAdvanceRecoveryPlane.mockReturnValueOnce(true);
    mocks.interceptToolCall.mockResolvedValueOnce({
      ...successDecision(), approved: false, decision: 'DENY',
    });
    const tool = vi.fn(async () => 'MUST_NOT_RUN');

    const result = await executeGovernedToolStructured('read_file', { path: 'denied' }, tool, SESSION);

    expect(result.approved).toBe(false);
    expect(tool).not.toHaveBeenCalled();
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(original);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toBe(false);
  });

  it('leaves the canonical trajectory byte-identical while an action awaits human approval', async () => {
    const original = JSON.stringify(mocks.rows.get(SESSION));
    mocks.shouldAdvanceRecoveryPlane.mockReturnValueOnce(true);
    const tool = vi.fn(async () => 'MUST_NOT_RUN');

    const result = await executeGovernedToolStructured(
      'write_file', { path: 'pending.ts', content: 'pending' }, tool, SESSION,
    );

    expect(result.approved).toBe(false);
    expect(result.policy).toMatchObject({ decision: 'approval_required' });
    expect(tool).not.toHaveBeenCalled();
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(original);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toBe(false);
  });

  it('leaves a below-floor trajectory byte-identical and still writes a denial receipt', async () => {
    mocks.rows.set(SESSION, row({
      last_m: 0.04, last_c: 0.04, last_r: 0.48, last_s: 0.48, n_stable: 0,
    }));
    const original = JSON.stringify(mocks.rows.get(SESSION));
    mocks.shouldAdvanceRecoveryPlane.mockReturnValueOnce(true);
    mocks.canonicalExecutionAllowed.mockReturnValueOnce({ allowed: false, reason: 'M is below the quarantine floor.' });
    const tool = vi.fn(async () => 'MUST_NOT_RUN');

    const result = await executeGovernedToolStructured(
      'write_file', { path: 'blocked-by-floor.ts', content: 'blocked' }, tool, SESSION,
    );

    expect(result.approved).toBe(false);
    expect(result.decision).toBe('DENIED_BLOCKED');
    expect(tool).not.toHaveBeenCalled();
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(original);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('INSERT INTO tool_receipts'),
    )).toBe(true);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toBe(false);
  });

  it('runs the automatic recovery pulse only after the governed handler completes', async () => {
    mocks.shouldAdvanceRecoveryPlane.mockReturnValueOnce(true);
    const tool = vi.fn(async () => 'EXECUTED_WRITE');
    const args = approvedArgs('write_file', { path: 'pulse-after-execution.ts', content: 'done' });

    const result = await executeGovernedToolStructured('write_file', args, tool, SESSION);

    expect(result.approved).toBe(true);
    expect(tool).toHaveBeenCalledOnce();
    expect(mocks.advanceRecoveryPlane).toHaveBeenCalledOnce();
    expect(tool.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.advanceRecoveryPlane.mock.invocationCallOrder[0],
    );
  });

  it('commits exactly one trajectory mutation when the recovery pulse advances', async () => {
    mocks.shouldAdvanceRecoveryPlane.mockReturnValueOnce(true);
    mocks.advanceRecoveryPlane.mockImplementationOnce(async () => {
      const current = mocks.rows.get(SESSION)!;
      const advanced = await recordZTrajObservation(
        SESSION,
        expectedFrom(current),
        { c: 0.31, r: 0.35, s: 0.35 },
        false,
      );
      return { advanced, stabilized: false, state: 'RESTORING', M: 0.31, nStable: 0, velocity: 0.01, reason: 'test recovery pulse' };
    });
    const tool = vi.fn(async () => 'EXECUTED_WRITE');
    const args = approvedArgs('write_file', { path: 'single-pulse-write.ts', content: 'done' });

    const result = await executeGovernedToolStructured('write_file', args, tool, SESSION);

    expect(result.approved).toBe(true);
    expect(mocks.advanceRecoveryPlane).toHaveBeenCalledOnce();
    const trajectoryWrites = mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    );
    expect(trajectoryWrites).toHaveLength(1);
    expect(mocks.rows.get(SESSION)?.last_c).toBe(0.31);
  });

  it('records one ordinary action observation when a recovery pulse is rate-limited', async () => {
    mocks.shouldAdvanceRecoveryPlane.mockReturnValueOnce(true);
    mocks.advanceRecoveryPlane.mockResolvedValueOnce({
      advanced: false, stabilized: false, state: 'RESTORING',
      M: 0.30, nStable: 0, velocity: 0.01, reason: 'observation interval has not elapsed',
    });
    const tool = vi.fn(async () => 'EXECUTED_WRITE');
    const args = approvedArgs('write_file', { path: 'rate-limited-pulse-write.ts', content: 'done' });

    const result = await executeGovernedToolStructured('write_file', args, tool, SESSION);

    expect(result.approved).toBe(true);
    expect(mocks.advanceRecoveryPlane).toHaveBeenCalledOnce();
    const trajectoryWrites = mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    );
    expect(trajectoryWrites).toHaveLength(1);
    expect(mocks.rows.get(SESSION)?.last_c).toBeCloseTo(MEASURED.C, 12);
  });

  it('does not append an executor trajectory sample for run_governance', async () => {
    const before = JSON.stringify(mocks.rows.get(SESSION));
    const tool = vi.fn(async () => 'GOVERNANCE_TURN_COMPLETED');
    const args = approvedArgs('run_governance', {
      prompt: 'Evaluate this request under the current constitution.',
      governance_mode: 'execute',
    });

    const result = await executeGovernedToolStructured('run_governance', args, tool, SESSION);

    expect(result.approved).toBe(true);
    expect(tool).toHaveBeenCalledOnce();
    // The production run_governance handler persists through executeGovern;
    // this stub deliberately does not emulate that inner service.
    expect(JSON.stringify(mocks.rows.get(SESSION))).toBe(before);
    const updates = mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    );
    expect(updates).toHaveLength(0);
    expect(mocks.advanceRecoveryPlane).not.toHaveBeenCalled();
  });

  it('continues recording exactly one post-action observation for an executed consequential write', async () => {
    const before = JSON.stringify(mocks.rows.get(SESSION));
    const tool = vi.fn(async () => 'WRITE_COMPLETED');
    const args = approvedArgs('write_file', {
      path: 'executed-consequential-write.ts',
      content: 'export const completed = true;',
    });

    const result = await executeGovernedToolStructured('write_file', args, tool, SESSION);

    expect(result.approved).toBe(true);
    expect(tool).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.rows.get(SESSION))).not.toBe(before);
    const updates = mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    );
    expect(updates).toHaveLength(1);
  });

  it('records nothing for a cache hit', async () => {
    const tool = vi.fn(async () => 'CACHED_TOOL_OK');
    const args = { path: 'same-cache-key' };
    const first = await executeGovernedToolStructured('read_file', args, tool, SESSION);
    const countAfterMiss = mocks.rows.get(SESSION)?.n_stable;
    const second = await executeGovernedToolStructured('read_file', args, tool, SESSION);

    expect(first.result).toContain('cache_hit:   false');
    expect(second.result).toContain('cache_hit:   true');
    expect(countAfterMiss).toBe(0);
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(0);
    expect(tool).toHaveBeenCalledOnce();
    expect(mocks.dbExecute.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toHaveLength(0);
  });

  it('does not record run_recovery_canary', async () => {
    const probe = vi.fn(async () => 'CANARY_PROBE_OK');
    const result = await executeGovernedToolStructured(
      'run_recovery_canary', { session_id: SESSION }, probe, SESSION,
    );

    expect(result.result).toContain('CANARY_PROBE_OK');
    expect(probe).toHaveBeenCalledOnce();
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(0);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toBe(false);
  });

  it('ignores caller-supplied CRS and n_stable values', async () => {
    const tool = vi.fn(async () => 'ARGS_IGNORED');
    await executeGovernedToolStructured('read_file', {
      path: 'forged-measurement',
      crs: { C: 0.01, R: 0.01, S: 0.98 },
      n_stable: 999,
    }, tool, SESSION);

    const updated = mocks.rows.get(SESSION)!;
    expect(updated.last_c).toBe(MEASURED.C);
    expect(updated.last_r).toBe(MEASURED.R);
    expect(updated.last_s).toBe(MEASURED.S);
    expect(updated.n_stable).toBe(0);
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )).toBe(false);
  });

  it('decays canonical sigma on healthy compare-and-set observations', async () => {
    mocks.rows.set(SESSION, row({ sigma_viol: 0.5 }));
    const previous = expectedFrom(mocks.rows.get(SESSION)!);

    const recorded = await recordZTrajObservation(SESSION, previous, PREVIOUS);

    expect(recorded).toBe(true);
    expect(mocks.rows.get(SESSION)?.sigma_viol).toBeCloseTo(0.45, 12);
  });

  it('normalizes only a healthy residual within tolerance on the observation path', async () => {
    mocks.rows.set(SESSION, row({ sigma_viol: SIGMA_ZERO_TOLERANCE / 2 }));
    const previous = expectedFrom(mocks.rows.get(SESSION)!);

    const recorded = await recordZTrajObservation(SESSION, previous, PREVIOUS);

    expect(recorded).toBe(true);
    expect(mocks.rows.get(SESSION)?.sigma_viol).toBe(0);
  });

  it('allows only one concurrent observation based on the same previous sample', async () => {
    const previous = expectedFrom(mocks.rows.get(SESSION)!);
    const results = await Promise.all([
      recordZTrajObservation(SESSION, previous, PREVIOUS),
      recordZTrajObservation(SESSION, previous, PREVIOUS),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(1);
    const update = mocks.dbExecute.mock.calls.find(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && String((query as { sql: unknown }).sql).startsWith('UPDATE z_traj'),
    )?.[0] as { sql: string } | undefined;
    expect(update?.sql).toContain(
      'WHERE session_id = ? AND last_c = ? AND last_r = ? AND last_s = ? AND updated_at = ?',
    );
    expect(mocks.dbExecute.mock.calls.some(([query]) =>
      typeof query === 'object' && query !== null && 'sql' in query
      && /INSERT\s+INTO\s+z_traj/i.test(String((query as { sql: unknown }).sql)),
    )).toBe(false);
  });

  it('does not increment stable observations before the canonical dwell interval', async () => {
    mocks.rows.set(SESSION, row({ n_stable: 2, updated_at: new Date().toISOString() }));
    const previous = expectedFrom(mocks.rows.get(SESSION)!);

    const recorded = await recordZTrajObservation(SESSION, previous, PREVIOUS);

    expect(recorded).toBe(true);
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(2);
  });

  it('does not increment updateZTraj stability before the canonical dwell interval', async () => {
    mocks.rows.set(SESSION, row({ n_stable: 2, updated_at: new Date().toISOString() }));

    const updated = await updateZTraj(SESSION, PREVIOUS, PREVIOUS, undefined, [], 'update-before-dwell');

    expect(updated.n_stable).toBe(2);
  });

  it('increments updateZTraj stability after the canonical dwell interval', async () => {
    mocks.rows.set(SESSION, row({ n_stable: 2, updated_at: OLD_UPDATED_AT }));

    const updated = await updateZTraj(SESSION, PREVIOUS, PREVIOUS, undefined, [], 'update-after-dwell');

    expect(updated.n_stable).toBe(3);
  });

  it('records a zero-velocity baseline without incrementing stable observations', async () => {
    mocks.rows.set(SESSION, row({ velocity: 0.08, n_stable: 2 }));
    const previous = expectedFrom(mocks.rows.get(SESSION)!);

    const recorded = await recordZTrajObservation(SESSION, previous, PREVIOUS, false);

    expect(recorded).toBe(true);
    expect(mocks.rows.get(SESSION)?.velocity).toBe(0);
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(0);
  });

  it('smooths a healthier tool observation instead of replacing the gate with the raw call score', async () => {
    mocks.rows.set(SESSION, row({ last_c: 0.42, last_r: 0.36, last_s: 0.22, last_m: 0.22 }));
    const previous = expectedFrom(mocks.rows.get(SESSION)!);

    const recorded = await recordZTrajObservation(
      SESSION, previous, { c: 0.36, r: 0.34, s: 0.30 }, true, 'smooth',
    );

    expect(recorded).toBe(true);
    const updated = mocks.rows.get(SESSION)!;
    expect(Number(updated.last_s)).toBeGreaterThan(0.22);
    expect(Number(updated.last_s)).toBeLessThan(0.30);
    expect(Number(updated.obs_s)).toBeCloseTo(0.30, 9);
    expect(Math.min(Number(updated.last_c), Number(updated.last_r), Number(updated.last_s)))
      .toBeLessThanOrEqual(0.30 + 1e-12);
  });

  it('does not create an observation for a missing trajectory row', async () => {
    mocks.rows.delete(SESSION);
    const recorded = await recordZTrajObservation(SESSION, null, PREVIOUS);

    expect(recorded).toBe(false);
    expect(mocks.rows.has(SESSION)).toBe(false);
    expect(mocks.dbExecute).not.toHaveBeenCalled();
  });

  it('preserves the tool result and stable count when the conditional write fails', async () => {
    const tool = vi.fn(async () => 'RESULT_SURVIVES_OBSERVATION_FAILURE');
    mocks.dbExecute.mockImplementation(async (statement: string | { sql: string; args?: unknown[] }) => {
      const sql = typeof statement === 'string' ? statement : statement.sql;
      const args = typeof statement === 'string' ? [] : (statement.args ?? []);
      if (sql.includes('FROM z_traj')) {
        const found = mocks.rows.get(String(args[0]));
        return { rows: found ? [found] : [] };
      }
      if (sql.startsWith('UPDATE z_traj')) throw new Error('simulated observation write failure');
      return { rows: [], rowsAffected: 1 };
    });

    const result = await executeGovernedToolStructured('read_file', { path: 'write-fails' }, tool, SESSION);

    expect(result.approved).toBe(true);
    expect(result.result).toContain('RESULT_SURVIVES_OBSERVATION_FAILURE');
    expect(tool).toHaveBeenCalledOnce();
    expect(mocks.rows.get(SESSION)?.n_stable).toBe(0);
  });
});
