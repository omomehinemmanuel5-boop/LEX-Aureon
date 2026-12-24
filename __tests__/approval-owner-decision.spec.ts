import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../lib/db', () => ({ getClient: () => ({ execute }) }));

import { decideApprovalRequestForOwner } from '../lib/approval_owner_decision';

describe('atomic authenticated owner approval decision', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    execute.mockImplementation(async (query: string | { sql?: string }) => {
      const sql = typeof query === 'string' ? query : query.sql ?? '';
      if (sql.startsWith('PRAGMA table_info(approval_requests)')) return { rows: [{ name: 'owner_id' }, { name: 'tenant_id' }] };
      return { rows: [], rowsAffected: 1 };
    });
  });

  it('binds the conditional update to request, owner, tenant, pending status and expiry', async () => {
    expect(await decideApprovalRequestForOwner({
      requestId: 'a'.repeat(22), ownerId: 'owner-a', tenantId: 'tenant-a',
      decision: 'approved', nowMs: 1_900_000_000_000,
    })).toBe(true);
    const update = execute.mock.calls.find(([query]) =>
      typeof query !== 'string' && query.sql.startsWith('UPDATE approval_requests'))?.[0] as { sql: string; args: unknown[] };
    expect(update.sql).toContain('EXISTS (SELECT 1 FROM api_keys k');
    expect(update.sql).toContain('tenant_id = ?');
    expect(update.sql).toContain('FROM tenant_members m');
    expect(update.sql).toContain("m.actor_id = 'user:' || ?");
    expect(update.sql).toContain("m.role = 'owner'");
    expect(update.sql).toContain("m.status = 'active'");
    expect(update.sql).toContain('u.email_verified = 1');
    expect(update.sql).toContain("status = 'pending'");
    expect(update.sql).toContain('expires_at > ?');
    expect(update.args).toEqual([
      'approved', 1_900_000_000_000, 'user:owner-a', 'a'.repeat(22),
      'tenant-a', 'tenant-a', 'owner-a', 'owner-a', 1_900_000_000_000,
    ]);
  });

  it('fails closed for malformed identifiers and zero-row updates', async () => {
    expect(await decideApprovalRequestForOwner({
      requestId: 'bad', ownerId: 'owner-a', tenantId: 'tenant-a', decision: 'approved',
    })).toBe(false);
    execute.mockImplementation(async (query: { sql?: string } | string) => {
      const sql = typeof query === 'string' ? query : query.sql ?? '';
      if (sql.startsWith('PRAGMA table_info(approval_requests)')) return { rows: [{ name: 'owner_id' }, { name: 'tenant_id' }] };
      return { rows: [], rowsAffected: sql.startsWith('UPDATE approval_requests') ? 0 : 1 };
    });
    expect(await decideApprovalRequestForOwner({
      requestId: 'a'.repeat(22), ownerId: 'owner-a', tenantId: 'tenant-a', decision: 'denied',
    })).toBe(false);
  });
});
