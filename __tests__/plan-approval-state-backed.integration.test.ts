import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({
  getClient: () => clients.current,
}));

import {
  activatePlan,
  beginPlanActivation,
  createPlanActivationContext,
  createPlanDraft,
  finalizePlanStep,
  getPlan,
  getPlanStatus,
  markPlanAwaitingApproval,
  reservePlanStep,
  reconcilePlan,
  suspendPlan,
  verifyPlanActivationAuthorization,
  verifyPlanExecutionContext,
  verifyPlanPostcondition,
  type PlanWrite,
} from '../lib/agents/plan_approval';
import { claimTrajectoryState, getTrajectoryState, lockTrajectoryState } from '../lib/agents/trajectory_session_store';
import { reconcileTrajectoryOutcome } from '../lib/agents/trajectory_governance';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const sha1a = 'a'.repeat(40);
const sha1b = 'b'.repeat(40);
const sha1c = 'c'.repeat(40);
const sha1d = 'd'.repeat(40);

const stubBranchHeadSequence = (heads: string[]) => {
  let index = 0;
  const original = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    object: { sha: heads[Math.min(index++, heads.length - 1)] },
  }), { status: 200, headers: { 'content-type': 'application/json' } })));
  return () => vi.stubGlobal('fetch', original);
};

describe('bounded plan runtime — durable libSQL integration', () => {
  let clientA: Client;
  let clientB: Client;
  let directory: string;
  const priorGitHubToken = process.env.GITHUB_TOKEN;

  beforeAll(async () => {
    process.env.GITHUB_TOKEN = 'test-github-token';
    directory = await mkdtemp(join(tmpdir(), 'lex-plan-runtime-'));
    const databasePath = join(directory, 'plan-runtime.db');
    clientA = createClient({ url: `file:${databasePath}` });
    clientB = createClient({ url: `file:${databasePath}` });
  });

  afterAll(async () => {
    await Promise.all([clientA.close(), clientB.close()]);
    await rm(directory, { recursive: true, force: true });
    if (priorGitHubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = priorGitHubToken;
  });

  it('binds operator approval, activates the linked trajectory, and finalizes an exact write once', async () => {
    const ownerId = 'plan-owner';
    const tenantId = 'plan-tenant';
    const sessionId = 'plan-session';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const secondContent = 'approved second version';
    const secondMessage = 'write approved second version';
    const prTitle = 'Approved plan pull request';
    const prBody = 'Pull request body bound by the approved plan.';
    const write: PlanWrite = {
      index: 0,
      path: 'docs/plan-runtime.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: sha256(content),
      message_sha256: sha256('[Lex CRS Agent] ' + message),
    };
    const secondWrite: PlanWrite = {
      index: 1, path: write.path, op: 'replace', expected_before_sha: 'previous_step',
      result_sha256: sha256(secondContent), message_sha256: sha256('[Lex CRS Agent] ' + secondMessage),
    };

    const restoreFetch = stubBranchHeadSequence(['e'.repeat(40), sha1a]);
    clients.current = clientA;
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId,
      branch: 'fix/plan-runtime',
      base: 'main', branchHeadSha: 'e'.repeat(40), baseHeadSha: 'f'.repeat(40),
      prBaseHeadSha: 'f'.repeat(40),
      writes: [write, secondWrite],
      pr: { draft: true, base: 'govern/release', title_sha256: sha256(prTitle), body_sha256: sha256(prBody) },
    });
    expect(draft.status).toBe('DRAFT');

    const awaiting = await markPlanAwaitingApproval({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-plan-1',
    });
    expect(awaiting.status).toBe('AWAITING_APPROVAL');

    const activating = await beginPlanActivation({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-1',
    });
    expect(activating.status).toBe('ACTIVATING');

    const activationContext = await createPlanActivationContext({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-1',
    });
    expect(await verifyPlanActivationAuthorization(activationContext, {
      toolName: 'activate_plan',
      args: {
        plan_id: draft.planId,
        manifest_hash: draft.manifestHash,
        approval_request_id: 'approval-plan-1',
      },
      sessionId, ownerId, tenantId,
    })).toBe(true);

    const activated = await activatePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-1',
    });
    expect(activated.plan.status).toBe('ACTIVE');
    expect(activated.trajectoryState.currentStep).toBe(0);

    // A second independent client observes the durable plan/trajectory state.
    clients.current = clientB;
    const persistedPlan = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    expect(persistedPlan?.status).toBe('ACTIVE');
    expect((await getTrajectoryState(sessionId))?.plan.planId).toBe(activated.trajectoryState.plan.planId);

    const claimed = await claimTrajectoryState(sessionId, 0);
    expect(claimed).toMatchObject({ currentStep: 0, inFlight: true, version: 1 });
    const activePlan = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    const reservation = await reservePlanStep({
      plan: activePlan!,
      trajectoryState: claimed!,
      ownerId, tenantId, sessionId,
      toolName: 'write_file',
      args: {
        path: write.path,
        branch: 'fix/plan-runtime',
        repo: 'omomehinemmanuel5-boop/LEX-Aureon',
        content,
        message,
        session_id: sessionId,
      },
      beforeMeasurement: { C: 0.4, R: 0.3, S: 0.3, M: 0.3 },
    });

    expect(await verifyPlanExecutionContext(reservation.context, {
      toolName: 'write_file',
      args: reservation.executionArgs,
      sessionId, ownerId, tenantId,
    })).toBe(true);
    expect(await verifyPlanExecutionContext(reservation.context, {
      toolName: 'write_file',
      args: reservation.executionArgs,
      sessionId, ownerId, tenantId: 'different-tenant',
    })).toBe(false);
    expect(await verifyPlanExecutionContext(reservation.context, {
      toolName: 'write_file',
      args: reservation.executionArgs,
      sessionId: 'different-session', ownerId, tenantId,
    })).toBe(false);
    expect(await verifyPlanExecutionContext(reservation.context, {
      toolName: 'write_file',
      args: reservation.executionArgs,
      sessionId, ownerId: 'different-owner', tenantId,
    })).toBe(false);
    expect(await getPlan(draft.planId, ownerId, 'different-tenant', sessionId)).toBeUndefined();
    expect(await getPlan(draft.planId, ownerId, tenantId, 'different-session')).toBeUndefined();

    const completedTrajectory = reconcileTrajectoryOutcome(claimed!, {
      actionId: reservation.actionId,
      dispatched: true,
      success: true,
      actualEffect: 'GitHub write committed with the approved content hash.',
    });
    const branchHeadFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/fix/plan-runtime')) {
        return new Response(JSON.stringify({ object: { sha: sha1a } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/contents/docs/plan-runtime.md?ref=')) {
        return new Response(JSON.stringify({
          sha: sha1b, content: Buffer.from(content, 'utf8').toString('base64'), encoding: 'base64',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/commits/' + sha1a)) {
        return new Response(JSON.stringify({
          parents: [{ sha: 'e'.repeat(40) }],
          commit: { message: '[Lex CRS Agent] ' + message },
          files: [{ filename: write.path, sha: sha1b }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }));
    expect(await verifyPlanPostcondition(reservation.context, {
      commit_sha: sha1a, blob_sha: sha1b, result_sha256: write.result_sha256,
    })).toBe(true);

    const singleFileFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/fix/plan-runtime')) {
        return new Response(JSON.stringify({ object: { sha: sha1a } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/contents/docs/plan-runtime.md?ref=')) {
        return new Response(JSON.stringify({
          sha: sha1b, content: Buffer.from(content, 'utf8').toString('base64'), encoding: 'base64',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/commits/' + sha1a)) {
        return new Response(JSON.stringify({
          parents: [{ sha: 'e'.repeat(40) }],
          commit: { message: '[Lex CRS Agent] ' + message },
          files: [
            { filename: write.path, sha: sha1b },
            { filename: 'unexpected-extra-file.txt', sha: sha1c },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }));
    expect(await verifyPlanPostcondition(reservation.context, {
      commit_sha: sha1a, blob_sha: sha1b, result_sha256: write.result_sha256,
    })).toBe(false);
    vi.stubGlobal('fetch', singleFileFetch);
    vi.stubGlobal('fetch', branchHeadFetch);

    const finalized = await finalizePlanStep({
      context: reservation.context,
      trajectoryState: completedTrajectory,
      expectedTrajectoryVersion: claimed!.version!,
      outcome: 'completed',
      evidence: {
        status: 'committed',
        measurement: 'task_context',
        before: { C: 0.4, R: 0.3, S: 0.3, M: 0.3 },
        after: { C: 0.39, R: 0.31, S: 0.3, M: 0.3 },
        commit_sha: sha1a,
        blob_sha: sha1b,
        result_sha256: write.result_sha256,
      },
    });
    expect(finalized).toBe(true);

    const claimedSecond = await claimTrajectoryState(sessionId, 2);
    const activePlanSecond = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    const reservationSecond = await reservePlanStep({
      plan: activePlanSecond!,
      trajectoryState: claimedSecond!,
      ownerId, tenantId, sessionId,
      toolName: 'write_file',
      args: {
        path: secondWrite.path,
        branch: 'fix/plan-runtime',
        repo: 'omomehinemmanuel5-boop/LEX-Aureon',
        content: secondContent,
        message: secondMessage,
        session_id: sessionId,
      },
      beforeMeasurement: { C: 0.39, R: 0.31, S: 0.3, M: 0.3 },
    });
    expect(reservationSecond.executionArgs.expected_sha).toBe(sha1b);
    expect(await verifyPlanExecutionContext(reservationSecond.context, {
      toolName: 'write_file',
      args: reservationSecond.executionArgs,
      sessionId, ownerId, tenantId,
    })).toBe(true);
    const completedSecond = reconcileTrajectoryOutcome(claimedSecond!, {
      actionId: reservationSecond.actionId,
      dispatched: true,
      success: true,
      actualEffect: 'Second GitHub write committed using the previous step blob SHA.',
    });
    expect(await finalizePlanStep({
      context: reservationSecond.context,
      trajectoryState: completedSecond,
      expectedTrajectoryVersion: claimedSecond!.version!,
      outcome: 'completed',
      evidence: {
        status: 'committed',
        measurement: 'task_context',
        before: { C: 0.39, R: 0.31, S: 0.3, M: 0.3 },
        after: { C: 0.38, R: 0.32, S: 0.3, M: 0.3 },
        commit_sha: sha1c,
        blob_sha: sha1d,
        result_sha256: secondWrite.result_sha256,
      },
    })).toBe(true);

    const claimedPr = await claimTrajectoryState(sessionId, 4);
    expect(claimedPr).toMatchObject({ currentStep: 2, inFlight: true, version: 5 });
    const activePlanPr = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    const branchAndBaseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/fix/plan-runtime')) {
        return new Response(JSON.stringify({ object: { sha: sha1c } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/git/ref/heads/govern/release')) {
        return new Response(JSON.stringify({ object: { sha: 'f'.repeat(40) } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }));
    const prReservation = await reservePlanStep({
      plan: activePlanPr!,
      trajectoryState: claimedPr!,
      ownerId, tenantId, sessionId,
      toolName: 'open_pr',
      args: {
        head: 'fix/plan-runtime', base: 'govern/release',
        title: prTitle, body: prBody, draft: true, session_id: sessionId,
      },
    });
    expect(await verifyPlanExecutionContext(prReservation.context, {
      toolName: 'open_pr', args: prReservation.executionArgs, sessionId, ownerId, tenantId,
    })).toBe(true);
    const prUrl = 'https://github.com/omomehinemmanuel5-boop/LEX-Aureon/pull/123';
    const verifyPrWithHeadRepository = (headRepository: string) => vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/fix/plan-runtime')) {
        return new Response(JSON.stringify({ object: { sha: sha1c } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/git/ref/heads/govern/release')) {
        return new Response(JSON.stringify({ object: { sha: 'f'.repeat(40) } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/pulls/123')) {
        return new Response(JSON.stringify({
          number: 123, html_url: prUrl, title: prTitle, body: prBody, draft: true, state: 'open',
          head: { ref: 'fix/plan-runtime', sha: sha1c, repo: { full_name: headRepository } },
          base: { ref: 'govern/release', sha: 'f'.repeat(40), repo: { full_name: 'omomehinemmanuel5-boop/LEX-Aureon' } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', verifyPrWithHeadRepository('omomehinemmanuel5-boop/LEX-Aureon'));
    const prEvidence = { pr_number: 123, pr_url: prUrl, pr_draft: true, pr_head_sha: sha1c };
    expect(await verifyPlanPostcondition(prReservation.context, prEvidence)).toBe(true);
    vi.stubGlobal('fetch', verifyPrWithHeadRepository('untrusted-fork/LEX-Aureon'));
    expect(await verifyPlanPostcondition(prReservation.context, prEvidence)).toBe(false);
    vi.stubGlobal('fetch', branchAndBaseFetch);

    const completedPr = reconcileTrajectoryOutcome(claimedPr!, {
      actionId: prReservation.actionId,
      dispatched: true,
      success: true,
      actualEffect: 'Draft pull request created and independently verified against the approved repository, head, base, title and body.',
    });
    expect(await finalizePlanStep({
      context: prReservation.context,
      trajectoryState: completedPr,
      expectedTrajectoryVersion: claimedPr!.version!,
      outcome: 'completed',
      evidence: {
        status: 'created', measurement: 'task_context',
        before: { C: 0.38, R: 0.32, S: 0.3, M: 0.3 },
        after: { C: 0.37, R: 0.33, S: 0.3, M: 0.3 },
        ...prEvidence,
      },
    })).toBe(true);

    clients.current = clientA;
    const finalState = await getTrajectoryState(sessionId);
    const finalPlan = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    const status = await getPlanStatus({ planId: draft.planId, ownerId, tenantId, sessionId });
    expect(finalState).toMatchObject({ currentStep: 3, version: 6, inFlight: false });
    expect(finalPlan?.status).toBe('COMPLETED');
    expect(status.steps).toMatchObject([
      { index: 0, status: 'completed' },
      { index: 1, status: 'completed' },
      { index: 2, status: 'completed' },
    ]);
    expect(await verifyPlanExecutionContext(reservationSecond.context, {
      toolName: 'write_file',
      args: reservationSecond.executionArgs,
      sessionId, ownerId, tenantId,
    })).toBe(false);
    expect(await verifyPlanExecutionContext(prReservation.context, {
      toolName: 'open_pr', args: prReservation.executionArgs, sessionId, ownerId, tenantId,
    })).toBe(false);
    restoreFetch();
  });

  it('retires an unreserved plan at an explicit operator-confirmed step boundary', async () => {
    const ownerId = 'plan-owner-cancel';
    const tenantId = 'plan-tenant';
    const sessionId = 'plan-session-cancel';
    const write: PlanWrite = {
      index: 0,
      path: 'docs/plan-cancel.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: sha256('cancelled content'),
      message_sha256: sha256('cancelled message'),
    };
    clients.current = clientA;
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId,
      branch: 'fix/plan-cancel',
      base: 'main', branchHeadSha: 'e'.repeat(40), baseHeadSha: 'f'.repeat(40),
      writes: [write],
    });
    await markPlanAwaitingApproval({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-plan-cancel',
    });
    await beginPlanActivation({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-cancel',
    });
    await activatePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-cancel',
    });
    const state = await getTrajectoryState(sessionId);
    const agedVersion = state!.version ?? 0;
    const aged = { ...state!, version: agedVersion, updatedAt: Date.now() - 31_000 };
    await clientA.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(aged), aged.updatedAt, sessionId, agedVersion],
    });

    const result = await reconcilePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      stepIndex: 0, confirmExecutionStopped: true, operatorAuthorized: true,
    });
    expect(result.status).toBe('retired_unreserved_step');
    expect((await getPlan(draft.planId, ownerId, tenantId, sessionId))?.status).toBe('EXPIRED');
    expect(await getTrajectoryState(sessionId)).toBeUndefined();
  });


  it('blocks timeout reconciliation until the durable unknown reservation has aged 30 seconds', async () => {
    const ownerId = 'plan-owner-timeout-cooldown';
    const tenantId = 'plan-tenant-timeout-cooldown';
    const sessionId = 'plan-session-timeout-cooldown';
    const write: PlanWrite = {
      index: 0,
      path: 'docs/plan-timeout-cooldown.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: sha256('timeout content'),
      message_sha256: sha256('[Lex CRS Agent] timeout cooldown'),
    };
    const restoreFetch = stubBranchHeadSequence(['e'.repeat(40)]);
    try {
      clients.current = clientA;
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId,
      branch: 'fix/plan-timeout-cooldown',
      base: 'main', branchHeadSha: 'e'.repeat(40), baseHeadSha: 'f'.repeat(40),
      writes: [write],
    });
    await markPlanAwaitingApproval({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-timeout-cooldown',
    });
    await beginPlanActivation({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-timeout-cooldown',
    });
    await activatePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-timeout-cooldown',
    });
    const claimed = await claimTrajectoryState(sessionId, 0);
    const activePlan = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    await reservePlanStep({
      plan: activePlan!, trajectoryState: claimed!,
      ownerId, tenantId, sessionId, toolName: 'write_file',
      args: {
        path: write.path, branch: 'fix/plan-timeout-cooldown',
        repo: 'omomehinemmanuel5-boop/LEX-Aureon',
        content: 'timeout content', message: 'timeout cooldown', session_id: sessionId,
      },
      beforeMeasurement: { C: 0.4, R: 0.3, S: 0.3, M: 0.3 },
    });

    const lockStartedAt = Date.now();
    const locked = await lockTrajectoryState(sessionId, 'execution_unknown_after_deadline');
    expect(locked?.updatedAt).toBeGreaterThanOrEqual(lockStartedAt);
    await suspendPlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      reason: 'execution_unknown_after_deadline',
    });

    // Simulate a stale trajectory checkpoint. The reservation timestamp must
    // independently prevent immediate reconciliation after timeout suspension.
    const current = await getTrajectoryState(sessionId);
    const stale = { ...current!, updatedAt: Date.now() - 31_000 };
    await clientA.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(stale), stale.updatedAt, sessionId, current!.version ?? 0],
    });

    await expect(reconcilePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      stepIndex: 0, confirmExecutionStopped: true, operatorAuthorized: true,
    })).rejects.toThrow('Wait at least 30 seconds after the unresolved reservation was recorded before reconciling.');
    } finally {
      restoreFetch();
    }
  });

  it('reconciles an unknown GitHub write only after exact content and commit evidence', async () => {
    const ownerId = 'plan-owner-reconcile';
    const tenantId = 'plan-tenant';
    const sessionId = 'plan-session-reconcile';
    const content = 'exact already-committed content';
    const restoreInitialFetch = stubBranchHeadSequence(['e'.repeat(40)]);
    const write: PlanWrite = {
      index: 0,
      path: 'docs/plan-reconcile.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: sha256(content),
      message_sha256: sha256('[Lex CRS Agent] reconcile commit'),
    };
    clients.current = clientA;
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId,
      branch: 'fix/plan-reconcile',
      base: 'main', branchHeadSha: 'e'.repeat(40), baseHeadSha: 'f'.repeat(40),
      writes: [write],
    });
    await markPlanAwaitingApproval({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, approvalRequestId: 'approval-plan-reconcile',
    });
    await beginPlanActivation({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-reconcile',
    });
    await activatePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      manifestHash: draft.manifestHash, activationRequestId: 'approval-plan-reconcile',
    });
    const claimed = await claimTrajectoryState(sessionId, 0);
    const activePlan = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    await reservePlanStep({
      plan: activePlan!, trajectoryState: claimed!,
      ownerId, tenantId, sessionId, toolName: 'write_file',
      args: {
        path: write.path, branch: 'fix/plan-reconcile',
        repo: 'omomehinemmanuel5-boop/LEX-Aureon',
        content, message: 'reconcile commit', session_id: sessionId,
      },
      beforeMeasurement: { C: 0.4, R: 0.3, S: 0.3, M: 0.3 },
    });
    await suspendPlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      reason: 'external write outcome unknown',
    });
    const lockedState = {
      ...claimed!,
      inFlight: false,
      locked: true,
      lockReason: 'external_side_effect_outcome_unknown',
      version: (claimed!.version ?? 0) + 1,
      updatedAt: Date.now() - 31_000,
    };
    await clientA.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, version = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(lockedState), lockedState.version, lockedState.updatedAt, sessionId, claimed!.version ?? 0],
    });
    await clientA.execute({
      sql: 'UPDATE plan_step_reservations SET completed_at = ? WHERE plan_id = ? AND step_index = 0',
      args: [lockedState.updatedAt, draft.planId],
    });

    const commitSha = 'c'.repeat(40);
    const blobSha = 'b'.repeat(40);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/contents/docs/plan-reconcile.md?ref=')) {
        return new Response(JSON.stringify({
          sha: blobSha,
          encoding: 'base64',
          content: Buffer.from(content, 'utf8').toString('base64'),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/commits?path=')) {
        return new Response(JSON.stringify([{ sha: commitSha }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/commits/' + commitSha)) {
        return new Response(JSON.stringify({
          parents: [{ sha: 'e'.repeat(40) }],
          commit: { message: '[Lex CRS Agent] reconcile commit' },
          files: [{ filename: write.path, sha: blobSha }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/git/ref/heads/fix/plan-reconcile')) {
        return new Response(JSON.stringify({ object: { sha: commitSha } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }));

    const result = await reconcilePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      stepIndex: 0, confirmExecutionStopped: true, operatorAuthorized: true,
      afterMeasurement: { C: 0.39, R: 0.31, S: 0.3, M: 0.3 },
    });
    vi.stubGlobal('fetch', originalFetch);
    restoreInitialFetch();
    expect(result.status).toBe('reconciled');
    expect(result.receipt_persisted).toBe(true);
    expect((await getPlan(draft.planId, ownerId, tenantId, sessionId))?.status).toBe('COMPLETED');
    expect(await getTrajectoryState(sessionId)).toMatchObject({ currentStep: 1, locked: false, inFlight: false });
  });

});
