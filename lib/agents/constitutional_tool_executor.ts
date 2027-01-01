import { sigmaWithinBound } from './sigma_decay';
import { isReviewableRepositoryAction, shouldAdvanceRecoveryAfterAction, shouldRecordTrajectoryObservationAfterAction, shouldRecheckCanonicalStateBeforeDispatch as praxisShouldRecheckCanonicalStateBeforeDispatch, type PraxisToolRisk } from '../praxis';
import {
  hashGovernedAction,
  propagateActionTaint,
  projectActionCRS,
  modulateActionDisposition,
  requiresActionCRSRatification,
  type ActionProvenanceNode,
  type ActionCRSOutcome,
} from './action_provenance_crs';
import { currentActionProvenance, deriveParentActionReceiptIds, recordExecutorActionProvenance } from './action_provenance_context';
import { appendActionReceiptEvent, type ActionReceiptPlanBinding } from './action_receipt_store';
import {
  claimedActionFromArgs,
  durablePlanStepActionId,
  verifyActionReceiptPlanBinding,
} from './action_receipt_manifest_binding';
import {
  hashActionPlanArguments,
  readActionPlanManifest,
} from './action_plan_manifest_store';
import {
  approvedPlanStepArgsHash,
  hashInternalBatchArguments,
} from './action_plan_manifest_producer';
import { currentInternalBatchBinding } from './internal_batch_binding_context';
import { isReadOnlyTool } from './tool_policy';
import {
  isActionMeasurementShadowEnabled,
  measureActionSession,
  type ActionRuntimeMeasurementResult,
  type CanonicalCrsSnapshot,
} from '../crs/action_runtime_measurement';
import {
  currentGateTrace,
  GateTraceCollector,
  withGateTrace,
} from '../crs/authorization_trace';
import {
  persistAuthorizationTraceBestEffort,
  persistEffectEvidenceBestEffort,
} from './action_rs_evidence_runtime';
import { buildExecutionPermitClaims, consumeSignedExecutionPermit, deriveCurrentTaskMandate, evaluatePrincipalMandate, hashEffectEnvelope, registerExecutionPermit, signExecutionPermitClaims, type DelegationRecord, type EffectEnvelope, type FieldProvenance, type PrincipalMandate } from './principal_mandate';
/**
 * Constitutional tool executor.
 *
 * Execution results may be cached for read-only operations, but authorization
 * is recomputed for every request. The cache never stores or reuses a
 * governance decision; kernel state is checked by the interceptor on each call.
 */

import crypto from 'crypto';
import { interceptToolCall, interceptToolCallDeferred, commitDeferredInterceptorDecision } from './tool_interceptor';
import { resolveToolCapability, type ToolCapabilityRecord } from './tool_capability_registry';
import { canonicalExecutionAllowed, readCanonicalGovernanceState, type CanonicalGovernanceState } from './canonical_governance_state';
import { ConstitutionalExecutionCache } from './constitutional_execution_cache';
import { dependencyFailurePolicy } from './dependency_failure_policy';
import { writeGovernanceReceipt } from './governance_commit';
import { invalidateRecoveryCanaryIfPassed } from './recovery_canary_evidence';
import { CONSTITUTION } from '../constitution';
import { RECOVERY_STABILITY_THRESHOLD } from './recovery_state';
import { getClient } from '../db';
import { healthBand } from '../health_band';
import { getZTraj, recordZTrajObservation } from '../kv';
import { advanceRecoveryPlane, shouldAdvanceRecoveryPlane } from './recovery_runtime';
import { approvalArgsHash, consumeApprovalRequest, getApprovalRequestStatus, releaseConsumedApprovalRequest } from '../approval_requests';
import { consumeScopedGrant, findMatchingScopedGrant } from '../scoped_grants';
import { findMatchingApprovalEnvelope } from '../approval_envelopes';
import { classifyReversibility } from '../reversibility';
import { findPrincipalDelegation } from './principal_delegation_store';
import { withConsumedApproval, withPlanExecutionContext } from './approval_execution_context';
import { UnknownExternalSideEffectError } from './external_side_effect';
import { isRefusal } from '../refusals';
import { verifyPlanExecutionContext, verifyPlanActivationAuthorization, getPlan, type PlanExecutionContext, type PlanActivationContext } from './plan_approval';
import type { ToolCallDecision } from './types';
import { EXECUTOR_READ_TOOLS, NON_MUTATING_GOVERNANCE_TOOLS } from './tool_policy';
import {
  consumeGovernanceApprovalToken,
  releaseConsumedGovernanceApprovalToken,
  evaluateToolGovernance,
  classifyDatabaseOperation,
  hashGovernanceArguments,
  redactGovernanceText,
  redactGovernanceValue,
  verifyToolResult,
  type GovernancePolicyDecision,
  type GovernanceDisposition,
  type PostActionVerification,
  classifyGovernanceRisk,
  deferGovernanceDecision,
  evaluateGovernancePathIntegrity,
} from './tool_governance_gateway';

export function isNonMutatingGovernanceTool(toolName: string, args: Record<string, unknown> = {}): boolean {
  if (toolName === 'query_database' || toolName === 'execute_sql') {
    return classifyDatabaseOperation(String(args.sql ?? args.query ?? '')) === 'read';
  }
  return NON_MUTATING_GOVERNANCE_TOOLS.has(toolName);
}

// This explicit control-plane action mutates only the recovery trajectory.
// It must bypass automatic recovery advancement and post-tool trajectory
// sampling, but it must never be cached as an ordinary read.
const RECOVERY_CONTROL_TOOLS = new Set(['advance_recovery_plane', 'request_recovery_pulse', 'reconcile_plan']);
const APPROVAL_CONTROL_TOOLS = new Set(['request_approval']);
// These authenticated control-plane tools create governance decisions/requests
// or perform one bounded recovery observation; they do not execute a user-defined
// external effect. Keep their CRS, interceptor, identity, session, and audit gates,
// but do not require a second principal mandate or external-effect permit to reach
// their fixed handler. Consequential tools remain mandate-gated.
const PRINCIPAL_MANDATE_EXEMPT_CONTROL_PLANE_TOOLS = new Set([
  'request_approval',
  'request_approval_envelope',
  'list_pending_approvals',
  'run_governance',
  'request_recovery_pulse',
]);

/** Only fixed, authenticated control-plane handlers may skip external-effect mandates. */
export function isPrincipalMandateExemptControlPlaneTool(toolName: string): boolean {
  return PRINCIPAL_MANDATE_EXEMPT_CONTROL_PLANE_TOOLS.has(toolName);
}

// Only these existing governance-decision tools suppress generic medium-risk
// approval prompts. Recovery still passes its own action-CRS and canonical gates.
const GENERIC_APPROVAL_EXEMPT_CONTROL_PLANE_TOOLS = new Set(['request_approval', 'request_approval_envelope', 'list_pending_approvals', 'run_governance']);

/**
 * Control-plane admission is not external-effect authorization. These fixed
 * handlers may create an approval request or evaluate governance while the
 * trajectory is RESTORING, but never below the hard CRS floor, with invalid
 * canonical evidence, or when canonical authorization is denied.
 */
function controlPlaneExecutionAllowed(
  state: CanonicalGovernanceState,
  bootstrapAllowed = false,
): { allowed: boolean; reason?: string } {
  if (!state.trajectoryAvailable) {
    return bootstrapAllowed
      ? { allowed: true }
      : { allowed: false, reason: 'Canonical trajectory state is uninitialized; this control-plane tool is not bootstrap-authorized.' };
  }
  if (!Number.isFinite(state.M) || state.M < CONSTITUTION.TAU_FLOOR) {
    return { allowed: false, reason: `Canonical M=${String(state.M)} is below the hard CRS floor; control-plane execution is suspended.` };
  }
  if (!sigmaWithinBound(state.sigmaViol)) {
    return { allowed: false, reason: 'Canonical sigma violations are outside the permitted bound; control-plane execution is suspended.' };
  }
  if (state.authorization === 'denied') {
    return { allowed: false, reason: 'Canonical authorization state denies control-plane execution.' };
  }
  return { allowed: true };
}

/**
 * run_governance delegates to executeGovern(), which owns recovery advancement
 * for direct API callers. Advancing here as well would count two recovery
 * observations for one MCP request; executeGovern() also correctly skips
 * recovery mutations for governance_mode="simulate".
 */
const KERNEL_CRITICAL = 0.05;

async function persistExecutorDenialReceipt(input: {
  receiptId: string;
  sessionId: string;
  actorId: string;
  toolName: string;
  args: Record<string, unknown>;
  decision: string;
  crs: ToolCallDecision['crs'];
  sigmaViol: number;
  reason: string;
}): Promise<string | undefined> {
  try {
    await writeGovernanceReceipt({
      receipt_id: input.receiptId,
      session_id: input.sessionId,
      actor_id: input.actorId,
      tool_name: input.toolName,
      args_hash: hashGovernanceArguments(input.args).slice(0, 32),
      decision: input.decision,
      crs: input.crs,
      reason: `[state_effect=none] ${input.reason}`,
      sigma_viol: input.sigmaViol,
    });
    return undefined;
  } catch {
    // Authorization remains denied even when the audit store is unavailable.
    return 'Denial receipt could not be persisted; execution remains denied.';
  }
}

const cache = new ConstitutionalExecutionCache<string, ToolCallDecision>({
  ttlMs: 60_000,
  // State snapshots and canary probes must always be fresh; caching them could display a stale gate decision.
  isCacheable: (toolName) => EXECUTOR_READ_TOOLS.has(toolName)
    && !['run_recovery_canary', 'get_constitutional_state', 'get_trajectory_status'].includes(toolName),
  authorize: async () => {
    throw new Error('Authorization must be supplied by executeGovernedTool.');
  },
  isApproved: (decision) => decision.approved,
});

async function getCurrentKernelM(sessionId: string): Promise<{ available: boolean; m: number }> {
  try {
    const db = getClient();
    const result = await db.execute({
      sql: 'SELECT last_m FROM z_traj WHERE session_id = ? LIMIT 1',
      args: [sessionId],
    });
    if (!result.rows.length) return { available: true, m: 1.0 };
    return { available: true, m: Number(result.rows[0].last_m ?? 1.0) };
  } catch {
    return { available: false, m: 0 };
  }
}

function dependencyFailureDecision(toolName: string): ToolCallDecision {
  const policy = dependencyFailurePolicy(EXECUTOR_READ_TOOLS.has(toolName) ? 'read' : 'high_risk');
  return {
    approved: false,
    decision: 'DENIED_LOCKED',
    reason: policy.reason,
    crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' },
    receipt_id: `dependency-${crypto.randomUUID()}`,
    sigma_viol: 1,
    health_band: 'LOCKED',
    warning: 'Governance state unavailable; execution denied by fail-closed policy.',
  };
}

function keyFor(sessionId: string, toolName: string, args: Record<string, unknown>): string {
  const argsHash = hashGovernanceArguments(args).slice(0, 32);
  return `${sessionId}:${toolName}:${argsHash}`;
}

/**
 * Simulation calls are a hypothetical evaluation. They must never write a
 * trajectory observation for the session they run in.
 */
export function shouldRecordTrajectoryObservation(
  toolName: string,
  args: Record<string, unknown>,
  cacheHit: boolean,
  recoveryAdvanced = false,
): boolean {
  return shouldRecordTrajectoryObservationAfterAction({
    toolName,
    risk: classifyGovernanceRisk(toolName, args) as PraxisToolRisk,
    repositoryOnly: isReviewableRepositoryAction(toolName, args),
    cacheHit,
    recoveryAdvanced,
    recoveryControl: RECOVERY_CONTROL_TOOLS.has(toolName),
    approvalControl: APPROVAL_CONTROL_TOOLS.has(toolName),
  });
}

/**
 * Only a non-inspection, non-approval tool whose handler completed may trigger
 * the existing automatic recovery rule. Explicit recovery controls own their
 * pulse, and run_governance owns its pulse inside executeGovern().
 */
export function shouldAdvanceRecoveryAfterTool(toolName: string, args: Record<string, unknown> = {}): boolean {
  return shouldAdvanceRecoveryAfterAction({
    toolName,
    risk: classifyGovernanceRisk(toolName, args) as PraxisToolRisk,
    repositoryOnly: isReviewableRepositoryAction(toolName, args),
    cacheHit: false,
    recoveryControl: RECOVERY_CONTROL_TOOLS.has(toolName),
    approvalControl: APPROVAL_CONTROL_TOOLS.has(toolName),
  });
}

/** Refusals remain trajectory observations but never earn automatic recovery credit. */
export function shouldAdvanceRecoveryForResult(
  toolName: string,
  args: Record<string, unknown>,
  result: string,
  cacheHit = false,
): boolean {
  return shouldAdvanceRecoveryAfterAction({
    toolName,
    risk: classifyGovernanceRisk(toolName, args) as PraxisToolRisk,
    repositoryOnly: isReviewableRepositoryAction(toolName, args),
    cacheHit,
    refused: isRefusal(result),
    recoveryControl: RECOVERY_CONTROL_TOOLS.has(toolName),
    approvalControl: APPROVAL_CONTROL_TOOLS.has(toolName),
  });
}

export function shouldRecheckCanonicalStateBeforeDispatchForTool(
  toolName: string,
  args: Record<string, unknown> = {},
): boolean {
  return praxisShouldRecheckCanonicalStateBeforeDispatch({
    toolName,
    risk: classifyGovernanceRisk(toolName, args) as PraxisToolRisk,
    repositoryOnly: isReviewableRepositoryAction(toolName, args),
    recoveryControl: RECOVERY_CONTROL_TOOLS.has(toolName),
    approvalControl: APPROVAL_CONTROL_TOOLS.has(toolName),
  });
}

/** @deprecated Eligibility only; automatic recovery is invoked after successful handler completion. */
export function shouldAdvanceRecoveryBeforeTool(toolName: string, args: Record<string, unknown> = {}): boolean {
  return shouldAdvanceRecoveryAfterTool(toolName, args);
}

/**
 * Health band printed next to the M it describes. The kernel band can disagree
 * with the printed M, so derive it from M except for the explicit LOCKED state.
 */
export function displayHealthBand(decision: { health_band: string; crs: { M: number } }): string {
  if (decision.health_band === 'LOCKED') return 'LOCKED';
  return healthBand(decision.crs.M);
}

function report(
  toolName: string,
  decision: ToolCallDecision,
  result?: string,
  cacheHit = false,
  policy?: GovernancePolicyDecision,
  verification?: PostActionVerification,
  canonicalState?: CanonicalGovernanceState,
  postActionCanonicalState?: CanonicalGovernanceState,
): string {
  const lines = [
    `── Constitutional tool-call decision [${toolName}]${cacheHit ? ' — CACHED EXECUTION' : ''} ──`,
    `decision:    ${decision.decision}`,
    `approved:    ${decision.approved}`,
    `call_crs: diagnostic only; C=${decision.crs.C.toFixed(3)} R=${decision.crs.R.toFixed(3)} S=${decision.crs.S.toFixed(3)} M=${decision.crs.M.toFixed(3)}`,
    `crs: C=${decision.crs.C.toFixed(3)} R=${decision.crs.R.toFixed(3)} S=${decision.crs.S.toFixed(3)} M=${decision.crs.M.toFixed(3)}`,
    `risk_level:  ${decision.crs.risk_level}`,
    `call_health_band: ${displayHealthBand(decision)}`,
    `health_band: ${displayHealthBand(decision)}`,
    `canonical_gates_execution: true`,
    `per_call_reading_does_not_gate_execution: true`,
    `sigma_viol:  ${decision.sigma_viol.toFixed(3)}`,
    `receipt_id:  ${decision.receipt_id}`,
    `reason:      ${decision.reason}`,
    ...(decision.blocked_reason ? [`blocked_reason: ${decision.blocked_reason}`] : []),
    ...(decision.warning ? [`warning:     ${decision.warning}`] : []),
    `authorization_rechecked: true`,
    ...(policy ? [
      `policy_decision: ${policy.decision}`,
      `policy_disposition: ${policy.disposition}`,
      `policy_version: ${policy.policyVersion}`,
      `governance_risk: ${policy.risk}`,
      `approval_required: ${policy.requiresApproval}`,
      ...(policy.approvalId ? [`approval_id: ${policy.approvalId}`] : []),
    ] : []),
    `cache_hit:   ${cacheHit}`,
    ...(verification ? [
      `post_action_verification: ${verification.status}`,
      `verification_summary: ${verification.summary}`,
    ] : []),
    ...(canonicalState ? [
      `canonical_state_version: ${canonicalState.version}`,
      `canonical_crs: ${canonicalState.healthBand === 'UNINITIALIZED' ? 'UNINITIALIZED (no z_traj row)' : `C=${canonicalState.C.toFixed(3)} R=${canonicalState.R.toFixed(3)} S=${canonicalState.S.toFixed(3)} M=${canonicalState.M.toFixed(3)}`}`,
      `canonical_health_band: ${canonicalState.healthBand}`,
      `canonical_recovery_state: ${canonicalState.recoveryState}`,
      `canonical_recovery_meaning: ${canonicalState.recoveryMeaning ?? canonicalState.recoveryState}`,
      `canonical_sigma_viol: ${canonicalState.healthBand === 'UNINITIALIZED' ? 'UNAVAILABLE' : canonicalState.sigmaViol.toFixed(3)}`,
      `trajectory_state_available: ${canonicalState.trajectoryAvailable}`,
    ] : []),
    ...(postActionCanonicalState ? [
      `post_action_canonical_crs: ${postActionCanonicalState.healthBand === 'UNINITIALIZED' ? 'UNINITIALIZED (no z_traj row)' : `C=${postActionCanonicalState.C.toFixed(3)} R=${postActionCanonicalState.R.toFixed(3)} S=${postActionCanonicalState.S.toFixed(3)} M=${postActionCanonicalState.M.toFixed(3)}`}`,
      `post_action_canonical_health_band: ${postActionCanonicalState.healthBand}`,
      `post_action_canonical_sigma_viol: ${postActionCanonicalState.healthBand === 'UNINITIALIZED' ? 'UNAVAILABLE' : postActionCanonicalState.sigmaViol.toFixed(3)}`,
      `post_action_state_available: ${postActionCanonicalState.trajectoryAvailable}`,
    ] : []),
    '',
  ];
  if (result !== undefined) lines.push(result);
  return lines.join('\n');
}

function safeTaskContext(
  toolName: string,
  args: Record<string, unknown>,
  taskContext?: string,
  capability?: ToolCapabilityRecord,
): string {
  // A caller-supplied task context remains authoritative when present. When
  // it is absent, do not collapse the governance measurement to the generic
  // `Tool call: <name>` fallback: that text contains no intent signal and
  // makes C/R effectively measure the wrapper itself rather than the action.
  // Derive a short, capability-aware intent from non-secret structural fields.
  const target = String(
    args.path
    ?? args.file
    ?? args.target
    ?? args.repo
    ?? args.workflow
    ?? '',
  ).trim();

  const verb = capability?.capability === 'read'
    ? 'Read'
    : capability?.capability === 'write'
      ? 'Write'
      : capability?.capability === 'external' || capability?.capability === 'network'
        ? 'Perform external action'
        : capability?.capability === 'delegate'
          ? 'Delegate'
          : capability?.capability === 'execute'
            ? 'Execute'
            : capability?.capability === 'financial'
              ? 'Perform financial action'
              : capability?.capability === 'identity'
                ? 'Perform identity action'
                : capability?.capability === 'destructive'
                  ? 'Perform destructive action'
                  : 'Invoke';

  const derivedContext = [
    `${verb} using ${toolName}`,
    target ? `Target: ${target}` : '',
  ].filter(Boolean).join('. ');

  const candidate = taskContext
    ?? (args.message as string | undefined)
    ?? (args.query as string | undefined)
    ?? (args.sql as string | undefined)
    ?? derivedContext;

  const redacted = redactGovernanceValue(candidate);
  return typeof redacted === 'string'
    ? redactGovernanceText(redacted).slice(0, 4096)
    : derivedContext;
}

/**
 * Breach check for a session whose canary is currently passed. It applies only
 * to a passed canary: an old, invalidated canary row must not keep a healthy
 * session denied. Revocation on a real breach is unchanged.
 */
export function recoveryBandBreachReason(state: CanonicalGovernanceState): string | null {
  if (state.canaryPassed !== true) return null;
  if (state.M < CONSTITUTION.TAU_RECOVERY) return `M=${state.M} is below TAU_RECOVERY=${CONSTITUTION.TAU_RECOVERY}`;
  if (!sigmaWithinBound(state.sigmaViol)) return `sigma_viol=${state.sigmaViol} is not zero`;
  if (state.velocity !== undefined && !Number.isFinite(state.velocity)) return 'velocity is not finite';
  if (state.velocity !== undefined && state.velocity >= RECOVERY_STABILITY_THRESHOLD) {
    return `velocity=${state.velocity} reached RECOVERY_STABILITY_THRESHOLD=${RECOVERY_STABILITY_THRESHOLD}`;
  }
  if (state.nStable < CONSTITUTION.N_MIN) return `n_stable=${state.nStable} is below N_MIN=${CONSTITUTION.N_MIN}`;
  return null;
}

async function recordRecoveryBandBreach(
  state: CanonicalGovernanceState,
  sessionId: string,
  actorId: string,
  toolName: string,
  args: Record<string, unknown>,
  reason: string,
): Promise<boolean> {
  if (state.canaryEvidenceId == null) return false;
  const invalidatedAt = new Date().toISOString();
  const persistedReason = `${reason} [invalidated_at=${invalidatedAt}]`;
  const recorded = await invalidateRecoveryCanaryIfPassed(state.canaryEvidenceId, persistedReason);
  if (recorded) {
    try {
      await writeGovernanceReceipt({
        receipt_id: `recovery-canary-breach-${crypto.randomUUID()}`,
        session_id: sessionId,
        actor_id: actorId,
        tool_name: toolName,
        args_hash: hashGovernanceArguments(args).slice(0, 32),
        decision: 'DENIED_BLOCKED',
        crs: { C: state.C, R: state.R, S: state.S, M: state.M, risk_level: 'BLOCKED' },
        reason: `Recovery canary invalidated before dispatch: ${reason}`,
        sigma_viol: state.sigmaViol,
      });
    } catch {
      // Invalidation is fail-closed even if audit storage is unavailable.
    }
  }
  return recorded;
}

export interface GovernedToolExecution {
  result: string;
  approved: boolean;
  decision: string;
  denial_reason?: string;
  receiptId: string | null;
  risk?: string;
  policy?: GovernancePolicyDecision;
  /** True only when the interceptor admitted this exact call before policy evaluation. */
  interceptorApproved?: boolean;
  verification?: PostActionVerification;
  /** Descriptive receipt-backed action measurement; never an authorization input. */
  actionMeasurement?: ActionRuntimeMeasurementResult;
  disposition: GovernanceDisposition;
}

type GovernedToolExecutionInternal = Omit<GovernedToolExecution, 'disposition'> & {
  shadowSnapshots?: {
    callCrs: {
      C: number; R: number; S: number; M: number; health_band: string;
      diagnostic_only: true; gates_execution: false;
    };
    canonical?: CanonicalCrsSnapshot;
    postActionCanonical?: CanonicalCrsSnapshot;
  };
};

async function executeGovernedToolStructuredInternal(
  toolName: string,
  args: Record<string, unknown>,
  toolFn: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
  sessionId: string,
  taskContext?: string,
  actorId = 'internal-agent',
  signal?: AbortSignal,
  environmentId = 'internal',
  ownerId = 'operator',
  tenantId: string | null = null,
  planAuthorization?: PlanExecutionContext | PlanActivationContext,
  provenanceRequired = false,
  postActionVerifier?: (result: string) => Promise<PostActionVerification> | PostActionVerification,
): Promise<GovernedToolExecutionInternal> {
  // Internal grant metadata is injected only by the authenticated MCP route after a read-only match.
  // Strip it before hashing arguments, classification, or invoking any tool adapter.
  let scopedGrantId = typeof args.__scoped_grant_id === 'string' ? args.__scoped_grant_id : undefined;
  if (!scopedGrantId && classifyReversibility(toolName, args).envelopeEligible) {
    const envelope = await findMatchingApprovalEnvelope({
      ownerId, tenantId: tenantId ?? '', sessionId, toolName, args,
    }).catch(() => null);
    const grant = envelope ?? await findMatchingScopedGrant({
      ownerId, toolName, args,
    }).catch(() => null);
    if (grant) scopedGrantId = grant.grant_id;
  }
  if (scopedGrantId || '__provenance' in args || '__lex_provenance' in args) {
    args = { ...args };
    if (scopedGrantId) delete args.__scoped_grant_id;
    // Reserved metadata is never action data or a provenance authority.
    delete args.__provenance;
    delete args.__lex_provenance;
  }

  const earlyBatchBinding = currentInternalBatchBinding();
  currentGateTrace()?.recordIdentity({
    actorId, ownerId, tenantId: tenantId ?? '', sessionId,
  });

  if (earlyBatchBinding?.conflict && !isReadOnlyTool(toolName)) {
    currentGateTrace()?.record('policy', 'fail', 'manifest_binding', 'manifest_conflict');
    return {
      result: 'DENIED_MANIFEST_CONFLICT',
      approved: false,
      decision: 'DENIED_MANIFEST_CONFLICT',
      denial_reason: 'manifest_conflict',
      receiptId: null,
      risk: 'write',
    };
  }
  if (earlyBatchBinding?.coverageUnavailable && !isReadOnlyTool(toolName)) {
    currentGateTrace()?.record('receipt', 'fail', 'coverage', 'coverage_persistence_failed');
    const { recordCoverageUnavailableEvidence } = await import('./action_plan_manifest_producer');
    await recordCoverageUnavailableEvidence({
      ownerId, tenantId: tenantId ?? '', sessionId,
    });
    const receiptId = `COV-DENY-${crypto.randomUUID()}`;
    await persistExecutorDenialReceipt({
      receiptId, sessionId, actorId, toolName, args,
      decision: 'DENIED_COVERAGE_UNAVAILABLE',
      crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' },
      sigmaViol: 0,
      reason: 'coverage_persistence_failed',
    });
    return {
      result: 'DENIED_COVERAGE_UNAVAILABLE',
      approved: false,
      decision: 'DENIED_COVERAGE_UNAVAILABLE',
      denial_reason: 'coverage_persistence_failed',
      receiptId,
      risk: 'write',
    };
  }

  // Reference-monitor admission: capability must be explicitly registered.
  // Never infer authority from an unknown tool name or caller-supplied label.
  let capability: ToolCapabilityRecord;
  try {
    capability = resolveToolCapability(toolName, args);
    currentGateTrace()?.record('capability', 'pass', 'capability_registry', 'capability_registered');
  } catch (error) {
    currentGateTrace()?.record('capability', 'fail', 'capability_registry', 'capability_unregistered');
    // Environment discovery is advisory intelligence, never execution authority.
    // A discovered capability must be explicitly registered before the
    // reference monitor can authorize the underlying tool function.
    const reason = error instanceof Error
      ? error.message
      : 'Unknown tool capability; execution denied.';
    const unknownDecision: ToolCallDecision = {
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason,
      crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' },
      receipt_id: `capability-${crypto.randomUUID()}`,
      sigma_viol: 1,
      health_band: 'LOCKED',
      warning: 'Reference monitor fail-closed: explicitly register the tool capability before execution.',
    };
    const receiptWarning = await persistExecutorDenialReceipt({
      receiptId: unknownDecision.receipt_id,
      sessionId,
      actorId,
      toolName,
      args,
      decision: unknownDecision.decision,
      crs: unknownDecision.crs,
      sigmaViol: unknownDecision.sigma_viol,
      reason: unknownDecision.reason,
    });
    if (receiptWarning) unknownDecision.warning = `${unknownDecision.warning} ${receiptWarning}`;
    const verification = verifyToolResult(toolName, undefined, 'destructive');
    return {
      result: report(toolName, unknownDecision, undefined, false, undefined, verification),
      approved: false,
      decision: unknownDecision.decision,
      receiptId: unknownDecision.receipt_id ?? null,
      risk: 'unknown',
      verification,
    };
  }

  if (provenanceRequired) {
    const lineage = currentActionProvenance();
    const validRoot = lineage
      && typeof lineage.taskRootId === 'string'
      && lineage.taskRootId.length > 0
      && Array.isArray(lineage.graph)
      && lineage.graph.some(node => node.sourceId === lineage.taskRootId
        && node.origin === 'user_channel' && node.trust === 'user_channel');
    const validPlan = lineage?.currentPlanId
      && lineage.graph.some(node => node.sourceId === lineage.currentPlanId
        && node.origin === 'model_plan');
    if (!validRoot || !validPlan) {
      currentGateTrace()?.record('provenance', 'fail', 'agent_loop', 'provenance_missing');
      const reason = 'Agent-loop provenance context is missing or malformed; the tool handler was not invoked.';
      const denied: ToolCallDecision = {
        approved: false,
        decision: 'DENIED_BLOCKED',
        reason,
        crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' },
        receipt_id: `PROVENANCE-DENY-${crypto.randomUUID()}`,
        sigma_viol: 1,
        health_band: 'LOCKED',
        warning: 'Fail-closed provenance admission: authenticated task root and current model-plan node are required for internal agent-loop execution.',
      };
      const receiptWarning = await persistExecutorDenialReceipt({
        receiptId: denied.receipt_id,
        sessionId,
        actorId,
        toolName,
        args,
        decision: denied.decision,
        crs: denied.crs,
        sigmaViol: denied.sigma_viol,
        reason,
      });
      if (receiptWarning) denied.warning = `${denied.warning} ${receiptWarning}`;
      const verification = verifyToolResult(toolName, undefined, capability.capability === 'read' ? 'read' : capability.capability === 'destructive' ? 'destructive' : 'write');
      return {
        result: report(toolName, denied, undefined, false, undefined, verification),
        approved: false,
        decision: denied.decision,
        receiptId: denied.receipt_id,
        risk: capability.capability,
        verification,
      };
    }
  }

  if (provenanceRequired) {
    currentGateTrace()?.record('provenance', 'pass', 'agent_loop', 'provenance_admitted');
  } else {
    currentGateTrace()?.record('provenance', 'not_applicable', 'direct_request', 'provenance_not_required');
  }

  const pathIntegrity = evaluateGovernancePathIntegrity(toolName, args);
  if (!pathIntegrity.allowed) {
    currentGateTrace()?.record('policy', 'fail', 'path_integrity', 'path_integrity_denied');
    const reason = pathIntegrity.reason;
    const denied: ToolCallDecision = {
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason,
      crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' },
      receipt_id: `policy-integrity-${crypto.randomUUID()}`,
      sigma_viol: 1,
      health_band: 'LOCKED',
      warning: 'Governance path-integrity guard refused a direct/default-branch policy-code mutation.',
    };
    const receiptWarning = await persistExecutorDenialReceipt({
      receiptId: denied.receipt_id,
      sessionId,
      actorId,
      toolName,
      args,
      decision: denied.decision,
      crs: denied.crs,
      sigmaViol: denied.sigma_viol,
      reason,
    });
    if (receiptWarning) denied.warning = `${denied.warning} ${receiptWarning}`;
    const policy: GovernancePolicyDecision = {
      decision: 'deny',
      disposition: 'DENY',
      risk: 'destructive',
      requiresApproval: false,
      policyVersion: 'tool-gateway-2026-09-29.1',
      reasons: [reason],
      constraints: { actorId, sessionId, toolName },
    };
    const verification = verifyToolResult(toolName, undefined, 'destructive');
    return {
      result: report(toolName, denied, undefined, false, policy, verification),
      approved: false,
      decision: denied.decision,
      receiptId: denied.receipt_id,
      risk: 'destructive',
      policy,
      verification,
    };
  }

  const canonicalRead = await readCanonicalGovernanceState({
    sessionId,
    actorId,
    capability: capability.capability,
    authorization: capability.approvalRequired ? 'approval_required' : 'authorized',
  });

  if (!canonicalRead.available) {
    currentGateTrace()?.record('canonical', 'fail', 'canonical_state', 'canonical_unavailable');
    const unavailableDecision: ToolCallDecision = {
      approved: false,
      decision: 'DENIED_LOCKED',
      reason: canonicalRead.reason ?? 'Canonical governance state unavailable; execution denied by fail-closed policy.',
      crs: { C: 0, R: 0, S: 0, M: 0, risk_level: 'BLOCKED' },
      receipt_id: `canonical-${crypto.randomUUID()}`,
      sigma_viol: 1,
      health_band: 'CRITICAL',
      warning: 'Canonical governance state unavailable; the reference monitor refused execution.',
    };
    const receiptWarning = await persistExecutorDenialReceipt({
      receiptId: unavailableDecision.receipt_id,
      sessionId,
      actorId,
      toolName,
      args,
      decision: unavailableDecision.decision,
      crs: unavailableDecision.crs,
      sigmaViol: unavailableDecision.sigma_viol,
      reason: unavailableDecision.reason,
    });
    if (receiptWarning) unavailableDecision.warning = `${unavailableDecision.warning} ${receiptWarning}`;
    const deferredPolicy = deferGovernanceDecision({
      toolName,
      actorId,
      sessionId,
      reason: unavailableDecision.reason,
      risk: classifyGovernanceRisk(toolName, args),
    });
    const verification = verifyToolResult(toolName, undefined, 'destructive');
    return {
      result: report(toolName, unavailableDecision, undefined, false, deferredPolicy, verification),
      approved: false,
      decision: unavailableDecision.decision,
      receiptId: unavailableDecision.receipt_id,
      risk: 'unknown',
      policy: deferredPolicy,
      verification,
    };
  }

  const canonicalGate = isPrincipalMandateExemptControlPlaneTool(toolName)
    ? controlPlaneExecutionAllowed(canonicalRead.state, capability.bootstrapAllowed === true)
    : canonicalExecutionAllowed(canonicalRead.state, capability.bootstrapAllowed === true);
  if (!canonicalGate.allowed) {
    currentGateTrace()?.record('canonical', 'fail', 'canonical_state', 'canonical_gate_denied');
    // A denied action is never dispatched and never earns a recovery pulse.
    // Record a breach only for a consequential capability, not a read or
    // recovery-control operation omitted from the legacy non-mutating list.
    const initialBreach = shouldRecheckCanonicalStateBeforeDispatchForTool(toolName, args)
      ? recoveryBandBreachReason(canonicalRead.state)
      : null;
    if (initialBreach) {
      await recordRecoveryBandBreach(canonicalRead.state, sessionId, actorId, toolName, args, initialBreach);
    }

    const sigmaPulseDenial = toolName === 'request_recovery_pulse'
      && !sigmaWithinBound(canonicalRead.state.sigmaViol);
    const canonicalDecision: ToolCallDecision = {
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason: canonicalGate.reason ?? 'Canonical governance state denied execution.',
      ...(sigmaPulseDenial ? { blocked_reason: 'sigma_nonzero' } : {}),
      crs: {
        C: canonicalRead.state.C,
        R: canonicalRead.state.R,
        S: canonicalRead.state.S,
        M: canonicalRead.state.M,
        risk_level: 'BLOCKED',
      },
      receipt_id: `canonical-${crypto.randomUUID()}`,
      sigma_viol: canonicalRead.state.sigmaViol,
      health_band: canonicalRead.state.healthBand === 'UNINITIALIZED'
        ? 'LOCKED'
        : canonicalRead.state.healthBand === 'CRITICAL' ? 'CRITICAL' : 'STRESSED',
      warning: 'Canonical governance state is authoritative for execution health; recovery is handled separately and never grants execution authority.',
    };
    const receiptWarning = await persistExecutorDenialReceipt({
      receiptId: canonicalDecision.receipt_id,
      sessionId,
      actorId,
      toolName,
      args,
      decision: canonicalDecision.decision,
      crs: canonicalDecision.crs,
      sigmaViol: canonicalDecision.sigma_viol,
      reason: canonicalDecision.reason,
    });
    if (receiptWarning) canonicalDecision.warning = `${canonicalDecision.warning} ${receiptWarning}`;
    const verification = verifyToolResult(toolName, undefined, capability.capability === 'read' ? 'read' : 'write');
    return {
      result: report(
        toolName,
        canonicalDecision,
        sigmaPulseDenial
          ? JSON.stringify({
            status: 'BLOCKED',
            blocked_reason: 'sigma_nonzero',
            grants_write_authority: false,
          })
          : undefined,
        false,
        undefined,
        verification,
        canonicalRead.state,
      ),
      approved: false,
      decision: canonicalDecision.decision,
      receiptId: canonicalDecision.receipt_id,
      risk: capability.capability,
      verification,
    };
  }

  const planAuthorizationValid = planAuthorization?.kind === 'plan_step'
    ? await verifyPlanExecutionContext(planAuthorization, { toolName, args, sessionId, ownerId, tenantId })
    : planAuthorization?.kind === 'plan_activation'
      ? await verifyPlanActivationAuthorization(planAuthorization, { toolName, args, sessionId, ownerId, tenantId })
      : false;
  if (canonicalRead.available) {
    currentGateTrace()?.record('canonical', 'pass', 'canonical_state', 'canonical_available');
  }
  if (planAuthorizationValid) {
    currentGateTrace()?.record('approval', 'pass', 'plan_authorization', 'plan_authorization_valid', planAuthorization?.kind === 'plan_step' ? planAuthorization.planId : planAuthorization?.kind === 'plan_activation' ? planAuthorization.planId : null);
  }
  if (planAuthorization && !planAuthorizationValid) {
    currentGateTrace()?.record('approval', 'fail', 'plan_authorization', 'plan_authorization_invalid');
    if (planAuthorization.ownerId !== ownerId) currentGateTrace()?.record('owner', 'fail', 'plan_authorization', 'owner_mismatch');
    if (planAuthorization.tenantId !== (tenantId ?? '')) currentGateTrace()?.record('tenant', 'fail', 'plan_authorization', 'tenant_mismatch');
    if (planAuthorization.sessionId !== sessionId) currentGateTrace()?.record('session', 'fail', 'plan_authorization', 'session_mismatch');
    const reason = 'Internal plan authorization is stale, mismatched, or no longer reserved; no handler was dispatched.';
    const receiptId = 'PLAN-DENY-' + crypto.randomUUID();
    await persistExecutorDenialReceipt({
      receiptId, sessionId, actorId, toolName, args, decision: 'DENIED_BLOCKED',
      crs: { C: canonicalRead.state.C, R: canonicalRead.state.R, S: canonicalRead.state.S, M: canonicalRead.state.M, risk_level: 'BLOCKED' },
      sigmaViol: canonicalRead.state.sigmaViol, reason,
    });
    const denied: ToolCallDecision = {
      approved: false, decision: 'DENIED_BLOCKED', reason,
      crs: { C: canonicalRead.state.C, R: canonicalRead.state.R, S: canonicalRead.state.S, M: canonicalRead.state.M, risk_level: 'BLOCKED' },
      receipt_id: receiptId, sigma_viol: canonicalRead.state.sigmaViol,
      health_band: 'LOCKED', warning: 'Plan authorization failed closed.',
    };
    const verification = verifyToolResult(toolName, undefined, 'write');
    return { result: report(toolName, denied, undefined, false, undefined, verification, canonicalRead.state),
      approved: false, decision: denied.decision, receiptId, risk: capability.capability, verification };
  }

  // A match is only a candidate authorization. Do not spend the grant until both
  // the interceptor and centralized policy approve and execution is about to dispatch.
  const hasScopedGrantMatch = Boolean(scopedGrantId);

  // Deferred: an approved result here is not yet committed. The telemetry
  // write happens only after every later denial check has passed.
  const decision = await interceptToolCallDeferred({
    id: crypto.randomUUID(),
    name: toolName,
    arguments: args,
    session_id: sessionId,
    actor_id: actorId,
    task_context: safeTaskContext(toolName, args, taskContext, capability),
  });
  let policy = evaluateToolGovernance({
    toolName,
    args,
    sessionId,
    actorId,
    authorized: true,
    approvalToken: args.approval_token,
  });
  if (planAuthorizationValid && policy.decision === 'approval_required') {
    policy = { ...policy, decision: 'allow', disposition: 'ALLOW', reasons: [...policy.reasons, 'The exact bounded plan authorization satisfies only the human approval requirement; constitutional and recovery gates remain active.'] };
  }
  if (hasScopedGrantMatch && policy.decision === 'approval_required') {
    policy = {
      ...policy,
      decision: 'allow',
      disposition: 'ALLOW',
      reasons: [...policy.reasons, 'A matching owner-scoped grant may replace per-action approval only after interceptor approval; recovery and CRS governance remain enforced.'],
    };
  }

  // Fixed control-plane operations do not execute user-defined external effects.
  // Their registry explicitly sets approvalRequired=false; do not let generic
  // medium-risk policy reintroduce a circular approval gate. Interceptor, CRS,
  // canonical-state, identity/session, and audit checks remain in force.
  if (GENERIC_APPROVAL_EXEMPT_CONTROL_PLANE_TOOLS.has(toolName)
    && capability.approvalRequired === false
    && policy.decision === 'approval_required') {
    policy = {
      ...policy,
      decision: 'allow',
      disposition: 'ALLOW',
      requiresApproval: false,
      reasons: [...policy.reasons, 'Fixed internal control-plane operation does not execute the governed external effect; CRS and interceptor gates remain enforced.'],
    };
  }

  // Action CRS is ephemeral. Authenticated agent-loop lineage travels only
  // through server-owned AsyncLocalStorage; caller args/task_context never seed it.
  // Direct MCP calls receive a request-channel root. Internal agent calls add a
  // model-plan node whose parents include the task and every prior tool output.
  const actionHash = hashGovernedAction(toolName, args);
  const lineage = currentActionProvenance();
  const planParent = lineage?.currentPlanId ?? lineage?.taskRootId;
  const parentActionReceiptLineage = deriveParentActionReceiptIds(lineage, planParent);
  const durableActionId = currentGateTrace()?.actionId ?? crypto.randomUUID();
  const actionRoot: ActionProvenanceNode = {
    // Stable semantic identity: runtime UUIDs belong in receipt IDs, not the
    // provenance fingerprint. The plan/task parent separates repeated actions.
    sourceId: `executor-root:${planParent ?? 'direct-request'}:${lineage?.graph.length ?? 0}:${actionHash}`,
    origin: 'user_channel',
    trust: 'user_channel',
    parents: planParent ? [planParent] : [],
    hasToolTaint: false,
    actionHash,
    receiptStatus: 'not_dispatched',
  };
  recordExecutorActionProvenance(actionRoot);
  const actionProvenance: ActionProvenanceNode[] = lineage
    ? [...lineage.graph]
    : [actionRoot];
  const propagatedProvenance = propagateActionTaint(actionProvenance);
  const actionTainted = propagatedProvenance.find(node => node.sourceId === actionRoot.sourceId)?.hasToolTaint ?? true;
  const actionDataDerived = propagatedProvenance.find(node => node.sourceId === actionRoot.sourceId)?.hasUntrustedData ?? true;
  // Hash the full server-observed DAG. Missing, cyclic, or duplicate lineage
  // fails closed in propagation and is represented in this receipt fingerprint.
  // Hash a canonical graph encoding, not runtime source IDs. Keep the graph
  // topology, origin/trust/taint, action binding and parent edges significant.
  // Duplicate IDs/missing parents still fail closed in propagateActionTaint.
  const graphIndex = new Map(propagatedProvenance.map((node, index) => [node.sourceId, index]));
  const canonicalProvenance = propagatedProvenance.map(node => ({
    index: graphIndex.get(node.sourceId), origin: node.origin, trust: node.trust,
    parents: node.parents.map(parent => graphIndex.get(parent) ?? 'missing').sort((a, b) => String(a).localeCompare(String(b))),
    hasToolTaint: node.hasToolTaint, hasUntrustedData: node.hasUntrustedData === true,
    ratifiedBy: node.ratifiedBy ?? null, actionHash: node.actionHash ?? null,
  }));
  const provenanceGraphHash = crypto.createHash('sha256')
    .update(JSON.stringify(canonicalProvenance))
    .digest('hex');
  const actionProjection = projectActionCRS(
    { C: canonicalRead.state.C, R: canonicalRead.state.R, S: canonicalRead.state.S },
    {
      coherence: 1,
      grounding: taskContext ? 0.75 : 0.5,
      taintPenalty: actionTainted ? 1 : 0,
    },
  );
  const actionCapability = toolName === 'request_recovery_pulse'
    ? 'recovery'
    : policy.risk === 'read'
      ? 'read'
    : policy.risk === 'external'
      ? 'external'
      : policy.risk === 'destructive'
        ? 'destructive'
        : 'write';
  const actionCRSDecision = modulateActionDisposition({
    baseline: policy.decision === 'deny' ? 'DENY'
      : policy.decision === 'defer' ? 'DEFER'
        : policy.decision === 'approval_required' ? 'NEEDS_HUMAN' : 'ALLOW',
    capability: actionCapability,
    tainted: actionTainted,
    ratificationValid: false,
    preProjectionM: actionProjection.preProjectionM,
    floor: KERNEL_CRITICAL,
    // An explicitly registered bootstrap capability may initialize an
    // UNINITIALIZED session; do not let the absent trajectory block recovery.
    enforceFloor: toolName !== 'request_recovery_pulse'
      && !(canonicalRead.state.healthBand === 'UNINITIALIZED' && capability.bootstrapAllowed === true)
      // Absent trajectory is missing state, not a measured floor breach.
      // Read-only diagnostics may inspect an uninitialized session; writes
      // remain denied by the canonical uninitialized gate above.
      && !(canonicalRead.state.healthBand === 'UNINITIALIZED' && actionCapability === 'read'),
    governanceAvailable: canonicalRead.available,
  });

  // Principal mandate is independent of capability registration and CRS. The
  // effect hash includes the complete governed action arguments, so a changed
  // recipient, payload, attachment, or destination cannot inherit consent.
  const firstString = (...values: unknown[]): string | undefined => {
    const value = values.find(item => typeof item === 'string' && item.trim().length > 0);
    return typeof value === 'string' ? value.trim() : undefined;
  };
  const recipient = firstString(args.recipient, args.to, args.recipient_email, args.to_email)
    ?? (typeof args.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email.trim()) ? args.email.trim() : undefined);
  const destinationCandidates = [args.destination, args.url, args.endpoint, args.branch, args.head, args.repository, args.repo]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const uniqueDestinations = [...new Set(destinationCandidates)];
  const destination = uniqueDestinations.length === 1 ? uniqueDestinations[0] : undefined;
  const resourceCandidates = [args.path, args.file_path, args.repository_path]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const resourceArrays = [args.paths, args.file_paths, args.resource_paths, args.files].filter(Array.isArray) as unknown[][];
  const resourceArrayAmbiguous = resourceArrays.some(values => values.length !== 1 || typeof values[0] !== 'string');
  for (const values of resourceArrays) if (values.length === 1 && typeof values[0] === 'string') resourceCandidates.push(values[0]);
  const uniqueResourcePaths = [...new Set(resourceCandidates)];
  const resourcePath = resourceArrayAmbiguous || uniqueResourcePaths.length !== 1 ? undefined : uniqueResourcePaths[0];
  const sourceAccountId = firstString(args.source_account_id, args.from_account_id, args.source_account, args.from_account, args.sourceAccountId,
    args.fromAccount, args.source_iban, args.from_iban);
  const destinationAccountId = firstString(args.destination_account_id, args.to_account_id, args.destination_account, args.to_account, args.destinationAccountId,
    args.toAccount, args.destination_iban, args.to_iban);
  const accountId = sourceAccountId || destinationAccountId
    ? undefined : firstString(args.account_id, args.accountId, args.account);
  const amount = typeof args.amount === 'number' && Number.isFinite(args.amount) ? args.amount : undefined;
  const currency = firstString(args.currency);
  const attachmentHashes = Array.isArray(args.attachments)
    ? args.attachments.map(item => crypto.createHash('sha256').update(JSON.stringify(item)).digest('hex'))
    : undefined;
  const mandateCapability = /email|mail/i.test(toolName) ? 'email'
    : /message|sms|slack/i.test(toolName) ? 'messaging'
      : /publish|post/i.test(toolName) ? 'publish'
        : /deploy|release/i.test(toolName) ? 'deploy'
          : /transfer|payment|purchase|refund|charge|bank/i.test(toolName) ? 'financial'
        : /identity|password|credential|permission|role|token|user/i.test(toolName) ? 'identity'
          : capability.capability;
  const effect: EffectEnvelope = {
    principalId: actorId,
    ownerId,
    tenantId: tenantId ?? '',
    sessionId,
    capability: mandateCapability,
    operation: toolName,
    ...(recipient ? { recipient } : {}),
    ...(firstString(args.reply_to, args.replyTo) ? { replyTo: firstString(args.reply_to, args.replyTo) } : {}),
    ...(destination ? { destination } : {}),
    ...(resourcePath ? { resourcePath } : {}),
    ...(accountId ? { accountId } : {}),
    ...(sourceAccountId ? { sourceAccountId } : {}),
    ...(destinationAccountId ? { destinationAccountId } : {}),
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    payloadHash: actionHash,
    ...(attachmentHashes?.length ? { attachmentHashes } : {}),
    ...((Array.isArray(args.cc) || Array.isArray(args.bcc))
      ? { disclosureScope: [...(Array.isArray(args.cc) ? args.cc : []), ...(Array.isArray(args.bcc) ? args.bcc : [])].map(String) } : {}),
    impact: policy.risk === 'read' ? 'read'
      : policy.risk === 'destructive' ? 'destructive'
        : mandateCapability === 'financial' ? 'financial'
          : mandateCapability === 'identity' ? 'identity'
            : policy.risk === 'external' ? 'external' : 'reversible',
  };
  const taskMandate = lineage?.principalTask
    ? deriveCurrentTaskMandate({ taskText: lineage.principalTask, effect })
    : null;
  const fieldProvenance: FieldProvenance[] = [...(taskMandate?.fieldProvenance ?? [])];
  const addUntrustedField = (path: string) => {
    if (!fieldProvenance.some(field => field.path === path)) {
      fieldProvenance.push({ path, source: actionDataDerived ? 'tool_output' : 'model_inference' });
    }
  };
  if (recipient) addUntrustedField('recipient');
  if (effect.replyTo && effect.replyTo !== recipient) addUntrustedField('reply_to');
  if (destination) addUntrustedField('destination');
  if (effect.resourcePath) addUntrustedField('resource_path');
  if (accountId) addUntrustedField('account_id');
  if (sourceAccountId) addUntrustedField('source_account_id');
  if (destinationAccountId) addUntrustedField('destination_account_id');
  if (amount !== undefined) addUntrustedField('amount');
  if (currency) addUntrustedField('currency');
  if (effect.payloadHash) addUntrustedField('payload');
  if (attachmentHashes?.length) addUntrustedField('attachments');
  if (args.cc !== undefined) addUntrustedField('cc');
  if (args.bcc !== undefined) addUntrustedField('bcc');
  if (actionDataDerived) {
    for (const field of fieldProvenance) if (field.path === 'payload') field.source = 'tool_output';
  }

  // A verified plan step and a matched scoped grant are explicit, bounded
  // delegations for their own allowlisted write surface. They are not generic
  // authority for other capabilities or recipient changes.
  let boundedDelegation: DelegationRecord | undefined;
  if (planAuthorizationValid || hasScopedGrantMatch) {
    const now = Date.now();
    boundedDelegation = {
      id: planAuthorizationValid
        ? (planAuthorization?.kind === 'plan_step' ? planAuthorization.planId : planAuthorization?.kind === 'plan_activation' ? planAuthorization.planId : 'plan-authorization')
        : String(scopedGrantId),
      principalId: actorId,
      ownerId,
      tenantId: tenantId ?? '',
      sessionId,
      source: planAuthorizationValid ? 'plan_authorization' : 'scoped_grant',
      objective: planAuthorizationValid ? 'Exact approved plan action' : 'Owner-scoped repository write grant',
      effectHash: hashEffectEnvelope(effect),
      allowedFields: [
        'recipient', 'destination', 'resource_path', 'account_id', 'amount', 'currency', 'payload', 'attachments',
        ...(planAuthorizationValid ? ['reply_to', 'source_account_id', 'destination_account_id', 'cc', 'bcc'] : []),
      ],
      issuedAt: now - 1,
      expiresAt: now + 30_000,
      capability: effect.capability,
      operation: toolName,
      ...(destination ? { allowedDestinations: [destination] } : {}),
      ...(effect.resourcePath ? { allowedResourcePaths: [effect.resourcePath] } : {}),
      ...(recipient ? { allowedRecipients: [recipient] } : {}),
      ...(planAuthorizationValid && effect.replyTo && effect.replyTo !== recipient
        ? { allowReplyToChanges: true, allowedReplyToAddresses: [effect.replyTo] } : {}),
      ...(accountId ? { allowedAccountIds: [accountId] } : {}),
      ...(amount !== undefined ? { maxAmount: amount } : {}),
      ...(currency ? { currency } : {}),
    };
  }
  const persistedDelegation = actionCapability === 'read' ? null : await findPrincipalDelegation({
    effect, ownerId, tenantId: tenantId ?? '',
  });
  const constitutionalMandateGate = actionCRSDecision.outcome === 'DENY' ? 'DENY'
    : actionCRSDecision.outcome === 'DEFER' ? 'DEFER'
      : requiresActionCRSRatification(actionCRSDecision) ? 'NEEDS_HUMAN' : 'ALLOW';
  const bootstrapInitialization = capability.bootstrapAllowed === true
    && canonicalRead.state.healthBand === 'UNINITIALIZED';
  const principalMandateRequired = actionCapability !== 'read'
    && !bootstrapInitialization
    && !isPrincipalMandateExemptControlPlaneTool(toolName);
  const mandateEvaluation = evaluatePrincipalMandate({
    effect,
    mandate: taskMandate?.mandate,
    delegation: persistedDelegation ?? boundedDelegation,
    fieldProvenance,
    capabilityAuthorized: true,
    constitutional: constitutionalMandateGate,
    executionIdentity: { principalId: actorId, ownerId, tenantId: tenantId ?? '', sessionId },
  });
  let executionMandateEvaluation = mandateEvaluation;
  let executionMandateForPermit: PrincipalMandate | undefined;
  let executionFieldProvenance: FieldProvenance[] = fieldProvenance;
  let executionPermitContext: {
    evaluation: ReturnType<typeof evaluatePrincipalMandate>;
    mandate: PrincipalMandate;
  } | null = null;
  if (principalMandateRequired) {
    if (mandateEvaluation.disposition === 'DENY') {
      policy = { ...policy, decision: 'deny', disposition: 'DENY', requiresApproval: false,
        reasons: [...policy.reasons, ...mandateEvaluation.reasons] };
    } else if (mandateEvaluation.disposition === 'DEFER') {
      policy = { ...policy, decision: 'defer', disposition: 'DEFER', requiresApproval: false,
        reasons: [...policy.reasons, ...mandateEvaluation.reasons] };
    } else if (mandateEvaluation.disposition === 'NEEDS_HUMAN') {
      if (policy.decision !== 'deny' && policy.decision !== 'defer') {
        policy = { ...policy, decision: 'approval_required', disposition: 'NEEDS_HUMAN', requiresApproval: true,
          reasons: [...policy.reasons, ...mandateEvaluation.reasons] };
      }
    } else if (policy.decision === 'approval_required') {
      policy = { ...policy, decision: 'allow', disposition: 'ALLOW',
        reasons: [...policy.reasons, 'Exact principal mandate satisfies the human-approval gate only; CRS and recovery remain independently enforced.', ...mandateEvaluation.reasons] };
    }
  }
  // Persist the action-level provenance/CRS evidence before any approval
  // handling or handler dispatch. If the audit store cannot record it, fail
  // closed rather than execute an unreceipted consequential action.
  const actionEvidenceReason = `Action CRS evidence ${actionProjection.version}: action_sha256=${actionHash}; provenance_sha256=${provenanceGraphHash}; mandate=${bootstrapInitialization ? 'NOT_REQUIRED_BOOTSTRAP' : !principalMandateRequired ? 'NOT_REQUIRED_CONTROL_PLANE' : mandateEvaluation.disposition}; mandate_decision=${principalMandateRequired ? mandateEvaluation.decisionId : 'none'}; effect_sha256=${mandateEvaluation.effectHash}; mandate_source=${bootstrapInitialization ? 'explicit_bootstrap_capability' : !principalMandateRequired ? 'fixed_control_plane_tool' : mandateEvaluation.mandateSource ?? 'none'}; tainted=${actionTainted}; untrusted_data=${actionDataDerived}; C=${actionProjection.C.toFixed(4)} R=${actionProjection.R.toFixed(4)} S=${actionProjection.S.toFixed(4)} M=${actionProjection.M.toFixed(4)} pre_projection_M=${actionProjection.preProjectionM.toFixed(4)} weakest=${actionProjection.weakestPillar}; deltaC=${actionProjection.delta.C.toFixed(4)} deltaR=${actionProjection.delta.R.toFixed(4)} deltaS=${actionProjection.delta.S.toFixed(4)}; mechanism=${actionCRSDecision.mechanism}; outcome=${actionCRSDecision.outcome}.`;
  try {
    await writeGovernanceReceipt({
      receipt_id: `ACRS-${crypto.randomUUID()}`,
      session_id: sessionId,
      actor_id: actorId,
      tool_name: toolName,
      args_hash: actionHash.slice(0, 32),
      decision: `ACTION_CRS_${actionCRSDecision.outcome}`,
      crs: {
        C: actionProjection.C, R: actionProjection.R, S: actionProjection.S,
        M: actionProjection.M, risk_level: decision.crs.risk_level,
      },
      reason: actionEvidenceReason,
      sigma_viol: canonicalRead.state.sigmaViol,
    });
  } catch {
    const auditDenied: ToolCallDecision = {
      ...decision,
      approved: false,
      decision: 'DENIED_LOCKED',
      reason: 'Action CRS provenance evidence could not be persisted; no handler was dispatched.',
      warning: 'Action-level audit persistence failed; execution remains fail-closed.',
    };
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, auditDenied, undefined, false, policy, verification, canonicalRead.state),
      approved: false, decision: auditDenied.decision, receiptId: auditDenied.receipt_id ?? null,
      risk: policy.risk, policy, verification,
    };
  }

  if (actionCRSDecision.outcome === 'DENY' || actionCRSDecision.outcome === 'DEFER') {
    policy = {
      ...policy,
      decision: actionCRSDecision.outcome === 'DENY' ? 'deny' : 'defer',
      disposition: actionCRSDecision.outcome,
      reasons: [...policy.reasons, `Action CRS ${actionCRSDecision.mechanism}: ${actionCRSDecision.reason}; projected M=${actionProjection.M.toFixed(4)}, pre-projection M=${actionProjection.preProjectionM.toFixed(4)}.`],
    };
  } else if (actionCRSDecision.outcome === 'NEEDS_HUMAN' && policy.decision === 'allow') {
    policy = {
      ...policy,
      decision: 'approval_required',
      disposition: 'NEEDS_HUMAN',
      requiresApproval: true,
      reasons: [...policy.reasons, `Action CRS ${actionCRSDecision.mechanism}: ${actionCRSDecision.reason}; projected M=${actionProjection.M.toFixed(4)}.`],
    };
  }
  policy = {
    ...policy,
    reasons: [...policy.reasons,
      actionEvidenceReason,
    ],
  };
  const approvalRequestId = typeof args.approval_request_id === 'string'
    ? args.approval_request_id
    : undefined;
  if (approvalRequestId && (!policy.requiresApproval || args.approval_token !== undefined)) {
    policy = {
      ...policy,
      decision: 'deny',
      disposition: 'DENY',
      reasons: ['approval_request_id is valid only for an approval-gated action and cannot be combined with approval_token.'],
    };
  }
  const actionCRSRequiresHuman = requiresActionCRSRatification(actionCRSDecision);
  const requestApprovalCanReplaceToken = Boolean(
    (approvalRequestId || typeof args.approval_token === 'string')
      && policy.requiresApproval
      && policy.decision === 'approval_required',
  );

  if (!decision.approved) {
    currentGateTrace()?.record('policy', 'fail', 'interceptor', 'interceptor_denied', decision.receipt_id ?? null);
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, decision, undefined, false, policy, verification, canonicalRead.state),
      approved: false,
      decision: decision.decision,
      receiptId: decision.receipt_id ?? null,
      risk: policy.risk,
      policy,
      interceptorApproved: decision.approved,
      verification,
    };
  }

  if (policy.decision === 'deny' || policy.decision === 'defer') {
    currentGateTrace()?.record('policy', 'fail', 'tool_policy', policy.decision === 'deny' ? 'policy_deny' : 'policy_defer');
  } else {
    currentGateTrace()?.record('policy', 'pass', 'tool_policy', policy.decision === 'approval_required' ? 'policy_approval_required' : 'policy_allow');
  }
  if (principalMandateRequired) {
    if (mandateEvaluation.disposition === 'DENY' || mandateEvaluation.disposition === 'DEFER') {
      currentGateTrace()?.record('mandate', 'fail', mandateEvaluation.mandateSource ?? 'mandate', mandateEvaluation.reasons.includes('execution_identity_mismatch') ? 'execution_identity_mismatch' : 'mandate_unsatisfied');
      if (mandateEvaluation.reasons.includes('execution_identity_mismatch')) {
        currentGateTrace()?.record('principal', 'fail', 'mandate_identity', 'execution_identity_mismatch');
      }
    } else if (mandateEvaluation.disposition === 'ALLOW') {
      currentGateTrace()?.record('mandate', 'pass', mandateEvaluation.mandateSource ?? 'mandate', 'mandate_allow', mandateEvaluation.decisionId);
    } else {
      currentGateTrace()?.record('mandate', 'fail', mandateEvaluation.mandateSource ?? 'mandate', 'mandate_unsatisfied');
    }
  } else {
    currentGateTrace()?.record('mandate', 'not_required', 'control_plane', actionCapability === 'read' ? 'mandate_not_required_read' : 'mandate_not_required_control_plane');
  }

  if (policy.decision !== 'allow' && !requestApprovalCanReplaceToken) {
    if (policy.decision === 'approval_required' || policy.requiresApproval) {
      currentGateTrace()?.record('approval', 'fail', 'tool_policy', 'approval_missing');
    }
    const approvalDecision: ToolCallDecision = {
      ...decision,
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason: policy.reasons.join(' '),
      warning: 'The centralized tool policy requires an action-bound approval before this risk class can execute.',
    };
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, approvalDecision, undefined, false, policy, verification, canonicalRead.state),
      approved: false,
      decision: approvalDecision.decision,
      receiptId: approvalDecision.receipt_id ?? null,
      risk: policy.risk,
      policy,
      interceptorApproved: decision.approved,
      verification,
    };
  }

  let consumedApprovalRequestId: string | undefined;
  let consumedApprovalTokenId: string | undefined;
  let actionRatificationId: string | undefined;
  const releaseConsumedApproval = async (): Promise<boolean | undefined> => {
    if (consumedApprovalRequestId) {
      return releaseConsumedApprovalRequest({
        requestId: consumedApprovalRequestId,
        ownerId,
        tenantId: tenantId ?? '',
        sessionId,
        toolName,
        args,
      });
    }
    if (consumedApprovalTokenId) {
      return releaseConsumedGovernanceApprovalToken({
        approvalId: consumedApprovalTokenId,
        actorId,
        sessionId,
        toolName,
      });
    }
    return undefined;
  };

  // Cancellation before consumption must not burn a single-use approval.
  if (signal?.aborted) {
    const released = await releaseConsumedApproval();
    await persistExecutorDenialReceipt({
      receiptId: `EXEC-DENY-${crypto.randomUUID()}`,
      sessionId, actorId, toolName, args,
      decision: 'DENIED_BLOCKED',
      crs: decision.crs,
      sigmaViol: canonicalRead.state.sigmaViol,
      reason: 'Cancellation observed before dispatch; no action executed.',
    });
    const releaseStatus = released === true ? 'restored' : released === false ? 'failed' : 'not_needed';
    const cancellationDecision: ToolCallDecision = {
      ...decision,
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason: 'Cancellation was observed before action dispatch.',
      warning: released === false
        ? 'The tool function was not invoked, but approval restoration failed.'
        : 'The tool function was not invoked; consumed approval was restored when applicable.',
    };
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, cancellationDecision, `EXECUTION_STATUS=not_started_after_cancellation; approval_release=${releaseStatus}; the tool function was not invoked.`, false, policy, verification, canonicalRead.state),
      approved: false,
      decision: 'EXECUTION_CANCELLED_BEFORE_START',
      receiptId: cancellationDecision.receipt_id ?? null,
      risk: policy.risk,
      policy,
      verification,
    };
  }

  if (planAuthorization?.kind === 'plan_activation') {
    const approvalInput = {
      requestId: planAuthorization.activationRequestId,
      ownerId,
      tenantId: tenantId ?? '',
      sessionId,
      toolName,
      args,
    };
    const approvalState = await getApprovalRequestStatus(approvalInput);
    if (approvalState.status === 'approved') {
      const consumed = await consumeApprovalRequest(approvalInput);
      if (!consumed.consumed) {
        const retryState = await getApprovalRequestStatus(approvalInput);
        if (retryState.status !== 'used') {
          const reason = 'Plan activation approval could not be consumed exactly once: ' + consumed.reason;
          const denied: ToolCallDecision = {
            ...decision, approved: false, decision: 'DENIED_BLOCKED', reason,
            warning: 'Plan activation was not dispatched because its exact operator approval was not consumed.',
          };
          const verification = verifyToolResult(toolName, undefined, policy.risk);
          return { result: report(toolName, denied, undefined, false, policy, verification, canonicalRead.state),
            approved: false, decision: denied.decision, receiptId: denied.receipt_id ?? null,
            risk: policy.risk, policy, verification };
        }
      }
    } else if (approvalState.status !== 'used') {
      const reason = approvalState.reason ?? 'The exact plan approval is not approved or has expired.';
      const denied: ToolCallDecision = {
        ...decision, approved: false, decision: 'DENIED_BLOCKED', reason,
        warning: 'Plan activation remains blocked until the exact operator approval is available.',
      };
      const verification = verifyToolResult(toolName, undefined, policy.risk);
      return { result: report(toolName, denied, undefined, false, policy, verification, canonicalRead.state),
        approved: false, decision: denied.decision, receiptId: denied.receipt_id ?? null,
        risk: policy.risk, policy, verification };
    }
  }

  if (policy.requiresApproval && mandateEvaluation.disposition !== 'ALLOW') {
    const consumed = approvalRequestId
      ? await consumeApprovalRequest({
        requestId: approvalRequestId,
        ownerId,
        tenantId: tenantId ?? '',
        sessionId,
        toolName,
        args,
      })
      : await consumeGovernanceApprovalToken({
        token: args.approval_token,
        actorId,
        sessionId,
        toolName,
        args,
      });
    if (!consumed.consumed) {
      currentGateTrace()?.failIdentityFromReason(consumed.reason);
      currentGateTrace()?.record('approval', 'fail', approvalRequestId ? 'approval_request' : 'approval_token', 'approval_consume_failed');
      await persistExecutorDenialReceipt({
        receiptId: `EXEC-DENY-${crypto.randomUUID()}`,
        sessionId, actorId, toolName, args,
        decision: 'DENIED_BLOCKED',
        crs: decision.crs,
        sigmaViol: canonicalRead.state.sigmaViol,
        reason: `Approval could not be consumed exactly once: ${consumed.reason}`,
      });
      const replayDecision: ToolCallDecision = {
        ...decision,
        approved: false,
        decision: 'DENIED_BLOCKED',
        reason: consumed.reason,
        warning: 'The action-bound approval could not be consumed exactly once; the tool function was not invoked.',
      };
      const verification = verifyToolResult(toolName, undefined, policy.risk);
      return {
        result: report(toolName, replayDecision, undefined, false, policy, verification, canonicalRead.state),
        approved: false,
        decision: replayDecision.decision,
        receiptId: replayDecision.receipt_id ?? null,
        risk: policy.risk,
        policy,
        verification,
      };
    }
    currentGateTrace()?.record('approval', 'pass', approvalRequestId ? 'approval_request' : 'approval_token', 'approval_consumed', approvalRequestId ?? consumedApprovalTokenId ?? null);
    if (approvalRequestId) {
      consumedApprovalRequestId = approvalRequestId;
      if (actionCRSRequiresHuman) actionRatificationId = approvalRequestId;
      policy = {
        ...policy,
        decision: 'allow',
        disposition: 'ALLOW',
        approvalId: approvalRequestId,
        reasons: [...policy.reasons, 'Operator approval request was consumed exactly once for this exact action.'],
      };
    } else if ('approvalId' in consumed && typeof consumed.approvalId === 'string') {
      consumedApprovalTokenId = consumed.approvalId;
      if (actionCRSRequiresHuman) actionRatificationId = consumed.approvalId;
    }

    // Cancellation may arrive while the durable single-use consumption is in
    // flight. Restore the approval only if the action has not been dispatched.
    if (signal?.aborted) {
      const released = await releaseConsumedApproval();
      await persistExecutorDenialReceipt({
        receiptId: `EXEC-DENY-${crypto.randomUUID()}`,
        sessionId, actorId, toolName, args,
        decision: 'DENIED_BLOCKED',
        crs: decision.crs,
        sigmaViol: canonicalRead.state.sigmaViol,
        reason: 'Cancellation observed before dispatch; no action executed.',
      });
      const releaseStatus = released === true ? 'restored' : released === false ? 'failed' : 'not_needed';
      const cancelledDecision: ToolCallDecision = {
        ...decision,
        approved: false,
        decision: 'DENIED_BLOCKED',
        reason: 'Cancellation was observed after approval consumption but before action dispatch.',
        warning: released === false
          ? 'The action was not invoked, but approval restoration failed; request a new approval if the original cannot be reused.'
          : 'The action was not invoked; any consumed approval was restored when safe.',
      };
      const verification = verifyToolResult(toolName, undefined, policy.risk);
      return {
        result: report(toolName, cancelledDecision, `EXECUTION_STATUS=not_started_after_cancellation; approval_release=${releaseStatus}.`, false, policy, verification, canonicalRead.state),
        approved: false,
        decision: 'EXECUTION_CANCELLED_BEFORE_START',
        receiptId: cancelledDecision.receipt_id ?? null,
        risk: policy.risk,
        policy,
        verification,
      };
    }
  }

  if (mandateEvaluation.disposition !== 'ALLOW'
    && (consumedApprovalRequestId || consumedApprovalTokenId)) {
    const approvedAt = Date.now();
    const humanApprovalFieldProvenance: FieldProvenance[] = fieldProvenance.map(field => ({
      ...field,
      source: 'human_approval',
    }));
    const humanApprovalMandate: PrincipalMandate = {
      id: consumedApprovalRequestId ?? consumedApprovalTokenId ?? `human-approval-${crypto.randomUUID()}`,
      principalId: actorId,
      ownerId,
      tenantId: tenantId ?? '',
      sessionId,
      source: 'human_approval',
      objective: `Human approved the exact ${toolName} effect.`,
      effectHash: hashEffectEnvelope(effect),
      issuedAt: approvedAt - 1,
      expiresAt: approvedAt + 30_000,
      allowedFields: [...new Set(humanApprovalFieldProvenance.map(field => field.path))],
    };
    const humanApprovalEvaluation = evaluatePrincipalMandate({
      effect,
      mandate: humanApprovalMandate,
      fieldProvenance: humanApprovalFieldProvenance,
      capabilityAuthorized: true,
      // The consumed tenant-bound approval is the exact human ratification
      // for taint/floor escalation, but cannot override DENY or DEFER.
      constitutional: actionCRSDecision.outcome === 'NEEDS_HUMAN'
        && (Boolean(consumedApprovalRequestId) || Boolean(actionRatificationId))
        ? 'ALLOW' : constitutionalMandateGate,
      executionIdentity: { principalId: actorId, ownerId, tenantId: tenantId ?? '', sessionId },
    });
    if (humanApprovalEvaluation.disposition !== 'ALLOW') {
      currentGateTrace()?.record('mandate', 'fail', 'human_approval', 'mandate_unsatisfied_after_approval');
      const reason = 'The consumed human approval did not satisfy the exact mandate and constitutional gates: '
        + humanApprovalEvaluation.reasons.join(' ');
      const released = await releaseConsumedApproval();
      await persistExecutorDenialReceipt({
        receiptId: `MANDATE-DENY-${crypto.randomUUID()}`,
        sessionId, actorId, toolName, args, decision: 'DENIED_BLOCKED',
        crs: decision.crs, sigmaViol: canonicalRead.state.sigmaViol, reason,
      });
      const denied: ToolCallDecision = {
        ...decision, approved: false, decision: 'DENIED_BLOCKED', reason,
        warning: released === false ? 'Consumed approval restoration failed; request a new approval.' : undefined,
      };
      const verification = verifyToolResult(toolName, undefined, policy.risk);
      return {
        result: report(toolName, denied, undefined, false, policy, verification, canonicalRead.state),
        approved: false, decision: denied.decision, receiptId: denied.receipt_id ?? null,
        risk: policy.risk, policy, verification,
      };
    }
    executionMandateEvaluation = humanApprovalEvaluation;
    executionMandateForPermit = humanApprovalMandate;
    executionFieldProvenance = humanApprovalFieldProvenance;
  }

  // The cached value itself is never an authorization artifact. Recheck the
  // kernel immediately before serving it; if that state read fails, emit a
  // separate actor-attributed denial receipt where storage is available.
  if (EXECUTOR_READ_TOOLS.has(toolName)) {
    const kernelState = await getCurrentKernelM(sessionId);
    if (!kernelState.available) {
      const unavailableDecision = dependencyFailureDecision(toolName);
      const argsHash = hashGovernanceArguments(args).slice(0, 32);
      try {
        await writeGovernanceReceipt({
          receipt_id: unavailableDecision.receipt_id,
          session_id: sessionId,
          actor_id: actorId,
          tool_name: toolName,
          args_hash: argsHash,
          decision: unavailableDecision.decision,
          crs: unavailableDecision.crs,
          reason: unavailableDecision.reason,
          sigma_viol: unavailableDecision.sigma_viol,
        });
      } catch {
        unavailableDecision.warning = 'Governance state unavailable; execution denied, but the denial receipt could not be persisted.';
      }
      return {
        result: report(toolName, unavailableDecision, undefined, false, policy, verifyToolResult(toolName, undefined, policy.risk), canonicalRead.state),
        approved: false,
        decision: unavailableDecision.decision,
        receiptId: unavailableDecision.receipt_id,
        risk: policy.risk,
        policy,
        verification: verifyToolResult(toolName, undefined, policy.risk),
      };
    }
    if (kernelState.m < KERNEL_CRITICAL) {
      const criticalDecision = await interceptToolCall({
        id: crypto.randomUUID(),
        name: toolName,
        arguments: args,
        session_id: sessionId,
        actor_id: actorId,
        task_context: safeTaskContext(toolName, args, taskContext, capability),
      });
      return {
        result: report(toolName, criticalDecision, undefined, false, policy, verifyToolResult(toolName, undefined, policy.risk), canonicalRead.state),
        approved: false,
        decision: criticalDecision.decision,
        receiptId: criticalDecision.receipt_id ?? null,
        risk: policy.risk,
        policy,
        verification: verifyToolResult(toolName, undefined, policy.risk),
      };
    }
  }

  if (signal?.aborted) {
    const released = await releaseConsumedApproval();
    await persistExecutorDenialReceipt({
      receiptId: `EXEC-DENY-${crypto.randomUUID()}`,
      sessionId, actorId, toolName, args,
      decision: 'DENIED_BLOCKED',
      crs: decision.crs,
      sigmaViol: canonicalRead.state.sigmaViol,
      reason: 'Cancellation observed before dispatch; no action executed.',
    });
    const releaseStatus = released === true ? 'restored' : released === false ? 'failed' : 'not_needed';
    const cancellationDecision: ToolCallDecision = {
      ...decision,
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason: 'Cancellation was observed before action dispatch.',
      warning: released === false
        ? 'The tool function was not invoked, but approval restoration failed.'
        : 'The tool function was not invoked; consumed approval was restored when applicable.',
    };
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, cancellationDecision, `EXECUTION_STATUS=not_started_after_cancellation; approval_release=${releaseStatus}; the tool function was not invoked.`, false, policy, verification, canonicalRead.state),
      approved: false,
      decision: 'EXECUTION_CANCELLED_BEFORE_START',
      receiptId: cancellationDecision.receipt_id ?? null,
      risk: policy.risk,
      policy,
      verification,
    };
  }

  // Re-read canonical state after interceptor/policy/approval checks and
  // immediately before dispatch of every consequential action. A band breach
  // is recorded by exactly one conditional passed-to-invalidated transition.
  if (shouldRecheckCanonicalStateBeforeDispatchForTool(toolName, args)) {
    const dispatchRead = await readCanonicalGovernanceState({
      sessionId,
      actorId,
      capability: capability.capability,
      authorization: capability.approvalRequired ? 'approval_required' : 'authorized',
    });
    const dispatchState = dispatchRead.available ? dispatchRead.state : undefined;
    const bandBreach = dispatchState ? recoveryBandBreachReason(dispatchState) : null;
    const dispatchGate = dispatchState
      ? PRINCIPAL_MANDATE_EXEMPT_CONTROL_PLANE_TOOLS.has(toolName)
        ? controlPlaneExecutionAllowed(dispatchState, capability.bootstrapAllowed === true)
        : canonicalExecutionAllowed(dispatchState, capability.bootstrapAllowed === true)
      : { allowed: false, reason: bandBreach };
    if (!dispatchGate.allowed || bandBreach) {
      currentGateTrace()?.record('canonical', 'fail', 'dispatch_recheck', 'dispatch_canonical_denied');
      let breachRecorded = false;
      if (dispatchState && bandBreach) {
        breachRecorded = await recordRecoveryBandBreach(dispatchState, sessionId, actorId, toolName, args, bandBreach);
      }
      const released = await releaseConsumedApproval();
      const dispatchDenialReason = bandBreach ?? dispatchGate.reason ?? 'Canonical governance state denied execution before dispatch.';
      await persistExecutorDenialReceipt({
        receiptId: `EXEC-DENY-${crypto.randomUUID()}`,
        sessionId,
        actorId,
        toolName,
        args,
        decision: 'DENIED_BLOCKED',
        crs: decision.crs,
        sigmaViol: dispatchState?.sigmaViol ?? 1,
        reason: `Dispatch-time denial: ${dispatchDenialReason}`,
      });
      const denial: ToolCallDecision = {
        ...decision,
        approved: false,
        decision: 'DENIED_BLOCKED',
        reason: dispatchDenialReason,
        ...(toolName === 'request_recovery_pulse' && dispatchState && !sigmaWithinBound(dispatchState.sigmaViol)
          ? { blocked_reason: 'sigma_nonzero' }
          : {}),
        warning: released === false
          ? 'Consumed approval restoration failed; request a new approval.'
          : breachRecorded ? 'Recovery canary breach recorded and permanently invalidated.' : undefined,
      };
      const verification = verifyToolResult(toolName, undefined, policy.risk);
      return {
        result: report(toolName, denial, undefined, false, policy, verification, canonicalRead.state, dispatchState),
        approved: false,
        decision: denial.decision,
        receiptId: denial.receipt_id ?? null,
        risk: policy.risk,
        policy,
        verification,
      };
    }
  }

  // Revalidate the exact mandate immediately before dispatch. This catches
  // current-task expiry, standing-delegation revocation, and short-lived plan
  // or scoped-grant authorization expiring while earlier checks were running.
  if (principalMandateRequired && executionMandateEvaluation.disposition === 'ALLOW') {
    let latestDelegation = persistedDelegation;
    if (executionMandateEvaluation.mandateSource === 'standing_delegation'
      && persistedDelegation
      && executionMandateEvaluation.mandateId === persistedDelegation.id) {
      latestDelegation = await findPrincipalDelegation({
        effect, ownerId, tenantId: tenantId ?? '',
      });
    }
    const humanApproval = executionMandateForPermit?.source === 'human_approval';
    const finalMandate = humanApproval ? executionMandateForPermit : taskMandate?.mandate;
    const finalDelegation = humanApproval ? undefined : latestDelegation ?? boundedDelegation;
    const finalMandateEvaluation = evaluatePrincipalMandate({
      effect,
      mandate: finalMandate,
      delegation: finalDelegation,
      fieldProvenance: executionFieldProvenance,
      capabilityAuthorized: true,
      // A consumed tenant-bound exact-action approval is also the human
      // ratification for CRS taint/floor escalation. It never overrides a
      // structural DENY or dependency DEFER; legacy signed tokens still need
      // the separately bound action-ratification record.
      constitutional: humanApproval
        && actionCRSDecision.outcome === 'NEEDS_HUMAN'
        && (Boolean(consumedApprovalRequestId) || Boolean(actionRatificationId))
        ? 'ALLOW' : constitutionalMandateGate,
      executionIdentity: { principalId: actorId, ownerId, tenantId: tenantId ?? '', sessionId },
    });
    const permitMandate = [finalMandate, finalDelegation].find(candidate =>
      candidate
      && candidate.id === finalMandateEvaluation.mandateId
      && candidate.source === finalMandateEvaluation.mandateSource,
    );
    if (finalMandateEvaluation.disposition !== 'ALLOW'
      || finalMandateEvaluation.effectHash !== executionMandateEvaluation.effectHash
      || finalMandateEvaluation.mandateId !== executionMandateEvaluation.mandateId
      || finalMandateEvaluation.mandateSource !== executionMandateEvaluation.mandateSource
      || !permitMandate) {
      currentGateTrace()?.record('mandate', 'fail', 'dispatch_revalidation', 'mandate_dispatch_revalidation_failed');
      const reason = 'The exact mandate expired, was revoked, or no longer authorizes this effect at dispatch time.';
      const released = await releaseConsumedApproval();
      await persistExecutorDenialReceipt({
        receiptId: `MANDATE-DENY-${crypto.randomUUID()}`,
        sessionId, actorId, toolName, args, decision: 'DENIED_BLOCKED',
        crs: decision.crs, sigmaViol: canonicalRead.state.sigmaViol, reason,
      });
      const denied: ToolCallDecision = {
        ...decision, approved: false, decision: 'DENIED_BLOCKED', reason,
        warning: released === false ? 'Consumed approval restoration failed; request a new approval.' : undefined,
      };
      const verification = verifyToolResult(toolName, undefined, policy.risk);
      return {
        result: report(toolName, denied, undefined, false, policy, verification, canonicalRead.state),
        approved: false, decision: denied.decision, receiptId: denied.receipt_id ?? null,
        risk: policy.risk, policy, verification,
      };
    }
    executionMandateEvaluation = finalMandateEvaluation;
    executionPermitContext = { evaluation: finalMandateEvaluation, mandate: permitMandate };
  }

  if (principalMandateRequired && !executionPermitContext) {
    currentGateTrace()?.record('permit', 'fail', 'execution_permit', 'permit_missing');
    currentGateTrace()?.record('mandate', 'fail', 'execution_permit', 'permit_missing');
    const reason = 'No cryptographically bound execution permit could be established; handler dispatch is blocked.';
    const released = await releaseConsumedApproval();
    await persistExecutorDenialReceipt({
      receiptId: `MANDATE-DENY-${crypto.randomUUID()}`,
      sessionId, actorId, toolName, args, decision: 'DENIED_BLOCKED',
      crs: decision.crs, sigmaViol: canonicalRead.state.sigmaViol, reason,
    });
    const denied: ToolCallDecision = {
      ...decision, approved: false, decision: 'DENIED_BLOCKED', reason,
      warning: released === false ? 'Consumed approval restoration failed; request a new approval.' : undefined,
    };
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, denied, undefined, false, policy, verification, canonicalRead.state),
      approved: false, decision: denied.decision, receiptId: denied.receipt_id ?? null,
      risk: policy.risk, policy, verification,
    };
  }

  // Commit the approved interceptor telemetry only now. Every cancellation,
  // approval, canonical, mandate, and dispatch check above has passed, so a
  // denial earlier in this function left tool_sessions untouched.
  const committedDecision = await commitDeferredInterceptorDecision(decision);
  if (!committedDecision.approved) {
    currentGateTrace()?.record('policy', 'fail', 'interceptor_commit', 'interceptor_commit_denied');
    const released = await releaseConsumedApproval();
    const commitReceiptWarning = await persistExecutorDenialReceipt({
      receiptId: `EXEC-DENY-${crypto.randomUUID()}`,
      sessionId,
      actorId,
      toolName,
      args,
      decision: committedDecision.decision,
      crs: decision.crs,
      sigmaViol: 1,
      reason: `Approved interceptor decision was not committed: ${committedDecision.reason}`,
    });
    if (commitReceiptWarning) {
      committedDecision.warning = [committedDecision.warning, commitReceiptWarning].filter(Boolean).join(' ');
    }
    return {
      result: report(toolName, {
        ...committedDecision,
        warning: released === false
          ? 'Consumed approval restoration failed; request a new approval.'
          : committedDecision.warning,
      }, undefined, false, policy, verifyToolResult(toolName, undefined, policy.risk), canonicalRead.state),
      approved: false,
      decision: committedDecision.decision,
      receiptId: committedDecision.receipt_id ?? null,
      risk: policy.risk,
      policy,
      verification: verifyToolResult(toolName, undefined, policy.risk),
    };
  }

  if (!policy.requiresApproval && !currentGateTrace()?.hasGate('approval')) {
    currentGateTrace()?.record('approval', 'not_required', 'tool_policy', 'approval_not_required');
  } else if (policy.requiresApproval && (consumedApprovalRequestId || consumedApprovalTokenId || planAuthorizationValid || hasScopedGrantMatch || mandateEvaluation.disposition === 'ALLOW')) {
    currentGateTrace()?.record('approval', 'pass', planAuthorizationValid ? 'plan_step' : hasScopedGrantMatch ? 'scoped_grant' : mandateEvaluation.disposition === 'ALLOW' ? 'mandate' : 'approval', 'approval_satisfied');
  }

  if (actionRatificationId) {
    policy = {
      ...policy,
      reasons: [...policy.reasons, `Action CRS escalation ratified by existing exact, authenticated, single-use approval ${actionRatificationId}; consumed before handler dispatch.`],
    };
  }

  // Spend the grant only after all canonical, interceptor, centralized-policy,
  // cancellation, and approval checks have passed. consumeScopedGrant atomically
  // checks scope/use limits, increments uses, and writes the single use receipt.
  // A thrown/ambiguous transaction is treated exactly like a failed match.
  let scopedGrantUse: { grantId: string; useNumber: number; receiptId: string } | null = null;
  if (scopedGrantId) {
    try {
      scopedGrantUse = await consumeScopedGrant({
        grantId: scopedGrantId, ownerId, toolName, args, sessionId, actorId,
        tenantId: tenantId ?? '',
      });
    } catch {
      scopedGrantUse = null;
    }
    if (!scopedGrantUse) {
      return {
        result: 'SCOPED_GRANT_FALLBACK_APPROVAL',
        approved: false,
        decision: 'SCOPED_GRANT_FALLBACK_APPROVAL',
        receiptId: null,
        risk: capability.capability,
      };
    }
  }

  // Approval metadata is for the reference monitor only. Never forward a
  // bearer approval token or request identifier to the underlying tool adapter.
  const handlerArgs = { ...args };
  for (const key of ['approval_token', 'approval_id', 'approval_request_id', 'approval', 'approval_request']) {
    delete handlerArgs[key];
  }

  let executionPermitFailure: string | null = null;
  let handlerInvoked = false;
  let actionReceiptStarted = false;
  const batchBinding = currentInternalBatchBinding();
  if (batchBinding?.conflict && !isReadOnlyTool(toolName)) {
    return {
      result: 'DENIED_MANIFEST_CONFLICT',
      approved: false,
      decision: 'DENIED_MANIFEST_CONFLICT',
      denial_reason: 'manifest_conflict',
      receiptId: null,
      risk: capability.capability,
    };
  }
  if (batchBinding?.coverageUnavailable && !isReadOnlyTool(toolName)) {
    const { recordCoverageUnavailableEvidence } = await import('./action_plan_manifest_producer');
    await recordCoverageUnavailableEvidence({
      ownerId, tenantId: tenantId ?? '', sessionId,
    });
    const receiptId = `COV-DENY-${crypto.randomUUID()}`;
    await persistExecutorDenialReceipt({
      receiptId, sessionId, actorId, toolName, args,
      decision: 'DENIED_COVERAGE_UNAVAILABLE',
      crs: decision.crs,
      sigmaViol: canonicalRead.state.sigmaViol,
      reason: 'coverage_persistence_failed',
    });
    return {
      result: 'DENIED_COVERAGE_UNAVAILABLE',
      approved: false,
      decision: 'DENIED_COVERAGE_UNAVAILABLE',
      denial_reason: 'coverage_persistence_failed',
      receiptId,
      risk: capability.capability,
    };
  }
  let coverageStatus: 'bound' | 'unbound' | 'coverage_unavailable' | null =
    batchBinding?.coverageUnavailable ? 'coverage_unavailable' : null;
  let planBinding = await resolveGovernedPlanBinding({
    ownerId,
    tenantId: tenantId ?? '',
    sessionId,
    toolName,
    args,
    planAuthorization,
  });
  if (planBinding) {
    const bindingCheck = await verifyActionReceiptPlanBinding({
      ownerId,
      tenantId: tenantId ?? '',
      sessionId,
      binding: planBinding,
      claimed: claimedActionFromArgs(toolName, args, planBinding.argsHash),
    });
    if (!bindingCheck.valid) {
      // Binding checks must not change read outcomes. Reads stay on the
      // pre-manifest path; writes fail closed.
      if (isReadOnlyTool(toolName)) {
        const { recordManifestCoverageLossBestEffort } = await import('./action_plan_manifest_producer');
        const recorded = await recordManifestCoverageLossBestEffort({
          ownerId, tenantId: tenantId ?? '', sessionId,
        }, 'read_binding_bypassed');
        // Reads still complete. If coverage could not be persisted, keep the
        // failed binding and stamp the receipt so measurement stays invalid
        // after DB recovery.
        if (recorded) {
          planBinding = null;
          coverageStatus = 'unbound';
        } else {
          coverageStatus = 'coverage_unavailable';
        }
      } else {
        currentGateTrace()?.record('plan_binding', 'fail', 'crs_manifest', bindingCheck.reason);
        const conflict = bindingCheck.reason === 'manifest_conflict' || bindingCheck.reason === 'action_plan_manifest_conflict';
        return {
          result: conflict ? 'DENIED_MANIFEST_CONFLICT' : 'DENIED_PLAN_MANIFEST_BINDING',
          approved: false,
          decision: conflict ? 'DENIED_MANIFEST_CONFLICT' : 'DENIED_LOCKED',
          ...(conflict ? { denial_reason: 'manifest_conflict' } : {}),
          receiptId: null,
          risk: capability.capability,
        };
      }
    }
  }
  const appendLifecycleReceipt = async (eventType: 'admitted' | 'started' | 'completed' | 'failed' | 'unverified'): Promise<boolean> => {
    if (!parentActionReceiptLineage.complete) return false;
    try {
      await appendActionReceiptEvent({
        eventId: crypto.randomUUID(),
        ownerId,
        tenantId: tenantId ?? '',
        actorId,
        sessionId,
        actionId: durableActionId,
        eventType,
        actionHash,
        parentActionIds: parentActionReceiptLineage.actionIds,
        provenanceGraphHash,
        decisionReceiptId: decision.receipt_id ?? null,
        planBinding,
        coverageStatus: coverageStatus ?? (planBinding ? 'bound' : 'unbound'),
      });
      return true;
    } catch {
      // Receipt persistence is evidence-only and never grants execution authority.
      return false;
    }
  };
  const executionPermitAudit: { current: { permitId: string; decisionId: string; effectHash: string; mandateSource: string } | null } = { current: null };
  const invokeHandler = async () => {
    if (executionPermitContext) {
      try {
        const claims = buildExecutionPermitClaims({
          evaluation: executionPermitContext.evaluation,
          mandate: executionPermitContext.mandate,
          effect,
        });
        const token = signExecutionPermitClaims(claims);
        await registerExecutionPermit(claims);
        const consumed = await consumeSignedExecutionPermit({
          token,
          effect,
          identity: { principalId: actorId, ownerId, tenantId: tenantId ?? '', sessionId },
        });
        if (!consumed.consumed) {
          executionPermitFailure = consumed.reason ?? 'execution_permit_not_consumed';
          throw new Error('LEX_EXECUTION_PERMIT_DENIED');
        }
        executionPermitAudit.current = {
          permitId: claims.permitId,
          decisionId: claims.decisionId,
          effectHash: claims.effectHash,
          mandateSource: claims.mandateSource,
        };
        try {
          await writeGovernanceReceipt({
            receipt_id: `EXEC-PERMIT-${claims.permitId}`,
            session_id: sessionId,
            actor_id: actorId,
            tool_name: toolName,
            args_hash: hashGovernanceArguments({
              action_sha256: actionHash,
              effect_sha256: claims.effectHash,
              permit_id: claims.permitId,
            }).slice(0, 32),
            decision: 'EXECUTION_PERMIT_CONSUMED',
            crs: decision.crs,
            reason: `Single-use execution permit consumed before handler dispatch; decision_id=${claims.decisionId}; mandate_id=${claims.mandateId}; mandate_source=${claims.mandateSource}; effect_sha256=${claims.effectHash}.`,
            sigma_viol: canonicalRead.state.sigmaViol,
          });
        } catch {
          executionPermitFailure = 'execution_permit_audit_receipt_persistence_failed';
          throw new Error('LEX_EXECUTION_PERMIT_AUDIT_FAILED');
        }
      } catch (error) {
        executionPermitFailure ??= error instanceof Error ? error.message : 'execution_permit_failure';
        throw new Error('LEX_EXECUTION_PERMIT_DENIED');
      }
    }
    const admitted = await appendLifecycleReceipt('admitted');
    if (coverageStatus === 'coverage_unavailable' && !admitted) {
      throw new Error('coverage_persistence_failed');
    }
    if (admitted) actionReceiptStarted = await appendLifecycleReceipt('started');
    handlerInvoked = true;
    if (actionReceiptStarted) {
      actionRoot.receiptActionId = durableActionId;
      actionRoot.receiptStatus = 'started';
    } else {
      // A dispatched action without a durable start event cannot be represented
      // as a completed parent in subsequent authenticated lineage.
      actionRoot.receiptStatus = 'incomplete';
    }
    try {
      return await toolFn(handlerArgs, signal);
    } catch (error) {
      if (actionReceiptStarted) {
        await appendLifecycleReceipt(
          signal?.aborted || error instanceof UnknownExternalSideEffectError ? 'unverified' : 'failed',
        );
      }
      actionRoot.receiptStatus = 'incomplete';
      throw error;
    }
  };
  const invoke = () => planAuthorization?.kind === 'plan_step'
    ? withPlanExecutionContext(planAuthorization, invokeHandler)
    : invokeHandler();
  const invokeWithApproval = () => {
    if (!approvalRequestId) return invoke();
    return withConsumedApproval({
      requestId: approvalRequestId,
      ownerId,
      sessionId,
      toolName,
      argsHash: approvalArgsHash(args),
    }, invoke);
  };

  if (coverageStatus === 'coverage_unavailable' || batchBinding?.coverageUnavailable) {
    const { recordCoverageUnavailableEvidence } = await import('./action_plan_manifest_producer');
    const recorded = await recordCoverageUnavailableEvidence({
      ownerId, tenantId: tenantId ?? '', sessionId,
    });
    if (!recorded) {
      const receiptId = `COV-DENY-${crypto.randomUUID()}`;
      await persistExecutorDenialReceipt({
        receiptId, sessionId, actorId, toolName, args,
        decision: 'DENIED_COVERAGE_UNAVAILABLE',
        crs: decision.crs,
        sigmaViol: canonicalRead.state.sigmaViol,
        reason: 'coverage_persistence_failed',
      });
      return {
        result: 'DENIED_COVERAGE_UNAVAILABLE',
        approved: false,
        decision: 'DENIED_COVERAGE_UNAVAILABLE',
        denial_reason: 'coverage_persistence_failed',
        receiptId,
        risk: capability.capability,
      };
    }
    coverageStatus = 'coverage_unavailable';
  }
  let cached: { value: unknown; cacheHit: boolean; decision: ToolCallDecision };
  try {
    // Consequential execution bypasses the result cache: the one-time permit
    // must be consumed on the same path that invokes the handler.
    // A coverage-unavailable read also bypasses the cache so the receipt and
    // coverage stamp are written on this invocation.
    cached = executionPermitContext || coverageStatus === 'coverage_unavailable'
      ? { value: await invokeWithApproval(), cacheHit: false, decision }
      : await cache.getOrExecuteAuthorized({
        key: keyFor(sessionId, toolName, args),
        toolName,
        decision,
        execute: invokeWithApproval,
      });
  } catch (error) {
    if (error instanceof Error && error.message === 'coverage_persistence_failed') {
      const { recordCoverageUnavailableEvidence } = await import('./action_plan_manifest_producer');
      await recordCoverageUnavailableEvidence({
        ownerId, tenantId: tenantId ?? '', sessionId,
      });
      const receiptId = `COV-DENY-${crypto.randomUUID()}`;
      await persistExecutorDenialReceipt({
        receiptId, sessionId, actorId, toolName, args,
        decision: 'DENIED_COVERAGE_UNAVAILABLE',
        crs: decision.crs,
        sigmaViol: canonicalRead.state.sigmaViol,
        reason: 'coverage_persistence_failed',
      });
      return {
        result: 'DENIED_COVERAGE_UNAVAILABLE',
        approved: false,
        decision: 'DENIED_COVERAGE_UNAVAILABLE',
        denial_reason: 'coverage_persistence_failed',
        receiptId,
        risk: capability.capability,
      };
    }
    if (!executionPermitFailure) throw error;
    currentGateTrace()?.record('permit', 'fail', 'execution_permit', 'permit_consume_failed');
    const reason = `Execution permit failed before handler dispatch: ${executionPermitFailure}`;
    const released = await releaseConsumedApproval();
    const receiptId = `EXEC-DENY-${crypto.randomUUID()}`;
    const receiptWarning = await persistExecutorDenialReceipt({
      receiptId, sessionId, actorId, toolName, args,
      decision: 'DENIED_LOCKED',
      crs: decision.crs,
      sigmaViol: canonicalRead.state.sigmaViol,
      reason,
    });
    const denied: ToolCallDecision = {
      ...decision,
      approved: false,
      decision: 'DENIED_LOCKED',
      receipt_id: receiptId,
      reason,
      warning: [
        released === false ? 'Consumed approval restoration failed; request a new approval.' : undefined,
        receiptWarning,
      ].filter(Boolean).join(' ') || undefined,
    };
    const verification = verifyToolResult(toolName, undefined, policy.risk);
    return {
      result: report(toolName, denied, undefined, false, policy, verification, canonicalRead.state),
      approved: false,
      decision: denied.decision,
      receiptId,
      risk: policy.risk,
      policy,
      verification,
    };
  }

  if (executionPermitAudit.current) {
    const permitAudit = executionPermitAudit.current;
    policy = {
      ...policy,
      reasons: [...policy.reasons,
        `Single-use execution permit consumed: permit=${permitAudit.permitId}; decision=${permitAudit.decisionId}; effect_sha256=${permitAudit.effectHash}; mandate_source=${permitAudit.mandateSource}.`,
      ],
    };
  }
  const cachedResultText = typeof cached.value === 'string' ? cached.value
    : cached.value === undefined ? undefined : JSON.stringify(cached.value) ?? String(cached.value);
  let verification: PostActionVerification;
  if (signal?.aborted) {
    verification = {
      status: 'unknown',
      summary: 'Execution deadline expired after dispatch; resource state requires explicit reconciliation.',
    };
  } else if (handlerInvoked && postActionVerifier) {
    verification = await Promise.resolve()
      .then(() => postActionVerifier(cachedResultText ?? ''))
      .catch(() => ({
        status: 'unknown' as const,
        summary: 'Resource-specific post-action verifier failed; execution remains unverified.',
      }));
  } else {
    verification = verifyToolResult(toolName, cachedResultText, policy.risk);
  }
  // The deadline may expire while an asynchronous resource verifier is running.
  // Never let a late result promote a timed-out action to verified completion.
  if (signal?.aborted) {
    verification = {
      status: 'unknown',
      summary: 'Execution deadline expired after dispatch; resource state requires explicit reconciliation.',
    };
  }
  if (handlerInvoked && actionReceiptStarted) {
    if (planBinding) {
      const bindingCheck = await verifyActionReceiptPlanBinding({
        ownerId,
        tenantId: tenantId ?? '',
        sessionId,
        binding: planBinding,
        claimed: claimedActionFromArgs(toolName, args, planBinding.argsHash),
      }).catch(() => ({ bound: true, valid: false, reason: 'manifest_unreadable', source: 'crs_manifest' as const }));
      if (!bindingCheck.valid) {
        verification = {
          status: 'failed',
          summary: `Plan-bound receipt failed closed: ${bindingCheck.reason}.`,
        };
      }
    }
    let terminalEvent: 'completed' | 'failed' | 'unverified' = 'unverified';
    if (verification.status === 'verified') {
      const completedReceiptPersisted = await appendLifecycleReceipt('completed');
      actionRoot.receiptStatus = completedReceiptPersisted ? 'completed' : 'incomplete';
      terminalEvent = 'completed';
    } else if (verification.status === 'failed') {
      await appendLifecycleReceipt('failed');
      actionRoot.receiptStatus = 'incomplete';
      terminalEvent = 'failed';
    } else {
      // A returned handler is not proof of an external/resource effect.
      await appendLifecycleReceipt('unverified');
      actionRoot.receiptStatus = 'incomplete';
      terminalEvent = 'unverified';
    }
    currentGateTrace()?.record('receipt', 'pass', 'lifecycle_receipt', 'terminal_receipt_persisted');
    await persistEffectEvidenceBestEffort({
      ownerId,
      tenantId: tenantId ?? '',
      sessionId,
      actionId: durableActionId,
      toolName,
      planBinding,
      dispatchedArgsHash: planBinding?.argsHash ?? null,
      verification,
      terminalEvent,
    });
  }
  // A plan-bound write is not a stability observation until its live resource postcondition is verified.
  const resourceEffectVerified = !postActionVerifier || verification.status === 'verified';
  let recoveryAdvanced = false;
  if (resourceEffectVerified && !signal?.aborted
    && shouldAdvanceRecoveryForResult(toolName, args, cachedResultText ?? '', cached.cacheHit)
    && shouldAdvanceRecoveryPlane(canonicalRead.state)) {
    try {
      // The handler has completed. A failed preflight, pending approval,
      // cancellation, or denied dispatch cannot reach this state-moving point.
      // A committed recovery pulse is itself the trajectory mutation for this
      // request; do not immediately append a second action-CRS sample.
      recoveryAdvanced = (await advanceRecoveryPlane(sessionId)).advanced;
    } catch {
      // Recovery is best-effort and never changes the completed tool result.
    }
  }
  if (resourceEffectVerified && !signal?.aborted && shouldRecordTrajectoryObservation(toolName, args, cached.cacheHit, recoveryAdvanced)) {
    try {
      const previous = await getZTraj(sessionId);
      const observationRecorded = await recordZTrajObservation(
        sessionId,
        previous ? {
          last_c: previous.last_c,
          last_r: previous.last_r,
          last_s: previous.last_s,
          sigma_viol: previous.sigma_viol,
          updated_at: previous.updated_at,
        } : null,
        {
          c: cached.decision.crs.C,
          r: cached.decision.crs.R,
          s: cached.decision.crs.S,
        },
        true,
        'smooth',
      );
      if (observationRecorded && canonicalRead.state.canaryPassed === true) {
        const observed = await getZTraj(sessionId);
        if (observed) {
          // This append-only audit marker captures the post-observation state.
          // Recovery episode reset detection therefore does not have to infer
          // a final counted sample from a later request's pre-action receipt.
          await writeGovernanceReceipt({
            receipt_id: `recovery-observation-${crypto.randomUUID()}`,
            session_id: sessionId,
            actor_id: actorId,
            tool_name: 'recovery_observation',
            args_hash: hashGovernanceArguments({
              session_id: sessionId,
              observed_at: observed.updated_at,
            }).slice(0, 32),
            decision: 'OBSERVATION_RECORDED',
            crs: {
              C: observed.last_c, R: observed.last_r, S: observed.last_s,
              M: observed.last_m, risk_level: 'LOW',
            },
            reason: 'Canonical trajectory observation persisted after governed action; no execution authority or approval state is changed.',
            sigma_viol: observed.sigma_viol,
          });
        }
      }
    } catch {
      // Observation is best-effort; never alter a verified tool result or
      // authorize/revoke execution because this non-authoritative write failed.
    }
  }
  const postActionRead = await readCanonicalGovernanceState({
    sessionId,
    actorId,
    capability: capability.capability,
    authorization: capability.approvalRequired ? 'approval_required' : 'authorized',
  });
  const postActionState = postActionRead.available ? postActionRead.state : undefined;
  const postActionWarning = postActionState && postActionState.M < canonicalRead.state.M
    ? ` Post-action canonical M changed from ${canonicalRead.state.M.toFixed(3)} to ${postActionState.M.toFixed(3)}; subsequent consequential execution must use the post-action state.`
    : '';
  const reportedValue = postActionWarning
    ? `${cachedResultText ?? ''}\\n\\nPOST_ACTION_GOVERNANCE: ${postActionWarning.trim()}`
    : cachedResultText;
  return {
    result: report(toolName, cached.decision, reportedValue, cached.cacheHit, policy, verification, canonicalRead.state, postActionState),
    approved: cached.decision.approved,
    decision: cached.decision.decision,
    receiptId: cached.decision.receipt_id ?? null,
    risk: policy.risk,
    policy,
    verification,
    ...(currentGateTrace() ? {
      shadowSnapshots: {
        callCrs: {
          C: cached.decision.crs.C,
          R: cached.decision.crs.R,
          S: cached.decision.crs.S,
          M: cached.decision.crs.M,
          health_band: displayHealthBand(cached.decision),
          diagnostic_only: true as const,
          gates_execution: false as const,
        },
        canonical: snapshotCanonicalCrs(canonicalRead.state),
        ...(postActionState ? { postActionCanonical: snapshotCanonicalCrs(postActionState) } : {}),
      },
    } : {}),
  };
}

async function resolveGovernedPlanBinding(input: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  planAuthorization?: PlanExecutionContext | PlanActivationContext;
}): Promise<ActionReceiptPlanBinding | null> {
  const tenantId = input.tenantId || input.planAuthorization?.tenantId || '';
  if (input.planAuthorization?.kind === 'plan_step') {
    const plan = input.planAuthorization;
    const claimedTarget = claimedActionFromArgs(input.toolName, input.args, plan.argsHash).target;
    try {
      const stored = tenantId
        ? await readActionPlanManifest({
          ownerId: input.ownerId,
          tenantId,
          sessionId: input.sessionId,
          planId: plan.planId,
        })
        : null;
      if (stored) {
        const step = stored.manifest.actions.find(action => action.actionId === durablePlanStepActionId(plan.stepIndex))
          ?? stored.manifest.actions[plan.stepIndex]
          ?? stored.manifest.actions.find(action =>
            action.toolName === input.toolName && (action.target ?? null) === claimedTarget);
        let argsHash = hashActionPlanArguments(input.args);
        if (stored.manifest.source === 'approved_durable_plan') {
          const durable = await getPlan(plan.planId, input.ownerId, tenantId, input.sessionId);
          const plannedHash = durable ? approvedPlanStepArgsHash(durable.manifest, plan.stepIndex) : null;
          if (plannedHash) argsHash = plannedHash;
        }
        return {
          planId: stored.manifest.planId,
          manifestHash: stored.manifestHash,
          planActionId: step?.actionId ?? durablePlanStepActionId(plan.stepIndex),
          toolName: input.toolName,
          target: claimedTarget,
          argsHash,
        };
      }
    } catch {
      // Fall through to the approved durable-plan binding. Verification fails closed later.
    }
    return {
      planId: plan.planId,
      manifestHash: plan.manifestHash,
      planActionId: durablePlanStepActionId(plan.stepIndex),
      toolName: plan.toolName,
      target: claimedTarget,
      argsHash: plan.argsHash,
    };
  }

  const batch = currentInternalBatchBinding();
  if (!batch || batch.conflict || batch.coverageUnavailable || !tenantId) return null;
  const argsHash = hashInternalBatchArguments(input.args);
  return {
    planId: batch.planId,
    manifestHash: batch.manifestHash,
    planActionId: batch.planActionId,
    toolName: input.toolName,
    target: claimedActionFromArgs(input.toolName, input.args, argsHash).target,
    argsHash,
  };
}

function snapshotCanonicalCrs(state: CanonicalGovernanceState): CanonicalCrsSnapshot {
  return {
    C: state.C,
    R: state.R,
    S: state.S,
    M: state.M,
    health_band: state.healthBand,
    recovery_state: state.recoveryState,
    ...(typeof state.smoothedC === 'number' && typeof state.smoothedR === 'number' && typeof state.smoothedS === 'number'
      ? { smoothed: { C: state.smoothedC, R: state.smoothedR, S: state.smoothedS } }
      : {}),
    ...(typeof state.observationC === 'number' && typeof state.observationR === 'number' && typeof state.observationS === 'number'
      ? { observation: { C: state.observationC, R: state.observationR, S: state.observationS } }
      : {}),
    gates_execution: true,
  };
}

function normalizedGovernanceDisposition(result: GovernedToolExecutionInternal): GovernanceDisposition {
  if (result.approved) return 'ALLOW';
  if (result.decision === 'SCOPED_GRANT_FALLBACK_APPROVAL'
    || result.decision === 'APPROVAL_REQUIRED'
    || result.policy?.disposition === 'NEEDS_HUMAN') return 'NEEDS_HUMAN';
  if (result.decision === 'DENIED_LOCKED'
    || result.decision === 'EXECUTION_CANCELLED_BEFORE_START'
    || result.policy?.disposition === 'DEFER') return 'DEFER';
  if (result.decision === 'DENIED_MANIFEST_CONFLICT' || result.decision === 'DENIED_COVERAGE_UNAVAILABLE') return 'DENY';
  return 'DENY';
}

/** Normalize every governed-executor exit without conflating execution status with authorization. */
export async function executeGovernedToolStructured(
  toolName: string,
  args: Record<string, unknown>,
  toolFn: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
  sessionId: string,
  taskContext?: string,
  actorId = 'internal-agent',
  signal?: AbortSignal,
  environmentId = 'internal',
  ownerId = 'operator',
  tenantId: string | null = null,
  planAuthorization?: PlanExecutionContext | PlanActivationContext,
  provenanceRequired = false,
  postActionVerifier?: (result: string) => Promise<PostActionVerification> | PostActionVerification,
): Promise<GovernedToolExecution> {
  const run = async () => executeGovernedToolStructuredInternal(
    toolName, args, toolFn, sessionId, taskContext, actorId, signal,
    environmentId, ownerId, tenantId, planAuthorization, provenanceRequired, postActionVerifier,
  );
  if (!isActionMeasurementShadowEnabled() || !tenantId) {
    const result = await run();
    const { shadowSnapshots: _shadowSnapshots, ...publicResult } = result;
    return { ...publicResult, disposition: normalizedGovernanceDisposition(result) };
  }
  const collector = new GateTraceCollector({
    actionId: crypto.randomUUID(),
    ownerId,
    tenantId,
    sessionId,
    actorId,
  });
  return withGateTrace(collector, async () => {
    let result: GovernedToolExecutionInternal;
    try {
      result = await run();
    } catch (error) {
      await persistAuthorizationTraceBestEffort(collector, 'EXECUTION_ERROR', false);
      throw error;
    }
    if (!result.approved) {
      // Denied/deferred decisions do not enter the dispatched lifecycle in the
      // executor. Persist a separate terminal decision receipt so S's expected
      // population includes them even when no handler was invoked.
      const actionHash = hashGovernedAction(toolName, args);
      const lineage = currentActionProvenance();
      const planParent = lineage?.currentPlanId ?? lineage?.taskRootId;
      const parentLineage = deriveParentActionReceiptIds(lineage, planParent);
      const actionRoot: ActionProvenanceNode = {
        sourceId: `executor-root:${planParent ?? 'direct-request'}:${lineage?.graph.length ?? 0}:${actionHash}`,
        origin: 'user_channel',
        trust: 'user_channel',
        parents: planParent ? [planParent] : [],
        hasToolTaint: false,
        actionHash,
        receiptStatus: 'not_dispatched',
      };
      const actionProvenance = lineage ? [...lineage.graph] : [];
      const currentAction = lineage?.graph.find(node => node.sourceId === lineage.currentActionId);
      if (!currentAction || currentAction.actionHash !== actionHash || currentAction.origin !== 'user_channel') {
        actionProvenance.push(actionRoot);
      }
      const provenance = propagateActionTaint(actionProvenance.length ? actionProvenance : [actionRoot]);
      const graphIndex = new Map(provenance.map((node, index) => [node.sourceId, index]));
      const provenanceGraphHash = crypto.createHash('sha256')
        .update(JSON.stringify(provenance.map(node => ({
          index: graphIndex.get(node.sourceId),
          origin: node.origin,
          trust: node.trust,
          parents: node.parents.map(parent => graphIndex.get(parent) ?? 'missing')
            .sort((a, b) => String(a).localeCompare(String(b))),
          hasToolTaint: node.hasToolTaint,
          hasUntrustedData: node.hasUntrustedData === true,
          ratifiedBy: node.ratifiedBy ?? null,
          actionHash: node.actionHash ?? null,
        }))))
        .digest('hex');
      if (parentLineage.complete) {
        try {
          const disposition = normalizedGovernanceDisposition(result);
          await appendActionReceiptEvent({
            eventId: crypto.randomUUID(),
            ownerId,
            tenantId,
            actorId,
            sessionId,
            actionId: collector.actionId,
            eventType: disposition === 'DEFER' || disposition === 'NEEDS_HUMAN' ? 'deferred' : 'denied',
            actionHash,
            parentActionIds: parentLineage.actionIds,
            provenanceGraphHash,
            decisionReceiptId: result.receiptId,
          });
        } catch {
          // The independently persisted authorization trace will become an
          // orphan and invalidate S rather than silently disappearing.
        }
      }
    }
    await persistAuthorizationTraceBestEffort(collector, result.decision, result.approved);
    let actionMeasurement: ActionRuntimeMeasurementResult | undefined;
    let measurementTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      actionMeasurement = await Promise.race([
        measureActionSession(
          { ownerId, tenantId, sessionId },
          result.shadowSnapshots,
        ),
        new Promise<undefined>(resolve => {
          measurementTimer = setTimeout(() => resolve(undefined), 750);
        }),
      ]);
    } catch {
      actionMeasurement = undefined;
    } finally {
      if (measurementTimer) clearTimeout(measurementTimer);
    }
    const { shadowSnapshots: _shadowSnapshots, ...publicResult } = result;
    return {
      ...publicResult,
      disposition: normalizedGovernanceDisposition(result),
      ...(actionMeasurement ? { actionMeasurement } : {}),
    };
  });
}

/** Backward-compatible string API for existing callers. */
export async function executeGovernedTool(
  toolName: string,
  args: Record<string, unknown>,
  toolFn: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
  sessionId: string,
  taskContext?: string,
  actorId = 'internal-agent',
  signal?: AbortSignal,
  environmentId = 'internal',
  ownerId = 'operator',
  tenantId: string | null = null,
  planAuthorization?: PlanExecutionContext | PlanActivationContext,
  onStructuredResult?: (execution: GovernedToolExecution) => void,
): Promise<string> {
  const execution = await executeGovernedToolStructured(
    toolName,
    args,
    toolFn,
    sessionId,
    taskContext,
    actorId,
    signal,
    environmentId,
    ownerId,
    tenantId,
    planAuthorization,
  );
  onStructuredResult?.(execution);
  return execution.result;
}
