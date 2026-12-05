import { NextResponse } from 'next/server';
import { accountFromCookie } from '@/lib/auth_accounts';
import { getClient, initSchema } from '@/lib/db';
import { initApiKeySchema } from '@/lib/api_keys';
import { ensureApprovalRequestSchema, listApprovalRequests } from '@/lib/approval_requests';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'private, no-store, max-age=0' };

/**
 * Authenticated tenant activity feed. Approval records are scoped by tenant_id;
 * tool receipts are scoped through the API-key identity that produced them.
 * Global Observatory feeds are deliberately not used here.
 */
export async function GET(req: Request) {
  try {
    const user = await accountFromCookie(req.headers.get('cookie'));
    if (!user?.tenantId) {
      return NextResponse.json({ ok: false, error: 'Verified account sign-in required.' }, { status: 401, headers: noStore });
    }

    const url = new URL(req.url);
    const rawLimit = Number(url.searchParams.get('limit') ?? 12);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 12;

    await initSchema();
    await initApiKeySchema();
    await ensureApprovalRequestSchema();

    const [approvals, receiptResult] = await Promise.all([
      listApprovalRequests(user.tenantId, Date.now(), limit),
      getClient().execute({
        sql: `SELECT tr.receipt_id, tr.tool_name, tr.decision, tr.risk_level,
                     tr.m_score, tr.policy_version, tr.created_at, tr.session_id
              FROM tool_receipts tr
              INNER JOIN api_keys k
                ON tr.actor_id = 'api_key:' || CAST(k.id AS TEXT)
              WHERE k.tenant_id = ?
              ORDER BY tr.id DESC
              LIMIT ?`,
        args: [user.tenantId, limit],
      }),
    ]);

    const safeApprovals = approvals.map(item => ({
      request_id: item.request_id,
      tool_name: item.tool_name,
      status: item.status === 'approved' && Date.now() >= item.expires_at ? 'expired' : item.status,
      created_at: item.created_at,
      expires_at: item.expires_at,
      decided_at: item.decided_at,
    }));

    const receipts = receiptResult.rows.map(row => ({
      receipt_id: String(row.receipt_id),
      tool_name: String(row.tool_name),
      decision: String(row.decision),
      risk_level: String(row.risk_level ?? 'UNKNOWN'),
      m_score: Number(row.m_score ?? 0),
      policy_version: String(row.policy_version ?? 'unknown'),
      created_at: new Date(String(row.created_at)).getTime(),
      session_id: String(row.session_id),
    }));

    return NextResponse.json({
      ok: true,
      tenant_id: user.tenantId,
      approvals: safeApprovals,
      receipts,
      receipt_scope: 'api_key_attributed',
    }, { headers: noStore });
  } catch {
    return NextResponse.json({
      ok: false,
      error: 'Tenant activity is temporarily unavailable.',
      approvals: [],
      receipts: [],
    }, { status: 503, headers: noStore });
  }
}
