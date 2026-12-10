import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registerAccount: vi.fn(),
  authenticateAccount: vi.fn(),
  checkAccountRateLimit: vi.fn(),
  clientRateLimitKey: vi.fn(),
  createAccountSessionCookie: vi.fn(),
  getClientIp: vi.fn(),
  isTrustedLexAccountApiOrigin: vi.fn(),
  isRegisteredRedirectUri: vi.fn(),
  isOAuthAccountFormRequest: vi.fn(),
  readOAuthAccountForm: vi.fn(),
}));

vi.mock('@/lib/auth_accounts', () => ({
  registerAccount: mocks.registerAccount,
  authenticateAccount: mocks.authenticateAccount,
  checkAccountRateLimit: mocks.checkAccountRateLimit,
  clientRateLimitKey: mocks.clientRateLimitKey,
  createAccountSessionCookie: mocks.createAccountSessionCookie,
}));
vi.mock('@/lib/rate_limit', () => ({ getClientIp: mocks.getClientIp }));
vi.mock('@/lib/security/approval_origin', () => ({ isTrustedLexAccountApiOrigin: mocks.isTrustedLexAccountApiOrigin }));
vi.mock('@/lib/mcp_oauth', () => ({ isRegisteredRedirectUri: mocks.isRegisteredRedirectUri }));
vi.mock('@/lib/oauth_account_form', () => ({
  isOAuthAccountFormRequest: mocks.isOAuthAccountFormRequest,
  readOAuthAccountForm: mocks.readOAuthAccountForm,
}));

import { POST as register } from '@/app/api/auth/register/route';
import { POST as login } from '@/app/api/auth/login/route';

const continuationUrl = 'https://www.lexaureon.com/oauth/authorize?client_id=client_123&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fconnector_platform_oauth_redirect&response_type=code&scope=mcp&state=state_123&resource=https%3A%2F%2Fwww.lexaureon.com%2Fapi%2Fmcp&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256';
const oauth = {
  clientId: 'client_123',
  redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  scope: 'mcp',
  state: 'state_123',
  resource: 'https://www.lexaureon.com/api/mcp',
  codeChallenge: 'a'.repeat(43),
  continuationUrl,
};
const user = { id: 'u1', email: 'owner@example.com', name: 'Owner', tenantId: 'tenant_1', plan: 'free' as const };

function formRequest(path: string) {
  const body = new URLSearchParams({ email: user.email, password: 'correct horse battery', company_name: 'Owner workspace' });
  return new Request(`https://www.lexaureon.com${path}`, {
    method: 'POST',
    headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
}

describe('OAuth account-form auth routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkAccountRateLimit.mockResolvedValue(true);
    mocks.clientRateLimitKey.mockImplementation((ip: string, key: string) => `${ip}:${key}`);
    mocks.getClientIp.mockReturnValue('127.0.0.1');
    mocks.isTrustedLexAccountApiOrigin.mockReturnValue(true);
    mocks.isOAuthAccountFormRequest.mockReturnValue(true);
    mocks.readOAuthAccountForm.mockReturnValue(oauth);
    mocks.isRegisteredRedirectUri.mockResolvedValue(true);
    mocks.createAccountSessionCookie.mockReturnValue('lex_account_session=session; HttpOnly; SameSite=Strict');
  });

  it('passes the validated OAuth continuation into account registration for the verification email', async () => {
    mocks.registerAccount.mockResolvedValue('sent');
    const response = await register(formRequest('/api/auth/register'));
    expect(response.status).toBe(202);
    expect(await response.text()).toContain('Check your email');
    expect(mocks.registerAccount).toHaveBeenCalledWith({
      email: user.email,
      password: 'correct horse battery',
      companyName: 'Owner workspace',
      continuationUrl,
    });
  });

  it('sets the verified account session and redirects login back to the OAuth consent request', async () => {
    mocks.authenticateAccount.mockResolvedValue({ user, verified: true });
    const response = await login(formRequest('/api/auth/login'));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(continuationUrl);
    expect(response.headers.get('set-cookie')).toContain('lex_account_session=session');
    expect(mocks.authenticateAccount).toHaveBeenCalledWith(user.email, 'correct horse battery');
  });

  it('does not continue OAuth login until the account email is verified', async () => {
    mocks.authenticateAccount.mockResolvedValue({ user, verified: false });
    const response = await login(formRequest('/api/auth/login'));
    expect(response.status).toBe(403);
    expect(response.headers.get('location')).toBeNull();
    expect(mocks.createAccountSessionCookie).not.toHaveBeenCalled();
  });

  it('rejects OAuth account forms that fail the transaction-bound CSRF/origin verifier', async () => {
    mocks.readOAuthAccountForm.mockReturnValue(null);
    const response = await register(formRequest('/api/auth/register'));
    expect(response.status).toBe(403);
    expect(mocks.registerAccount).not.toHaveBeenCalled();
  });

  it('renders validation errors as HTML for native browser signup forms', async () => {
    const request = formRequest('/api/auth/register');
    const response = await register(new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: new URLSearchParams({ email: 'not-an-email', password: 'short', company_name: 'X' }),
    }));
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('Check your email address');
  });

  it('preserves JSON validation errors for ordinary account API callers', async () => {
    mocks.isOAuthAccountFormRequest.mockReturnValue(false);
    const response = await register(new Request('https://www.lexaureon.com/api/auth/register', {
      method: 'POST',
      headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: 'short', company_name: 'X' }),
    }));
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/json');
  });
});
