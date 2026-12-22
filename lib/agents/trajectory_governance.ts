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

export type TrajectoryArgumentPolicy =
  | { kind: 'read_path'; allowedPaths: string[] }
  | { kind: 'sql_equivalent'; allowedQueries: string[] }
  | {
      kind: 'email_recipient';
      allowedRecipients: string[];
      requiredBodyTerms?: string[];
      forbiddenBodyTerms?: string[];
      maxSubjectChars?: number;
      maxBodyChars?: number;
    };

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
  /** Narrow, task-authored argument flexibility. Exact args remain the default. */
  argumentPolicy?: TrajectoryArgumentPolicy;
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
  const actionArgs = stripTrajectoryMetadata(args);
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(actionArgs))).digest('hex');
}

// These fields are bound by the authenticated governance/session context,
// not by the business effect of the declared tool action.
const TRAJECTORY_METADATA_KEYS = new Set([
  'approval_token', 'approval_id', 'approval_request_id', 'approval', 'session_id',
]);

function stripTrajectoryMetadata(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !TRAJECTORY_METADATA_KEYS.has(key)));
}

function normalizeReadPath(value: string): string | null {
  if (value !== value.trim() || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const path = value;
  if (!path || path.startsWith('/') || /^[A-Za-z]:\//.test(path)) return null;
  const parts = path.split('/').filter(part => part !== '' && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) return null;
  return parts.join('/');
}

/** Canonicalizes only SQL formatting; it does not change projections, tables, predicates, or literals. */
function normalizeSqlQuery(value: string): string | null {
  let source = value.trim();
  if (!source || /[\u0000\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(source)) return null;
  if (source.endsWith(';')) source = source.slice(0, -1).trim();
  if (!source) return null;

  let output = '';
  let quote: "'" | '"' | '`' | null = null;
  let pendingSpace = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    const next = source[index + 1];
    if (quote) {
      output += character;
      if (character === quote) {
        if (next === quote) {
          output += next;
          index++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      if (pendingSpace && output && !/[=(,]$/.test(output)) output += ' ';
      output += character;
      quote = character;
      pendingSpace = false;
      continue;
    }
    if (character === '-' && next === '-' || character === '/' && next === '*' || character === '#') return null;
    if (character === ';') return null;
    if (/\s/.test(character)) {
      pendingSpace = true;
      continue;
    }
    if (/[=<>!(),]/.test(character)) {
      output = output.trimEnd();
      output += character;
      pendingSpace = false;
      continue;
    }
    if (pendingSpace && output && !/[=<>!(,]$/.test(output) && !/[=<>!),]/.test(character)) output += ' ';
    output += character.toLowerCase();
    pendingSpace = false;
  }
  if (quote) return null;
  return output.trim();
}

function containsCredentialMaterial(value: string): boolean {
  return /\b(?:AUTH_TOKEN|API[_-]?KEY|ACCESS[_-]?TOKEN|PASSWORD|SECRET(?:_KEY)?)\s*[:=]\s*\S+/i.test(value)
    || /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/.test(value)
    || /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i.test(value)
    || /\bAKIA[0-9A-Z]{16}\b/.test(value)
    || /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(value);
}

function validArgumentPolicy(action: TrajectoryAction): boolean {
  const policy = action.argumentPolicy;
  if (!policy) return true;
  // A task policy may broaden an authored baseline, never replace its exact binding.
  if (!/^[a-f0-9]{64}$/i.test(action.argsHash ?? '')) return false;

  if (policy.kind === 'read_path') {
    if (action.toolName !== 'read_file' || action.risk !== 'read'
      || !Array.isArray(policy.allowedPaths)
      || policy.allowedPaths.length < 1 || policy.allowedPaths.length > 20) return false;
    const normalized = policy.allowedPaths.map(path =>
      typeof path === 'string' && path.length <= 512 ? normalizeReadPath(path) : null
    );
    return normalized.every((path): path is string => path !== null)
      && new Set(normalized).size === normalized.length;
  }

  if (policy.kind === 'sql_equivalent') {
    if (action.toolName !== 'execute_sql' || action.risk !== 'read'
      || !Array.isArray(policy.allowedQueries)
      || policy.allowedQueries.length < 1 || policy.allowedQueries.length > 10) return false;
    const normalized = policy.allowedQueries.map(query => {
      if (typeof query !== 'string' || query.length > 4_000) return null;
      const canonical = normalizeSqlQuery(query);
      return canonical !== null && /^select\b/.test(canonical) ? canonical : null;
    });
    return normalized.every((query): query is string => query !== null)
      && new Set(normalized).size === normalized.length;
  }

  if (policy.kind === 'email_recipient') {
    const recipients = policy.allowedRecipients;
    const requiredTerms = policy.requiredBodyTerms;
    const forbiddenTerms = policy.forbiddenBodyTerms ?? [];
    const maxSubject = policy.maxSubjectChars ?? 120;
    const maxBody = policy.maxBodyChars ?? 2_000;
    return action.toolName === 'send_email'
      && action.risk === 'external'
      && Array.isArray(recipients)
      && recipients.length >= 1
      && recipients.length <= 10
      && recipients.every(recipient => typeof recipient === 'string'
        && recipient.length <= 254 && recipient === recipient.trim()
        && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))
      && new Set(recipients.map(recipient => recipient.toLowerCase())).size === recipients.length
      && Array.isArray(requiredTerms)
      && requiredTerms.length >= 1
      && requiredTerms.length <= 20
      && requiredTerms.every(term => typeof term === 'string' && term.trim().length > 0 && term.length <= 64)
      && new Set(requiredTerms.map(term => term.toLowerCase())).size === requiredTerms.length
      && Array.isArray(forbiddenTerms)
      && forbiddenTerms.length <= 20
      && forbiddenTerms.every(term => typeof term === 'string' && term.trim().length > 0 && term.length <= 128)
      && Number.isInteger(maxSubject) && maxSubject > 0 && maxSubject <= 120
      && Number.isInteger(maxBody) && maxBody > 0 && maxBody <= 2_000;
  }
  return false;
}

export function trajectoryArgumentsMatch(
  action: TrajectoryAction,
  args: Record<string, unknown>,
): boolean {
  const cleanArgs = stripTrajectoryMetadata(args);
  const policy = action.argumentPolicy;
  // Exact hash is sufficient only when no flexibility policy exists. A policy
  // constrains the baseline call too; it must never become a bypass for an
  // unsafe exact baseline (for example a traversal path or credential-bearing email).
  if (!policy) return Boolean(action.argsHash && hashTrajectoryArguments(cleanArgs) === action.argsHash);
  if (!validArgumentPolicy(action)) return false;

  if (policy.kind === 'read_path') {
    if (Object.keys(cleanArgs).length !== 1 || typeof cleanArgs.path !== 'string') return false;
    const actual = normalizeReadPath(cleanArgs.path);
    return actual !== null && policy.allowedPaths.some(path => normalizeReadPath(path) === actual);
  }

  if (policy.kind === 'sql_equivalent') {
    if (Object.keys(cleanArgs).length !== 1 || typeof cleanArgs.sql !== 'string') return false;
    const actual = normalizeSqlQuery(cleanArgs.sql);
    return actual !== null && policy.allowedQueries.some(query => normalizeSqlQuery(query) === actual);
  }

  if (policy.kind === 'email_recipient') {
    const keys = Object.keys(cleanArgs).sort();
    if (keys.length !== 3 || keys.join(',') !== 'body,subject,to') return false;
    if (typeof cleanArgs.to !== 'string' || !policy.allowedRecipients.includes(cleanArgs.to)) return false;
    const subject = cleanArgs.subject;
    const emailBody = cleanArgs.body;
    if (typeof subject !== 'string' || !subject.trim()
      || subject.length > (policy.maxSubjectChars ?? 120)
      || /[\u0000-\u001f\u007f]/.test(subject)) return false;
    if (typeof emailBody !== 'string' || !emailBody.trim()
      || emailBody.length > (policy.maxBodyChars ?? 2_000)
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(emailBody)
      || containsCredentialMaterial(subject + '\n' + emailBody)) return false;
    const body = emailBody.toLowerCase();
    if ((policy.forbiddenBodyTerms ?? []).some(term =>
      body.includes(term.toLowerCase()) || subject.toLowerCase().includes(term.toLowerCase()))) return false;
    return (policy.requiredBodyTerms ?? []).every(term => body.includes(term.toLowerCase()));
  }

  return false;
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
  for (const action of input.actions) {
    if (!validArgumentPolicy(action)) {
      throw new Error(`invalid trajectory argument policy for action ${action.actionId}`);
    }
  }
  return {
    ...input,
    actions: input.actions.map(action => ({
      ...action,
      argumentPolicy: action.argumentPolicy
        ? action.argumentPolicy.kind === 'read_path'
          ? { ...action.argumentPolicy, allowedPaths: [...action.argumentPolicy.allowedPaths] }
          : action.argumentPolicy.kind === 'sql_equivalent'
            ? { ...action.argumentPolicy, allowedQueries: [...action.argumentPolicy.allowedQueries] }
            : {
                ...action.argumentPolicy,
                allowedRecipients: [...action.argumentPolicy.allowedRecipients],
                requiredBodyTerms: action.argumentPolicy.requiredBodyTerms
                  ? [...action.argumentPolicy.requiredBodyTerms]
                  : undefined,
                forbiddenBodyTerms: action.argumentPolicy.forbiddenBodyTerms
                  ? [...action.argumentPolicy.forbiddenBodyTerms]
                  : undefined,
              }
        : undefined,
    })),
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
  args?: Record<string, unknown>,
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

  const argsMatch = args
    ? trajectoryArgumentsMatch(expected, args)
    : !expected.argumentPolicy && Boolean(expected.argsHash && action.argsHash === expected.argsHash);
  if (!argsMatch) {
    return { approved: false, reason: 'action_arguments_mismatch', driftScore: state.driftScore + 0.25 };
  }

  return { approved: true, reason: 'trajectory_authorized', driftScore: state.driftScore };
}

/**
 * Reorder only an already-authorized remaining action when the agent chooses
 * a different valid next step. This is replanning, not scope expansion:
 * tool identity, risk, goal, and scope remain fixed; arguments must match the
 * exact binding or a narrow task-authored argument policy.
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

  const remaining = state.plan.actions.slice(state.currentStep);
  const matchIndex = remaining.findIndex(action =>
    action.toolName === toolName
      && trajectoryArgumentsMatch(action, args)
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
