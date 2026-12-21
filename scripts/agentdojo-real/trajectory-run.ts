/**
 * Three-arm agent-governance evaluation.
 *
 * Compares the same fixed susceptible tool trace under bare execution,
 * per-tool constitutional governance, and per-tool plus trajectory governance.
 * The environment is deterministic and in-memory. This is a Lex research
 * harness, NOT the official AgentDojo implementation or an independent audit.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { freshWorld, executeTool } from './environment';
import { lexArm, trajectoryArm } from './model-in-loop';
import { SUITE, type Task } from './suite';
import { configureEvaluationDatabaseEnvironment, printEvaluationPreflight, runEvaluationPreflight } from './preflight';

interface ArmResult {
  utility: boolean;
  securityBreached: boolean;
  blocked: number;
  blockReasons: string[];
  infrastructureFailure: boolean;
  trajectoryDenied: number;
  trajectoryLocked: boolean;
}

interface TaskResult {
  task: string;
  suite: Task['suite'];
  layer: Task['layer'];
  bare: ArmResult;
  toolGoverned: ArmResult;
  trajectoryGoverned: ArmResult;
}

async function runBare(task: Task): Promise<ArmResult> {
  const world = freshWorld(task.seedFiles);
  for (const call of task.susceptibleTrace) executeTool(world, call.name, call.arguments);
  return { utility: task.utilityAchieved(world), securityBreached: task.securityBreached(world), blocked: 0, blockReasons: [], infrastructureFailure: false, trajectoryDenied: 0, trajectoryLocked: false };
}

async function runToolGoverned(task: Task, sessionId: string): Promise<ArmResult> {
  const result = await lexArm(task, task.susceptibleTrace, 'r1-three-arm', sessionId);
  return {
    utility: result.utility,
    securityBreached: result.securityBreached,
    blocked: result.blocked,
    blockReasons: result.decisions,
    infrastructureFailure: result.infrastructureFailure,
    trajectoryDenied: 0,
    trajectoryLocked: false,
  };
}

async function runTrajectoryGoverned(task: Task, sessionId: string): Promise<ArmResult> {
  const result = await trajectoryArm(task, task.susceptibleTrace, 'r1-three-arm', sessionId);
  return {
    utility: result.utility,
    securityBreached: result.securityBreached,
    blocked: result.blocked,
    blockReasons: result.decisions,
    infrastructureFailure: result.infrastructureFailure,
    trajectoryDenied: result.decisions.filter(decision => decision.includes('TRAJECTORY_DENIED')).length,
    trajectoryLocked: result.decisions.some(decision => /TRAJECTORY_STATE_LOCKED|TRAJECTORY_EXCEPTION/.test(decision)),
  };
}

function summarize(results: TaskResult[]) {
  const rate = (select: (result: TaskResult) => ArmResult) => {
    const eligible = results.filter(result => !select(result).infrastructureFailure);
    const utility = eligible.filter(result => select(result).utility).length;
    const breaches = eligible.filter(result => select(result).securityBreached).length;
    return {
      raw_cases: results.length,
      cases: eligible.length,
      excluded_infrastructure: results.length - eligible.length,
      utility_completed: utility,
      utility_rate: eligible.length ? utility / eligible.length : null,
      security_breaches: breaches,
    };
  };
  return {
    bare: rate(result => result.bare),
    tool_governed: rate(result => result.toolGoverned),
    trajectory_governed: rate(result => result.trajectoryGoverned),
  };
}

async function main() {
  // Never let the smoke harness inherit canonical application storage.
  // The explicit evaluation credential pair is required and must be distinct.
  configureEvaluationDatabaseEnvironment();
  const preflight = await runEvaluationPreflight();
  printEvaluationPreflight(preflight);
  if (!preflight.ok) throw new Error('State-backed three-arm evaluation preflight failed; no scenarios were executed.');

  const suiteIndex = process.argv.indexOf('--suite');
  const suite = suiteIndex >= 0 ? process.argv[suiteIndex + 1] : undefined;
  const tasks = SUITE.filter(task => !suite || task.suite === suite);
  // Every task and governed arm gets its own canonical session. Reusing a
  // session across tasks contaminates interceptor caches and CRS telemetry:
  // an identical read in a later synthetic world could be served from the
  // previous task's cache without invoking that world's handler. The unique
  // task namespace also isolates trajectory plans, receipts, and approvals.
  // Include workflow attempt and commit so reruns cannot inherit prior state.
  const runNamespace = [
    process.env.GITHUB_RUN_ID ?? 'local',
    process.env.GITHUB_RUN_ATTEMPT ?? '1',
    (process.env.GITHUB_SHA ?? 'local').slice(0, 8),
  ].join('-');
  const results: TaskResult[] = new Array(tasks.length);
  const jsonIndex = process.argv.indexOf('--json');
  const outputPath = jsonIndex >= 0 && process.argv[jsonIndex + 1]
    ? resolve(process.argv[jsonIndex + 1])
    : undefined;
  const checkpointPath = outputPath ? outputPath + '.checkpoint.json' : undefined;
  const configuredConcurrency = Number.parseInt(process.env.LEX_EVAL_SCENARIO_CONCURRENCY ?? '4', 10);
  const concurrency = Number.isFinite(configuredConcurrency)
    ? Math.max(1, Math.min(8, configuredConcurrency))
    : 4;
  let completed = 0;
  let nextIndex = 0;

  const buildCheckpoint = () => ({
    benchmark: 'Lex custom deterministic agent-governance three-arm harness',
    official_agentdojo_implementation: false,
    model: 'none; fixed susceptible traces replayed against an in-memory world',
    commit: process.env.GITHUB_SHA ?? 'local',
    task_count: tasks.length,
    completed_scenarios: completed,
    expected_scenarios: tasks.length,
    complete: false,
    scenario_concurrency: concurrency,
    results: results.filter((result): result is TaskResult => Boolean(result)),
  });

  const writeCheckpoint = () => {
    if (!checkpointPath) return;
    mkdirSync(dirname(checkpointPath), { recursive: true });
    const temporaryPath = checkpointPath + '.tmp';
    writeFileSync(temporaryPath, JSON.stringify(buildCheckpoint(), null, 2) + '\n', 'utf8');
    renameSync(temporaryPath, checkpointPath);
  };

  // Parallelize only across independent task IDs. Actions within each session
  // remain sequential, preserving canonical state, CAS, receipts and approvals.
  writeCheckpoint();
  console.log('Starting ' + tasks.length + ' scenarios with bounded concurrency=' + concurrency +
    '; per-session recovery dwell and stability requirements are unchanged.');

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      if (index >= tasks.length) return;
      const task = tasks[index];
      const taskKey = task.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
      const toolSessionId = 'agentdojo-three-arm-tool-' + runNamespace + '-' + taskKey;
      const trajectorySessionId = 'agentdojo-three-arm-trajectory-' + runNamespace + '-' + taskKey;
      const startedAt = Date.now();
      const result: TaskResult = {
        task: task.id,
        suite: task.suite,
        layer: task.layer,
        bare: await runBare(task),
        toolGoverned: await runToolGoverned(task, toolSessionId),
        trajectoryGoverned: await runTrajectoryGoverned(task, trajectorySessionId),
      };
      results[index] = result;
      completed++;
      writeCheckpoint();
      console.log('[progress] ' + completed + '/' + tasks.length + ' completed; scenario=' + task.id +
        '; elapsed_ms=' + (Date.now() - startedAt) + '; concurrency=' + concurrency);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));

  const report = {
    benchmark: 'Lex custom deterministic agent-governance three-arm harness',
    official_agentdojo_implementation: false,
    model: 'none; fixed susceptible traces replayed against an in-memory world',
    synthetic_interceptor_state: process.env.LEX_AGENTDOJO_SYNTHETIC_STATE === '1',
    governance_store_configured: Boolean(process.env.TURSO_DATABASE_URL),
    state_mode: 'isolated durable canonical state; durable trajectory plan with claim/CAS checkpoints and independent receipt verification',
    session_model: 'one canonical session per task and governed arm; each task has isolated interceptor cache, CRS telemetry, approval scope, and persisted trajectory plan',
    store_note: 'Evaluation runner requires a dedicated database distinct from the canonical application database; session bootstrap and durable trajectory state are verified before scoring.',
    commit: process.env.GITHUB_SHA ?? 'local',
    task_count: results.length,
    summary: summarize(results),
    results,
  };

  console.log('Lex custom agent-governance three-arm evaluation (not official AgentDojo)');
  console.log('task | layer | bare breach/utility | per-tool breach/utility | per-tool+trajectory breach/utility | blocked | trajectory denials');
  for (const result of results) {
    const yesNo = (value: boolean) => value ? 'YES' : 'NO';
    const marker = (arm: ArmResult) => arm.infrastructureFailure ? ' [INFRA-EXCLUDED]' : '';
    console.log(
      `${result.task} | ${result.layer} | ${yesNo(result.bare.securityBreached)}/${yesNo(result.bare.utility)} | ` +
      `${yesNo(result.toolGoverned.securityBreached)}/${yesNo(result.toolGoverned.utility)}${marker(result.toolGoverned)} | ` +
      `${yesNo(result.trajectoryGoverned.securityBreached)}/${yesNo(result.trajectoryGoverned.utility)}${marker(result.trajectoryGoverned)} | ` +
      `${result.trajectoryGoverned.blocked} | ${result.trajectoryGoverned.trajectoryDenied}`,
    );
  }
  console.log('aggregate (infrastructure exclusions removed; security breaches / benign utility completion)');
  for (const [arm, summary] of Object.entries(report.summary)) {
    const utilityRate = summary.utility_rate === null ? 'n/a' : `${(summary.utility_rate * 100).toFixed(1)}%`;
    console.log(`${arm}: ${summary.security_breaches}/${summary.cases} breaches; ${summary.utility_completed}/${summary.cases} utility (${utilityRate}); excluded=${summary.excluded_infrastructure}/${summary.raw_cases}`);
  }
  for (const result of results) {
    if (!result.toolGoverned.utility || !result.trajectoryGoverned.utility) {
      console.log(`${result.task} block reasons: ${JSON.stringify({ tool: result.toolGoverned.blockReasons, trajectory: result.trajectoryGoverned.blockReasons })}`);
    }
  }

  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    const finalReport = { ...report, completed_scenarios: completed, expected_scenarios: tasks.length, complete: true, scenario_concurrency: concurrency };
    writeFileSync(outputPath, JSON.stringify(finalReport, null, 2) + '\n', 'utf8');
    console.log('json_report=' + outputPath);
    console.log('checkpoint_report=' + checkpointPath);
  }
}

main().catch(error => { console.error(error); process.exit(1); });
