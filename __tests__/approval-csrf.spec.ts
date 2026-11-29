import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApprovalCsrfToken, verifyApprovalCsrfToken } from '../lib/approval_csrf';

const cookieHeader = 'lex_account_session=opaque.signed.session';

describe('session-bound approval CSRF tokens', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('binds a proof to one request, owner, tenant and exact session cookie', () => {
    vi.stubEnv('MCP_SESSION_SECRET', 'test-only-secret-with-at-least-32-characters');
    const input = {
      requestId: 'a'.repeat(22), ownerId: 'owner-a', tenantId: 'tenant-a',
      cookieHeader, requestExpiresAt: 2_000_000_000_000, nowMs: 1_900_000_000_000,
    };
    const token = createApprovalCsrfToken(input);
    expect(verifyApprovalCsrfToken({ ...input, token })).toBe(true);
    expect(verifyApprovalCsrfToken({ ...input, token, requestId: 'b'.repeat(22) })).toBe(false);
    expect(verifyApprovalCsrfToken({ ...input, token, ownerId: 'owner-b' })).toBe(false);
    expect(verifyApprovalCsrfToken({ ...input, token, tenantId: 'tenant-b' })).toBe(false);
    expect(verifyApprovalCsrfToken({ ...input, token, cookieHeader: 'lex_account_session=another-session' })).toBe(false);
  });

  it('expires with the request and rejects expired or tampered tokens', () => {
    vi.stubEnv('MCP_SESSION_SECRET', 'test-only-secret-with-at-least-32-characters');
    const input = {
      requestId: 'a'.repeat(22), ownerId: 'owner-a', tenantId: 'tenant-a',
      cookieHeader, requestExpiresAt: 1_900_000_000_500, nowMs: 1_900_000_000_000,
    };
    const token = createApprovalCsrfToken(input);
    expect(verifyApprovalCsrfToken({ ...input, token, nowMs: 1_900_000_000_499 })).toBe(true);
    expect(verifyApprovalCsrfToken({ ...input, token, nowMs: 1_900_000_000_500 })).toBe(false);
    expect(verifyApprovalCsrfToken({ ...input, token: token + 'x' })).toBe(false);
  });

  it('fails closed without a session cookie or a sufficiently strong signing secret', () => {
    vi.stubEnv('MCP_SESSION_SECRET', 'test-only-secret-with-at-least-32-characters');
    expect(() => createApprovalCsrfToken({
      requestId: 'a'.repeat(22), ownerId: 'owner-a', tenantId: 'tenant-a',
      cookieHeader: null, requestExpiresAt: Date.now() + 60_000,
    })).toThrow();
    vi.stubEnv('MCP_SESSION_SECRET', 'short');
    expect(() => createApprovalCsrfToken({
      requestId: 'a'.repeat(22), ownerId: 'owner-a', tenantId: 'tenant-a',
      cookieHeader, requestExpiresAt: Date.now() + 60_000,
    })).toThrow();
  });
});
