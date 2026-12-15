import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_BYTES = 32;
const COOKIE_PREFIX = '__Host-lex_oauth_csrf_';

type OAuthCsrfBinding = {
  clientId: string;
  redirectUri: string;
  state: string;
};

/** Use one host-only cookie per OAuth state so concurrent browser flows do not overwrite each other. */
export function oauthCsrfCookieName(binding: OAuthCsrfBinding): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([binding.clientId, binding.redirectUri, binding.state]))
    .digest('base64url')
    .slice(0, 22);
  return `${COOKIE_PREFIX}${digest}`;
}

export function createOAuthCsrfToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

function cookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader || cookieHeader.length > 16_384) return null;
  const prefix = `${name}=`;
  const entry = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
  const value = entry?.slice(prefix.length) ?? '';
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

/** Verify the hidden form token against its HttpOnly, SameSite, host-only cookie. */
export function verifyOAuthCsrfToken(input: {
  token: string;
  cookieHeader: string | null;
  cookieName: string;
}): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.token)
    || !input.cookieName.startsWith(COOKIE_PREFIX)) return false;
  const expected = cookieValue(input.cookieHeader, input.cookieName);
  if (!expected) return false;
  const suppliedBytes = Buffer.from(input.token);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length
    && timingSafeEqual(suppliedBytes, expectedBytes);
}
