import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { accountFromCookie } from '@/lib/auth_accounts';
import { getClient } from '@/lib/db';
import { getCoinConfig } from '@/lib/crypto_coins';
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
    destination_address TEXT,
    quote_status TEXT NOT NULL DEFAULT 'unquoted',
    status TEXT NOT NULL DEFAULT 'pending',
    verification_reason TEXT,
    api_key_id TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    verified_at INTEGER
  )`);
  // Backfill columns for ledgers created by an earlier PR revision.
  try { await getClient().execute('ALTER TABLE crypto_payments ADD COLUMN destination_address TEXT'); } catch { /* already present */ }
  try { await getClient().execute("ALTER TABLE crypto_payments ADD COLUMN quote_status TEXT NOT NULL DEFAULT 'unquoted'"); } catch { /* already present */ }
}

export async function POST(req: Request) {
  if (!isTrustedLexKeyApiOrigin(req)) return NextResponse.json({ error: 'Request origin was not accepted.' }, { status: 403 });
  const user = await accountFromCookie(req.headers.get('cookie')).catch(() => null);
  if (!user?.tenantId) return NextResponse.json({ error: 'Verified account and tenant sign-in required. Submit payment proof from your authenticated /keys workspace.' }, { status: 401 });

  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }); }
  const parsed = Schema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid payment proof.' }, { status: 400 });
  const txId = parsed.data.txId.trim();
  // Hex transaction hashes are case-insensitive. Canonicalize them before the
  // unique-ledger lookup so case variants cannot be claimed by another tenant.
  const canonicalTxId = /^(?:0x)?[a-f0-9]{64}$/i.test(txId) ? txId.toLowerCase() : txId;
  const coin = getCoinConfig(parsed.data.coin);
  if (!coin) return NextResponse.json({ error: 'Unsupported payment coin.' }, { status: 400 });

  await ensurePaymentSchema();
  const db = getClient();
  const id = `pay_${crypto.randomUUID()}`;
  try {
    await db.execute({
      sql: `INSERT INTO crypto_payments (id, tx_id, user_id, tenant_id, email, plan, coin, amount, destination_address, quote_status, status)
            VALUES (?, ?, ?, ?, ?, 'sovereign', ?, 'UNQUOTED', ?, 'unquoted', 'pending')`,
      args: [id, canonicalTxId, user.id, user.tenantId, user.email, coin.symbol, coin.address],
    });
  } catch {
    const existing = await db.execute({ sql: 'SELECT user_id, tenant_id, status, verification_reason, api_key_id FROM crypto_payments WHERE tx_id = ? LIMIT 1', args: [canonicalTxId] });
    const row = existing.rows[0];
    if (!row) return NextResponse.json({ error: 'Payment record could not be created. Please retry.' }, { status: 500 });
    if (String(row.user_id) !== user.id || String(row.tenant_id) !== user.tenantId) {
      return NextResponse.json({ error: 'This transaction hash has already been submitted by another account.' }, { status: 409 });
    }
    return NextResponse.json({ verification: { status: String(row.status), reason: String(row.verification_reason ?? 'This transaction was already submitted; duplicate processing is blocked.') }, keyIssued: Boolean(row.api_key_id), duplicate: true });
  }

  // Fail closed while payment quotes and chain-specific finality checks are being
  // upgraded. The ledger records the tenant-bound proof for an operator; no
  // chain response can automatically issue a paid credential in this state.
  const verification = {
    status: 'needs_review',
    reason: 'Payment proof recorded for manual review. Automatic key issuance is paused until a fresh payment quote and chain-specific confirmation checks are available.',
  };
  const apiKeyId: string | null = null;

  await db.execute({
    sql: `UPDATE crypto_payments SET status = ?, verification_reason = ?, api_key_id = ?,
            verified_at = CASE WHEN ? = 'verified' THEN unixepoch() ELSE verified_at END WHERE id = ?`,
    args: [verification.status, verification.reason, apiKeyId, verification.status, id],
  });
  return NextResponse.json({ ok: true, verification, keyIssued: false });
}
