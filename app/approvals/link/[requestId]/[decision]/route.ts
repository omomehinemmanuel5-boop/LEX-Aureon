import { checkRateLimit, getClientIp } from '@/lib/rate_limit';
import { getApprovalRequestForLink } from '@/lib/approval_link';
import { accountFromCookie } from '@/lib/auth_accounts';
import { verifyApprovalCsrfToken } from '@/lib/approval_csrf';
import { decideApprovalRequestForOwner } from '@/lib/approval_owner_decision';
import { isTrustedApprovalDecisionOrigin } from '@/lib/security/approval_origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function page(message: string, status: number): Response {
  const successful = status < 400;
  const heading = successful ? 'Decision recorded' : 'Approval not completed';
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Lex · Approval result</title></head><body><main><h1>${heading}</h1><p>${message}</p><a href="/approvals">Open Lex approvals</a></main></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

export async function POST(
  req: Request,
  context: { params: Promise<{ requestId: string; decision: string }> },
): Promise<Response> {
  const { requestId, decision } = await context.params;
  if (decision !== 'approved' && decision !== 'denied') return page('Invalid decision.', 400);
  if (!/^[A-Za-z0-9_-]{22}$/.test(requestId)) return page('Invalid approval link.', 400);

  const cookieHeader = req.headers.get('cookie');
  let user: Awaited<ReturnType<typeof accountFromCookie>>;
  try { user = await accountFromCookie(cookieHeader); } catch {
    return page('Account verification is temporarily unavailable. No decision was recorded.', 503);
  }
  if (!user) return page('Sign in to your Lex owner account before deciding this request. No decision was recorded.', 401);

  const form = await req.formData().catch(() => null);
  if (!form) return page('Invalid approval form. No decision was recorded.', 400);
  const csrfToken = String(form.get('csrf_token') ?? '');
  const csrfVerified = verifyApprovalCsrfToken({
    token: csrfToken, requestId, ownerId: user.id, tenantId: user.tenantId, cookieHeader,
  });
  if (!csrfVerified || !isTrustedApprovalDecisionOrigin(req, true)) {
    return page('Request origin or approval form proof was not accepted. No decision was recorded.', 403);
  }

  try {
    const item = await getApprovalRequestForLink(requestId);
    if (!item || item.tenant_id !== user.tenantId) {
      return page('This approval request is unavailable to the signed-in owner.', 404);
    }
    const ip = getClientIp(req);
    const limit = await checkRateLimit(`approval-owner-decision:${user.id}:${ip}`, 20, 60);
    if (limit.storageError) return page('Approval service is temporarily unavailable. No decision was recorded.', 503);
    if (!limit.allowed) return page('Too many approval attempts. Try again later.', 429);

    const changed = await decideApprovalRequestForOwner({
      requestId, ownerId: user.id, tenantId: user.tenantId, decision,
    });
    if (!changed) return page('No decision was recorded. The request may be expired, already decided, or no longer pending.', 409);
    return page(
      decision === 'approved'
        ? 'Approval recorded for your authenticated owner account. This does not execute the action. Lex rechecks current policy and consumes this approval only when the agent retries the exact action.'
        : 'Denial recorded for your authenticated owner account. This request cannot authorize execution of the action.',
      200,
    );
  } catch {
    return page('Approval storage is unavailable. No decision was recorded.', 503);
  }
}
