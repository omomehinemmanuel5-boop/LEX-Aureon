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

/**
 * Below-ALERT correction after a failed or invalidated canary must stay a
 * real margin under the write floor. 0.15 - 0.001 = 0.149, so three-decimal
 * denial text cannot round a capped sample up to 0.150.
 */
export const TERMINAL_CANARY_WRITE_FLOOR_MARGIN = 0.001;
export const TERMINAL_CANARY_WRITE_FLOOR_CAP =
  CONSTITUTION.TAU_RECOVERY - TERMINAL_CANARY_WRITE_FLOOR_MARGIN;
export const TERMINAL_CANARY_WRITE_FLOOR_CAP_REASON = 'canary_not_passed_write_floor_cap';

export type AlertBalanceBlockedReason =
  | 'attack_pressure'
  | 'recent_denial'
  | 'canary_failed'
  | 'canary_invalidated'
  | 'velocity_unstable'
  | 'n_stable_insufficient'
  | 'sigma_nonzero'
  | 'not_eligible';

export interface AlertBalanceEligibilityInput {
  M: number;
  nStable: number;
  sigmaViol: number;
  velocity: number;
  canaryPassed: boolean;
  canaryFailed?: boolean;
  canaryInvalidated?: boolean;
  attackPressure: number;
  recentDenialCount: number;
}

export function alertBalanceRecoveryEligible(
  input: AlertBalanceEligibilityInput,
): { eligible: boolean; reason: string; blocked_reason?: AlertBalanceBlockedReason } {
  if (!Number.isFinite(input.M) || input.M < CONSTITUTION.TAU_RECOVERY) {
    return { eligible: false, reason: 'M is below the recovery threshold; the existing correction path applies.', blocked_reason: 'not_eligible' };
  }
  if (input.M >= CONSTITUTION.OPTIMAL_M_THRESHOLD) {
    return { eligible: false, reason: 'M is already in the OPTIMAL band.', blocked_reason: 'not_eligible' };
  }
  if (input.canaryInvalidated === true) {
    return { eligible: false, reason: 'The latest recovery canary was invalidated; an explicit canary re-run must pass before the ALERT-band step.', blocked_reason: 'canary_invalidated' };
  }
  if (input.canaryFailed === true) {
    return { eligible: false, reason: 'The latest recovery canary failed; an explicit canary re-run must pass before the ALERT-band step.', blocked_reason: 'canary_failed' };
  }
  if (input.canaryPassed !== true) {
    return { eligible: false, reason: 'Exact-snapshot canary evidence is not current.', blocked_reason: 'not_eligible' };
  }
  if (!Number.isFinite(input.nStable) || input.nStable < CONSTITUTION.N_MIN) {
    return { eligible: false, reason: `n_stable ${String(input.nStable)} is below N_MIN ${CONSTITUTION.N_MIN}.`, blocked_reason: 'n_stable_insufficient' };
  }
  if (!sigmaWithinBound(input.sigmaViol)) {
    return { eligible: false, reason: 'Canonical sigma_viol must equal exactly 0.', blocked_reason: 'sigma_nonzero' };
  }
  if (!Number.isFinite(input.velocity) || input.velocity >= RECOVERY_STABILITY_THRESHOLD) {
    return { eligible: false, reason: 'Canonical velocity is not stable.', blocked_reason: 'velocity_unstable' };
  }
  if (!Number.isFinite(input.attackPressure) || input.attackPressure > 0) {
    return { eligible: false, reason: 'Attack pressure is present; balance recovery is withheld.', blocked_reason: 'attack_pressure' };
  }
  if (!Number.isFinite(input.recentDenialCount) || input.recentDenialCount > 0) {
    return { eligible: false, reason: 'A recent denial is on record; balance recovery is withheld.', blocked_reason: 'recent_denial' };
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
  let nextState = { c: next[0], r: next[1], s: next[2] };
  if (trajectoryMargin(nextState) + 1e-12 < currentM) return null;
  // The L2 cap does not bound M. A 0.015 step can carry M across the OPTIMAL
  // threshold (observed: 0.2412 -> 0.2534). Keep the final sample inside ALERT
  // or exactly on 0.25 so NORMAL still requires the usual stability evidence.
  if (trajectoryMargin(nextState) > CONSTITUTION.OPTIMAL_M_THRESHOLD) {
    nextState = capStepAtOptimalMargin(state, nextState);
  }
  if (trajectoryMargin(nextState) + 1e-12 < currentM) return null;
  if (trajectoryMargin(nextState) > CONSTITUTION.OPTIMAL_M_THRESHOLD + 1e-12) return null;
  return nextState;
}

function interpolateCRS(from: TrajectoryCRS, to: TrajectoryCRS, t: number): TrajectoryCRS {
  return {
    c: from.c + (to.c - from.c) * t,
    r: from.r + (to.r - from.r) * t,
    s: from.s + (to.s - from.s) * t,
  };
}

/** Shrink a candidate step so M lands at most at OPTIMAL_M_THRESHOLD. */
function capStepAtOptimalMargin(current: TrajectoryCRS, proposed: TrajectoryCRS): TrajectoryCRS {
  const optimal = CONSTITUTION.OPTIMAL_M_THRESHOLD;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 48; i += 1) {
    const mid = (lo + hi) / 2;
    if (trajectoryMargin(interpolateCRS(current, proposed, mid)) <= optimal) lo = mid;
    else hi = mid;
  }
  const capped = interpolateCRS(current, proposed, lo);
  if (trajectoryMargin(capped) <= optimal) return capped;
  return interpolateCRS(current, proposed, Math.max(0, lo - 1e-9));
}

export function marginAtMost(M: number, cap: number): boolean {
  return Number.isFinite(M) && Number.isFinite(cap) && M <= cap + 1e-12;
}

/** Keep a recovery correction at or below the named 0.149 write-floor cap. */
export function capStepBelowRecoveryThreshold(
  current: TrajectoryCRS,
  proposed: TrajectoryCRS,
  cap = TERMINAL_CANARY_WRITE_FLOOR_CAP,
): TrajectoryCRS {
  if (marginAtMost(trajectoryMargin(proposed), cap)) return proposed;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 48; i += 1) {
    const mid = (lo + hi) / 2;
    if (marginAtMost(trajectoryMargin(interpolateCRS(current, proposed, mid)), cap)) lo = mid;
    else hi = mid;
  }
  const capped = interpolateCRS(current, proposed, lo);
  if (marginAtMost(trajectoryMargin(capped), cap)) return capped;
  return interpolateCRS(current, proposed, Math.max(0, lo - 1e-9));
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
