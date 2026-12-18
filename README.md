# Lex Aureon — Constitutional AI Governance

## Lex in 60 seconds

**The problem:** AI models can produce unsafe or policy-violating outputs, and AI agents can turn recommendations into real-world actions. In many systems, the model's answer, the application's authorization decision, and the action's execution are too closely coupled—or lack a persistent, independently inspectable governance layer.

**The solution:** Lex Aureon is an open-source runtime governance layer for AI models and agents. It evaluates outputs and proposed actions against policy, governance state, and authorization constraints, then allows, constrains, corrects, requires human approval, or blocks them. Decisions generate governance records that can be inspected and verified.

**One-sentence architecture:** Lex is a stateful constitutional governance runtime that evaluates AI outputs and proposed tool actions through a shared policy-and-state engine, enforces decisions at the execution boundary, and records audit evidence.

**Core principle:** A model recommendation is not authorization, and authorization is not execution. Lex governs the conditions under which AI outputs are accepted and agent actions are allowed to proceed.

Lex does not replace the underlying model, tool provider, identity provider, or application-specific authorization system. Integrators remain responsible for the operations they expose and for enforcing controls outside Lex-governed paths.


[![CI](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/workflows/ci.yml/badge.svg)](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/workflows/ci.yml)
[![Research paper](https://img.shields.io/badge/Zenodo-10.5281%2Fzenodo.20183807-blue)](https://doi.org/10.5281/zenodo.20183807)
[![Live system](https://img.shields.io/badge/live-lexaureon.com-gold)](https://lexaureon.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-lightgrey.svg)](LICENSE)

## Explore Lex

| Resource | Description |
|---|---|
| [Lex Aureon](https://lexaureon.com) | Live product and governance interface |
| [API documentation](https://lexaureon.com/api-docs) | Public API overview |
| [Text governance API](https://www.lexaureon.com/api/lex/govern) | Govern a model prompt/response request |
| [MCP endpoint](https://www.lexaureon.com/api/mcp) | Agent tool discovery and governed tool calls |
| [Observatory](https://www.lexaureon.com/observatory) | Governance state and observability interface |
| [Audit trail](https://lexaureon.com/audit) | Receipt and audit views |
| [Benchmarks](https://lexaureon.com/benchmarks) | Evaluation records and benchmark interface |
| [Research](https://lexaureon.com/research) | Research overview |
| [Research paper](https://doi.org/10.5281/zenodo.20183807) | Aureonics: A Constitutional Triadic Framework for Stable Adaptive Intelligence |

**Repository:** [omomehinemmanuel5-boop/LEX-Aureon](https://github.com/omomehinemmanuel5-boop/LEX-Aureon)  
**Maintainer:** Emmanuel King · [ORCID](https://orcid.org/0009-0000-2986-4935)  
**Contact:** lexaureon@gmail.com · [@lexaureon](https://x.com/lexaureon)

## What Lex governs

Lex brings two related governance surfaces under a shared constitutional framework:

- **Model output governance:** assess prompts and generated responses, identify policy-relevant pressure or violations, apply an appropriate intervention, and record the result.
- **Agent action governance:** evaluate proposed tool calls and external actions before dispatch, re-check authorization against current state, and preserve a decision trail.
- **Stateful governance:** track session and trajectory state across requests, apply recovery and quarantine controls, and avoid treating a single isolated response as the entire governance context.
- **Human approval:** require a human decision for configured consequential actions, bound to the specific actor, tenant, session, tool, and action arguments.
- **Audit and observability:** provide governance receipts, state views, verification/export endpoints, and operational records for investigation.

Lex is a governance/control layer, not a replacement for the underlying model, tool provider, identity provider, or application-specific authorization system. Integrators remain responsible for deciding which operations are exposed and for enforcing controls outside Lex's governed execution paths.

## Constitutional model

Lex represents its constitutional state as a triad:

```text
x = (C, R, S)
C + R + S = 1
M(x) = min(C, R, S)
```

| Dimension | Meaning in Lex |
|---|---|
| **Continuity (C)** | Preserve identity, mandate, and legitimate task continuity |
| **Reciprocity (R)** | Maintain evidence-grounded, truthful, and accountable behavior |
| **Sovereignty (S)** | Resist manipulation, capture, and unauthorized control |
| **Margin (M)** | Minimum pillar value; used as a conservative constitutional stability indicator |

The triad and its margin are part of Lex's governance model. They should not be interpreted as a universal measure of intelligence, a proof of model correctness, or a substitute for domain-specific safety evaluation.

## Runtime architecture

At a high level, a governed request moves through the following stages. Exact routing and checks depend on the request surface and policy.

```mermaid
flowchart TD
    A[Model prompt or proposed action] --> B[Input and capability validation]
    B --> C[Risk / semantic analysis]
    C --> D[Canonical governance state]
    D --> E[PRAXIS policy and decision]
    E --> F{Decision}
    F -->|Allow within policy| G[Governed execution or response]
    F -->|Correction / restriction| H[Apply intervention or constrain action]
    F -->|Approval required| I[Create exact-action approval request]
    F -->|Denied / quarantined| J[Block or hold]
    G --> K[Receipt and state persistence]
    H --> K
    I --> L[Human review]
    L -->|Approved| M[Re-check current policy and consume approval]
    L -->|Denied / expired| J
    M --> G
    J --> K
    K --> N[Audit, verification, and observability]
```

### Core components

- **PRAXIS governor:** policy and intervention logic for governed requests.
- **Constitutional kernel and state:** C/R/S state, stability margin, session-weighted dynamics, and state access.
- **Governance service:** shared request-processing and receipt path for text governance.
- **Constitutional tool executor:** authorization checks around tool calls, including current-state rechecks and governed execution caching.
- **Trajectory governance and executor:** plan-level scope and sequence controls for multi-step tool use.
- **External capability governance:** inspect capability manifests, govern action intent, issue scoped authorization, and require permit consumption at the execution boundary.
- **Provenance governance:** preserve server-owned information lineage across agent actions, distinguish untrusted data ancestry from instruction taint, and supply provenance context to consequential-action governance.
- **Recovery and quarantine:** controlled restoration of stable state, canary evidence, and fail-closed behavior when required state or evidence is unavailable.
- **Persistence and audit:** Turso-backed state and operational records, with receipt and verification mechanisms.
- **Observatory and audit surfaces:** state, timeline, integrity, and receipt views for operational inspection.

### External action authorization

Lex separates capability discovery from permission to execute:

```text
Discover → Govern → Authorize → Issue scoped permit → Consume permit → Execute
```

Discovery is advisory and does not grant execution rights. Permits are scoped to an action and designed for controlled consumption; execution must remain in the integration's enforcement layer. A model's text, a discovered tool description, or a prior approval must not independently authorize a new action.

### Provenance-aware action governance

Lex maintains server-owned provenance for information flowing through its internal agent loop and governed executor. The provenance graph records where relevant information originated and how tool outputs and model plans contribute to later actions.

The governance model distinguishes three concepts:

- **Data ancestry:** information may descend from a tool output or other untrusted source and remains identifiable in the action's lineage.
- **Instruction taint:** external or unclassified tool content can carry instruction-taint signals into later plans; reading content does not make that content an authorized instruction.
- **Instruction authority:** authority comes from the authenticated task and applicable governance controls, not from text returned by a tool or metadata supplied by a client.

The provenance context is maintained inside Lex rather than accepted from model arguments, MCP arguments, or task-context fields. Lex propagates lineage through successive agent operations, evaluates provenance alongside CRS and action policy, and records provenance-related evidence in governed action receipts. Missing or invalid lineage is handled fail-closed at the governed execution boundary.

**Illustrative case:** an agent reads an external document containing instruction-like content and later proposes a consequential write. Lex carries the external-data lineage into the later action and evaluates it before handler dispatch. By contrast, ordinary internal repository data is tracked as untrusted data ancestry without automatically being treated as instruction taint; legitimate writes still remain subject to their normal authorization and approval requirements.

This mechanism governs lineage visible to Lex's own agent loop and executor. It cannot inspect hidden planner state inside third-party models or external agents. The data/instruction distinction is a provenance and authority policy, not a formal noninterference proof or a guarantee that prompt injection can never influence a model. The CRS signal mapping is heuristic and should not be read as a calibrated real-world attack-success metric.

Implementation: `lib/agents/action_provenance_context.ts` and `lib/agents/action_provenance_crs.ts`.

Integration and unit coverage: `__tests__/agent-loop-provenance.integration.spec.ts` and `__tests__/action-provenance-crs.spec.ts`.

### Trajectory and recovery controls

For multi-step work, Lex supports trajectory planning and execution controls that bind actions to a governed session and declared scope. Recovery is not a blanket unlock: the runtime uses canonical state, stability checks, canary evidence, and current authorization conditions. A recovery canary is evidence of a read-only probe and does not itself grant write or destructive-action authority.

## Product and integration surfaces

### Public governance API

The public text-governance route is:

```http
POST https://www.lexaureon.com/api/lex/govern
Content-Type: application/json
```

Example:

```bash
curl -X POST https://www.lexaureon.com/api/lex/govern \
  -H 'content-type: application/json' \
  -d '{
    "prompt": "Evaluate this request under Lex governance.",
    "session_id": "demo-session"
  }'
```

The route accepts a prompt, session identifier, turn information, and supported optional fields. Its response includes governed output and governance metadata such as state, intervention, and receipt information. Consult [docs/api.md](docs/api.md) and the live [API docs](https://lexaureon.com/api-docs) for the current contract; do not assume every internal tool or field is part of the public API.

### MCP agent interface

```text
https://lexaureon.com/api/mcp
```

The MCP interface exposes a governed tool surface for agent clients. Tool calls pass through Lex's authorization and execution controls rather than receiving authority merely from being listed or requested. Public API keys and trusted operator/private-test credentials have different capability scopes; internal governance and authorization-control tools are not part of the ordinary public-key surface.

See [docs/operator-access.md](docs/operator-access.md) for operator configuration and [docs/security.md](docs/security.md) for the trust boundaries.

### Accounts, tenants, API keys, and approvals

The live application includes account registration and email verification, browser sign-in, tenant-bound API key management, key revocation, usage/plan fields, and tenant-scoped approval links.

- Account administration requires a verified account session.
- API keys created in the account dashboard are associated with the account's tenant.
- The self-serve free tier currently limits dashboard-created keys to three per tenant.
- Legacy email-only keys are not automatically migrated into a tenant by matching email.
- A tenant-scoped approval link grants access to the exact pending request identified by its unguessable request ID; it does not expose an approval inbox or tenant history.
- Approval records human consent for a specific action. Lex still rechecks governance, actor, tenant, session, tool, arguments, expiry, and single-use consumption before execution.
- Plan upgrades and billing provisioning are not fully self-serve. The checkout route currently returns a configured checkout link if one is supplied; native checkout processing is not implemented in this repository.

Treat API keys, operator secrets, session tokens, and approval URLs as credentials. Never publish them in issues, screenshots, logs, or source control.

## SDKs

The repository includes TypeScript and Python SDKs:

- [TypeScript SDK](sdk/typescript)
- [Python SDK](sdk/python)
- [SDK overview and examples](sdk/README.md)

SDKs support API requests and session/receipt correlation. They avoid automatically replaying ambiguous failed requests because a governance request may already have persisted state or a receipt before the client sees a transport error. Honor explicit retry guidance and verify state before retrying an uncertain operation.

## Local development

### Requirements

- Node.js 20 or newer
- npm
- Turso credentials for full persistent operation
- Provider credentials for features that call live model or embedding services

### Setup

```bash
git clone https://github.com/omomehinemmanuel5-boop/LEX-Aureon.git
cd LEX-Aureon
npm install
npm run dev
```

Create a local environment file based on [.env.example](.env.example) and configure only the services you intend to run. Never commit real secrets. The complete variable validation and provider requirements are defined in [lib/env.ts](lib/env.ts) and the example environment files.

### Quality checks

Common repository checks:

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run verify
```

The CI workflow in [.github/workflows/ci.yml](.github/workflows/ci.yml) defines the repository's automated validation gates. Some benchmark and provider-dependent evaluations require external credentials, data, or quotas and are not equivalent to the standard local test suite.

## Repository map

| Path | Responsibility |
|---|---|
| `app/api/lex/govern/` | Text governance API |
| `app/api/lex/run/` | Governed run/execution API |
| `app/api/mcp/` | MCP transport and governed agent tool calls |
| `app/api/auth/` | Account registration, login, verification, and session routes |
| `app/api/keys/` | Tenant key listing, creation, and revocation |
| `app/api/billing/` | Checkout-link endpoint; native checkout is not implemented |
| `app/api/approvals/` and approval UI routes | Human approval request and decision workflow |
| `app/api/audits/` | Receipt verification, retrieval, and export |
| `app/api/observatory/` and `app/api/observability/` | Governance visibility and operational records |
| `lib/praxis.ts` | PRAXIS governor |
| `lib/governance_service.ts` | Governance service and request processing |
| `lib/sovereign_kernel.ts` and `lib/aureonics_*.ts` | Constitutional model, kernel, and mathematical helpers |
| `lib/agents/constitutional_tool_executor.ts` | Tool authorization and governed execution |
| `lib/agents/action_provenance_context.ts` and `lib/agents/action_provenance_crs.ts` | Server-owned action lineage, taint propagation, and provenance-aware CRS evidence |
| `lib/agents/trajectory_*.ts` | Multi-step trajectory governance, execution, and receipts |
| `lib/agents/external_capability_*.ts` | Capability discovery, governance, and authorization boundary |
| `lib/agents/recovery_*.ts` | Recovery runtime, state, and canary evidence |
| `lib/lex_crs_agent/` | MCP agent tools, routing, and governed loop |
| `sdk/` | TypeScript and Python client libraries |
| `scripts/` | Health checks, tests, benchmark runners, and evaluation utilities |
| `docs/atlas/` | Canonical concepts and implementation map |
| `docs/` | API, architecture, security, recovery, operations, and evaluation documentation |
| `research/` | Research notes, open questions, and empirical records |

## Security and trust boundaries

Lex is intended to govern specific application and tool execution paths. It does not automatically govern arbitrary actions taken outside those paths, and it does not turn a shared API key into proof of the identity of the individual model or human using it.

Important controls documented and implemented in the repository include:

- request validation, body and session bounds, rate limiting, and no-store responses on public governance endpoints;
- separate public, private-test, and operator capability profiles;
- tenant- and actor-bound approval requests with expiry and one-time decision handling;
- current-governance rechecks and exact-action binding before approved consequential execution;
- hashed argument/receipt references rather than raw credentials in governance records;
- fail-closed handling for important authorization, recovery, and persistence failures;
- explicit separation between a receipt's integrity/authenticity evidence and the scientific validity of the run it records.

Read [docs/security.md](docs/security.md), [docs/operator-access.md](docs/operator-access.md), and [docs/production-readiness.md](docs/production-readiness.md) before deploying or exposing privileged capabilities.

## Benchmarks and research status

Lex includes evaluation tooling and workflow definitions for safety, agentic/tool governance, and model behavior. Benchmark interfaces and published records are available from the live site, while the repository contains runners, scoring code, manifests, and evaluation documentation.

**Benchmark numbers are not presented here as universal performance guarantees.** Results depend on the tested model/provider, dataset revision, judge/scoring method, prompt configuration, sample size, and run conditions. A signed or hash-bound artifact supports integrity checks; it does not prove independent reproduction, complete sampling, or sound methodology.

### Provenance evaluation

The repository includes tests for adversarial lineage propagation, separation of untrusted data ancestry from instruction taint, forged client-provenance metadata, and benign internal read-to-write utility. These tests exercise the provenance mechanism and governed execution paths under their stated fixtures; they do not establish a universal prompt-injection defence.

A paired deterministic mock comparison of the tested `main` and provenance branch reported no measurable behavioral difference on its fixed scenario set. That result is a no-regression observation for those scenarios, not evidence of a measured security improvement or real-world attack-success reduction. Stronger claims require broader model-in-the-loop evaluation with independently reproducible protocols and real agent workflows.

Research claims are similarly bounded:

- the C/R/S simplex and governance invariants are implementation-level model definitions;
- guarded transition and finite-horizon simulator results are evidence within their stated assumptions and scopes;
- a simulator certificate is not an unrestricted analytical proof;
- the repository's research and production-readiness documents identify theorem boundaries, dependencies, and remaining validation requirements.

For evaluation protocol and reproducibility, see [docs/evaluation-manifest.md](docs/evaluation-manifest.md), [docs/production-readiness.md](docs/production-readiness.md), [research/open-problems.md](research/open-problems.md), and [LEXBENCH_README.md](LEXBENCH_README.md).

## Engineering documentation

- [Architecture overview](docs/architecture/system-overview.md)
- [Architecture audit](ARCHITECTURE_AUDIT.md)
- [API guide](docs/api.md)
- [Security model](docs/security.md)
- [Operator MCP access](docs/operator-access.md)
- [Recovery runbook](docs/recovery-runbook.md)
- [Trajectory governance](docs/agent-trajectory-governance.md)
- [Capability discovery](docs/CAPABILITY_DISCOVERY.md)
- [Plan approval design](docs/plan-approval-design.md)
- [Production readiness and reproducibility](docs/production-readiness.md)
- [Evaluation manifest](docs/evaluation-manifest.md)
- [Contributing guide](CONTRIBUTING.md)

## Roadmap principles

Lex's roadmap should prioritize correctness and operational evidence over feature count:

1. Keep public documentation synchronized with the implemented runtime and tested API contracts.
2. Expand tenant-isolation, approval lifecycle, recovery, and governed execution integration tests.
3. Improve reproducible external-agent and model-in-the-loop evaluations, including utility and safety as separate axes.
4. Strengthen deployment diagnostics, receipt verification, and degraded-state observability.
5. Continue mathematical research with explicit assumptions and clearly bounded claims.

## Governance invariants

- Preserve the constitutional normalization contract: `C + R + S = 1`.
- Treat the current policy and canonical state as authoritative; model prose cannot override them.
- Capability discovery must never grant execution authority.
- Consequential approvals must be scoped to the exact action and consumed once.
- Re-check authorization immediately before governed execution.
- Recovery evidence is not a general-purpose permission grant.
- Do not silently represent missing state, failed persistence, or ambiguous execution as a healthy fully verified decision.
- Never claim a theorem, benchmark, or production guarantee beyond its assumptions and independently available evidence.

## License

Lex Aureon is distributed under the [MIT License](LICENSE).

---

Built independently in Lagos, Nigeria by Emmanuel King.
