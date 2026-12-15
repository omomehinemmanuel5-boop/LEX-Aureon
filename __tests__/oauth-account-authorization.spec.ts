import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOAuthCsrfToken, oauthCsrfCookieName } from '@/lib/oauth_csrf';

const mocks = vi.hoisted(() => ({
  checkAccountRateLimit: vi.fn(),
  clientRateLimitKey: vi.fn(),
  accountFromCookie: vi.fn(),
  getClientIp: vi.fn(),
  isTrustedOAuthFormPost: vi.fn(),
  createAuthorizationCode: vi.fn(),
  createAuthorizationCodeForAccount: vi.fn(),
  isRegisteredRedirectUri: vi.fn(),
}));

vi.mock('@/lib/mcp_oauth', () => ({
  MCP_ISSUER: 'https://www.lexaureon.com',
  MCP_SCOPE: 'mcp',
  normalizeMcpResource: (value: string | null) => value === 'https://www.lexaureon.com/api/mcp' ? value : null,
  createAuthorizationCode: mocks.createAuthorizationCode,
  createAuthorizationCodeForAccount: mocks.createAuthorizationCodeForAccount,
  isRegisteredRedirectUri: mocks.isRegisteredRedirectUri,
}));
vi.mock('@/lib/auth_accounts', () => ({
  accountFromCookie: mocks.accountFromCookie,
  checkAccountRateLimit: mocks.checkAccountRateLimit,
  clientRateLimitKey: mocks.clientRateLimitKey,
}));
vi.mock('@/lib/rate_limit', () => ({ getClientIp: mocks.getClientIp }));
vi.mock('@/lib/security/approval_origin', () => ({ isTrustedOAuthFormPost: mocks.isTrustedOAuthFormPost }));

import { GET, POST } from '@/app/oauth/authorize/route';

const BASE = 'https://www.lexaureon.com/oauth/authorize';
const CHALLENGE = 'a'.repeat(43);

function params() {
  return new URLSearchParams({
    client_id: 'client_123',
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
    response_type: 'code',
    scope: 'mcp',
    state: 'state_123',
    resource: 'https://www.lexaureon.com/api/mcp',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  });
}

function postRequest(fields: URLSearchParams, headers: Record<string, string> = {}) {
  const csrfToken = createOAuthCsrfToken();
  fields.set('csrf_token', csrfToken);
  const cookieName = oauthCsrfCookieName({
    clientId: fields.get('client_id') ?? '',
    redirectUri: fields.get('redirect_uri') ?? '',
    state: fields.get('state') ?? '',
  });
  const { cookie: extraCookie, ...otherHeaders } = headers;
  return new Request(BASE, {
    method: 'POST',
    headers: {
      origin: 'https://www.lexaureon.com',
      'content-type': 'application/x-www-form-urlencoded',
      cookie: extraCookie ? `${cookieName}=${csrfToken}; ${extraCookie}` : `${cookieName}=${csrfToken}`,
      ...otherHeaders,
    },
    body: fields.toString(),
  });
}

describe('ChatGPT MCP account consent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTrustedOAuthFormPost.mockReturnValue(true);
    mocks.isRegisteredRedirectUri.mockResolvedValue(true);
    mocks.checkAccountRateLimit.mockResolvedValue(true);
    mocks.accountFromCookie.mockResolvedValue(null);
    mocks.clientRateLimitKey.mockImplementation((ip: string, suffix: string) => `${ip}:${suffix}`);
    mocks.getClientIp.mockReturnValue('127.0.0.1');
  });

  it('rejects an authorization request that omits the required MCP scope', async () => {
    const query = params();
    query.delete('scope');
    const response = await GET(new Request(`${BASE}?${query.toString()}`));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Invalid OAuth authorization request');
  });

  it('offers signup and login before the API-key fallback for new users', async () => {
    const response = await GET(new Request(`${BASE}?${params().toString()}`));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('Create a Lex account');
    expect(body).toContain('Sign in');
    expect(body).toContain('name="email"');
    expect(body).toContain('name="password"');
    expect(body).toContain('action="/api/auth/login"');
    expect(body).toContain('action="/api/auth/register"');
    expect(body).toContain('name="api_key"');
    expect(body).toContain('code_challenge');
    expect(body).toMatch(/name="csrf_token" value="[A-Za-z0-9_-]{43}"/);
    expect(response.headers.get('set-cookie')).toMatch(/__Host-lex_oauth_csrf_[A-Za-z0-9_-]{22}=.{43}; Max-Age=1800; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  });

  it('offers one-click authorization to a signed-in account', async () => {
    mocks.accountFromCookie.mockResolvedValue({ id: 'u1', email: 'owner@example.com', tenantId: 't1' });
    const response = await GET(new Request(`${BASE}?${params().toString()}`));
    const body = await response.text();
    expect(body).toContain('authorize_account');
    expect(body).toContain('owner@example.com');
    expect(body).toContain('Authorize connection');
    expect(body).not.toContain('action="/api/auth/login"');
  });

  it('validates a supplied API key and redirects with a PKCE authorization code', async () => {
    mocks.createAuthorizationCode.mockResolvedValue({ code: 'lex_code_one_time' });
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_owner_secret');
    const response = await POST(postRequest(form));
    expect(mocks.createAuthorizationCode).toHaveBeenCalledWith({
      clientId: 'client_123',
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      apiKey: 'lex_sk_owner_secret',
      scope: 'mcp',
      resource: 'https://www.lexaureon.com/api/mcp',
      codeChallenge: CHALLENGE,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('code=lex_code_one_time');
    expect(response.headers.get('location')).toContain('state=state_123');
    expect(response.headers.get('location')).not.toContain('lex_sk_owner_secret');
  });

  it('issues an authorization code for a verified signed-in account', async () => {
    mocks.createAuthorizationCodeForAccount.mockResolvedValue({ code: 'lex_code_account' });
    const form = params();
    form.set('action', 'authorize_account');
    const request = postRequest(form, { cookie: 'lex_account_session=signed-session' });
    const response = await POST(request);
    const csrfCookieName = oauthCsrfCookieName({
      clientId: 'client_123',
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      state: 'state_123',
    });
    expect(mocks.createAuthorizationCodeForAccount).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client_123',
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      cookieHeader: expect.stringMatching(new RegExp(`${csrfCookieName}=[^;]+; lex_account_session=signed-session`)),
      scope: 'mcp',
      resource: 'https://www.lexaureon.com/api/mcp',
      codeChallenge: CHALLENGE,
    }));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('code=lex_code_account');
  });

  it('accepts a browser POST with missing Origin only when the per-flow CSRF cookie matches', async () => {
    mocks.isTrustedOAuthFormPost.mockImplementation((_req, csrfVerified) => csrfVerified === true);
    mocks.createAuthorizationCode.mockResolvedValue({ code: 'lex_code_originless' });
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_owner_secret');
    const csrfToken = createOAuthCsrfToken();
    form.set('csrf_token', csrfToken);
    const cookieName = oauthCsrfCookieName({ clientId: 'client_123', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect', state: 'state_123' });
    const request = new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookieName}=${csrfToken}` },
      body: form.toString(),
    });
    const response = await POST(request);
    expect(mocks.isTrustedOAuthFormPost).toHaveBeenCalledWith(request, true);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('code=lex_code_originless');
  });

  it('rejects a missing or invalid CSRF proof even when the browser Origin is same-site', async () => {
    const form = params();
    form.set('action', 'authorize_account');
    form.set('csrf_token', 'invalid');
    const cookieName = oauthCsrfCookieName({ clientId: 'client_123', redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect', state: 'state_123' });
    const response = await POST(new Request(BASE, {
      method: 'POST',
      headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookieName}=different` },
      body: form.toString(),
    }));
    expect(response.status).toBe(403);
    expect(mocks.createAuthorizationCodeForAccount).not.toHaveBeenCalled();
  });

  it('rejects invalid API keys without issuing an authorization code', async () => {
    mocks.createAuthorizationCode.mockResolvedValue({ error: 'invalid_api_key' });
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_invalid');
    const response = await POST(postRequest(form));
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('API key not accepted');
    expect(response.headers.get('location')).toBeNull();
  });

  it('rejects an empty or oversized API key before attempting authorization', async () => {
    const empty = params();
    empty.set('action', 'authorize_api_key');
    expect((await POST(postRequest(empty))).status).toBe(400);
    const oversized = params();
    oversized.set('action', 'authorize_api_key');
    oversized.set('api_key', 'x'.repeat(257));
    expect((await POST(postRequest(oversized))).status).toBe(400);
    expect(mocks.createAuthorizationCode).not.toHaveBeenCalled();
  });

  it('rate limits API-key and account authorization attempts', async () => {
    mocks.checkAccountRateLimit.mockResolvedValue(false);
    const keyForm = params();
    keyForm.set('action', 'authorize_api_key');
    keyForm.set('api_key', 'lex_sk_owner_secret');
    expect((await POST(postRequest(keyForm))).status).toBe(429);
    const accountForm = params();
    accountForm.set('action', 'authorize_account');
    expect((await POST(postRequest(accountForm))).status).toBe(429);
    expect(mocks.createAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.createAuthorizationCodeForAccount).not.toHaveBeenCalled();
  });

  it('rejects a foreign request origin even if the body contains a valid CSRF token', async () => {
    mocks.isTrustedOAuthFormPost.mockReturnValue(false);
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_owner_secret');
    const response = await POST(postRequest(form, { origin: 'https://attacker.example' }));
    expect(response.status).toBe(403);
    expect(mocks.createAuthorizationCode).not.toHaveBeenCalled();
  });
});
