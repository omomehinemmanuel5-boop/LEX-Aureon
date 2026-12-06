/**
 * POST /api/leads/reverify
 *
 * Admin-only (Basic Auth). Re-runs on-chain verification for a specific lead
 * that landed in 'needs_review' (e.g. the transaction wasn't confirmed yet at
 * submission time, or a coin's verification API had a transient error).
 * On a clean pass, issues the Sovereign key exactly like the original
 * submission path would have.
 *
 * Body: { id: number }
 */

import { NextResponse } from 'next/server';
import { getClient } from '@/lib/db';
import { env } from '@/lib/env';
import { logger, errorFields } from '@/lib/logger';

function checkAdminAuth(req: Request): boolean {
  const adminPassword = env.ADMIN_PASSWORD;
  const auth = req.headers.get('authorization');
  if (!auth?.startsWith('Basic ')) return false;
  try {
    const decoded = atob(auth.slice(6));
    const password = decoded.slice(decoded.indexOf(':') + 1);
    return password === adminPassword;
  } catch { return false; }
}

export async function POST(req: Request) {
  if (!checkAdminAuth(req)) {
    return new NextResponse('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Lex Aureon Admin"' } });
  }

  let body: { id?: number };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body.id) return NextResponse.json({ error: 'id required' }, { status: 400 });

  const c = getClient();
  const row = await c.execute({ sql: `SELECT * FROM leads WHERE id = ?`, args: [body.id] });
  if (!row.rows.length) return NextResponse.json({ error: 'lead not found' }, { status: 404 });

  const lead = row.rows[0] as unknown as { email: string; tx_id: string | null; coin: string | null; issued_key: string | null };
  if (lead.issued_key) {
    return NextResponse.json({ ok: true, message: 'A key was already issued for this lead — no action taken.', already_issued: true });
  }
  if (!lead.tx_id || !lead.coin) {
    return NextResponse.json({ error: 'lead has no txId/coin to verify' }, { status: 400 });
  }

  // Legacy lead records are not eligible for automated key issuance. The
  // operator must reconcile them through the authenticated crypto payment
  // review queue; this endpoint can only annotate the legacy record.
  const reason = 'Legacy crypto re-verification is disabled. Reconcile this transaction through the authenticated crypto payment review queue.';
  try {
    await c.execute({
      sql: `UPDATE leads SET verification_status = 'needs_review', verification_reason = ?
            WHERE id = ? AND issued_key IS NULL`,
      args: [reason, body.id],
    });
    logger.info('leads.reverify', 'legacy payment retained for manual review', { id: body.id });
    return NextResponse.json({ ok: true, status: 'needs_review', reason, issued_key: null });
  } catch (e) {
    logger.error('leads.reverify', 'error', errorFields(e));
    return NextResponse.json({ error: String(e).slice(0, 200) }, { status: 500 });
  }
}
