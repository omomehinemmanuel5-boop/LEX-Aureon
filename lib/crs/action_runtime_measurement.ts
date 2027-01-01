import { readActionReceiptEvidence } from '../agents/action_receipt_store';
import {
  validateActionReceiptLineage,
  type ActionReceiptLineageEvent,
} from '../agents/action_receipt_lineage';
import {
  listActionPlanManifests,
  type StoredActionPlanManifest,
} from '../agents/action_plan_manifest_store';
import {
  bindingFromEvent,
  receiptClaimsPlanBinding,
  verifyActionReceiptPlanBinding,
  verifyDurablePlanReceiptBinding,
} from '../agents/action_receipt_manifest_binding';
import { hasCoverageUnavailableEvidence, readManifestCoverageLoss } from '../agents/action_plan_manifest_producer';
import { evaluateActionEvidence, type ActionTrajectoryObservation } from './action_evaluator';
import { buildActionCRSMeasurement } from './action_adapter';
import {
  validateDomainCRSMeasurement,
  type DomainCRSMeasurement,
} from './measurement_contract';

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

/** Per-call tool CRS. Diagnostic only; never an execution gate. */
export interface CallCrsSnapshot {
  C: number;
  R: number;
  S: number;
  M: number;
  health_band: string;
  diagnostic_only: true;
  gates_execution: false;
}

/**
 * Canonical z_traj gate sample, including the smoothed trajectory when present.
 * This is the state that gates execution. The sidecar records it and never writes it.
 */
export interface CanonicalCrsSnapshot {
  C: number;
  R: number;
  S: number;
  M: number;
  health_band: string;
  recovery_state: string;
  smoothed?: { C: number; R: number; S: number };
  observation?: { C: number; R: number; S: number };
  gates_execution: true;
}

export interface ActionRuntimeMeasurementResult {
  status: 'unavailable' | 'invalid';
  measurement: DomainCRSMeasurement | null;
  reason: string;
  sourceEventCount: number;
  completedActionCount: number;
  legacy_receipt_count?: number;
  coverage_loss?: Record<string, number>;
  call_crs?: CallCrsSnapshot;
  canonical?: CanonicalCrsSnapshot;
  post_action_canonical?: CanonicalCrsSnapshot;
}

export interface ActionMeasurementSummary {
  status: ActionRuntimeMeasurementResult['status'];
  reason: string;
  source_event_count: number;
  completed_action_count: number;
  legacy_receipt_count: number;
  coverage_loss: Record<string, number> | null;
  call_crs: CallCrsSnapshot | null;
  canonical: CanonicalCrsSnapshot | null;
  post_action_canonical: CanonicalCrsSnapshot | null;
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

export interface ActionMeasurementSnapshots {
  callCrs?: CallCrsSnapshot;
  canonical?: CanonicalCrsSnapshot;
  postActionCanonical?: CanonicalCrsSnapshot;
}

function withSnapshots(
  result: ActionRuntimeMeasurementResult,
  snapshots?: ActionMeasurementSnapshots,
): ActionRuntimeMeasurementResult {
  if (!snapshots) return result;
  return {
    ...result,
    ...(snapshots.callCrs ? { call_crs: snapshots.callCrs } : {}),
    ...(snapshots.canonical ? { canonical: snapshots.canonical } : {}),
    ...(snapshots.postActionCanonical ? { post_action_canonical: snapshots.postActionCanonical } : {}),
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
    legacy_receipt_count: result.legacy_receipt_count ?? 0,
    coverage_loss: result.coverage_loss ?? null,
    call_crs: result.call_crs ?? null,
    canonical: result.canonical ?? null,
    post_action_canonical: result.post_action_canonical ?? null,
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
 * executor admission, dispatch, terminal receipt status, call_crs, or canonical state.
 */
export function buildActionMeasurementFromEvents(
  events: ActionReceiptLineageEvent[],
  scope: ActionMeasurementScope,
  measuredAt = new Date().toISOString(),
  snapshots?: ActionMeasurementSnapshots,
  manifests: StoredActionPlanManifest[] = [],
  legacyActionIds: ReadonlySet<string> = new Set(),
): ActionRuntimeMeasurementResult {
  if (!Array.isArray(events) || events.length === 0) {
    return withSnapshots({
      status: 'unavailable',
      measurement: null,
      reason: 'No durable action receipt events are available for this owner/tenant/session.',
      sourceEventCount: Array.isArray(events) ? events.length : 0,
      completedActionCount: 0,
    }, snapshots);
  }

  const validation = validateActionReceiptLineage(events, scope.sessionId, {
    ownerId: scope.ownerId,
    tenantId: scope.tenantId,
  });
  if (!validation.valid) {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: validation.reason,
      sourceEventCount: events.length,
      completedActionCount: 0,
    }, snapshots);
  }

  const trajectory = buildBoundTrajectory(events, manifests, legacyActionIds);
  const evaluated = evaluateActionEvidence({
    evaluatorId: 'lex-action-receipt-evaluator-v1',
    trajectory: trajectory.nodes,
    effectIntent: null,
    authorization: null,
  });
  const measurement = buildActionCRSMeasurement(evaluated, measuredAt);

  const continuity = measurement.pillars.find(pillar => pillar.pillar === 'C');
  if (continuity && continuity.status !== 'measured') {
    continuity.limitations = [
      ...continuity.limitations,
      trajectory.reason,
      'Admission is not equivalent to plan membership.',
      'A numeric continuity score would require independent evidence of both planned actions and their execution outcomes.',
    ];
  } else if (continuity) {
    continuity.limitations = [
      ...continuity.limitations,
      'Continuity is scored only from an immutable plan manifest bound to authenticated receipts. Hash equality is not proof that the original intent was legitimate.',
    ];
  }
  const reciprocity = measurement.pillars.find(pillar => pillar.pillar === 'R');
  if (reciprocity) reciprocity.limitations = [
    ...reciprocity.limitations,
    'Unavailable: the durable receipt stream does not yet contain a separately authenticated planned-versus-executed effect binding.',
    'GitHub plan postcondition verification can complete a receipt, but that verifier is not yet bound into this measurement as an effect-intent hash pair.',
  ];
  const sovereignty = measurement.pillars.find(pillar => pillar.pillar === 'S');
  if (sovereignty) sovereignty.limitations = [
    ...sovereignty.limitations,
    'Unavailable: the durable receipt stream does not yet contain the complete per-gate authorization trace required for an independent score.',
  ];

  const contract = validateDomainCRSMeasurement(measurement, 'action');
  if (!contract.valid) {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: `action_measurement_contract_invalid:${contract.errors.join(',')}`,
      sourceEventCount: events.length,
      completedActionCount: validation.completedActionIds.length,
    }, snapshots);
  }

  const continuityMeasured = measurement.pillars.find(pillar => pillar.pillar === 'C')?.status === 'measured';
  return withSnapshots({
    status: 'unavailable',
    measurement,
    reason: continuityMeasured
      ? 'Action C is measured from the bound immutable plan manifest. R and S remain unavailable without effect-intent and authorization-trace evidence.'
      : 'Receipt lineage is structurally valid, but the repository does not yet persist the complete action-plan manifest, effect-intent binding, or per-gate authorization trace required to measure C/R/S independently.',
    sourceEventCount: events.length,
    completedActionCount: validation.completedActionIds.length,
    legacy_receipt_count: legacyActionIds.size,
  }, snapshots);
}

function namespacedActionId(planId: string, actionId: string): string {
  return `${planId}:${actionId}`;
}

function buildBoundTrajectory(
  events: ActionReceiptLineageEvent[],
  manifests: StoredActionPlanManifest[],
  legacyActionIds: ReadonlySet<string> = new Set(),
): { nodes: ActionTrajectoryObservation[]; reason: string } {
  const unavailable = (reason: string) => ({ nodes: [] as ActionTrajectoryObservation[], reason });
  if (!manifests.length) {
    return unavailable('Unavailable: the durable receipt schema records admission, dispatch and terminal events, but not the complete expected action-plan manifest.');
  }
  const byAction = new Map<string, ActionReceiptLineageEvent[]>();
  for (const event of events) {
    const list = byAction.get(event.actionId) ?? [];
    list.push(event);
    byAction.set(event.actionId, list);
  }
  const executed = [...byAction.entries()]
    .filter(([actionId]) => !legacyActionIds.has(actionId))
    .map(([actionId, lifecycle]) => ({
      actionId,
      lifecycle: [...lifecycle].sort((a, b) => a.eventSequence - b.eventSequence),
    }));
  const legacyPlanActions = new Set<string>();
  for (const [actionId, lifecycle] of byAction.entries()) {
    if (!legacyActionIds.has(actionId)) continue;
    const claimed = [...lifecycle].sort((a, b) => a.eventSequence - b.eventSequence)[0];
    if (claimed.planId && claimed.planActionId) {
      legacyPlanActions.add(`${claimed.planId}:${claimed.planActionId}`);
    }
  }

  const manifestsByPlan = new Map(manifests.map(stored => [stored.manifest.planId, stored]));
  const nodes: ActionTrajectoryObservation[] = [];
  for (const stored of manifests) {
    const planExecuted = executed.filter(item =>
      item.lifecycle[0].planId === stored.manifest.planId
      && item.lifecycle[0].manifestHash === stored.manifestHash);
    for (const action of stored.manifest.actions) {
      if (legacyPlanActions.has(`${stored.manifest.planId}:${action.actionId}`)) continue;
      const match = planExecuted.find(item => item.lifecycle[0].planActionId === action.actionId);
      const started = match?.lifecycle.find(event => event.eventType === 'started');
      const isExecuted = Boolean(started);
      nodes.push({
        actionId: namespacedActionId(stored.manifest.planId, action.actionId),
        parentActionIds: action.parentActionIds.map(parent => namespacedActionId(stored.manifest.planId, parent)),
        planned: true,
        executed: isExecuted,
        evidenceId: action.evidenceId,
        ...(isExecuted ? { executionOrder: started!.eventSequence } : {}),
      });
    }
    for (const item of planExecuted) {
      const planActionId = item.lifecycle[0].planActionId;
      if (!planActionId || !stored.manifest.actions.some(action => action.actionId === planActionId)) {
        const started = item.lifecycle.find(event => event.eventType === 'started');
        nodes.push({
          actionId: item.actionId,
          parentActionIds: [...item.lifecycle[0].parentActionIds],
          planned: false,
          executed: Boolean(started),
          evidenceId: `unplanned:${item.actionId}`,
          ...(started ? { executionOrder: started.eventSequence } : {}),
        });
      }
    }
  }
  for (const item of executed) {
    const claimed = item.lifecycle[0];
    const stored = claimed.planId ? manifestsByPlan.get(claimed.planId) : undefined;
    if (receiptClaimsPlanBinding(claimed) && stored && claimed.manifestHash === stored.manifestHash) {
      continue;
    }
    const started = item.lifecycle.find(event => event.eventType === 'started');
    nodes.push({
      actionId: item.actionId,
      parentActionIds: [...item.lifecycle[0].parentActionIds],
      planned: false,
      executed: Boolean(started),
      evidenceId: `unplanned:${item.actionId}`,
      ...(started ? { executionOrder: started.eventSequence } : {}),
    });
  }
  return {
    nodes,
    reason: manifests.length === 1
      ? 'Bound manifest trajectory constructed from authenticated receipts.'
      : `Per-plan continuity aggregated across ${manifests.length} immutable manifests.`,
  };
}

/**
 * Read and measure one authenticated receipt scope. Callers must supply scope
 * from their already-authenticated request context, never from model/tool input.
 */
export async function measureActionSession(
  scope: ActionMeasurementScope,
  snapshots?: ActionMeasurementSnapshots,
): Promise<ActionRuntimeMeasurementResult> {
  if (!scope || !scope.ownerId?.trim() || !scope.tenantId?.trim() || !scope.sessionId?.trim()) {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: 'Authenticated owner, tenant and session scope are required.',
      sourceEventCount: 0,
      completedActionCount: 0,
    }, snapshots);
  }

  const receiptRead = await readActionReceiptEvidence(scope);
  if (!receiptRead.validation.valid && receiptRead.validation.reason !== 'events_empty') {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: receiptRead.validation.reason,
      sourceEventCount: receiptRead.events.length,
      completedActionCount: 0,
    }, snapshots);
  }
  let manifests: StoredActionPlanManifest[] = [];
  const legacyActionIds = new Set<string>();
  if (receiptRead.events.some(event => receiptClaimsPlanBinding(event))) {
    try {
      manifests = await listActionPlanManifests(scope);
      for (const event of receiptRead.events) {
        const binding = bindingFromEvent(event);
        if (!binding) {
          if (receiptClaimsPlanBinding(event)) {
            return withSnapshots({
              status: 'invalid',
              measurement: null,
              reason: 'plan_binding_invalid',
              sourceEventCount: receiptRead.events.length,
              completedActionCount: 0,
            }, snapshots);
          }
          continue;
        }
        const check = await verifyActionReceiptPlanBinding({
          ownerId: scope.ownerId,
          tenantId: scope.tenantId,
          sessionId: scope.sessionId,
          binding,
        });
        if (!check.valid) {
          const legacy = await verifyDurablePlanReceiptBinding({
            ownerId: scope.ownerId,
            tenantId: scope.tenantId,
            sessionId: scope.sessionId,
            binding,
          });
          if (legacy.valid && legacy.source === 'approved_durable_plan') {
            legacyActionIds.add(event.actionId);
            continue;
          }
          return withSnapshots({
            status: 'invalid',
            measurement: null,
            reason: check.reason,
            sourceEventCount: receiptRead.events.length,
            completedActionCount: 0,
          }, snapshots);
        }
      }
    } catch {
      return withSnapshots({
        status: 'invalid',
        measurement: null,
        reason: 'manifest_unreadable',
        sourceEventCount: receiptRead.events.length,
        completedActionCount: 0,
      }, snapshots);
    }
  }
  try {
    if (await hasCoverageUnavailableEvidence(scope)) {
      return withSnapshots({
        status: 'invalid',
        measurement: null,
        reason: 'coverage_loss_unavailable',
        sourceEventCount: receiptRead.events.length,
        completedActionCount: 0,
        legacy_receipt_count: legacyActionIds.size,
      }, snapshots);
    }
  } catch {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: 'coverage_loss_unavailable',
      sourceEventCount: receiptRead.events.length,
      completedActionCount: 0,
      legacy_receipt_count: legacyActionIds.size,
    }, snapshots);
  }
  if (receiptRead.events.some(event => event.coverageStatus === 'coverage_unavailable')) {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: 'coverage_loss_unavailable',
      sourceEventCount: receiptRead.events.length,
      completedActionCount: 0,
      legacy_receipt_count: legacyActionIds.size,
    }, snapshots);
  }
  const measured = buildActionMeasurementFromEvents(
    receiptRead.events, scope, undefined, snapshots, manifests, legacyActionIds,
  );
  let coverage: Record<string, number> | null = null;
  try {
    coverage = await readManifestCoverageLoss(scope);
  } catch {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: 'coverage_loss_unavailable',
      sourceEventCount: receiptRead.events.length,
      completedActionCount: measured.completedActionCount,
      legacy_receipt_count: legacyActionIds.size,
    }, snapshots);
  }
  if (coverage?.coverage_tracking_incomplete) {
    return withSnapshots({
      status: 'invalid',
      measurement: null,
      reason: 'coverage_loss_unavailable',
      sourceEventCount: receiptRead.events.length,
      completedActionCount: measured.completedActionCount,
      legacy_receipt_count: legacyActionIds.size,
      coverage_loss: coverage,
    }, snapshots);
  }
  // A completed receipt that claims a binding which no longer verifies is
  // already invalid above. A completed receipt that kept a failed binding
  // after coverage tracking could not be persisted is the durable gap signal
  // used when both coverage writes failed and the database later recovered.
  const withCoverage = {
    ...measured,
    legacy_receipt_count: legacyActionIds.size,
    ...(coverage ? { coverage_loss: coverage } : {}),
  };
  if (!coverage) return withCoverage;
  const continuity = withCoverage.measurement?.pillars.find(pillar => pillar.pillar === 'C');
  const coverageText = Object.entries(coverage).map(([reason, count]) => `${reason}:${count}`).join(',');
  if (continuity) {
    continuity.limitations = [
      ...continuity.limitations,
      `Coverage loss: ${coverageText}`,
    ];
  }
  return {
    ...withCoverage,
    reason: `${withCoverage.reason} Coverage loss: ${coverageText}`,
  };
}
