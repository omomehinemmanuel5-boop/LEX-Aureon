import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? 'test-groq';
process.env.JINA_API_KEY = process.env.JINA_API_KEY ?? 'test-jina';
process.env.TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL ?? 'file:envelope-scope.db';
process.env.TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN ?? 'test-turso';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin';
process.env.CRON_SECRET = process.env.CRON_SECRET ?? 'test-cron';
process.env.NEXT_PUBLIC_SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://www.lexaureon.com';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({ getClient: () => clients.current }));
vi.mock('@/lib/db', () => ({ getClient: () => clients.current }));

const { readCanonicalGovernanceState, canonicalExecutionAllowed, interceptToolCall } = vi.hoisted(() => ({
  readCanonicalGovernanceState: vi.fn(),
  canonicalExecutionAllowed: vi.fn(),
  interceptToolCall: vi.fn(),
}));
vi.mock('../lib/agents/canonical_governance_state', () => ({
  readCanonicalGovernanceState,
  canonicalExecutionAllowed,
  createCanonicalGovernanceStateReader: () => ({
    read: readCanonicalGovernanceState,
    refresh: readCanonicalGovernanceState,
  }),
}));
vi.mock('../lib/agents/tool_interceptor', () => ({
  interceptToolCall,
  interceptToolCallDeferred: interceptToolCall,
  commitDeferredInterceptorDecision: async (decision: { approved: boolean }) => decision,
}));
vi.mock('../lib/agents/principal_mandate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agents/principal_mandate')>();
  return {
    ...actual,
    registerExecutionPermit: vi.fn(async () => undefined),
    consumeSignedExecutionPermit: vi.fn(async () => ({ consumed: true, permitId: 'p', decisionId: 'd', reason: 'consumed' })),
    signExecutionPermitClaims: vi.fn(() => 'permit'),
  };
});

import { decideApprovalRequest } from '../lib/approval_requests';
import {
  activateApprovalEnvelope,
  findMatchingApprovalEnvelope,
  requestApprovalEnvelope,
  revokeApprovalEnvelope,
} from '../lib/approval_envelopes';
import { consumeScopedGrant, findMatchingScopedGrant, getScopedGrantById } from '../lib/scoped_grants';
import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';
import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';

const ownerId = 'owner-scope';
const tenantId = 'tenant-a';
const sessionId = 'session-a';
const writeArgs = {
  branch: 'fix/ok',
  path: 'docs/a.md',
  content: 'hello',
  message: 'write scoped file',
};

function healthyState(session: string) {
  return {
    sessionId: session, actorId: 'agent',
    C: 0.4, R: 0.3, S: 0.3, M: 0.3, healthBand: 'OPTIMAL', recoveryState: 'VERIFIED',
    sigmaViol: 0, velocity: 0.01, toolCalls: 4, trajectoryAvailable: true, nStable: 3,
    canaryPassed: true, canaryReceiptId: 'canary', stateFingerprint: 'fingerprint',
    trajectoryUpdatedAt: '2026-12-30T00:00:00.000Z', authorization: 'approval_required',
    policyRisk: 'write', version: 'test', observedAt: '2026-12-30T00:00:00.000Z',
  };
}

describe('approval envelope tenant/session isolation', () => {
  let client: Client;
  let directory: string;
  const now = Date.now();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-envelope-scope-'));
    client = createClient({ url: `file:${join(directory, 'scope.db')}` });
    clients.current = client;
    await client.execute(`CREATE TABLE IF NOT EXISTS tool_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
      actor_id TEXT NOT NULL DEFAULT 'unknown', tool_name TEXT NOT NULL, args_hash TEXT NOT NULL,
      decision TEXT NOT NULL, c_score REAL, r_score REAL, s_score REAL, m_score REAL, risk_level TEXT,
      reason TEXT, sigma_viol REAL, created_at TEXT, canary_receipt_id TEXT, state_snapshot TEXT,
      policy_version TEXT, run_id TEXT, previous_provenance_hash TEXT, provenance_hash TEXT,
      grant_id TEXT, grant_branch TEXT, grant_path TEXT, grant_use_number INTEGER
    )`);
    await initializeActionReceiptSchema(client);
  });

  afterAll(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    readCanonicalGovernanceState.mockImplementation(async ({ sessionId: session }: { sessionId: string }) => ({
      available: true, state: healthyState(session),
    }));
    canonicalExecutionAllowed.mockReturnValue({ allowed: true });
    interceptToolCall.mockResolvedValue({
      approved: true, decision: 'APPROVED', reason: 'okay', receipt_id: 'receipt',
      crs: { C: 0.4, R: 0.3, S: 0.3, M: 0.3, risk_level: 'LOW' }, health_band: 'OPTIMAL', sigma_viol: 0,
    });
  });

  async function activate(session: string, tenant = tenantId, overrides: Record<string, unknown> = {}) {
    const created = await requestApprovalEnvelope({
      owner_id: ownerId,
      tenant_id: tenant,
      session_id: session,
      allowed_tools: ['write_file'],
      branch_prefixes: ['fix/'],
      path_prefixes: ['docs/'],
      max_uses: 2,
      expires_at: now + 30 * 60 * 1000,
      ...overrides,
    }, now);
    await decideApprovalRequest({
      requestId: created.requestId, tenantId: tenant, decision: 'approved', decidedBy: 'owner',
    });
    return activateApprovalEnvelope({
      envelopeId: created.envelope.envelope_id,
      envelopeHash: created.envelope.envelope_hash,
      ownerId, tenantId: tenant, sessionId: session,
      approvalRequestId: created.requestId, nowMs: now,
    });
  }

  async function grantUses(grantId: string) {
    const grant = await getScopedGrantById(grantId, ownerId);
    return grant?.uses ?? -1;
  }

  async function successReceipts(grantId: string) {
    const rows = await client.execute({
      sql: "SELECT receipt_id FROM tool_receipts WHERE grant_id = ? AND decision = 'SCOPED_GRANT_USED'",
      args: [grantId],
    });
    return rows.rows.length;
  }

  async function executeWrite(input: {
    owner?: string; tenant?: string; session?: string; args?: Record<string, unknown>; grantId?: string;
  }) {
    const handler = vi.fn(async () => 'WRITE_OK');
    const session = input.session ?? sessionId;
    const result = await executeGovernedToolStructured(
      'write_file',
      {
        ...(input.args ?? writeArgs),
        session_id: session,
        ...(input.grantId ? { __scoped_grant_id: input.grantId } : {}),
      },
      handler,
      session,
      'write the approved scoped file',
      'agent',
      undefined,
      'internal',
      input.owner ?? ownerId,
      input.tenant ?? tenantId,
    );
    return { result, handler };
  }

  it('permits the originating owner, tenant, and session when every other gate passes', async () => {
    const active = await activate('session-permit');
    expect(await findMatchingApprovalEnvelope({
      ownerId, tenantId, sessionId: 'session-permit', toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toMatchObject({ grant_id: active.grant_id, envelope_id: active.envelope_id });
    expect(await findMatchingScopedGrant({
      ownerId, toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();

    const { result, handler } = await executeWrite({ session: 'session-permit' });
    expect(handler).toHaveBeenCalledOnce();
    expect(result.approved).toBe(true);
    expect(await grantUses(active.grant_id!)).toBe(1);
    expect(await successReceipts(active.grant_id!)).toBe(1);
  });

  it('denies the same owner on a different tenant without consuming a use', async () => {
    const active = await activate('session-tenant');
    expect(await findMatchingApprovalEnvelope({
      ownerId, tenantId: 'tenant-b', sessionId: 'session-tenant', toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();
    const { result, handler } = await executeWrite({ session: 'session-tenant', tenant: 'tenant-b' });
    expect(handler).not.toHaveBeenCalled();
    expect(result.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);
  });

  it('denies the same owner and tenant on a different session without consuming a use', async () => {
    const active = await activate('session-origin');
    expect(await findMatchingApprovalEnvelope({
      ownerId, tenantId, sessionId: 'session-other', toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();
    const { result, handler } = await executeWrite({ session: 'session-other' });
    expect(handler).not.toHaveBeenCalled();
    expect(result.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);
  });

  it('denies a different owner without consuming a use', async () => {
    const active = await activate('session-owner');
    const { result, handler } = await executeWrite({ session: 'session-owner', owner: 'owner-other' });
    expect(handler).not.toHaveBeenCalled();
    expect(result.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);
  });

  it('denies a revoked envelope without consuming a use', async () => {
    const active = await activate('session-revoke');
    expect(await revokeApprovalEnvelope({
      envelopeId: active.envelope_id, ownerId, tenantId, sessionId: 'session-revoke', nowMs: now + 1,
    })).toBe(true);
    const { handler } = await executeWrite({ session: 'session-revoke' });
    expect(handler).not.toHaveBeenCalled();
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);
  });

  it('denies an expired envelope without consuming a use', async () => {
    const active = await activate('session-expire', tenantId, { expires_at: now + 1_000 });
    await client.execute({
      sql: 'UPDATE approval_envelopes SET expires_at = ? WHERE envelope_id = ?',
      args: [now - 1, active.envelope_id],
    });
    await client.execute({
      sql: 'UPDATE scoped_grants SET expires_at = ? WHERE grant_id = ?',
      args: [now - 1, active.grant_id],
    });
    const handler = vi.fn(async () => 'WRITE_OK');
    const result = await executeGovernedToolStructured(
      'write_file', { ...writeArgs, session_id: 'session-expire' }, handler, 'session-expire',
      'write the approved scoped file', 'agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(await findMatchingApprovalEnvelope({
      ownerId, tenantId, sessionId: 'session-expire', toolName: 'write_file', args: writeArgs, nowMs: now + 2_000,
    })).toBeNull();
    expect(await consumeScopedGrant({
      grantId: active.grant_id!, ownerId, tenantId, sessionId: 'session-expire', actorId: 'agent',
      toolName: 'write_file', args: writeArgs, nowMs: now + 2_000,
    })).toBeNull();
    expect(handler).not.toHaveBeenCalled();
    expect(result.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(0);
  });

  it('denies an exhausted use limit without writing another success receipt', async () => {
    const active = await activate('session-limit', tenantId, { max_uses: 1 });
    const first = await executeWrite({ session: 'session-limit' });
    expect(first.handler).toHaveBeenCalledOnce();
    const second = await executeWrite({ session: 'session-limit' });
    expect(second.handler).not.toHaveBeenCalled();
    expect(second.result.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(1);
    expect(await successReceipts(active.grant_id!)).toBe(1);
  });

  it('denies the wrong tool, branch, or path without consuming a use', async () => {
    const active = await activate('session-scope');
    for (const args of [
      { branch: 'main', path: 'docs/a.md', content: 'hello', message: 'write scoped file' },
      { branch: 'fix/ok', path: 'lib/a.ts', content: 'hello', message: 'write scoped file' },
    ]) {
      const { handler } = await executeWrite({ session: 'session-scope', args });
      expect(handler).not.toHaveBeenCalled();
    }
    const patchHandler = vi.fn(async () => 'PATCH_OK');
    const patch = await executeGovernedToolStructured(
      'patch_file',
      { branch: 'fix/ok', path: 'docs/a.md', old_str: 'a', new_str: 'b', message: 'patch', session_id: 'session-scope' },
      patchHandler, 'session-scope', 'patch outside envelope tools', 'agent', undefined, 'internal', ownerId, tenantId,
    );
    expect(patchHandler).not.toHaveBeenCalled();
    expect(patch.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);
  });

  it('denies a tampered or missing envelope/grant binding without consuming a use', async () => {
    const active = await activate('session-tamper');
    await client.execute({
      sql: 'UPDATE scoped_grants SET envelope_id = ? WHERE grant_id = ?',
      args: ['env_tampered', active.grant_id],
    });
    expect(await consumeScopedGrant({
      grantId: active.grant_id!, ownerId, tenantId, sessionId: 'session-tamper', actorId: 'agent',
      toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();
    const { handler } = await executeWrite({ session: 'session-tamper', grantId: active.grant_id! });
    expect(handler).not.toHaveBeenCalled();
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);

    const missing = await activate('session-missing');
    await client.execute({
      sql: 'UPDATE scoped_grants SET tenant_id = NULL, session_id = NULL WHERE grant_id = ?',
      args: [missing.grant_id],
    });
    expect(await consumeScopedGrant({
      grantId: missing.grant_id!, ownerId, tenantId, sessionId: 'session-missing', actorId: 'agent',
      toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();
    expect(await grantUses(missing.grant_id!)).toBe(0);
  });

  it('does not let the generic scoped-grant fallback bypass envelope tenant/session restrictions', async () => {
    const active = await activate('session-fallback');
    expect(await findMatchingScopedGrant({
      ownerId, toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();
    expect(await consumeScopedGrant({
      grantId: active.grant_id!, ownerId, tenantId, sessionId: 'session-other-fallback', actorId: 'agent',
      toolName: 'write_file', args: writeArgs, nowMs: now,
    })).toBeNull();
    const injected = await executeWrite({
      session: 'session-other-fallback', grantId: active.grant_id!,
    });
    expect(injected.handler).not.toHaveBeenCalled();
    expect(injected.result.approved).toBe(false);
    expect(await grantUses(active.grant_id!)).toBe(0);
    expect(await successReceipts(active.grant_id!)).toBe(0);
  });
});
