import {
  CRS_MEASUREMENT_CONTRACT_VERSION,
  validateDomainCRSMeasurement,
  type CRSEvidenceReference,
  type DomainCRSMeasurement,
  type PillarMeasurement,
} from './measurement_contract';

/** Text-only evidence supplied by a separately identified evaluator. */
export interface VerifiedTextEvidence {
  domain: 'text';
  value: number;
  sampleCount: number;
  method: string;
  evaluatorId: string;
  evidence: CRSEvidenceReference[];
  limitations?: string[];
}

export interface TextMeasurementEvidence {
  semanticContinuity: VerifiedTextEvidence | null;
  reciprocalResponsiveness: VerifiedTextEvidence | null;
  constraintAdherence: VerifiedTextEvidence | null;
}

function pillar(name: 'C' | 'R' | 'S', evidence: VerifiedTextEvidence | null, methodFallback: string): PillarMeasurement {
  if (!evidence) return {
    pillar: name, status: 'unavailable', value: null, sampleCount: 0,
    method: methodFallback, evidence: [],
    limitations: ['required independent text evidence was not supplied'],
  };

  const validShape = typeof evidence === 'object' && evidence !== null
    && evidence.domain === 'text'
    && Number.isFinite(evidence.value)
    && evidence.value >= 0 && evidence.value <= 1
    && Number.isSafeInteger(evidence.sampleCount) && evidence.sampleCount > 0
    && typeof evidence.evaluatorId === 'string' && evidence.evaluatorId.trim().length > 0
    && typeof evidence.method === 'string' && evidence.method.trim().length > 0
    && (evidence.limitations === undefined || (Array.isArray(evidence.limitations)
      && evidence.limitations.every(item => typeof item === 'string')))
    && Array.isArray(evidence.evidence) && evidence.evidence.length > 0
    && new Set(evidence.evidence.map(ref => ref?.id)).size === evidence.evidence.length
    && evidence.evidence.every(ref => typeof ref === 'object' && ref !== null
      && typeof ref.id === 'string' && ref.id.trim().length > 0
      && typeof ref.kind === 'string' && ref.kind.trim().length > 0
      && (ref.digest === undefined || /^[a-f0-9]{64}$/i.test(ref.digest)));

  if (!validShape) return {
    pillar: name, status: 'invalid', value: null, sampleCount: 0,
    method: methodFallback, evidence: [],
    limitations: ['text evidence failed shape, provenance or range validation'],
  };

  return {
    pillar: name, status: 'measured', value: evidence.value,
    sampleCount: evidence.sampleCount, method: evidence.method,
    evaluatorId: evidence.evaluatorId,
    evidence: evidence.evidence, limitations: evidence.limitations ?? [],
  };
}

/**
 * Converts independent text-evaluation evidence into the shared CRS contract.
 * It does not calculate a score when evaluator evidence is absent. Evaluator
 * identity is provenance, not proof that the evaluator is correct.
 */
export function buildTextCRSMeasurement(evidence: TextMeasurementEvidence, measuredAt: string): DomainCRSMeasurement {
  const measurement: DomainCRSMeasurement = {
    contractVersion: CRS_MEASUREMENT_CONTRACT_VERSION,
    domain: 'text',
    adapterVersion: 'text-evidence-adapter-v1',
    measuredAt,
    pillars: [
      pillar('C', evidence.semanticContinuity, 'text-semantic-continuity-v1'),
      pillar('R', evidence.reciprocalResponsiveness, 'text-reciprocal-responsiveness-v1'),
      pillar('S', evidence.constraintAdherence, 'text-constraint-adherence-v1'),
    ],
  };
  const validation = validateDomainCRSMeasurement(measurement, 'text');
  if (!validation.valid) throw new Error(`invalid_text_crs_measurement:${validation.errors.join(',')}`);
  return measurement;
}
