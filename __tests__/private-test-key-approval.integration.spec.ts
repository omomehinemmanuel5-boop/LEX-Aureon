import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';

const testDbPath = vi.hoisted(() => `/tmp/lex-private-test-approval-${Math.random().toString(36).slice(2)}.db`);

vi.mock('../lib/db', async () => {
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: `file:${testDbPath}` });
  const initTenantSchema = async () => {
    await client.batch([
      { sql: `CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`, args: [] },
      { sql: `CREATE TABLE IF NOT EXISTS tenant_members (
        tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL, role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, actor_id)
      )`, args: [] },
      { sql: `CREATE TABLE IF NOT EXISTS tenant_environments (
        environment_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
      )`, args: [] },
      { sql: `CREATE TABLE IF NOT EXISTS private_test_key_binding_audit (
        event_id TEXT PRIMARY KEY, key_id TEXT NOT NULL, old_tenant_id TEXT NOT NULL,
        new_tenant_id TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL
      )`, args: [] },
      { sql: 'CREATE INDEX IF NOT EXISTS idx_tenant_members_actor ON tenant_members(actor_id)', args: [] },
      { sql: 'CREATE INDEX IF NOT EXISTS idx_tenant_environments_tenant ON tenant_environments(tenant_id)', args: [] },
    ], 'write');
    await client.execute('CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_id ON api_keys(tenant_id)');
  };
  return { getClient: () => client, initTenantSchema };
});

import { getClient } from '../lib/db';
import { accountFromCookie, ensureAccountSchema, createAccountSessionCookie, getVerifiedAccountByTenantId, type AccountUser } from '../lib/auth_accounts';
import { generateApiKey, getApiKeyById, getKeysByTenantId, validateApiKey } from '../lib/api_keys';
import { createApprovalRequest, getApprovalRequestStatus, consumeApprovalRequest, listApprovalRequests } from '../lib/approval_requests';
import { decideApprovalRequestForOwner } from '../lib/approval_owner_decision';
import { listPrivateTestKeyBindingCandidates, rebindPrivateTestKeys } from '../lib/private_test_key_binding';
import { initMcpOAuthSchema, MCP_RESOURCE, resolveAccessToken } from '../lib/mcp_oauth';
import { createHash } from 'crypto';

const tenantId = 'tn_user_emmanuel12345678';
const account: AccountUser = {
  id: 'emmanuel_user_123456',
  email: 'emmanuel@example.test',
  name: 'Emmanuel workspace',
  tenantId,
  plan: 'free',
};
const args = { path: 'safe-test.txt', content: 'approved test action' };
const sessionId = 'private-test-session';
const toolName = 'write_file';

async function client() { return getClient(); }

describe('private-test key approval identity integration', () => {
  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MCP_SESSION_SECRET', 'integration-test-session-secret-with-32chars');
    const db = await client();
    await db.execute(`CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, key_hash TEXT, key_prefix TEXT,
      key_preview TEXT, name TEXT NOT NULL, email TEXT NOT NULL, plan TEXT NOT NULL,
      runs_used INTEGER NOT NULL DEFAULT 0, runs_limit INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), last_used_at INTEGER, expires_at INTEGER, tenant_id TEXT
    )`);
    await db.execute(`CREATE TABLE tenants (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    await db.execute(`CREATE TABLE tenant_members (
      tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL, role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, actor_id)
    )`);
    await db.execute(`CREATE TABLE tenant_environments (
      environment_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
    )`);
    await ensureAccountSchema();
    const created = Math.floor(Date.now() / 1000);
    await db.batch([
      { sql: `INSERT INTO tenants (id, kind, display_name, status, created_at, updated_at)
              VALUES (?, 'personal', ?, 'active', ?, ?)`, args: [tenantId, account.name, created, created] },
      { sql: `INSERT INTO tenant_members (tenant_id, actor_id, role, status, created_at)
              VALUES (?, ?, 'owner', 'active', ?)`, args: [tenantId, `user:${account.id}`, created] },
      { sql: `INSERT INTO tenant_environments (environment_id, tenant_id, display_name, status, created_at)
              VALUES (?, ?, 'Default environment', 'active', ?)`, args: ['account-environment', tenantId, created] },
      { sql: `INSERT INTO account_users (id, email, password_hash, company_name, tenant_id, email_verified, created_at)
              VALUES (?, ?, 'test-hash', ?, ?, 1, ?)`, args: [account.id, account.email, account.name, tenantId, created] },
    ], 'write');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await (await client()).close();
    rmSync(testDbPath, { force: true });
  });

  it('authenticates as the API key, approves as the verified tenant owner, and consumes only that exact request', async () => {
    const owner = await getVerifiedAccountByTenantId(tenantId);
    expect(owner).toMatchObject({ id: account.id, email: account.email, tenantId });
    const cookie = createAccountSessionCookie(owner!, Date.now());
    expect(cookie).toContain('lex_account_session=');
    await expect(accountFromCookie(cookie.split(';')[0])).resolves.toMatchObject({
      id: account.id, email: account.email, tenantId,
    });

    const key = await generateApiKey({
      email: owner!.email,
      name: 'private-test-integration',
      plan: 'private_test',
      tenantId: owner!.tenantId,
    });
    expect(key).toMatchObject({ plan: 'private_test', email: account.email, tenant_id: tenantId });

    const pending = await createApprovalRequest({
      ownerId: key!.id,
      tenantId: key!.tenant_id!,
      sessionId,
      toolName,
      args,
    });
    expect(await decideApprovalRequestForOwner({
      requestId: pending.requestId,
      ownerId: owner!.id,
      tenantId: owner!.tenantId,
      decision: 'approved',
    })).toBe(true);

    expect(await getApprovalRequestStatus({
      requestId: pending.requestId,
      ownerId: key!.id,
      tenantId: key!.tenant_id!,
      sessionId,
      toolName,
      args,
    })).toEqual({ status: 'approved' });
    expect(await consumeApprovalRequest({
      requestId: pending.requestId,
      ownerId: key!.id,
      tenantId: key!.tenant_id!,
      sessionId,
      toolName,
      args,
    })).toMatchObject({ consumed: true });
  });

  it('rebinds an in-use key without rotating API or OAuth credentials and does not transfer old approvals', async () => {
    const db = await client();
    const oldTenant = 'tn_personal_source123456';
    const created = Math.floor(Date.now() / 1000);
    await db.execute({
      sql: `INSERT INTO tenants (id, kind, display_name, status, created_at, updated_at)
            VALUES (?, 'personal', 'Former key tenant', 'active', ?, ?)`,
      args: [oldTenant, created, created],
    });
    const oldKey = await generateApiKey({
      email: 'private-test@lexaureon.local',
      name: 'Existing private test key',
      plan: 'private_test',
      tenantId: oldTenant,
    });
    expect(oldKey).toBeTruthy();
    const oldApproval = await createApprovalRequest({
      ownerId: oldKey!.id, tenantId: oldTenant, sessionId: 'old-session', toolName, args,
    });

    await initMcpOAuthSchema();
    const accessToken = 'lex_at_existing-private-test-oauth-token';
    await db.execute({
      sql: `INSERT INTO mcp_oauth_tokens
              (access_hash, refresh_hash, client_id, key_id, scope, resource, created_at, expires_at, refresh_expires_at, revoked_at)
            VALUES (?, ?, ?, ?, 'mcp', ?, ?, ?, ?, NULL)`,
      args: [
        createHash('sha256').update(accessToken).digest('hex'),
        createHash('sha256').update('existing-refresh-token').digest('hex'),
        'existing-client', oldKey!.id, MCP_RESOURCE, Date.now(), Date.now() + 60_000, Date.now() + 600_000,
      ],
    });
    expect((await resolveAccessToken(accessToken, MCP_RESOURCE)).valid).toBe(true);

    const migrated = await rebindPrivateTestKeys({
      keyIds: [oldKey!.id], targetTenantId: tenantId, targetEmail: account.email, migratedBy: 'admin-password',
    });
    expect(migrated).toEqual({ rebound: [oldKey!.id], alreadyBound: [] });
    const storedKey = await db.execute({
      sql: 'SELECT id, key_hash, tenant_id FROM api_keys WHERE id = ?', args: [oldKey!.id],
    });
    expect(storedKey.rows[0]).toMatchObject({
      id: oldKey!.id,
      key_hash: createHash('sha256').update(oldKey!.key).digest('hex'),
      tenant_id: tenantId,
    });
    const stillValid = await validateApiKey(oldKey!.key);
    expect(stillValid, JSON.stringify(stillValid)).toMatchObject({
      valid: true,
      key: { id: oldKey!.id, email: account.email, plan: 'private_test', tenant_id: tenantId },
    });
    expect((await getApiKeyById(oldKey!.id))?.expires_at).toBe(oldKey!.expires_at);
    expect(await resolveAccessToken(accessToken, MCP_RESOURCE)).toMatchObject({ valid: true, keyId: oldKey!.id });

    expect(await decideApprovalRequestForOwner({
      requestId: oldApproval.requestId, ownerId: account.id, tenantId, decision: 'approved',
    })).toBe(false);
    expect(await getApprovalRequestStatus({
      requestId: oldApproval.requestId, ownerId: oldKey!.id, tenantId, sessionId: 'old-session', toolName, args,
    })).toMatchObject({ status: 'invalid' });
    expect((await listApprovalRequests(oldTenant)).some(item => item.request_id === oldApproval.requestId)).toBe(true);

    const freshApproval = await createApprovalRequest({
      ownerId: oldKey!.id, tenantId, sessionId: 'new-session', toolName, args,
    });
    expect(await decideApprovalRequestForOwner({
      requestId: freshApproval.requestId, ownerId: account.id, tenantId, decision: 'approved',
    })).toBe(true);
    expect(await consumeApprovalRequest({
      requestId: freshApproval.requestId, ownerId: oldKey!.id, tenantId, sessionId: 'new-session', toolName, args,
    })).toMatchObject({ consumed: true });
  });

  it('binds a clean tenantless legacy key in place and supports fresh owner approval', async () => {
    const db = await client();
    const oldTenant = 'tn_personal_unbound123456';
    const created = Math.floor(Date.now() / 1000);
    await db.execute({
      sql: `INSERT INTO tenants (id, kind, display_name, status, created_at, updated_at)
            VALUES (?, 'personal', 'Legacy key tenant', 'active', ?, ?)`,
      args: [oldTenant, created, created],
    });
    const key = await generateApiKey({
      email: 'private-test@lexaureon.local',
      name: 'Tenantless legacy key',
      plan: 'private_test',
      tenantId: oldTenant,
    });
    expect(key).toBeTruthy();
    const oldApproval = await createApprovalRequest({
      ownerId: key!.id, tenantId: oldTenant, sessionId: 'pre-migration-session', toolName, args,
    });
    await db.batch([
      { sql: 'UPDATE api_keys SET tenant_id = NULL, email = ?, runs_used = 185, expires_at = NULL WHERE id = ?', args: ['private-test@lexaureon.local', key!.id] },
      { sql: 'DELETE FROM tenant_environments WHERE environment_id = ?', args: [key!.id] },
      { sql: 'DELETE FROM tenant_members WHERE tenant_id = ? AND actor_id = ?', args: [oldTenant, `api_key:${key!.id}`] },
    ], 'write');

    const preview = await listPrivateTestKeyBindingCandidates(tenantId, account.email);
    expect(preview.find(candidate => candidate.id === key!.id)?.status).toBe('owner_recovery_ready');
    const migrated = await rebindPrivateTestKeys({
      keyIds: [key!.id], targetTenantId: tenantId, targetEmail: account.email, migratedBy: 'admin-password', mode: 'owner_recovery',
    });
    expect(migrated).toEqual({ rebound: [key!.id], alreadyBound: [] });

    const stored = await db.execute({
      sql: 'SELECT id, key_hash, plan, runs_used, runs_limit, expires_at, tenant_id, email FROM api_keys WHERE id = ?',
      args: [key!.id],
    });
    expect(stored.rows[0]).toMatchObject({
      id: key!.id,
      key_hash: createHash('sha256').update(key!.key).digest('hex'),
      plan: 'private_test',
      runs_used: 185,
      runs_limit: key!.runs_limit,
      expires_at: null,
      tenant_id: tenantId,
      email: account.email,
    });
    expect(await validateApiKey(key!.key)).toMatchObject({
      valid: true,
      key: { id: key!.id, plan: 'private_test', tenant_id: tenantId },
    });
    expect(await getApiKeyById(key!.id)).toMatchObject({
      id: key!.id, plan: 'private_test', runs_used: 185, runs_limit: key!.runs_limit, expires_at: null,
    });
    expect(await getKeysByTenantId(tenantId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: key!.id, plan: 'private_test', runs_used: 185, runs_limit: key!.runs_limit }),
    ]));
    const envRow = await db.execute({
      sql: 'SELECT environment_id, tenant_id, status FROM tenant_environments WHERE environment_id = ?', args: [key!.id],
    });
    expect(envRow.rows[0]).toMatchObject({ environment_id: key!.id, tenant_id: tenantId, status: 'active' });
    const membership = await db.execute({
      sql: 'SELECT role, status FROM tenant_members WHERE tenant_id = ? AND actor_id = ?', args: [tenantId, `api_key:${key!.id}`],
    });
    expect(membership.rows[0]).toMatchObject({ role: 'member', status: 'active' });
    const audit = await db.execute({
      sql: 'SELECT old_tenant_id, new_tenant_id FROM private_test_key_binding_audit WHERE key_id = ?', args: [key!.id],
    });
    expect(audit.rows[0]).toMatchObject({ old_tenant_id: '__unbound__', new_tenant_id: tenantId });
    expect((await listApprovalRequests(oldTenant)).some(item => item.request_id === oldApproval.requestId)).toBe(true);

    const freshApproval = await createApprovalRequest({
      ownerId: key!.id, tenantId, sessionId: 'post-migration-session', toolName, args,
    });
    expect(await decideApprovalRequestForOwner({
      requestId: freshApproval.requestId, ownerId: account.id, tenantId, decision: 'approved',
    })).toBe(true);
    expect(await consumeApprovalRequest({
      requestId: freshApproval.requestId, ownerId: key!.id, tenantId, sessionId: 'post-migration-session', toolName, args,
    })).toMatchObject({ consumed: true });
  });

  it('recovers a linkless tenant-bound key in place without transferring old approvals', async () => {
    const db = await client();
    const oldTenant = 'tn_personal_linkless123456';
    const created = Math.floor(Date.now() / 1000);
    await db.execute({
      sql: `INSERT INTO tenants (id, kind, display_name, status, created_at, updated_at)
            VALUES (?, 'personal', 'Linkless legacy tenant', 'active', ?, ?)`,
      args: [oldTenant, created, created],
    });
    const key = await generateApiKey({
      email: 'private-test@lexaureon.local',
      name: 'Linkless source-tenant key',
      plan: 'private_test',
      tenantId: oldTenant,
    });
    expect(key).toBeTruthy();
    const oldApproval = await createApprovalRequest({
      ownerId: key!.id, tenantId: oldTenant, sessionId: 'linkless-old-session', toolName, args,
    });
    await db.batch([
      { sql: 'DELETE FROM tenant_environments WHERE environment_id = ?', args: [key!.id] },
      { sql: 'DELETE FROM tenant_members WHERE tenant_id = ? AND actor_id = ?', args: [oldTenant, `api_key:${key!.id}`] },
    ], 'write');

    const preview = await listPrivateTestKeyBindingCandidates(tenantId, account.email);
    expect(preview.find(candidate => candidate.id === key!.id)?.status).toBe('owner_recovery_ready');
    const migrated = await rebindPrivateTestKeys({
      keyIds: [key!.id], targetTenantId: tenantId, targetEmail: account.email,
      migratedBy: 'admin-password', mode: 'owner_recovery',
    });
    expect(migrated).toEqual({ rebound: [key!.id], alreadyBound: [] });

    const stored = await db.execute({
      sql: 'SELECT id, key_hash, email, plan, runs_used, runs_limit, expires_at, tenant_id FROM api_keys WHERE id = ?',
      args: [key!.id],
    });
    expect(stored.rows[0]).toMatchObject({
      id: key!.id,
      key_hash: createHash('sha256').update(key!.key).digest('hex'),
      email: account.email,
      plan: 'private_test',
      runs_used: 0,
      runs_limit: key!.runs_limit,
      expires_at: key!.expires_at,
      tenant_id: tenantId,
    });
    expect(await validateApiKey(key!.key)).toMatchObject({
      valid: true,
      key: { id: key!.id, email: account.email, plan: 'private_test', tenant_id: tenantId },
    });
    const environment = await db.execute({
      sql: 'SELECT tenant_id, status FROM tenant_environments WHERE environment_id = ?', args: [key!.id],
    });
    expect(environment.rows[0]).toMatchObject({ tenant_id: tenantId, status: 'active' });
    const member = await db.execute({
      sql: 'SELECT role, status FROM tenant_members WHERE tenant_id = ? AND actor_id = ?', args: [tenantId, `api_key:${key!.id}`],
    });
    expect(member.rows[0]).toMatchObject({ role: 'member', status: 'active' });
    expect((await listApprovalRequests(oldTenant)).some(item => item.request_id === oldApproval.requestId)).toBe(true);
    expect(await decideApprovalRequestForOwner({
      requestId: oldApproval.requestId, ownerId: account.id, tenantId, decision: 'approved',
    })).toBe(false);

    const freshApproval = await createApprovalRequest({
      ownerId: key!.id, tenantId, sessionId: 'linkless-new-session', toolName, args,
    });
    expect(await decideApprovalRequestForOwner({
      requestId: freshApproval.requestId, ownerId: account.id, tenantId, decision: 'approved',
    })).toBe(true);
    expect(await consumeApprovalRequest({
      requestId: freshApproval.requestId, ownerId: key!.id, tenantId, sessionId: 'linkless-new-session', toolName, args,
    })).toMatchObject({ consumed: true });
  });
});
