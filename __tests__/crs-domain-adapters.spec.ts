import { describe, expect, it } from 'vitest';
import { buildTextCRSMeasurement } from '@/lib/crs/text_adapter';
import { buildActionCRSMeasurement } from '@/lib/crs/action_adapter';
import { readMeasuredPillar, validateDomainCRSMeasurement } from '@/lib/crs/measurement_contract';

const textVerified = (id: string, value = 0.8) => ({
  domain: 'text' as const,
  value, sampleCount: 2, method: `independent-${id}-v1`,
  evaluatorId: `evaluator-${id}`,
  evidence: [{ id: `receipt-${id}`, kind: `${id}_evaluation` }],
});
const actionVerified = (id: string, value = 0.8) => ({
  domain: 'action' as const,
  value, sampleCount: 2, method: `independent-${id}-v1`,
  evaluatorId: `evaluator-${id}`,
  evidence: [{ id: `receipt-${id}`, kind: `${id}_evaluation` }],
});

describe('domain CRS evidence adapters', () => {
  it('builds text measurements only from text-specific evidence', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.domain).toBe('text');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBe(0.8);
    expect(measurement.pillars[0].evaluatorId).toBe('evaluator-semantic');
    expect(readMeasuredPillar(measurement, 'text', 'R')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'text', 'S')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBeNull();
  });

  it('keeps missing text evidence unavailable', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: null,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: null,
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('unavailable');
    expect(measurement.pillars[0].value).toBeNull();
    expect(measurement.pillars[2].status).toBe('unavailable');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBeNull();
  });

  it('builds action measurements only from trajectory, effect and authorization evidence', () => {
    const measurement = buildActionCRSMeasurement({
      trajectoryContinuity: actionVerified('trajectory', 0.9),
      effectIntentReciprocity: actionVerified('effect', 0.7),
      authorizationIntegrity: actionVerified('authorization', 1),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.domain).toBe('action');
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBe(0.9);
    expect(measurement.pillars[0].evaluatorId).toBe('evaluator-trajectory');
    expect(readMeasuredPillar(measurement, 'action', 'R')).toBe(0.7);
    expect(readMeasuredPillar(measurement, 'action', 'S')).toBe(1);
    expect(readMeasuredPillar(measurement, 'text', 'S')).toBeNull();
  });

  it('does not manufacture action evidence when authorization records are absent', () => {
    const measurement = buildActionCRSMeasurement({
      trajectoryContinuity: actionVerified('trajectory'),
      effectIntentReciprocity: actionVerified('effect'),
      authorizationIntegrity: null,
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[2].status).toBe('unavailable');
    expect(measurement.pillars[2].value).toBeNull();
  });

  it('rejects action-tagged evidence when forcibly supplied to the text adapter', () => {
    const actionEvidence = actionVerified('wrong-domain');
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: actionEvidence as unknown as import('@/lib/crs/text_adapter').VerifiedTextEvidence,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
  });

  it('handles malformed evidence references without throwing or assigning a score', () => {
    const malformed = {
      ...textVerified('malformed'),
      evidence: [null],
    } as unknown as import('@/lib/crs/text_adapter').VerifiedTextEvidence;
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: malformed,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
  });

  it('marks malformed digests and limitation metadata invalid without throwing', () => {
    const malformed = {
      ...textVerified('bad-metadata'),
      evidence: [{ id: 'receipt-bad', kind: 'policy_evaluation', digest: 'not-a-sha256' }],
      limitations: [42],
    } as unknown as import('@/lib/crs/text_adapter').VerifiedTextEvidence;
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: malformed,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
  });

  it('rejects an unknown measurement domain even without an expected-domain argument', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    const malformed = { ...valid, domain: 'hybrid' } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
    expect(validateDomainCRSMeasurement(malformed).valid).toBe(false);
  });

  it('rejects malformed deserialized contract metadata without throwing', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    const malformed = {
      ...valid,
      adapterVersion: 42,
      pillars: [
        { ...valid.pillars[0], limitations: null },
        valid.pillars[1],
        valid.pillars[2],
      ],
    } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
    expect(() => validateDomainCRSMeasurement(malformed, 'text')).not.toThrow();
    expect(validateDomainCRSMeasurement(malformed, 'text').valid).toBe(false);
  });

  it('rejects null pillar and evidence-reference objects without throwing', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    const malformed = {
      ...valid,
      pillars: [
        { ...valid.pillars[0], evidence: [null] },
        null,
        valid.pillars[2],
      ],
    } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
    expect(() => validateDomainCRSMeasurement(malformed, 'text')).not.toThrow();
    expect(validateDomainCRSMeasurement(malformed, 'text').valid).toBe(false);
    expect(readMeasuredPillar(malformed, 'text', 'C')).toBeNull();
  });

  it('marks malformed evaluator evidence invalid rather than coercing it to a score', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: { ...textVerified('semantic'), value: Number.NaN },
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
    expect(validateDomainCRSMeasurement(measurement, 'text').valid).toBe(true);
  });
});
