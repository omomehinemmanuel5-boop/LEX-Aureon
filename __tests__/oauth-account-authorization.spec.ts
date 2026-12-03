import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOAuthCsrfToken, oauthCsrfCookieName } from '@/lib/oauth_csrf';

const mocks = vi.hoisted(() => ({
  checkAccountRateLimit: vi.fn(),
  clientRateLimitKey: vi.fn(),
  getClientIp: vi.fn(),
  isTrustedOAuthFormPost: vi.fn(),
  createAuthorizationCode: vi.fn(),
  isRegisteredRedirectUri: vi.fn(),
}));

vi.mock('@/lib/mcp_oauth', () => ({
  MCP_ISSUER: 'https://www.lexaureon.com',
  MCP_SCOPE: 'mcp',
  normalizeMcpResource: (value: string | null) => value === 'https://www.lexaureon.com/api/mcp' ? value : null,
  createAuthorizationCode: mocks.createAuthorizationCode,
  isRegisteredRedirectUri: mocks.isRegisteredRedirectUri,
}));
vi.mock('@/lib/auth_accounts', () => ({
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
  return new Request(BASE, {
    method: 'POST',
    headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: fields.toString(),
  });
}

describe('ChatGPT MCP API-key authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTrustedOAuthFormPost.mockReturnValue(true);
    mocks.isRegisteredRedirectUri.mockResolvedValue(true);
    mocks.checkAccountRateLimit.mockResolvedValue(true);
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

  it('presents API-key authorization without username, password, or registration', async () => {
    const response = await GET(new Request(`${BASE}?${params().toString()}`));
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('name="api_key"');
    expect(body).toContain('existing Lex API key');
    expect(body).not.toContain('name="email"');
    expect(body).not.toContain('name="password"');
    expect(body).not.toContain('Create an account');
    expect(body).toContain('code_challenge');
    expect(body).toMatch(/name="csrf_token" value="[A-Za-z0-9_-]{43}"/);
    expect(response.headers.get('set-cookie')).toMatch(/__Host-lex_oauth_csrf_[A-Za-z0-9_-]{22}=.{43}; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  });

  it('validates the supplied API key and redirects with a PKCE authorization code', async () => {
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

  it('accepts a browser POST with missing Origin when the per-flow CSRF cookie matches', async () => {
    mocks.isTrustedOAuthFormPost.mockImplementation((_req, csrfVerified) => csrfVerified === true);
    mocks.createAuthorizationCode.mockResolvedValue({ code: 'lex_code_originless' });
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_owner_secret');
    const csrfToken = createOAuthCsrfToken();
    form.set('csrf_token', csrfToken);
    const cookieName = oauthCsrfCookieName({
      clientId: 'client_123',
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      state: 'state_123',
    });

    const request = new Request(BASE, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `${cookieName}=${csrfToken}`,
      },
      body: form.toString(),
    });
    const response = await POST(request);

    expect(mocks.isTrustedOAuthFormPost).toHaveBeenCalledWith(request, true);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('code=lex_code_originless');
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

  it('rate limits repeated API-key authorization attempts', async () => {
    mocks.checkAccountRateLimit.mockResolvedValue(false);
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_owner_secret');
    const response = await POST(postRequest(form));
    expect(response.status).toBe(429);
    expect(mocks.createAuthorizationCode).not.toHaveBeenCalled();
  });

  it('rejects an untrusted request origin before reading credentials', async () => {
    mocks.isTrustedOAuthFormPost.mockReturnValue(false);
    const form = params();
    form.set('action', 'authorize_api_key');
    form.set('api_key', 'lex_sk_owner_secret');
    const response = await POST(postRequest(form));
    expect(response.status).toBe(403);
    expect(mocks.createAuthorizationCode).not.toHaveBeenCalled();
  });
});
