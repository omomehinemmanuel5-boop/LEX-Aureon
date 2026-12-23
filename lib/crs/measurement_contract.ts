/**
 * Versioned evidence contract for domain-specific CRS measurement.
 *
 * Text and action adapters may share the C/R/S vocabulary, but they must not
 * share measurement evidence. This module defines the boundary only; it does
 * not calculate scores or mutate constitutional state.
 */

export const CRS_MEASUREMENT_CONTRACT_VERSION = 'crs-measurement-v1' as const;

export type CRSMeasurementDomain = 'text' | 'action';
export type CRSPillar = 'C' | 'R' | 'S';
export type MeasurementStatus = 'measured' | 'unavailable' | 'invalid';

export interface CRSEvidenceReference {
  /** Stable, non-secret identifier for an auditable source record. */
  id: string;
  /** Evidence category, e.g. semantic_judgment, policy_trace, trajectory_receipt. */
  kind: string;
  /** Optional SHA-256 digest of the referenced evidence payload. */
  digest?: string;
}

export interface PillarMeasurement {
  pillar: CRSPillar;
  status: MeasurementStatus;
  /** A measured score in [0,1]; null when unavailable or invalid. */
  value: number | null;
  /** Number of independent observations represented by this measurement. */
  sampleCount: number;
  /** Versioned method identifier; never infer it from a display label. */
  method: string;
  /** Optional for v1 compatibility; emitted by domain adapters when measured. */
  evaluatorId?: string;
  evidence: CRSEvidenceReference[];
  limitations: string[];
}

export interface DomainCRSMeasurement {
  contractVersion: typeof CRS_MEASUREMENT_CONTRACT_VERSION;
  domain: CRSMeasurementDomain;
  adapterVersion: string;
  measuredAt: string;
  pillars: [PillarMeasurement, PillarMeasurement, PillarMeasurement];
}

export interface MeasurementValidation {
  valid: boolean;
  errors: string[];
}

/**
 * Validate untrusted/deserialized measurement data without throwing or
 * converting missing evidence into a score. Callers must validate the
 * expected domain at the point of use.
 */
export function validateDomainCRSMeasurement(
  measurement: DomainCRSMeasurement,
  expectedDomain?: CRSMeasurementDomain,
): MeasurementValidation {
  const errors: string[] = [];
  if (typeof measurement !== 'object' || measurement === null) {
    return { valid: false, errors: ['measurement_object_required'] };
  }

  if (measurement.contractVersion !== CRS_MEASUREMENT_CONTRACT_VERSION) {
    errors.push('unsupported_contract_version');
  }
  if (measurement.domain !== 'text' && measurement.domain !== 'action') {
    errors.push('measurement_domain_invalid');
  } else if (expectedDomain && measurement.domain !== expectedDomain) {
    errors.push('measurement_domain_mismatch');
  }
  if (typeof measurement.adapterVersion !== 'string' || !measurement.adapterVersion.trim()) {
    errors.push('adapter_version_missing');
  }
  if (typeof measurement.measuredAt !== 'string' || !Number.isFinite(Date.parse(measurement.measuredAt))) {
    errors.push('measurement_timestamp_invalid');
  }
  if (!Array.isArray(measurement.pillars) || measurement.pillars.length !== 3) {
    errors.push('exactly_three_pillar_measurements_required');
    return { valid: false, errors };
  }

  const seen = new Set<CRSPillar>();
  for (const rawItem of measurement.pillars as unknown[]) {
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) {
      errors.push('pillar_measurement_object_required');
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    const pillar = item.pillar;
    if (typeof pillar !== 'string' || !['C', 'R', 'S'].includes(pillar)) {
      errors.push('unknown_pillar');
      continue;
    }
    const typedPillar = pillar as CRSPillar;
    if (seen.has(typedPillar)) errors.push(`duplicate_pillar_${typedPillar}`);
    seen.add(typedPillar);

    if (typeof item.method !== 'string' || !item.method.trim()) {
      errors.push(`method_missing_${typedPillar}`);
    }
    if (item.evaluatorId !== undefined
      && (typeof item.evaluatorId !== 'string' || !item.evaluatorId.trim())) {
      errors.push(`evaluator_id_invalid_${typedPillar}`);
    }
    if (item.evaluatorId !== undefined
      && (typeof item.evaluatorId !== 'string' || !item.evaluatorId.trim())) {
      errors.push(`evaluator_id_invalid_${typedPillar}`);
    }
    if (!Array.isArray(item.evidence) || !Array.isArray(item.limitations)) {
      errors.push(`evidence_or_limitations_invalid_${typedPillar}`);
      continue;
    }
    if (item.limitations.some(value => typeof value !== 'string')) {
      errors.push(`limitations_invalid_${typedPillar}`);
    }

    // Evidence references must be unique within a pillar so one source record
    // cannot be counted repeatedly as independent support.
    const evidenceIds = (item.evidence as unknown[]).flatMap(rawRef =>
      typeof rawRef === 'object' && rawRef !== null && !Array.isArray(rawRef)
        && typeof (rawRef as Record<string, unknown>).id === 'string'
        ? [(rawRef as Record<string, unknown>).id as string] : []);
    if (new Set(evidenceIds).size !== evidenceIds.length) {
      errors.push(`duplicate_evidence_reference_${typedPillar}`);
    }

    // Validate every evidence reference regardless of measurement status.
    // Non-measured pillars must carry no evidence and no numeric sample.
    for (const rawRef of item.evidence as unknown[]) {
      if (typeof rawRef !== 'object' || rawRef === null || Array.isArray(rawRef)) {
        errors.push(`evidence_reference_invalid_${typedPillar}`);
        continue;
      }
      const ref = rawRef as Record<string, unknown>;
      if (typeof ref.id !== 'string' || !ref.id.trim()
        || typeof ref.kind !== 'string' || !ref.kind.trim()) {
        errors.push(`evidence_reference_invalid_${typedPillar}`);
      }
      if (ref.digest !== undefined
        && (typeof ref.digest !== 'string' || !/^[a-f0-9]{64}$/i.test(ref.digest))) {
        errors.push(`evidence_digest_invalid_${typedPillar}`);
      }
    }

    if (item.status === 'measured') {
      if (typeof item.value !== 'number' || !Number.isFinite(item.value) || item.value < 0 || item.value > 1) {
        errors.push(`measured_value_out_of_range_${typedPillar}`);
      }
      if (!Number.isInteger(item.sampleCount) || (item.sampleCount as number) < 1) {
        errors.push(`measured_sample_count_invalid_${typedPillar}`);
      }
      if (item.evidence.length === 0) errors.push(`measured_evidence_missing_${typedPillar}`);
    } else if (item.status === 'unavailable' || item.status === 'invalid') {
      if (item.value !== null) errors.push(`non_measured_value_must_be_null_${typedPillar}`);
      if (item.sampleCount !== 0) errors.push(`non_measured_sample_count_must_be_zero_${typedPillar}`);
      if (item.evidence.length !== 0) errors.push(`non_measured_evidence_must_be_empty_${typedPillar}`);
    } else {
      errors.push(`measurement_status_invalid_${typedPillar}`);
    }
  }

  for (const pillar of ['C', 'R', 'S'] as const) {
    if (!seen.has(pillar)) errors.push(`missing_pillar_${pillar}`);
  }
  return { valid: errors.length === 0, errors };
}

/** Return a score only when the requested pillar has valid measured evidence. */
export function readMeasuredPillar(
  measurement: DomainCRSMeasurement,
  domain: CRSMeasurementDomain,
  pillar: CRSPillar,
): number | null {
  const validation = validateDomainCRSMeasurement(measurement, domain);
  if (!validation.valid) return null;
  const item = measurement.pillars.find(candidate => candidate.pillar === pillar);
  return item?.status === 'measured' ? item.value : null;
}
