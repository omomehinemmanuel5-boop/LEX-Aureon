import { describe, expect, it } from 'vitest';
import { createOAuthCsrfToken, oauthCsrfCookieName, verifyOAuthCsrfToken } from '@/lib/oauth_csrf';
import { isTrustedOAuthFormPost } from '@/lib/security/approval_origin';

const binding = {
  clientId: 'client-123',
  redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  state: 'oauth-state-456',
};

function postRequest(headers: Record<string, string> = {}, url = 'https://www.lexaureon.com/oauth/authorize') {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  });
}

describe('OAuth API-key authorization CSRF fallback', () => {
  it('issues and verifies a cryptographically random flow-bound cookie proof', () => {
    const token = createOAuthCsrfToken();
    const cookieName = oauthCsrfCookieName(binding);
    const cookieHeader = `${cookieName}=${token}`;

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookieName).toMatch(/^__Host-lex_oauth_csrf_[A-Za-z0-9_-]{22}$/);
    expect(verifyOAuthCsrfToken({ token, cookieHeader, cookieName })).toBe(true);
    expect(verifyOAuthCsrfToken({ token: `${token}x`, cookieHeader, cookieName })).toBe(false);
    expect(verifyOAuthCsrfToken({ token, cookieHeader: null, cookieName })).toBe(false);
  });

  it('allows an origin-less WebView form when its CSRF cookie proof is valid', () => {
    const request = postRequest();
    expect(isTrustedOAuthFormPost(request)).toBe(false);
    expect(isTrustedOAuthFormPost(request, true)).toBe(true);
  });

  it('allows an opaque Origin only with CSRF proof and without cross-site metadata', () => {
    expect(isTrustedOAuthFormPost(postRequest({ origin: 'null' }), true)).toBe(true);
    expect(isTrustedOAuthFormPost(postRequest({ origin: 'null' }))).toBe(false);
    expect(isTrustedOAuthFormPost(postRequest({ origin: 'null', 'sec-fetch-site': 'cross-site' }), true)).toBe(false);
  });

  it('keeps same-origin and apex-to-www redirects working', () => {
    expect(isTrustedOAuthFormPost(postRequest({ origin: 'https://www.lexaureon.com' }))).toBe(true);
    expect(isTrustedOAuthFormPost(postRequest({ origin: 'https://lexaureon.com' }))).toBe(true);
    expect(isTrustedOAuthFormPost(postRequest({}, 'https://lexaureon.com/oauth/authorize'), true)).toBe(true);
  });

  it('continues to reject explicit foreign origins and cross-site submissions', () => {
    expect(isTrustedOAuthFormPost(postRequest({ origin: 'https://attacker.example' }), true)).toBe(false);
    expect(isTrustedOAuthFormPost(postRequest({ 'sec-fetch-site': 'cross-site' }), true)).toBe(false);
  });

  it('rejects non-form content types even with CSRF proof', () => {
    const request = new Request('https://www.lexaureon.com/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(isTrustedOAuthFormPost(request, true)).toBe(false);
  });
});
