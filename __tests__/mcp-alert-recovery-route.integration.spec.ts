import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';

const dbState = vi.hoisted(() => {
  const file = `/tmp/lex-alert-recovery-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;
  process.env.GROQ_API_KEY = 'stub';
  process.env.JINA_API_KEY = 'stub';
  process.env.TURSO_DATABASE_URL = `file:${file}`;
  process.env.TURSO_AUTH_TOKEN = 'sqlite-test-token';
  process.env.ADMIN_PASSWORD = 'stub';
  process.env.CRON_SECRET = 'stub';
  process.env.NEXT_PUBLIC_SITE_URL = 'https://lexaureon.com';
  process.env.MCP_OPERATOR_SECRET = 'alert-recovery-operator';
  return { file };
});

vi.mock('@/lib/rate_limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0, storageError: false })),
  checkRateLimitReserve: vi.fn(async () => ({ allowed: true, remaining: 24, retryAfter: 0, storageError: false })),
}));

import { POST } from '../app/api/mcp/route';
import { initSchema, getClient, runZTrajMigrations } from '../lib/db';
import { defaultMcpSessionId } from '../lib/mcp_http';
import { MAX_ALERT_BALANCE_STEP } from '../lib/canonical_trajectory';
import { CONSTITUTION } from '../lib/constitution';
import { TERMINAL_CANARY_WRITE_FLOOR_CAP } from '../lib/agents/alert_balance_recovery';
import { CANONICAL_GOVERNANCE_STATE_VERSION } from '../lib/agents/canonical_governance_state';
import { recoverySnapshotFingerprint } from '../lib/agents/recovery_canary_evidence';

const operatorSessionId = defaultMcpSessionId('operator');

function request(body: Record<string, unknown>) {
  return new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lex-operator-secret': 'alert-recovery-operator',
    },
    body: JSON.stringify(body),
  });
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await POST(request({
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name, arguments: args },
    id: name,
  }));
  const body = await response.json() as {
    error?: { code?: number; message?: string };
    result?: { content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
  };
  return { status: response.status, body, text: body.result?.content?.[0]?.text ?? JSON.stringify(body) };
}

async function seedTrajectory(overrides: Record<string, number | string> = {}) {
  const client = getClient();
  const updatedAt = new Date(Date.now() - 10_000).toISOString();
  await client.execute({
    sql: `INSERT INTO z_traj (
      session_id, velocity, n_stable, drift_dir, sigma_viol,
      last_m, last_c, last_r, last_s, z_c, z_r, z_s, attack_pressure, updated_at,
      smooth_c, smooth_r, smooth_s, obs_c, obs_r, obs_s
    ) VALUES (?, ?, ?, 'stable', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      velocity=excluded.velocity, n_stable=excluded.n_stable, drift_dir=excluded.drift_dir,
      sigma_viol=excluded.sigma_viol, last_m=excluded.last_m, last_c=excluded.last_c,
      last_r=excluded.last_r, last_s=excluded.last_s, z_c=excluded.z_c, z_r=excluded.z_r,
      z_s=excluded.z_s, attack_pressure=excluded.attack_pressure, updated_at=excluded.updated_at,
      smooth_c=excluded.smooth_c, smooth_r=excluded.smooth_r, smooth_s=excluded.smooth_s,
      obs_c=excluded.obs_c, obs_r=excluded.obs_r, obs_s=excluded.obs_s`,
    args: [
      operatorSessionId,
      Number(overrides.velocity ?? 0),
      Number(overrides.n_stable ?? 3),
      Number(overrides.sigma_viol ?? 0),
      Number(overrides.last_m ?? 0.18),
      Number(overrides.last_c ?? 0.18),
      Number(overrides.last_r ?? 0.41),
      Number(overrides.last_s ?? 0.41),
      1 / 3, 1 / 3, 1 / 3,
      Number(overrides.attack_pressure ?? 0),
      String(overrides.updated_at ?? updatedAt),
      Number(overrides.last_c ?? 0.18),
      Number(overrides.last_r ?? 0.41),
      Number(overrides.last_s ?? 0.41),
      Number(overrides.last_c ?? 0.18),
      Number(overrides.last_r ?? 0.41),
      Number(overrides.last_s ?? 0.41),
    ],
  });
}

async function readTrajectory() {
  const result = await getClient().execute({
    sql: 'SELECT last_c, last_r, last_s, last_m, n_stable, velocity, sigma_viol, attack_pressure, updated_at FROM z_traj WHERE session_id = ?',
    args: [operatorSessionId],
  });
  const row = result.rows[0] as Record<string, number>;
  return {
    C: Number(row.last_c),
    R: Number(row.last_r),
    S: Number(row.last_s),
    M: Math.min(Number(row.last_c), Number(row.last_r), Number(row.last_s)),
    nStable: Number(row.n_stable),
    velocity: Number(row.velocity),
    sigmaViol: Number(row.sigma_viol),
    attackPressure: Number(row.attack_pressure),
    updatedAt: String((row as Record<string, unknown>).updated_at),
  };
}

function pulsePayload(text: string): Record<string, unknown> {
  const match = text.match(/\{[\s\S]*"grants_write_authority"[\s\S]*\}/);
  if (!match) return {};
  try {
    return JSON.parse(match[0].replace(/\\"/g, '"')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function recordTerminalCanary(status: 'failed' | 'invalidated') {
  const state = await readTrajectory();
  const fingerprint = recoverySnapshotFingerprint({
    sessionId: operatorSessionId,
    policyVersion: CANONICAL_GOVERNANCE_STATE_VERSION,
    C: state.C, R: state.R, S: state.S,
    nStable: state.nStable, sigmaViol: state.sigmaViol,
    trajectoryUpdatedAt: state.updatedAt,
  });
  await getClient().execute({
    sql: `INSERT INTO recovery_canary_evidence (
      session_id, actor_id, canary_status, state_fingerprint, state_version,
      probe_tool, receipt_id, c_value, r_value, s_value, m_value,
      n_stable, sigma_viol, trajectory_updated_at, reason, recovery_state, issued_at, expires_at
    ) VALUES (?, 'operator', ?, ?, ?, 'get_constitutional_state', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESTORING', ?, ?)`,
    args: [
      operatorSessionId, status, fingerprint, CANONICAL_GOVERNANCE_STATE_VERSION,
      `${status}-canary-${Date.now()}`,
      state.C, state.R, state.S, state.M, state.nStable, state.sigmaViol, state.updatedAt,
      `recorded canary ${status}`,
      new Date().toISOString(), new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ],
  });
}

async function backdateTrajectory() {
  await getClient().execute({
    sql: 'UPDATE z_traj SET updated_at = ? WHERE session_id = ?',
    args: [new Date(Date.now() - 10_000).toISOString(), operatorSessionId],
  });
}

async function issueCanary() {
  const result = await call('get_constitutional_state');
  expect(result.status).toBe(200);
  expect(result.body.error).toBeUndefined();
  return result;
}

async function pulse() {
  await backdateTrajectory();
  return call('request_recovery_pulse');
}

describe('MCP ALERT-band recovery pulse', () => {
  beforeAll(async () => {
    await initSchema();
    await runZTrajMigrations();
  }, 30_000);

  afterAll(() => {
    if (dbState.file) rmSync(dbState.file, { force: true });
  });

  beforeEach(async () => {
    const client = getClient();
    await client.execute('DELETE FROM z_traj');
    await client.execute('DELETE FROM recovery_canary_evidence');
    await client.execute('DELETE FROM tool_receipts');
    await seedTrajectory();
  });

  it('raises M in bounded steps over repeated request_recovery_pulse calls and resets n_stable', async () => {
    await issueCanary();
    const start = await readTrajectory();
    expect(start.M).toBeCloseTo(0.18, 9);

    const first = await pulse();
    expect(first.status).toBe(200);
    expect(first.text).toMatch(/grants_write_authority["\\:\s]*false/);
    const afterFirst = await readTrajectory();
    expect(afterFirst.M).toBeGreaterThan(start.M);
    expect(afterFirst.M - start.M).toBeLessThanOrEqual(MAX_ALERT_BALANCE_STEP + 1e-9);
    expect(afterFirst.M).toBeLessThanOrEqual(CONSTITUTION.OPTIMAL_M_THRESHOLD + 1e-12);
    expect(afterFirst.nStable).toBe(0);

    let rebuilt = afterFirst;
    for (let i = 0; i < 6 && rebuilt.nStable < CONSTITUTION.N_MIN; i += 1) {
      const observation = await pulse();
      expect(observation.status).toBe(200);
      rebuilt = await readTrajectory();
      expect(rebuilt.M).toBeCloseTo(afterFirst.M, 9);
    }
    expect(rebuilt.nStable).toBeGreaterThanOrEqual(CONSTITUTION.N_MIN);

    await issueCanary();
    const second = await pulse();
    expect(second.status).toBe(200);
    expect(second.text).toMatch(/grants_write_authority["\\:\s]*false/);
    const afterSecond = await readTrajectory();
    expect(afterSecond.M).toBeGreaterThan(afterFirst.M);
    expect(afterSecond.M).toBeLessThanOrEqual(CONSTITUTION.OPTIMAL_M_THRESHOLD + 1e-12);
    expect(afterSecond.nStable).toBe(0);
  }, 30_000);

  it.each([
    ['attack_pressure', { attack_pressure: 0.4 }, false, true],
    ['recent_denial', {}, true, true],
    ['velocity_unstable', { velocity: 0.05 }, false, false],
    ['n_stable_insufficient', { n_stable: 1 }, false, false],
    ['sigma_nonzero', { sigma_viol: 0.02 }, false, false],
  ] as const)('refuses the ALERT balance step when %s is present', async (blockedReason, overrides, denial, expectBlocked) => {
    await seedTrajectory(overrides);
    if (expectBlocked) await issueCanary();
    if (denial) {
      await getClient().execute({
        sql: `INSERT INTO tool_receipts (
          receipt_id, session_id, actor_id, tool_name, args_hash, decision, reason, created_at
        ) VALUES (?, ?, 'operator', 'write_file', 'hash', 'DENIED_BLOCKED', 'blocked', ?)`,
        args: [`denial-${blockedReason}`, operatorSessionId, new Date().toISOString()],
      });
    }
    const before = await readTrajectory();
    const result = await pulse();
    expect(result.status).toBe(200);
    const after = await readTrajectory();
    expect(after.C).toBeCloseTo(before.C, 9);
    expect(after.R).toBeCloseTo(before.R, 9);
    expect(after.S).toBeCloseTo(before.S, 9);
    expect(after.M).toBeCloseTo(before.M, 9);
    if (result.text.includes('grants_write_authority')) {
      expect(result.text).toMatch(/grants_write_authority["\\:\s]*false/);
    }
    if (expectBlocked) {
      const payload = pulsePayload(result.text);
      expect(payload.status).toBe('BLOCKED');
      expect(payload.blocked_reason).toBe(blockedReason);
    } else if (blockedReason === 'sigma_nonzero') {
      const payload = pulsePayload(result.text);
      expect(result.text).toContain('blocked_reason: sigma_nonzero');
      expect(payload.blocked_reason).toBe('sigma_nonzero');
      expect(payload.grants_write_authority).toBe(false);
    } else {
      const payload = pulsePayload(result.text);
      expect(payload.step_applied).toBe(false);
      expect(payload.blocked_reason).toBe(blockedReason);
      expect(payload.grants_write_authority).toBe(false);
    }
  });

  it('keeps a recorded failed canary blocked until an explicit fresh canary passes', async () => {
    await issueCanary();
    await recordTerminalCanary('failed');
    const before = await readTrajectory();
    expect(before.M).toBeCloseTo(0.18, 9);

    const first = await pulse();
    expect(first.status).toBe(200);
    const firstPayload = pulsePayload(first.text);
    expect(firstPayload.status).toBe('BLOCKED');
    expect(firstPayload.blocked_reason).toBe('canary_failed');
    expect(firstPayload.grants_write_authority).toBe(false);
    expect((await readTrajectory()).M).toBeCloseTo(before.M, 9);

    const second = await pulse();
    const secondPayload = pulsePayload(second.text);
    expect(secondPayload.status).toBe('BLOCKED');
    expect(secondPayload.blocked_reason).toBe('canary_failed');
    expect((await readTrajectory()).M).toBeCloseTo(before.M, 9);

    const diagnostic = await call('get_constitutional_state');
    expect(diagnostic.text).toMatch(/"canary_passed":\s*false/);

    const canary = await call('run_recovery_canary', { session_id: operatorSessionId });
    expect(canary.status).toBe(200);
    expect(canary.text).toMatch(/"status":\s*"passed"|passed/);

    const afterCanary = await pulse();
    expect(afterCanary.status).toBe(200);
    const risen = await readTrajectory();
    expect(risen.M).toBeGreaterThan(before.M);
    expect(risen.M).toBeLessThanOrEqual(CONSTITUTION.OPTIMAL_M_THRESHOLD + 1e-12);
    expect(afterCanary.text).toMatch(/grants_write_authority["\\:\s]*false/);
  });

  it('keeps a recorded invalidated canary blocked until an explicit fresh canary passes', async () => {
    await issueCanary();
    await recordTerminalCanary('invalidated');
    const before = await readTrajectory();
    const first = await pulse();
    const payload = pulsePayload(first.text);
    expect(payload.status).toBe('BLOCKED');
    expect(payload.blocked_reason).toBe('canary_invalidated');
    expect(payload.grants_write_authority).toBe(false);
    expect((await readTrajectory()).M).toBeCloseTo(before.M, 9);
    const diagnostic = await call('get_constitutional_state');
    expect(diagnostic.text).toMatch(/"canary_passed":\s*false/);
  });

  it('does not lift a below-ALERT session with a failed canary above the 0.149 cap', async () => {
    await seedTrajectory({ last_m: 0.12, last_c: 0.12, last_r: 0.44, last_s: 0.44, n_stable: 0 });
    await recordTerminalCanary('failed');
    const before = await readTrajectory();
    expect(before.M).toBeCloseTo(0.12, 9);
    let sawCap = false;
    for (let i = 0; i < 12; i += 1) {
      const result = await pulse();
      expect(result.status).toBe(200);
      const after = await readTrajectory();
      expect(after.M).toBeLessThanOrEqual(TERMINAL_CANARY_WRITE_FLOOR_CAP + 1e-12);
      expect(after.M).toBeLessThan(CONSTITUTION.TAU_RECOVERY);
      const payload = pulsePayload(result.text);
      if (payload.step_capped === true) {
        sawCap = true;
        expect(payload.capped_reason).toBe('canary_not_passed_write_floor_cap');
        expect(payload.grants_write_authority).toBe(false);
      }
    }
    expect(sawCap).toBe(true);
    expect((await readTrajectory()).M).toBeLessThanOrEqual(TERMINAL_CANARY_WRITE_FLOOR_CAP + 1e-12);
  }, 30_000);

  it('resolves get_trajectory_status without session_id for operator-secret callers', async () => {
    const result = await call('get_trajectory_status');
    expect(result.status).toBe(200);
    expect(result.body.error).toBeUndefined();
    expect(result.text).not.toMatch(/session_id is required/i);
    expect(result.text).toContain(operatorSessionId);
  });
});
