import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { accountFromCookie } from '@/lib/auth_accounts';
import { getClient } from '@/lib/db';
import { verifyPayment, type CoinId } from '@/lib/crypto_verify';
import { amountForPrice, getCoinConfig } from '@/lib/crypto_coins';
import { generateApiKey } from '@/lib/api_keys';
import { SOVEREIGN_PRICE_USD } from '@/lib/pricing';
import { isTrustedLexKeyApiOrigin } from '@/lib/security/approval_origin';

export const runtime = 'nodejs';

const Schema = z.object({ txId: z.string().trim().min(20).max(128), coin: z.string().min(2).max(32) }).strict();

async function ensurePaymentSchema() {
  await getClient().execute(`CREATE TABLE IF NOT EXISTS crypto_payments (
    id TEXT PRIMARY KEY,
    tx_id TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    email TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'sovereign',
    coin TEXT NOT NULL,
    amount TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    verification_reason TEXT,
    api_key_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    verified_at INTEGER
  )`);
}

export async function POST(req: Request) {
  if (!isTrustedLexKeyApiOrigin(req)) return NextResponse.json({ error: 'Request origin was not accepted.' }, { status: 403 });
  const user = await accountFromCookie(req.headers.get('cookie')).catch(() => null);
  if (!user) return NextResponse.json({ error: 'Verified account sign-in required. Submit payment proof from your authenticated /keys workspace.' }, { status: 401 });

  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }); }
  const parsed = Schema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid payment proof.' }, { status: 400 });
  const coin = getCoinConfig(parsed.data.coin);
  if (!coin) return NextResponse.json({ error: 'Unsupported payment coin.' }, { status: 400 });

  await ensurePaymentSchema();
  const db = getClient();
  const id = `pay_${crypto.randomUUID()}`;
  const amount = amountForPrice(coin, SOVEREIGN_PRICE_USD);
  try {
    await db.execute({
      sql: `INSERT INTO crypto_payments (id, tx_id, user_id, tenant_id, email, plan, coin, amount, status)
            VALUES (?, ?, ?, ?, ?, 'sovereign', ?, ?, 'pending')`,
      args: [id, parsed.data.txId, user.id, user.tenantId, user.email, coin.symbol, String(amount)],
    });
  } catch {
    const existing = await db.execute({ sql: 'SELECT user_id, tenant_id, status, verification_reason FROM crypto_payments WHERE tx_id = ? LIMIT 1', args: [parsed.data.txId] });
    const row = existing.rows[0];
    if (!row) return NextResponse.json({ error: 'Payment record could not be created. Please retry.' }, { status: 500 });
    if (String(row.user_id) !== user.id || String(row.tenant_id) !== user.tenantId) {
      return NextResponse.json({ error: 'This transaction hash has already been submitted by another account.' }, { status: 409 });
    }
    return NextResponse.json({ verification: { status: String(row.status), reason: String(row.verification_reason ?? 'This transaction was already submitted; duplicate processing is blocked.') }, duplicate: true });
  }

  let verification: { status: string; reason: string };
  let apiKeyId: string | null = null;
  try {
    const result = await verifyPayment(coin.id as CoinId, parsed.data.txId, coin.address, amount);
    verification = { status: result.status, reason: result.reason };
    if (result.status === 'verified') {
      const apiKey = await generateApiKey({
        email: user.email,
        name: `Sovereign (${coin.symbol} payment)`,
        plan: 'sovereign',
        tenantId: user.tenantId,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      if (apiKey) apiKeyId = apiKey.id;
      else verification = { status: 'needs_review', reason: 'Payment verified on-chain, but tenant-bound API key provisioning failed. Support review is required.' };
    }
  } catch {
    verification = { status: 'needs_review', reason: 'On-chain verification is temporarily unavailable. The payment proof is recorded for review; no paid key was issued.' };
  }

  await db.execute({
    sql: `UPDATE crypto_payments SET status = ?, verification_reason = ?, api_key_id = ?,
            verified_at = CASE WHEN ? = 'verified' THEN unixepoch() ELSE verified_at END WHERE id = ?`,
    args: [verification.status, verification.reason, apiKeyId, verification.status, id],
  });
  return NextResponse.json({ ok: true, verification, keyIssued: Boolean(apiKeyId) });
}
