import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  batch: vi.fn(),
  accountFromCookie: vi.fn(),
  getKeysByTenantId: vi.fn(),
  generateApiKey: vi.fn(),
  revokeKeyForTenant: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ getClient: () => ({ execute: mocks.execute, batch: mocks.batch }) }));
vi.mock('@/lib/api_keys', () => ({
  validateApiKey: vi.fn(),
  getApiKeyById: vi.fn(),
  getKeysByTenantId: mocks.getKeysByTenantId,
  generateApiKey: mocks.generateApiKey,
  revokeKeyForTenant: mocks.revokeKeyForTenant,
}));
vi.mock('@/lib/auth_accounts', () => ({ accountFromCookie: mocks.accountFromCookie }));

import { createAuthorizationCodeForAccount, MCP_RESOURCE } from '@/lib/mcp_oauth';

const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const user = { id: 'u1', email: 'owner@example.com', name: 'Owner', tenantId: 'tenant_1', plan: 'free' as const };
const userKeys = [
  { id: 'k1', name: 'First', plan: 'free', expires_at: null, runs_used: 0, runs_limit: 1000 },
  { id: 'k2', name: 'Second', plan: 'free', expires_at: null, runs_used: 0, runs_limit: 1000 },
  { id: 'k3', name: 'Third', plan: 'free', expires_at: null, runs_used: 0, runs_limit: 1000 },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.batch.mockResolvedValue([]);
  mocks.execute.mockImplementation(async ({ sql }: { sql: string }) => {
    if (sql.includes('SELECT redirect_uris')) return { rows: [{ redirect_uris: JSON.stringify([redirectUri]), expires_at: Date.now() + 60_000 }] };
    return { rows: [], rowsAffected: 1 };
  });
  mocks.accountFromCookie.mockResolvedValue(user);
});

describe('account-based MCP authorization', () => {
  it('reuses an active connection key even when three user-created keys exist', async () => {
    const connection = { id: 'mcp-key', name: 'ChatGPT MCP connection', purpose: 'mcp_oauth', plan: 'free', expires_at: null, runs_used: 2, runs_limit: 1000 };
    mocks.getKeysByTenantId.mockResolvedValue([...userKeys, connection]);
    const result = await createAuthorizationCodeForAccount({
      clientId: 'client_123', redirectUri, cookieHeader: 'lex_account_session=valid',
      scope: 'mcp', resource: MCP_RESOURCE, codeChallenge: 'a'.repeat(43),
    });
    expect(result).toHaveProperty('code');
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({
      sql: expect.stringContaining('INSERT INTO mcp_oauth_codes'),
      args: expect.arrayContaining(['mcp-key']),
    }));
  });

  it('refuses to create a new connection key after the three user-created key slots are used', async () => {
    mocks.getKeysByTenantId.mockResolvedValue(userKeys);
    const result = await createAuthorizationCodeForAccount({
      clientId: 'client_123', redirectUri, cookieHeader: 'lex_account_session=valid',
      scope: 'mcp', resource: MCP_RESOURCE, codeChallenge: 'a'.repeat(43),
    });
    expect(result).toEqual({ error: 'account_key_limit' });
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });

  it('does not trust a legacy user key merely because its display label matches the reserved label', async () => {
    const legacyLabeledKey = { ...userKeys[0], name: 'ChatGPT MCP connection' };
    mocks.getKeysByTenantId.mockResolvedValue([legacyLabeledKey, userKeys[1], userKeys[2]]);
    const result = await createAuthorizationCodeForAccount({
      clientId: 'client_123', redirectUri, cookieHeader: 'lex_account_session=valid',
      scope: 'mcp', resource: MCP_RESOURCE, codeChallenge: 'a'.repeat(43),
    });
    expect(result).toEqual({ error: 'account_key_limit' });
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });

  it('creates the reserved connection key once when no active connection key exists', async () => {
    mocks.getKeysByTenantId.mockResolvedValue([]);
    const created = { id: 'created-mcp', name: 'ChatGPT MCP connection', purpose: 'mcp_oauth', plan: 'free', expires_at: null, runs_used: 0, runs_limit: 1000 };
    mocks.generateApiKey.mockResolvedValue(created);
    const result = await createAuthorizationCodeForAccount({
      clientId: 'client_123', redirectUri, cookieHeader: 'lex_account_session=valid',
      scope: 'mcp', resource: MCP_RESOURCE, codeChallenge: 'a'.repeat(43),
    });
    expect(result).toHaveProperty('code');
    expect(mocks.generateApiKey).toHaveBeenCalledWith({ email: user.email, name: 'ChatGPT MCP connection', plan: 'free', tenantId: user.tenantId, purpose: 'mcp_oauth' });
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({
      sql: expect.stringContaining('INSERT INTO mcp_oauth_codes'),
      args: expect.arrayContaining(['created-mcp']),
    }));
  });

  it('recovers when another consent request creates the tenant connection key first', async () => {
    const racedKey = { id: 'winner-mcp', name: 'ChatGPT MCP connection', purpose: 'mcp_oauth', plan: 'free', expires_at: null, runs_used: 0, runs_limit: 1000 };
    mocks.getKeysByTenantId.mockResolvedValueOnce([]).mockResolvedValueOnce([racedKey]);
    mocks.generateApiKey.mockRejectedValue(new Error('unique tenant connection key'));
    const result = await createAuthorizationCodeForAccount({
      clientId: 'client_123', redirectUri, cookieHeader: 'lex_account_session=valid',
      scope: 'mcp', resource: MCP_RESOURCE, codeChallenge: 'a'.repeat(43),
    });
    expect(result).toHaveProperty('code');
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({
      sql: expect.stringContaining('INSERT INTO mcp_oauth_codes'),
      args: expect.arrayContaining(['winner-mcp']),
    }));
  });

  it('replaces an exhausted automatic key without counting it as a user key', async () => {
    const exhausted = { id: 'old-mcp', name: 'ChatGPT MCP connection', purpose: 'mcp_oauth', plan: 'free', expires_at: null, runs_used: 1000, runs_limit: 1000 };
    const replacement = { id: 'new-mcp', name: 'ChatGPT MCP connection', purpose: 'mcp_oauth', plan: 'free', expires_at: null, runs_used: 0, runs_limit: 1000 };
    mocks.getKeysByTenantId.mockResolvedValueOnce([exhausted]).mockResolvedValueOnce([]);
    mocks.revokeKeyForTenant.mockResolvedValue(true);
    mocks.generateApiKey.mockResolvedValue(replacement);
    const result = await createAuthorizationCodeForAccount({
      clientId: 'client_123', redirectUri, cookieHeader: 'lex_account_session=valid',
      scope: 'mcp', resource: MCP_RESOURCE, codeChallenge: 'a'.repeat(43),
    });
    expect(result).toHaveProperty('code');
    expect(mocks.revokeKeyForTenant).toHaveBeenCalledWith('old-mcp', user.tenantId);
    expect(mocks.generateApiKey).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'mcp_oauth' }));
  });
});
