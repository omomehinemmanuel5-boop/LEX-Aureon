import { NextResponse } from 'next/server';
import { z } from 'zod';
import { env } from '@/lib/env';
import { getClient } from '@/lib/db';
import { generateApiKey, revokeKeyForTenant } from '@/lib/api_keys';
import { sendKeyDeliveryEmail } from '@/lib/notify';
import { checkRateLimit, getClientIp } from '@/lib/rate_limit';
import { isTrustedApprovalOrigin } from '@/lib/security/approval_origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'private, no-store, max-age=0' };
const ReviewSchema = z.object({
  id: z.string().min(8).max(128),
  action: z.enum(['approve', 'reject']),
  note: z.string().trim().min(20).max(500),
  confirmVerified: z.boolean().optional(),
}).strict();

function isAdmin(req: Request): boolean {
  const configured = env.ADMIN_PASSWORD;
  if (!configured) return false;
  const direct = req.headers.get('x-admin-password')?.trim();
  const authorization = req.headers.get('authorization') ?? '';
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : '';
  if (direct === configured || bearer === configured) return true;
  if (!authorization.startsWith('Basic ')) return false;
  try {
    const decoded = atob(authorization.slice(6));
    return decoded.slice(decoded.indexOf(':') + 1) === configured;
  } catch {
    return false;
  }
}

async function ensurePaymentSchema() {
  const db = getClient();
  await db.execute(`CREATE TABLE IF NOT EXISTS crypto_payments (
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
  try { await db.execute('ALTER TABLE crypto_payments ADD COLUMN destination_address TEXT'); } catch { /* already present */ }
  try { await db.execute("ALTER TABLE crypto_payments ADD COLUMN quote_status TEXT NOT NULL DEFAULT 'unquoted'"); } catch { /* already present */ }
}

export async function GET(req: Request) {
  if (!isAdmin(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: { ...noStore, 'WWW-Authenticate': 'Basic realm="Lex Aureon Admin"' } });
  try {
    await ensurePaymentSchema();
    const result = await getClient().execute({
      sql: `SELECT id, email, tenant_id, coin, amount, destination_address,
                   quote_status, status, verification_reason, created_at,
                   tx_id, api_key_id
            FROM crypto_payments ORDER BY created_at DESC LIMIT 100`,
    });
    const payments = result.rows.map(row => ({
      id: String(row.id),
      email: String(row.email),
      tenant_id: String(row.tenant_id),
      coin: String(row.coin),
      amount: String(row.amount),
      destination_address: String(row.destination_address ?? ''),
      quote_status: String(row.quote_status ?? 'unquoted'),
      status: String(row.status),
      verification_reason: String(row.verification_reason ?? ''),
      created_at: Number(row.created_at),
      tx_id: String(row.tx_id),
      key_issued: Boolean(row.api_key_id),
    }));
    return NextResponse.json({ ok: true, payments }, { headers: noStore });
  } catch {
    return NextResponse.json({ error: 'Crypto payment review queue is unavailable.' }, { status: 503, headers: noStore });
  }
}

export async function POST(req: Request) {
  if (!isTrustedApprovalOrigin(req)) return NextResponse.json({ error: 'Payment review actions are accepted only from the official Lex admin origin.' }, { status: 403, headers: noStore });
  if (!isAdmin(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: { ...noStore, 'WWW-Authenticate': 'Basic realm="Lex Aureon Admin"' } });
  const rate = await checkRateLimit(`admin:crypto-payment-review:${getClientIp(req)}`, 10, 60 * 60);
  if (rate.storageError) return NextResponse.json({ error: 'Review service temporarily unavailable.' }, { status: 503, headers: noStore });
  if (!rate.allowed) return NextResponse.json({ error: 'Review rate limit exceeded.' }, { status: 429, headers: { ...noStore, 'Retry-After': String(rate.retryAfter) } });

  let raw: unknown;
  try { raw = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400, headers: noStore });
  }
  const parsed = ReviewSchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid review action.' }, { status: 400, headers: noStore });
  const input = parsed.data;
  if (input.action === 'approve' && input.confirmVerified !== true) {
    return NextResponse.json({ error: 'Explicit confirmation of independent on-chain verification is required.' }, { status: 400, headers: noStore });
  }

  try {
    await ensurePaymentSchema();
    const db = getClient();
    const found = await db.execute({
      sql: 'SELECT id, email, tenant_id, status, api_key_id, quote_status FROM crypto_payments WHERE id = ? LIMIT 1',
      args: [input.id],
    });
    const payment = found.rows[0];
    if (!payment) return NextResponse.json({ error: 'Payment record not found.' }, { status: 404, headers: noStore });
    if (!['needs_review', 'pending'].includes(String(payment.status)) || payment.api_key_id) {
      return NextResponse.json({ error: 'Payment is not awaiting review or a key has already been issued.' }, { status: 409, headers: noStore });
    }

    if (input.action === 'reject') {
      const rejected = await db.execute({
        sql: `UPDATE crypto_payments SET status = 'failed', verification_reason = ?
              WHERE id = ? AND status IN ('needs_review', 'pending') AND api_key_id IS NULL`,
        args: [`Manual review rejected: ${input.note}`, input.id],
      });
      if (rejected.rowsAffected !== 1) return NextResponse.json({ error: 'Payment state changed; refresh the review queue.' }, { status: 409, headers: noStore });
      return NextResponse.json({ ok: true, status: 'failed' }, { headers: noStore });
    }

    // Claim the row before creating a credential. The conditional transition
    // prevents concurrent admin requests from issuing multiple keys.
    const claim = await db.execute({
      sql: `UPDATE crypto_payments SET status = 'provisioning', verification_reason = ?
            WHERE id = ? AND status IN ('needs_review', 'pending') AND api_key_id IS NULL`,
      args: [`Manual verification confirmed by operator: ${input.note}`, input.id],
    });
    if (claim.rowsAffected !== 1) return NextResponse.json({ error: 'Payment state changed; refresh the review queue.' }, { status: 409, headers: noStore });

    const tenantId = String(payment.tenant_id);
    const email = String(payment.email);
    let apiKey: Awaited<ReturnType<typeof generateApiKey>> = null;
    try {
      apiKey = await generateApiKey({
        email,
        name: `Sovereign (${String(payment.coin)} manual payment)`,
        plan: 'sovereign',
        tenantId,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
    } catch {
      apiKey = null;
    }
    if (!apiKey) {
      await db.execute({
        sql: `UPDATE crypto_payments SET status = 'needs_review', verification_reason = ?
              WHERE id = ? AND status = 'provisioning' AND api_key_id IS NULL`,
        args: [`Manual verification was recorded, but key provisioning failed. Retry after investigating. Operator note: ${input.note}`, input.id],
      });
      return NextResponse.json({ error: 'Payment was verified, but key provisioning failed. The record remains available for review.' }, { status: 503, headers: noStore });
    }

    try {
      const finalized = await db.execute({
        sql: `UPDATE crypto_payments SET status = 'verified', verification_reason = ?,
                api_key_id = ?, verified_at = unixepoch()
              WHERE id = ? AND status = 'provisioning' AND api_key_id IS NULL`,
        args: [`Manually verified and provisioned: ${input.note}`, apiKey.id, input.id],
      });
      if (finalized.rowsAffected !== 1) throw new Error('Payment state could not be finalized.');
    } catch {
      try { await revokeKeyForTenant(apiKey.id, tenantId); } catch { /* retain fail-closed response; operator can reconcile */ }
      try {
        await db.execute({
          sql: `UPDATE crypto_payments SET status = 'needs_review', verification_reason = ?
                WHERE id = ? AND status = 'provisioning' AND api_key_id IS NULL`,
          args: [`Key provisioning was rolled back after payment finalization failed. Operator note: ${input.note}`, input.id],
        });
      } catch { /* leave provisioning state visible for operator reconciliation */ }
      return NextResponse.json({ error: 'Key could not be safely attached to the payment record. The credential was rolled back where possible.' }, { status: 503, headers: noStore });
    }

    let deliverySent = false;
    try {
      const delivery = await sendKeyDeliveryEmail({ to: email, apiKey: apiKey.key, plan: apiKey.plan, runsLimit: apiKey.runs_limit });
      deliverySent = Boolean(delivery.sent);
    } catch { /* the one-time admin response can be used for secure delivery */ }

    return NextResponse.json({
      ok: true,
      status: 'verified',
      keyIssued: true,
      deliverySent,
      key: deliverySent ? null : apiKey.key,
      keyId: apiKey.id,
      tenantId,
    }, { headers: noStore });
  } catch {
    return NextResponse.json({ error: 'Payment review could not be completed.' }, { status: 503, headers: noStore });
  }
}
