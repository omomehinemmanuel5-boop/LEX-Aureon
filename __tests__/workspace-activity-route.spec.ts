import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  accountFromCookie: vi.fn(),
  execute: vi.fn(),
  initSchema: vi.fn(),
  initApiKeySchema: vi.fn(),
  ensureApprovalRequestSchema: vi.fn(),
  listApprovalRequests: vi.fn(),
}));

vi.mock('@/lib/auth_accounts', () => ({ accountFromCookie: mocks.accountFromCookie }));
vi.mock('@/lib/db', () => ({ getClient: () => ({ execute: mocks.execute }), initSchema: mocks.initSchema }));
vi.mock('@/lib/api_keys', () => ({ initApiKeySchema: mocks.initApiKeySchema }));
vi.mock('@/lib/approval_requests', () => ({
  ensureApprovalRequestSchema: mocks.ensureApprovalRequestSchema,
  listApprovalRequests: mocks.listApprovalRequests,
}));

import { GET } from '../app/api/workspace/activity/route';

describe('GET /api/workspace/activity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.accountFromCookie.mockResolvedValue({ id: 'owner-a', tenantId: 'tenant-a', email: 'owner@example.test' });
    mocks.listApprovalRequests.mockResolvedValue([{
      request_id: 'request-a', owner_id: 'owner-a', session_id: 'session-a',
      tool_name: 'deploy', args_json: '{"secret":"must-not-leak"}',
      status: 'approved', created_at: 100, expires_at: Date.now() + 60_000, decided_at: 150, decided_by: 'owner-a',
    }]);
    mocks.execute.mockResolvedValue({ rows: [{
      receipt_id: 'receipt-a', tool_name: 'deploy', decision: 'APPROVED',
      risk_level: 'LOW', m_score: 0.42, policy_version: 'v1',
      created_at: '2026-12-05T12:00:00.000Z', session_id: 'session-a',
    }] });
  });

  it('returns only tenant approval metadata and API-key-attributed receipts', async () => {
    const response = await GET(new Request('https://lexaureon.com/api/workspace/activity?limit=7', {
      headers: { cookie: 'lex_session=test' },
    }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.tenant_id).toBe('tenant-a');
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]).toMatchObject({ request_id: 'request-a', status: 'approved' });
    expect(JSON.stringify(body)).not.toContain('must-not-leak');
    expect(body.receipts[0]).toMatchObject({ receipt_id: 'receipt-a', decision: 'APPROVED' });
    const sql = String(mocks.execute.mock.calls[0][0].sql);
    expect(sql).toContain("tr.actor_id = 'api_key:'");
    expect(sql).toContain('k.tenant_id = ?');
    expect(mocks.execute.mock.calls[0][0].args[0]).toBe('tenant-a');
    expect(mocks.listApprovalRequests).toHaveBeenCalledWith('tenant-a', expect.any(Number), 7);
  });

  it('rejects unauthenticated requests before querying tenant data', async () => {
    mocks.accountFromCookie.mockResolvedValue(null);
    const response = await GET(new Request('https://lexaureon.com/api/workspace/activity'));
    expect(response.status).toBe(401);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.listApprovalRequests).not.toHaveBeenCalled();
  });
});
