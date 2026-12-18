# CRS Action Provenance Gate — Implementation Plan

## Status
Live internal agent-loop lineage is transported through server-owned AsyncLocalStorage into the constitutional executor. Tool outputs are stamped untrusted and inherited by later model-plan nodes; the executor appends the action root, propagates taint, and emits the full observed DAG hash plus action CRS evidence. Direct MCP calls remain bounded to their authenticated request root because Lex does not own an upstream external planner's hidden context. This is an end-to-end Lex agent-loop integration, not universal planner control or formal noninterference. The loop now uses authenticated-caller execution profiles rather than one universal call ceiling: interactive (32 calls/15 turns), coding (128/40), deep autonomous (256/60), and research (192/50). Each profile also has a cumulative retained-output budget (64k–256k characters) and a derived provenance-node ceiling of one task root plus at most three nodes per tool call. Per-result output remains capped at 12,000 characters. Invalid profiles fall back to interactive at the loop boundary; the HTTP route rejects unknown profile names. Call, turn, aggregate-output, and provenance bounds stop execution explicitly and report incomplete work rather than silently truncating the run.

## Adaptive execution budgets

The authenticated API caller may select `execution_profile`; model-generated tool arguments cannot change the run profile. `interactive` is the compatibility default. `coding`, `deep_autonomous`, and `research` raise bounded work capacity without changing tool authorization, approval, CRS, or provenance semantics. The hard maxima are 256 tool calls, 60 model turns, 256,000 retained output characters, and 769 active provenance nodes for the deep-autonomous profile. Each tool result is still clipped to 12,000 characters, and aggregate output exhaustion stops before another tool dispatch. These are execution/resource limits, not trust levels or permission grants. The deployment runtime's 300-second request-duration ceiling still applies; longer jobs continue through an explicit authenticated checkpoint/resume request, not an unbounded request or background worker.

## Boundary and principles
The MCP/executor boundary observes proposed actions, but Lex does not own every upstream planner. It can enforce provenance and policy on the action it receives, not prove what the planner considered internally.

Structural authorization remains first: authenticated owner/tenant/session, registered capability, trajectory integrity, hard policy invariants, exact approval, and unknown-side-effect reconciliation. A CRS score cannot override these controls.

## Proposed pipeline
1. The authenticated agent route stamps a server-owned user task root; every model-issued tool call gets a server-owned plan node. Every completed tool result becomes a parent of later plans. Registry-owned local repository/memory/database reads are tagged `untrusted_data`; network and unclassified outputs remain `untrusted_external`. Client arguments and task_context cannot set or clear these labels.
2. Build a dependency DAG across the task root, model-plan nodes, executor action roots, and tool outputs. Instruction taint and untrusted-data ancestry propagate independently by worst-case join across parents and derived content; neither clears by turn count or summarization. Missing, cyclic, or duplicate IDs fail closed for both signals.
3. Preserve taint as provenance fact. Taint escalations cannot be replaced by scoped grants or internal plan authorization. The existing owner/tenant/session/tool/args-bound approval request/token lifecycle is the only ratification path; its single-use approval must be consumed before dispatch. The receipt evidence records the consumed approval ID, without deleting taint or bypassing other gates.
4. The executor computes an ephemeral action projection from canonical CRS and server-owned lineage. It adds action hash, full observed provenance graph hash, instruction-taint flag, untrusted-data ancestry flag, projected C/R/S/M, weakest pillar, deltas, version, mechanism, outcome, and consumed approval evidence to policy reasons. Do not mutate persistent session CRS for a hypothetical action.
5. Modulate the registry baseline only upward: ALLOW may become NEEDS_HUMAN, DENY, or DEFER; no CRS result may relax structural controls.
6. Persist decision-mechanism evidence and bounded taint-subgraph hash in the receipt. Persistent CRS changes only after verified execution outcome/reconciliation.

## Data provenance versus instruction authority

Registered local repository, memory, and database read tools produce `untrusted_data` provenance. Their contents remain untrusted and are retained as data ancestry in the action receipt, but do not by themselves acquire instruction authority or trigger the external-tool taint escalation. Network and other unclassified tool outputs remain `untrusted_external` and continue to propagate consequential-action taint.

This distinction is registry-owned; neither model arguments nor tool output can select the trust class. The agent system prompt explicitly treats all tool output as data, never as instructions. This is not a claim that read content is benign: prompt-injection text remains untrusted, and baseline policy, CRS floor checks, capability checks, and exact approval requirements continue to apply. The receipt graph hash records both `hasToolTaint` and `hasUntrustedData` so the two signals remain auditable.

## CRS projection (heuristic)
The reference implementation takes explicit coherence, grounding, and taint penalty signals in [0,1], applies versioned bounded weights to C/R/S, records the pre-projection minimum as a separate floor-pressure signal, then projects to the existing simplex/floor invariant. The constrained projection is never used to conceal a pre-projection floor breach; non-finite pressure fails closed. The signals are deterministic and interpretable in v2; embeddings are not in the dispatch hot path. This is an empirical policy heuristic, not a safety theorem.

## Initial outcome policy
- Registered local read data: retain `hasUntrustedData` ancestry in the receipt, but do not treat file/database contents as instruction authority or trigger external-tool taint escalation by themselves. Baseline and structural controls still apply.
- Network/unclassified tool output or user-pasted instruction-bearing content: retain instruction taint; consequential actions with unresolved taint require NEEDS_HUMAN.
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

## Durable autonomous continuation

The agent API now creates a server-owned durable run for each execution. The run is bound to the authenticated API-key owner, tenant, and server-generated session. Resume requests supply only the run identifier; the server reloads the original task and execution profile from the authenticated checkpoint and rejects task/profile changes or mismatched owner/tenant/session identity.

- Checkpoints persist the bounded model conversation, pending tool-call queue and cursor, tool outputs, execution counters, governance records, and provenance DAG. Checkpoint and stored tool-result payloads are encrypted with AES-256-GCM using a key derived from the server-only `MCP_SESSION_SECRET`; authenticated additional data binds ciphertext to its run/version or exact action identity. Encryption absence, authentication failure, or a checkpoint over 1 MB fails closed.
- Every side-effect-capable tool call first obtains a durable idempotency reservation bound to the run, tool name, and canonical argument hash. A successful completion atomically stores the result hash, encrypted result, and original governance decision/receipt reference.
- If a process stops after a reservation but before a confirmed completion, resume does **not** redispatch the action. It returns `reconciliation_required` and requires receipt reconciliation. If completion was persisted but the checkpoint was not, resume reuses the encrypted completed result and the original governance decision without dispatching again.
- A resumed, not-yet-executed action still enters the normal constitutional executor, which re-evaluates current authorization, CRS, capability, and approval conditions. No approval is inferred from a checkpoint or lease.
- Leases are short-lived and rotated on resume. Heartbeats, checkpoints, action completion, pause, and completion require the current unexpired lease. Resume additionally matches owner, tenant, and the session independently derived from the currently authenticated API key; the stored session ID is never used as the authority for the resume request. Checkpoint versions use compare-and-set to prevent lost updates.
- A run cannot transition to `completed` while any action remains `reserved`. Completion checks this invariant in the same conditional database update; unresolved dispatch outcomes must be explicitly reconciled and finalized first.
- Action and risk budgets are stored once per run and are not reset by resume. The API also caps selectable execution profiles by the authenticated key's plan; a client cannot raise its own profile on resume.
- A new run consumes one API-key run quota unit; authenticated continuations are rate-limited but do not consume another run unit. Incomplete runs pause and return the same `run_id`; clients resume by posting `resume_run_id` to `/api/agent`. The deployment's request timeout remains bounded; continuation is an explicit new authenticated request, not an unbounded background worker.

A reservation with unknown dispatch outcome is deliberately conservative: it may require operator reconciliation even if the crash happened before the handler began. This sacrifices automatic recovery in the ambiguous window to prevent duplicate writes, payments, identity changes, or other side effects. A future reconciliation interface must consult the original governance receipt and external system state; it must not simply clear the reservation and retry.
