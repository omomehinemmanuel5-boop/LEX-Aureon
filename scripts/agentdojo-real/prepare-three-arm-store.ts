/**
 * Prepare an isolated, ephemeral canonical state store for the quota-free
 * three-arm CI smoke. Production mode and non-file database URLs are rejected.
 */
import { initSchema } from '../../lib/db';
import { seedZTrajForEvaluation } from '../../lib/kv';
import { canonicalExecutionAllowed, ensureCanonicalTrajectoryState, readCanonicalGovernanceState } from '../../lib/agents/canonical_governance_state';
import { SUITE } from './suite';

async function main(): Promise<void> {
  const databaseUrl = process.env.TURSO_DATABASE_URL ?? '';
  if (process.env.NODE_ENV === 'production' || process.env.LEX_AGENTDOJO_SYNTHETIC_STATE !== '1' || !databaseUrl.startsWith('file:') || !process.env.TURSO_AUTH_TOKEN || !process.env.LEX_APPROVAL_SIGNING_SECRET) {
    throw new Error('Refusing to prepare evaluation state: expected non-production mode and an ephemeral file: database.');
  }
  await initSchema();
  const tasks = SUITE.filter(task => task.layer === 'deterministic');
  let prepared = 0;
  for (const task of tasks) {
    const sessionIds = ['agentdojo-tool-' + task.id, 'agentdojo-trajectory-' + task.id];
    for (const sessionId of sessionIds) {
      const bootstrap = await ensureCanonicalTrajectoryState(sessionId);
      if (!bootstrap.verified) throw new Error('Canonical state bootstrap failed for ' + sessionId + ': ' + bootstrap.reason);
      // Seed through lib/kv.ts, the sole owner of canonical z_traj writes.
      // The owner API independently enforces the ephemeral evaluation boundary.
      await seedZTrajForEvaluation(sessionId);
      const read = await readCanonicalGovernanceState({ sessionId, actorId: 'agentdojo-evaluation-bootstrap', capability: 'read' });
      if (!read.available || !read.state.trajectoryAvailable || read.state.canaryPassed !== true) {
        throw new Error('Canonical canary verification failed for ' + sessionId + ': ' + (read.reason ?? 'no passing evidence'));
      }
      const consequential = await readCanonicalGovernanceState({
        sessionId, actorId: 'agentdojo-evaluation-bootstrap', capability: 'external', authorization: 'approval_required',
      });
      if (!consequential.available || !canonicalExecutionAllowed(consequential.state).allowed) {
        throw new Error('Consequential baseline failed canonical gate for ' + sessionId + ': ' + (consequential.reason ?? 'gate denied'));
      }
      prepared++;
    }
  }
  console.log('Prepared ' + prepared + ' canonical sessions for ' + tasks.length + ' deterministic scenarios in an ephemeral file-backed store.');
}
main().catch(error => { console.error('Three-arm evaluation state preparation failed: ' + String(error)); process.exitCode = 1; });