import { describe, expect, it, vi } from 'vitest';
import { isTrustedApprovalDecisionOrigin, isTrustedApprovalOrigin, isTrustedOAuthFormPost, isTrustedLexAccountApiOrigin, isTrustedLexKeyApiOrigin, keyOriginFailure } from './approval_origin';

describe('approval origin validation', () => {
  it.each(['https://lexaureon.com', 'https://www.lexaureon.com'])('accepts official Origin %s', origin => {
    const req = new Request(`${origin}/approvals/link/id/approved`, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' } });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(true);
    expect(isTrustedApprovalOrigin(req)).toBe(true);
  });

  it.each(['null', 'https://lexaureon.com.evil.test', 'http://lexaureon.com', 'https://lexaureon.com/'])('rejects explicit invalid Origin %s even with same-origin metadata', origin => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: {
        origin, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document', 'content-type': 'application/x-www-form-urlencoded',
      },
    });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
  });

  it('accepts WebKit form navigation when Origin is omitted but Fetch Metadata proves same-origin', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document', 'content-type': 'application/x-www-form-urlencoded',
      },
    });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(true);
    expect(isTrustedApprovalOrigin(req)).toBe(false);
  });

  it.each([
    {} as Record<string, string>,
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'content-type': 'application/x-www-form-urlencoded' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'content-type': 'application/x-www-form-urlencoded' },
    { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'content-type': 'application/x-www-form-urlencoded' },
    { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'content-type': 'text/plain' },
  ])('rejects missing-Origin request without complete same-origin form metadata: %o', headers => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', { method: 'POST', headers });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
  });

  it('rejects non-POST requests when Origin is missing', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'GET',
      headers: {
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document', 'content-type': 'application/x-www-form-urlencoded',
      },
    });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
  });
});


describe('OAuth form origin validation', () => {
  const preview = 'https://lexaureonfrontendx-3du8zl771-emmanuel-s-projects-3e873a13.vercel.app';

  it('accepts an exact same-origin OAuth form POST from a Lex Vercel preview', () => {
    const req = new Request(preview + '/oauth/authorize', {
      method: 'POST',
      headers: { origin: preview, 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedOAuthFormPost(req)).toBe(true);
  });

  it('accepts the official Lex origin', () => {
    const req = new Request('https://www.lexaureon.com/oauth/authorize', {
      method: 'POST',
      headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedOAuthFormPost(req)).toBe(true);
  });

  it('accepts the official apex Origin preserved across Vercel 307 redirect to www', () => {
    const req = new Request('https://www.lexaureon.com/oauth/authorize', {
      method: 'POST',
      headers: { origin: 'https://lexaureon.com', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedOAuthFormPost(req)).toBe(true);
  });

  it('does not accept a production Origin when the POST target is a preview deployment', () => {
    const req = new Request(preview + '/oauth/authorize', {
      method: 'POST',
      headers: { origin: 'https://lexaureon.com', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedOAuthFormPost(req)).toBe(false);
  });

  it.each([
    'https://evil.example',
    'https://lexaureonfrontendx-evil.vercel.app',
    'http://lexaureonfrontendx-3du8zl771-emmanuel-s-projects-3e873a13.vercel.app',
  ])('rejects untrusted or non-HTTPS OAuth origins: %s', origin => {
    const req = new Request(preview + '/oauth/authorize', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedOAuthFormPost(req)).toBe(false);
  });

  it('rejects a cross-origin request even if its Origin is otherwise an approved Lex origin', () => {
    const req = new Request(preview + '/oauth/authorize', {
      method: 'POST',
      headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedOAuthFormPost(req)).toBe(false);
  });

  it('does not expand approval or account-management origin trust to preview deployments', () => {
    const req = new Request(preview + '/oauth/authorize', {
      method: 'POST',
      headers: { origin: preview, 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedApprovalOrigin(req)).toBe(false);
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
  });
});


describe('Lex account API origin validation', () => {
  const preview = 'https://lexaureonfrontendx-git-fix-7e7799-emmanuel-s-projects-3e873a13.vercel.app';

  it('accepts same-origin JSON account requests on an owned HTTPS preview', () => {
    const req = new Request(preview + '/api/auth/register', {
      method: 'POST',
      headers: { origin: preview, 'content-type': 'application/json' },
    });
    expect(isTrustedLexAccountApiOrigin(req)).toBe(true);
  });

  it('accepts official Lex account requests', () => {
    const req = new Request('https://www.lexaureon.com/api/auth/register', {
      method: 'POST',
      headers: { origin: 'https://www.lexaureon.com', 'content-type': 'application/json' },
    });
    expect(isTrustedLexAccountApiOrigin(req)).toBe(true);
  });

  it('accepts the exact runtime Vercel deployment origin even when its hostname is not covered by the legacy pattern', () => {
    vi.stubEnv('VERCEL_URL', 'lexaureon-preview.example.vercel.app');
    const preview = 'https://lexaureon-preview.example.vercel.app';
    const req = new Request(preview + '/api/auth/register', {
      method: 'POST',
      headers: { origin: preview, 'content-type': 'application/json' },
    });
    expect(isTrustedLexAccountApiOrigin(req)).toBe(true);
    vi.unstubAllEnvs();
  });

  it.each([
    'https://evil.example',
    'https://lexaureonfrontendx-evil.vercel.app',
    'http://lexaureonfrontendx-git-fix-7e7799-emmanuel-s-projects-3e873a13.vercel.app',
  ])('rejects cross-origin, untrusted, or non-HTTPS account requests: %s', origin => {
    const req = new Request(preview + '/api/auth/register', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
    });
    expect(isTrustedLexAccountApiOrigin(req)).toBe(false);
  });

  it('rejects requests without Origin and non-JSON content types', () => {
    const missingOrigin = new Request(preview + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
    });
    const wrongContentType = new Request(preview + '/api/auth/register', {
      method: 'POST', headers: { origin: preview, 'content-type': 'text/plain' },
    });
    expect(isTrustedLexAccountApiOrigin(missingOrigin)).toBe(false);
    expect(isTrustedLexAccountApiOrigin(wrongContentType)).toBe(false);
  });

  it('does not grant preview-origin trust to approval endpoints', () => {
    const req = new Request(preview + '/api/auth/register', {
      method: 'POST', headers: { origin: preview, 'content-type': 'application/json' },
    });
    expect(isTrustedApprovalOrigin(req)).toBe(false);
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
  });
});

describe('Lex API-key origin validation', () => {
  const preview = 'https://lexaureonfrontendx-git-fix-7e7799-emmanuel-s-projects-3e873a13.vercel.app';

  it.each([preview, 'https://www.lexaureon.com'])('accepts same-origin JSON key creation on %s', origin => {
    const req = new Request(origin + '/api/keys', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
    });
    expect(isTrustedLexKeyApiOrigin(req)).toBe(true);
  });

  it('accepts the official apex Origin when a 308 redirect delivers the key request to www', () => {
    const req = new Request('https://www.lexaureon.com/api/keys', {
      method: 'POST',
      headers: { origin: 'https://lexaureon.com', 'content-type': 'application/json' },
    });
    expect(isTrustedLexKeyApiOrigin(req)).toBe(true);
    expect(keyOriginFailure(req)).toBeNull();
  });

  it.each([
    'https://evil.example',
    'http://lexaureonfrontendx-git-fix-7e7799-emmanuel-s-projects-3e873a13.vercel.app',
  ])('rejects untrusted or non-HTTPS key creation origins: %s', origin => {
    const req = new Request(preview + '/api/keys', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
    });
    expect(isTrustedLexKeyApiOrigin(req)).toBe(false);
  });

  it('rejects missing Origin, non-JSON, and non-POST key requests', () => {
    expect(isTrustedLexKeyApiOrigin(new Request(preview + '/api/keys', {
      method: 'POST', headers: { 'content-type': 'application/json' },
    }))).toBe(false);
    expect(isTrustedLexKeyApiOrigin(new Request(preview + '/api/keys', {
      method: 'POST', headers: { origin: preview, 'content-type': 'text/plain' },
    }))).toBe(false);
    expect(isTrustedLexKeyApiOrigin(new Request(preview + '/api/keys', {
      method: 'GET', headers: { origin: preview, 'content-type': 'application/json' },
    }))).toBe(false);
  });

  it('returns a safe diagnostic for a missing Origin', () => {
    expect(keyOriginFailure(new Request(preview + '/api/keys', {
      method: 'POST', headers: { 'content-type': 'application/json' },
    }))).toBe('origin_missing');
  });

  it('does not broaden approval-origin trust', () => {
    const req = new Request(preview + '/api/keys', {
      method: 'POST', headers: { origin: preview, 'content-type': 'application/json' },
    });
    expect(isTrustedApprovalOrigin(req)).toBe(false);
  });
});


describe('CSRF-verified embedded approval submissions', () => {
  it('accepts a missing-Origin WebView form only after the caller verifies the session-bound CSRF proof', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
    expect(isTrustedApprovalDecisionOrigin(req, true)).toBe(true);
  });

  it('accepts an opaque Origin only after verifying the session-bound CSRF proof', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedApprovalDecisionOrigin(req)).toBe(false);
    expect(isTrustedApprovalDecisionOrigin(req, true)).toBe(true);
  });

  it('rejects an opaque Origin when Fetch Metadata says cross-site, even with valid CSRF', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: {
        origin: 'null', 'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(isTrustedApprovalDecisionOrigin(req, true)).toBe(false);
  });

  it('continues rejecting explicit cross-origin values even with a valid CSRF proof', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: { origin: 'https://attacker.example', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(isTrustedApprovalDecisionOrigin(req, true)).toBe(false);
  });

  it('rejects explicit cross-site Fetch Metadata even when Origin is omitted', () => {
    const req = new Request('https://lexaureon.com/approvals/link/id/approved', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(isTrustedApprovalDecisionOrigin(req, true)).toBe(false);
  });
});
