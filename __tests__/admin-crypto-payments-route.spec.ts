import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  generateApiKey: vi.fn(),
  revokeKeyForTenant: vi.fn(),
  sendKeyDeliveryEmail: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/env', () => ({ env: { ADMIN_PASSWORD: 'test-password' } }));
vi.mock('@/lib/db', () => ({ getClient: () => ({ execute: mocks.execute }) }));
vi.mock('@/lib/api_keys', () => ({
  generateApiKey: mocks.generateApiKey,
  revokeKeyForTenant: mocks.revokeKeyForTenant,
}));
vi.mock('@/lib/notify', () => ({ sendKeyDeliveryEmail: mocks.sendKeyDeliveryEmail }));
vi.mock('@/lib/security/approval_origin', () => ({ isTrustedApprovalOrigin: vi.fn(() => true) }));
vi.mock('@/lib/rate_limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  getClientIp: () => '127.0.0.1',
}));

import { GET, POST } from '../app/api/admin/crypto-payments/route';

const adminHeaders = { 'x-admin-password': 'test-password' };
const paymentRow = {
  id: 'pay_123456789',
  email: 'payer@example.test',
  tenant_id: 'tenant-a',
  coin: 'ETH',
  amount: 'UNQUOTED',
  destination_address: '0x4CE01F213526CE52dC4C9A5d21b5641BB85a04ec',
  quote_status: 'unquoted',
  status: 'needs_review',
  verification_reason: 'Payment proof recorded for manual review.',
  created_at: 1796500000,
  tx_id: '0x' + 'a'.repeat(64),
  api_key_id: null,
};

describe('/api/admin/crypto-payments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.execute.mockImplementation(async (query: unknown) => {
      const sql = String(typeof query === 'string' ? query : (query as { sql?: string }).sql ?? '');
      if (sql.includes('SELECT id, email, tenant_id, status, api_key_id')) return { rows: [paymentRow] };
      if (sql.includes("SET status = 'provisioning'")) return { rowsAffected: 1 };
      if (sql.includes("SET status = 'verified'")) return { rowsAffected: 1 };
      return { rows: [], rowsAffected: 1 };
    });
    mocks.generateApiKey.mockResolvedValue({
      id: 'key-12345678',
      key: 'lex_sk_one_time_secret',
      name: 'Sovereign (ETH manual payment)',
      plan: 'sovereign',
      runs_limit: 10000,
    });
    mocks.revokeKeyForTenant.mockResolvedValue(true);
    mocks.sendKeyDeliveryEmail.mockResolvedValue({ sent: false, reason: 'provider unavailable' });
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, storageError: false, retryAfter: 0 });
  });

  it('requires administrator authentication before exposing the review queue', async () => {
    const response = await GET(new Request('https://lexaureon.com/api/admin/crypto-payments'));
    expect(response.status).toBe(401);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('lists payment metadata without exposing API key secrets', async () => {
    mocks.execute.mockImplementation(async (query: unknown) => {
      const sql = String(typeof query === 'string' ? query : (query as { sql?: string }).sql ?? '');
      if (sql.includes('ORDER BY created_at DESC LIMIT 100')) return { rows: [{ ...paymentRow, api_key_id: 'key-existing' }] };
      return { rows: [], rowsAffected: 1 };
    });

    const response = await GET(new Request('https://lexaureon.com/api/admin/crypto-payments', { headers: adminHeaders }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.payments[0]).toMatchObject({ id: paymentRow.id, quote_status: 'unquoted', key_issued: true });
    expect(JSON.stringify(body)).not.toContain('lex_sk_');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  });

  it('requires explicit manual-verification confirmation before provisioning', async () => {
    mocks.execute.mockImplementation(async (query: unknown) => {
      const sql = String(typeof query === 'string' ? query : (query as { sql?: string }).sql ?? '');
      if (sql.includes('SELECT id, email, tenant_id, status, api_key_id')) return { rows: [paymentRow] };
      return { rows: [], rowsAffected: 1 };
    });

    const response = await POST(new Request('https://lexaureon.com/api/admin/crypto-payments', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ id: paymentRow.id, action: 'approve', note: 'Verified recipient, amount, chain and finality.' }),
    }));

    expect(response.status).toBe(400);
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });

  it('provisions exactly one tenant-bound 30-day key after explicit manual approval', async () => {
    mocks.execute.mockImplementation(async (query: unknown) => {
      const sql = String(typeof query === 'string' ? query : (query as { sql?: string }).sql ?? '');
      if (sql.includes('SELECT id, email, tenant_id, status, api_key_id')) return { rows: [paymentRow] };
      if (sql.includes("SET status = 'provisioning'")) return { rowsAffected: 1 };
      if (sql.includes("SET status = 'verified'")) return { rowsAffected: 1 };
      return { rows: [], rowsAffected: 1 };
    });

    const response = await POST(new Request('https://lexaureon.com/api/admin/crypto-payments', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        id: paymentRow.id,
        action: 'approve',
        note: 'Verified ETH mainnet recipient, exact amount and finality depth independently.',
        confirmVerified: true,
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, status: 'verified', keyIssued: true, deliverySent: false, key: 'lex_sk_one_time_secret', tenantId: 'tenant-a' });
    expect(mocks.generateApiKey).toHaveBeenCalledWith(expect.objectContaining({
      email: 'payer@example.test',
      plan: 'sovereign',
      tenantId: 'tenant-a',
      expiresAt: expect.any(Number),
    }));
    const expiry = mocks.generateApiKey.mock.calls[0][0].expiresAt;
    expect(expiry).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    expect(mocks.execute).toHaveBeenCalledTimes(6);
  });

  it('does not issue a key if another reviewer already claimed the payment', async () => {
    mocks.execute.mockImplementation(async (query: unknown) => {
      const sql = String(typeof query === 'string' ? query : (query as { sql?: string }).sql ?? '');
      if (sql.includes('SELECT id, email, tenant_id, status, api_key_id')) return { rows: [paymentRow] };
      if (sql.includes("SET status = 'provisioning'")) return { rowsAffected: 0 };
      return { rows: [], rowsAffected: 1 };
    });

    const response = await POST(new Request('https://lexaureon.com/api/admin/crypto-payments', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        id: paymentRow.id,
        action: 'approve',
        note: 'Verified ETH mainnet recipient, exact amount and finality depth independently.',
        confirmVerified: true,
      }),
    }));

    expect(response.status).toBe(409);
    expect(mocks.generateApiKey).not.toHaveBeenCalled();
  });
});
