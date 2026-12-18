import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({ getClient: () => clients.current }));

import {
  checkpointRun,
  completeAutonomousRun,
  completeRunAction,
  createAutonomousRun,
  getAutonomousRunForOwner,
  pauseAutonomousRun,
  recoverExpiredRun,
  reserveRunAction,
  resumeAutonomousRun,
} from '../lib/agents/autonomous_run_supervisor';

describe('autonomous run supervisor — real libSQL integration', () => {
  let client: Client;
  let directory: string;
  let databasePath: string;

  beforeAll(async () => {
    vi.stubEnv('MCP_SESSION_SECRET', 'integration-test-secret-with-at-least-32-characters');
    directory = await mkdtemp(join(tmpdir(), 'lex-autonomous-run-'));
    databasePath = join(directory, 'autonomous-runs.db');
    client = createClient({ url: `file:${databasePath}` });
    clients.current = client;
  });

  afterAll(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('persists encrypted checkpoints, binds identity, replays safely, and recovers expired leases', async () => {
    const created = await createAutonomousRun({
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
      sessionId: 'owner-integration:session-a',
      actionBudget: 2,
      riskBudget: 2,
    });

    const checkpoint = await checkpointRun(
      created.lease,
      { trajectoryState: { task: 'integration task', executionProfile: 'coding' } },
      0,
    );
    expect(checkpoint.checkpointVersion).toBe(1);

    const stored = await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
    });
    expect(stored?.checkpoint.trajectoryState).toEqual({
      task: 'integration task',
      executionProfile: 'coding',
    });
    expect(await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
      sessionId: 'owner-integration:session-a',
    })).toBeDefined();
    expect(await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
      sessionId: 'owner-integration:other-session',
    })).toBeUndefined();
    expect(await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'another-tenant',
    })).toBeUndefined();

    const reservation = await reserveRunAction(
      created.lease, 'integration-action-1', 'write_file', 'args-hash-1', 1,
    );
    expect(reservation).toMatchObject({ replay: false, status: 'reserved' });

    const actionState = {
      taskRootId: 'agent-task:integration',
      currentPlanId: 'plan-integration',
      graph: [{ sourceId: 'plan-integration', origin: 'model_plan' }],
    };
    await completeRunAction(
      created.lease,
      'integration-action-1',
      true,
      'result-hash-1',
      'receipt-integration',
      'bounded persisted result',
      { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-integration' },
      false,
      actionState,
      'write_file',
      'args-hash-1',
    );

    const replay = await reserveRunAction(
      created.lease, 'integration-action-1', 'write_file', 'args-hash-1', 1,
    );
    expect(replay).toMatchObject({
      replay: true,
      status: 'completed',
      result: 'bounded persisted result',
      receiptId: 'receipt-integration',
      governance: { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-integration' },
      actionState,
    });

    await expect(reserveRunAction(
      created.lease, 'integration-action-1', 'write_file', 'different-args-hash', 1,
    )).rejects.toMatchObject({ code: 'idempotency_key_reused' });

    // Consume the second and final action slot with a durable reservation.
    // The third distinct action must now fail against the persisted run budget.
    const uncertain = await reserveRunAction(
      created.lease, 'integration-action-uncertain', 'write_file', 'args-hash-uncertain', 1,
    );
    expect(uncertain).toMatchObject({ replay: false, status: 'reserved', attempt: 1 });
    await expect(reserveRunAction(
      created.lease, 'integration-action-3', 'write_file', 'args-hash-3', 1,
    )).rejects.toMatchObject({ code: 'action_budget_exhausted' });

    // Simulate process interruption after the durable reservation but before
    // the external handler outcome is recorded. A resumed lease must observe
    // the unresolved reservation and suppress dispatch rather than retry it.
    await pauseAutonomousRun(created.lease);
    const afterInterruption = await resumeAutonomousRun(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
      sessionId: 'owner-integration:session-a',
    });
    const suppressed = await reserveRunAction(
      afterInterruption.lease, 'integration-action-uncertain', 'write_file', 'args-hash-uncertain', 1,
    );
    expect(suppressed).toMatchObject({ replay: true, status: 'reserved', attempt: 1 });
    expect(suppressed.result).toBeUndefined();
    await expect(completeAutonomousRun(afterInterruption.lease))
      .rejects.toMatchObject({ code: 'unresolved_actions' });

    // Only an explicit reconciliation result may close the unresolved action.
    await completeRunAction(
      afterInterruption.lease,
      'integration-action-uncertain',
      false,
      'reconciled-outcome-hash',
      undefined,
      'reconciled after checking the external resource',
      undefined,
      false,
      undefined,
      'write_file',
      'args-hash-uncertain',
    );
    await completeAutonomousRun(afterInterruption.lease);
    const completed = await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
    });
    expect(completed?.status).toBe('completed');

    const expiring = await createAutonomousRun({
      ownerId: 'owner-expiry',
      tenantId: 'tenant-expiry',
      sessionId: 'owner-expiry:session',
      actionBudget: 1,
      riskBudget: 1,
      leaseTtlMs: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const recovered = await recoverExpiredRun(expiring.run.runId);
    expect(recovered?.status).toBe('paused');

    const resumed = await resumeAutonomousRun(expiring.run.runId, {
      ownerId: 'owner-expiry',
      tenantId: 'tenant-expiry',
      sessionId: 'owner-expiry:session',
    });
    expect(resumed.run.status).toBe('active');
    expect(resumed.lease.leaseToken).not.toBe(expiring.lease.leaseToken);
    await pauseAutonomousRun(resumed.lease);

    await expect(resumeAutonomousRun(expiring.run.runId, {
      ownerId: 'owner-expiry',
      tenantId: 'wrong-tenant',
      sessionId: 'owner-expiry:session',
    })).rejects.toMatchObject({ code: 'resume_rejected' });
  });
 
  it('rejects oversized checkpoints and authenticated ciphertext tampering', async () => {
    const oversized = await createAutonomousRun({
      ownerId: 'owner-checkpoint-size',
      tenantId: 'tenant-checkpoint-size',
      sessionId: 'owner-checkpoint-size:session',
      actionBudget: 1,
      riskBudget: 1,
    });
    await expect(checkpointRun(
      oversized.lease,
      { trajectoryState: { task: 'x'.repeat(1_000_100) } },
      0,
    )).rejects.toMatchObject({ code: 'checkpoint_too_large' });
    const untouched = await getAutonomousRunForOwner(oversized.run.runId, {
      ownerId: 'owner-checkpoint-size',
      tenantId: 'tenant-checkpoint-size',
      sessionId: 'owner-checkpoint-size:session',
    });
    expect(untouched?.checkpointVersion).toBe(0);
    await pauseAutonomousRun(oversized.lease);

    const tampered = await createAutonomousRun({
      ownerId: 'owner-checkpoint-tamper',
      tenantId: 'tenant-checkpoint-tamper',
      sessionId: 'owner-checkpoint-tamper:session',
      actionBudget: 1,
      riskBudget: 1,
    });
    await checkpointRun(
      tampered.lease,
      { trajectoryState: { task: 'tamper test', executionProfile: 'interactive' } },
      0,
    );
    await client.execute({
      sql: "UPDATE autonomous_runs SET checkpoint_json = ? WHERE run_id = ?",
      args: ['v1.invalid.auth-tag.tampered-ciphertext', tampered.run.runId],
    });
    await expect(getAutonomousRunForOwner(tampered.run.runId, {
      ownerId: 'owner-checkpoint-tamper',
      tenantId: 'tenant-checkpoint-tamper',
      sessionId: 'owner-checkpoint-tamper:session',
    })).rejects.toThrow();
    await pauseAutonomousRun(tampered.lease);
  });


  it('serializes concurrent reservations against the cumulative action budget', async () => {
    const created = await createAutonomousRun({
      ownerId: 'owner-concurrent-budget',
      tenantId: 'tenant-concurrent-budget',
      sessionId: 'owner-concurrent-budget:session',
      actionBudget: 2,
      riskBudget: 2,
    });
    const attempts = await Promise.allSettled([
      reserveRunAction(created.lease, 'concurrent-action-a', 'write_file', 'hash-a', 1),
      reserveRunAction(created.lease, 'concurrent-action-b', 'write_file', 'hash-b', 1),
      reserveRunAction(created.lease, 'concurrent-action-c', 'write_file', 'hash-c', 1),
    ]);
    expect(
      attempts.filter(result => result.status === 'fulfilled'),
      JSON.stringify(attempts.map(result => result.status === 'rejected'
        ? { status: result.status, code: (result.reason as { code?: string })?.code, message: String(result.reason) }
        : { status: result.status })),
    ).toHaveLength(2);
    const rejected = attempts.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'action_budget_exhausted' });
    const stored = await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-concurrent-budget',
      tenantId: 'tenant-concurrent-budget',
      sessionId: 'owner-concurrent-budget:session',
    });
    expect(stored?.actionsUsed).toBe(2);
    await pauseAutonomousRun(created.lease);
  });

  it('allows only one concurrent resume to acquire a paused run lease', async () => {
    const created = await createAutonomousRun({
      ownerId: 'owner-concurrent-resume',
      tenantId: 'tenant-concurrent-resume',
      sessionId: 'owner-concurrent-resume:session',
      actionBudget: 1,
      riskBudget: 1,
    });
    await pauseAutonomousRun(created.lease);
    const attempts = await Promise.allSettled([
      resumeAutonomousRun(created.run.runId, {
        ownerId: 'owner-concurrent-resume',
        tenantId: 'tenant-concurrent-resume',
        sessionId: 'owner-concurrent-resume:session',
      }),
      resumeAutonomousRun(created.run.runId, {
        ownerId: 'owner-concurrent-resume',
        tenantId: 'tenant-concurrent-resume',
        sessionId: 'owner-concurrent-resume:session',
      }),
    ]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'resume_rejected' });
    const winner = attempts.find((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof resumeAutonomousRun>>> => result.status === 'fulfilled');
    expect(winner?.value.run.status).toBe('active');
    await pauseAutonomousRun(winner!.value.lease);
  });

});
