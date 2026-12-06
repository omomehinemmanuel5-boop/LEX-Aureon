import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  accountFromCookie: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('@/lib/auth_accounts', () => ({ accountFromCookie: mocks.accountFromCookie }));
vi.mock('@/lib/db', () => ({ getClient: () => ({ execute: mocks.execute }) }));
vi.mock('@/lib/security/approval_origin', () => ({ isTrustedLexKeyApiOrigin: vi.fn(() => true) }));

import { POST } from '../app/api/crypto-payments/route';

describe('POST /api/crypto-payments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.accountFromCookie.mockResolvedValue({
      id: 'owner-a',
      tenantId: 'tenant-a',
      email: 'owner@example.test',
    });
    mocks.execute.mockResolvedValue({ rows: [] });
  });

  it('records a tenant-bound payment for manual review and never provisions a key automatically', async () => {
    const response = await POST(new Request('https://lexaureon.com/api/crypto-payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'lex_session=test' },
      body: JSON.stringify({ txId: '0x' + 'A'.repeat(64), coin: 'ETH' }),
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.verification.status).toBe('needs_review');
    expect(body.verification.reason).toContain('manual review');
    expect(body.keyIssued).toBe(false);
    expect(mocks.execute).toHaveBeenCalledTimes(5);
    const insert = mocks.execute.mock.calls.find(([arg]) => typeof arg === 'object' && String(arg.sql).includes('INSERT INTO crypto_payments'));
    expect(insert?.[0].args).toContain('owner-a');
    expect(insert?.[0].args).toContain('tenant-a');
    expect(String(insert?.[0].sql)).toContain("'UNQUOTED'");
    expect(String(insert?.[0].sql)).toContain('quote_status');
    expect(insert?.[0].args).toContain(('0x' + 'a'.repeat(64)).toLowerCase());
    expect(insert?.[0].args).toContain('0x4CE01F213526CE52dC4C9A5d21b5641BB85a04ec');
    expect(String(insert?.[0].sql)).toContain("quote_status, status");
    const update = mocks.execute.mock.calls.find(([arg]) => typeof arg === 'object' && String(arg.sql).includes('UPDATE crypto_payments'));
    expect(update?.[0].args[0]).toBe('needs_review');
    expect(update?.[0].args[2]).toBeNull();
  });

  it('returns the existing tenant payment state for a duplicate transaction hash', async () => {
    mocks.execute
      .mockResolvedValueOnce({ rows: [] }) // create table
      .mockResolvedValueOnce({ rows: [] }) // destination address migration
      .mockResolvedValueOnce({ rows: [] }) // quote status migration
      .mockRejectedValueOnce(new Error('UNIQUE constraint failed: crypto_payments.tx_id'))
      .mockResolvedValueOnce({ rows: [{
        user_id: 'owner-a',
        tenant_id: 'tenant-a',
        status: 'needs_review',
        verification_reason: 'Already recorded for manual review.',
      }] });

    const response = await POST(new Request('https://lexaureon.com/api/crypto-payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'lex_session=test' },
      body: JSON.stringify({ txId: '0x' + 'b'.repeat(64), coin: 'ETH' }),
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.duplicate).toBe(true);
    expect(body.verification.status).toBe('needs_review');
    expect(mocks.execute).toHaveBeenCalledTimes(5);
  });

  it('blocks a transaction hash already claimed by a different tenant', async () => {
    mocks.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('UNIQUE constraint failed: crypto_payments.tx_id'))
      .mockResolvedValueOnce({ rows: [{
        user_id: 'owner-b',
        tenant_id: 'tenant-b',
        status: 'needs_review',
        verification_reason: 'Already submitted.',
        api_key_id: null,
      }] });

    const response = await POST(new Request('https://lexaureon.com/api/crypto-payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'lex_session=test' },
      body: JSON.stringify({ txId: '0x' + 'd'.repeat(64), coin: 'ETH' }),
    }));

    expect(response.status).toBe(409);
    expect(mocks.execute).toHaveBeenCalledTimes(5);
  });

  it('rejects unauthenticated payment submissions before touching the ledger', async () => {
    mocks.accountFromCookie.mockResolvedValue(null);
    const response = await POST(new Request('https://lexaureon.com/api/crypto-payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txId: '0x' + 'c'.repeat(64), coin: 'ETH' }),
    }));

    expect(response.status).toBe(401);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
