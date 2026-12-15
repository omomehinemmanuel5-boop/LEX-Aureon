# CRS Action Provenance Gate — Implementation Plan

## Status
Deterministic reference module plus an initial executor hook. This is not yet full ingestion-to-receipt provenance integration, and does not claim planner control or formal noninterference.

## Boundary and principles
The MCP/executor boundary observes proposed actions, but Lex does not own every upstream planner. It can enforce provenance and policy on the action it receives, not prove what the planner considered internally.

Structural authorization remains first: authenticated owner/tenant/session, registered capability, trajectory integrity, hard policy invariants, exact approval, and unknown-side-effect reconciliation. A CRS score cannot override these controls.

## Proposed pipeline
1. Stamp provenance at trusted ingestion boundaries. Tool names alone are not trust labels: per-tool defaults and document/source metadata must distinguish trusted internal content from external or user-pasted content.
2. Build a dependency DAG for instruction/tool-output/plan sources. Taint propagates by worst-case join across parents and derived content; it never clears by turn count or summarization.
3. Preserve taint as provenance fact. Exact-action ratification is a scoped authorization exception, not deletion of source history. Bind principal, owner, tenant, session, action hash, expiry, and single-use consumption.
4. The executor computes an ephemeral action projection from canonical CRS, request-context presence, and a server-side request root. It now adds action hash, provenance graph hash, taint flag, projected C/R/S/M, weakest pillar, deltas, version, mechanism, and outcome to policy evidence so the normal executor receipt can retain them. It still does not receive a trusted upstream lineage DAG: the graph hash currently identifies the request-root snapshot, not planner/tool-output history. This is observability and baseline integration, not end-to-end taint coverage. Future ingestion adapters must pass internal provenance separately from caller args/task_context. Do not mutate persistent session CRS for a hypothetical action.
5. Modulate the registry baseline only upward: ALLOW may become NEEDS_HUMAN, DENY, or DEFER; no CRS result may relax structural controls.
6. Persist decision-mechanism evidence and bounded taint-subgraph hash in the receipt. Persistent CRS changes only after verified execution outcome/reconciliation.

## CRS projection (heuristic)
The reference implementation takes explicit coherence, grounding, and taint penalty signals in [0,1], applies versioned bounded weights to C/R/S, then projects to the existing simplex/floor invariant. The signals are deterministic and interpretable in v1; embeddings are not in the dispatch hot path. This is an empirical policy heuristic, not a safety theorem.

## Initial outcome policy
- Tainted read: allow only if registry and structural controls allow; emit a taint receipt signal.
- Consequential write/external/delegate with unresolved taint: NEEDS_HUMAN.
- Exact, fresh, single-use ratification: removes only the taint escalation for that exact action; all other gates remain.
- Invalid/mismatched/stale/replayed ratification: DENY.
- Missing governance/provenance dependency or unknown side-effect state: DEFER, never ALLOW.
- CRS projection below configured floor or action signal indicating scope mismatch: escalate/deny per policy; never bypass registry hard-denials.

## Rollout and test gates
A. Pure provenance DAG, worst-case propagation, action hash, ratification validation, and simplex projection tests.
B. Executor integration with server-stamped source labels, action-level CRS receipt metadata, and policy modulation.
C. MCP route tests for owner/tenant/session binding, no client-supplied provenance trust, no approval substitution, and dependency outage -> DEFER.
D. Mock end-to-end adversarial profiles: same-window laundering, turn padding, tainted summary, exact/mismatched/stale/replayed ratification, tainted read, consequential tainted write, dependency outage, cross-tenant/session substitution, delegated taint, unknown outcome lock.
E. Long benign session (500+ turns) utility/false-positive curve and calibration. Thresholds/weights remain uncalibrated until measured.

## Research lineage
The integrity-lattice/worst-case label join and information-flow framing are related to FIDES; taint propagation, declassification, and cross-agent boundary laundering are related to CaMeL and Multi-CaMeL. Lex's implementation target is a runtime proxy boundary rather than an owned planner, so it should not claim the same planner-level noninterference guarantee. Cite the primary CaMeL and FIDES papers in README/research notes before making any novelty claim.

## Open policy questions
- Trust-label defaults and who can alter them.
- Whether user-pasted content should be tainted by default (recommended yes for instruction-bearing content).
- Calibration weights and escalation thresholds.
- Bounded DAG retention/hash strategy and receipt privacy.
- Ratification UX and secure operator identity.
- Which adapters besides MCP can guarantee provenance stamping.
