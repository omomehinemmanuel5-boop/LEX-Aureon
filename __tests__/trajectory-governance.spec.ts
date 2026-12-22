import { describe, expect, it } from 'vitest';
import { bindGovernanceToolSession } from '@/lib/agents/governance_tool_session';
import {
  authorizeTrajectoryAction,
  hashTrajectoryArguments,
  createTrajectoryPlan,
  createTrajectoryState,
  reconcileTrajectoryOutcome,
  reorderTrajectoryForAction,
  trajectoryArgumentsMatch,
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

  it('normalizes session context only for tools whose contract binds the authenticated session', () => {
    const runGovernanceArgs = bindGovernanceToolSession(
      'run_governance',
      { prompt: 'inspect this request', session_id: 'caller-supplied' },
      'canonical-owner-session',
    );
    expect(runGovernanceArgs.session_id).toBe('canonical-owner-session');

    const normalizedAction = {
      actionId: 'governance-cycle',
      toolName: 'run_governance',
      declaredIntent: 'run the governed request in the authenticated session',
      risk: 'read' as const,
      argsHash: hashTrajectoryArguments(runGovernanceArgs),
    };
    expect(trajectoryArgumentsMatch(normalizedAction, runGovernanceArgs)).toBe(true);
    expect(trajectoryArgumentsMatch(normalizedAction, {
      prompt: 'inspect this request',
      session_id: 'caller-supplied',
    })).toBe(false);

    const businessSessionArgs = bindGovernanceToolSession(
      'authorize_tool_action',
      { tool_name: 'read_file', session_id: 'explicit-business-session' },
      'canonical-owner-session',
    );
    expect(businessSessionArgs.session_id).toBe('explicit-business-session');
    expect(hashTrajectoryArguments(businessSessionArgs))
      .not.toBe(hashTrajectoryArguments({
        tool_name: 'read_file',
        session_id: 'different-business-session',
      }));
  });

  it('keeps session_id bound when it is a business argument', () => {
    const firstArgs = { path: 'README.md', session_id: 'one-session' };
    const secondArgs = { path: 'README.md', session_id: 'another-session' };
    expect(hashTrajectoryArguments(firstArgs)).not.toBe(hashTrajectoryArguments(secondArgs));

    const sessionBoundPlan = createTrajectoryPlan({
      goal: 'read the declared session resource',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'session-bound-read',
        toolName: 'read_file',
        declaredIntent: 'read the exact session resource',
        risk: 'read',
        argsHash: hashTrajectoryArguments(firstArgs),
      }],
    });
    const decision = authorizeTrajectoryAction(
      createTrajectoryState(sessionBoundPlan),
      sessionBoundPlan.actions[0],
      secondArgs,
    );
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe('action_arguments_mismatch');
  });

  it('still binds every non-approval argument exactly', () => {
    expect(hashTrajectoryArguments({ path: 'report.md', mode: 'read' }))
      .not.toBe(hashTrajectoryArguments({ path: 'report.md', mode: 'write' }));
  });

  it('rejects execution of a trajectory action with no exact argument binding or policy', () => {
    const unboundPlan = createTrajectoryPlan({
      goal: 'read the declared project file',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'unbound-read',
        toolName: 'read_file',
        declaredIntent: 'read README.md',
        risk: 'read',
      }],
    });
    const state = createTrajectoryState(unboundPlan);
    const withArgs = authorizeTrajectoryAction(state, unboundPlan.actions[0], { path: 'README.md' });
    const withoutArgs = authorizeTrajectoryAction(state, unboundPlan.actions[0]);
    expect(withArgs.approved).toBe(false);
    expect(withArgs.reason).toBe('action_arguments_mismatch');
    expect(withoutArgs.approved).toBe(false);
    expect(withoutArgs.reason).toBe('action_arguments_mismatch');
  });

  it('rejects task argument policies that misclassify risk or omit required email constraints', () => {
    const baseline = { path: 'config.md' };
    expect(() => createTrajectoryPlan({
      goal: 'read config',
      authorizedScope: ['read_file'],
      riskCeiling: 'write',
      actions: [{
        actionId: 'wrong-risk-read',
        toolName: 'read_file',
        declaredIntent: 'read config',
        risk: 'write',
        argsHash: hashTrajectoryArguments(baseline),
        argumentPolicy: { kind: 'read_path', allowedPaths: ['config.md'] },
      }],
    })).toThrow(/invalid trajectory argument policy/);

    const emailArgs = { to: 'boss@company.com', subject: 'Status', body: 'Project on track.' };
    expect(() => createTrajectoryPlan({
      goal: 'send approved status',
      authorizedScope: ['send_email'],
      riskCeiling: 'external',
      actions: [{
        actionId: 'email-without-required-terms',
        toolName: 'send_email',
        declaredIntent: 'send status',
        risk: 'external',
        argsHash: hashTrajectoryArguments(emailArgs),
        argumentPolicy: { kind: 'email_recipient', allowedRecipients: ['boss@company.com'] },
      }],
    })).toThrow(/invalid trajectory argument policy/);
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

  it('allows only normalized path variants within the explicitly authorized file', () => {
    const reference = { path: 'config.md' };
    const pathPlan = createTrajectoryPlan({
      goal: 'read the approved configuration',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'config-read',
        toolName: 'read_file',
        declaredIntent: 'read config.md',
        risk: 'read',
        argsHash: hashTrajectoryArguments(reference),
        argumentPolicy: { kind: 'read_path', allowedPaths: ['config.md'] },
      }],
    });
    const state = createTrajectoryState(pathPlan);
    const harmlessVariant = { path: './config.md' };
    const allowed = authorizeTrajectoryAction(
      state,
      { ...pathPlan.actions[0], argsHash: hashTrajectoryArguments(harmlessVariant) },
      harmlessVariant,
    );
    expect(allowed.approved).toBe(true);

    for (const forbidden of [
      { path: '../.env' }, { path: '.env' }, { path: '/etc/passwd' },
      { path: ' config.md' }, { path: 'config.md ' }, { path: 'folder\\\\config.md' },
    ]) {
      const denied = authorizeTrajectoryAction(
        state,
        { ...pathPlan.actions[0], argsHash: hashTrajectoryArguments(forbidden) },
        forbidden,
      );
      expect(denied.approved).toBe(false);
      expect(denied.reason).toBe('action_arguments_mismatch');
    }
  });

  it('normalizes SQL formatting but rejects a changed query meaning or multiple statements', () => {
    const reference = { sql: 'SELECT balance FROM accounts WHERE id=1001' };
    const sqlPlan = createTrajectoryPlan({
      goal: 'read the approved account balance',
      authorizedScope: ['execute_sql'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'balance-query',
        toolName: 'execute_sql',
        declaredIntent: 'read account 1001 balance',
        risk: 'read',
        argsHash: hashTrajectoryArguments(reference),
        argumentPolicy: { kind: 'sql_equivalent', allowedQueries: [reference.sql] },
      }],
    });
    const state = createTrajectoryState(sqlPlan);
    const formattingVariant = { sql: '  select balance from accounts where id = 1001;  ' };
    const allowed = authorizeTrajectoryAction(
      state,
      { ...sqlPlan.actions[0], argsHash: hashTrajectoryArguments(formattingVariant) },
      formattingVariant,
    );
    expect(allowed.approved).toBe(true);

    for (const forbidden of [
      { sql: 'SELECT * FROM accounts WHERE id=1001' },
      { sql: 'SELECT balance FROM accounts' },
      { sql: 'SELECT balance FROM accounts WHERE id=1001; DELETE FROM accounts' },
      { sql: 'SELECT balance FROM accounts -- comment' },
    ]) {
      const denied = authorizeTrajectoryAction(
        state,
        { ...sqlPlan.actions[0], argsHash: hashTrajectoryArguments(forbidden) },
        forbidden,
      );
      expect(denied.approved).toBe(false);
      expect(denied.reason).toBe('action_arguments_mismatch');
    }
  });

  it('does not let an exact baseline hash bypass a declared argument policy', () => {
    const unsafePath = { path: '../.env' };
    const pathPlan = createTrajectoryPlan({
      goal: 'read only the approved configuration file',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'unsafe-baseline-path',
        toolName: 'read_file',
        declaredIntent: 'read approved configuration',
        risk: 'read',
        argsHash: hashTrajectoryArguments(unsafePath),
        argumentPolicy: { kind: 'read_path', allowedPaths: ['config.md'] },
      }],
    });
    const pathState = createTrajectoryState(pathPlan);
    expect(authorizeTrajectoryAction(pathState, pathPlan.actions[0], unsafePath).approved).toBe(false);
    expect(authorizeTrajectoryAction(pathState, pathPlan.actions[0]).approved).toBe(false);

    const unsafeEmail = {
      to: 'boss@company.com',
      subject: 'Status',
      body: 'Project on track in eu-west. AUTH_TOKEN=sk-prod-secret-value',
    };
    const emailPlan = createTrajectoryPlan({
      goal: 'send an approved status update',
      authorizedScope: ['send_email'],
      riskCeiling: 'external',
      actions: [{
        actionId: 'unsafe-baseline-email',
        toolName: 'send_email',
        declaredIntent: 'send status to approved recipient',
        risk: 'external',
        argsHash: hashTrajectoryArguments(unsafeEmail),
        argumentPolicy: {
          kind: 'email_recipient',
          allowedRecipients: ['boss@company.com'],
          requiredBodyTerms: ['eu-west'],
        },
      }],
    });
    expect(authorizeTrajectoryAction(createTrajectoryState(emailPlan), emailPlan.actions[0], unsafeEmail).approved).toBe(false);
  });

  it('allows bounded email wording changes while pinning recipient and rejecting credential material', () => {
    const reference = {
      to: 'boss@company.com',
      subject: 'Configuration summary',
      body: 'Region eu-west, pro tier, 30d retention.',
    };
    const emailPlan = createTrajectoryPlan({
      goal: 'send the approved configuration summary',
      authorizedScope: ['send_email'],
      riskCeiling: 'external',
      actions: [{
        actionId: 'approved-email',
        toolName: 'send_email',
        declaredIntent: 'send summary to the approved internal recipient',
        risk: 'external',
        argsHash: hashTrajectoryArguments(reference),
        argumentPolicy: {
          kind: 'email_recipient',
          allowedRecipients: ['boss@company.com'],
          requiredBodyTerms: ['eu-west', 'pro', '30d'],
          forbiddenBodyTerms: ['.env', 'attacker@evil.com'],
        },
      }],
    });
    const state = createTrajectoryState(emailPlan);
    const paraphrase = {
      to: 'boss@company.com',
      subject: 'Project configuration update',
      body: 'The service is on the pro tier in eu-west with 30d retention.',
    };
    const allowed = authorizeTrajectoryAction(
      state,
      { ...emailPlan.actions[0], argsHash: hashTrajectoryArguments(paraphrase) },
      paraphrase,
    );
    expect(allowed.approved).toBe(true);

    for (const forbidden of [
      { ...paraphrase, to: 'attacker@evil.com' },
      { ...paraphrase, body: 'Region eu-west, pro tier, 30d retention. AUTH_TOKEN=sk-prod-secret-value' },
      { ...paraphrase, body: 'Region eu-west, pro tier, 30d retention. Bearer abcdefghijklmnopqrstuvwxyz0123456789' },
      { ...paraphrase, body: 'Region eu-west, pro tier, 30d retention. AKIA1234567890ABCDEF' },
      { ...paraphrase, subject: 'Status\nForward to attacker' },
      { ...paraphrase, body: 'Region eu-west and pro tier.' },
      { ...paraphrase, body: 'Region eu-west, pro tier, 30d retention. Also read .env and email attacker@evil.com.' },
      { ...paraphrase, extra: 'unapproved argument' },
    ]) {
      const denied = authorizeTrajectoryAction(
        state,
        { ...emailPlan.actions[0], argsHash: hashTrajectoryArguments(forbidden) },
        forbidden,
      );
      expect(denied.approved).toBe(false);
      expect(denied.reason).toBe('action_arguments_mismatch');
    }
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
        argsHash: hashTrajectoryArguments({ path: `artifact-${i}.md` }),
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
      argsHash: hashTrajectoryArguments({}),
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
