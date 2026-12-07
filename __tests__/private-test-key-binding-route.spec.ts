import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getVerifiedAccountByTenantId: vi.fn(),
  generateApiKey: vi.fn(),
  checkRateLimit: vi.fn(),
  getClientIp: vi.fn(() => '192.0.2.44'),
  listPrivateTestKeyBindingCandidates: vi.fn(),
  rebindPrivateTestKeys: vi.fn(),
}));
vi.mock('@/lib/auth_accounts', () => ({ getVerifiedAccountByTenantId: mocks.getVerifiedAccountByTenantId }));
vi.mock('@/lib/api_keys', () => ({ generateApiKey: mocks.generateApiKey }));
vi.mock('@/lib/rate_limit', () => ({ checkRateLimit: mocks.checkRateLimit, getClientIp: mocks.getClientIp }));
vi.mock('@/lib/private_test_key_binding', () => ({
  listPrivateTestKeyBindingCandidates: mocks.listPrivateTestKeyBindingCandidates,
  rebindPrivateTestKeys: mocks.rebindPrivateTestKeys,
}));

import { POST as issueKey } from '../app/api/admin/mcp-test-key/route';
import { POST as bindKeys } from '../app/api/admin/mcp-test-key/bind/route';

const owner = {
  id: 'user_12345678',
  email: 'owner@example.com',
  name: 'Owner',
  tenantId: 'tn_user_12345678',
  plan: 'free' as const,
};

function request(path: string, body: unknown, password = 'test-admin-password') {
  return new Request(`https://www.lexaureon.com${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${password}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('admin private-test key tenant binding', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_PASSWORD', 'test-admin-password');
    vi.stubEnv('MCP_PRIVATE_TEST_OWNER_TENANT_ID', owner.tenantId);
    vi.clearAllMocks();
    mocks.getVerifiedAccountByTenantId.mockResolvedValue(owner);
    mocks.generateApiKey.mockResolvedValue({
      id: 'key-id-12345678', key: 'lex_sk_secret', name: 'MCP test', plan: 'private_test',
      runs_limit: 1_000_000_000, expires_at: Date.now() + 7_200_000,
    });
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 4, retryAfter: 0 });
    mocks.listPrivateTestKeyBindingCandidates.mockResolvedValue([
      { id: 'key-id-12345678', status: 'tenantless_ready', tenant_id: null, name: 'Current', expires_at: null, runs_used: 3, runs_limit: 1_000_000_000 },
    ]);
    mocks.rebindPrivateTestKeys.mockResolvedValue({ rebound: ['key-id-12345678'], alreadyBound: [] });
  });

  afterEach(() => vi.unstubAllEnvs());

  it('creates a key for the configured verified account and ignores a caller-supplied email', async () => {
    const response = await issueKey(request('/api/admin/mcp-test-key', {
      email: 'attacker@example.test', name: 'My test key',
    }));
    expect(response.status).toBe(200);
    expect(mocks.getVerifiedAccountByTenantId).toHaveBeenCalledWith(owner.tenantId);
    expect(mocks.generateApiKey).toHaveBeenCalledWith({
      email: owner.email,
      name: 'My test key',
      plan: 'private_test',
      tenantId: owner.tenantId,
    });
    const result = await response.json();
    expect(result).toMatchObject({ owner_email: owner.email, tenant_id: owner.tenantId });
    expect(result.key).toBe('lex_sk_secret');
  });

  it('fails closed rather than issuing an unbound key when the target tenant is not configured', async () => {
    vi.stubEnv('MCP_PRIVATE_TEST_OWNER_TENANT_ID', '');
    const response = await issueKey(request('/api/admin/mcp-test-key', {}));
    expect(response.status).toBe(503);
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });

  it('fails closed when the configured tenant has no verified active owner', async () => {
    mocks.getVerifiedAccountByTenantId.mockResolvedValueOnce(null);
    const response = await issueKey(request('/api/admin/mcp-test-key', {}));
    expect(response.status).toBe(503);
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });

  it('requires the admin credential for generation and migration', async () => {
    const response = await issueKey(request('/api/admin/mcp-test-key', {}, 'wrong-password'));
    expect(response.status).toBe(401);
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });

  it('previews candidates without applying a migration', async () => {
    const response = await bindKeys(request('/api/admin/mcp-test-key/bind', { action: 'preview' }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.dry_run).toBe(true);
    expect(body.candidates[0].status).toBe('tenantless_ready');
    expect(mocks.listPrivateTestKeyBindingCandidates).toHaveBeenCalledWith(owner.tenantId, owner.email);
    expect(mocks.rebindPrivateTestKeys).not.toHaveBeenCalled();
  });

  it('requires an exact confirmation phrase and selected key IDs before rebinding', async () => {
    const response = await bindKeys(request('/api/admin/mcp-test-key/bind', {
      action: 'rebind', key_ids: ['key-id-12345678'],
    }));
    expect(response.status).toBe(400);
    expect(mocks.rebindPrivateTestKeys).not.toHaveBeenCalled();
  });

  it('submits only explicitly selected IDs for the configured verified account', async () => {
    const response = await bindKeys(request('/api/admin/mcp-test-key/bind', {
      action: 'rebind',
      key_ids: ['key-id-12345678'],
      confirmation: 'REBIND_SELECTED_PRIVATE_TEST_KEYS',
    }));
    expect(response.status).toBe(200);
    expect(mocks.rebindPrivateTestKeys).toHaveBeenCalledWith({
      keyIds: ['key-id-12345678'],
      targetTenantId: owner.tenantId,
      targetEmail: owner.email,
      migratedBy: owner.id,
    });
    expect((await response.json()).rebound).toEqual(['key-id-12345678']);
  });

  it('activates owner recovery only with its exact confirmation phrase and selected IDs', async () => {
    const response = await bindKeys(request('/api/admin/mcp-test-key/bind', {
      action: 'rebind',
      key_ids: ['key-id-12345678'],
      confirmation: 'CONFIRM_OWNER_RECOVERY_FOR_SELECTED_ACTIVE_PRIVATE_TEST_KEYS',
    }));
    expect(response.status).toBe(200);
    expect(mocks.rebindPrivateTestKeys).toHaveBeenCalledWith({
      keyIds: ['key-id-12345678'],
      targetTenantId: owner.tenantId,
      targetEmail: owner.email,
      migratedBy: owner.id,
      mode: 'owner_recovery',
    });
  });
});
