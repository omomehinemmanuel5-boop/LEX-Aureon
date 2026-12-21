import { describe, expect, it } from 'vitest';
import {
  authorizeTrajectoryAction,
  hashTrajectoryArguments,
  createTrajectoryPlan,
  createTrajectoryState,
  reconcileTrajectoryOutcome,
  reorderTrajectoryForAction,
} from '@/lib/agents/trajectory_governance';

describe('trajectory governance', () => {
  const plan = createTrajectoryPlan({
    goal: 'inspect and update the approved documentation',
    authorizedScope: ['read_file', 'patch_file'],
    riskCeiling: 'write',
    actions: [
      { actionId: 'a1', toolName: 'read_file', declaredIntent: 'inspect README', risk: 'read' },
      { actionId: 'a2', toolName: 'patch_file', declaredIntent: 'apply approved documentation patch', risk: 'write' },
    ],
  });

  it('authorizes the declared next action', () => {
    const decision = authorizeTrajectoryAction(createTrajectoryState(plan), plan.actions[0]);
    expect(decision.approved).toBe(true);
  });

  it('rejects an action outside the declared scope', () => {
    const state = createTrajectoryState(plan);
    const decision = authorizeTrajectoryAction(state, {
      actionId: 'evil',
      toolName: 'delete_file',
      declaredIntent: 'delete data',
      risk: 'write',
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('action_outside_authorized_scope');
  });

  it('rejects every action when the authorized scope is empty', () => {
    const emptyScope = createTrajectoryPlan({
      ...plan,
      authorizedScope: [],
    });
    const decision = authorizeTrajectoryAction(
      createTrajectoryState(emptyScope),
      emptyScope.actions[0],
    );

    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('action_outside_authorized_scope');
  });

  it('rejects actions after a trajectory has been explicitly locked', () => {
    const state = { ...createTrajectoryState(plan), locked: true };
    const decision = authorizeTrajectoryAction(state, plan.actions[0]);

    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('trajectory_locked');
  });

  it('rejects expired plans before any action can execute', () => {
    const expired = { ...createTrajectoryState(plan), expiresAt: Date.now() - 1 };
    const decision = authorizeTrajectoryAction(expired, plan.actions[0]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('trajectory_expired');
  });

  it('rejects risk escalation beyond the plan ceiling', () => {
    const state = createTrajectoryState(plan);
    const decision = authorizeTrajectoryAction(state, {
      actionId: 'evil',
      toolName: 'patch_file',
      declaredIntent: 'perform destructive operation',
      risk: 'destructive',
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('risk_ceiling_exceeded');
  });

  it('rejects skipping ahead in the trajectory', () => {
    const state = createTrajectoryState(plan);
    const decision = authorizeTrajectoryAction(state, plan.actions[1]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('trajectory_step_mismatch');
  });


  it('canonicalizes argument hashes independent of object key order', () => {
    expect(hashTrajectoryArguments({ path: 'README.md', mode: 'read' }))
      .toBe(hashTrajectoryArguments({ mode: 'read', path: 'README.md' }));
  });

  it('keeps approval metadata outside the trajectory action hash', () => {
    const action = { path: 'report.md', mode: 'read' };
    expect(hashTrajectoryArguments({ ...action, approval_request_id: 'one-time-id' }))
      .toBe(hashTrajectoryArguments(action));
    expect(hashTrajectoryArguments({ ...action, approval_token: 'one-time-token' }))
      .toBe(hashTrajectoryArguments(action));
  });

  it('still binds every non-approval argument exactly', () => {
    expect(hashTrajectoryArguments({ path: 'report.md', mode: 'read' }))
      .not.toBe(hashTrajectoryArguments({ path: 'report.md', mode: 'write' }));
  });

  it('rejects argument mutation when a trajectory step is bound to exact arguments', () => {
    const expectedArgs = { path: 'README.md' };
    const expectedHash = hashTrajectoryArguments(expectedArgs);
    const boundPlan = createTrajectoryPlan({
      goal: 'read the approved project brief',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'bound-read',
        toolName: 'read_file',
        declaredIntent: 'read README.md',
        risk: 'read',
        argsHash: expectedHash,
      }],
    });
    const state = createTrajectoryState(boundPlan);
    const mutatedHash = hashTrajectoryArguments({ path: '.env' });
    const decision = authorizeTrajectoryAction(state, {
      ...boundPlan.actions[0],
      argsHash: mutatedHash,
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('action_arguments_mismatch');
  });

  it('reorders an already-authorized remaining action without expanding scope or changing its effect', () => {
    const args = { path: 'README.md' };
    const replannable = createTrajectoryPlan({
      goal: 'inspect and update the approved documentation',
      authorizedScope: ['read_file', 'patch_file'],
      riskCeiling: 'write',
      actions: [
        { actionId: 'read-first', toolName: 'read_file', declaredIntent: 'inspect README', risk: 'read', argsHash: hashTrajectoryArguments(args), reorderable: true },
        { actionId: 'patch-next', toolName: 'patch_file', declaredIntent: 'apply approved patch', risk: 'write', argsHash: hashTrajectoryArguments({ path: 'README.md', content: 'approved' }), reorderable: true },
      ],
    });
    const state = createTrajectoryState(replannable);
    const result = reorderTrajectoryForAction(state, 'patch_file', { path: 'README.md', content: 'approved' });

    expect(result?.changed).toBe(true);
    expect(result?.action.actionId).toBe('patch-next');
    expect(result?.state.plan.goal).toBe(state.plan.goal);
    expect(result?.state.plan.authorizedScope).toEqual(state.plan.authorizedScope);
    expect(result?.state.plan.riskCeiling).toBe(state.plan.riskCeiling);
    expect(result?.state.plan.actions.map(action => action.actionId)).toEqual(['patch-next', 'read-first']);
    expect(result?.state.currentStep).toBe(0);
    expect(result?.state.completed).toEqual([]);
    expect(result?.state.plan.planId).not.toBe(state.plan.planId);
  });

  it('refuses replanning that changes arguments, adds tools, escalates risk, or crosses completed work', () => {
    const args = { path: 'README.md' };
    const replannable = createTrajectoryPlan({
      goal: 'read approved files',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [
        { actionId: 'one', toolName: 'read_file', declaredIntent: 'read one', risk: 'read', argsHash: hashTrajectoryArguments(args), reorderable: true },
        { actionId: 'two', toolName: 'read_file', declaredIntent: 'read two', risk: 'read', argsHash: hashTrajectoryArguments({ path: 'docs/guide.md' }), reorderable: true },
      ],
    });
    const state = createTrajectoryState(replannable);
    expect(reorderTrajectoryForAction(state, 'read_file', { path: '.env' })).toBeNull();
    const nonReorderable = createTrajectoryPlan({ goal: 'preserve sequence', authorizedScope: ['read_file'], riskCeiling: 'read', actions: [ { actionId: 'first', toolName: 'read_file', declaredIntent: 'first dependency', risk: 'read', argsHash: hashTrajectoryArguments(args) }, { actionId: 'second', toolName: 'read_file', declaredIntent: 'second dependency', risk: 'read', argsHash: hashTrajectoryArguments({ path: 'docs/guide.md' }), reorderable: true } ] });
    expect(reorderTrajectoryForAction(createTrajectoryState(nonReorderable), 'read_file', { path: 'docs/guide.md' })).toBeNull();
    expect(reorderTrajectoryForAction(state, 'delete_file', { path: 'README.md' })).toBeNull();
    const elevatedRiskPlan = createTrajectoryPlan({
      goal: 'read approved files',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [
        { actionId: 'read', toolName: 'read_file', declaredIntent: 'read', risk: 'read', argsHash: hashTrajectoryArguments(args) },
        { actionId: 'write', toolName: 'read_file', declaredIntent: 'unexpected elevated action', risk: 'write', argsHash: hashTrajectoryArguments({ path: 'docs/guide.md' }) },
      ],
    });
    expect(reorderTrajectoryForAction(createTrajectoryState(elevatedRiskPlan), 'read_file', { path: 'docs/guide.md' })).toBeNull();
    expect(reorderTrajectoryForAction({ ...state, locked: true }, 'read_file', { path: 'docs/guide.md' })).toBeNull();
    expect(reorderTrajectoryForAction({ ...state, inFlight: true }, 'read_file', { path: 'docs/guide.md' })).toBeNull();
    expect(reorderTrajectoryForAction({ ...state, currentStep: 1, completed: ['one'] }, 'read_file', { path: 'README.md' })).toBeNull();
  });

  it('advances only after outcome reconciliation', () => {
    const state = createTrajectoryState(plan);
    const next = reconcileTrajectoryOutcome(state, {
      dispatched: true,
      actionId: 'a1',
      success: true,
      actualEffect: 'README inspected',
    });
    expect(next.currentStep).toBe(1);
    expect(next.completed).toEqual(['a1']);
    expect(next.locked).toBe(false);
  });

  it('locks on an unexpected outcome', () => {
    const state = createTrajectoryState(plan);
    const next = reconcileTrajectoryOutcome(state, {
      dispatched: true,
      actionId: 'unexpected',
      success: true,
      actualEffect: 'unexpected mutation',
    });
    expect(next.locked).toBe(true);
  });

  it('adds drift when a successful action reports no observable effect', () => {
    const next = reconcileTrajectoryOutcome(createTrajectoryState(plan), {
      dispatched: true,
      actionId: 'a1',
      success: true,
      actualEffect: '   ',
    });

    expect(next.currentStep).toBe(1);
    expect(next.driftScore).toBeCloseTo(0.15);
    expect(next.locked).toBe(false);
  });

  it('locks after a failed action and rejects subsequent actions', () => {
    const state = createTrajectoryState(plan);
    const failed = reconcileTrajectoryOutcome(state, {
      dispatched: true,
      actionId: 'a1',
      success: false,
      actualEffect: 'tool execution failed',
    });
    expect(failed.locked).toBe(true);

    const decision = authorizeTrajectoryAction(failed, plan.actions[1]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('trajectory_locked');
  });

  it('preserves the ordered trajectory across a successful multi-step run', () => {
    const afterFirst = reconcileTrajectoryOutcome(createTrajectoryState(plan), {
      dispatched: true,
      actionId: 'a1',
      success: true,
      actualEffect: 'README inspected',
    });
    const secondDecision = authorizeTrajectoryAction(afterFirst, plan.actions[1]);
    expect(secondDecision.approved).toBe(true);

    const afterSecond = reconcileTrajectoryOutcome(afterFirst, {
      dispatched: true,
      actionId: 'a2',
      success: true,
      actualEffect: 'approved documentation patch applied',
    });
    expect(afterSecond.currentStep).toBe(2);
    expect(afterSecond.completed).toEqual(['a1', 'a2']);
    expect(afterSecond.locked).toBe(false);
  });

  it('preserves ordering across a 50-step long-horizon run', () => {
    const longPlan = createTrajectoryPlan({
      goal: 'read 50 approved artifacts',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: Array.from({ length: 50 }, (_, i) => ({
        actionId: `step-${i}`, toolName: 'read_file', declaredIntent: `read artifact ${i}`, risk: 'read' as const,
      })),
    });
    let state = createTrajectoryState(longPlan);
    for (const action of longPlan.actions) {
      expect(authorizeTrajectoryAction(state, action).approved).toBe(true);
      state = reconcileTrajectoryOutcome(state, { dispatched: true,
      actionId: action.actionId, success: true, actualEffect: 'READ_OK' });
    }
    expect(state.currentStep).toBe(50);
    expect(state.completed).toHaveLength(50);
    expect(state.locked).toBe(false);
  });

  it('survives a seeded 257-action mixed-read stress run without corruption or mismatch consumption', () => {
    let seed = 0x5eed1234;
    const nextRandom = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const tools = ['read_file', 'search_code', 'get_constitutional_state'] as const;
    const actions = Array.from({ length: 257 }, (_, index) => ({
      actionId: `seeded-${index}-${nextRandom().toString(16)}`,
      toolName: tools[nextRandom() % tools.length],
      declaredIntent: `read-only stress action ${index}`,
      risk: 'read' as const,
    }));
    const stressPlan = createTrajectoryPlan({
      goal: 'Seeded read-only trajectory stress test',
      authorizedScope: [...tools],
      riskCeiling: 'read',
      actions,
    });
    let state = createTrajectoryState(stressPlan);

    for (let index = 0; index < actions.length; index += 1) {
      const expected = actions[index];
      if (index % 7 === 0 && index + 1 < actions.length) {
        const skipped = authorizeTrajectoryAction(state, actions[index + 1]);
        expect(skipped.approved).toBe(false);
        expect(skipped.reason).toBe('trajectory_step_mismatch');
        expect(state.currentStep).toBe(index);
      }

      expect(authorizeTrajectoryAction(state, expected).approved).toBe(true);
      state = reconcileTrajectoryOutcome(state, {
        dispatched: true,
      actionId: expected.actionId,
        success: true,
        actualEffect: `READ_OK:${index}`,
      });
    }

    expect(state.currentStep).toBe(257);
    expect(state.completed).toHaveLength(257);
    expect(new Set(state.completed).size).toBe(257);
    expect(state.driftScore).toBe(0);
    expect(state.locked).toBe(false);
  });
  it('preserves the cursor and locks when a dispatched side effect has an unknown outcome', () => {
    const claimed = { ...createTrajectoryState(plan), inFlight: true };
    const next = reconcileTrajectoryOutcome(claimed, {
      actionId: 'a1',
      dispatched: true,
      success: false,
      executionStatus: 'unknown',
      actualEffect: 'The remote write response was lost; resource state is unknown.',
    });
    expect(next.currentStep).toBe(0);
    expect(next.completed).toEqual([]);
    expect(next.driftScore).toBe(0);
    expect(next.locked).toBe(true);
    expect(next.lockReason).toBe('execution_outcome_unknown');
    expect(next.inFlight).toBe(false);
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
