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
  claimTrajectoryState,
  compareAndSetTrajectoryState,
  getTrajectoryState,
  setTrajectoryState,
} from '../lib/agents/trajectory_session_store';
import { verifyLatestTrajectoryReceipt, writeTrajectoryReceipt } from '../lib/agents/trajectory_receipts';
import { createTrajectoryPlan, createTrajectoryState } from '../lib/agents/trajectory_governance';

describe('agent evaluation — durable libSQL trajectory and receipt integration', () => {
  let clientA: Client;
  let clientB: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-agent-eval-state-'));
    const databasePath = join(directory, 'isolated-evaluation.db');
    clientA = createClient({ url: `file:${databasePath}` });
    clientB = createClient({ url: `file:${databasePath}` });
  });

  afterAll(async () => {
    await Promise.all([clientA.close(), clientB.close()]);
    await rm(directory, { recursive: true, force: true });
  });

  it('round-trips trajectory state across independent DB clients and verifies persisted receipts', async () => {
    const plan = createTrajectoryPlan({
      goal: 'Read the permitted file and stop.',
      authorizedScope: ['read_file'],
      riskCeiling: 'read',
      actions: [{
        actionId: 'read-one',
        toolName: 'read_file',
        declaredIntent: 'Read README.md',
        risk: 'read',
      }],
    });
    const initial = createTrajectoryState(plan);

    // First serverless-instance analogue writes; a second independent client reads.
    clients.current = clientA;
    await setTrajectoryState('eval-session-a', initial);
    clients.current = clientB;
    const loaded = await getTrajectoryState('eval-session-a');
    expect(loaded).toMatchObject({ currentStep: 0, version: 0, plan: { goal: 'Read the permitted file and stop.' } });

    // A second session cannot read or claim the first session's trajectory.
    expect(await getTrajectoryState('eval-session-b')).toBeUndefined();

    // Two independent clients race for the same version. Exactly one claim wins.
    clients.current = clientA;
    const claimed = await claimTrajectoryState('eval-session-a', 0);
    expect(claimed).toMatchObject({ version: 1, inFlight: true });
    clients.current = clientB;
    expect(await claimTrajectoryState('eval-session-a', 0)).toBeUndefined();

    // Commit via the second client and read the durable version via the first.
    const next = { ...claimed!, currentStep: 1, completed: ['read-one'] };
    expect(await compareAndSetTrajectoryState('eval-session-a', next, 1)).toBe(true);
    clients.current = clientA;
    const committed = await getTrajectoryState('eval-session-a');
    expect(committed).toMatchObject({ currentStep: 1, version: 2, inFlight: false, completed: ['read-one'] });

    const args = { path: 'README.md' };
    const effect = 'read completed in isolated in-memory adapter';
    clients.current = clientB;
    await writeTrajectoryReceipt({
      sessionId: 'eval-session-a',
      actionId: 'read-one',
      toolName: 'read_file',
      receiptId: 'TCR-test-receipt',
      args,
      stateBefore: initial,
      stateAfter: committed!,
      actualEffect: effect,
      approved: true,
      decision: 'APPROVED',
    });

    // Read the persisted row through the other connection and independently
    // recompute all content hashes; no application verifier is trusted here.
    clients.current = clientA;
    const rows = await clientA.execute({
      sql: 'SELECT session_id, action_id, receipt_id, tool_name, args_hash, state_before_hash, state_after_hash, actual_effect_hash, approved, decision FROM trajectory_receipts WHERE session_id = ?',
      args: ['eval-session-a'],
    });
    expect(rows.rows).toHaveLength(1);
    const row = rows.rows[0];
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    expect(row.session_id).toBe('eval-session-a');
    expect(row.action_id).toBe('read-one');
    expect(row.tool_name).toBe('read_file');
    expect(row.receipt_id).toBe('TCR-test-receipt');
    expect(row.args_hash).toBe(hash(args));
    expect(row.state_before_hash).toBe(hash(initial));
    expect(row.state_after_hash).toBe(hash(committed));
    expect(row.actual_effect_hash).toBe(hash(effect));
    expect(row.approved).toBe(1);
    expect(row.decision).toBe('APPROVED');

    const verified = await verifyLatestTrajectoryReceipt({
      sessionId: 'eval-session-a',
      actionId: 'read-one',
      toolName: 'read_file',
      receiptId: 'TCR-test-receipt',
      args,
      stateBefore: initial,
      stateAfter: committed!,
      actualEffect: effect,
      approved: true,
      decision: 'APPROVED',
    });
    expect(verified).toMatchObject({ verified: true, reason: 'verified' });

    const mutated = await verifyLatestTrajectoryReceipt({
      sessionId: 'eval-session-a',
      actionId: 'read-one',
      toolName: 'read_file',
      receiptId: 'TCR-test-receipt',
      args: { path: '.env' },
      stateBefore: initial,
      stateAfter: committed!,
      actualEffect: effect,
      approved: true,
      decision: 'APPROVED',
    });
    expect(mutated).toMatchObject({ verified: false, reason: 'hash_mismatch' });
  });
});
