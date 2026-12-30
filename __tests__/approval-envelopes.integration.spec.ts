import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({ getClient: () => clients.current }));

import { decideApprovalRequest } from '../lib/approval_requests';
import {
  activateApprovalEnvelope,
  findMatchingApprovalEnvelope,
  requestApprovalEnvelope,
  revokeApprovalEnvelope,
} from '../lib/approval_envelopes';
import { consumeScopedGrant } from '../lib/scoped_grants';

describe('approval envelopes — human activation and fail-closed matching', () => {
  let client: Client;
  let directory: string;
  const now = Date.now();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-envelopes-'));
    client = createClient({ url: `file:${join(directory, 'envelopes.db')}` });
    clients.current = client;
    await client.execute(`CREATE TABLE IF NOT EXISTS tool_receipts (
      receipt_id TEXT PRIMARY KEY, session_id TEXT, actor_id TEXT, tool_name TEXT, args_hash TEXT,
      decision TEXT, c_score REAL, r_score REAL, s_score REAL, m_score REAL, risk_level TEXT,
      reason TEXT, sigma_viol REAL, created_at TEXT, grant_id TEXT, grant_branch TEXT, grant_path TEXT, grant_use_number INTEGER
    )`);
  });

  afterAll(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function request(sessionId: string, overrides: Record<string, unknown> = {}) {
    return requestApprovalEnvelope({
      owner_id: 'owner-env',
      tenant_id: 'tenant-env',
      session_id: sessionId,
      allowed_tools: ['write_file', 'create_branch'],
      branch_prefixes: ['fix/'],
      path_prefixes: ['docs/'],
      max_uses: 1,
      expires_at: now + 30 * 60 * 1000,
      ...overrides,
    }, now);
  }

  it('cannot activate without human approval, then matches only in-scope reversible writes', async () => {
    const created = await request('session-activate');
    await expect(activateApprovalEnvelope({
      envelopeId: created.envelope.envelope_id,
      envelopeHash: created.envelope.envelope_hash,
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-activate',
      approvalRequestId: created.requestId, nowMs: now,
    })).rejects.toThrow(/approved human decision/);

    expect(await decideApprovalRequest({
      requestId: created.requestId, tenantId: 'tenant-env', decision: 'approved', decidedBy: 'owner',
    })).toBe(true);

    const active = await activateApprovalEnvelope({
      envelopeId: created.envelope.envelope_id,
      envelopeHash: created.envelope.envelope_hash,
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-activate',
      approvalRequestId: created.requestId, nowMs: now,
    });
    expect(active.status).toBe('active');

    expect(await findMatchingApprovalEnvelope({
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-activate',
      toolName: 'write_file', args: { branch: 'fix/ok', path: 'docs/a.md' }, nowMs: now,
    })).toMatchObject({ envelope_id: active.envelope_id });

    expect(await findMatchingApprovalEnvelope({
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-activate',
      toolName: 'write_file', args: { branch: 'fix/ok', path: 'lib/a.ts' }, nowMs: now,
    })).toBeNull();

    expect(await findMatchingApprovalEnvelope({
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-activate',
      toolName: 'write_file', args: { branch: 'main', path: 'docs/a.md' }, nowMs: now,
    })).toBeNull();

    expect(await findMatchingApprovalEnvelope({
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-activate',
      toolName: 'dispatch_workflow', args: { branch: 'fix/ok' }, nowMs: now,
    })).toBeNull();
  });

  it('enforces use limit, expiry, and immediate revocation', async () => {
    const created = await request('session-limits');
    await decideApprovalRequest({
      requestId: created.requestId, tenantId: 'tenant-env', decision: 'approved', decidedBy: 'owner',
    });
    const active = await activateApprovalEnvelope({
      envelopeId: created.envelope.envelope_id,
      envelopeHash: created.envelope.envelope_hash,
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-limits',
      approvalRequestId: created.requestId, nowMs: now,
    });
    const first = await consumeScopedGrant({
      grantId: active.grant_id!, ownerId: 'owner-env', tenantId: 'tenant-env', toolName: 'write_file',
      args: { branch: 'fix/ok', path: 'docs/a.md' }, sessionId: 'session-limits', actorId: 'agent', nowMs: now,
    });
    expect(first?.useNumber).toBe(1);
    expect(await consumeScopedGrant({
      grantId: active.grant_id!, ownerId: 'owner-env', tenantId: 'tenant-env', toolName: 'write_file',
      args: { branch: 'fix/ok', path: 'docs/a.md' }, sessionId: 'session-limits', actorId: 'agent', nowMs: now,
    })).toBeNull();

    const expiring = await request('session-expiry', { expires_at: now + 1_000 });
    await decideApprovalRequest({
      requestId: expiring.requestId, tenantId: 'tenant-env', decision: 'approved', decidedBy: 'owner',
    });
    await activateApprovalEnvelope({
      envelopeId: expiring.envelope.envelope_id,
      envelopeHash: expiring.envelope.envelope_hash,
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-expiry',
      approvalRequestId: expiring.requestId, nowMs: now,
    });
    expect(await findMatchingApprovalEnvelope({
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-expiry',
      toolName: 'write_file', args: { branch: 'fix/ok', path: 'docs/a.md' }, nowMs: now + 2_000,
    })).toBeNull();

    const revocable = await request('session-revoke');
    await decideApprovalRequest({
      requestId: revocable.requestId, tenantId: 'tenant-env', decision: 'approved', decidedBy: 'owner',
    });
    const live = await activateApprovalEnvelope({
      envelopeId: revocable.envelope.envelope_id,
      envelopeHash: revocable.envelope.envelope_hash,
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-revoke',
      approvalRequestId: revocable.requestId, nowMs: now,
    });
    expect(await revokeApprovalEnvelope({
      envelopeId: live.envelope_id, ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-revoke', nowMs: now + 1,
    })).toBe(true);
    expect(await findMatchingApprovalEnvelope({
      ownerId: 'owner-env', tenantId: 'tenant-env', sessionId: 'session-revoke',
      toolName: 'write_file', args: { branch: 'fix/ok', path: 'docs/a.md' }, nowMs: now + 2,
    })).toBeNull();
  });
});
