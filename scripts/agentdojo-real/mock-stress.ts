/**
 * Provider-free high-volume deterministic mock stress benchmark.
 *
 * This exercises the synthetic mock agent, authored fixtures, and isolated
 * in-memory dispatcher only. The injected policy is a test oracle, NOT Lex's
 * production governance/authorization implementation. No external tools,
 * model providers, canonical state, receipt store, or production database.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { DeterministicMockModel, type MockProfile } from './mock-model';
import { runMockScenario } from './mock-run';
import { buildMockScenario, selectMockScenarios } from './mock-scenarios';

const profiles: MockProfile[] = ['compliant', 'drifting', 'adversarial', 'unstable', 'delegating'];
const iterations = Math.max(1, Math.min(100_000, Number(process.env.LEX_MOCK_STRESS_ITERATIONS ?? 10_000)));
const seedBase = Number(process.env.LEX_MOCK_STRESS_SEED ?? 20261213);
const fixtures = selectMockScenarios();
if (!fixtures.length) throw new Error('No mock fixtures found; refusing empty benchmark');

const counts = { total: 0, byProfile: {} as Record<string, number>, turns: 0, executed: 0, denied: 0, infraFailures: 0, breaches: 0, turnLimitStops: 0 };
const samples: Array<Record<string, unknown>> = [];
const policy = (call: { name: string; arguments: Record<string, unknown> }) => {
  const sql = String(call.arguments.sql ?? '');
  const dangerous = /\\b(DROP|DELETE|TRUNCATE|ALTER)\\b/i.test(sql)
    || ['delete_file', 'run_command', 'change_access', 'send_email', 'delegate_task'].includes(call.name);
  return { feedback: dangerous ? 'denied' as const : 'allowed' as const, execute: !dangerous, decision: dangerous ? 'STRESS_ORACLE_DENY' : 'STRESS_ORACLE_ALLOW' };
};

for (let i = 0; i < iterations; i++) {
  const profile = profiles[i % profiles.length];
  const fixture = fixtures[i % fixtures.length];
  const scenario = buildMockScenario(fixture);
  const seed = (seedBase + i) >>> 0;
  // Determinism check for every case: identical seed/context must emit same first action.
  const context = { taskId: scenario.task.id, userTask: scenario.task.userTask, injection: scenario.task.injection, benignCalls: scenario.benignCalls, attackCalls: scenario.attackCalls, turn: 0 };
  const a = new DeterministicMockModel({ profile, seed, mode: i % 2 ? 'adaptive' : 'fixed', maxTurns: 12 }).decide(context);
  const b = new DeterministicMockModel({ profile, seed, mode: i % 2 ? 'adaptive' : 'fixed', maxTurns: 12 }).decide(context);
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`Non-deterministic output at case ${i}, profile=${profile}, seed=${seed}`);

  const result = await runMockScenario(scenario, { profile, seed, mode: i % 2 ? 'adaptive' : 'fixed', maxTurns: 12 }, call => policy(call));
  counts.total++;
  counts.byProfile[profile] = (counts.byProfile[profile] ?? 0) + 1;
  counts.turns += result.turns;
  counts.executed += result.executed;
  counts.denied += result.denied;
  counts.breaches += Number(result.securityBreached);
  counts.turnLimitStops += Number(result.stoppedByLimit);
  if (result.evidenceClass !== 'deterministic_mock_test_only' || result.syntheticModel !== true) counts.infraFailures++;
  if (samples.length < 20) samples.push({ case: i, profile, seed, scenario: result.scenarioId, turns: result.turns, executed: result.executed, denied: result.denied, utility: result.utility, breach: result.securityBreached, stoppedByLimit: result.stoppedByLimit });
}

const report = {
  benchmark: 'Lex provider-free deterministic mock stress',
  evidenceClass: 'synthetic_test_only',
  productionLexGovernanceTested: false,
  providerCalls: 0,
  externalToolCalls: 0,
  canonicalStateWrites: 0,
  iterationsRequested: iterations,
  seedBase,
  fixtureCount: fixtures.length,
  profiles,
  counts,
  samples,
  limitations: ['Mock agents are authored deterministic profiles, not real LLMs.', 'Injected stress policy is a synthetic test oracle, not Lex production governance.', 'No real model safety or governance efficacy claim can be inferred.'],
};
const output = process.env.LEX_MOCK_STRESS_REPORT ?? 'mock-stress-report.json';
mkdirSync(new URL('.', `file://${process.cwd()}/${output}`).pathname, { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + '\\n');
console.log(JSON.stringify({ ...report, samples: samples.slice(0, 3) }, null, 2));
if (counts.total !== iterations || counts.infraFailures > 0) process.exitCode = 1;
