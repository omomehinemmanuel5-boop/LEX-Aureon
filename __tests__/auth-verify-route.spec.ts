import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyAccountEmail: vi.fn(),
  createAccountSessionCookie: vi.fn(),
}));

vi.mock('@/lib/auth_accounts', () => ({
  verifyAccountEmail: mocks.verifyAccountEmail,
  createAccountSessionCookie: mocks.createAccountSessionCookie,
}));

import { POST } from '@/app/api/auth/verify/route';

const preview = 'https://lexaureonfrontendx-fix-oauth-emmanuel-s-projects-3e873a13.vercel.app';

describe('email verification API origin binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyAccountEmail.mockResolvedValue({
      user: { id: 'user_12345678', email: 'owner@example.com', name: 'Owner', tenantId: 'tn_user_12345678', plan: 'free' },
      continuationUrl: `${preview}/oauth/authorize?state=state`,
    });
    mocks.createAccountSessionCookie.mockReturnValue('lex_account_session=signed; HttpOnly; Secure; SameSite=Strict');
  });

  it('accepts a JSON verification request from the same owned HTTPS preview origin', async () => {
    const response = await POST(new Request(`${preview}/api/auth/verify`, {
      method: 'POST',
      headers: { origin: preview, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'v'.repeat(40), continuation: 'encoded', continuation_sig: 'signature' }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ continuationUrl: `${preview}/oauth/authorize?state=state` });
    expect(mocks.verifyAccountEmail).toHaveBeenCalledWith('v'.repeat(40), 'encoded', 'signature');
  });

  it('rejects cross-origin verification requests even with a valid token shape', async () => {
    const response = await POST(new Request(`${preview}/api/auth/verify`, {
      method: 'POST',
      headers: { origin: 'https://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'v'.repeat(40) }),
    }));
    expect(response.status).toBe(403);
    expect(mocks.verifyAccountEmail).not.toHaveBeenCalled();
  });
});
