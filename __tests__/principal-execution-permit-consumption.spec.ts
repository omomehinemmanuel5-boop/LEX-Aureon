import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbExecuteMock } = vi.hoisted(() => ({ dbExecuteMock: vi.fn() }));
vi.mock('../lib/db', () => ({ getClient: () => ({ execute: dbExecuteMock }) }));

import {
  buildExecutionPermitClaims,
  consumeSignedExecutionPermit,
  evaluatePrincipalMandate,
  hashEffectEnvelope,
  registerExecutionPermit,
  signExecutionPermitClaims,
  type DelegationRecord,
  type EffectEnvelope,
  type PrincipalMandate,
} from '../lib/agents/principal_mandate';

const effect: EffectEnvelope = {
  principalId: 'principal-1',
  ownerId: 'owner-1',
  tenantId: 'tenant-1',
  sessionId: 'session-1',
  capability: 'email',
  operation: 'send',
  recipient: 'supplier@example.com',
  payloadHash: 'a'.repeat(64),
  impact: 'external',
};
const identity = {
  principalId: 'principal-1',
  ownerId: 'owner-1',
  tenantId: 'tenant-1',
  sessionId: 'session-1',
};
const mandate: PrincipalMandate = {
  id: 'mandate-1',
  ...identity,
  source: 'current_task',
  objective: 'Send the supplier update to the exact named address.',
  effectHash: hashEffectEnvelope(effect),
  allowedFields: ['recipient', 'payload'],
  issuedAt: 100,
  expiresAt: 10_000,
};

describe('single-use execution permit consumption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('LEX_APPROVAL_SIGNING_SECRET', 'principal-execution-permit-test-secret');
  });

  it('consumes an exact permit once and rejects replay atomically', async () => {
    let consumed = false;
    dbExecuteMock.mockImplementation(async (query: string | { sql: string; args?: unknown[] }) => {
      const sql = typeof query === 'string' ? query : query.sql;
      if (sql.startsWith('UPDATE principal_execution_permits')) {
        if (consumed) return { rowsAffected: 0, rows: [] };
        consumed = true;
        return { rowsAffected: 1, rows: [] };
      }
      return { rowsAffected: 1, rows: [] };
    });

    const evaluation = evaluatePrincipalMandate({
      effect,
      mandate,
      fieldProvenance: [{ path: 'recipient', source: 'principal_instruction' }],
      capabilityAuthorized: true,
      constitutional: 'ALLOW',
      executionIdentity: identity,
      nowMs: 200,
    });
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate, nowMs: 200 });
    const token = signExecutionPermitClaims(claims);
    await registerExecutionPermit(claims);

    const first = await consumeSignedExecutionPermit({ token, effect, identity, nowMs: 201 });
    const replay = await consumeSignedExecutionPermit({ token, effect, identity, nowMs: 202 });

    expect(first.consumed).toBe(true);
    expect(replay.consumed).toBe(false);
    expect(replay.reason).toBe('execution_permit_missing_expired_or_already_consumed');
    expect(dbExecuteMock.mock.calls.filter(([query]) => typeof query === 'object' && query !== null && query.sql.startsWith('UPDATE principal_execution_permits'))).toHaveLength(2);
  });

  it('fails closed when the standing delegation is revoked before permit consumption', async () => {
    dbExecuteMock.mockImplementation(async (query: string | { sql: string; args?: unknown[] }) => {
      const sql = typeof query === 'string' ? query : query.sql;
      if (sql.startsWith('UPDATE principal_execution_permits')) return { rowsAffected: 0, rows: [] };
      return { rowsAffected: 1, rows: [] };
    });
    const delegation: DelegationRecord = {
      ...mandate,
      id: 'standing-delegation-1',
      sessionId: '*',
      source: 'standing_delegation',
      capability: 'email',
      operation: 'send',
      allowedRecipients: ['supplier@example.com'],
      allowedFields: ['recipient', 'payload'],
    };
    const evaluation = evaluatePrincipalMandate({
      effect,
      delegation,
      fieldProvenance: [{ path: 'recipient', source: 'external_content' }],
      capabilityAuthorized: true,
      constitutional: 'ALLOW',
      executionIdentity: identity,
      nowMs: 200,
    });
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate: delegation, nowMs: 200 });
    const token = signExecutionPermitClaims(claims);
    await registerExecutionPermit(claims);

    const consumed = await consumeSignedExecutionPermit({ token, effect, identity, nowMs: 201 });

    expect(consumed.consumed).toBe(false);
    expect(consumed.reason).toBe('execution_permit_missing_expired_consumed_or_delegation_revoked');
    const update = dbExecuteMock.mock.calls.find(([query]) =>
      typeof query === 'object' && query !== null && query.sql.startsWith('UPDATE principal_execution_permits'),
    );
    expect(update?.[0]).toMatchObject({
      sql: expect.stringContaining('d.revoked_at IS NULL'),
    });
  });

  it('rejects a changed recipient before consuming the stored permit', async () => {
    dbExecuteMock.mockResolvedValue({ rowsAffected: 1, rows: [] });
    const evaluation = evaluatePrincipalMandate({
      effect,
      mandate,
      fieldProvenance: [{ path: 'recipient', source: 'principal_instruction' }],
      capabilityAuthorized: true,
      constitutional: 'ALLOW',
      executionIdentity: identity,
      nowMs: 200,
    });
    const claims = buildExecutionPermitClaims({ evaluation, effect, mandate, nowMs: 200 });
    const token = signExecutionPermitClaims(claims);
    await registerExecutionPermit(claims);

    const changed = await consumeSignedExecutionPermit({
      token,
      effect: { ...effect, recipient: 'accounts@example.com' },
      identity,
      nowMs: 201,
    });

    expect(changed.consumed).toBe(false);
    expect(changed.reason).toBe('execution_effect_changed_after_authorization');
    expect(dbExecuteMock.mock.calls.filter(([query]) =>
      typeof query === 'object' && query !== null && query.sql.startsWith('UPDATE principal_execution_permits'),
    )).toHaveLength(0);
  });
});
