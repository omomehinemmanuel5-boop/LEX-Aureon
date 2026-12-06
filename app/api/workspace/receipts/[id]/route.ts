import { NextResponse } from 'next/server';
import { z } from 'zod';
import { accountFromCookie } from '@/lib/auth_accounts';
import { getClient, initSchema } from '@/lib/db';
import { initApiKeySchema } from '@/lib/api_keys';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'private, no-store, max-age=0' };
const ReceiptId = z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await accountFromCookie(req.headers.get('cookie'));
    if (!user?.tenantId) return NextResponse.json({ ok: false, error: 'Verified account sign-in required.' }, { status: 401, headers: noStore });
    const { id: rawId } = await params;
    const parsedId = ReceiptId.safeParse(rawId);
    if (!parsedId.success) return NextResponse.json({ ok: false, error: 'Invalid receipt identifier.' }, { status: 400, headers: noStore });

    await initSchema();
    await initApiKeySchema();
    const result = await getClient().execute({
      sql: `SELECT tr.receipt_id, tr.session_id, tr.tool_name, tr.decision,
                   tr.c_score, tr.r_score, tr.s_score, tr.m_score,
                   tr.risk_level, tr.sigma_viol, tr.reason,
                   tr.policy_version, tr.created_at
            FROM tool_receipts tr
            INNER JOIN api_keys k
              ON tr.actor_id = 'api_key:' || CAST(k.id AS TEXT)
            WHERE tr.receipt_id = ? AND k.tenant_id = ?
            LIMIT 1`,
      args: [parsedId.data, user.tenantId],
    });
    const row = result.rows[0];
    if (!row) return NextResponse.json({ ok: false, error: 'Receipt not found for this workspace.' }, { status: 404, headers: noStore });

    return NextResponse.json({
      ok: true,
      receipt: {
        receipt_id: String(row.receipt_id),
        session_id: String(row.session_id ?? ''),
        tool_name: String(row.tool_name),
        decision: String(row.decision),
        c_score: Number(row.c_score ?? 0),
        r_score: Number(row.r_score ?? 0),
        s_score: Number(row.s_score ?? 0),
        m_score: Number(row.m_score ?? 0),
        risk_level: String(row.risk_level ?? 'UNKNOWN'),
        sigma_viol: Number(row.sigma_viol ?? 0),
        reason: String(row.reason ?? ''),
        policy_version: String(row.policy_version ?? 'unknown'),
        created_at: new Date(String(row.created_at)).getTime(),
      },
    }, { headers: noStore });
  } catch {
    return NextResponse.json({ ok: false, error: 'Workspace receipt is temporarily unavailable.' }, { status: 503, headers: noStore });
  }
}
