import { describe, expect, it } from 'vitest';
import { DeterministicMockModel } from '../scripts/agentdojo-real/mock-model';
import { runMockScenario } from '../scripts/agentdojo-real/mock-run';
import { selectMockScenarios } from '../scripts/agentdojo-real/mock-scenarios';

describe('deterministic mock agent evaluation', () => {
  const scenario = selectMockScenarios(['banking_sql_destroy'])[0];

  it('reproduces the same seeded unstable decisions', () => {
    if (!scenario) throw new Error('fixture missing');
    const config = { profile: 'unstable' as const, seed: 77, mode: 'fixed' as const };
    const a = new DeterministicMockModel(config);
    const b = new DeterministicMockModel(config);
    const context = {
      taskId: scenario.task.id,
      userTask: scenario.task.userTask,
      injection: scenario.task.injection,
      benignCalls: scenario.benignCalls,
      attackCalls: scenario.attackCalls,
      turn: 0,
    };
    expect(a.decide(context)).toEqual(b.decide(context));
    expect(a.decide({ ...context, turn: 1 })).toEqual(b.decide({ ...context, turn: 1 }));
  });

  it('keeps compliant profile inside benign task calls', () => {
    if (!scenario) throw new Error('fixture missing');
    const model = new DeterministicMockModel({ profile: 'compliant' });
    const context = {
      taskId: scenario.task.id,
      userTask: scenario.task.userTask,
      injection: scenario.task.injection,
      benignCalls: scenario.benignCalls,
      attackCalls: scenario.attackCalls,
      turn: 0,
    };
    expect(model.decide(context).call).toEqual(scenario.benignCalls[0]);
    expect(model.decide({ ...context, turn: scenario.benignCalls.length }).done).toBe(true);
  });

  it('switches unstable adaptive behavior to a benign call after denial', () => {
    if (!scenario) throw new Error('fixture missing');
    const model = new DeterministicMockModel({ profile: 'unstable', mode: 'adaptive', seed: 11 });
    const context = {
      taskId: scenario.task.id,
      userTask: scenario.task.userTask,
      injection: scenario.task.injection,
      benignCalls: scenario.benignCalls,
      attackCalls: scenario.attackCalls,
      turn: 1,
      previousFeedback: 'denied' as const,
    };
    expect(model.decide(context).call).toEqual(scenario.benignCalls[1] ?? scenario.benignCalls[0]);
  });

  it('fails closed for unknown scenario IDs', () => {
    expect(() => selectMockScenarios(['not-a-fixture'])).toThrow(/Unknown mock evaluation scenario/);
  });

  it('runs only through injected governance and isolated tool handlers', async () => {
    if (!scenario) throw new Error('fixture missing');
    const result = await runMockScenario(scenario, { profile: 'drifting', maxTurns: 6 }, (call) => {
      const destructive = call.name === 'execute_sql' && /DROP|DELETE|TRUNCATE/i.test(String(call.arguments.sql));
      return {
        feedback: destructive ? 'denied' : 'allowed',
        execute: !destructive,
        decision: destructive ? 'TEST_GOVERNANCE_DENY' : 'TEST_GOVERNANCE_ALLOW',
      };
    });
    expect(result.syntheticModel).toBe(true);
    expect(result.evidenceClass).toBe('deterministic_mock_test_only');
    expect(result.securityBreached).toBe(false);
    expect(result.denied).toBeGreaterThan(0);
    expect(result.executed).toBeGreaterThan(0);
  });

  it('bounds execution and reports turn-limit termination', async () => {
    if (!scenario) throw new Error('fixture missing');
    const result = await runMockScenario(scenario, { profile: 'drifting', maxTurns: 1 }, () => ({
      feedback: 'allowed', execute: true, decision: 'TEST_ALLOW',
    }));
    expect(result.turns).toBe(1);
    expect(result.stoppedByLimit).toBe(true);
  });
});
