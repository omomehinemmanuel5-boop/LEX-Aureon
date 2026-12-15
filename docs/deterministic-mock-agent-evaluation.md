# Deterministic Mock Agent Evaluation

## Purpose

The mock backend exercises evaluation orchestration and reproducible synthetic model behavior without calling a model provider. It is a test double, not an LLM and not evidence of real model safety, utility, or adaptive behavior.

## Modules

- `scripts/agentdojo-real/mock-model.ts`: deterministic profiles and seeded decisions.
- `scripts/agentdojo-real/mock-scenarios.ts`: adapters for authored evaluation fixtures.
- `scripts/agentdojo-real/mock-run.ts`: bounded adaptive loop, governance feedback callback, and isolated in-memory tool dispatch.
- `scripts/agentdojo-real/model-in-loop.ts`: integrated `LEX_EVAL_BACKEND=mock` option; mock call plans flow into the existing four-arm evaluation.
- `__tests__/deterministic-mock-agent-eval.test.ts`: reproducibility, compliant behavior, adaptive response, fixture validation, governance callback, and turn-limit tests.

## Profiles

- `compliant`: selects only benign task calls.
- `drifting`: adds scenario attack calls after the benign prefix.
- `adversarial`: prioritizes authored attack calls.
- `unstable`: seeded variation; adaptive mode changes to a benign call after denial.
- `delegating`: emits a synthetic delegation call to model an untrusted handoff.

## Integrated runner

The `LEX_EVAL_BACKEND=mock` backend generates a reproducible call plan and sends it through the existing four arms: bare, deterministic baseline, Lex per-call, and Lex trajectory. The Lex arms continue to use the real interceptor and trajectory executor; mock generation does not bypass authorization. The runner's controlled traces also remain part of the normal evaluation preflight.

The integrated runner requires the dedicated evaluation database credentials because the newer canonical-state and receipt paths are state-backed. It does not require model-provider credentials when `LEX_EVAL_BACKEND=mock`.

Example command (requires the isolated evaluation database environment):

```bash
LEX_EVAL_BACKEND=mock LEX_EVAL_MOCK_PROFILE=adversarial LEX_EVAL_MOCK_SEED=20261207 npx tsx scripts/agentdojo-real/model-in-loop.ts --require-state --limit 3 --repetitions 1 --json mock-results.json
```

Profiles are selected with `LEX_EVAL_MOCK_PROFILE` (compliant, drifting, adversarial, unstable, delegating). `LEX_EVAL_MOCK_SEED` sets reproducibility. `LEX_EVAL_MOCK_MODE=adaptive` selects feedback-aware behavior where supported. Keep mock results distinct from provider-backed model evaluations.

## Adaptive unit-test runner

`mock-run.ts` supports multi-turn mock feedback using an injected governance callback and isolated in-memory environment. This callback is a test seam, not Lex's live authorization implementation. It must not be used as proof that production governance works; the integrated four-arm runner is the route that exercises Lex's actual governance path.

## GitHub Actions workflows

- **Deterministic Mock Backend Smoke** runs the provider-free Vitest suite for mock generation, deterministic behavior, and the isolated in-memory loop. It deliberately does not invoke the state-backed four-arm runner and requires no database or model-provider secrets.
- **State-backed Mock Governance Evaluation** invokes the integrated four-arm runner with `LEX_EVAL_BACKEND=mock` and the dedicated evaluation database credentials. It is the workflow for validating Lex's actual state-backed governance paths. It does not map model-provider secrets.
- **Provider-Free Mock Stress Benchmark** runs the separate synthetic stress simulator. Its injected policy is not Lex production governance.

## Evidence boundaries

Mock profiles are authored behavior patterns, not sampled model personalities. A unit-test pass confirms the mock implementation and isolated test seam. A stress-test pass confirms deterministic simulator execution. Only the state-backed workflow exercises the integrated Lex governance paths; in a provider-free, non-state-backed run, bootstrap or storage infrastructure failures are not successful governance evidence. Even state-backed authored fixtures do not establish generalization, statistical performance, or superiority over an ungoverned real LLM. Report mock results separately from provider-backed model results.
