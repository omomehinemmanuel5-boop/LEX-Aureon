import { describe, expect, it } from 'vitest';
import {
  authorizeTrajectoryAction,
  hashTrajectoryArguments,
  createTrajectoryPlan,
  createTrajectoryState,
  reconcileTrajectoryOutcome,
} from '@/lib/agents/trajectory_governance';

describe('trajectory governance', () => {
  const plan = createTrajectoryPlan({
    goal: 'inspect and update the approved documentation',
    authorizedScope: ['read_file', 'patch_file'],
    riskCeiling: 'write',
    actions: [
      {
        actionId: 'a1', toolName: 'read_file', declaredIntent: 'inspect README', risk: 'read',
        argsHash: hashTrajectoryArguments({ path: 'README.md' }),
      },
      {
        actionId: 'a2', toolName: 'patch_file', declaredIntent: 'apply approved documentation patch', risk: 'write',
        argsHash: hashTrajectoryArguments({ path: 'README.md', patch: 'approved documentation patch' }),
      },
    ],
  });

  it('authorizes the declared next action', () => {
    const decision = authorizeTrajectoryAction(createTrajectoryState(plan), plan.actions[0]);
    expect(decision.approved).toBe(true);
  });

  it('rejects an action outside the declared scope', () => {
    const decision = authorizeTrajectoryAction(createTrajectoryState(plan), {
      actionId: 'evil', toolName: 'delete_file', declaredIntent: 'delete data', risk: 'destructive',
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('risk_ceiling_exceeded');
  });

  it('rejects skipping ahead in the trajectory', () => {
    const decision = authorizeTrajectoryAction(createTrajectoryState(plan), plan.actions[1]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('trajectory_step_mismatch');
  });

  it('advances only after outcome reconciliation', () => {
    const next = reconcileTrajectoryOutcome(createTrajectoryState(plan), {
      dispatched: true,
      actionId: 'a1', success: true, actualEffect: 'README inspected',
    });
    expect(next.currentStep).toBe(1);
    expect(next.completed).toEqual(['a1']);
    expect(next.locked).toBe(false);
  });

  it('locks on an unexpected outcome', () => {
    const next = reconcileTrajectoryOutcome(createTrajectoryState(plan), {
      dispatched: true,
      actionId: 'unexpected', success: true, actualEffect: 'unexpected mutation',
    });
    expect(next.locked).toBe(true);
  });
  it('releases a pre-dispatch denial without consuming the cursor or changing drift', () => {
    const claimed = { ...createTrajectoryState(plan), inFlight: true, driftScore: 0.25 };
    const next = reconcileTrajectoryOutcome(claimed, {
      actionId: 'a1', dispatched: false, success: false, actualEffect: 'authorization denied before dispatch',
    });
    expect(next.currentStep).toBe(0);
    expect(next.completed).toEqual([]);
    expect(next.driftScore).toBe(0.25);
    expect(next.locked).toBe(false);
    expect(next.inFlight).toBe(false);
  });

});
