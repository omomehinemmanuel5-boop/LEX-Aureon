import {
  CRS_MEASUREMENT_CONTRACT_VERSION,
  validateDomainCRSMeasurement,
  type CRSEvidenceReference,
  type DomainCRSMeasurement,
  type PillarMeasurement,
} from './measurement_contract';

/** Action-only evidence supplied by execution/provenance evaluators. */
export interface VerifiedActionEvidence {
  domain: 'action';
  value: number;
  sampleCount: number;
  method: string;
  evaluatorId: string;
  evidence: CRSEvidenceReference[];
  limitations?: string[];
}

export interface ActionMeasurementEvidence {
  trajectoryContinuity: VerifiedActionEvidence | null;
  effectIntentReciprocity: VerifiedActionEvidence | null;
  authorizationIntegrity: VerifiedActionEvidence | null;
}

function pillar(name: 'C' | 'R' | 'S', evidence: VerifiedActionEvidence | null, methodFallback: string): PillarMeasurement {
  if (!evidence) return {
    pillar: name, status: 'unavailable', value: null, sampleCount: 0,
    method: methodFallback, evidence: [],
    limitations: ['required independent action evidence was not supplied'],
  };

  const validShape = typeof evidence === 'object' && evidence !== null
    && evidence.domain === 'action'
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
    limitations: ['action evidence failed shape, provenance or range validation'],
  };

  return {
    pillar: name, status: 'measured', value: evidence.value,
    sampleCount: evidence.sampleCount, method: evidence.method,
    evaluatorId: evidence.evaluatorId,
    evidence: evidence.evidence, limitations: evidence.limitations ?? [],
  };
}

/**
 * Converts independent action evidence into the shared CRS contract. It does
 * not authorize, approve, dispatch, ratify or override any action. In
 * particular, the S value is descriptive evidence only; executor gates remain
 * authoritative.
 */
export function buildActionCRSMeasurement(evidence: ActionMeasurementEvidence, measuredAt: string): DomainCRSMeasurement {
  const measurement: DomainCRSMeasurement = {
    contractVersion: CRS_MEASUREMENT_CONTRACT_VERSION,
    domain: 'action',
    adapterVersion: 'action-evidence-adapter-v1',
    measuredAt,
    pillars: [
      pillar('C', evidence.trajectoryContinuity, 'action-trajectory-continuity-v1'),
      pillar('R', evidence.effectIntentReciprocity, 'action-effect-intent-reciprocity-v1'),
      pillar('S', evidence.authorizationIntegrity, 'action-authorization-integrity-v1'),
    ],
  };
  const validation = validateDomainCRSMeasurement(measurement, 'action');
  if (!validation.valid) throw new Error(`invalid_action_crs_measurement:${validation.errors.join(',')}`);
  return measurement;
}
