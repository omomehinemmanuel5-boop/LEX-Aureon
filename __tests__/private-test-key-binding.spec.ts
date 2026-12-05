import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbExecute: vi.fn(),
  transaction: vi.fn(),
  txExecute: vi.fn(),
  commit: vi.fn(),
  rollback: vi.fn(),
  getClient: vi.fn(),
}));
vi.mock('../lib/db', () => ({ getClient: mocks.getClient }));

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
  mocks.txExecute.mockImplementation(async (query: unknown) => {
    const sql = querySql(query);
    if (sql.includes('FROM api_keys WHERE id = ?')) {
      return { rows: [{ id: keyId, plan: 'private_test', tenant_id: oldTenant, expires_at: Date.now() + 60_000, runs_used: 2, runs_limit: 100 }] };
    }
    if (sql.includes('FROM tenant_environments')) return { rows: [{ environment_id: keyId }] };
    if (sql.includes('FROM tenant_members') && sql.includes('actor_id = ?')) {
      const args = queryArgs(query);
      if (args[0] === oldTenant) return { rows: [{ role: 'owner', status: 'active' }] };
      return { rows: [] };
    }
    return { rows: [], rowsAffected: 1 };
  });
  const tx = {
    execute: mocks.txExecute,
    commit: mocks.commit,
    rollback: mocks.rollback,
  };
  mocks.transaction.mockResolvedValue(tx);
  mocks.getClient.mockReturnValue({ execute: mocks.dbExecute, transaction: mocks.transaction });
}

describe('private-test key tenant binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupGoodTransaction();
  });

  it('classifies active, expired, exhausted, tenantless, and already-bound keys in preview', async () => {
    const now = Date.now();
    mocks.dbExecute.mockResolvedValueOnce({ rows: [
      { id: 'a', name: 'active', tenant_id: oldTenant, expires_at: now + 10000, runs_used: 0, runs_limit: 10 },
      { id: 'b', name: 'expired', tenant_id: oldTenant, expires_at: now - 1, runs_used: 0, runs_limit: 10 },
      { id: 'c', name: 'exhausted', tenant_id: oldTenant, expires_at: null, runs_used: 10, runs_limit: 10 },
      { id: 'd', name: 'unbound', tenant_id: null, expires_at: null, runs_used: 0, runs_limit: 10 },
      { id: 'e', name: 'current', tenant_id: newTenant, expires_at: null, runs_used: 0, runs_limit: 10 },
    ] });
    const candidates = await listPrivateTestKeyBindingCandidates(newTenant);
    expect(candidates.map(item => item.status)).toEqual([
      'ready', 'expired', 'exhausted', 'missing_tenant', 'already_bound',
    ]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('atomically moves the selected key and its environment while preserving the key identity', async () => {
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

  it('rolls back all selected keys when any key is missing its expected environment', async () => {
    const original = mocks.txExecute.getMockImplementation()!;
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      if (querySql(query).includes('FROM tenant_environments')) return { rows: [] };
      return original(query);
    });
    await expect(rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    })).rejects.toThrow(/missing its expected source environment/);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.txExecute.mock.calls.some(([query]) => querySql(query).startsWith('UPDATE api_keys SET tenant_id'))).toBe(false);
  });

  it('rejects expired keys rather than reviving them', async () => {
    mocks.txExecute.mockImplementation(async (query: unknown) => {
      const sql = querySql(query);
      if (sql.includes('FROM api_keys WHERE id = ?')) {
        return { rows: [{ id: keyId, plan: 'private_test', tenant_id: oldTenant, expires_at: Date.now() - 1, runs_used: 0, runs_limit: 100 }] };
      }
      return { rows: [], rowsAffected: 1 };
    });
    await expect(rebindPrivateTestKeys({
      keyIds: [keyId], targetTenantId: newTenant, targetEmail: 'owner@example.com', migratedBy: 'admin-password',
    })).rejects.toThrow(/expired/);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    expect(mocks.commit).not.toHaveBeenCalled();
  });
});
