import { describe, expect, it } from 'vitest';
import {
  CANONICAL_TRAJECTORY_RHO,
  applySmoothedToolObservation,
  conservativeGateCRS,
  emaTrajectory,
  trajectoryMargin,
} from '../lib/canonical_trajectory';
import { CONSTITUTION } from '../lib/constitution';
import { recoveryCapabilityAllowed } from '../lib/agents/recovery_state';

function randomSimplex(): { c: number; r: number; s: number } {
  const floor = CONSTITUTION.TAU_FLOOR;
  const raw = [Math.random(), Math.random(), Math.random()].map(v => v + 0.05);
  const total = raw[0] + raw[1] + raw[2];
  const scaled = raw.map(v => floor + (v / total) * (1 - 3 * floor));
  return { c: scaled[0], r: scaled[1], s: scaled[2] };
}

describe('canonical tool-observation trajectory', () => {
  it('uses the proven rho=0.85 memory convention', () => {
    expect(CANONICAL_TRAJECTORY_RHO).toBe(0.85);
  });

  it('never lets a smoothed observation raise gate M above the latest observation', () => {
    for (let i = 0; i < 200; i += 1) {
      const previous = randomSimplex();
      const measured = randomSimplex();
      const result = applySmoothedToolObservation({
        previousSmoothed: previous,
        previousObservation: previous,
        measured,
      });
      expect(result.gate.c + result.gate.r + result.gate.s).toBeCloseTo(1, 9);
      expect(Math.min(result.gate.c, result.gate.r, result.gate.s)).toBeGreaterThanOrEqual(CONSTITUTION.TAU_FLOOR - 1e-12);
      expect(trajectoryMargin(result.gate)).toBeLessThanOrEqual(trajectoryMargin(result.observation) + 1e-12);
      expect(trajectoryMargin(result.gate)).toBeLessThanOrEqual(
        Math.max(trajectoryMargin(previous), trajectoryMargin(result.observation)) + 1e-12,
      );
    }
  });

  it('drops immediately to a worse observation, matching the previous overwrite M', () => {
    const previous = { c: 0.40, r: 0.35, s: 0.25 };
    const measured = { c: 0.42, r: 0.36, s: 0.22 };
    const result = applySmoothedToolObservation({
      previousSmoothed: previous,
      previousObservation: previous,
      measured,
    });
    expect(trajectoryMargin(result.observation)).toBeLessThan(trajectoryMargin(previous));
    expect(result.gate).toEqual(result.observation);
    expect(trajectoryMargin(result.gate)).toBeCloseTo(trajectoryMargin(measured), 12);
  });

  it('rises only along the EMA when the observation is healthier than the previous gate', () => {
    const previous = { c: 0.42, r: 0.36, s: 0.22 };
    const measured = { c: 0.36, r: 0.34, s: 0.30 };
    const result = applySmoothedToolObservation({
      previousSmoothed: previous,
      previousObservation: previous,
      measured,
    });
    expect(trajectoryMargin(result.observation)).toBeGreaterThan(trajectoryMargin(previous));
    expect(result.gate).toEqual(result.smoothed);
    expect(trajectoryMargin(result.gate)).toBeLessThan(trajectoryMargin(measured));
    expect(trajectoryMargin(result.gate)).toBeGreaterThan(trajectoryMargin(previous) - 1e-12);
  });

  it('never makes a write gate more permissive than the overwrite rule for the same observation', () => {
    const evidence = { nStable: 3, sigmaViol: 0, canaryPassed: true, velocity: 0 };
    for (let i = 0; i < 100; i += 1) {
      const previous = randomSimplex();
      const measured = randomSimplex();
      const smoothed = applySmoothedToolObservation({
        previousSmoothed: previous,
        previousObservation: previous,
        measured,
      });
      const overwriteM = trajectoryMargin(measured);
      const gateM = trajectoryMargin(smoothed.gate);
      const overwriteWrite = recoveryCapabilityAllowed(overwriteM, 'write', evidence);
      const smoothedWrite = recoveryCapabilityAllowed(gateM, 'write', evidence);
      if (smoothedWrite.allowed) {
        expect(overwriteWrite.allowed).toBe(true);
      }
      const overwriteDestructive = recoveryCapabilityAllowed(overwriteM, 'destructive', evidence);
      const smoothedDestructive = recoveryCapabilityAllowed(gateM, 'destructive', evidence);
      if (smoothedDestructive.allowed) {
        expect(overwriteDestructive.allowed).toBe(true);
      }
    }
  });

  it('keeps EMA on the simplex', () => {
    const next = emaTrajectory({ c: 0.5, r: 0.3, s: 0.2 }, { c: 0.2, r: 0.3, s: 0.5 });
    expect(next.c + next.r + next.s).toBeCloseTo(1, 9);
    const gate = conservativeGateCRS(next, { c: 0.2, r: 0.3, s: 0.5 });
    expect(trajectoryMargin(gate)).toBeLessThanOrEqual(trajectoryMargin({ c: 0.2, r: 0.3, s: 0.5 }) + 1e-12);
  });
});
