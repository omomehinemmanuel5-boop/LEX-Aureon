import { describe, expect, it } from 'vitest';
import {
  CRS_MEASUREMENT_CONTRACT_VERSION,
  readMeasuredPillar,
  validateDomainCRSMeasurement,
  type DomainCRSMeasurement,
} from '@/lib/crs/measurement_contract';

const measured = (pillar: 'C' | 'R' | 'S', value: number) => ({
  pillar,
  status: 'measured' as const,
  value,
  sampleCount: 2,
  method: `test-${pillar}-v1`,
  evaluatorId: `evaluator-${pillar}-v1`,
  evidence: [{ id: `receipt-${pillar}`, kind: 'test_evidence' }],
  limitations: [],
});

const fixture = (domain: 'text' | 'action' = 'text'): DomainCRSMeasurement => ({
  contractVersion: CRS_MEASUREMENT_CONTRACT_VERSION,
  domain,
  adapterVersion: `${domain}-adapter-v1`,
  measuredAt: '2026-12-22T12:00:00.000Z',
  pillars: [measured('C', 0.8), measured('R', 0.7), measured('S', 0.9)],
});

describe('versioned domain CRS measurement contract', () => {
  it('accepts a complete evidence-backed measurement for its declared domain', () => {
    expect(validateDomainCRSMeasurement(fixture('text'), 'text')).toEqual({ valid: true, errors: [] });
    expect(validateDomainCRSMeasurement(fixture('action'), 'action')).toEqual({ valid: true, errors: [] });
  });

  it('rejects cross-domain measurements rather than allowing score contamination', () => {
    const result = validateDomainCRSMeasurement(fixture('action'), 'text');
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('measurement_domain_mismatch');
    expect(readMeasuredPillar(fixture('action'), 'text', 'C')).toBeNull();
  });

  it('does not turn missing evidence into a numeric score', () => {
    const value = fixture();
    value.pillars[1] = {
      pillar: 'R',
      status: 'unavailable',
      value: null,
      sampleCount: 0,
      method: 'text-reciprocity-v1',
      evidence: [],
      limitations: ['insufficient independent observations'],
    };
    expect(validateDomainCRSMeasurement(value, 'text').valid).toBe(true);
    expect(readMeasuredPillar(value, 'text', 'R')).toBeNull();
  });

  it('rejects measured values without evidence or with invalid ranges', () => {
    const noEvidence = fixture();
    noEvidence.pillars[0] = { ...measured('C', 0.8), evidence: [] };
    const outOfRange = fixture();
    outOfRange.pillars[2] = measured('S', 1.2);
    expect(validateDomainCRSMeasurement(noEvidence).errors).toContain('measured_evidence_missing_C');
    expect(validateDomainCRSMeasurement(outOfRange).errors).toContain('measured_value_out_of_range_S');
  });

  it('requires all three unique pillars and valid evidence digests', () => {
    const value = fixture();
    value.pillars[2] = {
      ...measured('R', 0.5),
      evidence: [{ id: 'receipt', kind: 'test', digest: 'not-a-sha256' }],
    };
    const result = validateDomainCRSMeasurement(value);
    expect(result.errors).toContain('duplicate_pillar_R');
    expect(result.errors).toContain('missing_pillar_S');
    expect(result.errors).toContain('evidence_digest_invalid_R');
  });
});
