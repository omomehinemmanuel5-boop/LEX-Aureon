import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getApprovalRequestForLink: vi.fn(),
  readCanonicalGovernanceState: vi.fn(),
  accountFromCookie: vi.fn(),
  createApprovalCsrfToken: vi.fn(),
}));
vi.mock('../lib/approval_link', () => ({ getApprovalRequestForLink: mocks.getApprovalRequestForLink }));
vi.mock('../lib/agents/canonical_governance_state', () => ({ readCanonicalGovernanceState: mocks.readCanonicalGovernanceState }));
vi.mock('../lib/auth_accounts', () => ({ accountFromCookie: mocks.accountFromCookie }));
vi.mock('../lib/approval_csrf', () => ({ createApprovalCsrfToken: mocks.createApprovalCsrfToken }));

import { GET } from '../app/approvals/route';

const origin = 'https://www.lexaureon.com';
const id = 'a'.repeat(22);
const owner = { id: 'owner-a', tenantId: 'tenant-a', email: 'owner@example.test', name: 'Owner', plan: 'free' as const };

describe('authenticated owner approval page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.accountFromCookie.mockResolvedValue(owner);
    mocks.createApprovalCsrfToken.mockReturnValue('signed-session-csrf-token');
    mocks.getApprovalRequestForLink.mockResolvedValue({
      request_id: id, owner_id: 'originating-api-key-id', tenant_id: owner.tenantId,
      session_id: 'owner-a:s1', tool_name: 'write_file',
      args_json: JSON.stringify({ path: 'README.md', api_key: 'must-not-render' }),
      status: 'pending', created_at: 1_800_000_000_000, expires_at: Date.now() + 60_000,
    });
    mocks.readCanonicalGovernanceState.mockResolvedValue({
      available: true,
      state: { recoveryState: 'NORMAL', M: 0.31, nStable: 27, canaryPassed: true },
    });
  });

  it('requires sign-in before disclosing request details', async () => {
    mocks.accountFromCookie.mockResolvedValueOnce(null);
    const response = await GET(new Request(`${origin}/approvals?id=${id}`));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('Owner sign-in required');
    expect(html).toContain('/keys?return_to=');
    expect(html).toContain('The link alone cannot approve or deny an action.');
    expect(html).not.toContain('write_file');
    expect(mocks.getApprovalRequestForLink).not.toHaveBeenCalled();
  });

  it('renders the exact tenant-bound request with session-bound CSRF fields', async () => {
    const response = await GET(new Request(`${origin}/approvals?id=${id}`, {
      headers: { cookie: 'lex_account_session=session-cookie-value' },
    }));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(mocks.getApprovalRequestForLink).toHaveBeenCalledWith(id);
    expect(mocks.createApprovalCsrfToken).toHaveBeenCalledWith(expect.objectContaining({
      requestId: id, ownerId: owner.id, tenantId: owner.tenantId,
    }));
    expect(html).toContain('write_file');
    expect(html).toContain('Approve this exact action');
    expect(html).toContain('name="csrf_token"');
    expect(html).toContain('signed-session-csrf-token');
    expect(html).toContain('authenticated owner session is required');
    expect(html).toContain('[REDACTED]');
    expect(html).not.toContain('must-not-render');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('does not disclose a request to a different tenant or owner', async () => {
    mocks.getApprovalRequestForLink.mockResolvedValueOnce({
      request_id: id, owner_id: 'other-tenant-api-key', tenant_id: 'tenant-b',
      session_id: 's', tool_name: 'write_file', args_json: '{}',
      status: 'pending', created_at: 1, expires_at: Date.now() + 60_000,
    });
    const response = await GET(new Request(`${origin}/approvals?id=${id}`));
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('Approve this exact action');
  });

  it('rejects malformed identifiers before storage lookup', async () => {
    const response = await GET(new Request(`${origin}/approvals?id=bad`));
    expect(response.status).toBe(400);
    expect(mocks.getApprovalRequestForLink).not.toHaveBeenCalled();
  });

  it('does not show decision buttons for expired or already decided requests', async () => {
    mocks.getApprovalRequestForLink.mockResolvedValueOnce({
      request_id: id, owner_id: owner.id, tenant_id: owner.tenantId,
      session_id: 'owner-a:s1', tool_name: 'write_file', args_json: '{}',
      status: 'expired', created_at: 1, expires_at: 2,
    });
    const html = await (await GET(new Request(`${origin}/approvals?id=${id}`))).text();
    expect(html).toContain('This request is');
    expect(html).not.toContain('Approve this exact action');
  });
});
