const OFFICIAL_LEX_ORIGINS = new Set([
  'https://lexaureon.com',
  'https://www.lexaureon.com',
]);

function configuredDeploymentOrigins(): Set<string> {
  const candidates = [
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined,
    process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : undefined,
    ...(process.env.LEX_ALLOWED_PREVIEW_ORIGINS?.split(',') ?? []),
  ];
  const origins = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate.includes('://') ? candidate.trim() : `https://${candidate.trim()}`);
      if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
        origins.add(url.origin);
      }
    } catch {
      // Ignore malformed deployment configuration and fail closed.
    }
  }
  return origins;
}

export function isAllowedLexDeploymentOrigin(origin: string): boolean {
  if (OFFICIAL_LEX_ORIGINS.has(origin) || configuredDeploymentOrigins().has(origin)) return true;
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return /^lexaureonfrontendx-[a-z0-9-]+-emmanuel-s-projects-3e873a13\.vercel\.app$/.test(hostname);
  } catch {
    return false;
  }
}

function isOfficialOrigin(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.origin === value && OFFICIAL_LEX_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

/** Strict Origin validation retained for approval and key-revocation routes. */
export function isTrustedApprovalOrigin(req: Request): boolean {
  const suppliedOrigin = req.headers.get('origin');
  return suppliedOrigin !== null && isOfficialOrigin(suppliedOrigin);
}

/**
 * Approval links use no-referrer to avoid leaking their bearer capability.
 * When WebKit omits Origin on a native form navigation, use Fetch Metadata as
 * a narrowly scoped fallback. Explicit invalid Origins always fail closed.
 */
export function isTrustedSameOriginFormPost(req: Request): boolean {
  const suppliedOrigin = req.headers.get('origin');
  if (suppliedOrigin !== null) return isOfficialOrigin(suppliedOrigin);

  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  return req.method === 'POST'
    && req.headers.get('sec-fetch-site') === 'same-origin'
    && req.headers.get('sec-fetch-mode') === 'navigate'
    && req.headers.get('sec-fetch-dest') === 'document'
    && contentType === 'application/x-www-form-urlencoded';
}

/** Approval POSTs require the exact official request origin or a verified CSRF fallback. */
export function isTrustedApprovalDecisionOrigin(req: Request, csrfVerified = false): boolean {
  if (req.method !== 'POST') return false;
  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') return false;

  let requestOrigin: string;
  try {
    const requestUrl = new URL(req.url);
    if (requestUrl.protocol !== 'https:' || !OFFICIAL_LEX_ORIGINS.has(requestUrl.origin)) return false;
    requestOrigin = requestUrl.origin;
  } catch {
    return false;
  }

  const suppliedOrigin = req.headers.get('origin');
  if (suppliedOrigin !== null && suppliedOrigin !== 'null') {
    return suppliedOrigin === requestOrigin && isOfficialOrigin(suppliedOrigin);
  }

  // Embedded WebViews may omit Origin or report an opaque `null` origin. A
  // valid, session-bound synchronizer token is the fallback; explicit cross-site
  // metadata remains a hard rejection.
  if (req.headers.get('sec-fetch-site') === 'cross-site') return false;
  if (csrfVerified) return true;
  if (suppliedOrigin === 'null') return false;

  return req.headers.get('sec-fetch-site') === 'same-origin'
    && req.headers.get('sec-fetch-mode') === 'navigate'
    && req.headers.get('sec-fetch-dest') === 'document';
}

/**
 * OAuth authorization forms may be served from a Vercel preview deployment.
 * Permit exact same-origin POSTs and a narrowly scoped CSRF-verified fallback
 * for browser environments that omit Origin or report an opaque origin. This
 * exception is deliberately not used by account administration, email
 * verification, or approval routes.
 */
export function isTrustedOAuthFormPost(req: Request, csrfVerified = false): boolean {
  if (req.method !== 'POST') return false;
  let requestOrigin: string;
  try {
    const requestUrl = new URL(req.url);
    if (requestUrl.protocol !== 'https:') return false;
    requestOrigin = requestUrl.origin;
    const allowedHost = isAllowedLexDeploymentOrigin(requestOrigin);
    if (!allowedHost) return false;
  } catch {
    return false;
  }

  const suppliedOrigin = req.headers.get('origin');
  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (suppliedOrigin !== null) {
    if (suppliedOrigin === requestOrigin) return true;
    // Vercel redirects the apex domain to www with a 307. Browsers preserve
    // the original Origin across that redirect while the POST reaches www.
    // Accept this mismatch only when BOTH sides are the two exact first-party
    // production origins; preview and third-party origins remain same-origin only.
    if (OFFICIAL_LEX_ORIGINS.has(suppliedOrigin)
      && OFFICIAL_LEX_ORIGINS.has(requestOrigin)) return true;

    // Some embedded browsers submit a same-page form with an opaque Origin.
    // Accept only the explicit `null` value with a valid, transaction-bound
    // form proof, and never override Fetch Metadata identifying a cross-site POST.
    return suppliedOrigin === 'null'
      && csrfVerified
      && contentType === 'application/x-www-form-urlencoded'
      && req.headers.get('sec-fetch-site') !== 'cross-site';
  }

  if (contentType !== 'application/x-www-form-urlencoded'
    || req.headers.get('sec-fetch-site') === 'cross-site') return false;

  return csrfVerified || (req.headers.get('sec-fetch-site') === 'same-origin'
    && req.headers.get('sec-fetch-mode') === 'navigate'
    && req.headers.get('sec-fetch-dest') === 'document');
}


/**
 * First-party account JSON APIs may be exercised on a Lex-owned Vercel preview.
 * Require HTTPS, an exact same-origin Origin header, and JSON POST semantics.
 * This helper is for account login/register/logout only; never use it for
 * approvals, OAuth consent, or privileged operations.
 */
export function isTrustedLexAccountApiOrigin(req: Request): boolean {
  if (req.method !== 'POST') return false;
  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') return false;
  try {
    const requestUrl = new URL(req.url);
    if (requestUrl.protocol !== 'https:') return false;
    const allowedHost = isAllowedLexDeploymentOrigin(requestUrl.origin);
    if (!allowedHost) return false;
    return req.headers.get('origin') === requestUrl.origin;
  } catch {
    return false;
  }
}

/**
 * API-key creation may be exercised from the same Lex-owned Vercel Preview
 * that serves the authenticated workspace. Require HTTPS, exact same-origin
 * Origin, and JSON POST semantics; approval and key-revocation routes remain
 * production-origin-only.
 */
export function isTrustedLexKeyApiOrigin(req: Request): boolean {
  if (req.method !== 'POST') return false;
  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') return false;
  try {
    const requestUrl = new URL(req.url);
    if (requestUrl.protocol !== 'https:') return false;
    if (!isAllowedLexDeploymentOrigin(requestUrl.origin)) return false;
    const suppliedOrigin = req.headers.get('origin');
    if (suppliedOrigin === requestUrl.origin) return true;
    // A 308 from the apex to www preserves the browser's original Origin.
    // Permit this only between the two exact official Lex origins.
    return suppliedOrigin !== null
      && OFFICIAL_LEX_ORIGINS.has(suppliedOrigin)
      && OFFICIAL_LEX_ORIGINS.has(requestUrl.origin);
  } catch {
    return false;
  }
}

/** Return a safe diagnostic code for a rejected key-creation request. */
export function keyOriginFailure(req: Request): string | null {
  if (isTrustedLexKeyApiOrigin(req)) return null;
  if (req.method !== 'POST') return 'method_not_post';
  const contentType = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') return 'content_type_not_json';
  let requestUrl: URL;
  try { requestUrl = new URL(req.url); } catch { return 'invalid_request_url'; }
  if (requestUrl.protocol !== 'https:') return 'not_https';
  if (!isAllowedLexDeploymentOrigin(requestUrl.origin)) return 'host_not_allowed';
  if (req.headers.get('origin') === null) return 'origin_missing';
  return 'origin_mismatch';
}
