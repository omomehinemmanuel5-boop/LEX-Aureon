import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  getClientIp: vi.fn(() => '192.0.2.20'),
  getApprovalRequestForLink: vi.fn(),
  decideApprovalRequestForOwner: vi.fn(),
  accountFromCookie: vi.fn(),
  verifyApprovalCsrfToken: vi.fn(),
}));
vi.mock('../lib/rate_limit', () => ({ checkRateLimit: mocks.checkRateLimit, getClientIp: mocks.getClientIp }));
vi.mock('../lib/approval_link', () => ({ getApprovalRequestForLink: mocks.getApprovalRequestForLink }));
vi.mock('../lib/approval_owner_decision', () => ({ decideApprovalRequestForOwner: mocks.decideApprovalRequestForOwner }));
vi.mock('../lib/auth_accounts', () => ({ accountFromCookie: mocks.accountFromCookie }));
vi.mock('../lib/approval_csrf', () => ({ verifyApprovalCsrfToken: mocks.verifyApprovalCsrfToken }));

import { GET as redirect } from '../app/approvals/link/route';
import { POST } from '../app/approvals/link/[requestId]/[decision]/route';

const origin = 'https://www.lexaureon.com';
const id = 'a'.repeat(22);
const owner = { id: 'owner-a', tenantId: 'tenant-a', email: 'owner@example.test', name: 'Owner', plan: 'free' as const };
const item = { request_id: id, owner_id: 'originating-api-key-id', tenant_id: owner.tenantId, session_id: 'owner-a:s1', tool_name: 'write_file', args_json: '{"path":"README.md"}', status: 'pending', expires_at: Date.now() + 60_000 };

function post(decision = 'approved', headers: Record<string, string> = { origin }) {
  return new Request(`${origin}/approvals/link/${id}/${decision}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded', cookie: 'lex_account_session=session-cookie-value' },
    body: new URLSearchParams({ csrf_token: 'valid-csrf-proof' }),
  });
}

describe('authenticated owner approval routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 19, retryAfter: 0 });
    mocks.accountFromCookie.mockResolvedValue(owner);
    mocks.verifyApprovalCsrfToken.mockReturnValue(true);
    mocks.getApprovalRequestForLink.mockResolvedValue(item);
    mocks.decideApprovalRequestForOwner.mockResolvedValue(true);
  });

  it('keeps the short approval URL as a request locator, not an authorization decision', async () => {
    const response = await redirect(new Request(`${origin}/approvals/link?id=${id}`));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${origin}/approvals?id=${id}`);
  });

  it('requires a verified account session before accepting a decision', async () => {
    mocks.accountFromCookie.mockResolvedValueOnce(null);
    const response = await POST(post(), { params: Promise.resolve({ requestId: id, decision: 'approved' }) });
    expect(response.status).toBe(401);
    expect(mocks.decideApprovalRequestForOwner).not.toHaveBeenCalled();
  });

  it('requires valid session-bound CSRF proof', async () => {
    mocks.verifyApprovalCsrfToken.mockReturnValueOnce(false);
    const response = await POST(post(), { params: Promise.resolve({ requestId: id, decision: 'approved' }) });
    expect(response.status).toBe(403);
    expect(mocks.decideApprovalRequestForOwner).not.toHaveBeenCalled();
  });

  it('rejects an explicit cross-origin Origin even with a valid CSRF token', async () => {
    const response = await POST(post('approved', { origin: 'https://attacker.example' }), { params: Promise.resolve({ requestId: id, decision: 'approved' }) });
    expect(response.status).toBe(403);
    expect(mocks.decideApprovalRequestForOwner).not.toHaveBeenCalled();
  });

  it('records approval against the authenticated owner and tenant', async () => {
    const response = await POST(post(), { params: Promise.resolve({ requestId: id, decision: 'approved' }) });
    expect(response.status).toBe(200);
    expect(mocks.verifyApprovalCsrfToken).toHaveBeenCalledWith(expect.objectContaining({
      requestId: id, ownerId: owner.id, tenantId: owner.tenantId,
    }));
    expect(mocks.decideApprovalRequestForOwner).toHaveBeenCalledWith({
      requestId: id, ownerId: owner.id, tenantId: owner.tenantId, decision: 'approved',
    });
    expect(await response.text()).toContain('authenticated owner account');
  });

  it('rejects a request belonging to a different tenant before updating storage', async () => {
    mocks.getApprovalRequestForLink.mockResolvedValueOnce({ ...item, tenant_id: 'tenant-b' });
    const response = await POST(post(), { params: Promise.resolve({ requestId: id, decision: 'approved' }) });
    expect(response.status).toBe(404);
    expect(mocks.decideApprovalRequestForOwner).not.toHaveBeenCalled();
  });

  it('supports owner denial with the same protections', async () => {
    const response = await POST(post('denied'), { params: Promise.resolve({ requestId: id, decision: 'denied' }) });
    expect(response.status).toBe(200);
    expect(mocks.decideApprovalRequestForOwner).toHaveBeenCalledWith(expect.objectContaining({ decision: 'denied' }));
  });

  it('fails closed for malformed IDs and invalid decisions', async () => {
    const malformed = await POST(post(), { params: Promise.resolve({ requestId: 'bad', decision: 'approved' }) });
    const invalid = await POST(post('pending'), { params: Promise.resolve({ requestId: id, decision: 'pending' }) });
    expect(malformed.status).toBe(400);
    expect(invalid.status).toBe(400);
    expect(mocks.decideApprovalRequestForOwner).not.toHaveBeenCalled();
  });
});
