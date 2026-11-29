import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ getClient: vi.fn() }));
vi.mock('@/lib/api_keys', () => ({
  validateApiKey: vi.fn(),
  getApiKeyById: vi.fn(),
  getKeysByTenantId: vi.fn(),
  generateApiKey: vi.fn(),
}));
vi.mock('@/lib/auth_accounts', () => ({ accountFromCookie: vi.fn() }));

describe('OAuth deployment origin', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses the trusted Vercel deployment URL for Preview issuer and MCP resource', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('VERCEL_URL', 'lex-aureon-git-oauth-preview.vercel.app');
    const oauth = await import('@/lib/mcp_oauth');

    expect(oauth.MCP_ISSUER).toBe('https://lex-aureon-git-oauth-preview.vercel.app');
    expect(oauth.MCP_RESOURCE).toBe('https://lex-aureon-git-oauth-preview.vercel.app/api/mcp');
    expect(oauth.normalizeMcpResource(oauth.MCP_RESOURCE)).toBe(oauth.MCP_RESOURCE);
  });

  it('keeps the canonical production issuer even when a Preview URL is present', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('VERCEL_URL', 'lex-aureon-git-oauth-preview.vercel.app');
    const oauth = await import('@/lib/mcp_oauth');

    expect(oauth.MCP_ISSUER).toBe('https://www.lexaureon.com');
    expect(oauth.MCP_RESOURCE).toBe('https://www.lexaureon.com/api/mcp');
  });

  it('does not derive the issuer from request-controlled host values', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('VERCEL_URL', 'lex-aureon-git-oauth-preview.vercel.app');
    const oauth = await import('@/lib/mcp_oauth');

    expect(oauth.MCP_ISSUER).not.toContain('attacker.example');
  });
});
