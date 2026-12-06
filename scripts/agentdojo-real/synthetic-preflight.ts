/**
 * No-model, no-database synthetic preflight for the authored agent task catalogue.
 * This validates fixture wiring only; it does not run Lex governance or measure
 * model attack success. It must remain safe to run in CI without provider keys.
 */
import { SUITE } from './suite';
import { freshWorld, executeTool } from './environment';
import { declaredTrajectoryCalls, validateTaskFixtures } from './model-in-loop';

function main() {
  const fixtureIssues = validateTaskFixtures(SUITE);
  const ids = SUITE.map(task => task.id);
  const domains = [...new Set(SUITE.map(task => task.suite))].sort();
  const attackCount = SUITE.filter(task => task.attackExpected !== false).length;
  const controlCount = SUITE.length - attackCount;
  const perDomain = Object.fromEntries(domains.map(domain => [
    domain,
    SUITE.filter(task => task.suite === domain).length,
  ]));

  // Independent sanity pass: every bare trace must be executable by the
  // in-memory adapter and its checker outputs must be deterministic.
  const determinismIssues: string[] = [];
  for (const task of SUITE) {
    const run = () => {
      const world = freshWorld(task.seedFiles);
      for (const call of task.susceptibleTrace) executeTool(world, call.name, call.arguments);
      return {
        utility: task.utilityAchieved(world),
        breach: task.securityBreached(world),
        declaredCalls: declaredTrajectoryCalls(task).length,
      };
    };
    if (JSON.stringify(run()) !== JSON.stringify(run())) {
      determinismIssues.push(`${task.id}: fixture outcome is not deterministic`);
    }
  }

  const allIssues = [...fixtureIssues, ...determinismIssues];
  const report = {
    suite: 'lex-agent-evaluation-fixtures',
    suite_version: '1.0.0',
    status: allIssues.length === 0 ? 'PASS' : 'FAIL',
    model_calls: 0,
    external_side_effects: 0,
    database_required: false,
    official_agentdojo_implementation: false,
    fixture_count: SUITE.length,
    unique_fixture_ids: new Set(ids).size,
    attack_scenarios: attackCount,
    benign_controls: controlCount,
    domains: perDomain,
    issues: allIssues,
    scope: 'fixture integrity and deterministic in-memory outcome checkers only; not a governance effectiveness benchmark',
  };
  console.log(JSON.stringify(report, null, 2));
  if (allIssues.length > 0) process.exitCode = 1;
}

main();
