import { describe, expect, it } from 'vitest';
import { createOAuthCsrfToken, oauthCsrfCookieName } from '@/lib/oauth_csrf';
import { readOAuthAccountForm } from '@/lib/oauth_account_form';
import { canonicalLexOrigin } from '@/lib/auth_accounts';

const endpoint = 'https://www.lexaureon.com/api/auth/login';
const fields = {
  client_id: 'client_123',
  redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
  scope: 'mcp',
  state: 'state_123',
  resource: 'https://www.lexaureon.com/api/mcp',
  code_challenge: 'a'.repeat(43),
  code_challenge_method: 'S256',
};

function request(origin = 'https://www.lexaureon.com', requestUrl = endpoint) {
  const token = createOAuthCsrfToken();
  const cookie = oauthCsrfCookieName({ clientId: fields.client_id, redirectUri: fields.redirect_uri, state: fields.state });
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set('csrf_token', token);
  const req = new Request(requestUrl, {
    method: 'POST',
    headers: { origin, cookie: `${cookie}=${token}` },
    body: new URLSearchParams([...Object.entries(fields), ['csrf_token', token]]),
  });
  return { req, form };
}

describe('OAuth account form continuation', () => {
  it('canonicalizes apex and www origins consistently for continuation validation', () => {
    expect(canonicalLexOrigin('https://lexaureon.com')).toBe('https://www.lexaureon.com');
    expect(canonicalLexOrigin('https://www.lexaureon.com')).toBe('https://www.lexaureon.com');
    expect(canonicalLexOrigin('https://lex-preview.vercel.app')).toBe('https://lex-preview.vercel.app');
  });
  it('constructs a local consent URL preserving OAuth state and PKCE parameters', () => {
    const { req, form } = request();
    const result = readOAuthAccountForm(req, form);
    expect(result).not.toBeNull();
    const continuation = new URL(result!.continuationUrl);
    expect(continuation.origin).toBe('https://www.lexaureon.com');
    expect(continuation.pathname).toBe('/oauth/authorize');
    expect(continuation.searchParams.get('client_id')).toBe(fields.client_id);
    expect(continuation.searchParams.get('redirect_uri')).toBe(fields.redirect_uri);
    expect(continuation.searchParams.get('state')).toBe(fields.state);
    expect(continuation.searchParams.get('code_challenge')).toBe(fields.code_challenge);
    expect(continuation.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('uses the configured canonical origin for continuations submitted from a Lex preview', () => {
    const preview = 'https://lexaureonfrontendx-fix-oauth-emmanuel-s-projects-3e873a13.vercel.app';
    const { req, form } = request(preview, `${preview}/api/auth/login`);
    const result = readOAuthAccountForm(req, form);
    expect(result).not.toBeNull();
    expect(new URL(result!.continuationUrl).origin).toBe('https://www.lexaureon.com');
  });

  it('rejects a foreign Origin even when the CSRF cookie matches', () => {
    const { req, form } = request('https://attacker.example');
    expect(readOAuthAccountForm(req, form)).toBeNull();
  });

  it('rejects missing CSRF proof and invalid PKCE parameters', () => {
    const { req, form } = request();
    form.set('csrf_token', 'invalid');
    expect(readOAuthAccountForm(req, form)).toBeNull();
    const missingChallenge = request();
    missingChallenge.form.set('code_challenge_method', 'plain');
    expect(readOAuthAccountForm(missingChallenge.req, missingChallenge.form)).toBeNull();
  });
});
