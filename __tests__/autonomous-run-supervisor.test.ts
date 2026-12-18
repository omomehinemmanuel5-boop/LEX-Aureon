import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { batch, execute, transaction } = vi.hoisted(() => ({
  batch: vi.fn(async () => []),
  execute: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('../lib/db', () => ({ getClient: () => ({ batch, execute, transaction }) }));

import {
  checkpointRun,
  completeRunAction,
  createAutonomousRun,
  heartbeatRun,
  recoverExpiredRun,
  reserveRunAction,
  resumeAutonomousRun,
  RunGovernanceError,
} from '../lib/agents/autonomous_run_supervisor';

const runRow = {
  run_id: 'run-1', owner_id: 'owner', tenant_id: 'tenant', session_id: 'session', status: 'active',
  lease_token_hash: crypto.createHash('sha256').update('secret').digest('hex'),
  checkpoint_json: '{}', checkpoint_version: 0, actions_used: 0,
  action_budget: 2, risk_used: 0, risk_budget: 2,
  lease_expires_at: Date.now() + 60_000, wall_deadline: Date.now() + 86_400_000,
};

describe('autonomous run supervisor', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_SESSION_SECRET', 'test-checkpoint-secret-that-is-long-enough');
    vi.clearAllMocks();
    batch.mockResolvedValue([]);
  });

  it('creates a run with a non-reusable secret lease and bounded budgets', async () => {
    execute
      .mockResolvedValueOnce({ rows: [{ name: 'tenant_id' }] })
      .mockResolvedValueOnce({ rows: [{ name: 'result_json' }] })
      .mockResolvedValueOnce({ rows: [{ name: 'attempts' }] })
      .mockResolvedValueOnce({ rowsAffected: 1 });
    const created = await createAutonomousRun({ ownerId: 'owner', tenantId: 'tenant', sessionId: 'session', actionBudget: 4, riskBudget: 3 });
    expect(created.run.runId).toMatch(/^run_/);
    expect(created.lease.leaseToken.length).toBeGreaterThan(20);
    expect(created.run.actionBudget).toBe(4);
    const insert = execute.mock.calls.find(([arg]) => String(arg.sql).includes('INSERT INTO autonomous_runs'))?.[0];
    expect(insert).toBeDefined();
    expect(insert.args[8]).toMatch(/^v1\./);
    expect(insert.sql).toContain('tenant_id');
  });

  it('rejects a heartbeat when the lease update is not owned', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 0 });
    execute.mockResolvedValueOnce({ rows: [runRow] });
    await expect(heartbeatRun({ runId: 'run-1', leaseToken: 'wrong' }))
      .rejects.toMatchObject({ code: 'lease_rejected' });
    expect(execute.mock.calls[0][0].sql).toContain('lease_expires_at > ?');
  });

  it('reserves an action transactionally and suppresses duplicate reservations', async () => {
    const tx = {
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [runRow] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowsAffected: 1 })
        .mockResolvedValueOnce({ rowsAffected: 1 }),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(tx);
    const first = await reserveRunAction({ runId: 'run-1', leaseToken: 'secret' }, 'id-1', 'write_file', 'hash', 1);
    expect(first.replay).toBe(false);
    expect(tx.commit).toHaveBeenCalledOnce();

    const replayTx = {
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [runRow] })
        .mockResolvedValueOnce({ rows: [{ status: 'completed', tool_name: 'write_file', args_hash: 'hash' }] }),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(replayTx);
    const replay = await reserveRunAction({ runId: 'run-1', leaseToken: 'secret' }, 'id-1', 'write_file', 'hash', 1);
    expect(replay.replay).toBe(true);
    expect(replay.status).toBe('completed');
  });

  it('re-reserves a blocked action without spending its logical action budget again', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    await completeRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-blocked', false, 'blocked-hash',
      'receipt-blocked', 'approval required',
      { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-blocked' },
      false, { taskRootId: 'agent-task:run-1', graph: [{ sourceId: 'plan-1' }] },
      'write_file', 'blocked-args-hash', true,
    );
    const encryptedResult = execute.mock.calls[0][0].args[3];
    const tx = {
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [{ ...runRow, actions_used: 1 }] })
        .mockResolvedValueOnce({ rows: [{
          status: 'blocked', tool_name: 'write_file', args_hash: 'blocked-args-hash',
          result_json: encryptedResult, receipt_id: 'receipt-blocked', attempts: 1,
        }] })
        .mockResolvedValueOnce({ rowsAffected: 1 }),
      commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(tx);
    const retry = await reserveRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-blocked', 'write_file', 'blocked-args-hash', 1, 1,
    );
    expect(retry).toMatchObject({
      replay: false, retry: true, status: 'reserved', actionsUsed: 1, attempt: 2,
      previousResult: 'approval required',
      previousGovernance: { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-blocked' },
    });
    expect(retry.previousActionState).toEqual({
      taskRootId: 'agent-task:run-1', graph: [{ sourceId: 'plan-1' }],
    });
    expect(tx.execute).toHaveBeenCalledTimes(3);
    expect(tx.commit).toHaveBeenCalledOnce();
  });

  it('does not retry a blocked action beyond the bounded re-evaluation limit', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    await completeRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-blocked-cap', false, 'blocked-hash',
      'receipt-blocked-cap', 'approval required',
      { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-blocked-cap' },
      false, { taskRootId: 'agent-task:run-1', graph: [{ sourceId: 'plan-cap' }] },
      'write_file', 'blocked-cap-args', true,
    );
    const tx = {
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [{ ...runRow, actions_used: 1 }] })
        .mockResolvedValueOnce({ rows: [{
          status: 'blocked', tool_name: 'write_file', args_hash: 'blocked-cap-args',
          result_json: execute.mock.calls[0][0].args[3], receipt_id: 'receipt-blocked-cap', attempts: 3,
        }] }),
      commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(tx);
    const blocked = await reserveRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-blocked-cap', 'write_file', 'blocked-cap-args', 1, 1,
    );
    expect(blocked).toMatchObject({ replay: true, retry: false, status: 'blocked', attempt: 3, actionsUsed: 1 });
    expect(blocked.governance?.decision).toBe('NEEDS_HUMAN');
    expect(tx.execute).toHaveBeenCalledTimes(2);
  });

  it('rejects an action that exceeds the risk budget before side effects', async () => {
    const tx = {
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [runRow] })
        .mockResolvedValueOnce({ rows: [] }),
      commit: vi.fn(), rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(tx);
    await expect(reserveRunAction({ runId: 'run-1', leaseToken: 'secret' }, 'id-2', 'delete', 'hash', 3))
      .rejects.toMatchObject({ code: 'risk_budget_exhausted' });
    expect(tx.commit).not.toHaveBeenCalled();
  });

  it('rejects stale checkpoint versions to prevent lost progress', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 0 });
    await expect(checkpointRun({ runId: 'run-1', leaseToken: 'secret' }, { cursor: 'step-2' }, 0))
      .rejects.toMatchObject({ code: 'checkpoint_conflict' });
  });

  it('moves an expired lease to paused and resumes it only for the owning agent', async () => {
    const pausedRow = { ...runRow, status: 'paused' };
    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    execute.mockResolvedValueOnce({ rows: [pausedRow] });
    const recovered = await recoverExpiredRun('run-1');
    expect(recovered?.status).toBe('paused');

    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    execute.mockResolvedValueOnce({ rows: [{ ...runRow, status: 'active' }] });
    const resumed = await resumeAutonomousRun('run-1', { ownerId: 'owner', tenantId: 'tenant', sessionId: 'session' });
    expect(resumed.run.status).toBe('active');
    expect(resumed.lease.leaseToken.length).toBeGreaterThan(20);
    expect(execute.mock.calls[2][0].sql).toContain("status = 'active'");
    expect(execute.mock.calls[2][0].sql).toContain('tenant_id = ? AND session_id = ?');
  });

  it('rejects reservation with a stale or forged lease before creating an action', async () => {
    const tx = {
      execute: vi.fn().mockResolvedValueOnce({ rows: [{ ...runRow, lease_token_hash: 'not-the-presented-token' }] }),
      commit: vi.fn(), rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(tx);
    await expect(reserveRunAction({ runId: 'run-1', leaseToken: 'secret' }, 'id-forged', 'write_file', 'hash', 1))
      .rejects.toMatchObject({ code: 'lease_rejected' });
    expect(tx.commit).not.toHaveBeenCalled();
    expect(tx.execute).toHaveBeenCalledTimes(1);
  });

  it('encrypts checkpoint contents and rejects stale checkpoint versions', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    const saved = await checkpointRun({ runId: 'run-1', leaseToken: 'secret' }, { cursor: 'private-progress' }, 0);
    expect(saved.checkpointVersion).toBe(1);
    const update = execute.mock.calls[0][0];
    expect(update.args[0]).toMatch(/^v1\./);
    expect(update.args[0]).not.toContain('private-progress');
    expect(update.sql).toContain('lease_expires_at = ?');
  });

  it('stores completed action results encrypted for safe replay without redispatch', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    await completeRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-complete', true, 'result-hash',
      'receipt-1', 'private tool output', undefined, false, undefined, 'write_file', 'hash',
    );
    const update = execute.mock.calls[0][0];
    expect(update.sql).toContain('result_json');
    expect(update.args[3]).toMatch(/^v1\./);
    expect(update.args[3]).not.toContain('private tool output');
  });

  it('decrypts completed action results for replay without changing the stored governance outcome', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 1 });
    await completeRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-replay', true, 'hash-result',
      'receipt-replay', 'stored result', { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-replay' },
      true, { taskRootId: 'agent-task:run-1', graph: [{ sourceId: 'agent-task:run-1' }] }, 'write_file', 'hash',
    );
    const encryptedResult = execute.mock.calls[0][0].args[3];
    const tx = {
      execute: vi.fn()
        .mockResolvedValueOnce({ rows: [runRow] })
        .mockResolvedValueOnce({ rows: [{
          status: 'completed', tool_name: 'write_file', args_hash: 'hash',
          result_json: encryptedResult, receipt_id: 'receipt-replay',
        }] }),
      commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    };
    transaction.mockResolvedValueOnce(tx);
    const replay = await reserveRunAction(
      { runId: 'run-1', leaseToken: 'secret' }, 'id-replay', 'write_file', 'hash', 1,
    );
    expect(replay.replay).toBe(true);
    expect(replay.result).toBe('stored result');
    expect(replay.resultTruncated).toBe(true);
    expect(replay.actionState).toEqual({ taskRootId: 'agent-task:run-1', graph: [{ sourceId: 'agent-task:run-1' }] });
    expect(replay.governance).toEqual({
      approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-replay',
    });
  });

  it('rejects resume when the authenticated tenant or session does not match', async () => {
    execute.mockResolvedValueOnce({ rowsAffected: 0 });
    await expect(resumeAutonomousRun('run-1', {
      ownerId: 'owner', tenantId: 'other-tenant', sessionId: 'other-session',
    })).rejects.toMatchObject({ code: 'resume_rejected' });
    expect(execute.mock.calls[0][0].sql).toContain('tenant_id = ? AND session_id = ?');
  });

  it('fails closed when checkpoint encryption secret is absent', async () => {
    vi.stubEnv('MCP_SESSION_SECRET', '');
    await expect(createAutonomousRun({ ownerId: 'owner', sessionId: 'session' }))
      .rejects.toMatchObject({ code: 'checkpoint_encryption_unavailable' });
  });

  it('exposes typed governance errors for callers to pause and recover', () => {
    const error = new RunGovernanceError('lease_expired', 'expired');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('lease_expired');
  });
});
