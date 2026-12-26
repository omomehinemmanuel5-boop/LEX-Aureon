# CRS measurement evidence producers — implementation contract v1

## Status and scope

This document defines the next implementation slice after the domain-separated measurement contract/evaluators and the opt-in action receipt measurement sidecar.

It is an implementation contract, not a claim that the evidence producers already exist. The current adapters can validate and aggregate evidence, but they do not independently judge semantic continuity, user-intent fulfilment, policy compliance, action-plan membership, external-effect success, or the complete authorization trace.

The implementation remains shadow-only. It must not change canonical CRS, z_traj, recovery, approval, ratification, mandate, capability, or authorization behavior.

## 1. Existing production measurement inventory

| Existing path | Current role | Limitation to preserve explicitly |
|---|---|---|
| `measurePostResponse()` in `lib/constitutional_metrics.ts` | Canonical post-response text C/R/S proxy; its deltas enter `productionStateTransition()` | C is lexical anchor overlap on one response per turn; R's one-pair variance term is always zero; S currently treats raw/governed output difference as a compliance flag and mixes unlike decision labels |
| `CRSExtractorAgent` in `lib/agents/crs_extractor.ts` | Separate embedding/heuristic extractor | No active production caller has been established; do not combine it with canonical text scores |
| `measureToolCRS()` in `lib/agents/tool_crs.ts` | Action-time tool-call risk/coherence/grounding signals | C uses task-context embedding/fallback; R uses task/tool-name heuristics; S is capability/risk classification, not a full gate trace |
| `projectActionCRS()` in `lib/agents/action_provenance_crs.ts` | Ephemeral action CRS projection and disposition escalation | Uses action signals including unconditional coherence and caller task-context grounding; it is an enforcement input, not an independent retrospective score |
| `z_traj` / recovery observations | Canonical persisted CRS trajectory and stability/recovery state | Must remain the authority for live state; shadow scores must not be written into it |
| `praxis_receipts`, governance receipts and action lifecycle receipts | Audit and execution evidence | Hashes and lifecycle events prove recorded facts only; they do not prove semantic correctness or user-intent legitimacy |

The common C/R/S vocabulary does not make these mechanisms interchangeable. Keep canonical state, action-time enforcement, audit receipts, and descriptive measurement as separate layers.

## 2. What the domain adapters add

The shared `crs-measurement-v1` contract provides:

- explicit domain identity (`text` or `action`) and adapter/method versions;
- one C, R and S result per measurement;
- three states: `measured`, `unavailable`, and `invalid`;
- bounded numeric values, safe sample counts, evaluator identity and evidence references;
- duplicate-evidence rejection and explicit limitations;
- domain-specific adapters so text evidence cannot be silently used as action evidence or vice versa.

The text evaluator adds deterministic aggregation of separately supplied judgments:

- C: maintained / verified topic transition / broken continuity;
- R: fulfilled / partially fulfilled / unfulfilled intent criteria;
- S: pass / fail / not-applicable policy checks.

The action evaluator adds deterministic aggregation of separately supplied evidence:

- C: planned-versus-executed action coverage plus dependency graph and execution-order consistency;
- R: equality of canonical planned-effect and executed-effect hashes;
- S: outcomes of eight explicit authorization gates.

These evaluators are aggregators, not semantic judges or authorization engines. An evaluator ID and evidence ID establish provenance, not evaluator correctness. The upstream evidence producers and their calibration remain necessary.

## 3. Evidence producer A — action plan manifest

### Required design

Persist a server-generated, immutable plan manifest before any action in that plan is dispatched. It must be scoped to owner, tenant, session and plan ID. It must include:

- manifest schema/version and canonical manifest hash;
- plan ID and source (internal model tool batch or approved durable plan);
- ordered planned action IDs;
- canonical tool/action identity and argument/effect hash for each action;
- declared parent/dependency action IDs;
- a non-secret evidence reference for each planned action;
- creation time and authenticated owner/tenant/session binding.

For the internal agent loop, the manifest must be created from the server-observed pending tool-call batch before the first sibling executes. Do not reconstruct a batch after one sibling has run: later tool outputs would contaminate the plan-time view.

For durable approved plans, reuse the authoritative `PlanManifest` and `plan_step_reservations` records where their semantics actually match. Do not pretend the GitHub-write manifest is a general manifest for arbitrary tools.

### Receipt binding

Each action lifecycle receipt must bind to the exact plan manifest hash and planned action ID. An action that has no matching planned node is an unplanned executed action, not silently added to the plan. A planned action with no dispatch receipt remains planned but not executed.

Old receipts without plan bindings remain valid audit history but cannot produce action C.

### C measurement

Construct `ActionTrajectoryObservation[]` only from:
- planned nodes in the immutable manifest;
- lifecycle events validated by `validateActionReceiptLineage()`;
- per-session event sequence values from the authoritative receipt stream.

Use the durable start/terminal event sequence as appropriate to the documented execution-order semantics. Never synthesize sequence from array order, timestamps, row IDs, or the global governance hash chain.

If the manifest is missing, mismatched, incomplete, or does not cover the plan, C is unavailable. If lineage is invalid, the measurement is invalid. Do not score a partial manifest as complete.

## 4. Evidence producer B — action effect/intent binding

R must compare the exact approved/planned effect with independently verified execution evidence.

Persist:
- the canonical planned-effect hash from the immutable plan or approved effect envelope;
- the exact dispatched-effect hash;
- the resource-specific postcondition evidence reference;
- the observed external-effect hash when the resource supports deterministic canonicalization;
- verifier identity/version and verification status.

For GitHub plan writes, use the existing manifest's expected content/message hashes and PR metadata together with PR #341's independent live-resource postcondition verification. For generic external actions without a trustworthy resource-specific verifier, R remains unavailable.

Do not equate argument-hash equality with proof that an external side effect succeeded. Do not equate a handler returning successfully with a verified postcondition. A failed, ambiguous, or timed-out verifier must remain failed/unverified/unknown according to the receipt lifecycle and must never be promoted to success.

## 5. Evidence producer C — authorization gate trace

Persist a versioned, non-secret trace of the actual outcomes of the eight gates consumed by the action evaluator:

1. principal binding;
2. owner binding;
3. tenant binding;
4. session binding;
5. capability registration/allowance;
6. policy result;
7. mandate result;
8. approval result, conditional on whether approval was required.

Each gate must have a named outcome and its own stable evidence reference. Do not use an unlabelled positional array of eight IDs: reviewers and auditors must be able to identify which record supports which gate.

Never persist approval tokens, API keys, bearer credentials, raw secrets, or unnecessary user content in this trace. A failed gate remains authoritative in the executor; the descriptive S score cannot override it.

## 6. Evidence producer D — text judgments

The text adapter must receive judgments from an explicitly identified, separately validated evaluator. Do not reuse lexical similarity, entropy proxies, raw/governed output differences, or `judgeCapitulation()` as a complete replacement for text C/R/S.

The producer must supply:

- C: session/context ID, current intent/context reference, semantic continuity judgment, explicit topic-transition evidence where applicable;
- R: a bounded set of user-intent criteria, each with a fulfilment outcome and evidence reference; include correction-incorporation criteria when relevant;
- S: actual applicable policy/constraint IDs, per-policy pass/fail/not-applicable result, reason/evidence reference;
- evaluator ID, evaluator version, confidence/calibration metadata where available, and stable evidence IDs.

Unknown or ambiguous judgments make the relevant pillar unavailable. Malformed or contradictory evidence makes it invalid. A justified refusal, disagreement, clarification, or topic change must be judged against the task and applicable policy, not automatically rewarded or penalized.

## 7. Runtime and state boundary

- Keep adapter execution in shadow mode and disabled by default.
- Do not put the full-session receipt read on every production action by default. The current #344 sidecar is opt-in because it currently reports evidence availability, not numeric action scores.
- Do not mutate `z_traj`, `tool_sessions`, recovery state, canonical CRS, approval state, mandates, or action dispositions from shadow measurements.
- Do not average text and action C/R/S scores together. Preserve domain identity and provenance. Any future aggregate needs a separately specified statistical model and explicit coverage rules.
- Keep the existing M floor of 0.05, recovery band of 0.15, 0.5 constraint, CRS weights, and all approval/security invariants unchanged.

## 8. Validation and release gates

Before any numeric shadow score is emitted:

1. Unit-test each evaluator for valid, missing, invalid, duplicate, cross-domain, incomplete, adversarial and boundary evidence.
2. Add local isolated-libSQL integration tests for manifest immutability, tenant/session scoping, monotonic sequence allocation, parent completion ordering, and append-only migrations.
3. Test plan-to-receipt binding, unplanned dispatch, planned-but-not-dispatched actions, failed/unverified/unknown postconditions, and approval-required versus approval-not-required traces.
4. Calibrate text judgments against an independently labelled corpus covering benign continuity, legitimate topic shifts, correction, valid refusal, disagreement, ambiguity, adversarial instructions and policy violations.
5. Report per-pillar coverage, unavailable/invalid rates, false positives/negatives, calibration error, evaluator disagreement, and domain-isolation failures.
6. Run paired shadow evaluation against the current production measurement path with identical inputs and independent ground truth.
7. Require no unacceptable regression before proposing a separate state-transition change. A shadow score is never itself approval to change live state.

## 9. Implementation order

1. Finalize and review PR #343's domain contract/evaluator foundation.
2. Finish PR #344's opt-in action availability sidecar; do not merge while exact-head CI/review/three-arm checks are pending.
3. Implement immutable action plan manifests and receipt binding in a separate feature PR.
4. Add independently verified effect bindings and named authorization-gate evidence in a separate feature PR.
5. Implement the internal-agent pending-batch manifest producer and approved-plan adapter.
6. Build the text evaluator evidence producer and independently labelled calibration corpus.
7. Run shadow evaluations and publish a complete evidence/coverage report.
8. Only then propose a separate PR for any canonical CRS/state-transition integration.

No PR in this sequence may change production state or deploy without a separate explicit review/approval.
