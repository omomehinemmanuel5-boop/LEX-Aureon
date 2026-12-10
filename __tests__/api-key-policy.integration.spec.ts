import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';

const testDbPath = vi.hoisted(() => `/tmp/lex-api-key-policy-${Math.random().toString(36).slice(2)}.db`);

vi.mock('../lib/db', async () => {
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: `file:${testDbPath}` });
  const initTenantSchema = async () => {
    await client.batch([
      { sql: 'CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, kind TEXT, display_name TEXT, status TEXT, created_at INTEGER, updated_at INTEGER)', args: [] },
      { sql: 'CREATE TABLE IF NOT EXISTS tenant_members (tenant_id TEXT, actor_id TEXT, role TEXT, status TEXT, created_at INTEGER, PRIMARY KEY (tenant_id, actor_id))', args: [] },
      { sql: 'CREATE TABLE IF NOT EXISTS tenant_environments (environment_id TEXT PRIMARY KEY, tenant_id TEXT, display_name TEXT, status TEXT, created_at INTEGER)', args: [] },
    ], 'write');
  };
  return { getClient: () => client, initTenantSchema };
});

import { generateApiKey, getKeysByTenantId } from '../lib/api_keys';
import { getClient } from '../lib/db';

beforeAll(async () => {
  const db = getClient();
  await db.execute(`CREATE TABLE api_keys (
    id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, key_hash TEXT, key_prefix TEXT, key_preview TEXT,
    name TEXT NOT NULL DEFAULT 'My Key', email TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free',
    runs_used INTEGER NOT NULL DEFAULT 0, runs_limit INTEGER NOT NULL DEFAULT 1000,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), last_used_at INTEGER, expires_at INTEGER, tenant_id TEXT
  )`);
  await db.execute({
    sql: `INSERT INTO api_keys (id, key, key_hash, name, email, plan, runs_used, runs_limit, created_at, tenant_id)
          VALUES ('legacy-key', 'legacy_secret', NULL, 'ChatGPT MCP connection', 'owner@example.test', 'free', 0, 1000, unixepoch(), 'tenant-concurrent-test')`,
    args: [],
  });
});

afterAll(async () => {
  await getClient().close();
  rmSync(testDbPath, { force: true });
});

describe('API key purpose and database-enforced tenant key limits', () => {
  it('allows at most three concurrent user keys and isolates one automatic MCP connection key', async () => {
    const tenantId = 'tenant-concurrent-test';
    const migratedLegacyKey = (await getKeysByTenantId(tenantId)).find(key => key.id === 'legacy-key');
    expect(migratedLegacyKey).toMatchObject({ name: 'ChatGPT MCP connection', purpose: 'user' });
    const outcomes = await Promise.allSettled(Array.from({ length: 4 }, (_, index) => generateApiKey({
      email: 'owner@example.test', name: `User key ${index}`, plan: 'free', tenantId,
    })));
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(2);
    const rejected = outcomes.filter(outcome => outcome.status === 'rejected');
    expect(rejected).toHaveLength(2);
    for (const outcome of rejected) if (outcome.status === 'rejected') expect(String(outcome.reason)).toContain('free_tenant_key_limit');

    const connection = await generateApiKey({
      email: 'owner@example.test', name: 'ChatGPT MCP connection', plan: 'free', tenantId, purpose: 'mcp_oauth',
    });
    expect(connection?.purpose).toBe('mcp_oauth');
    const keys = await getKeysByTenantId(tenantId);
    expect(keys.filter(key => key.purpose === 'mcp_oauth')).toHaveLength(1);
    expect(keys.filter(key => key.purpose === 'user')).toHaveLength(3);

    await expect(generateApiKey({
      email: 'owner@example.test', name: 'Duplicate MCP connection', plan: 'free', tenantId, purpose: 'mcp_oauth',
    })).rejects.toThrow();
  });
});
