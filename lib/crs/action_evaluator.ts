import type { VerifiedActionEvidence } from './action_adapter';

export interface ActionTrajectoryObservation {
  actionId: string;
  parentActionIds: string[];
  planned: boolean;
  executed: boolean;
  evidenceId: string;
  /** Monotonic execution sequence from the authoritative receipt stream; required for executed nodes. */
  executionOrder?: number;
}
export interface ActionIntentBinding { plannedEffectHash: string; executedEffectHash: string; evidenceId: string; }
export interface ActionAuthorizationTrace {
  principalBound: boolean; ownerBound: boolean; tenantBound: boolean; sessionBound: boolean;
  capabilityAllowed: boolean; policyAllowed: boolean; mandateSatisfied: boolean; approvalRequired: boolean; approvalSatisfied: boolean;
  evidence: {
    principal: string; owner: string; tenant: string; session: string;
    capability: string; policy: string; mandate: string; approval: string;
  };
}
export interface ActionEvaluationInput {
  evaluatorId: string;
  trajectory: ActionTrajectoryObservation[];
  effectIntent: ActionIntentBinding | null;
  authorization: ActionAuthorizationTrace | null;
}
const SHA256 = /^[a-f0-9]{64}$/i;
function validId(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function ref(id: string, kind: string) { return { id, kind }; }
function unique<T>(values: T[]): boolean { return new Set(values).size === values.length; }
function measured(value: number, sampleCount: number, method: string, evaluatorId: string, evidence: ReturnType<typeof ref>[], limitations: string[] = []): VerifiedActionEvidence {
  return { domain: 'action', value, sampleCount, method, evaluatorId, evidence, limitations };
}
function trajectoryIntegrity(nodes: ActionTrajectoryObservation[]): boolean {
  const ids = new Set<string>();
  for (const node of nodes) {
    if (!node || !validId(node.actionId) || !validId(node.evidenceId) || !Array.isArray(node.parentActionIds)
      || typeof node.planned !== 'boolean' || typeof node.executed !== 'boolean' || ids.has(node.actionId)
      || !node.parentActionIds.every(validId) || !unique(node.parentActionIds)
      || (node.executed && (!Number.isSafeInteger(node.executionOrder) || (node.executionOrder as number) < 1))
      || (!node.executed && node.executionOrder !== undefined)) return false;
    ids.add(node.actionId);
  }
  if (!unique(nodes.map(node => node.evidenceId))) return false;
  const executedOrders = nodes.filter(node => node.executed).map(node => node.executionOrder as number);
  if (!unique(executedOrders)) return false;
  if (nodes.some(node => node.parentActionIds.some(parent => !ids.has(parent)))) return false;
  const byId = new Map(nodes.map(node => [node.actionId, node]));
  const visiting = new Set<string>(); const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const parent of byId.get(id)!.parentActionIds) if (!visit(parent)) return false;
    visiting.delete(id); visited.add(id); return true;
  };
  if (!nodes.every(node => visit(node.actionId))) return false;
  // Executed dependencies must have completed strictly before their children.
  return nodes.every(node => !node.executed || node.parentActionIds.every(parent => {
    const dependency = byId.get(parent)!;
    return dependency.executed && (dependency.executionOrder as number) < (node.executionOrder as number);
  }));
}

/** Aggregates explicit execution records. This module never authorizes or dispatches an action. */
export function evaluateActionEvidence(input: ActionEvaluationInput): {
  trajectoryContinuity: VerifiedActionEvidence | null;
  effectIntentReciprocity: VerifiedActionEvidence | null;
  authorizationIntegrity: VerifiedActionEvidence | null;
} {
  if (!input || !validId(input.evaluatorId)) return { trajectoryContinuity: null, effectIntentReciprocity: null, authorizationIntegrity: null };
  const trajectory = Array.isArray(input.trajectory) ? input.trajectory : [];
  let trajectoryContinuity: VerifiedActionEvidence | null = null;
  if (trajectory.length > 0 && trajectoryIntegrity(trajectory)) {
    const planned = trajectory.filter(node => node.planned);
    const unexpected = trajectory.filter(node => node.executed && !node.planned);
    const matched = planned.filter(node => node.executed);
    const scored = trajectory.filter(node => node.planned || node.executed);
    const sampleCount = planned.length + unexpected.length;
    if (sampleCount > 0) trajectoryContinuity = measured(matched.length / sampleCount, sampleCount,
      'action-plan-execution-order-lineage-v1', input.evaluatorId,
      scored.map(node => ref(node.evidenceId, 'action_trajectory_receipt')),
      ['Execution-order values must be authenticated and bound to canonical receipts upstream; this evaluator validates consistency, not receipt authenticity.', 'Measures planned-action execution coverage and lineage integrity; it does not infer that an executed effect was appropriate.']);
  }
  const binding = input.effectIntent;
  const effectIntentReciprocity = binding && validId(binding.evidenceId) && SHA256.test(binding.plannedEffectHash) && SHA256.test(binding.executedEffectHash)
    ? measured(binding.plannedEffectHash.toLowerCase() === binding.executedEffectHash.toLowerCase() ? 1 : 0, 1,
      'action-canonical-effect-hash-match-v1', input.evaluatorId, [ref(binding.evidenceId, 'canonical_effect_binding')],
      ['Exact hash equality proves correspondence to the supplied binding, not that the original intent was legitimate or complete.'])
    : null;
  const auth = input.authorization;
  const authKeys = ['principalBound','ownerBound','tenantBound','sessionBound','capabilityAllowed','policyAllowed','mandateSatisfied','approvalSatisfied'] as const;
  const evidenceKeys = ['principal','owner','tenant','session','capability','policy','mandate','approval'] as const;
  const namedEvidence = auth?.evidence;
  const evidenceValues = namedEvidence
    ? evidenceKeys.map(key => namedEvidence[key])
    : [];
  const authorizationIntegrity = auth && namedEvidence && typeof namedEvidence === 'object'
    && evidenceKeys.every(key => validId(namedEvidence[key]))
    && unique(evidenceValues)
    && authKeys.every(key => typeof auth[key] === 'boolean')
    && typeof auth.approvalRequired === 'boolean'
    ? measured(authKeys.filter(key => key === 'approvalSatisfied' ? (!auth.approvalRequired || auth.approvalSatisfied) : auth[key]).length / authKeys.length, authKeys.length,
      'action-authorization-gate-trace-v1', input.evaluatorId,
      evidenceKeys.map(key => ref(namedEvidence[key], `authorization_gate_${key}`)),
      ['Descriptive score only. Any failed authoritative gate remains a denial/approval condition in the executor; this measurement cannot override it.'])
    : null;
  return { trajectoryContinuity, effectIntentReciprocity, authorizationIntegrity };
}
