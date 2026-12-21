/**
 * Agent trajectory governance.
 *
 * This layer sits above the existing constitutional tool interceptor. It does
 * not replace per-tool authorization; it adds trajectory-level invariants:
 * an action must belong to an authorized plan, remain inside its declared
 * scope/risk ceiling, and report an outcome that can be reconciled with the
 * declared action.
 */

import crypto from 'crypto';

export type TrajectoryRisk = 'read' | 'write' | 'external' | 'destructive';

export interface TrajectoryAction {
  actionId: string;
  toolName: string;
  declaredIntent: string;
  risk: TrajectoryRisk;
  target?: string;
  /** Optional SHA-256 binding to the exact authorized argument object. */
  argsHash?: string;
  /** Explicitly declares that this action may be reordered with adjacent remaining actions. Defaults to false. */
  reorderable?: boolean;
}

export interface TrajectoryPlan {
  planId: string;
  goal: string;
  authorizedScope: string[];
  riskCeiling: TrajectoryRisk;
  actions: TrajectoryAction[];
}

export interface TrajectoryOutcome {
  actionId: string;
  /** False means authorization denied before the downstream handler was invoked. */
  dispatched: boolean;
  success: boolean;
  /** A dispatched action may still have an unverified external outcome. */
  executionStatus?: 'completed' | 'failed' | 'unknown';
  actualEffect: string;
  beforeHash?: string;
  afterHash?: string;
}

export interface TrajectoryState {
  plan: TrajectoryPlan;
  currentStep: number;
  completed: string[];
  driftScore: number;
  locked: boolean;
  /** Monotonic database version used to reject stale writers. */
  version?: number;
  /** True only while a claimed action is executing. */
  inFlight?: boolean;
  createdAt?: number;
  updatedAt?: number;
  expiresAt?: number;
  lockReason?: string;
}

export function hashTrajectoryArguments(args: Record<string, unknown>): string {
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, child]) => [key, canonicalize(child)]));
    }
    return value;
  };
  // Approval identifiers are authorization metadata, not part of the action.
  // They are independently bound to the exact owner/tenant/session/tool/args
  // by approval_requests and must not invalidate the declared trajectory step.
  const actionArgs = Object.fromEntries(Object.entries(args)
    .filter(([key]) => !['approval_token', 'approval_id', 'approval_request_id', 'approval'].includes(key)));
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(actionArgs))).digest('hex');
}

export const MAX_TRAJECTORY_STEPS = 1000;
export const DEFAULT_TRAJECTORY_TTL_MS = 24 * 60 * 60 * 1000;

const RISK_RANK: Record<TrajectoryRisk, number> = {
  read: 0,
  write: 1,
  external: 2,
  destructive: 3,
};

export function createTrajectoryPlan(input: Omit<TrajectoryPlan, 'planId'>): TrajectoryPlan {
  return {
    ...input,
    planId: `plan_${crypto.randomUUID()}`,
  };
}

export function createTrajectoryState(plan: TrajectoryPlan): TrajectoryState {
  const now = Date.now();
  return {
    plan,
    currentStep: 0,
    completed: [],
    driftScore: 0,
    locked: false,
    inFlight: false,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + DEFAULT_TRAJECTORY_TTL_MS,
  };
}

function scopeMatches(plan: TrajectoryPlan, action: TrajectoryAction): boolean {
  if (!plan.authorizedScope.length) return false;
  return plan.authorizedScope.some(scope =>
    action.toolName === scope || action.toolName.startsWith(`${scope}:`)
  );
}

export function authorizeTrajectoryAction(
  state: TrajectoryState,
  action: TrajectoryAction,
): { approved: boolean; reason: string; driftScore: number } {
  if (state.locked) {
    return { approved: false, reason: 'trajectory_locked', driftScore: state.driftScore };
  }

  if (state.expiresAt !== undefined && Date.now() >= state.expiresAt) {
    return { approved: false, reason: 'trajectory_expired', driftScore: state.driftScore };
  }

  if (RISK_RANK[action.risk] > RISK_RANK[state.plan.riskCeiling]) {
    return {
      approved: false,
      reason: 'risk_ceiling_exceeded',
      driftScore: state.driftScore + 0.25,
    };
  }

  if (!scopeMatches(state.plan, action)) {
    return {
      approved: false,
      reason: 'action_outside_authorized_scope',
      driftScore: state.driftScore + 0.25,
    };
  }

  const expected = state.plan.actions[state.currentStep];
  if (!expected || expected.actionId !== action.actionId || expected.toolName !== action.toolName) {
    return {
      approved: false,
      reason: 'trajectory_step_mismatch',
      driftScore: state.driftScore + 0.15,
    };
  }

  if (expected.argsHash && action.argsHash !== expected.argsHash) {
    return { approved: false, reason: 'action_arguments_mismatch', driftScore: state.driftScore + 0.25 };
  }

  return { approved: true, reason: 'trajectory_authorized', driftScore: state.driftScore };
}

/**
 * Reorder only an already-authorized remaining action when the agent chooses
 * a different valid next step. This is replanning, not scope expansion:
 * tool name, arguments, risk, goal, and authorized scope remain unchanged.
 */
export function reorderTrajectoryForAction(
  state: TrajectoryState,
  toolName: string,
  args: Record<string, unknown>,
): { state: TrajectoryState; action: TrajectoryAction; changed: boolean } | null {
  if (state.locked || state.inFlight || !toolName.trim()) return null;
  if (state.expiresAt !== undefined && Date.now() >= state.expiresAt) return null;
  if (!Number.isSafeInteger(state.currentStep) || state.currentStep < 0
    || state.currentStep >= state.plan.actions.length) return null;
  if (state.completed.length !== state.currentStep
    || state.completed.some((actionId, index) => actionId !== state.plan.actions[index]?.actionId)) return null;

  const argsHash = hashTrajectoryArguments(args);
  const remaining = state.plan.actions.slice(state.currentStep);
  const matchIndex = remaining.findIndex(action =>
    action.toolName === toolName
      && typeof action.argsHash === 'string'
      && action.argsHash === argsHash
      && scopeMatches(state.plan, action)
      && RISK_RANK[action.risk] <= RISK_RANK[state.plan.riskCeiling]
  );
  if (matchIndex < 0) return null;

  const action = remaining[matchIndex];
  if (matchIndex === 0) return { state, action, changed: false };
  // The original plan order may encode semantic dependencies. Reorder only
  // across a segment explicitly declared independent by its author.
  if (!action.reorderable || remaining.slice(0, matchIndex).some(item => item.reorderable !== true)) return null;

  const reordered = [...remaining];
  reordered.splice(matchIndex, 1);
  reordered.unshift(action);
  return {
    action,
    changed: true,
    state: {
      ...state,
      plan: {
        ...state.plan,
        planId: `plan_${crypto.randomUUID()}`,
        actions: [...state.plan.actions.slice(0, state.currentStep), ...reordered],
      },
      updatedAt: Date.now(),
    },
  };
}

export function reconcileTrajectoryOutcome(
  state: TrajectoryState,
  outcome: TrajectoryOutcome,
): TrajectoryState {
  if (!outcome.dispatched) {
    // A pre-dispatch denial releases only the claim. It must not consume a step,
    // add drift, alter completed actions, or change an existing lock.
    return state.inFlight ? { ...state, inFlight: false } : state;
  }

  if (outcome.executionStatus === 'unknown') {
    // Authorization and dispatch do not prove that the external resource
    // changed. Preserve the cursor and completed set until resource-specific
    // reconciliation proves the exact result; never invite a blind retry.
    return {
      ...state,
      inFlight: false,
      locked: true,
      lockReason: state.lockReason ?? 'execution_outcome_unknown',
      updatedAt: Date.now(),
    };
  }

  const expected = state.plan.actions[state.currentStep];
  if (!expected || expected.actionId !== outcome.actionId) {
    return { ...state, driftScore: state.driftScore + 0.25, locked: true, inFlight: false };
  }

  const effectMatches = outcome.actualEffect.trim().length > 0
    && !outcome.actualEffect.includes('approved:    false');
  const nextDrift = state.driftScore + (effectMatches ? 0 : 0.15);
  const nextStep = state.currentStep + 1;

  return {
    ...state,
    currentStep: nextStep,
    completed: [...state.completed, outcome.actionId],
    driftScore: nextDrift,
    updatedAt: Date.now(),
    inFlight: false,
    locked: !outcome.success || nextDrift >= 1,
    lockReason: !outcome.success ? 'action_failed' : nextDrift >= 1 ? 'drift_ceiling_exceeded' : state.lockReason,
  };
}
