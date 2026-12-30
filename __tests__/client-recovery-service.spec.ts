import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readCanonicalGovernanceState, advanceRecoveryPlane, getZTraj, readRecentDenialCount } = vi.hoisted(() => ({
  readCanonicalGovernanceState: vi.fn(),
  advanceRecoveryPlane: vi.fn(),
  getZTraj: vi.fn(),
  readRecentDenialCount: vi.fn(),
}));

vi.mock('../lib/agents/canonical_governance_state', () => ({ readCanonicalGovernanceState }));
vi.mock('../lib/agents/recovery_runtime', () => ({ advanceRecoveryPlane, readRecentDenialCount }));
vi.mock('../lib/kv', () => ({ getZTraj }));

import { requestClientRecoveryPulse } from '../lib/agents/client_recovery_service';

function canonical(M: number, overrides: Record<string, unknown> = {}) {
  return {
    available: true,
    state: {
      sessionId: 'owner:session',
      actorId: 'recovery-service',
      C: M, R: 0.4, S: 0.4, M,
      trajectoryAvailable: true,
      recoveryState: M < 0.15 ? 'RECOVERING' : 'NORMAL',
      nStable: 0,
      velocity: 0,
      sigmaViol: 0,
      canaryPassed: false,
      ...overrides,
    },
  };
}

describe('client recovery service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readCanonicalGovernanceState.mockResolvedValue(canonical(0.2));
    getZTraj.mockResolvedValue({ attack_pressure: 0 });
    readRecentDenialCount.mockResolvedValue(0);
    advanceRecoveryPlane.mockResolvedValue({
      advanced: true, stabilized: false, state: 'RESTORING', M: 0.2,
      nStable: 0, velocity: 0.1, reason: 'Bounded correction applied.',
    });
  });

  it('attempts exactly one bounded pulse and never grants write authority', async () => {
    const result = await requestClientRecoveryPulse('owner:session');
    expect(advanceRecoveryPlane).toHaveBeenCalledTimes(1);
    expect(advanceRecoveryPlane).toHaveBeenCalledWith('owner:session');
    expect(readCanonicalGovernanceState).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 'ADVANCED', grants_write_authority: false, M: 0.2 });
  });

  it('refuses to mutate below the constitutional quarantine floor', async () => {
    readCanonicalGovernanceState.mockResolvedValueOnce(canonical(0.04));
    const result = await requestClientRecoveryPulse('owner:session');
    expect(result).toMatchObject({ status: 'BLOCKED', recovery_state: 'RECOVERING', grants_write_authority: false });
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
  });

  it('lets a canary-certified stable ALERT session reach the recovery controller', async () => {
    readCanonicalGovernanceState.mockResolvedValue(canonical(0.18, {
      recoveryState: 'VERIFIED',
      nStable: 3,
      canaryPassed: true,
    }));
    advanceRecoveryPlane.mockResolvedValue({
      advanced: true, stabilized: false, state: 'RESTORING', M: 0.186,
      nStable: 0, velocity: 0.01, reason: 'Bounded ALERT-band balance step applied after sustained stability.',
    });
    const result = await requestClientRecoveryPulse('owner:session');
    expect(advanceRecoveryPlane).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'ADVANCED', grants_write_authority: false });
  });

  it('preserves a canary-certified snapshot without issuing a recovery mutation', async () => {
    readCanonicalGovernanceState.mockResolvedValueOnce(canonical(0.3, {
      recoveryState: 'NORMAL',
      nStable: 3,
      canaryPassed: true,
    }));
    const result = await requestClientRecoveryPulse('owner:session');
    expect(result).toMatchObject({
      status: 'BLOCKED',
      canary_passed: true,
      blocked_reason: 'not_eligible',
      grants_write_authority: false,
    });
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
    expect(readCanonicalGovernanceState).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['attack_pressure', { attack_pressure: 0.2 }, 0, {}],
    ['recent_denial', { attack_pressure: 0 }, 1, {}],
    ['velocity_unstable', { attack_pressure: 0 }, 0, { velocity: 0.02 }],
    ['n_stable_insufficient', { attack_pressure: 0 }, 0, { nStable: 2 }],
    ['sigma_nonzero', { attack_pressure: 0 }, 0, { sigmaViol: 0.01 }],
  ] as const)('keeps the canary-certified BLOCKED path when %s is present', async (blockedReason, traj, denials, overrides) => {
    readCanonicalGovernanceState.mockResolvedValueOnce(canonical(0.18, {
      recoveryState: 'VERIFIED',
      nStable: 3,
      canaryPassed: true,
      canaryStatus: 'passed',
      ...overrides,
    }));
    getZTraj.mockResolvedValueOnce(traj);
    readRecentDenialCount.mockResolvedValueOnce(denials);
    const result = await requestClientRecoveryPulse('owner:session');
    expect(result).toMatchObject({
      status: 'BLOCKED',
      canary_passed: true,
      blocked_reason: blockedReason,
      grants_write_authority: false,
    });
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
  });

  it('blocks the ALERT step after a failed canary without calling the controller', async () => {
    readCanonicalGovernanceState.mockResolvedValueOnce(canonical(0.18, {
      recoveryState: 'RESTORING',
      nStable: 3,
      canaryPassed: false,
      canaryStatus: 'failed',
    }));
    const result = await requestClientRecoveryPulse('owner:session');
    expect(result).toMatchObject({
      status: 'BLOCKED',
      blocked_reason: 'canary_failed',
      grants_write_authority: false,
    });
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
  });

  it('blocks the ALERT step after an invalidated canary without calling the controller', async () => {
    readCanonicalGovernanceState.mockResolvedValueOnce(canonical(0.18, {
      recoveryState: 'RESTORING',
      nStable: 3,
      canaryPassed: false,
      canaryStatus: 'invalidated',
    }));
    const result = await requestClientRecoveryPulse('owner:session');
    expect(result).toMatchObject({
      status: 'BLOCKED',
      blocked_reason: 'canary_invalidated',
      grants_write_authority: false,
    });
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
  });

  it('fails closed when canonical trajectory state is unavailable', async () => {
    readCanonicalGovernanceState.mockResolvedValueOnce({
      available: false,
      reason: 'database unavailable',
      state: { trajectoryAvailable: false, M: 0 },
    });
    const result = await requestClientRecoveryPulse('owner:session');
    expect(result).toMatchObject({ status: 'UNAVAILABLE', grants_write_authority: false });
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
  });

  it('rejects a missing authenticated session without reading or mutating state', async () => {
    const result = await requestClientRecoveryPulse('');
    expect(result).toMatchObject({ status: 'BLOCKED', grants_write_authority: false });
    expect(readCanonicalGovernanceState).not.toHaveBeenCalled();
    expect(advanceRecoveryPlane).not.toHaveBeenCalled();
  });
});
