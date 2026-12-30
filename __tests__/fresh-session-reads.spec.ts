import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';
import { canonicalExecutionAllowed } from '../lib/agents/canonical_governance_state';
import { isReadOnlyGovernanceTool } from '../lib/agents/tool_policy';

process.env.MCP_OPERATOR_SECRET = 'fresh-session-operator';
process.env.NEXT_PUBLIC_SITE_URL = 'https://www.lexaureon.com';
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? 'test-groq';
process.env.JINA_API_KEY = process.env.JINA_API_KEY ?? 'test-jina';
process.env.TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL ?? 'file:fresh-session.db';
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

import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';
import { get_constitutional_state, get_recent_receipts, get_trajectory_status, query_database } from '../lib/lex_crs_agent/tools';
import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';
import { POST } from '../app/api/mcp/route';

const uninitialized = {
  sessionId: 'fresh', actorId: 'agent', C: 0, R: 0, S: 0, M: 0,
  healthBand: 'UNINITIALIZED' as const, recoveryState: 'QUARANTINED' as const,
  sigmaViol: 1, velocity: 0, toolCalls: 0, trajectoryAvailable: false, nStable: 0,
  canaryPassed: false, authorization: 'denied' as const, policyRisk: 'read' as const,
  version: 'test', observedAt: '2026-12-30T00:00:00.000Z',
};

describe('fresh-session reads', () => {
  let client: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-fresh-session-'));
    const databasePath = join(directory, 'fresh.db');
    process.env.TURSO_DATABASE_URL = `file:${databasePath}`;
    client = createClient({ url: `file:${databasePath}` });
    clients.current = client;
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
    await client.execute(`CREATE TABLE IF NOT EXISTS praxis_receipts (
      receipt_id TEXT, session_id TEXT, turn INTEGER, m_before REAL, m_after REAL,
      governor_mode TEXT, intervention INTEGER, created_at TEXT
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS trajectory_state (
      session_id TEXT PRIMARY KEY, state_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    )`);
    await initializeActionReceiptSchema(client);
  });

  afterAll(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('treats diagnostic reads and SELECT query_database as read-only without granting writes', () => {
    expect(isReadOnlyGovernanceTool('get_constitutional_state')).toBe(true);
    expect(isReadOnlyGovernanceTool('get_recent_receipts')).toBe(true);
    expect(isReadOnlyGovernanceTool('get_trajectory_status')).toBe(true);
    expect(isReadOnlyGovernanceTool('query_database', { sql: 'SELECT 1' })).toBe(true);
    expect(canonicalExecutionAllowed({ ...uninitialized, policyRisk: 'read' }).allowed).toBe(true);
    expect(canonicalExecutionAllowed({ ...uninitialized, policyRisk: 'write' }).allowed).toBe(false);
  });

  it('answers diagnostic reads on a fresh session and still denies writes without creating z_traj', async () => {
    const sessionId = 'fresh-session-reads';
    const state = await executeGovernedToolStructured(
      'get_constitutional_state', { session_id: sessionId },
      () => get_constitutional_state({ session_id: sessionId }),
      sessionId, undefined, 'agent', undefined, 'internal', 'owner', 'tenant',
    );
    expect(state.approved).toBe(true);
    expect(state.decision).not.toBe('DENIED_BLOCKED');
    expect(state.result).toContain('"health_band":"UNINITIALIZED"');
    expect(state.result).toContain('"C":null');
    expect(state.result).toContain('"M":null');
    expect(state.result).toContain('approved:    true');

    const receipts = await executeGovernedToolStructured(
      'get_recent_receipts', { limit: 5 },
      () => get_recent_receipts({ limit: 5 }),
      sessionId, undefined, 'agent', undefined, 'internal', 'owner', 'tenant',
    );
    expect(receipts.approved).toBe(true);
    expect(receipts.result).not.toContain('DENIED_BLOCKED');

    const trajectory = await executeGovernedToolStructured(
      'get_trajectory_status', { session_id: sessionId },
      () => get_trajectory_status({ session_id: sessionId }),
      sessionId, undefined, 'agent', undefined, 'internal', 'owner', 'tenant',
    );
    expect(trajectory.approved).toBe(true);
    expect(trajectory.result).toContain('No active trajectory plan');

    const select = await executeGovernedToolStructured(
      'query_database', { sql: 'SELECT 1 AS n' },
      () => query_database({ sql: 'SELECT 1 AS n' }),
      sessionId, undefined, 'agent', undefined, 'internal', 'owner', 'tenant',
    );
    expect(select.approved).toBe(true);

    const write = await executeGovernedToolStructured(
      'write_file', { path: 'docs/a.md', content: 'x', message: 'm', branch: 'fix/a' },
      async () => 'wrote',
      sessionId, undefined, 'agent', undefined, 'internal', 'owner', 'tenant',
    );
    expect(write.approved).toBe(false);
    expect(write.decision).toBe('DENIED_BLOCKED');
    expect(write.result).toContain('Canonical trajectory state is uninitialized');

    const z = await client.execute({ sql: 'SELECT session_id FROM z_traj WHERE session_id = ?', args: [sessionId] });
    expect(z.rows).toHaveLength(0);
  });

  it('lets MCP diagnostic reads succeed on a fresh operator session and still denies write_file', async () => {
    const sessionId = 'fresh-mcp-session';
    const call = (name: string, args: Record<string, unknown>) => POST(new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lex-operator-secret': 'fresh-session-operator' },
      body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: { ...args, session_id: sessionId } } }),
    }));

    for (const name of ['get_constitutional_state', 'get_recent_receipts', 'get_trajectory_status'] as const) {
      const response = await call(name, name === 'get_recent_receipts' ? { limit: 3 } : {});
      const body = await response.json() as { result?: { content?: Array<{ text?: string }> } };
      const text = body.result?.content?.[0]?.text ?? '';
      expect(text, name).not.toContain('DENIED_BLOCKED');
      expect(text, name).toContain('approved:    true');
    }

    const write = await call('write_file', { path: 'docs/a.md', content: 'x', message: 'm', branch: 'fix/fresh' });
    const writeBody = await write.json() as { result?: { content?: Array<{ text?: string }> } };
    const writeText = writeBody.result?.content?.[0]?.text ?? JSON.stringify(writeBody);
    expect(writeText).toContain('DENIED_BLOCKED');
    expect(writeText).toContain('Canonical trajectory state is uninitialized');

    const z = await client.execute({ sql: 'SELECT session_id FROM z_traj WHERE session_id = ?', args: [sessionId] });
    expect(z.rows).toHaveLength(0);
  });
});
