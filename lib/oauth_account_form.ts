import { isAllowedLexDeploymentOrigin, isTrustedOAuthFormPost } from './security/approval_origin';
import { oauthCsrfCookieName, verifyOAuthCsrfToken } from './oauth_csrf';
import { MCP_SCOPE, normalizeMcpResource } from './mcp_oauth';

export interface OAuthAccountForm {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  resource: string;
  codeChallenge: string;
  continuationUrl: string;
}

/**
 * Parse the consent request copied into an account form and verify its original
 * per-request CSRF token. The resulting continuation is always a local
 * /oauth/authorize URL; the authorization route revalidates the client and
 * redirect URI before it can issue a code.
 */
export function readOAuthAccountForm(req: Request, form: FormData): OAuthAccountForm | null {
  if (req.method !== 'POST') return null;
  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') return null;

  const clientId = String(form.get('client_id') ?? '');
  const redirectUri = String(form.get('redirect_uri') ?? '');
  const scope = String(form.get('scope') ?? '');
  const state = String(form.get('state') ?? '');
  const resource = normalizeMcpResource(String(form.get('resource') ?? '')) ?? '';
  const codeChallenge = String(form.get('code_challenge') ?? '');
  const codeChallengeMethod = String(form.get('code_challenge_method') ?? '');
  if (!clientId || clientId.length > 256 || !redirectUri || redirectUri.length > 2048
    || !state || state.length > 2048 || scope !== MCP_SCOPE || !resource
    || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || codeChallengeMethod !== 'S256') return null;

  const csrfCookieName = oauthCsrfCookieName({ clientId, redirectUri, state });
  const csrfVerified = verifyOAuthCsrfToken({
    token: String(form.get('csrf_token') ?? ''),
    cookieHeader: req.headers.get('cookie'),
    cookieName: csrfCookieName,
  });
  if (!csrfVerified || !isTrustedOAuthFormPost(req, csrfVerified)) return null;

  let continuationOrigin: URL;
  try {
    continuationOrigin = new URL(req.url);
  } catch {
    return null;
  }
  if (!isAllowedLexDeploymentOrigin(continuationOrigin.origin)) return null;
  // Canonicalize the production apex to www after Vercel redirects; preserve
  // preview deployment hosts so the email round-trip stays on the deployment
  // that holds the matching session-signing secret and OAuth client state.
  if (continuationOrigin.hostname === 'lexaureon.com') continuationOrigin.hostname = 'www.lexaureon.com';
  const continuation = new URL('/oauth/authorize', continuationOrigin.origin);
  continuation.searchParams.set('client_id', clientId);
  continuation.searchParams.set('redirect_uri', redirectUri);
  continuation.searchParams.set('response_type', 'code');
  continuation.searchParams.set('scope', scope);
  continuation.searchParams.set('state', state);
  continuation.searchParams.set('resource', resource);
  continuation.searchParams.set('code_challenge', codeChallenge);
  continuation.searchParams.set('code_challenge_method', 'S256');

  return { clientId, redirectUri, scope, state, resource, codeChallenge, continuationUrl: continuation.toString() };
}

export function isOAuthAccountFormRequest(req: Request): boolean {
  return req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/x-www-form-urlencoded';
}
