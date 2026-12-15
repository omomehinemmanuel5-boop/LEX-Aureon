import { NextResponse } from 'next/server';
import { env } from '@/lib/env';
import { getVerifiedAccountByTenantId } from '@/lib/auth_accounts';
import { checkRateLimit, getClientIp } from '@/lib/rate_limit';
import {
  listPrivateTestKeyBindingCandidates,
  rebindPrivateTestKeys,
} from '@/lib/private_test_key_binding';

export const runtime = 'nodejs';

const CONFIRMATION = 'REBIND_SELECTED_PRIVATE_TEST_KEYS';
const OWNER_RECOVERY_CONFIRMATION = 'CONFIRM_OWNER_RECOVERY_FOR_SELECTED_ACTIVE_PRIVATE_TEST_KEYS';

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
  if (!isAdmin(req)) return json({ error: 'Unauthorized' }, 401);

  const rate = await checkRateLimit(`admin:mcp-test-key-bind:${getClientIp(req)}`, 5, 60 * 60);
  if (rate.storageError) return json({ error: 'Private test key management temporarily unavailable.' }, 503);
  if (!rate.allowed) {
    return json({ error: 'Private test key management rate limit exceeded.' }, 429, {
      'Retry-After': String(rate.retryAfter),
    });
  }

  let body: unknown;
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON.' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid request.' }, 400);
  const request = body as { action?: unknown; key_ids?: unknown; confirmation?: unknown };
  if (request.action !== 'preview' && request.action !== 'rebind') {
    return json({ error: 'action must be preview or rebind.' }, 400);
  }

  const tenantId = env.MCP_PRIVATE_TEST_OWNER_TENANT_ID?.trim();
  if (!tenantId) return json({ error: 'Private test owner tenant is not configured.' }, 503);

  try {
    const owner = await getVerifiedAccountByTenantId(tenantId);
    if (!owner) return json({ error: 'Configured private test owner is not a verified active account owner.' }, 503);

    if (request.action === 'preview') {
      if (request.key_ids !== undefined) return json({ error: 'Do not provide key_ids for a preview.' }, 400);
      const candidates = await listPrivateTestKeyBindingCandidates(owner.tenantId, owner.email);
      return json({
        ok: true,
        dry_run: true,
        owner_email: owner.email,
        tenant_id: owner.tenantId,
        candidates,
        message: 'Preview only: no keys or approvals were changed. owner_recovery_ready keys have no existing environment or membership records and require the separate owner-recovery confirmation; rebind only selected key IDs you recognize.',
      });
    }

    if (!Array.isArray(request.key_ids) || request.key_ids.length < 1 || request.key_ids.length > 25
      || request.key_ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(id))) {
      return json({ error: 'key_ids must contain 1 to 25 valid key IDs.' }, 400);
    }
    const ownerRecovery = request.confirmation === OWNER_RECOVERY_CONFIRMATION;
    if (request.confirmation !== CONFIRMATION && !ownerRecovery) {
      return json({ error: `To apply the selected rebind, set confirmation to ${CONFIRMATION} or ${OWNER_RECOVERY_CONFIRMATION}.` }, 400);
    }

    const result = await rebindPrivateTestKeys({
      keyIds: request.key_ids as string[],
      targetTenantId: owner.tenantId,
      targetEmail: owner.email,
      migratedBy: owner.id,
      ...(ownerRecovery ? { mode: 'owner_recovery' as const } : {}),
    });
    return json({
      ok: true,
      dry_run: false,
      owner_email: owner.email,
      tenant_id: owner.tenantId,
      ...result,
      message: ownerRecovery
        ? 'Selected active private-test keys were assigned to the configured verified owner. Expired or exhausted keys were rejected. Key IDs, secrets, plans, quotas, usage, and expiries were preserved; only linkless legacy records were repaired. Existing approval requests were not moved.'
        : 'Selected active keys were bound without changing key secrets, key IDs, plans, quotas, or expiries. Missing default environments and memberships were provisioned only for clean tenantless keys; existing environments retained their IDs. Existing approval requests were not moved.',
    });
  } catch (error) {
    return json({
      error: error instanceof Error ? error.message : 'Private test key binding failed; no changes were committed.',
    }, 409);
  }
}
