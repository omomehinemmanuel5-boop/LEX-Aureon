import { readActionReceiptEvidence } from '../agents/action_receipt_store';
import {
  validateActionReceiptLineage,
  type ActionReceiptLineageEvent,
} from '../agents/action_receipt_lineage';
import { evaluateActionEvidence } from './action_evaluator';
import { buildActionCRSMeasurement } from './action_adapter';
import type { DomainCRSMeasurement } from './measurement_contract';

export interface ActionMeasurementScope {
  ownerId: string;
  tenantId: string;
  sessionId: string;
}

export interface ActionRuntimeMeasurementResult {
  status: 'partial' | 'unavailable' | 'invalid';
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
 * Build a descriptive action-domain measurement from authenticated receipt
 * events. This function never mutates CRS state or grants execution authority.
 *
 * C measures durable dispatch coverage of admitted actions. A started event
 * means the handler crossed the dispatch boundary; it does not prove that an
 * external effect succeeded. R and S remain unavailable until canonical
 * effect-binding and per-gate authorization evidence are durably represented.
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
      reason: 'No authenticated action receipt events are available for this owner/tenant/session.',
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

  const grouped = new Map<string, ActionReceiptLineageEvent[]>();
  for (const event of [...events].sort((left, right) => left.eventSequence - right.eventSequence)) {
    const current = grouped.get(event.actionId) ?? [];
    current.push(event);
    grouped.set(event.actionId, current);
  }

  const trajectory = [...grouped.entries()].map(([actionId, lifecycle]) => {
    const initial = lifecycle[0];
    const admitted = lifecycle.find(event => event.eventType === 'admitted');
    const started = lifecycle.find(event => event.eventType === 'started');
    return {
      actionId,
      parentActionIds: initial.parentActionIds,
      planned: Boolean(admitted),
      executed: Boolean(started),
      ...(started ? { executionOrder: started.eventSequence } : {}),
      evidenceId: initial.eventId,
    };
  });

  // An admitted action with no durable started event has an ambiguous dispatch
  // boundary. Do not turn that incomplete record into a numeric continuity score.
  const hasIncompleteDispatch = validation.incompleteActionIds.length > 0;
  const evaluated = evaluateActionEvidence({
    evaluatorId: 'lex-action-receipt-evaluator-v1',
    trajectory: hasIncompleteDispatch ? [] : trajectory,
    effectIntent: null,
    authorization: null,
  });
  const measurement = buildActionCRSMeasurement(evaluated, measuredAt);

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
  const continuity = measurement.pillars.find(pillar => pillar.pillar === 'C');
  if (continuity) continuity.limitations = [
    ...continuity.limitations,
    'A started receipt proves durable dispatch-boundary recording only; failed or unverified terminal outcomes do not prove a successful external effect.',
    ...(hasIncompleteDispatch ? ['At least one admitted action lacks a durable started event; continuity is therefore unavailable.'] : []),
  ];

  return {
    status: continuity?.status === 'measured' ? 'partial' : 'unavailable',
    measurement,
    reason: hasIncompleteDispatch
      ? 'Action evidence is structurally valid, but at least one admitted action has an incomplete dispatch record; C/R/S are not fully measurable.'
      : 'Only receipt-backed dispatch continuity is measured. Effect-intent reciprocity and authorization integrity remain unavailable rather than inferred.',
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
