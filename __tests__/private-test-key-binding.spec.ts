import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbExecute: vi.fn(),
  transaction: vi.fn(),
  txExecute: vi.fn(),
  commit: vi.fn(),
  rollback: vi.fn(),
  getClient: vi.fn(),
  initTenantSchema: vi.fn(),
}));
vi.mock('../lib/db', () => ({ getClient: mocks.getClient, initTenantSchema: mocks.initTenantSchema }));

import {
  listPrivateTestKeyBindingCandidates,
  rebindPrivateTestKeys,
} from '../lib/private_test_key_binding';

const keyId = 'key-id-12345678';
const oldTenant = 'tn_personal_old12345678';
const newTenant = 'tn_user_new12345678';

function querySql(query: unknown): string {
  return typeof query === 'string' ? query : String((query as { sql?: unknown }).sql ?? '');
}

function queryArgs(query: unknown): unknown[] {
  return typeof query === 'string' ? [] : ((query as { args?: unknown[] }).args ?? []);
}

function setupGoodTransaction() {
  mocks.dbExecute.mockResolvedValue({ rows: [], rowsAffected: 0 });
  mocks.commit.mockResolvedValue(undefined);
  mocks.rollback.mockResolvedValue(undefined);
  mocks.initTenantSchema.mockResolvedValue(undefined);
  mocks.txExecute.mockImplementation(async (query: unknown) => {
    const sql = querySql(query);
    if (sql.includes('FROM api_keys WHERE id = ?')) {
      return { rows: [{ id: keyId, plan: 'private_test', email: 'private-test@lexaureon.local', tenant_id: oldTenant, expires_at: Date.now() + 60_000, runs_used: 2, runs_limit: 100 }] };
    }
    if (sql.includes('FROM tenant_environments')) return { rows: [{ environment_id: keyId, tenant_id: oldTenant, status: 'active' }] };
    if (sql.includes('SELECT tenant_id, status FROM tenant_members WHERE actor_id = ?')) {
      return { rows: [{ tenant_id: oldTenant, status: 'active' }] };
    }
    if (sql.includes('SELECT status FROM tenant_members')) return { rows: [] };
    return { rows: [], rowsAffected: 1 };
  });
  const tx = { execute: mocks.txExecute, commit: mocks.commit, rollback: mocks.rollback };
  mocks.transaction.mockResolvedValue(tx);
  mocks.getClient.mockReturnValue({ execute: mocks.dbExecute, transaction: mocks.transaction });
}

describe('private-test key tenant binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupGoodTransaction();
  });

  it('classifies active, expired, exhausted, tenantless, owner-mismatched, incomplete, and already-bound keys', async () => {
    const now = Date.now();
    mocks.dbExecute.mockResolvedValueOnce({ rows: [
      { id: 'a', name: 'active', tenant_id: oldTenant, expires_at: now + 10000, runs_used: 0, runs_limit: 10, has_environment: 1, has_membership: 1 },
      { id: 'b', name: 'expired', tenant_id: oldTenant, expires_at: now - 1, runs_used: 0, runs_limit: 10, has_environment: 1, has_membership: 1 },
      { id: 'c', name: 'exhausted', tenant_id: oldTenant, expires_at: null, runs_used: 10, runs_limit: 10, has_environment: 1, has_membership: 1 },
      { id: 'd', name: 'unbound', email: 'owner@example.com', tenant_id: null, expires_at: null, runs_used: 0, runs_limit: 10, has_environment: 0, has_membership: 0 },
      { id: 'e', name: 'unbound-other-owner', email: 'other@example.com', tenant_id: null, expires_at: null, runs_used: 0, runs_limit: 10, has_environment: 0, has_membership: 0 },
      { id: 'f', name: 'current', tenant_id: newTenant, expires_at: null, runs_used: 0, runs_limit: 10, has_environment: 1, has_membership: 1 },
      { id: 'g', name: 'incomplete', tenant_id: oldTenant, expires_at: null, runs_used: 0, runs_limit: 10, has_environment: 0, has_membership: 1 },
    ] });
    const candidates = await listPrivateTestKeyBindingCandidates(newTenant, 'owner@example.com');
    expect(candidates.map(item => item.status)).toEqual([
      'ready', 'expired', 'exhausted', 'tenantless_ready', 'owner_recovery_ready', 'already_bound', 'incomplete_tenant_state',
    ]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('atomically moves a source-bound key and its environment while preserving key identity', async () => {
    const result = await rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    });
    expect(result).toEqual({ rebound: [keyId], alreadyBound: [] });
    expect(mocks.transaction).toHaveBeenCalledWith('write');
    expect(mocks.commit).toHaveBeenCalledOnce();
    expect(mocks.rollback).not.toHaveBeenCalled();
    const statements = mocks.txExecute.mock.calls.map(([query]) => querySql(query));
    expect(statements).toContainEqual(expect.stringContaining('UPDATE api_keys SET tenant_id = ?, email = ?'));
    expect(statements).toContainEqual(expect.stringContaining('UPDATE tenant_environments SET tenant_id = ?'));
    expect(statements).toContainEqual(expect.stringContaining('INSERT INTO private_test_key_binding_audit'));
    expect(statements.some(sql => sql.includes('UPDATE approval_requests') || sql.includes('INSERT INTO approval_requests'))).toBe(false);
    const keyUpdate = mocks.txExecute.mock.calls.find(([query]) => querySql(query).startsWith('UPDATE api_keys SET tenant_id'))![0];
    expect(queryArgs(keyUpdate)).toEqual([newTenant, 'owner@example.com', keyId, oldTenant, expect.any(Number)]);
  });

  it('binds a clean tenantless key in strict mode and provisions membership and environment', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      const sql = querySql(query);
      if (sql.includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: null, email: 'owner@example.com', expires_at: null, runs_used: 185, runs_limit: 1_000_000_000 }] };
      }
      if (sql.includes('FROM tenant_environments') || sql.includes('FROM tenant_members')) return { rows: [] };
      return { rows: [], rowsAffected: 1 };
    });
    const result = await rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    });
    expect(result).toEqual({ rebound: [keyId], alreadyBound: [] });
    expect(mocks.commit).toHaveBeenCalledOnce();
    const calls = mocks.txExecute.mock.calls;
    const update = calls.find(([query]) => querySql(query).startsWith('UPDATE api_keys SET tenant_id'))![0];
    expect(querySql(update)).toContain('tenant_id IS NULL');
    expect(queryArgs(update)).toEqual([newTenant, 'owner@example.com', keyId, expect.any(Number)]);
    expect(calls.some(([query]) => querySql(query).startsWith('INSERT INTO tenant_members'))).toBe(true);
    expect(calls.some(([query]) => querySql(query).startsWith('INSERT INTO tenant_environments'))).toBe(true);
    const audit = calls.find(([query]) => querySql(query).startsWith('INSERT INTO private_test_key_binding_audit'))![0];
    expect(queryArgs(audit)).toContain('__unbound__');
  });

  it('rejects a tenantless key with an orphaned environment', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      const sql = querySql(query);
      if (sql.includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: null, email: 'owner@example.com', expires_at: null, runs_used: 0, runs_limit: 100 }] };
      }
      if (sql.includes('FROM tenant_environments')) return { rows: [{ environment_id: keyId, tenant_id: oldTenant, status: 'active' }] };
      return { rows: [], rowsAffected: 1 };
    });
    await expect(rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    })).rejects.toThrow(/environment or membership without a tenant binding/);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.txExecute.mock.calls.some(([query]) => querySql(query).startsWith('UPDATE api_keys SET tenant_id'))).toBe(false);
  });

  it('rejects tenantless keys identified to a different email in strict mode', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      const sql = querySql(query);
      if (sql.includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: null, email: 'someone-else@example.com', expires_at: null, runs_used: 0, runs_limit: 100 }] };
      }
      if (sql.includes('FROM tenant_environments') || sql.includes('FROM tenant_members')) return { rows: [] };
      return { rows: [], rowsAffected: 1 };
    });
    await expect(rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    })).rejects.toThrow(/owner email does not match/);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('rolls back when a source-bound key has incomplete tenant links', async () => {
    const original = mocks.txExecute.getMockImplementation()!;
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      if (querySql(query).includes('FROM tenant_environments')) return { rows: [] };
      return original(query);
    });
    await expect(rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    })).rejects.toThrow(/partial or conflicting source environment\/membership/);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.txExecute.mock.calls.some(([query]) => querySql(query).startsWith('UPDATE api_keys SET tenant_id'))).toBe(false);
  });

  it('owner recovery replaces a legacy placeholder email only for a key with no tenant links', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      const sql = querySql(query);
      if (sql.includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: null, email: 'private-test@lexaureon.local', expires_at: null, runs_used: 42, runs_limit: 1_000_000_000 }] };
      }
      if (sql.includes('FROM tenant_environments') || sql.includes('FROM tenant_members')) return { rows: [] };
      return { rows: [], rowsAffected: 1 };
    });
    const result = await rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password', mode: 'owner_recovery',
    });
    expect(result).toEqual({ rebound: [keyId], alreadyBound: [] });
    expect(mocks.commit).toHaveBeenCalledOnce();
    expect(mocks.txExecute.mock.calls.some(([query]) => querySql(query).startsWith('INSERT INTO tenant_members'))).toBe(true);
    expect(mocks.txExecute.mock.calls.some(([query]) => querySql(query).startsWith('INSERT INTO tenant_environments'))).toBe(true);
  });

  it('owner recovery repairs a linkless legacy source tenant but rejects partial source setups', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      const sql = querySql(query);
      if (sql.includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: oldTenant, email: 'private-test@lexaureon.local', expires_at: null, runs_used: 4, runs_limit: 1_000_000_000 }] };
      }
      if (sql.includes('FROM tenant_environments') || sql.includes('FROM tenant_members')) return { rows: [] };
      return { rows: [], rowsAffected: 1 };
    });
    const result = await rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password', mode: 'owner_recovery',
    });
    expect(result).toEqual({ rebound: [keyId], alreadyBound: [] });
    expect(mocks.commit).toHaveBeenCalledOnce();
    expect(mocks.txExecute.mock.calls.some(([query]) => querySql(query).startsWith('INSERT INTO tenant_environments'))).toBe(true);
  });

  it('rejects expired or exhausted keys in owner recovery mode', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      if (querySql(query).includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: oldTenant, expires_at: Date.now() - 1, runs_used: 0, runs_limit: 100 }] };
      }
      return { rows: [], rowsAffected: 1 };
    });
    await expect(rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password', mode: 'owner_recovery',
    })).rejects.toThrow(/expired/);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
  });
});
