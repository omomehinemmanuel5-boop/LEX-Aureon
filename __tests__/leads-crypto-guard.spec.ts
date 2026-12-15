import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getClient: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ getClient: mocks.getClient }));
vi.mock('@/lib/env', () => ({ env: { ADMIN_PASSWORD: 'test-only' } }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  errorFields: vi.fn(() => ({})),
}));

import { POST } from '../app/api/leads/route';

describe('legacy public crypto lead guard', () => {
  it('rejects crypto_upgrade before touching storage or issuing credentials', async () => {
    const response = await POST(new Request('https://lexaureon.com/api/leads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'payer@example.test',
        source: 'crypto_upgrade',
        plan: 'sovereign',
        txId: 'a'.repeat(64),
        coin: 'BTC',
      }),
    }));

    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('verified account') });
    expect(mocks.getClient).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
