import { NextResponse } from 'next/server';
import { z } from 'zod';
import { registerAccount, checkAccountRateLimit, clientRateLimitKey } from '@/lib/auth_accounts';
import { getClientIp } from '@/lib/rate_limit';
import { isTrustedLexAccountApiOrigin } from '@/lib/security/approval_origin';
import { isRegisteredRedirectUri } from '@/lib/mcp_oauth';
import { isOAuthAccountFormRequest, readOAuthAccountForm } from '@/lib/oauth_account_form';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';

const Schema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(10).max(256),
  company_name: z.string().trim().min(2).max(120),
});

function verificationNotice() {
  return new NextResponse('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Check your email · Lex Aureon</title></head><body style="font:16px system-ui;max-width:560px;margin:10vh auto;padding:24px;color:#171717"><h1>Check your email</h1><p>If this address can be registered, Lex has sent a verification link. Open the link to verify your email. You will be returned to the ChatGPT connection flow automatically to review and approve.</p><p><a href="/">Return to Lex</a></p></body></html>', {
    status: 202,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}

function oauthFormError(title: string, message: string, status: number) {
  return new NextResponse(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title} · Lex Aureon</title></head><body style="font:16px system-ui;max-width:560px;margin:10vh auto;padding:24px;color:#171717"><h1>${title}</h1><p>${message}</p><p><a href="/">Return to Lex</a></p></body></html>`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}

function registrationError(oauthForm: boolean, message: string, status: number) {
  return oauthForm
    ? oauthFormError('Unable to create your account', message, status)
    : NextResponse.json({ error: message }, { status });
}

export async function POST(req: Request) {
  let body: unknown;
  let continuationUrl: string | undefined;
  const oauthFormRequest = isOAuthAccountFormRequest(req);
  if (oauthFormRequest) {
    const form = await req.formData().catch(() => null);
    if (!form) return registrationError(true, 'The signup form could not be processed. Return to the authorization page and try again.', 400);
    const oauth = readOAuthAccountForm(req, form);
    if (!oauth || !await isRegisteredRedirectUri(oauth.clientId, oauth.redirectUri)) {
      return registrationError(true, 'The authorization request or security token was not accepted. Return to the authorization page and try again.', 403);
    }
    continuationUrl = oauth.continuationUrl;
    body = { email: String(form.get('email') ?? ''), password: String(form.get('password') ?? ''), company_name: String(form.get('company_name') ?? '') };
  } else {
    if (!isTrustedLexAccountApiOrigin(req)) return NextResponse.json({ error: 'Request origin was not accepted.' }, { status: 403 });
    try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }); }
  }
  const parsed = Schema.safeParse(body);
  if (!parsed.success) return registrationError(oauthFormRequest, 'Check your email address, password, and organization name, then try again.', 400);
  try {
    const ipKey = clientRateLimitKey(getClientIp(req), 'register');
    if (!await checkAccountRateLimit(ipKey, 5, 60 * 60)) return registrationError(oauthFormRequest, 'Too many signup attempts. Please try again later.', 429);
    const result = await registerAccount({ email: parsed.data.email, password: parsed.data.password, companyName: parsed.data.company_name, continuationUrl });
    if (result === 'unavailable') return oauthFormRequest
      ? oauthFormError('Verification email unavailable', 'Lex could not send the verification email. Please try again later.', 503)
      : NextResponse.json({ error: 'Email verification is temporarily unavailable. Please try again later.' }, { status: 503 });
    return oauthFormRequest
      ? verificationNotice()
      : NextResponse.json({ message: 'If this address can be registered, a verification link has been sent. Check your inbox and spam folder.' }, { status: 202 });
  } catch (error) {
    // Keep server-side diagnostics useful without logging submitted email,
    // passwords, OAuth state, CSRF tokens, or continuation URLs.
    logger.error('auth.register', 'Account registration failed during persistence or verification setup', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      // Keep the actionable backend reason while redacting common secret-bearing
      // values. Do not log request bodies, identifiers, or continuation data.
      errorMessage: (error instanceof Error ? error.message : 'Unknown registration failure')
        .replace(/(?:password|token|secret|authorization|cookie|email)\s*[:=]\s*[^\s,;]+/gi, '[SENSITIVE]=[REDACTED]')
        .replace(/https?:\/\/[^\s]+/gi, '[URL_REDACTED]')
        .slice(0, 240),
    });
    return oauthFormRequest
      ? oauthFormError('Registration unavailable', 'Lex could not complete account setup. Your password and connection have not been authorized. Please try again later. If this continues, contact Lex support and quote reference AUTH-REG-503.', 503)
      : NextResponse.json({ error: 'Registration is temporarily unavailable. Reference: AUTH-REG-503.' }, { status: 503 });
  }
}
