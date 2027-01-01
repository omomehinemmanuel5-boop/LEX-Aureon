# CRS measurement evidence producers — implementation contract v1

## Status and scope

This document records the evidence-producer plan originally drafted in PR #345, updated against the code that landed in PRs #341 and #343 and the canonical/per-call CRS split in PR #349. The opt-in action measurement sidecar from PR #344 is rebased onto that #349 base in the pull request that carries this file.

It is an implementation contract, not a claim that numeric action C/R/S scores already exist. Adapters can validate and aggregate evidence. They still do not independently judge semantic continuity, user-intent fulfilment, policy compliance, action-plan membership, external-effect success, or the complete authorization trace.

Shadow measurement remains descriptive. It must not change canonical CRS, `z_traj`, recovery, approval, ratification, mandate, capability, or authorization behavior.

## What is now implemented

| Item | Where | What it actually does |
|---|---|---|
| Domain-separated measurement contract | PR #343, merged. `lib/crs/measurement_contract.ts`, adapters and evaluators under `lib/crs/` | `crs-measurement-v1` envelope for `text` and `action` domains. Missing evidence stays `unavailable`; malformed evidence stays `invalid`. Not connected to live state transitions. |
| Authenticated action receipts and GitHub postconditions | PR #341, merged | Owner/tenant/session-scoped lifecycle receipts. Plan-bound GitHub writes complete only after `verifyPlanPostcondition()` independently checks live resource state. Failed, unknown, or aborted verification does not advance recovery or append a trajectory observation. |
| Per-call vs canonical CRS labels | PR #349, unmerged at the time of this update. `lib/agents/constitutional_tool_executor.ts` | Every tool receipt prints `call_crs` / `call_health_band`. Legacy `crs` / `health_band` remain aliases. Receipts state that canonical state gates execution. |
| Canonical tool-observation smoothing | PR #349. `lib/canonical_trajectory.ts` | Mutating observations update a `rho=0.85` EMA. Gate `last_*` is the conservative combination of smoothed and observation samples. Gate M never exceeds the latest observation M. Reads still do not write `z_traj`. |
| Stable ALERT recovery pulse | PR #349 | Bounded L2 `0.015` balance step only with canary, `n_stable`, zero sigma, stable velocity, zero attack pressure, and no recent denial. The pulse never grants writes. |
| Opt-in action measurement sidecar | This follow-up to PR #344. `lib/crs/action_runtime_measurement.ts` | Disabled unless `LEX_ACTION_MEASUREMENT_SHADOW=1`. Reads the scoped receipt stream, records `call_crs` separately from the canonical snapshot, scores action C from bound manifests, and scores R/S when effect-intent and authorization-trace evidence exist. |
| Automatic action-plan manifest production | Step 7 follow-up. `lib/agents/action_plan_manifest_producer.ts` | Approved durable plans and internal-agent pending batches write immutable scoped manifests. Receipts bind to those manifests. Manifest presence never grants write authority. |
| Action R/S evidence producers | Step 6 follow-up. `lib/crs/effect_intent.ts`, `lib/agents/action_effect_evidence_store.ts`, `lib/agents/action_authorization_trace_store.ts` | When `LEX_ACTION_MEASUREMENT_SHADOW=1`, executed actions persist planned-versus-executed effect hashes and every governed decision, including denials, persists a named eight-gate authorization trace. Shadow R/S scores report coverage. Evidence never grants authority. |

## What remains unimplemented

- Resource verifiers for `patch_file` and `create_branch` plan steps. Those actions remain R-unknown.
- A validated text-judgment producer and labelled calibration corpus.
- Shadow evaluations and a complete evidence/coverage report (step 9).
- Any proposal to feed shadow measurements into canonical CRS or state transitions.

## Canonical CRS, per-call CRS, and action-domain measurement

These three layers share C/R/S vocabulary and must stay separate:

1. **Per-call `call_crs`.** Produced by `measureToolCRS()` / the interceptor for one tool invocation. Printed on the receipt as diagnostic only. It does not authorize a write.
2. **Canonical `z_traj` state.** The persisted gate sample. After PR #349 this is not a last-write overwrite of one call's CRS. Execution gates read this sample. Text-governance z-weights (`z_c` / `z_r` / `z_s`) share the row and are a different quantity.
3. **Action-domain measurement (`crs-measurement-v1`, domain `action`).** A descriptive envelope over receipt and plan/effect/authorization evidence. The current sidecar leaves C/R/S unavailable because that evidence is incomplete. It must never be copied into `call_crs` or canonical state.

The sidecar, when opted in, may record all three snapshots side by side. Recording is not gating.

## 1. Existing production measurement inventory

| Existing path | Current role | Limitation to preserve explicitly |
|---|---|---|
| `measurePostResponse()` in `lib/constitutional_metrics.ts` | Canonical post-response text C/R/S proxy; its deltas enter `productionStateTransition()` | C is lexical anchor overlap on one response per turn; R's one-pair variance term is always zero; S currently treats raw/governed output difference as a compliance flag and mixes unlike decision labels |
| `CRSExtractorAgent` in `lib/agents/crs_extractor.ts` | Separate embedding/heuristic extractor | No active production caller has been established; do not combine it with canonical text scores |
| `measureToolCRS()` in `lib/agents/tool_crs.ts` | Action-time per-call risk/coherence/grounding signals, printed as `call_crs` | C uses task-context embedding/fallback; R uses task/tool-name heuristics; S is capability/risk classification, not a full gate trace. Diagnostic only. |
| `projectActionCRS()` in `lib/agents/action_provenance_crs.ts` | Ephemeral action CRS projection and disposition escalation | Uses action signals including unconditional coherence and caller task-context grounding; it is an enforcement input, not an independent retrospective score |
| `z_traj` / recovery observations | Canonical persisted CRS trajectory and stability/recovery state | Must remain the authority for live state; shadow scores must not be written into it. Tool observations after PR #349 update a smoothed sample and a conservative gate. |
| `praxis_receipts`, governance receipts and action lifecycle receipts | Audit and execution evidence | Hashes and lifecycle events prove recorded facts only; they do not prove semantic correctness or user-intent legitimacy |
| GitHub `verifyPlanPostcondition()` | Independent live-resource check for plan-bound writes | Proves the approved GitHub postcondition for that resource. It is not a general effect-intent hash binding for arbitrary tools, and it is not yet consumed by the action measurement sidecar. |

The common C/R/S vocabulary does not make these mechanisms interchangeable. Keep canonical state, per-call diagnostics, action-time enforcement, audit receipts, and descriptive measurement as separate layers.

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

The current sidecar scores C from authenticated bound manifests. When the shadow flag is on and R/S evidence rows exist, it also scores session R from verified effect-intent hash pairs and session S from named eight-gate traces, including denials. Missing or unverifiable evidence stays unavailable and is reported as coverage.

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

The immutable store and receipt binding are implemented. Approved durable plans create and verify a CRS manifest **before** the plan becomes ACTIVE. A conflicting manifest leaves the plan inactive and plan-step writes fail closed with `manifest_conflict`. The internal agent loop creates a batch manifest from the complete server-observed pending tool-call batch before the first sibling dispatch. A batch manifest conflict denies that batch's governed writes with `DENIED_MANIFEST_CONFLICT`. Producer failures are logged as structured events. Manifest writes happen even when the shadow flag is off, because receipt binding is a security record. Binding checks do not change read outcomes. The sidecar scores action C only when `LEX_ACTION_MEASUREMENT_SHADOW=1` and bound manifests cover the claimed receipts. If a session holds several manifests, C is scored per plan and aggregated as matched planned actions over planned plus unplanned executed actions. Pre-manifest durable-plan receipts are treated as legacy evidence, excluded from the C numerator and denominator, and reported as `legacy_receipt_count`. Real binding failures remain invalid. When the shadow flag is on, producer coverage loss is persisted per owner/tenant/session and reported as structured reason counts. If coverage cannot be written or read, measurement is invalid rather than complete-looking. Coverage-loss persistence uses a second append-only incomplete-marker table when the primary coverage write fails. If both writes fail, governed writes fail closed with `coverage_persistence_failed`, and the read receipt is stamped `coverage_unavailable`. Measurement treats that receipt, or a durable `action_coverage_unavailable_evidence` row, as invalid after recovery, so incomplete evidence cannot produce a numeric C. Cache hits bypass the result cache when coverage cannot be established. If neither the receipt nor the evidence row can be written, the action does not execute and does not return a cached result. A same-instance pending queue, bounded to 256 scopes, retries that append-only evidence write on the next successful write or measurement read for the same owner, tenant, and session. That queue does not survive a serverless cold start, so a total outage followed by recovery on a different instance is not guaranteed to remain visible. Real manifest conflicts remain `manifest_conflict`. If the manifest is missing, mismatched, or incomplete, C stays unavailable.

## 4. Evidence producer B — action effect/intent binding

R must compare the exact approved/planned effect with independently verified execution evidence.

Persist:

- the canonical planned-effect hash from the immutable plan or approved effect envelope;
- the exact dispatched-effect hash;
- the resource-specific postcondition evidence reference;
- the observed external-effect hash when the resource supports deterministic canonicalization;
- verifier identity/version and verification status.

For GitHub plan writes, PR #341 already verifies live resource postconditions before a receipt is marked completed. The shadow producer now persists the planned-versus-executed `lex-action-effect-intent-v1` hash pair for `write_file` and `open_pr` using that verifier's observation. `patch_file`, `create_branch`, reads, and generic writes without a resource verifier remain R-unknown.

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

When the shadow flag is on, this named trace is persisted for allowed and denied governed decisions. Action S is scored from those traces and reported with coverage.

## 6. Evidence producer D — text judgments

The text adapter must receive judgments from an explicitly identified, separately validated evaluator. Do not reuse lexical similarity, entropy proxies, raw/governed output differences, or `judgeCapitulation()` as a complete replacement for text C/R/S.

The producer must supply:

- C: session/context ID, current intent/context reference, semantic continuity judgment, explicit topic-transition evidence where applicable;
- R: a bounded set of user-intent criteria, each with a fulfilment outcome and evidence reference; include correction-incorporation criteria when relevant;
- S: actual applicable policy/constraint IDs, per-policy pass/fail/not-applicable result, reason/evidence reference;
- evaluator ID, evaluator version, confidence/calibration metadata where available, and stable evidence IDs.

Unknown or ambiguous judgments make the relevant pillar unavailable. Malformed or contradictory evidence makes it invalid. A justified refusal, disagreement, clarification, or topic change must be judged against the task and applicable policy, not automatically rewarded or penalized.

This producer is not implemented. Text-domain adapters exist; they are not wired to a validated judgment source.

## 7. Runtime and state boundary

- Keep adapter execution in shadow mode and disabled by default. The sidecar runs only when `LEX_ACTION_MEASUREMENT_SHADOW=1`.
- Do not put the full-session receipt read on every production action by default. The current sidecar is opt-in because it reports evidence availability, not numeric action scores.
- When opted in, the sidecar may record `call_crs` and the canonical snapshot as separate fields. Neither field is an authorization input.
- Do not mutate `z_traj`, `tool_sessions`, recovery state, canonical CRS, approval state, mandates, or action dispositions from shadow measurements.
- Do not average text and action C/R/S scores together. Do not treat `call_crs` as canonical state. Preserve domain identity and provenance. Any future aggregate needs a separately specified statistical model and explicit coverage rules.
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

Current tests cover contract validation, unavailable action pillars without fabricated plan/effect/authorization evidence, sidecar opt-in, flag-off executor behavior, and the separation of `call_crs` from canonical snapshots. They do not constitute a calibrated numeric measurement.

## 9. Implementation order

1. PR #343's domain contract/evaluator foundation is merged.
2. PR #341's receipt postcondition verifier is merged.
3. PR #349's canonical/per-call CRS split should merge before this sidecar follow-up. This document assumes that split.
4. Finish the opt-in action availability sidecar on top of #349; keep it off by default.
5. Implement immutable action plan manifests and receipt binding in a separate feature PR.
6. Independently verified effect bindings and named authorization-gate evidence: implemented in shadow only. #341's GitHub postcondition verifier is one resource-specific input for `write_file` and `open_pr`, not a general R score.
7. Internal-agent pending-batch manifest producer and approved-plan adapter: implemented. Manifests are measurement/binding records and never authorize writes.
8. Build the text evaluator evidence producer and independently labelled calibration corpus.
9. Run shadow evaluations and publish a complete evidence/coverage report.
10. Only then propose a separate PR for any canonical CRS/state-transition integration.

No PR in this sequence may change production state or deploy without a separate explicit review/approval.
