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
  verifyPlanActivationAuthorization,
  verifyPlanExecutionContext,
  type PlanWrite,
} from '../lib/agents/plan_approval';
import { claimTrajectoryState, getTrajectoryState } from '../lib/agents/trajectory_session_store';
import { reconcileTrajectoryOutcome } from '../lib/agents/trajectory_governance';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const sha1a = 'a'.repeat(40);
const sha1b = 'b'.repeat(40);

describe('bounded plan runtime — durable libSQL integration', () => {
  let clientA: Client;
  let clientB: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-plan-runtime-'));
    const databasePath = join(directory, 'plan-runtime.db');
    clientA = createClient({ url: \`file:\${databasePath}\` });
    clientB = createClient({ url: \`file:\${databasePath}\` });
  });

  afterAll(async () => {
    await Promise.all([clientA.close(), clientB.close()]);
    await rm(directory, { recursive: true, force: true });
  });

  it('binds operator approval, activates the linked trajectory, and finalizes an exact write once', async () => {
    const ownerId = 'plan-owner';
    const tenantId = 'plan-tenant';
    const sessionId = 'plan-session';
    const content = 'approved plan content';
    const message = 'write approved plan content';
    const write: PlanWrite = {
      index: 0,
      path: 'docs/plan-runtime.md',
      op: 'create',
      expected_before_sha: null,
      result_sha256: sha256(content),
      message_sha256: sha256(message),
    };

    clients.current = clientA;
    const draft = await createPlanDraft({
      ownerId, tenantId, sessionId,
      branch: 'fix/plan-runtime',
      base: 'main',
      writes: [write],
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

    const completedTrajectory = reconcileTrajectoryOutcome(claimed!, {
      actionId: reservation.actionId,
      dispatched: true,
      success: true,
      actualEffect: 'GitHub write committed with the approved content hash.',
    });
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

    clients.current = clientA;
    const finalState = await getTrajectoryState(sessionId);
    const finalPlan = await getPlan(draft.planId, ownerId, tenantId, sessionId);
    const status = await getPlanStatus({ planId: draft.planId, ownerId, tenantId, sessionId });
    expect(finalState).toMatchObject({ currentStep: 1, version: 2, inFlight: false });
    expect(finalPlan?.status).toBe('COMPLETED');
    expect(status.steps).toMatchObject([{ index: 0, status: 'completed' }]);
    expect(await verifyPlanExecutionContext(reservation.context, {
      toolName: 'write_file',
      args: reservation.executionArgs,
      sessionId, ownerId, tenantId,
    })).toBe(false);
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
      base: 'main',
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
    const aged = { ...state!, updatedAt: Date.now() - 31_000 };
    await clientA.execute({
      sql: 'UPDATE trajectory_state SET state_json = ?, updated_at = ? WHERE session_id = ? AND version = ?',
      args: [JSON.stringify(aged), aged.updatedAt, sessionId, aged.version],
    });

    const result = await reconcilePlan({
      planId: draft.planId, ownerId, tenantId, sessionId,
      stepIndex: 0, confirmExecutionStopped: true, operatorAuthorized: true,
    });
    expect(result.status).toBe('retired_unreserved_step');
    expect((await getPlan(draft.planId, ownerId, tenantId, sessionId))?.status).toBe('EXPIRED');
    expect(await getTrajectoryState(sessionId)).toBeUndefined();
  });

});
