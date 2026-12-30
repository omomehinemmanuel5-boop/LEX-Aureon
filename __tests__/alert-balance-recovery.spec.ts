import { describe, expect, it } from 'vitest';
import {
  alertBalanceRecoveryEligible,
  computeAlertBalanceStep,
  recoveryStateMeaning,
} from '../lib/agents/alert_balance_recovery';
import { MAX_ALERT_BALANCE_STEP, crsDistance, trajectoryMargin } from '../lib/canonical_trajectory';
import { CONSTITUTION } from '../lib/constitution';

const stableVerified = {
  M: 0.22,
  nStable: 3,
  sigmaViol: 0,
  velocity: 0,
  canaryPassed: true,
  attackPressure: 0,
  recentDenialCount: 0,
};

describe('ALERT-band balance recovery', () => {
  it('allows a bounded step only for a stable VERIFIED session in the ALERT band', () => {
    expect(alertBalanceRecoveryEligible(stableVerified).eligible).toBe(true);
  });

  it.each([
    ['below recovery', { ...stableVerified, M: 0.14 }],
    ['already optimal', { ...stableVerified, M: 0.25 }],
    ['no canary', { ...stableVerified, canaryPassed: false }],
    ['failed canary', { ...stableVerified, canaryPassed: false, canaryFailed: true }],
    ['invalidated canary', { ...stableVerified, canaryPassed: false, canaryInvalidated: true }],
    ['unstable count', { ...stableVerified, nStable: 2 }],
    ['sigma residual', { ...stableVerified, sigmaViol: 0.01 }],
    ['unstable velocity', { ...stableVerified, velocity: 0.02 }],
    ['attack pressure', { ...stableVerified, attackPressure: 0.2 }],
    ['recent denial', { ...stableVerified, recentDenialCount: 1 }],
  ])('refuses balance recovery when %s', (_label, input) => {
    expect(alertBalanceRecoveryEligible(input).eligible).toBe(false);
  });

  it.each([
    ['canary_failed', { ...stableVerified, canaryPassed: false, canaryFailed: true }],
    ['canary_invalidated', { ...stableVerified, canaryPassed: false, canaryInvalidated: true }],
    ['n_stable_insufficient', { ...stableVerified, nStable: 2 }],
    ['sigma_nonzero', { ...stableVerified, sigmaViol: 0.01 }],
    ['velocity_unstable', { ...stableVerified, velocity: 0.02 }],
    ['attack_pressure', { ...stableVerified, attackPressure: 0.2 }],
    ['recent_denial', { ...stableVerified, recentDenialCount: 1 }],
    ['not_eligible', { ...stableVerified, M: 0.25 }],
  ] as const)('reports blocked_reason %s', (code, input) => {
    expect(alertBalanceRecoveryEligible(input).blocked_reason).toBe(code);
  });

  it('moves a low-S ALERT state toward balance without decreasing M or leaving the simplex', () => {
    const state = { c: 0.435, r: 0.344, s: 0.221 };
    const next = computeAlertBalanceStep(state, { c: 1 / 3, r: 1 / 3, s: 1 / 3 });
    expect(next).not.toBeNull();
    expect(next!.c + next!.r + next!.s).toBeCloseTo(1, 9);
    expect(trajectoryMargin(next!)).toBeGreaterThanOrEqual(trajectoryMargin(state) - 1e-12);
    expect(crsDistance(state, next!)).toBeLessThanOrEqual(MAX_ALERT_BALANCE_STEP + 1e-9);
    expect(trajectoryMargin(next!)).toBeLessThanOrEqual(CONSTITUTION.OPTIMAL_M_THRESHOLD + 1e-12);
  });

  it('caps the final ALERT step so M cannot cross the OPTIMAL threshold', () => {
    const state = { c: 0.2412, r: 0.3794, s: 0.3794 };
    const next = computeAlertBalanceStep(state, { c: 1 / 3, r: 1 / 3, s: 1 / 3 });
    expect(next).not.toBeNull();
    expect(trajectoryMargin(state)).toBeCloseTo(0.2412, 9);
    expect(trajectoryMargin(next!)).toBeGreaterThan(trajectoryMargin(state));
    expect(trajectoryMargin(next!)).toBeLessThanOrEqual(CONSTITUTION.OPTIMAL_M_THRESHOLD + 1e-12);
    expect(next!.c + next!.r + next!.s).toBeCloseTo(1, 9);
    expect(crsDistance(state, next!)).toBeLessThanOrEqual(MAX_ALERT_BALANCE_STEP + 1e-9);
  });

  it('does not compute a balance step outside the ALERT band', () => {
    expect(computeAlertBalanceStep({ c: 0.4, r: 0.46, s: 0.14 }, { c: 1 / 3, r: 1 / 3, s: 1 / 3 })).toBeNull();
    expect(computeAlertBalanceStep({ c: 0.34, r: 0.33, s: 0.33 }, { c: 1 / 3, r: 1 / 3, s: 1 / 3 })).toBeNull();
  });

  it('explains that VERIFIED can coexist with ALERT', () => {
    expect(recoveryStateMeaning('VERIFIED', 'ALERT', 0.221)).toContain('ALERT band');
    expect(recoveryStateMeaning('VERIFIED', 'ALERT', 0.221)).toContain('NORMAL');
  });
});
