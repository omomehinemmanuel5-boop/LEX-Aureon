import { NextResponse } from 'next/server';
import {
  accountFromCookie, checkAccountRateLimit, clientRateLimitKey,
} from '@/lib/auth_accounts';
import {
  createAuthorizationCode, createAuthorizationCodeForAccount, isRegisteredRedirectUri,
  normalizeMcpResource, MCP_ISSUER, MCP_SCOPE,
} from '@/lib/mcp_oauth';
import { getClientIp } from '@/lib/rate_limit';
import { isTrustedOAuthFormPost } from '@/lib/security/approval_origin';
import { createOAuthCsrfToken, oauthCsrfCookieName, verifyOAuthCsrfToken } from '@/lib/oauth_csrf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CSRF_COOKIE_MAX_AGE_SECONDS = 30 * 60;

type AuthorizationFields = {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  resource: string;
  codeChallenge: string;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
}

function html(body: string, status = 200) {
  return new NextResponse(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Connect Lex Aureon</title><style>
    *{box-sizing:border-box}body{font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:520px;margin:0 auto;padding:clamp(20px,5vw,34px) 20px 36px;color:#101828;background:#f8fafc;min-height:100vh}
    .brand{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#667085;font-weight:700;margin:4px 0 28px}
    h1{font-size:clamp(27px,7vw,34px);letter-spacing:-.04em;line-height:1.12;margin:0 0 12px}h2{font-size:18px;margin:0 0 8px}
    input{width:100%;padding:13px 14px;margin:8px 0 16px;border:1px solid #d0d5dd;border-radius:10px;background:#fff;font:inherit;min-height:48px}
    input:focus{outline:3px solid #dbeafe;border-color:#2563eb}
    button{padding:14px 18px;border:0;border-radius:10px;background:#111827;color:white;cursor:pointer;width:100%;font:inherit;font-weight:650;min-height:48px}
    button:hover{background:#263246}a{color:#2457c5}small{color:#667085;line-height:1.5;display:block;margin-top:12px}
    hr{border:0;border-top:1px solid #e4e7ec;margin:22px 0}
    .muted{color:#667085;line-height:1.55}.panel{padding:20px;background:#fff;border:1px solid #e4e7ec;border-radius:16px;margin:18px 0;box-shadow:0 2px 8px rgba(16,24,40,.03)}
    .eyebrow{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#667085;margin:0 0 8px}.panel p{margin:0 0 16px}
    details{background:#fff;border:1px solid #e4e7ec;border-radius:12px;padding:16px}summary{cursor:pointer;font-weight:650}details form{margin-top:16px}
    @media(max-width:480px){body{padding:22px 16px 28px}.panel{padding:17px;margin:14px 0}}
  </style></head><body><div class="brand">LEX AUREON · SECURE CONNECTION</div>${body}</body></html>`, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function readAuthorizationFields(form: FormData): AuthorizationFields {
  return {
    clientId: String(form.get('client_id') ?? ''),
    redirectUri: String(form.get('redirect_uri') ?? ''),
    scope: String(form.get('scope') ?? ''),
    state: String(form.get('state') ?? ''),
    resource: normalizeMcpResource(String(form.get('resource') ?? '')) ?? '',
    codeChallenge: String(form.get('code_challenge') ?? ''),
  };
}

function hiddenFields(fields: AuthorizationFields): string {
  const values: Record<string, string> = {
    client_id: fields.clientId,
    redirect_uri: fields.redirectUri,
    response_type: 'code',
    scope: fields.scope,
    state: fields.state,
    resource: fields.resource,
    code_challenge: fields.codeChallenge,
    code_challenge_method: 'S256',
  };
  return Object.entries(values).map(([name, value]) =>
    `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
  ).join('');
}

function validAuthorizationRequest(fields: AuthorizationFields, codeChallengeMethod: string): boolean {
  return Boolean(fields.clientId && fields.clientId.length <= 256
    && fields.redirectUri && fields.redirectUri.length <= 2048
    && fields.state && fields.state.length <= 2048
    && fields.resource && fields.scope === MCP_SCOPE
    && codeChallengeMethod === 'S256'
    && /^[A-Za-z0-9_-]{43,128}$/.test(fields.codeChallenge));
}

function accountFormFields(fields: AuthorizationFields, csrfToken: string): string {
  return `${hiddenFields(fields)}<input type="hidden" name="csrf_token" value="${csrfToken}">`;
}

function renderAccountForms(fields: AuthorizationFields, csrfToken: string, user: { email: string } | null): string {
  const consentFields = accountFormFields(fields, csrfToken);
  if (user) {
    return `<h1>Connect Lex Aureon</h1>
      <p class="muted">Signed in as <strong>${escapeHtml(user.email)}</strong>. Authorize this connection to create or reuse a free Lex MCP connection key for your workspace.</p>
      <form class="panel" method="post" autocomplete="off">
        <input type="hidden" name="action" value="authorize_account">${consentFields}
        <button type="submit">Authorize connection</button>
      </form>
      <p class="muted">This grants the requested MCP access for your Lex account. A one-time authorization code is returned to the registered ChatGPT redirect URI.</p>`;
  }

  return `<h1>Connect Lex Aureon</h1>
    <p class="muted">Connect your ChatGPT workspace to Lex securely. Sign in or create a free account. New accounts verify their email before approving access.</p>
    <section class="panel">
      <h2>Sign in</h2>
      <form method="post" action="/api/auth/login" autocomplete="on">
        ${consentFields}
        <label>Email address<input name="email" type="email" autocomplete="email" required maxlength="254"></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required maxlength="256"></label>
        <button type="submit">Sign in and continue</button>
      </form>
    </section>
    <section class="panel">
      <h2>Create a Lex account</h2>
      <form method="post" action="/api/auth/register" autocomplete="on">
        ${consentFields}
        <label>Email address<input name="email" type="email" autocomplete="email" required maxlength="254"></label>
        <label>Password<input name="password" type="password" autocomplete="new-password" required minlength="10" maxlength="256"></label>
        <label>Workspace name<input name="company_name" type="text" autocomplete="organization" required minlength="2" maxlength="120"></label>
        <button type="submit">Create account and send verification email</button>
      </form>
      <small>We’ll email a verification link. Open it to verify your account, then Lex will return you here to review and approve this connection. Creating an account does not grant access by itself; after approval, Lex creates a workspace-bound MCP connection key automatically.</small>
    </section>`;
}

function errorPage(title: string, message: string, status: number) {
  return html(`<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`, status);
}

function redirectWithCode(fields: AuthorizationFields, code: string, csrfCookieName: string) {
  const callback = new URL(fields.redirectUri);
  callback.searchParams.set('code', code);
  callback.searchParams.set('state', fields.state);
  callback.searchParams.set('iss', MCP_ISSUER);
  const response = NextResponse.redirect(callback, 302);
  response.headers.append('Set-Cookie', `${csrfCookieName}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
  return response;
}

function renderAuthorizationError(error: string): NextResponse {
  if (error === 'invalid_client') return errorPage('OAuth client rejected', 'The registered client or redirect URI was not accepted.', 400);
  if (error === 'invalid_api_key') return errorPage('API key not accepted', 'Check that the key is valid, active, and has available quota. No connection was authorized.', 401);
  if (error === 'account_required') return errorPage('Sign in required', 'Sign in to a verified Lex account before authorizing this connection.', 401);
  if (error === 'account_key_limit') return errorPage('Free key limit reached', 'Your workspace has reached its free API key limit. Revoke an unused key from the Lex dashboard, then start the connection again.', 429);
  if (error === 'invalid_scope' || error === 'invalid_target' || error === 'invalid_request') {
    return errorPage('Authorization request rejected', 'The requested OAuth scope, resource, or PKCE parameters were not accepted.', 400);
  }
  return errorPage('Connection unavailable', 'Lex could not complete authorization. No connection was authorized. Please try again later.', 503);
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const params = url.searchParams;
  const fields: AuthorizationFields = {
    clientId: params.get('client_id') ?? '',
    redirectUri: params.get('redirect_uri') ?? '',
    scope: params.get('scope') ?? '',
    state: params.get('state') ?? '',
    resource: normalizeMcpResource(params.get('resource')) ?? '',
    codeChallenge: params.get('code_challenge') ?? '',
  };
  const method = params.get('code_challenge_method') ?? '';
  if (params.get('response_type') !== 'code' || !validAuthorizationRequest(fields, method)
    || !await isRegisteredRedirectUri(fields.clientId, fields.redirectUri)) {
    return new NextResponse('Invalid OAuth authorization request', { status: 400 });
  }

  const csrfToken = createOAuthCsrfToken();
  const csrfCookieName = oauthCsrfCookieName(fields);
  const user = await accountFromCookie(req.headers.get('cookie')).catch(() => null);
  const accountHtml = renderAccountForms(fields, csrfToken, user);
  const keyFallback = `<hr><details><summary>Use an existing API key instead</summary>
    <p class="muted">Your API key is validated by Lex and is not returned to ChatGPT. The connection inherits the key's tenant and permissions.</p>
    <form method="post" autocomplete="off">
      <input type="hidden" name="action" value="authorize_api_key">${accountFormFields(fields, csrfToken)}
      <label>Lex API key<input name="api_key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="256" required></label>
      <button type="submit">Authorize with API key</button>
    </form></details>`;
  const response = html(`${accountHtml}${keyFallback}`);
  response.headers.append('Set-Cookie', `${csrfCookieName}=${csrfToken}; Max-Age=${CSRF_COOKIE_MAX_AGE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`);
  return response;
}

export async function POST(req: Request) {
  const form = await req.formData().catch(() => null);
  if (!form) return errorPage('Invalid request', 'The authorization form could not be read.', 400);
  const fields = readAuthorizationFields(form);
  const csrfCookieName = oauthCsrfCookieName(fields);
  const csrfVerified = verifyOAuthCsrfToken({
    token: String(form.get('csrf_token') ?? ''),
    cookieHeader: req.headers.get('cookie'),
    cookieName: csrfCookieName,
  });
  if (!csrfVerified || !isTrustedOAuthFormPost(req, csrfVerified)) {
    return errorPage('Request not accepted', 'The request origin or security token was not accepted. Start the connection again from ChatGPT.', 403);
  }
  if (!validAuthorizationRequest(fields, String(form.get('code_challenge_method') ?? ''))
    || !await isRegisteredRedirectUri(fields.clientId, fields.redirectUri)) {
    return errorPage('Invalid authorization request', 'The registered client, redirect URI, or PKCE parameters were not accepted.', 400);
  }

  const action = String(form.get('action') ?? '');
  if (action !== 'authorize_account' && action !== 'authorize_api_key') {
    return errorPage('Invalid request', 'Choose a supported authorization method.', 400);
  }
  if (action === 'authorize_api_key') {
    const apiKey = String(form.get('api_key') ?? '');
    if (!apiKey || apiKey.length > 256) {
      return errorPage('API key required', 'Enter an existing Lex API key. No connection was authorized.', 400);
    }
  }

  try {
    const ip = getClientIp(req);
    const rateLimitSuffix = action === 'authorize_account' ? 'oauth-account' : 'oauth-api-key';
    if (!await checkAccountRateLimit(clientRateLimitKey(ip, rateLimitSuffix), 8, 15 * 60)) {
      return errorPage('Too many authorization attempts', 'Please wait before trying again. No connection was authorized.', 429);
    }

    const result = action === 'authorize_account'
      ? await createAuthorizationCodeForAccount({
        clientId: fields.clientId,
        redirectUri: fields.redirectUri,
        cookieHeader: req.headers.get('cookie'),
        scope: fields.scope,
        resource: fields.resource,
        codeChallenge: fields.codeChallenge,
      })
      : await createAuthorizationCode({
        clientId: fields.clientId,
        redirectUri: fields.redirectUri,
        apiKey: String(form.get('api_key')),
        scope: fields.scope,
        resource: fields.resource,
        codeChallenge: fields.codeChallenge,
      });

    if ('error' in result && typeof result.error === 'string') return renderAuthorizationError(result.error);
    return redirectWithCode(fields, result.code, csrfCookieName);
  } catch {
    return errorPage('Connection unavailable', 'Lex could not complete authorization. No connection was authorized. Please try again later.', 503);
  }
}
