/**
 * POST /api/admin/mcp-test-key
 *
 * Creates a private, high-quota MCP key for the configured verified account
 * tenant. The API key authenticates MCP; the account authenticates its human
 * approver.
 */

import { NextResponse } from 'next/server';
import { env } from '@/lib/env';
import { generateApiKey } from '@/lib/api_keys';
import { getVerifiedAccountByTenantId } from '@/lib/auth_accounts';
import { checkRateLimit, getClientIp } from '@/lib/rate_limit';

function isAdmin(req: Request): boolean {
  const configured = env.ADMIN_PASSWORD;
  const direct = req.headers.get('x-admin-password')?.trim();
  const authorization = req.headers.get('authorization') ?? '';
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : '';
  return direct === configured || bearer === configured;
}

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

export async function POST(req: Request) {
  if (!isAdmin(req)) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const rate = await checkRateLimit(`admin:mcp-test-key:${getClientIp(req)}`, 5, 60 * 60);
  if (rate.storageError) {
    return NextResponse.json({ error: 'Credential issuance temporarily unavailable' }, {
      status: 503, headers: { 'Cache-Control': 'no-store' },
    });
  }
  if (!rate.allowed) {
    return NextResponse.json({ error: 'Credential issuance rate limit exceeded' }, {
      status: 429,
      headers: { 'Retry-After': String(rate.retryAfter), 'Cache-Control': 'no-store' },
    });
  }

  let body: { name?: unknown } = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as { name?: unknown };
    }
  } catch {
    // A missing or malformed optional body uses the default key label.
  }

  const name = typeof body.name === 'string' && body.name.trim()
    ? body.name.trim().slice(0, 64)
    : 'Private MCP test';

  const tenantId = env.MCP_PRIVATE_TEST_OWNER_TENANT_ID?.trim();
  if (!tenantId) {
    return json({ error: 'Private test owner tenant is not configured; no key was created.' }, 503);
  }

  try {
    const owner = await getVerifiedAccountByTenantId(tenantId);
    if (!owner) {
      return json({ error: 'Configured private test owner is not a verified active account owner; no key was created.' }, 503);
    }
    const apiKey = await generateApiKey({
      email: owner.email,
      name,
      plan: 'private_test',
      tenantId: owner.tenantId,
    });
    if (!apiKey) return json({ error: 'Failed to generate key' }, 500);

    return json({
      ok: true,
      key: apiKey.key,
      id: apiKey.id,
      name: apiKey.name,
      plan: apiKey.plan,
      runs_limit: apiKey.runs_limit,
      expires_at: apiKey.expires_at,
      owner_email: owner.email,
      tenant_id: owner.tenantId,
      message: 'Private MCP test key generated for the configured verified account tenant. Store it safely; it will not be shown again.',
    });
  } catch {
    return json({ error: 'Private test key generation is temporarily unavailable.' }, 503);
  }
}
