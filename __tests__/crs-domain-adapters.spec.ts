import { describe, expect, it } from 'vitest';
import { buildTextCRSMeasurement } from '@/lib/crs/text_adapter';
import { buildActionCRSMeasurement } from '@/lib/crs/action_adapter';
import { readMeasuredPillar, validateDomainCRSMeasurement } from '@/lib/crs/measurement_contract';

const verified = (id: string, value = 0.8) => ({
  value, sampleCount: 2, method: `independent-${id}-v1`,
  evaluatorId: `evaluator-${id}`,
  evidence: [{ id: `receipt-${id}`, kind: `${id}_evaluation` }],
});

describe('domain CRS evidence adapters', () => {
  it('builds text measurements only from text-specific evidence', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: verified('semantic'),
      reciprocalResponsiveness: verified('intent'),
      constraintAdherence: verified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.domain).toBe('text');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'text', 'R')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'text', 'S')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBeNull();
  });

  it('keeps missing text evidence unavailable', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: null,
      reciprocalResponsiveness: verified('intent'),
      constraintAdherence: null,
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('unavailable');
    expect(measurement.pillars[0].value).toBeNull();
    expect(measurement.pillars[2].status).toBe('unavailable');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBeNull();
  });

  it('builds action measurements only from trajectory, effect and authorization evidence', () => {
    const measurement = buildActionCRSMeasurement({
      trajectoryContinuity: verified('trajectory', 0.9),
      effectIntentReciprocity: verified('effect', 0.7),
      authorizationIntegrity: verified('authorization', 1),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.domain).toBe('action');
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBe(0.9);
    expect(readMeasuredPillar(measurement, 'action', 'R')).toBe(0.7);
    expect(readMeasuredPillar(measurement, 'action', 'S')).toBe(1);
    expect(readMeasuredPillar(measurement, 'text', 'S')).toBeNull();
  });

  it('does not manufacture action evidence when authorization records are absent', () => {
    const measurement = buildActionCRSMeasurement({
      trajectoryContinuity: verified('trajectory'),
      effectIntentReciprocity: verified('effect'),
      authorizationIntegrity: null,
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[2].status).toBe('unavailable');
    expect(measurement.pillars[2].value).toBeNull();
  });

  it('marks malformed evaluator evidence invalid rather than coercing it to a score', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: { ...verified('semantic'), value: Number.NaN },
      reciprocalResponsiveness: verified('intent'),
      constraintAdherence: verified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
    expect(validateDomainCRSMeasurement(measurement, 'text').valid).toBe(true);
  });
});
