/**
 * Fail-closed crypto payment verification boundary.
 *
 * Automatic paid-key issuance is intentionally disabled until the application
 * has timestamped, expiring quotes and chain-specific validation of recipient,
 * asset/network, execution success, and finality depth. The former lightweight
 * verifiers treated "confirmed" or "mined" as one confirmation and did not
 * consistently validate execution success; static exchange rates are also
 * not suitable payment quotes.
 *
 * Keep this module as a stable interface for a future verified implementation.
 * Every supported asset currently requires manual review.
 */
export type CoinId = 'btc' | 'eth' | 'sol' | 'bnb' | 'xrp' | 'trx' | 'ltc' | 'ada' | 'ton' | 'xlm';

export interface VerifyResult {
  status: 'verified' | 'needs_review' | 'failed';
  actual_amount?: number;
  confirmations?: number;
  reason: string;
}

export async function verifyPayment(
  coin: CoinId,
  txId: string,
  address: string,
  expectedAmount: number,
): Promise<VerifyResult> {
  void address;
  void expectedAmount;
  if (!txId || txId.trim().length < 20 || txId.trim().length > 128) {
    return { status: 'failed', reason: 'Transaction ID has an invalid length.' };
  }
  return {
    status: 'needs_review',
    reason: `Automatic ${coin.toUpperCase()} verification is paused. A reviewer must validate the transaction, payment amount, and network before any paid key is issued.`,
  };
}
