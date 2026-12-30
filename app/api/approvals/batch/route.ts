import { NextResponse } from 'next/server';
import { accountFromCookie } from '@/lib/auth_accounts';
import { decideApprovalRequestForOwner } from '@/lib/approval_owner_decision';
import { isTrustedApprovalDecisionOrigin } from '@/lib/security/approval_origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Owner-only batch decision. Each request remains independently exact-bound. */
export async function POST(req: Request) {
  if (!isTrustedApprovalDecisionOrigin(req, true)) {
    return NextResponse.json({ error: 'Request origin was not accepted.' }, { status: 403 });
  }
  const user = await accountFromCookie(req.headers.get('cookie')).catch(() => null);
  if (!user) return NextResponse.json({ error: 'Owner sign-in required.' }, { status: 401 });
  let body: unknown;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'A JSON request body is required.' }, { status: 400 });
  }
  if (!isRecord(body) || (body.decision !== 'approved' && body.decision !== 'denied') || !Array.isArray(body.request_ids)) {
    return NextResponse.json({ error: 'decision and request_ids are required.' }, { status: 400 });
  }
  const requestIds = [...new Set(body.request_ids.filter((id): id is string => typeof id === 'string'))].slice(0, 20);
  const results = [];
  for (const requestId of requestIds) {
    const decided = await decideApprovalRequestForOwner({
      requestId, ownerId: user.id, tenantId: user.tenantId, decision: body.decision,
    });
    results.push({ request_id: requestId, decided });
  }
  return NextResponse.json({
    decision: body.decision,
    results,
    note: 'Each approval remains bound to its exact action. Batching does not combine or weaken those bindings.',
  });
}
