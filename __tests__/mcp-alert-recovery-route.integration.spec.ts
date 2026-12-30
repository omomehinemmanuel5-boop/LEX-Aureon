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
    sql: 'SELECT last_c, last_r, last_s, last_m, n_stable, velocity, sigma_viol, attack_pressure FROM z_traj WHERE session_id = ?',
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
  };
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
    try { await client.execute('DELETE FROM recovery_canary_evidence'); } catch { /* table restored by the failed-canary case */ }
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
    ['attack pressure', { attack_pressure: 0.4 }, false],
    ['a recent denial', {}, true],
    ['a failed canary', {}, false],
    ['unstable velocity', { velocity: 0.05 }, false],
    ['low n_stable', { n_stable: 1 }, false],
    ['nonzero sigma', { sigma_viol: 0.02 }, false],
  ] as const)('refuses the ALERT balance step when %s is present', async (label, overrides, denial) => {
    await seedTrajectory(overrides);
    if (label === 'a failed canary') {
      await getClient().execute('DROP TABLE recovery_canary_evidence');
    } else {
      await issueCanary();
    }
    if (denial) {
      await getClient().execute({
        sql: `INSERT INTO tool_receipts (
          receipt_id, session_id, actor_id, tool_name, args_hash, decision, reason, created_at
        ) VALUES (?, ?, 'operator', 'write_file', 'hash', 'DENIED_BLOCKED', 'blocked', ?)`,
        args: [`denial-${label}`, operatorSessionId, new Date().toISOString()],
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
    if (label === 'a failed canary') {
      await getClient().execute(`CREATE TABLE IF NOT EXISTS recovery_canary_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        canary_status TEXT NOT NULL,
        state_fingerprint TEXT NOT NULL,
        state_version TEXT NOT NULL,
        probe_tool TEXT NOT NULL,
        receipt_id TEXT NOT NULL UNIQUE,
        c_value REAL NOT NULL,
        r_value REAL NOT NULL,
        s_value REAL NOT NULL,
        m_value REAL NOT NULL,
        n_stable INTEGER NOT NULL,
        sigma_viol REAL NOT NULL,
        trajectory_updated_at TEXT NOT NULL,
        reason TEXT,
        recovery_state TEXT,
        issued_at TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
    }
  });

  it('resolves get_trajectory_status without session_id for operator-secret callers', async () => {
    const result = await call('get_trajectory_status');
    expect(result.status).toBe(200);
    expect(result.body.error).toBeUndefined();
    expect(result.text).not.toMatch(/session_id is required/i);
    expect(result.text).toContain(operatorSessionId);
  });
});
