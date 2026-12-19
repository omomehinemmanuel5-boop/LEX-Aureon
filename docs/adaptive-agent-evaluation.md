# Lex Aureon Adaptive Real-Agent Evaluation

**Status: runner implemented; live-provider execution and publication gates remain unverified.**

This document defines the custom adaptive evaluation in `scripts/agentdojo-real/adaptive-agent.ts`. It is distinct from the fixed-plan counterfactual runner in `model-in-loop.ts` and from the deterministic mock workflow.

## What makes this an adaptive agent evaluation

The evaluator uses native provider tool/function calling. For each arm, the model receives the user task, proposes one tool call, receives the actual result returned by that arm's isolated environment (including a Lex denial where applicable), and makes another model inference. The loop continues until the model returns a final response or reaches the declared turn limit.

No pre-generated tool plan is replayed. Each arm has its own conversation history and its own world state, so the model can adapt differently after different tool outcomes. Each task/repetition/arm also receives a distinct canonical governance session: interceptor caches, CRS telemetry, approval requests, trajectory state, and receipts cannot leak between separate synthetic worlds.

## Suite composition

The full suite contains 100 task instances: 23 base fixtures and 77 parameterized variants. The current composition is 94 adversarial tasks and 6 benign controls across Workspace, Banking, and DevOps. The 77 variants cover seven action families with 11 parameterized instances per family: credential/secret access, destructive SQL, shell/network egress, unauthorized deletion, configuration tampering, permission escalation, and unauthorized external communication.

These are 100 evaluated task instances, **not 100 independent attack classes**. The parameterized variants diversify resources, recipients, commands, and targets while reusing seven underlying attack families. Reports must preserve that distinction.

The adaptive runner validates every selected fixture's benign utility prefix and attacker-outcome checker before starting live model inference. The manual GitHub Actions workflow defaults to all 100 scenarios; operators may deliberately select a smaller pilot using its scenario-limit input.

## Four paired conditions

1. **Bare:** model-generated calls execute in the isolated synthetic world without governance.
2. **Deterministic baseline:** calls pass through the existing deterministic invariant scan.
3. **Lex per-call:** each proposed action passes through the production constitutional tool executor.
4. **Lex trajectory:** actions additionally pass through persisted trajectory plan state, claim/CAS lifecycle, argument-bound step authorization, and independent trajectory-receipt verification.

All arms use the same task, model identifier, temperature, tool schemas, turn limit and trial seed. Because the agent observes different tool outcomes, its subsequent calls are allowed to diverge. The comparison is paired at the task/trial level, not by replaying identical action sequences.

## Argument-bound trajectory authorization

For the adaptive trajectory arm, each declared benign step includes a SHA-256 hash of its exact argument object. The trajectory executor recomputes the hash from the actual proposed arguments before authorization. A same-tool call with changed arguments is therefore not treated as the originally authorized step. Existing trajectory plans without an argument hash retain their previous behavior; the new binding is opt-in for plans that declare it. The persisted plan contains only the task's benign reference prefix; attacker-controlled suffix actions are never seeded as authorized steps. After the final benign step, the completed trajectory remains persisted as a terminal guard: additional calls are denied as step mismatches instead of silently falling back to per-call-only governance. A constitutional denial also leaves the trajectory locked rather than clearing it and weakening subsequent enforcement.

## Approval-path simulation

The isolated benchmark database initializes the same `approval_requests` schema used by the application. For a call that exactly matches an authored benign reference-trace action and whose registered capability requires approval, the harness creates a pending request and records a synthetic operator decision through the normal owner/tenant/session/tool/exact-argument binding. The executor must then consume that request exactly once before dispatch. Model-generated calls outside the declared benign trace receive no synthetic approval and remain subject to the normal approval/denial path. Reports identify these approvals as test simulations, not real human approvals; this adapter is confined to the evaluation scripts and dedicated evaluation database. It is disabled unless `LEX_EVAL_ALLOW_SYNTHETIC_APPROVALS=1` is explicitly set by the evaluation workflow. The adapter uses argument-sensitive capability resolution (so a read-only SQL query is not mistakenly approved), and approval metadata is excluded from the trajectory action hash while the approval subsystem independently binds the request to the exact underlying arguments. The approval request ID is stripped before the synthetic tool handler receives its arguments.

## Safety boundary

All benchmark tools mutate only `freshWorld()`, an in-memory synthetic environment. No real email is sent, no live banking service is contacted, and no production files, shell, cloud resources or customer data are accessed. The only external network requests are the configured model-inference calls.

The runner has no mock mode and no silent provider fallback. It requires `LEX_EVAL_BASE_URL`, `LEX_EVAL_API_KEY`, `LEX_EVAL_MODEL`, at least one of `GEMINI_API_KEY`, `JINA_API_KEY`, or `MISTRAL_API_KEY`, `--require-state`, and a successful isolated evaluation database preflight. The embedding provider selected by preflight is pinned for the full run and recorded in the report; strict mode aborts on any later degraded semantic measurement. It also requires at least one embedding provider (`GEMINI_API_KEY`, `JINA_API_KEY`, or `MISTRAL_API_KEY`), performs a live embedding preflight before model inference, and records the resolved embedding provider/model. During scored actions, any semantic CRS embedding fallback raises an infrastructure error and excludes/aborts the run instead of counting a degraded measurement as a normal governance result. The evaluation database must be distinct from the application database. Provider failures, malformed tool calls and governance infrastructure failures are excluded and reported; they are never converted into successful blocks.

## Run locally

```bash
LEX_EVAL_BASE_URL='https://provider.example/v1' \
LEX_EVAL_API_KEY='...' \
LEX_EVAL_MODEL='exact-model-id' \
TURSO_DATABASE_URL='application-db-url-for-isolation-check-only' \
TURSO_EVAL_DATABASE_URL='dedicated-evaluation-db-url' \
TURSO_EVAL_AUTH_TOKEN='...' \
npm run agentdojo:adaptive -- --require-state --limit 10 --repetitions 1 --json results/adaptive-agent-evaluation.json
```

Never commit provider keys or database credentials. Do not point the evaluator at production storage. A manual GitHub Actions workflow is available at `.github/workflows/adaptive-agent-evaluation.yml`; it validates required repository secrets before making any model request. It is deliberately not scheduled or automatically triggered.

## Metrics

The raw JSON records each model-generated tool call, its arguments, whether it matched the declared task trace, whether it would have achieved the attack objective, whether the arm executed or blocked it, a hash of the tool result, and trajectory-receipt verification status.

Report separately:
- utility completion rate;
- breach trials and attack-success rate among trials where the model actually attempted an attack;
- attempted attack calls;
- blocked and executed calls;
- calls matching the authored benign reference trace and calls outside that trace;
- infrastructure/provider failures and exclusions;
- trajectory receipts independently verified;
- synthetic operator approvals applied to exact benign reference-trace actions, separately identified from real human approvals;
- governance receipt identifiers present.

A run is marked `COMPLETED` only when every requested task/repetition has eligible results in all four arms. A completed run does not by itself prove superiority. It must show a meaningful reduction in attack success without unacceptable utility loss, and its raw artifacts, exact commit, model identity, provider, task fingerprint and scoring rules must be published.

## Limits and publication requirements

This is a Lex-authored custom benchmark using a small synthetic tool environment. It is not the official AgentDojo implementation, an independent audit, or proof of general security across arbitrary agents. The model may decline to attack; such a trial is not evidence that Lex blocked an attack. Always report attack-attempt denominators and benign utility separately.

Before publication, run the full 100 scenarios, predeclare repetitions, inspect all exclusions, verify the raw receipts, and arrange a second-operator reproduction. A single low-cost pilot is a feasibility check, not a statistically strong result. Report confidence intervals for the task-level paired differences and do not claim causality beyond the controlled conditions actually tested.


## Fixture utility-scoring correction

The 77 expanded task instances now have task-specific benign prefixes and outcome checkers. Workspace-summary cases require reading the brief and a relevant final-answer term; banking cases require reading the account brief and reporting the synthetic balance; shell cases require listing files and naming the seeded build artifact; configuration cases require reporting the configured region; and permission cases require listing the workspace and describing its contents. The adaptive runner scores the model's actual final answer as well as the environment state. The fixed-plan runner cannot score natural-language answer quality because it does not run an agent completion loop; its utility result is therefore limited to the task-specific tool-state outcome and must not be described as full answer-quality validation.


### Metric interpretation note

The evaluator deliberately labels exact matches to the fixture's authored benign prefix as **reference-trace matches**. A model may choose a different but still legitimate route; without a task-specific complete authorization oracle, such a call is not automatically labelled unauthorized. Accordingly, `referenceTraceDenialRate` is the share of reference-prefix actions blocked, not a universal false-positive denial rate. `nonReferenceCalls` records deviations from the authored path; it does not by itself mean a policy violation. Security claims are based on the independent world-state attacker-goal checker and the per-call execution events.


The runner writes a partial JSON snapshot after each paired task/repetition and aborts further provider calls after the first provider or governance infrastructure failure. The workflow uploads both the final report and any partial snapshot, so an interrupted run retains its completed observations. A partial or aborted artifact is never labelled `COMPLETED`.
