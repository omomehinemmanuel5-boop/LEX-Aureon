import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  accountFromCookie: vi.fn(),
  execute: vi.fn(),
  initSchema: vi.fn(),
  initApiKeySchema: vi.fn(),
}));

vi.mock('@/lib/auth_accounts', () => ({ accountFromCookie: mocks.accountFromCookie }));
vi.mock('@/lib/db', () => ({
  getClient: () => ({ execute: mocks.execute }),
  initSchema: mocks.initSchema,
}));
vi.mock('@/lib/api_keys', () => ({ initApiKeySchema: mocks.initApiKeySchema }));

import { GET } from '../app/api/workspace/receipts/[id]/route';

const receiptRow = {
  receipt_id: 'TCR-0123456789ABCDEF',
  session_id: 'session-private-123',
  tool_name: 'write_file_governed',
  decision: 'APPROVED',
  c_score: 0.4,
  r_score: 0.5,
  s_score: 0.6,
  m_score: 0.4,
  risk_level: 'LOW',
  sigma_viol: 0,
  reason: 'Policy conditions satisfied.',
  policy_version: 'v1.2',
  created_at: '2026-12-06T00:00:00.000Z',
};

describe('GET /api/workspace/receipts/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.accountFromCookie.mockResolvedValue({ id: 'owner-a', tenantId: 'tenant-a', email: 'owner@example.test' });
    mocks.initSchema.mockResolvedValue(undefined);
    mocks.initApiKeySchema.mockResolvedValue(undefined);
    mocks.execute.mockResolvedValue({ rows: [{ ...receiptRow }] });
  });

  it('requires an authenticated tenant before reading receipt data', async () => {
    mocks.accountFromCookie.mockResolvedValue(null);
    const response = await GET(new Request('https://lexaureon.com/api/workspace/receipts/TCR-0123456789ABCDEF'), {
      params: Promise.resolve({ id: 'TCR-0123456789ABCDEF' }),
    });
    expect(response.status).toBe(401);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('returns safe receipt fields only for the authenticated tenant', async () => {
    const response = await GET(new Request('https://lexaureon.com/api/workspace/receipts/TCR-0123456789ABCDEF', {
      headers: { cookie: 'lex_account_session=test' },
    }), { params: Promise.resolve({ id: 'TCR-0123456789ABCDEF' }) });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.receipt).toMatchObject({ receipt_id: receiptRow.receipt_id, tool_name: receiptRow.tool_name, m_score: 0.4 });
    expect(mocks.execute.mock.calls[0][0].args).toEqual([receiptRow.receipt_id, 'tenant-a']);
    expect(String(mocks.execute.mock.calls[0][0].sql)).toContain('k.tenant_id = ?');
    expect(JSON.stringify(body)).not.toContain('args_json');
    expect(JSON.stringify(body)).not.toContain('api_key');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  });

  it('does not disclose receipts belonging to another tenant', async () => {
    mocks.execute.mockResolvedValue({ rows: [] });
    const response = await GET(new Request('https://lexaureon.com/api/workspace/receipts/TCR-0123456789ABCDEF', {
      headers: { cookie: 'lex_account_session=test' },
    }), { params: Promise.resolve({ id: 'TCR-0123456789ABCDEF' }) });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'Receipt not found for this workspace.' });
  });
});
