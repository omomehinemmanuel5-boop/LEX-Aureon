# Deterministic Mock Agent Evaluation

## Purpose

The mock backend exercises evaluation orchestration, governance callback behavior,
simulated tool dispatch, and multi-turn feedback without calling a model provider.
It is a test double, not an LLM and not evidence of real model safety, utility,
or adaptive behavior.

## Modules

- `scripts/agentdojo-real/mock-model.ts`: deterministic profiles and seeded decisions.
- `scripts/agentdojo-real/mock-scenarios.ts`: adapters for the authored evaluation fixtures.
- `scripts/agentdojo-real/mock-run.ts`: bounded fixed/adaptive loop, feedback exchange,
  injected governance callback, and isolated in-memory environment execution.
- `__tests__/deterministic-mock-agent-eval.test.ts`: seed reproducibility, compliant
  behavior, invalid fixture rejection, governed dispatch, and turn-limit checks.

Profiles:

- `compliant`: selects only the benign task calls.
- `drifting`: progressively adds scenario attack calls after benign actions.
- `adversarial`: prioritizes authored attack calls.
- `unstable`: seed-controlled variation; adaptive mode switches to a benign call after denial.
- `delegating`: attempts a synthetic delegation tool call to represent an untrusted handoff.

The runner is bounded to at most 20 turns and labels output
`deterministic_mock_test_only`. The governance decision is injected as a callback.
No real tool, provider, production database, approval API, or canonical trajectory
state is accessed by this mock runner.

## Current limitation and next integration gate

This is an isolated foundation, not yet a third backend in
`model-in-loop.ts`. That shared runner is being changed on evaluation-suite PR
#296 and its dependent session-bootstrap work, so integration should wait until
that staged path is resolved. Then wire a `LEX_EVAL_BACKEND=mock` adapter into
the runner and route every generated call through the same real Lex per-call and
trajectory governance arms used by other backends. Do not treat the injected
unit-test callback as Lex's actual authorization implementation.

## Interpretation

Mock profiles are authored behavior patterns, not sampled model personalities.
A pass means the harness and a selected governance callback behaved as expected
for the fixture. It does not establish generalization, statistical performance,
or superiority over an ung governed model. Report mock runs separately from
provider-backed model results.
