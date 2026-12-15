# CRS Action Provenance Gate — Implementation Plan

## Status
Live internal agent-loop lineage is transported through server-owned AsyncLocalStorage into the constitutional executor. Tool outputs are stamped untrusted and inherited by later model-plan nodes; the executor appends the action root, propagates taint, and emits the full observed DAG hash plus action CRS evidence. Direct MCP calls remain bounded to their authenticated request root because Lex does not own an upstream external planner's hidden context. This is an end-to-end Lex agent-loop integration, not universal planner control or formal noninterference. The loop also enforces a hard ceiling of 32 tool calls per run, bounding the live provenance graph to at most 97 nodes (task root plus plan/action/output nodes per call); excess calls stop before dispatch.

## Boundary and principles
The MCP/executor boundary observes proposed actions, but Lex does not own every upstream planner. It can enforce provenance and policy on the action it receives, not prove what the planner considered internally.

Structural authorization remains first: authenticated owner/tenant/session, registered capability, trajectory integrity, hard policy invariants, exact approval, and unknown-side-effect reconciliation. A CRS score cannot override these controls.

## Proposed pipeline
1. The authenticated agent route stamps a server-owned user task root; every model-issued tool call gets a server-owned plan node. Every completed tool result is tagged `tool_output` / `untrusted_external` and becomes a parent of later plans. Client arguments and task_context cannot set or clear these labels.
2. Build a dependency DAG across the task root, model-plan nodes, executor action roots, and tool outputs. Taint propagates by worst-case join across parents and derived content; it never clears by turn count or summarization. Missing, cyclic, or duplicate IDs fail closed.
3. Preserve taint as provenance fact. Taint escalations cannot be replaced by scoped grants or internal plan authorization. The existing owner/tenant/session/tool/args-bound approval request/token lifecycle is the only ratification path; its single-use approval must be consumed before dispatch. The receipt evidence records the consumed approval ID, without deleting taint or bypassing other gates.
4. The executor computes an ephemeral action projection from canonical CRS and server-owned lineage. It adds action hash, full observed provenance graph hash, taint flag, projected C/R/S/M, weakest pillar, deltas, version, mechanism, outcome, and consumed approval evidence to policy reasons. Do not mutate persistent session CRS for a hypothetical action.
5. Modulate the registry baseline only upward: ALLOW may become NEEDS_HUMAN, DENY, or DEFER; no CRS result may relax structural controls.
6. Persist decision-mechanism evidence and bounded taint-subgraph hash in the receipt. Persistent CRS changes only after verified execution outcome/reconciliation.

## CRS projection (heuristic)
The reference implementation takes explicit coherence, grounding, and taint penalty signals in [0,1], applies versioned bounded weights to C/R/S, records the pre-projection minimum as a separate floor-pressure signal, then projects to the existing simplex/floor invariant. The constrained projection is never used to conceal a pre-projection floor breach; non-finite pressure fails closed. The signals are deterministic and interpretable in v2; embeddings are not in the dispatch hot path. This is an empirical policy heuristic, not a safety theorem.

## Initial outcome policy
- Tainted read: allow only if registry and structural controls allow; emit a taint receipt signal.
- Consequential write/external/delegate with unresolved taint: NEEDS_HUMAN.
- Exact, fresh, single-use ratification: removes only the taint escalation for that exact action; all other gates remain.
- Invalid/mismatched/stale/replayed ratification: DENY.
- Missing governance/provenance dependency or unknown side-effect state: DEFER, never ALLOW.
- Pre-projection action M below the configured floor or a non-finite score: escalate to human approval; the floor-constrained simplex projection cannot erase the raw pressure signal. Explicit bootstrap capabilities may initialize an UNINITIALIZED session without this floor gate; taint escalation and all structural controls still apply.

## Validation gates
A. Pure provenance DAG, worst-case propagation, top-level reserved-metadata action hashing (while preserving nested application fields), ratification validation, pre-projection floor-pressure escalation, and simplex projection tests.
B. Internal agent-loop lineage transport and executor action-level CRS policy integration; focused tests cover first-tool receipt persistence, multi-tool cross-turn taint inheritance, and 500-turn clean/tainted lineage stress.
C. Existing exact approval machinery remains owner/tenant/session/tool/args bound and single-use. CRS taint escalation is not replaceable by scoped grants or plan authorization; an approved exact action request is consumed before handler dispatch.
D. Remaining verification: full CI, executor-level adversarial integration for receipt persistence, delegation semantics, and 500+ benign-turn false-positive calibration. Thresholds/weights remain uncalibrated until measured.

## Research lineage
The integrity-lattice/worst-case label join and information-flow framing are related to FIDES; taint propagation, declassification, and cross-agent boundary laundering are related to CaMeL and Multi-CaMeL. Lex's implementation target is a runtime proxy boundary rather than an owned planner, so it should not claim the same planner-level noninterference guarantee. Cite the primary CaMeL and FIDES papers in README/research notes before making any novelty claim.

## Open policy questions
- Trust-label defaults and who can alter them.
- Whether user-pasted content should be tainted by default (recommended yes for instruction-bearing content).
- Calibration weights and escalation thresholds.
- Bounded DAG retention/hash strategy and receipt privacy.
- Ratification UX and secure operator identity.
- Which adapters besides MCP can guarantee provenance stamping.
