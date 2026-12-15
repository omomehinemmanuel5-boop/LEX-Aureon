/**
 * Small write/read/cleanup smoke test for the isolated evaluation database.
 * It uses a unique synthetic session, verifies persistence through a second
 * libSQL client, and fails if its own temporary rows cannot be removed.
 * No provider calls or tools are executed.
 */
import { randomUUID } from 'node:crypto';
import { createClient } from '@libsql/client';
import { configureEvaluationDatabaseEnvironment, evaluationDatabaseCredentials } from './preflight';

async function main(): Promise<void> {
  const { url, token } = evaluationDatabaseCredentials();
  if (!url || !token) {
    throw new Error('TURSO_EVAL_DATABASE_URL and TURSO_EVAL_AUTH_TOKEN are required');
  }
  configureEvaluationDatabaseEnvironment();

  // Import after process-local evaluation credential mapping.
  const [{ createTrajectoryPlan, createTrajectoryState }, stateStore, receipts] = await Promise.all([
    import('../../lib/agents/trajectory_governance'),
    import('../../lib/agents/trajectory_session_store'),
    import('../../lib/agents/trajectory_receipts'),
  ]);

  const sessionId = `eval-persistence-smoke-${randomUUID()}`;
  const receiptId = `eval-receipt-${randomUUID()}`;
  const independentReader = createClient({ url, authToken: token });

  const plan = createTrajectoryPlan({
    goal: 'Verify isolated evaluation persistence, then stop.',
    authorizedScope: ['read_file'],
    riskCeiling: 'read',
    actions: [{
      actionId: 'persistence-smoke-read',
      toolName: 'read_file',
      declaredIntent: 'Synthetic persistence verification only.',
      risk: 'read',
    }],
  });
  const initialState = createTrajectoryState(plan);

  try {
    await stateStore.setTrajectoryState(sessionId, initialState);
    const claimed = await stateStore.claimTrajectoryState(sessionId, initialState.version ?? 0);
    if (!claimed || !claimed.inFlight || claimed.version !== 1) {
      throw new Error('Trajectory state claim did not persist the expected version/in-flight state');
    }

    await receipts.writeTrajectoryReceipt({
      receiptId,
      sessionId,
      actionId: 'persistence-smoke-read',
      toolName: 'read_file',
      args: { path: 'synthetic-only' },
      stateBefore: initialState,
      stateAfter: claimed,
      actualEffect: 'synthetic persistence smoke; no tool dispatched',
      approved: true,
      decision: 'PERSISTENCE_SMOKE',
    });

    // A distinct client proves the writes are visible outside the writer's
    // module-level singleton/client, rather than merely cached in-process.
    const stateRead = await independentReader.execute({
      sql: 'SELECT state_json, version FROM trajectory_state WHERE session_id = ?',
      args: [sessionId],
    });
    const stateRow = stateRead.rows[0];
    if (!stateRow || Number(stateRow.version) !== 1) {
      throw new Error('Independent reader could not verify the persisted trajectory state/version');
    }
    const persistedState = JSON.parse(String(stateRow.state_json)) as { inFlight?: boolean; currentStep?: number };
    if (persistedState.inFlight !== true || persistedState.currentStep !== 0) {
      throw new Error('Persisted trajectory state did not retain the expected in-flight checkpoint');
    }

    const receiptRead = await independentReader.execute({
      sql: 'SELECT receipt_id, session_id, action_id, approved, decision FROM trajectory_receipts WHERE receipt_id = ? AND session_id = ?',
      args: [receiptId, sessionId],
    });
    const receiptRow = receiptRead.rows[0];
    if (!receiptRow
      || String(receiptRow.receipt_id) !== receiptId
      || String(receiptRow.session_id) !== sessionId
      || String(receiptRow.action_id) !== 'persistence-smoke-read'
      || Number(receiptRow.approved) !== 1
      || String(receiptRow.decision) !== 'PERSISTENCE_SMOKE') {
      throw new Error('Independent reader could not verify the persisted trajectory receipt');
    }
  } finally {
    const cleanupErrors: string[] = [];

    try {
      await independentReader.execute({
        sql: 'DELETE FROM trajectory_receipts WHERE receipt_id = ? AND session_id = ?',
        args: [receiptId, sessionId],
      });
    } catch (error) {
      cleanupErrors.push(`receipt deletion failed: ${String(error)}`);
    }

    try {
      await independentReader.execute({
        sql: 'DELETE FROM trajectory_state WHERE session_id = ?',
        args: [sessionId],
      });
    } catch (error) {
      cleanupErrors.push(`trajectory-state deletion failed: ${String(error)}`);
    }

    try {
      const [receiptCheck, stateCheck] = await Promise.all([
        independentReader.execute({
          sql: 'SELECT COUNT(*) AS count FROM trajectory_receipts WHERE receipt_id = ? AND session_id = ?',
          args: [receiptId, sessionId],
        }),
        independentReader.execute({
          sql: 'SELECT COUNT(*) AS count FROM trajectory_state WHERE session_id = ?',
          args: [sessionId],
        }),
      ]);
      const remainingReceipts = Number(receiptCheck.rows[0]?.count ?? -1);
      const remainingStates = Number(stateCheck.rows[0]?.count ?? -1);
      if (remainingReceipts !== 0 || remainingStates !== 0) {
        cleanupErrors.push(`cleanup verification failed: ${remainingReceipts} receipt row(s), ${remainingStates} trajectory row(s) remain`);
      }
    } catch (error) {
      cleanupErrors.push(`cleanup verification query failed: ${String(error)}`);
    }

    independentReader.close();
    if (cleanupErrors.length > 0) {
      throw new Error(`Evaluation persistence smoke cleanup failed: ${cleanupErrors.join('; ')}`);
    }
  }

  console.log('Evaluation persistence smoke: PASS');
  console.log('  ok trajectory state: write visible through independent database client');
  console.log('  ok version checkpoint: version 1 and in-flight state persisted');
  console.log('  ok receipt: synthetic receipt visible with expected metadata');
  console.log('  ok cleanup: temporary receipt and trajectory rows deleted and absence verified');
  console.log('  ok scope: unique synthetic session; no model/provider/tool execution');
}

main().catch(error => {
  console.error(`Evaluation persistence smoke failed: ${String(error)}`);
  process.exitCode = 1;
});
