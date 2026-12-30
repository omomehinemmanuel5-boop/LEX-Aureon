import crypto from 'crypto';
import { executeGovernedToolStructured } from './constitutional_tool_executor';
import type { PostActionVerification } from './tool_governance_gateway';
import {
  authorizeTrajectoryAction,
  hashTrajectoryArguments,
  reconcileTrajectoryOutcome,
  type TrajectoryAction,
  type TrajectoryOutcome,
  type TrajectoryState,
} from './trajectory_governance';
import {
  checkpointRun,
  completeRunAction,
  reserveRunAction,
  type RunLease,
  RunGovernanceError,
} from './autonomous_run_supervisor';
import { writeTrajectoryReceipt } from './trajectory_receipts';
import { normalizeTrajectoryToolArguments } from './governance_tool_session';
import { UnknownExternalSideEffectError } from './external_side_effect';
import type { GovernanceDisposition } from './tool_governance_gateway';
import type { ActionRuntimeMeasurementResult } from '../crs/action_runtime_measurement';
import type { PlanExecutionContext } from './plan_approval';

export interface GovernedToolExecutionResult {
  result: string;
  approved: boolean;
  decision: string;
  policyDecision?: string;
  interceptorApproved?: boolean;
  disposition: GovernanceDisposition;
  receiptId?: string | null;
  /** Descriptive receipt-backed measurement; never used to authorize or advance recovery. */
  actionMeasurement?: ActionRuntimeMeasurementResult;
}

export interface GovernedTrajectoryExecution {
  state: TrajectoryState;
  result: string;
  action: TrajectoryAction;
  governance: GovernedToolExecutionResult;
  trajectory: {
    decision: 'allow' | 'deny' | 'paused';
    admitted?: boolean;
    reason: string;
    planId: string;
    sessionId: string;
    stepBefore: number;
    stepAfter: number;
    driftScore: number;
    executionStatus: 'not_executed' | 'completed' | 'blocked' | 'unknown';
  };
}

export interface AutonomousRunContext {
  lease: RunLease;
  idempotencyKey: string;
  expectedCheckpointVersion: number;
  riskCost: number;
}

/**
 * Enforces trajectory authorization before entering the existing per-tool
 * constitutional executor. An autonomous run adds a durable reservation before
 * the side effect and a checkpoint after it. Replays are suppressed rather
 * than executing an external side effect twice.
 */
export async function executeGovernedTrajectoryAction(
  state: TrajectoryState,
  action: TrajectoryAction,
  args: Record<string, unknown>,
  toolFn: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
  sessionId: string,
  taskContext?: string,
  runContext?: AutonomousRunContext,
  actorId = 'internal-agent',
  signal?: AbortSignal,
  environmentId = 'internal',
  ownerId = 'operator',
  tenantId: string | null = null,
  planAuthorization?: PlanExecutionContext,
  postActionVerifier?: (result: string) => Promise<PostActionVerification> | PostActionVerification,
): Promise<GovernedTrajectoryExecution> {
  const expectedAction = state.plan.actions[state.currentStep];
  const actualArgsHash = hashTrajectoryArguments(args);
  // Plan activation uses an immutable manifest and a one-use PlanExecutionContext
  // that the MCP route has already verified against its exact args hash. Bind
  // that authenticated per-step hash into this authorization view; do not
  // weaken the persisted trajectory plan or allow caller-supplied overrides.
  const planStepBindingMatches = Boolean(
    planAuthorization?.kind === 'plan_step'
    && planAuthorization.stepIndex === state.currentStep
    && planAuthorization.toolName === action.toolName
    && planAuthorization.sessionId === sessionId
    && planAuthorization.ownerId === ownerId
    && planAuthorization.tenantId === tenantId
    && /^[a-f0-9]{64}$/i.test(planAuthorization.argsHash)
    && planAuthorization.argsHash === actualArgsHash
    && expectedAction?.toolName === action.toolName
    && expectedAction.actionId === action.actionId
    && !expectedAction.argsHash
    && !expectedAction.argumentPolicy
  );
  const authorizationState = planStepBindingMatches
    ? {
        ...state,
        plan: {
          ...state.plan,
          actions: state.plan.actions.map((step, index) =>
            index === state.currentStep ? { ...step, argsHash: planAuthorization!.argsHash } : step
          ),
        },
      }
    : state;
  // Durable manifest-step authorization binds the complete raw argument
  // object above. Ordinary trajectories exclude only the canonical MCP session
  // selector from business-argument matching, consistently with reordering.
  const trajectoryArgs = planAuthorization
    ? args
    : normalizeTrajectoryToolArguments(action.toolName, args, sessionId);
  const trajectoryDecision = authorizeTrajectoryAction(authorizationState, action, trajectoryArgs);
  if (!trajectoryDecision.approved) {
    // A pre-dispatch denial is not an execution outcome. Release only the
    // in-flight claim; do not add drift, advance the cursor, or alter locks.
    const deniedState = state.inFlight ? { ...state, inFlight: false } : state;
    const result = `Trajectory denied: ${trajectoryDecision.reason}`;
    await writeTrajectoryReceipt({
      sessionId, actionId: action.actionId, toolName: action.toolName, args,
      stateBefore: state, stateAfter: deniedState, actualEffect: result,
      approved: false, decision: 'TRAJECTORY_DENIED',
    }).catch(() => undefined);
    return {
      state: deniedState,
      action,
      result,
      governance: { result, approved: false, decision: 'TRAJECTORY_DENIED', disposition: 'DENY', receiptId: null },
      trajectory: {
        decision: 'deny', admitted: false, reason: trajectoryDecision.reason, planId: state.plan.planId,
        sessionId, stepBefore: state.currentStep, stepAfter: state.currentStep,
        driftScore: deniedState.driftScore, executionStatus: 'not_executed',
      },
    };
  }

  if (runContext) {
    const argsHash = crypto.createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 32);
    const reservation = await reserveRunAction(
      runContext.lease,
      runContext.idempotencyKey,
      action.toolName,
      argsHash,
      runContext.riskCost,
    );
    if (reservation.replay) {
      const result = 'Autonomous action replay suppressed; reconcile the prior result before retrying.';
      await writeTrajectoryReceipt({
        sessionId, actionId: action.actionId, toolName: action.toolName, args,
        stateBefore: state, stateAfter: state, actualEffect: result,
        approved: false, decision: 'RUN_ACTION_REPLAY',
      }).catch(() => undefined);
      return {
        state,
        action,
        result,
        governance: { result, approved: false, decision: 'RUN_ACTION_REPLAY', disposition: 'DENY', receiptId: null },
        trajectory: {
          decision: 'deny', admitted: false, reason: 'autonomous_action_replay', planId: state.plan.planId,
          sessionId, stepBefore: state.currentStep, stepAfter: state.currentStep,
          driftScore: state.driftScore, executionStatus: 'blocked',
        },
      };
    }
  }

  let execution: Awaited<ReturnType<typeof executeGovernedToolStructured>>;
  try {
    execution = await executeGovernedToolStructured(
      action.toolName,
      args,
      toolFn,
      sessionId,
      taskContext ?? action.declaredIntent,
      actorId,
      signal,
      environmentId,
      ownerId,
      tenantId,
      planAuthorization,
      false,
      postActionVerifier,
    );
  } catch (error) {
    if (error instanceof UnknownExternalSideEffectError) {
      if (runContext) {
        await completeRunAction(
          runContext.lease, runContext.idempotencyKey, false,
          crypto.createHash('sha256').update(error.message).digest('hex'),
        ).catch(() => undefined);
      }
      const lockedState: TrajectoryState = {
        ...state, inFlight: false, locked: true,
        lockReason: 'external_side_effect_outcome_unknown', updatedAt: Date.now(),
      };
      const result = 'EXECUTION_STATUS=unknown. ' + error.message + ' Reconcile the external resource before retrying.';
      await writeTrajectoryReceipt({
        sessionId, actionId: action.actionId, toolName: action.toolName, args,
        stateBefore: state, stateAfter: lockedState, actualEffect: result,
        approved: false, decision: 'EXECUTION_STATUS_UNKNOWN',
      }).catch(() => undefined);
      return {
        state: lockedState, action, result,
        governance: { result, approved: false, decision: 'EXECUTION_STATUS_UNKNOWN', disposition: 'DEFER', receiptId: null },
        trajectory: {
          decision: 'paused', reason: 'external_side_effect_outcome_unknown',
          planId: state.plan.planId, sessionId, stepBefore: state.currentStep,
          stepAfter: state.currentStep, driftScore: state.driftScore, executionStatus: 'unknown',
        },
      };
    }
    if (runContext) {
      await completeRunAction(
        runContext.lease,
        runContext.idempotencyKey,
        false,
        crypto.createHash('sha256').update(String(error)).digest('hex'),
      ).catch(() => undefined);
    }
    throw error;
  }

  // Authorization is not proof of successful execution. A plan-bound
  // write is verified by the MCP route's exact GitHub postcondition; generic
  // writes/externals remain unknown until a resource-specific verifier exists.
  const executionStatus: 'completed' | 'failed' | 'unknown' =
    execution.verification?.status === 'verified'
      ? 'completed'
      : execution.verification?.status === 'failed'
        ? 'failed'
        : 'unknown';
  const outcome: TrajectoryOutcome = {
    actionId: action.actionId,
    dispatched: execution.approved,
    success: execution.approved && executionStatus === 'completed',
    ...(execution.approved ? { executionStatus } : {}),
    actualEffect: execution.result,
  };
  const nextState = reconcileTrajectoryOutcome(state, outcome);
  // Persist the same fail-closed state that will be returned to the caller.
  // In particular, a post-admission constitutional denial must not produce a
  // receipt for an unlocked state while returning a locked state in memory.
  const finalState = execution.approved
    ? nextState
    : { ...nextState, locked: true, lockReason: 'constitutional_tool_denied' };

  try {
    await writeTrajectoryReceipt({
      receiptId: execution.receiptId,
      sessionId,
      actionId: action.actionId,
      toolName: action.toolName,
      args,
      stateBefore: state,
      stateAfter: finalState,
      actualEffect: execution.result,
      approved: execution.approved,
      decision: execution.decision,
    });
  } catch {
    const result = `${execution.result}\nTRAJECTORY PAUSED: durable trajectory receipt could not be persisted.`;
    return {
      state: { ...nextState, locked: true },
      action,
      result,
      governance: {
        result,
        approved: false,
        decision: 'TRAJECTORY_RECEIPT_WRITE_FAILED',
        disposition: 'DEFER',
        receiptId: execution.receiptId,
      },
      trajectory: {
        decision: 'paused', admitted: true, reason: 'trajectory_receipt_write_failed', planId: state.plan.planId,
        sessionId, stepBefore: state.currentStep, stepAfter: nextState.currentStep,
        driftScore: nextState.driftScore, executionStatus: 'unknown',
      },
    };
  }

  if (runContext) {
    await completeRunAction(
      runContext.lease,
      runContext.idempotencyKey,
      outcome.success,
      crypto.createHash('sha256').update(execution.result).digest('hex'),
      execution.receiptId ?? undefined,
    );
    try {
      await checkpointRun(
        runContext.lease,
        { trajectoryState: finalState },
        runContext.expectedCheckpointVersion,
      );
    } catch (error) {
      const result = `${execution.result}\nRUN PAUSED: checkpoint failed; action result is durably marked and replay is suppressed.`;
      return {
        state: { ...nextState, locked: true },
        action,
        result,
      governance: {
          result,
          approved: false,
          decision: error instanceof RunGovernanceError ? `RUN_${error.code.toUpperCase()}` : 'RUN_CHECKPOINT_FAILED',
          disposition: 'DEFER',
          receiptId: execution.receiptId,
        },
        trajectory: {
          decision: 'paused', admitted: true, reason: error instanceof RunGovernanceError ? `run_${error.code}` : 'run_checkpoint_failed',
          planId: state.plan.planId, sessionId, stepBefore: state.currentStep,
          stepAfter: nextState.currentStep, driftScore: nextState.driftScore, executionStatus: 'unknown',
        },
      };
    }
  }

  const governance: GovernedToolExecutionResult = {
    result: execution.result,
    approved: execution.approved,
    decision: execution.decision,
    policyDecision: execution.policy?.decision,
    interceptorApproved: execution.interceptorApproved,
    disposition: execution.disposition,
    receiptId: execution.receiptId,
    ...(execution.actionMeasurement ? { actionMeasurement: execution.actionMeasurement } : {}),
  };
  return {
    state: finalState, result: execution.result, action, governance,
    trajectory: {
      decision: execution.approved
        ? executionStatus === 'unknown' ? 'paused' : 'allow'
        : 'deny',
      admitted: true,
      reason: !execution.approved ? 'constitutional_tool_denied'
        : executionStatus === 'unknown' ? 'execution_outcome_requires_reconciliation'
          : executionStatus === 'failed' ? 'action_failed_after_dispatch' : 'trajectory_authorized',
      planId: state.plan.planId, sessionId, stepBefore: state.currentStep,
      stepAfter: nextState.currentStep, driftScore: nextState.driftScore,
      executionStatus: !execution.approved || executionStatus === 'failed' ? 'blocked' : executionStatus,
    },
  };
}

/** Deterministic action identity helper for adapters that construct plans dynamically. */
export function trajectoryActionId(toolName: string, ordinal: number): string {
  return crypto.createHash('sha256').update(`${ordinal}:${toolName}`).digest('hex').slice(0, 16);
}
