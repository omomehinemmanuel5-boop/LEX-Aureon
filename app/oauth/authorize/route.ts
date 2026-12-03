import { NextResponse } from 'next/server';
import {
  createAuthorizationCode, isRegisteredRedirectUri, normalizeMcpResource, MCP_ISSUER, MCP_SCOPE,
} from '@/lib/mcp_oauth';
import {
  checkAccountRateLimit, clientRateLimitKey,
} from '@/lib/auth_accounts';
import { getClientIp } from '@/lib/rate_limit';
import { isTrustedOAuthFormPost } from '@/lib/security/approval_origin';
import { createOAuthCsrfToken, oauthCsrfCookieName, verifyOAuthCsrfToken } from '@/lib/oauth_csrf';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
}

function html(body: string, status = 200) {
  return new NextResponse(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Connect Lex Aureon</title><style>
    body{font-family:system-ui;max-width:520px;margin:8vh auto;padding:24px;color:#171717}
    input{width:100%;padding:12px;margin:8px 0 16px;box-sizing:border-box;border:1px solid #bbb;border-radius:8px}
    button{padding:12px 18px;border:0;border-radius:8px;background:#171717;color:white;cursor:pointer}
    a{color:#2457c5}small{color:#666}.error{color:#a21b1b}
  </style></head><body>${body}</body></html>`, {
    status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
  });
}


function readAuthorizationFields(form: FormData) {
  const clientId = String(form.get('client_id') ?? '');
  const redirectUri = String(form.get('redirect_uri') ?? '');
  const scope = String(form.get('scope') ?? '');
  const state = String(form.get('state') ?? '');
  const resource = normalizeMcpResource(String(form.get('resource') ?? '')) ?? '';
  const codeChallenge = String(form.get('code_challenge') ?? '');
  return { clientId, redirectUri, scope, state, resource, codeChallenge };
}


function hiddenFields(fields: ReturnType<typeof readAuthorizationFields>): string {
  const values: Record<string, string> = {
    client_id: fields.clientId, redirect_uri: fields.redirectUri,
    scope: fields.scope, state: fields.state, resource: fields.resource,
    code_challenge: fields.codeChallenge,
  };
  return Object.entries(values).map(([name, value]) =>
    `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
  ).join('');
}

function validAuthorizationRequest(fields: ReturnType<typeof readAuthorizationFields>, codeChallengeMethod: string): boolean {
  return Boolean(fields.clientId && fields.redirectUri && fields.state && fields.resource
    && fields.scope === MCP_SCOPE && codeChallengeMethod === 'S256'
    && /^[A-Za-z0-9_-]{43,128}$/.test(fields.codeChallenge));
}

export async function GET(req: Request) {
  const u = new URL(req.url);
  const p = u.searchParams;
  const fields = {
    clientId: p.get('client_id') ?? '',
    redirectUri: p.get('redirect_uri') ?? '',
    scope: p.get('scope') ?? '',
    state: p.get('state') ?? '',
    resource: normalizeMcpResource(p.get('resource')) ?? '',
    codeChallenge: p.get('code_challenge') ?? '',
  };
  const codeChallengeMethod = p.get('code_challenge_method') ?? '';
  if (p.get('response_type') !== 'code' || !validAuthorizationRequest(fields, codeChallengeMethod)
    || !await isRegisteredRedirectUri(fields.clientId, fields.redirectUri)) {
    return new NextResponse('Invalid OAuth authorization request', { status: 400 });
  }

  const formFields = hiddenFields(fields);
  const csrfToken = createOAuthCsrfToken();
  const csrfCookieName = oauthCsrfCookieName(fields);
  const response = html(`<h1>Connect Lex Aureon</h1>
    <p>Authorize this MCP connection with an existing Lex API key from your Lex dashboard. No Lex website username or password is required.</p>
    <form method="post" autocomplete="off">
      <input type="hidden" name="action" value="authorize_api_key">${formFields}
      <input type="hidden" name="csrf_token" value="${csrfToken}">
      <label>Lex API key</label>
      <input name="api_key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="256" required>
      <button type="submit">Authorize connection</button>
    </form>
    <small>Your key is validated by Lex and is not returned to ChatGPT. The connection inherits the key's existing tenant and permissions. Operator and private-test privileges are never granted by this flow.</small>`);
  response.headers.append('Set-Cookie', `${csrfCookieName}=${csrfToken}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Strict`);
  return response;

}

export async function POST(req: Request) {
  // Reject an explicit foreign Origin before parsing the body. Origin-less or
  // opaque-origin browser posts are checked below using the form's CSRF proof.
  const suppliedOrigin = req.headers.get('origin');
  if (suppliedOrigin !== null && suppliedOrigin !== 'null' && !isTrustedOAuthFormPost(req)) {
    return html('<h1>Request not accepted</h1><p>The request origin was not accepted.</p>', 403);
  }
  const form = await req.formData().catch(() => null);
  if (!form) return html('<h1>Invalid request</h1>', 400);
  const fields = readAuthorizationFields(form);
  const csrfCookieName = oauthCsrfCookieName(fields);
  const csrfVerified = verifyOAuthCsrfToken({
    token: String(form.get('csrf_token') ?? ''),
    cookieHeader: req.headers.get('cookie'),
    cookieName: csrfCookieName,
  });
  if (!isTrustedOAuthFormPost(req, csrfVerified)) {
    return html('<h1>Request not accepted</h1><p>The request origin was not accepted.</p>', 403);
  }
  const action = String(form.get('action') ?? '');
  if (!validAuthorizationRequest(fields, 'S256') || !await isRegisteredRedirectUri(fields.clientId, fields.redirectUri)) return html('<h1>Invalid authorization request</h1>', 400);

  if (action !== 'authorize_api_key') return html('<h1>Invalid request</h1>', 400);

  const apiKey = String(form.get('api_key') ?? '');
  if (!apiKey || apiKey.length > 256) {
    return html('<h1>API key required</h1><p>Enter an existing Lex API key from your dashboard. No connection was authorized.</p>', 400);
  }

  try {
    const ip = getClientIp(req);
    if (!await checkAccountRateLimit(clientRateLimitKey(ip, 'oauth-api-key'), 8, 15 * 60)) {
      return html('<h1>Too many authorization attempts</h1><p>Please wait before trying again. No connection was authorized.</p>', 429);
    }

    const result = await createAuthorizationCode({
      clientId: fields.clientId,
      redirectUri: fields.redirectUri,
      apiKey,
      scope: fields.scope,
      resource: fields.resource,
      codeChallenge: fields.codeChallenge,
    });

    if ('error' in result) {
      if (result.error === 'invalid_client') return html('<h1>OAuth client rejected</h1><p>The registered client or redirect URI was not accepted.</p>', 400);
      if (result.error === 'invalid_api_key') return html('<h1>API key not accepted</h1><p>Check that the key is valid, active, and has available quota. No connection was authorized.</p>', 401);
      if (result.error === 'invalid_scope' || result.error === 'invalid_target' || result.error === 'invalid_request') {
        return html('<h1>Authorization request rejected</h1><p>The requested OAuth scope, resource, or PKCE parameters were not accepted.</p>', 400);
      }
      return html('<h1>Connection unavailable</h1><p>Lex could not complete authorization. No connection was authorized.</p>', 503);
    }

    const callback = new URL(fields.redirectUri);
    callback.searchParams.set('code', result.code);
    callback.searchParams.set('state', fields.state);
    callback.searchParams.set('iss', MCP_ISSUER);
    const response = NextResponse.redirect(callback, 302);
    response.headers.append('Set-Cookie', `${csrfCookieName}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
    return response;
  } catch {
    return html('<h1>Connection unavailable</h1><p>Lex could not complete authorization. No connection was authorized. Please try again later.</p>', 503);
  }
}
