/**
 * Bounded path for a stable VERIFIED session whose M is still in the ALERT
 * band (TAU_RECOVERY <= M < OPTIMAL). This never grants write authority.
 */

import { CONSTITUTION } from '../constitution';
import {
  TARGET_MARGIN,
  calculateZAwareGovernorG,
  projectToSimplex,
} from '../aureonics_core';
import { MAX_ALERT_BALANCE_STEP, trajectoryMargin, type TrajectoryCRS } from '../canonical_trajectory';
import { sigmaWithinBound } from './sigma_decay';
import { RECOVERY_STABILITY_THRESHOLD } from './recovery_state';

export interface AlertBalanceEligibilityInput {
  M: number;
  nStable: number;
  sigmaViol: number;
  velocity: number;
  canaryPassed: boolean;
  attackPressure: number;
  recentDenialCount: number;
}

export function alertBalanceRecoveryEligible(
  input: AlertBalanceEligibilityInput,
): { eligible: boolean; reason: string } {
  if (!Number.isFinite(input.M) || input.M < CONSTITUTION.TAU_RECOVERY) {
    return { eligible: false, reason: 'M is below the recovery threshold; the existing correction path applies.' };
  }
  if (input.M >= CONSTITUTION.OPTIMAL_M_THRESHOLD) {
    return { eligible: false, reason: 'M is already in the OPTIMAL band.' };
  }
  if (input.canaryPassed !== true) {
    return { eligible: false, reason: 'Exact-snapshot canary evidence is not current.' };
  }
  if (!Number.isFinite(input.nStable) || input.nStable < CONSTITUTION.N_MIN) {
    return { eligible: false, reason: `n_stable ${String(input.nStable)} is below N_MIN ${CONSTITUTION.N_MIN}.` };
  }
  if (!sigmaWithinBound(input.sigmaViol)) {
    return { eligible: false, reason: 'Canonical sigma_viol must equal exactly 0.' };
  }
  if (!Number.isFinite(input.velocity) || input.velocity >= RECOVERY_STABILITY_THRESHOLD) {
    return { eligible: false, reason: 'Canonical velocity is not stable.' };
  }
  if (!Number.isFinite(input.attackPressure) || input.attackPressure > 0) {
    return { eligible: false, reason: 'Attack pressure is present; balance recovery is withheld.' };
  }
  if (!Number.isFinite(input.recentDenialCount) || input.recentDenialCount > 0) {
    return { eligible: false, reason: 'A recent denial is on record; balance recovery is withheld.' };
  }
  return { eligible: true, reason: 'Stable VERIFIED session is eligible for a bounded ALERT-band balance step.' };
}

export function computeAlertBalanceStep(
  state: TrajectoryCRS,
  z: TrajectoryCRS,
): TrajectoryCRS | null {
  const currentM = trajectoryMargin(state);
  if (currentM < CONSTITUTION.TAU_RECOVERY || currentM >= CONSTITUTION.OPTIMAL_M_THRESHOLD) {
    return null;
  }

  const x: [number, number, number] = [state.c, state.r, state.s];
  const weights: [number, number, number] = [z.c, z.r, z.s];
  const margin = currentM - CONSTITUTION.TAU_FLOOR;
  const scalar = Math.min(Math.max(0, TARGET_MARGIN - margin), MAX_ALERT_BALANCE_STEP);
  const G = calculateZAwareGovernorG(x, weights);
  let delta: [number, number, number] = [G[0] * scalar, G[1] * scalar, G[2] * scalar];
  const correctionNorm = Math.hypot(delta[0], delta[1], delta[2]);
  if (correctionNorm > MAX_ALERT_BALANCE_STEP) {
    const k = MAX_ALERT_BALANCE_STEP / correctionNorm;
    delta = [delta[0] * k, delta[1] * k, delta[2] * k];
  }
  if (correctionNorm === 0) return null;

  const next = projectToSimplex(
    [x[0] + delta[0], x[1] + delta[1], x[2] + delta[2]],
    CONSTITUTION.TAU_FLOOR,
  );
  const nextState = { c: next[0], r: next[1], s: next[2] };
  if (trajectoryMargin(nextState) + 1e-12 < currentM) return null;
  return nextState;
}

export function recoveryStateMeaning(recoveryState: string, healthBand: string, M: number): string {
  if (recoveryState === 'VERIFIED') {
    return `VERIFIED means stability evidence is current while M=${M.toFixed(3)} remains in the ALERT band (0.15 <= M < 0.25). Ordinary writes still need VERIFIED/NORMAL plus approval; consequential capabilities still require NORMAL (M >= 0.25).`;
  }
  if (recoveryState === 'NORMAL') {
    return 'NORMAL means stability evidence is current and M is at least 0.25.';
  }
  if (healthBand === 'ALERT' && recoveryState === 'RESTORING') {
    return 'ALERT with RESTORING means M is at least 0.15 but stability evidence is not yet complete.';
  }
  return `${recoveryState} / ${healthBand}`;
}
