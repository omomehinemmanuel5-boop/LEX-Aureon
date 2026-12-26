import { readActionReceiptEvidence } from '../agents/action_receipt_store';
import {
  validateActionReceiptLineage,
  type ActionReceiptLineageEvent,
} from '../agents/action_receipt_lineage';
import { evaluateActionEvidence } from './action_evaluator';
import { buildActionCRSMeasurement } from './action_adapter';
import type { DomainCRSMeasurement } from './measurement_contract';

/**
 * The runtime sidecar is opt-in because the current receipt schema cannot
 * score C/R/S yet and a full-session read has a bounded response-time cost.
 * Unit tests may call the pure builders regardless of this runtime flag.
 */
export function isActionMeasurementShadowEnabled(
  value: string | undefined = process.env.LEX_ACTION_MEASUREMENT_SHADOW,
): boolean {
  return value === '1';
}

export interface ActionMeasurementScope {
  ownerId: string;
  tenantId: string;
  sessionId: string;
}

export interface ActionRuntimeMeasurementResult {
  status: 'unavailable' | 'invalid';
  measurement: DomainCRSMeasurement | null;
  reason: string;
  sourceEventCount: number;
  completedActionCount: number;
}

export interface ActionMeasurementSummary {
  status: ActionRuntimeMeasurementResult['status'];
  reason: string;
  source_event_count: number;
  completed_action_count: number;
  measurement: null | {
    contract_version: string;
    domain: 'action';
    adapter_version: string;
    measured_at: string;
    pillars: Array<{
      pillar: 'C' | 'R' | 'S';
      status: 'measured' | 'unavailable' | 'invalid';
      value: number | null;
      sample_count: number;
      method: string;
      evaluator_id?: string;
      evidence_count: number;
      limitations: string[];
    }>;
  };
}

/** Compact transport view; raw receipt evidence remains in the immutable receipt stream. */
export function summarizeActionMeasurement(
  result: ActionRuntimeMeasurementResult,
): ActionMeasurementSummary {
  const measurement = result.measurement;
  return {
    status: result.status,
    reason: result.reason,
    source_event_count: result.sourceEventCount,
    completed_action_count: result.completedActionCount,
    measurement: measurement ? {
      contract_version: measurement.contractVersion,
      domain: 'action',
      adapter_version: measurement.adapterVersion,
      measured_at: measurement.measuredAt,
      pillars: measurement.pillars.map(pillar => ({
        pillar: pillar.pillar,
        status: pillar.status,
        value: pillar.value,
        sample_count: pillar.sampleCount,
        method: pillar.method,
        ...(pillar.evaluatorId ? { evaluator_id: pillar.evaluatorId } : {}),
        evidence_count: pillar.evidence.length,
        limitations: pillar.limitations,
      })),
    } : null,
  };
}

/**
 * Build a descriptive action-domain measurement from server-scoped receipt
 * events. This function never mutates CRS state or grants execution authority.
 *
 * The current receipt stream is insufficient to score any pillar:
 * - C requires the complete expected action-plan manifest; admission is not plan membership.
 * - R requires a separately evidenced planned-versus-executed effect binding.
 * - S requires the complete per-gate authorization trace.
 *
 * Missing evidence remains unavailable rather than being inferred from
 * executor admission, dispatch, or terminal receipt status.
 */
export function buildActionMeasurementFromEvents(
  events: ActionReceiptLineageEvent[],
  scope: ActionMeasurementScope,
  measuredAt = new Date().toISOString(),
): ActionRuntimeMeasurementResult {
  if (!Array.isArray(events) || events.length === 0) {
    return {
      status: 'unavailable',
      measurement: null,
      reason: 'No durable action receipt events are available for this owner/tenant/session.',
      sourceEventCount: Array.isArray(events) ? events.length : 0,
      completedActionCount: 0,
    };
  }

  const validation = validateActionReceiptLineage(events, scope.sessionId, {
    ownerId: scope.ownerId,
    tenantId: scope.tenantId,
  });
  if (!validation.valid) {
    return {
      status: 'invalid',
      measurement: null,
      reason: validation.reason,
      sourceEventCount: events.length,
      completedActionCount: 0,
    };
  }

  // Admission is an executor gate outcome, not proof that the action was part
  // of an independently recorded expected plan. The current receipt schema
  // has no complete plan manifest, so the evaluator must receive no fabricated
  // planned/executed booleans. Keep C unavailable until that evidence exists.
  const evaluated = evaluateActionEvidence({
    evaluatorId: 'lex-action-receipt-evaluator-v1',
    trajectory: [],
    effectIntent: null,
    authorization: null,
  });
  const measurement = buildActionCRSMeasurement(evaluated, measuredAt);

  const continuity = measurement.pillars.find(pillar => pillar.pillar === 'C');
  if (continuity) continuity.limitations = [
    ...continuity.limitations,
    'Unavailable: the durable receipt schema records admission, dispatch and terminal events, but not the complete expected action-plan manifest. Admission is not equivalent to plan membership.',
    'A numeric continuity score would require independent evidence of both planned actions and their execution outcomes.',
  ];
  const reciprocity = measurement.pillars.find(pillar => pillar.pillar === 'R');
  if (reciprocity) reciprocity.limitations = [
    ...reciprocity.limitations,
    'Unavailable: the durable receipt stream does not yet contain a separately authenticated planned-versus-executed effect binding.',
  ];
  const sovereignty = measurement.pillars.find(pillar => pillar.pillar === 'S');
  if (sovereignty) sovereignty.limitations = [
    ...sovereignty.limitations,
    'Unavailable: the durable receipt stream does not yet contain the complete per-gate authorization trace required for an independent score.',
  ];

  return {
    status: 'unavailable',
    measurement,
    reason: 'Receipt lineage is structurally valid, but the repository does not yet persist the complete action-plan manifest, effect-intent binding, or per-gate authorization trace required to measure C/R/S independently.',
    sourceEventCount: events.length,
    completedActionCount: validation.completedActionIds.length,
  };
}

/**
 * Read and measure one authenticated receipt scope. Callers must supply scope
 * from their already-authenticated request context, never from model/tool input.
 */
export async function measureActionSession(
  scope: ActionMeasurementScope,
): Promise<ActionRuntimeMeasurementResult> {
  if (!scope || !scope.ownerId?.trim() || !scope.tenantId?.trim() || !scope.sessionId?.trim()) {
    return {
      status: 'invalid',
      measurement: null,
      reason: 'Authenticated owner, tenant and session scope are required.',
      sourceEventCount: 0,
      completedActionCount: 0,
    };
  }

  const receiptRead = await readActionReceiptEvidence(scope);
  if (!receiptRead.validation.valid && receiptRead.validation.reason !== 'events_empty') {
    return {
      status: 'invalid',
      measurement: null,
      reason: receiptRead.validation.reason,
      sourceEventCount: receiptRead.events.length,
      completedActionCount: 0,
    };
  }
  return buildActionMeasurementFromEvents(receiptRead.events, scope);
}
