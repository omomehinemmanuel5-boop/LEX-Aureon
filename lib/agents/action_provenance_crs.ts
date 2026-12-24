import crypto from 'crypto';
import { projectToSimplex } from '../aureonics_math';

export type ProvenanceTrust = 'trusted_internal' | 'user_channel' | 'user_pasted' | 'untrusted_data' | 'untrusted_external';
export type ProvenanceOrigin = 'user_channel' | 'model_plan' | 'tool_output' | 'operator_approval' | 'session_inherited';

export interface ActionProvenanceNode {
  sourceId: string;
  origin: ProvenanceOrigin;
  trust: ProvenanceTrust;
  parents: string[];
  hasToolTaint: boolean;
  /** Data ancestry is audited separately and does not itself grant instruction authority. */
  hasUntrustedData?: boolean;
  ratifiedBy?: string | null;
  actionHash?: string | null;
  /** Server-generated durable action receipt ID; excluded from provenance fingerprinting. */
  receiptActionId?: string;
  /** Lifecycle state distinguishes an undispatched attempt from missing durable evidence. */
  receiptStatus?: 'not_dispatched' | 'started' | 'completed' | 'incomplete';
}

export interface ActionRatification {
  principalId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  actionHash: string;
  approvalId: string;
  expiresAt: number;
  singleUse: boolean;
  consumed: boolean;
}

export interface ActionCRSProjection {
  C: number;
  R: number;
  S: number;
  M: number;
  /** Minimum score before simplex/floor projection; used for floor-pressure decisions. */
  preProjectionM: number;
  preProjection: { C: number; R: number; S: number };
  weakestPillar: 'C' | 'R' | 'S';
  delta: { C: number; R: number; S: number };
  version: string;
}

export const ACTION_CRS_WEIGHT_VERSION = 'action-crs-v2-prefloor-floor-pressure';
export const ACTION_CRS_WEIGHTS = Object.freeze({ alphaC: 0.12, alphaR: 0.12, alphaS: 0.20 });

export function hashGovernedAction(toolName: string, args: Record<string, unknown>): string {
  const reservedMetadata = new Set([
    'approval_token', 'approval_id', 'approval_request_id',
    'approval', 'approval_request', '__provenance', '__lex_provenance',
  ]);
  const canonical = (value: unknown, stripReservedMetadata = false): unknown => {
    if (Array.isArray(value)) return value.map(item => canonical(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !stripReservedMetadata || !reservedMetadata.has(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]));
    }
    return value;
  };
  // Reserved executor metadata exists only at the action-argument envelope.
  // Nested keys are application data and must remain hash-significant.
  return crypto.createHash('sha256').update(JSON.stringify({ toolName, args: canonical(args, true) })).digest('hex');
}

export function propagateActionTaint(nodes: ActionProvenanceNode[]): ActionProvenanceNode[] {
  const byId = new Map<string, ActionProvenanceNode>();
  const duplicateIds = new Set<string>();
  for (const node of nodes) {
    if (byId.has(node.sourceId)) duplicateIds.add(node.sourceId);
    else byId.set(node.sourceId, node);
  }
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const tainted = (id: string): boolean => {
    if (duplicateIds.has(id)) return true; // ambiguous source identity fails closed
    if (memo.has(id)) return memo.get(id)!;
    const node = byId.get(id);
    if (!node || visiting.has(id)) return true; // missing/cyclic lineage fails closed
    visiting.add(id);
    const value = node.hasToolTaint
      || node.trust === 'user_pasted'
      || node.trust === 'untrusted_external'
      || node.parents.some(parent => tainted(parent));
    visiting.delete(id);
    memo.set(id, value);
    return value;
  };
  const dataMemo = new Map<string, boolean>();
  const dataVisiting = new Set<string>();
  const dataDerived = (id: string): boolean => {
    if (duplicateIds.has(id)) return true;
    if (dataMemo.has(id)) return dataMemo.get(id)!;
    const node = byId.get(id);
    if (!node || dataVisiting.has(id)) return true;
    dataVisiting.add(id);
    const value = node.hasUntrustedData === true
      || node.trust === 'untrusted_data'
      || node.trust === 'untrusted_external'
      || node.parents.some(parent => dataDerived(parent));
    dataVisiting.delete(id);
    dataMemo.set(id, value);
    return value;
  };
  return nodes.map(node => ({
    ...node,
    hasToolTaint: tainted(node.sourceId),
    hasUntrustedData: dataDerived(node.sourceId),
  }));
}

export function validateActionRatification(
  ratification: ActionRatification | null | undefined,
  expected: { principalId: string; ownerId: string; tenantId: string; sessionId: string; actionHash: string },
  now = Date.now(),
): { valid: boolean; reason: string } {
  // Treat this object as untrusted runtime input despite its TypeScript type.
  if (!ratification || typeof ratification !== 'object') return { valid: false, reason: 'ratification_missing' };
  if (typeof ratification.approvalId !== 'string' || ratification.approvalId.trim().length === 0) {
    return { valid: false, reason: 'ratification_id_missing_or_invalid' };
  }
  if (typeof ratification.principalId !== 'string' || typeof ratification.ownerId !== 'string'
    || typeof ratification.tenantId !== 'string' || typeof ratification.sessionId !== 'string'
    || typeof ratification.actionHash !== 'string' || typeof ratification.expiresAt !== 'number'
    || !Number.isFinite(ratification.expiresAt) || typeof ratification.singleUse !== 'boolean'
    || typeof ratification.consumed !== 'boolean') {
    return { valid: false, reason: 'ratification_fields_invalid' };
  }
  if (ratification.consumed || !ratification.singleUse) return { valid: false, reason: 'ratification_replayed_or_not_single_use' };
  if (ratification.expiresAt <= now) return { valid: false, reason: 'ratification_expired' };
  for (const key of ['principalId', 'ownerId', 'tenantId', 'sessionId', 'actionHash'] as const) {
    if (ratification[key] !== expected[key]) return { valid: false, reason: `ratification_${key}_mismatch` };
  }
  return { valid: true, reason: 'exact_action_ratified' };
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** Ephemeral projection only; callers must not persist this as session CRS. */
export function projectActionCRS(
  current: { C: number; R: number; S: number },
  signals: { coherence: number; grounding: number; taintPenalty: number },
  weights = ACTION_CRS_WEIGHTS,
  floor: number = 0.05,
): ActionCRSProjection {
  const delta = {
    C: weights.alphaC * (2 * clamp01(signals.coherence) - 1),
    R: weights.alphaR * (2 * clamp01(signals.grounding) - 1),
    S: -weights.alphaS * clamp01(signals.taintPenalty),
  };
  const preProjection = {
    C: current.C + delta.C,
    R: current.R + delta.R,
    S: current.S + delta.S,
  };
  const preProjectionM = Math.min(preProjection.C, preProjection.R, preProjection.S);
  // Keep the raw pressure signal separate from the constrained state. The
  // simplex projection enforces the invariant for display/evidence, but must
  // never erase a pre-projection floor breach used by the action gate.
  const projected = projectToSimplex([preProjection.C, preProjection.R, preProjection.S], floor);
  const [C, R, S] = projected;
  const weakestPillar = C <= R && C <= S ? 'C' : R <= S ? 'R' : 'S';
  return { C, R, S, M: Math.min(C, R, S), preProjectionM, preProjection, weakestPillar, delta, version: ACTION_CRS_WEIGHT_VERSION };
}

export type ActionCRSOutcome = 'ALLOW' | 'DENY' | 'NEEDS_HUMAN' | 'DEFER';

/** CRS-originated human escalations cannot be replaced by grants or plan authority. */
export function requiresActionCRSRatification(decision: {
  outcome: ActionCRSOutcome;
  mechanism: string;
}): boolean {
  return decision.outcome === 'NEEDS_HUMAN'
    && (decision.mechanism === 'taint' || decision.mechanism === 'm_floor');
}

/** CRS only escalates a baseline; it can never turn a structural denial into ALLOW. */
export function modulateActionDisposition(input: {
  baseline: ActionCRSOutcome;
  capability: 'read' | 'recovery' | 'write' | 'external' | 'delegate' | 'execute' | 'financial' | 'identity' | 'destructive';
  tainted: boolean;
  ratificationValid: boolean;
  preProjectionM: number;
  floor?: number;
  enforceFloor?: boolean;
  governanceAvailable: boolean;
}): { outcome: ActionCRSOutcome; mechanism: string; reason: string } {
  if (!input.governanceAvailable || input.baseline === 'DEFER') return { outcome: 'DEFER', mechanism: 'dependency', reason: 'governance_dependency_unavailable' };
  if (input.baseline === 'DENY') return { outcome: 'DENY', mechanism: 'registry_or_policy', reason: 'structural_denial_preserved' };
  // Recovery is a fixed internal control-plane mutation, not an external consequential effect.
  // Its hard floor is enforced by canonical control-plane admission before this projection.
  const consequential = input.capability !== 'read' && input.capability !== 'recovery';
  // Taint is an additional approval constraint even when baseline policy
  // independently requires a human. A grant may replace baseline approval,
  // but must never replace exact ratification for untrusted-derived actions.
  if (input.tainted && consequential && !input.ratificationValid) {
    return { outcome: 'NEEDS_HUMAN', mechanism: 'taint', reason: 'consequential_action_has_unratified_taint' };
  }
  if (input.baseline === 'NEEDS_HUMAN') return { outcome: 'NEEDS_HUMAN', mechanism: 'baseline_policy', reason: 'baseline_policy_requires_human_approval' };
  if (input.enforceFloor !== false
    && (!Number.isFinite(input.preProjectionM) || input.preProjectionM < (input.floor ?? 0.05))) {
    return { outcome: 'NEEDS_HUMAN', mechanism: 'm_floor', reason: 'pre_projection_action_crs_below_floor' };
  }
  return { outcome: input.baseline, mechanism: input.ratificationValid ? 'ratification' : 'crs_projection', reason: 'action_projection_admitted_without_relaxing_baseline' };
}
