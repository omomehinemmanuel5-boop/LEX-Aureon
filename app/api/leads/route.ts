/**
 * Public lead intake. Paid crypto upgrades are intentionally handled only by
 * the authenticated, tenant-bound /api/crypto-payments route. This endpoint
 * rejects the legacy crypto_upgrade source before touching the leads table.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getClient } from '@/lib/db';
import { env } from '@/lib/env';
import { logger, errorFields } from '@/lib/logger';

const LeadSchema = z.object({
  email:  z.string().email().max(254),
  source: z.string().max(64).optional(),
  plan:   z.string().max(64).optional(),
  txId:   z.string().max(128).optional(),
  amount: z.string().max(64).optional(),
  coin:   z.string().max(32).optional(),
});

async function ensureLeadsTable(): Promise<void> {
  const c = getClient();
  await c.execute(`CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
  // CREATE TABLE IF NOT EXISTS only applies to a BRAND NEW table — it does
  // nothing if `leads` already exists with an older, more minimal schema.
  // Discovered live in production: the real table was missing even `source`,
  // despite the (pre-existing, before this fix) code always assuming it
  // existed — every crypto_upgrade submission was silently failing with a
  // storage error. Every column the app actually uses is now backfilled
  // defensively, regardless of whatever the table's true historical starting
  // shape turns out to be. Errors here are swallowed because "column already
  // exists" is the expected, common case — genuine failures surface
  // immediately at the INSERT below instead.
  const columns = [
    "source TEXT DEFAULT 'console'",
    "plan TEXT DEFAULT 'explorer'",
    'tx_id TEXT',
    'amount TEXT',
    'coin TEXT',
    'verification_status TEXT',
    'verification_reason TEXT',
    'issued_key TEXT',
    'verified_at INTEGER',
  ];
  for (const col of columns) {
    try { await c.execute(`ALTER TABLE leads ADD COLUMN ${col}`); } catch { /* column already exists */ }
  }
}

export async function POST(req: Request) {
  let body: unknown;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const parsed = LeadSchema.safeParse(body);
  if (!parsed.success) {
    const msg = parsed.error?.issues?.[0]?.message ?? 'invalid request';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
  const { email, source = 'console', plan = 'explorer', txId, amount, coin } = parsed.data;

  // Legacy public lead submission must not mint paid keys. Crypto upgrades now require
  // a verified account session and tenant-bound payment record at /api/crypto-payments.
  if (source === 'crypto_upgrade') {
    return NextResponse.json({ error: 'Crypto upgrades require a verified account. Submit payment proof from your signed-in /keys workspace.' }, { status: 410 });
  }

  await ensureLeadsTable();
  const c = getClient();

  // Non-payment lead submissions do not participate in paid-key issuance.

  try {
    await c.execute({
      sql: `INSERT INTO leads (email, source, plan, tx_id, amount, coin, verification_status, verification_reason, issued_key, verified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(email) DO UPDATE SET
              source = excluded.source,
              plan = excluded.plan,
              tx_id = COALESCE(excluded.tx_id, leads.tx_id),
              amount = COALESCE(excluded.amount, leads.amount),
              coin = COALESCE(excluded.coin, leads.coin),
              verification_status = COALESCE(excluded.verification_status, leads.verification_status),
              verification_reason = COALESCE(excluded.verification_reason, leads.verification_reason),
              issued_key = COALESCE(excluded.issued_key, leads.issued_key),
              verified_at = COALESCE(excluded.verified_at, leads.verified_at)`,
      args: [
        email, source, plan, txId ?? null, amount ?? null, coin ?? null,
        null, null, null,
        null,
      ],
    });
    return NextResponse.json({ ok: true, verification: null });
  } catch (e) {
    logger.error('leads', 'insert failed', errorFields(e));
    return NextResponse.json({ error: 'storage error' }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const adminPassword = env.ADMIN_PASSWORD;
  const auth = req.headers.get('authorization');
  let authorized = false;
  if (auth?.startsWith('Basic ')) {
    try {
      const decoded = atob(auth.slice(6));
      const password = decoded.slice(decoded.indexOf(':') + 1);
      if (password === adminPassword) authorized = true;
    } catch { /* malformed base64 */ }
  }
  if (!authorized) {
    return new NextResponse('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="Lex Aureon Admin"' },
    });
  }

  await ensureLeadsTable();

  try {
    const result = await getClient().execute(`
      SELECT id, email, source, plan, tx_id, amount, coin,
             verification_status, verification_reason, issued_key,
             datetime(created_at, 'unixepoch') as created_at
      FROM leads ORDER BY created_at DESC LIMIT 500
    `);
    const leads = result.rows.map(r => ({
      id: r[0], email: r[1], source: r[2], plan: r[3],
      tx_id: r[4], amount: r[5], coin: r[6],
      verification_status: r[7], verification_reason: r[8], issued_key: r[9],
      created_at: r[10],
    }));
    const needsReview = leads.filter(l => l.verification_status === 'needs_review').length;
    return NextResponse.json({ leads, total: leads.length, needs_review: needsReview });
  } catch (e) {
    logger.error('leads.get', 'query failed', errorFields(e));
    return NextResponse.json({ error: 'query failed' }, { status: 500 });
  }
}
