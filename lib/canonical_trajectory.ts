/**
 * Canonical tool-observation trajectory.
 *
 * Text-governance z-weights (z_c/z_r/z_s) stay on the proven Banach update in
 * lib/kv.ts. This module only blends per-call tool CRS into the persisted
 * canonical sample that execution gates read.
 *
 * Safety invariant: after a tool observation the persisted gate M is never
 * higher than the latest observation M, and never higher than the M that
 * today's overwrite rule would have stored (the observation itself).
 */

import { CONSTITUTION, projectCRSToConstitutionalSimplex } from './constitution';

/** Same memory convention as the proven z-weight update. */
export const CANONICAL_TRAJECTORY_RHO = 0.85;

/**
 * ALERT-band balance step. Strictly below the 0.02 recovery-stability
 * velocity so one bounded pulse cannot by itself look like a large jump.
 */
export const MAX_ALERT_BALANCE_STEP = 0.015;

export const ALERT_BALANCE_DENIAL_WINDOW_MS = 15 * 60 * 1000;

export interface TrajectoryCRS {
  c: number;
  r: number;
  s: number;
}

export function trajectoryMargin(crs: TrajectoryCRS): number {
  return Math.min(crs.c, crs.r, crs.s);
}

export function crsDistance(a: TrajectoryCRS, b: TrajectoryCRS): number {
  return Math.sqrt((a.c - b.c) ** 2 + (a.r - b.r) ** 2 + (a.s - b.s) ** 2);
}

export function projectTrajectoryCRS(crs: TrajectoryCRS): TrajectoryCRS {
  const sum = crs.c + crs.r + crs.s;
  if (
    [crs.c, crs.r, crs.s].every(Number.isFinite)
    && Math.abs(sum - CONSTITUTION.SIMPLEX_SUM) <= 1e-12
    && Math.min(crs.c, crs.r, crs.s) >= CONSTITUTION.TAU_FLOOR
  ) {
    return { c: crs.c, r: crs.r, s: crs.s };
  }
  return projectCRSToConstitutionalSimplex(crs.c, crs.r, crs.s, CONSTITUTION.TAU_FLOOR);
}

export function emaTrajectory(
  previous: TrajectoryCRS,
  observation: TrajectoryCRS,
  rho = CANONICAL_TRAJECTORY_RHO,
): TrajectoryCRS {
  return projectTrajectoryCRS({
    c: rho * previous.c + (1 - rho) * observation.c,
    r: rho * previous.r + (1 - rho) * observation.r,
    s: rho * previous.s + (1 - rho) * observation.s,
  });
}

/**
 * Conservative gate sample: drop immediately to a worse observation, and
 * rise only along the EMA when the observation is healthier.
 */
export function conservativeGateCRS(
  smoothed: TrajectoryCRS,
  observation: TrajectoryCRS,
): TrajectoryCRS {
  return trajectoryMargin(observation) <= trajectoryMargin(smoothed)
    ? observation
    : smoothed;
}

export interface SmoothedObservationResult {
  observation: TrajectoryCRS;
  smoothed: TrajectoryCRS;
  gate: TrajectoryCRS;
  velocity: number;
}

export function applySmoothedToolObservation(input: {
  previousSmoothed: TrajectoryCRS;
  previousObservation: TrajectoryCRS;
  measured: TrajectoryCRS;
}): SmoothedObservationResult {
  const observation = projectTrajectoryCRS(input.measured);
  const smoothed = emaTrajectory(input.previousSmoothed, observation);
  const gate = conservativeGateCRS(smoothed, observation);
  return {
    observation,
    smoothed,
    gate,
    velocity: crsDistance(observation, input.previousObservation),
  };
}

export function overwriteObservationResult(
  previousGate: TrajectoryCRS,
  measured: TrajectoryCRS,
): SmoothedObservationResult {
  const observation = {
    c: measured.c,
    r: measured.r,
    s: measured.s,
  };
  return {
    observation,
    smoothed: observation,
    gate: observation,
    velocity: crsDistance(observation, previousGate),
  };
}

export function readStoredCRS(
  row: Record<string, unknown>,
  prefix: 'smooth' | 'obs',
  fallback: TrajectoryCRS,
): TrajectoryCRS {
  const c = row[`${prefix}_c`];
  const r = row[`${prefix}_r`];
  const s = row[`${prefix}_s`];
  if ([c, r, s].every(value => typeof value === 'number' && Number.isFinite(value))) {
    return { c: c as number, r: r as number, s: s as number };
  }
  return fallback;
}
