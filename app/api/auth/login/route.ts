import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateAccount, checkAccountRateLimit, clientRateLimitKey, createAccountSessionCookie } from '@/lib/auth_accounts';
import { getClientIp } from '@/lib/rate_limit';
import { isTrustedLexAccountApiOrigin } from '@/lib/security/approval_origin';
import { isRegisteredRedirectUri } from '@/lib/mcp_oauth';
import { isOAuthAccountFormRequest, readOAuthAccountForm } from '@/lib/oauth_account_form';

export const runtime = 'nodejs';
const Schema = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(256) });

function loginError(message: string, status: number, formRequest: boolean) {
  if (!formRequest) return NextResponse.json({ error: message }, { status });
  const safeMessage = message.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
  return new NextResponse(`<h1>Sign-in failed</h1><p>${safeMessage}</p><p><a href="/">Return to Lex and restart the connection.</a></p>`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}

export async function POST(req: Request) {
  let body: unknown;
  let continuationUrl: string | null = null;
  const formRequest = isOAuthAccountFormRequest(req);
  if (formRequest) {
    const form = await req.formData().catch(() => null);
    if (!form) return loginError('The sign-in request could not be read.', 400, true);
    const oauth = readOAuthAccountForm(req, form);
    if (!oauth || !await isRegisteredRedirectUri(oauth.clientId, oauth.redirectUri)) {
      return loginError('The authorization request or security token was not accepted. Start the connection again from ChatGPT.', 403, true);
    }
    continuationUrl = oauth.continuationUrl;
    body = { email: String(form.get('email') ?? ''), password: String(form.get('password') ?? '') };
  } else {
    if (!isTrustedLexAccountApiOrigin(req)) return NextResponse.json({ error: 'Request origin was not accepted.' }, { status: 403 });
    try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }); }
  }
  const parsed = Schema.safeParse(body);
  if (!parsed.success) return loginError('Email or password was not accepted.', 400, formRequest);
  try {
    const ip = getClientIp(req);
    if (!await checkAccountRateLimit(clientRateLimitKey(ip, 'login'), 12, 15 * 60)
      || !await checkAccountRateLimit(clientRateLimitKey(ip, `login:${parsed.data.email.trim().toLowerCase()}`), 6, 15 * 60)) {
      return loginError('Too many sign-in attempts. Try again later.', 429, formRequest);
    }
    const result = await authenticateAccount(parsed.data.email, parsed.data.password);
    if (!result) return loginError('Email or password was not accepted.', 401, formRequest);
    if (!result.verified) return loginError('Verify your email address before signing in. Open the verification link, then start the connection again.', 403, formRequest);
    if (formRequest && continuationUrl) {
      const response = NextResponse.redirect(continuationUrl, 303);
      response.headers.set('Set-Cookie', createAccountSessionCookie(result.user));
      response.headers.set('Cache-Control', 'no-store');
      return response;
    }
    const response = NextResponse.json({ user: result.user });
    response.headers.set('Set-Cookie', createAccountSessionCookie(result.user));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch {
    return loginError('Sign-in is temporarily unavailable.', 503, formRequest);
  }
}
