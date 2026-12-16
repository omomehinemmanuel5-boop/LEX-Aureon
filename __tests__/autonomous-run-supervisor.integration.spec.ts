import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';

const h = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../lib/db', () => ({ getClient: () => h.client as Client }));

import {
  checkpointRun,
  completeAutonomousRun,
  completeRunAction,
  createAutonomousRun,
  getAutonomousRunForOwner,
  recoverExpiredRun,
  reserveRunAction,
  resumeAutonomousRun,
} from '../lib/agents/autonomous_run_supervisor';

let client: Client;

beforeAll(async () => {
  vi.stubEnv('MCP_SESSION_SECRET', 'integration-test-secret-with-at-least-32-characters');
  client = createClient({ url: 'file::memory:' });
  h.client = client;
});

afterAll(async () => {
  await client.close();
  vi.unstubAllEnvs();
});

describe('autonomous run supervisor — real libSQL integration', () => {
  it('persists encrypted checkpoints, binds identity, and replays completed actions without redispatch', async () => {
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

    await completeAutonomousRun(created.lease);
    const completed = await getAutonomousRunForOwner(created.run.runId, {
      ownerId: 'owner-integration',
      tenantId: 'tenant-integration',
    });
    expect(completed?.status).toBe('completed');
  });

  it('recovers an expired lease and rotates it on identity-bound resume', async () => {
    const created = await createAutonomousRun({
      ownerId: 'owner-expiry',
      tenantId: 'tenant-expiry',
      sessionId: 'owner-expiry:session',
      actionBudget: 1,
      riskBudget: 1,
      leaseTtlMs: 1,
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    const recovered = await recoverExpiredRun(created.run.runId);
    expect(recovered?.status).toBe('paused');

    const resumed = await resumeAutonomousRun(created.run.runId, {
      ownerId: 'owner-expiry',
      tenantId: 'tenant-expiry',
      sessionId: 'owner-expiry:session',
    });
    expect(resumed.run.status).toBe('active');
    expect(resumed.lease.leaseToken).not.toBe(created.lease.leaseToken);

    await expect(resumeAutonomousRun(created.run.runId, {
      ownerId: 'owner-expiry',
      tenantId: 'wrong-tenant',
      sessionId: 'owner-expiry:session',
    })).rejects.toMatchObject({ code: 'resume_rejected' });
  });
});
