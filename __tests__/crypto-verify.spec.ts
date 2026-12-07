import { describe, expect, it } from 'vitest';
import { verifyPayment } from '../lib/crypto_verify';

describe('crypto payment verification safety boundary', () => {
  it('keeps every supported asset in manual review until finality checks are implemented', async () => {
    const coins = ['btc', 'eth', 'sol', 'bnb', 'xrp', 'trx', 'ltc', 'ada', 'ton', 'xlm'] as const;
    for (const coin of coins) {
      const result = await verifyPayment(coin, 'a'.repeat(64), 'recipient-address', 1);
      expect(result.status).toBe('needs_review');
      expect(result.reason).toContain('reviewer must validate');
    }
  });

  it('rejects malformed transaction identifiers without attempting verification', async () => {
    const result = await verifyPayment('btc', 'short', 'recipient-address', 1);
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('invalid length');
  });
});
