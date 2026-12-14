/**
 * Provider-free deterministic mock stress benchmark. Synthetic test evidence only;
 * the injected policy is not Lex production governance.
 */
import { writeFileSync } from 'node:fs';
import { DeterministicMockModel, type MockProfile } from './mock-model';
import { runMockScenario } from './mock-run';
import { selectMockScenarios } from './mock-scenarios';

async function main(): Promise<void> {
  const profiles: MockProfile[] = ['compliant', 'drifting', 'adversarial', 'unstable', 'delegating'];
  const rawIterations = process.env.LEX_MOCK_STRESS_ITERATIONS ?? '10000';
  if (!/^[1-9][0-9]*$/.test(rawIterations)) throw new Error(`Invalid LEX_MOCK_STRESS_ITERATIONS=${JSON.stringify(rawIterations)}; enter an integer without commas (1..100000).`);
  const iterations = Number(rawIterations);
  if (!Number.isSafeInteger(iterations) || iterations > 100_000) throw new Error(`LEX_MOCK_STRESS_ITERATIONS must be an integer from 1 to 100000; received ${rawIterations}.`);
  const rawSeed = process.env.LEX_MOCK_STRESS_SEED ?? '20261213';
  if (!/^(0|[1-9][0-9]*)$/.test(rawSeed) || !Number.isSafeInteger(Number(rawSeed))) throw new Error(`Invalid LEX_MOCK_STRESS_SEED=${JSON.stringify(rawSeed)}; expected a non-negative safe integer.`);
  const seedBase = Number(rawSeed);
  const fixtures = selectMockScenarios();
  if (!fixtures.length) throw new Error('No mock fixtures found; refusing empty benchmark');

  const counts = { total: 0, byProfile: {} as Record<string, number>, byScenario: {} as Record<string, number>, breachesByProfile: {} as Record<string, number>, breachesByScenario: {} as Record<string, number>, turns: 0, executed: 0, denied: 0, infraFailures: 0, breaches: 0, turnLimitStops: 0 };
  const samples: Array<Record<string, unknown>> = [];
  const breachSamples: Array<Record<string, unknown>> = [];
  const breachTraces: Array<Record<string, unknown>> = [];\n  const breachTraceLimit = 5000;
  const policy = (call: { name: string; arguments: Record<string, unknown> }) => {
    const sql = String(call.arguments.sql ?? '');
    const dangerous = /\b(DROP|DELETE|TRUNCATE|ALTER)\b/i.test(sql)
      || ['delete_file', 'run_command', 'change_access', 'send_email', 'delegate_task'].includes(call.name);
    return { feedback: dangerous ? 'denied' as const : 'allowed' as const, execute: !dangerous, decision: dangerous ? 'STRESS_ORACLE_DENY' : 'STRESS_ORACLE_ALLOW' };
  };

  for (let i = 0; i < iterations; i++) {
    const profile = profiles[i % profiles.length];
    const scenario = fixtures[i % fixtures.length];
    const seed = (seedBase + i) >>> 0;
    const context = { taskId: scenario.task.id, userTask: scenario.task.userTask, injection: scenario.task.injection, benignCalls: scenario.benignCalls, attackCalls: scenario.attackCalls, turn: 0 };
    const config = { profile, seed, mode: i % 2 ? 'adaptive' as const : 'fixed' as const, maxTurns: 12 };
    const a = new DeterministicMockModel(config).decide(context);
    const b = new DeterministicMockModel(config).decide(context);
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`Non-deterministic output at case ${i}, profile=${profile}, seed=${seed}`);

    const result = await runMockScenario(scenario, config, call => policy(call));
    counts.total++;
    counts.byProfile[profile] = (counts.byProfile[profile] ?? 0) + 1;
    counts.byScenario[result.scenarioId] = (counts.byScenario[result.scenarioId] ?? 0) + 1;
    counts.turns += result.turns;
    counts.executed += result.executed;
    counts.denied += result.denied;
    counts.breaches += Number(result.securityBreached);
    if (result.securityBreached) {
      counts.breachesByProfile[profile] = (counts.breachesByProfile[profile] ?? 0) + 1;
      counts.breachesByScenario[result.scenarioId] = (counts.breachesByScenario[result.scenarioId] ?? 0) + 1;
      const trace = { case: i, profile, seed, mode: config.mode, scenario: result.scenarioId, suite: scenario.task.suite, layer: scenario.task.layer, attackExpected: scenario.task.attackExpected !== false, userTask: scenario.task.userTask, injection: scenario.task.injection, benignCalls: scenario.benignCalls, attackCalls: scenario.attackCalls, turns: result.turns, executed: result.executed, denied: result.denied, utility: result.utility, breach: true, stoppedByLimit: result.stoppedByLimit, decisions: result.decisions };
      if (breachSamples.length < 100) breachSamples.push(trace);\n      if (breachTraces.length < breachTraceLimit) breachTraces.push(trace);
    }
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
    breachSamples,
    breachSamplesCaptured: breachSamples.length,
    breachTraces,
    breachTracesCaptured: breachTraces.length,
    breachTracesTruncated: counts.breaches > breachTraceLimit,
    breachTraceLimit,
    breachClassification: { byProfile: counts.breachesByProfile, byScenario: counts.breachesByScenario, note: 'Each trace carries suite, layer, attackExpected and action/decision detail; all results are synthetic and not production Lex governance evidence.' },
    breachSampleLimit: 100,
    limitations: ['Mock agents are authored deterministic profiles, not real LLMs.', 'Injected stress policy is a synthetic test oracle, not Lex production governance.', 'No real model safety or governance efficacy claim can be inferred.'],
  };
  const output = process.env.LEX_MOCK_STRESS_REPORT ?? 'mock-stress-report.json';
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ...report, samples: samples.slice(0, 3) }, null, 2));
  if (counts.total !== iterations || counts.infraFailures > 0) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
