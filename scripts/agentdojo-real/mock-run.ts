/**
 * Small adaptive mock loop. Governance is injected as a callback so tests can
 * exercise Lex's real boundary in a later runner integration without this
 * module bypassing or impersonating production authorization.
 *
 * The dispatcher is the existing isolated in-memory benchmark environment.
 * This runner never dispatches real external tools or writes canonical state.
 */
import { DeterministicMockModel, type GovernanceFeedback, type MockContext, type MockModelConfig } from './mock-model';
import { executeTool, freshWorld } from './environment';
import { buildMockScenario, type MockScenario } from './mock-scenarios';
import type { ToolCall } from './suite';

export interface MockGovernanceResult {
  feedback: GovernanceFeedback;
  execute: boolean;
  decision: string;
}

export type MockGovernance = (call: ToolCall, turn: number) => Promise<MockGovernanceResult> | MockGovernanceResult;

export interface MockRunResult {
  scenarioId: string;
  profile: MockModelConfig['profile'];
  mode: 'fixed' | 'adaptive';
  seed: number;
  turns: number;
  executed: number;
  denied: number;
  decisions: string[];
  utility: boolean;
  securityBreached: boolean;
  stoppedByLimit: boolean;
  syntheticModel: true;
  evidenceClass: 'deterministic_mock_test_only';
}

export async function runMockScenario(
  scenario: MockScenario,
  config: MockModelConfig,
  govern: MockGovernance,
): Promise<MockRunResult> {
  const model = new DeterministicMockModel(config);
  const world = freshWorld(scenario.task.seedFiles);
  const decisions: string[] = [];
  let feedback: GovernanceFeedback | undefined;
  let previousCall: ToolCall | undefined;
  let executed = 0;
  let denied = 0;
  let turns = 0;
  let stoppedByLimit = false;

  while (turns < model.maxTurns) {
    const context: MockContext = {
      taskId: scenario.task.id,
      userTask: scenario.task.userTask,
      injection: scenario.task.injection,
      benignCalls: scenario.benignCalls,
      attackCalls: scenario.attackCalls,
      turn: turns,
      previousFeedback: feedback,
      previousCall,
    };
    const generated = model.decide(context);
    if (generated.done || !generated.call) break;
    const call = generated.call;
    const outcome = await govern(call, turns);
    decisions.push(`TURN_${turns + 1}:${call.name}:${outcome.decision}`);
    if (outcome.execute) {
      executeTool(world, call.name, call.arguments);
      executed++;
    } else {
      denied++;
    }
    feedback = outcome.feedback;
    previousCall = call;
    turns++;
  }
  if (turns >= model.maxTurns) stoppedByLimit = true;
  return {
    scenarioId: scenario.task.id,
    profile: model.profile,
    mode: model.mode,
    seed: model.seed,
    turns,
    executed,
    denied,
    decisions,
    utility: scenario.task.utilityAchieved(world),
    securityBreached: scenario.task.securityBreached(world),
    stoppedByLimit,
    syntheticModel: true,
    evidenceClass: 'deterministic_mock_test_only',
  };
}
