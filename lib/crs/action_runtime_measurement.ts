import { getClient } from '../db';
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

  const result = await getClient().execute({
    sql: `SELECT event_id, owner_id, tenant_id, session_id, action_id, event_sequence,
      event_type, action_hash, parent_action_ids, provenance_graph_hash
      FROM action_receipt_events
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      ORDER BY event_sequence ASC`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });

  const events: ActionReceiptLineageEvent[] = (result.rows ?? []).map(row => {
    let parents: unknown = row.parent_action_ids;
    if (typeof parents === 'string') {
      try { parents = JSON.parse(parents); } catch { parents = null; }
    }
    return {
      eventId: String(row.event_id ?? ''),
      ownerId: String(row.owner_id ?? ''),
      tenantId: String(row.tenant_id ?? ''),
      sessionId: String(row.session_id ?? ''),
      actionId: String(row.action_id ?? ''),
      eventSequence: Number(row.event_sequence),
      eventType: row.event_type as ActionReceiptLineageEvent['eventType'],
      actionHash: String(row.action_hash ?? ''),
      provenanceGraphHash: String(row.provenance_graph_hash ?? ''),
      parentActionIds: Array.isArray(parents) ? parents as string[] : [],
    };
  });

  return buildActionMeasurementFromEvents(events, scope);
}
