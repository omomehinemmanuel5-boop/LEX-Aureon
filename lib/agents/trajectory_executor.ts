import crypto from 'crypto';
import { executeGovernedToolStructured } from './constitutional_tool_executor';
import {
  authorizeTrajectoryAction,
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

export interface GovernedToolExecutionResult {
  result: string;
  approved: boolean;
  decision: string;
  receiptId?: string | null;
}

export interface GovernedTrajectoryExecution {
  state: TrajectoryState;
  result: string;
  action: TrajectoryAction;
  governance: GovernedToolExecutionResult;
  trajectory: {
    decision: 'allow' | 'deny' | 'paused';
    reason: string;
    planId: string;
    sessionId: string;
    stepBefore: number;
    stepAfter: number;
    driftScore: number;
    executionStatus: 'not_executed' | 'completed' | 'blocked' | 'unknown';
  };
}

/** Signals that an external side effect may have committed but cannot yet be verified. */
export class UnknownExternalSideEffectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownExternalSideEffectError';
  }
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
): Promise<GovernedTrajectoryExecution> {
  const trajectoryDecision = authorizeTrajectoryAction(state, action);
  if (!trajectoryDecision.approved) {
    // The action never reached the governed tool executor. Preserve the
    // trajectory exactly and only release the durable in-flight claim.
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
      governance: { result, approved: false, decision: 'TRAJECTORY_DENIED', receiptId: null },
      trajectory: {
        decision: 'deny', reason: trajectoryDecision.reason, planId: state.plan.planId,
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
        governance: { result, approved: false, decision: 'RUN_ACTION_REPLAY', receiptId: null },
        trajectory: {
          decision: 'deny', reason: 'autonomous_action_replay', planId: state.plan.planId,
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
    );
  } catch (error) {
    if (runContext) {
      await completeRunAction(
        runContext.lease,
        runContext.idempotencyKey,
        false,
        crypto.createHash('sha256').update(String(error)).digest('hex'),
      ).catch(() => undefined);
    }
    if (error instanceof UnknownExternalSideEffectError) {
      const pausedState: TrajectoryState = {
        ...state,
        locked: true,
        inFlight: false,
        lockReason: 'external_side_effect_outcome_unknown',
        updatedAt: Date.now(),
      };
      const result = `${error.message}\\nTRAJECTORY PAUSED: the external write outcome is unknown. Reconcile the target branch and blob before any retry.`;
      await writeTrajectoryReceipt({
        sessionId, actionId: action.actionId, toolName: action.toolName, args,
        stateBefore: state, stateAfter: pausedState, actualEffect: result,
        approved: true, decision: 'EXECUTION_STATUS_UNKNOWN',
      }).catch(() => undefined);
      return {
        state: pausedState,
        action,
        result,
        governance: { result, approved: true, decision: 'EXECUTION_STATUS_UNKNOWN', receiptId: null },
        trajectory: {
          decision: 'paused', reason: 'external_side_effect_outcome_unknown',
          planId: state.plan.planId, sessionId, stepBefore: state.currentStep,
          stepAfter: state.currentStep, driftScore: state.driftScore, executionStatus: 'unknown',
        },
      };
    }
    throw error;
  }

  const outcome: TrajectoryOutcome = {
    actionId: action.actionId,
    success: execution.approved,
    dispatched: execution.approved,
    actualEffect: execution.result,
  };
  const nextState = reconcileTrajectoryOutcome(state, outcome);

  try {
    await writeTrajectoryReceipt({
      receiptId: execution.receiptId,
      sessionId,
      actionId: action.actionId,
      toolName: action.toolName,
      args,
      stateBefore: state,
      stateAfter: nextState,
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
        receiptId: execution.receiptId,
      },
      trajectory: {
        decision: 'paused', reason: 'trajectory_receipt_write_failed', planId: state.plan.planId,
        sessionId, stepBefore: state.currentStep, stepAfter: nextState.currentStep,
        driftScore: nextState.driftScore, executionStatus: 'unknown',
      },
    };
  }

  if (runContext) {
    await completeRunAction(
      runContext.lease,
      runContext.idempotencyKey,
      execution.approved,
      crypto.createHash('sha256').update(execution.result).digest('hex'),
      execution.receiptId ?? undefined,
    );
    try {
      await checkpointRun(
        runContext.lease,
        { trajectoryState: nextState },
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
          receiptId: execution.receiptId,
        },
        trajectory: {
          decision: 'paused', reason: error instanceof RunGovernanceError ? `run_${error.code}` : 'run_checkpoint_failed',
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
    receiptId: execution.receiptId,
  };
  return {
    state: nextState, result: execution.result, action, governance,
    trajectory: {
      decision: execution.approved ? 'allow' : 'deny',
      reason: execution.approved ? 'trajectory_authorized' : 'constitutional_tool_denied',
      planId: state.plan.planId, sessionId, stepBefore: state.currentStep,
      stepAfter: nextState.currentStep, driftScore: nextState.driftScore,
      executionStatus: execution.approved ? 'completed' : 'blocked',
    },
  };
}

/** Deterministic action identity helper for adapters that construct plans dynamically. */
export function trajectoryActionId(toolName: string, ordinal: number): string {
  return crypto.createHash('sha256').update(`${ordinal}:${toolName}`).digest('hex').slice(0, 16);
}
