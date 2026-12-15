import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recoveryCanaryPredicateFailures } from '../lib/agents/recovery_state';

const { dbExecute } = vi.hoisted(() => ({ dbExecute: vi.fn() }));

const { getZTrajMock } = vi.hoisted(() => ({ getZTrajMock: vi.fn() }));

vi.mock('../lib/kv', () => ({ getZTraj: getZTrajMock }));

vi.mock('../lib/db', () => ({
  getClient: () => ({ execute: dbExecute }),
}));

import {
  invalidateRecoveryCanaryIfPassed,
  readRecoveryCanaryEvidence,
  recordRecoveryCanaryEvidence,
  recoverySnapshotFingerprint,
} from '../lib/agents/recovery_canary_evidence';

const snapshot = {
  sessionId: 'operator-session-a',
  policyVersion: 'canonical-governance-test.1',
  C: 1 / 3,
  R: 1 / 3,
  S: 1 / 3,
  nStable: 3,
  sigmaViol: 0,
  trajectoryUpdatedAt: '2026-10-10T00:00:00.000Z',
};

describe('recovery canary evidence', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fingerprints only governance state, not observation timestamps or receipt metadata', () => {
    const original = recoverySnapshotFingerprint(snapshot);
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(recoverySnapshotFingerprint({ ...snapshot, sessionId: 'operator-session-b' })).not.toBe(original);
    expect(recoverySnapshotFingerprint({ ...snapshot, R: 0.32 })).not.toBe(original);
    expect(recoverySnapshotFingerprint({ ...snapshot, nStable: 4 })).not.toBe(original);
    expect(recoverySnapshotFingerprint({ ...snapshot, sigmaViol: 0.001 })).not.toBe(original);
    expect(recoverySnapshotFingerprint({ ...snapshot, trajectoryUpdatedAt: '2026-10-10T00:00:01.000Z' })).toBe(original);
    expect(recoverySnapshotFingerprint({ ...snapshot, policyVersion: 'canonical-governance-test.2' })).not.toBe(original);
  });

  it('appends receipt-linked evidence with the exact state metrics', async () => {
    dbExecute.mockResolvedValueOnce({ rows: [] });
    const stateFingerprint = recoverySnapshotFingerprint(snapshot);

    await recordRecoveryCanaryEvidence({
      ...snapshot,
      actorId: 'api_key:private-test-1',
      stateFingerprint,
      receiptId: 'governed-canary-receipt',
      status: 'passed',
      probeTool: 'get_constitutional_state',
    });

    expect(dbExecute).toHaveBeenCalledTimes(1);
    const query = dbExecute.mock.calls[0][0] as { sql: string; args: unknown[] };
    expect(query.sql).toContain('INSERT INTO recovery_canary_evidence');
    expect(query.args).toEqual([
      snapshot.sessionId,
      'api_key:private-test-1',
      'passed',
      stateFingerprint,
      snapshot.policyVersion,
      'get_constitutional_state',
      'governed-canary-receipt',
      snapshot.C,
      snapshot.R,
      snapshot.S,
      1 / 3,
      snapshot.nStable,
      snapshot.sigmaViol,
      snapshot.trajectoryUpdatedAt,
      null,
      null,
      expect.any(String),
      expect.any(String),
    ]);
  });

  it('uses the same exact-zero predicate for server and operator canary eligibility', () => {
    expect(recoveryCanaryPredicateFailures({
      trajectoryAvailable: true, M: 0.15, nStable: 3, sigmaViol: 0, velocity: 0.019,
    })).toEqual([]);
    expect(recoveryCanaryPredicateFailures({
      trajectoryAvailable: true, M: 0.15, nStable: 3, sigmaViol: 1e-12, velocity: 0.019,
    })).toContain('sigma_viol 1e-12 must equal exactly 0 before canary verification');
    expect(recoveryCanaryPredicateFailures({
      trajectoryAvailable: false, M: 0.04, nStable: 2, sigmaViol: 0.3, velocity: 0.02,
    })).toHaveLength(6);
  });

  it('rejects non-finite M and stable-observation counts in the canary predicate', () => {
    for (const M of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(recoveryCanaryPredicateFailures({
        trajectoryAvailable: true, M, nStable: 3, sigmaViol: 0, velocity: 0,
      })).toContain('M must be finite before canary verification');
    }
    for (const nStable of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(recoveryCanaryPredicateFailures({
        trajectoryAvailable: true, M: 0.25, nStable, sigmaViol: 0, velocity: 0,
      })).toContain(`n_stable ${String(nStable)} must be finite and >= N_MIN 3`);
    }
  });

  it('issues server evidence only after rereading the exact canonical row', async () => {
    getZTrajMock.mockResolvedValueOnce({
      session_id: snapshot.sessionId, velocity: 0, n_stable: 3, drift_dir: 'stable',
      sigma_viol: 0, last_m: 1 / 3, last_c: snapshot.C, last_r: snapshot.R, last_s: snapshot.S,
      z_c: 1 / 3, z_r: 1 / 3, z_s: 1 / 3, attack_pressure: 0,
      updated_at: snapshot.trajectoryUpdatedAt,
    });
    dbExecute.mockResolvedValueOnce({ rows: [{ id: 91 }] });
    const fingerprint = recoverySnapshotFingerprint(snapshot);
    await recordRecoveryCanaryEvidence({
      ...snapshot, actorId: 'server:recovery-canary', status: 'passed',
      stateFingerprint: fingerprint, receiptId: 'server-recovery-canary-test',
      probeTool: 'server_recovery_canary', velocity: 0, recoveryState: 'VERIFIED',
    });
    expect(dbExecute).toHaveBeenCalledTimes(1);
    const query = dbExecute.mock.calls[0][0] as { sql: string; args: unknown[] };
    expect(query.sql).toContain("server:recovery-canary");
    expect(query.sql).toContain("server_recovery_canary");
    expect(query.sql).toContain("probe_tool = 'server_recovery_canary'");
    expect(query.sql).toContain('state_fingerprint = ?');
    expect(query.sql).toContain('trajectory_updated_at = ?');
    expect(query.sql).not.toContain("probe_tool = 'get_constitutional_state'");
    expect(query.sql).toContain('RETURNING id');
    expect(query.args).toContain(snapshot.trajectoryUpdatedAt);
    expect(query.args).toContain('server-recovery-canary-test');
  });

  it('does not issue server evidence when any predicate term fails', async () => {
    await recordRecoveryCanaryEvidence({
      ...snapshot, actorId: 'server:recovery-canary', status: 'passed',
      stateFingerprint: recoverySnapshotFingerprint(snapshot), receiptId: 'server-recovery-canary-denied',
      probeTool: 'server_recovery_canary', velocity: 0, recoveryState: 'QUARANTINED',
      C: 0.04, R: 0.48, S: 0.48,
    });
    expect(getZTrajMock).not.toHaveBeenCalled();
    expect(dbExecute).not.toHaveBeenCalled();
  });

  it('rejects a stale server snapshot when canonical storage changed before issuance', async () => {
    getZTrajMock.mockResolvedValueOnce({
      session_id: snapshot.sessionId, velocity: 0, n_stable: 3, drift_dir: 'stable',
      sigma_viol: 0, last_m: 1 / 3, last_c: 0.32, last_r: snapshot.R, last_s: 1 / 3,
      z_c: 1 / 3, z_r: 1 / 3, z_s: 1 / 3, attack_pressure: 0,
      updated_at: snapshot.trajectoryUpdatedAt,
    });
    await recordRecoveryCanaryEvidence({
      ...snapshot, actorId: 'server:recovery-canary', status: 'passed',
      stateFingerprint: recoverySnapshotFingerprint(snapshot), receiptId: 'server-recovery-canary-stale',
      probeTool: 'server_recovery_canary', velocity: 0, recoveryState: 'VERIFIED',
    });
    expect(dbExecute).not.toHaveBeenCalled();
  });

  it('uses the latest exact-snapshot outcome and fails closed on missing or unavailable evidence', async () => {
    const stateFingerprint = recoverySnapshotFingerprint(snapshot);
    dbExecute.mockResolvedValueOnce({ rows: [] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, stateFingerprint)).resolves.toEqual({
      passed: false, receiptId: null, status: null, evidenceExists: false,
    });

    dbExecute.mockResolvedValueOnce({ rows: [{ canary_status: 'passed', receipt_id: 'receipt-pass', issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() }] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, stateFingerprint, { stateVersion: snapshot.policyVersion, stateFingerprint, M: 1 / 3, sigmaViol: 0, nStable: 3, velocity: 0 })).resolves.toEqual({
      passed: true, receiptId: 'receipt-pass', status: 'passed', evidenceExists: true,
    });

    dbExecute.mockResolvedValueOnce({ rows: [{ canary_status: 'passed', receipt_id: 'future-receipt', issued_at: new Date(Date.now() + 60_000).toISOString(), expires_at: new Date(Date.now() + 120_000).toISOString() }] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, stateFingerprint, { stateVersion: snapshot.policyVersion, stateFingerprint, M: 1 / 3, sigmaViol: 0, nStable: 3, velocity: 0 })).resolves.toEqual({
      passed: false, receiptId: null, status: null, evidenceExists: true,
    });

    dbExecute.mockResolvedValueOnce({ rows: [{ canary_status: 'failed', receipt_id: 'receipt-fail', issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() }] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, stateFingerprint, { stateVersion: snapshot.policyVersion, stateFingerprint, M: 1 / 3, sigmaViol: 0, nStable: 3, velocity: 0 })).resolves.toEqual({
      passed: false, receiptId: null, status: 'failed', evidenceExists: true,
    });

    dbExecute.mockRejectedValueOnce(new Error('evidence store unavailable'));
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, stateFingerprint, { stateVersion: snapshot.policyVersion, stateFingerprint, M: 1 / 3, sigmaViol: 0, nStable: 3, velocity: 0 })).resolves.toEqual({
      passed: false, receiptId: null, status: null, evidenceExists: false,
    });
  });

describe('health-band recovery canary validity', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('CANARY_MODE', 'invariant'); });

  const liveRow = (overrides: Record<string, unknown> = {}) => ({
    canary_status: 'passed', receipt_id: 'bounded-canary-receipt',
    state_fingerprint: 'a'.repeat(64), state_version: 'canonical-v1', m_value: 0.16, n_stable: 3, sigma_viol: 0,
    recovery_state: 'VERIFIED', issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(), writes: 4,
    ...overrides,
  });
  const current = { stateVersion: 'canonical-v1', stateFingerprint: 'a'.repeat(64), M: 0.16, sigmaViol: 0, nStable: 3, velocity: 0 };

  it('remains valid across read-only calls while the current state remains in band', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    for (let i = 0; i < 5; i += 1) {
      await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), current))
        .resolves.toMatchObject({ passed: true, receiptId: 'bounded-canary-receipt' });
    }
  });

  it('accepts a changed fingerprint when the current state remains in band', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'b'.repeat(64), current))
      .resolves.toMatchObject({ passed: true, receiptId: 'bounded-canary-receipt' });
  });

  it('rejects the mocked write-count limit result (SQL integration coverage is separate)', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow({ writes: 50 })] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), current))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('expires after the time window', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow({ issued_at: '2020-01-01T00:00:00.000Z', expires_at: '2020-01-01T01:00:00.000Z' })] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'ignored', current))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('rejects future-dated invariant evidence', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow({
      issued_at: new Date(Date.now() + 60_000).toISOString(),
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    })] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), current))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('refuses a canary when velocity is above the recovery stability threshold', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, velocity: 0.021 }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('accepts a canary when velocity is below the recovery stability threshold', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, velocity: 0.019 }))
      .resolves.toMatchObject({ passed: true, receiptId: 'bounded-canary-receipt' });
  });

  it('accepts M exactly equal to TAU_RECOVERY', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, M: 0.15 }))
      .resolves.toMatchObject({ passed: true, receiptId: 'bounded-canary-receipt' });
  });

  it('rejects M just below TAU_RECOVERY', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, M: 0.15 - Number.EPSILON }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('rejects velocity exactly equal to RECOVERY_STABILITY_THRESHOLD', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, velocity: 0.02 }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('requires exactly zero canonical sigma and rejects every positive residual', async () => {
    for (const sigmaViol of [Number.MIN_VALUE, 1e-12, 0.001, 0.249, 0.25]) {
      dbExecute.mockResolvedValue({ rows: [liveRow()] });
      await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, sigmaViol }))
        .resolves.toMatchObject({ passed: false, receiptId: null });
    }
    for (const M of [Number.NaN, Number.POSITIVE_INFINITY]) {
      dbExecute.mockResolvedValue({ rows: [liveRow()] });
      await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, M }))
        .resolves.toMatchObject({ passed: false, receiptId: null });
    }
    for (const nStable of [Number.NaN, Number.POSITIVE_INFINITY]) {
      dbExecute.mockResolvedValue({ rows: [liveRow()] });
      await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, nStable }))
        .resolves.toMatchObject({ passed: false, receiptId: null });
    }
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, sigmaViol: 0 }))
      .resolves.toMatchObject({ passed: true, receiptId: 'bounded-canary-receipt' });
  });

  it('rejects evidence at the exact expiry instant', async () => {
    const now = new Date('2026-10-10T01:00:00.000Z');
    vi.setSystemTime(now);
    dbExecute.mockResolvedValue({ rows: [liveRow({
      issued_at: '2026-10-10T00:00:00.000Z',
      expires_at: now.toISOString(),
    })] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), current))
      .resolves.toMatchObject({ passed: false, receiptId: null });
    vi.useRealTimers();
  });

  it('rejects a non-finite velocity', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, velocity: Number.NaN }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('rejects n_stable below N_MIN', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, nStable: 2 }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('rejects a policy-version change', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, stateVersion: 'canonical-v2' }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('binds evidence lookup to the requested session', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await readRecoveryCanaryEvidence('different-session', 'a'.repeat(64), current);
    expect((dbExecute.mock.calls[0][0] as { args: unknown[] }).args).toContain('different-session');
  });

  it('does not revive a canary after a breach when metrics recover into the band', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow({ canary_status: 'invalidated', invalidated_at: '2026-10-10T00:30:00.000Z' })] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), current))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('invalidates a canary with an atomic passed-to-invalidated conditional update', async () => {
    dbExecute.mockResolvedValue({ rowsAffected: 1 });
    await expect(invalidateRecoveryCanaryIfPassed('canary-id-1', 'M fell below TAU_RECOVERY'))
      .resolves.toBe(true);
    const query = dbExecute.mock.calls[0][0] as { sql: string; args: unknown[] };
    expect(query.sql).toMatch(/UPDATE recovery_canary_evidence/i);
    expect(query.sql).toMatch(/canary_status\s*=\s*'passed'/i);
    expect(query.sql).toMatch(/WHERE[^;]*id\s*=\s*\?/is);
    expect(query.args).toEqual(['M fell below TAU_RECOVERY', 'canary-id-1']);
  });

  it('allows only one of two parallel breach invalidations to win the conditional update', async () => {
    dbExecute
      .mockResolvedValueOnce({ rowsAffected: 1 })
      .mockResolvedValueOnce({ rowsAffected: 0 });
    const results = await Promise.all([
      invalidateRecoveryCanaryIfPassed('canary-id-1', 'sigma_viol became positive'),
      invalidateRecoveryCanaryIfPassed('canary-id-1', 'velocity reached threshold'),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(dbExecute).toHaveBeenCalledTimes(2);
  });

  it('refuses a write when M falls below the constitutional recovery threshold', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, M: 0.149 }))
      .resolves.toMatchObject({ passed: false, receiptId: null });
  });

  it('refuses a canary when state version changes or canonical sigma is positive', async () => {
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, stateVersion: 'canonical-v2' }))
      .resolves.toMatchObject({ passed: false });
    dbExecute.mockResolvedValue({ rows: [liveRow()] });
    await expect(readRecoveryCanaryEvidence(snapshot.sessionId, 'a'.repeat(64), { ...current, sigmaViol: 0.3 }))
      .resolves.toMatchObject({ passed: false });
  });
});
});
