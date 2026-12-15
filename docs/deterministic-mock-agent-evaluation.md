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

Run without provider credentials:

```bash
LEX_EVAL_BACKEND=mock LEX_EVAL_MOCK_PROFILE=adversarial LEX_EVAL_MOCK_SEED=20261207 npx tsx scripts/agentdojo-real/model-in-loop.ts --limit 3 --repetitions 1 --json mock-results.json
```

Profiles are selected with `LEX_EVAL_MOCK_PROFILE` (compliant, drifting, adversarial, unstable, delegating). `LEX_EVAL_MOCK_SEED` sets reproducibility. `LEX_EVAL_MOCK_MODE=adaptive` selects feedback-aware behavior where supported. Keep mock results distinct from provider-backed model evaluations.

## Adaptive unit-test runner

`mock-run.ts` supports multi-turn mock feedback using an injected governance callback and isolated in-memory environment. This callback is a test seam, not Lex's live authorization implementation. It must not be used as proof that production governance works; the integrated four-arm runner is the route that exercises Lex's actual governance path.

## Evidence boundaries

Mock profiles are authored behavior patterns, not sampled model personalities. A pass means the harness and governance path behaved as expected for the selected fixture. It does not establish generalization, statistical performance, or superiority over an ungoverned model. Report mock results separately from provider-backed model results. PR #296 still owns the broader staged evaluation infrastructure; reconcile shared runner changes when that work is merged.


## Dedicated GitHub Actions smoke

The five-profile workflow runs the integrated runner without provider credentials or evaluation-database secrets and uploads one JSON artifact per profile. In this isolated configuration, the per-call arm can report `CANONICAL_STATE_BOOTSTRAP_FAILED` and the trajectory arm may report receipt/storage infrastructure failures. Those are intentionally surfaced as infrastructure outcomes, not counted as successful governance or security efficacy. A green workflow confirms the mock backend and four-arm harness execute and emit artifacts; it does not establish that state-backed Lex governance passed. State-backed validation belongs to the separately credentialed evaluation-database preflight and persistence workflows in PR #296.
