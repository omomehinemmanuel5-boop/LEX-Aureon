# Authenticated action receipts — design v1

## Status

Draft implementation is split across two unmerged pull requests:

- **PR #340** integrates the owner/tenant/session-scoped event store, sequence allocation, lineage validation, executor lifecycle events, and database-enforced append-only protections.
- **PR #341** connects resource-specific post-action verification to receipt completion and prevents plan authorization alone from advancing a trajectory.

Both PRs remain draft and unmerged. The `main` branch and production configuration have not been changed.

Validation snapshot for PR #340 code head `87163047f028a2d62df7cfc4f2cfbac5af4e9022`:
- Exact-head CI run [#51563906060](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/runs/51563906060) passed lint, typecheck, full tests, synthetic governance execution, durable local libSQL receipt integration, security invariants, Python SDK tests, mathematical invariants, coverage, dependency audit, production build, and container build.
- Auto Review run [#51563906033](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/runs/51563906033) passed test, build, and secret-scan jobs.
- The receipt lineage now distinguishes `not_dispatched`, `started`, `completed`, and `incomplete` action provenance. Only a completed action with a durable receipt can be a receipt parent. An undispatched action is excluded while its completed ancestors remain traversable.
- The parent and child three-arm scripted evaluations [#51563906013](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/runs/51563906013) and [#51563787349](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/runs/51563787349) are still running. The harness uses fixed susceptible traces and no model; it is not official AgentDojo or an independent audit.
- The paired 100-scenario comparison [#51552408995](https://github.com/omomehinemmanuel5-boop/LEX-Aureon/actions/runs/51552408995) is still running against the earlier candidate SHA `59463440`, before the latest lineage and timeout hardening. It is preliminary, not an exact-head comparison of the current branch.

The schema migration preserves legacy counters and rows without inventing owner identity or provenance. Legacy rows remain NULL-scoped historical data. The sequence primary-key rebuild is transactional. The event stream rejects direct `UPDATE` and `DELETE` operations through database triggers.

The schema migration preserves legacy counters and rows without inventing owner identity or provenance. Legacy rows remain NULL-scoped historical data. The sequence primary-key rebuild is transactional. The event stream rejects direct `UPDATE` and `DELETE` operations through database triggers.

No production rollout is authorized by these validation results.

## Problem

The action evaluator requires a trustworthy execution sequence and causal
lineage. The current executor constructs a server-owned provenance DAG in
`AsyncLocalStorage`, but the durable `tool_receipts` table stores only the
tool name, argument hash, decision, CRS snapshot, timestamps, and a global
provenance hash chain. It does not durably bind the DAG edges or a per-session
action sequence to each receipt.

The existing global provenance hash chain is useful for audit integrity, but
its insertion order is not a safe substitute for per-session causal order.
Timestamps and SQLite row IDs are also not authoritative dependency evidence.

## Goals

1. Persist a unique, monotonically increasing sequence for each action lifecycle
event within its authenticated session.
2. Bind each lifecycle event to the exact canonical governed-action SHA-256 hash.
3. Persist direct parent action IDs and a canonical provenance-graph digest,
   without persisting raw prompts, tool arguments,
   secrets, approval tokens, or untrusted payloads.
4. Allocate sequence and insert each lifecycle event atomically in one libSQL
   write transaction.
5. Preserve the existing receipt ID, tenant/actor/session authorization
   bindings, approval and mandate gates, and global provenance hash chain.
6. Make legacy governance receipts explicitly distinguishable from new
   sequence-bound action events; never backfill fabricated order or lineage.
7. Provide deterministic verification that detects duplicate sequence
   numbers, missing parents, cross-session references, cycles, hash mismatch,
   and parent-after-child ordering.
8. Fail closed for action trajectory measurement when the new event evidence is
   absent, malformed, incomplete, or inconsistent.

## Non-goals

- Replacing the current action provenance DAG or taint propagation.
- Changing CRS weights, M=min(C,R,S), the 0.05 floor, recovery thresholds,
  or any state transition.
- Replacing capability, identity, tenant, session, mandate, approval,
  ratification, or policy enforcement.
- Treating receipt sequence as proof that an action was authorized or
  successfully completed.
- Treating a model plan as an executed action.
- Treating a denied or pending action as a completed effect.
- Reconstructing historical order from timestamps, row IDs, or the global
  provenance hash chain.

## Proposed append-only event model

The current executor writes several governance receipts around one tool call:
an action-CRS decision receipt before dispatch, and in some paths an execution
permit-consumption receipt before handler dispatch. Other receipts record
denials, recovery observations, or post-action state. Therefore, adding one
sequence column directly to `tool_receipts` would conflate governance audit
events with one logical action trajectory and could count a single action more
than once.

Keep `tool_receipts` as the existing governance audit stream. Add a separate
append-only `action_receipt_events` stream for the lifecycle of one governed
tool action.

Proposed event fields:

- `event_id TEXT PRIMARY KEY`: unique event identity.
- `owner_id TEXT NOT NULL`, `tenant_id TEXT NOT NULL`, and
  `session_id TEXT NOT NULL`: authenticated owner/tenant/session scope.
- `actor_id TEXT NOT NULL`: authenticated principal that invoked this action.
- `action_id TEXT NOT NULL`: stable server-generated identity for one
  governed action attempt.
- `event_sequence INTEGER NOT NULL`: strictly increasing per-session event
  sequence, unique with `session_id`.
- `event_type TEXT NOT NULL`: a closed vocabulary such as
  `admitted`, `denied`, `deferred`, `started`, `completed`, `failed`, or `unverified`.
- `action_hash TEXT NOT NULL`: SHA-256 of the exact canonical governed action.
- `parent_action_ids TEXT NOT NULL`: canonical JSON array of direct causal
  parent action IDs, not raw provenance source IDs.
- `provenance_graph_hash TEXT NOT NULL`: SHA-256 of the canonical
  server-owned provenance graph representation used for the event. Every
  lifecycle event for one action must retain the same graph digest.
- `decision_receipt_id TEXT`: reference to the corresponding existing
  governance receipt when one exists.
- `created_at TEXT NOT NULL`: informational timestamp; never used as order.

Database triggers reject direct `UPDATE` and `DELETE` operations on
`action_receipt_events`; event history is append-only at the storage boundary,
not merely by convention in the application API.

A dedicated `action_receipt_sequences` table holds one counter per
owner/tenant/session tuple. That tuple is the primary key and the counter is
updated only inside the same write transaction that inserts the event. Unique
constraints bind sequence and action lifecycle identity within the same scope.

Do not store raw action arguments, raw prompts, secrets, approval tokens, or
untrusted payloads. Parent action IDs must be server-generated opaque
identifiers and must not contain user data.

## Atomic event-write protocol

For each action lifecycle event, within one libSQL write transaction:

1. Validate the authenticated session and server-owned event metadata.
   Never accept sequence, action ID, parent IDs, or hashes from model output,
   MCP arguments, task context, or caller-controlled JSON.
2. Initialize the per-session counter row if absent.
3. Increment and read the counter under the write transaction.
4. Insert one immutable event with the allocated sequence.
5. Link the event to the existing governance decision receipt where applicable.
6. Commit. On any error, roll back both sequence allocation and event insert.

The production path must require transaction support. A test-double
compatibility path must not be reachable from a real production client.

### Executor integration seam audit

The current executor has two distinct points that must not be conflated:

- `recordExecutorActionProvenance()` is called while action-CRS evidence is
  being assembled, before the final approval/permit checks and handler dispatch.
  It is therefore a provenance-graph mutation point, **not** proof that the
  action was admitted or started.
- The actual handler call occurs inside `invokeHandler()`, after the
  single-use execution permit is consumed and audited where a permit is
  required. The existing `verifyToolResult()` call is currently performed
  after the handler/cache result returns to the outer executor.

Lifecycle hooks must therefore be placed at the real handler boundary, not at
the earlier provenance-node insertion. A `completed` event must be written
only after the post-handler verifier has returned a successful verification
status. If the verifier reports unknown, failed, or unavailable, the action
must not enter `completedActionIds`. Cached read results must not be recorded
as fresh handler executions. This placement also avoids treating a denied
pre-dispatch provenance node as an executed action.

Emit an `admitted` event only after all admission gates have passed and before
handler dispatch. Emit `denied` or `deferred` for terminal non-admission
outcomes if the event stream is intended to audit those attempts; these event
types must never be interpreted as executed effects. Emit `started` immediately
before invoking the handler and exactly one terminal event after the handler
returns: `completed` only for independently verified effects, `unverified`
when the handler returns without resource-specific verification, or `failed`
when the handler throws. An `unverified` action is terminal but never a
completed parent for delegated lineage. If a process crashes between events, the action remains explicitly incomplete;
never infer completion from the absence of a failure event.

## Causal lineage rules

- A direct parent must already have a durable `completed` action event in the same owner/tenant/session scope.
- Parent references must resolve to earlier per-session sequence values, and the parent completion event must precede the child's start/admission event.
- Duplicate parent IDs are invalid.
- Missing parents, cross-owner/tenant/session parents, cycles, or parent
  sequences greater than or equal to the child's sequence invalidate the evidence.
- A plan/root that is not itself an executed action receipt is a provenance
  anchor, not an action parent. Collapse only completed tool-output ancestry
  to the corresponding completed parent action IDs; do not treat model plans
  or raw tool-output nodes as completed effects.
- Tool output nodes must link in the server-owned in-memory DAG to the action
  that produced them. A subsequent model plan may depend on those outputs;
  derive its action-parent set from completed ancestor actions and persist that
  set on the next action event. Never retroactively rewrite prior events.
- The canonical graph digest must include node type, trust classification,
  action hash where applicable, and normalized parent edges. It must exclude
  secrets and raw content.

## Execution semantics

A receipt records a governed attempt and its decision. It must distinguish:
- denied/deferred/pending attempts;
- admitted actions;
- handler execution start;
- verified completion, unverified outcome, or handler failure.

A sequence number alone must not imply successful execution. Completion is
represented only by a later append-only `completed` event tied to the same
action ID and action hash, after the handler result and post-action verifier
are available. Never overwrite an earlier denial into an allow or a pending
action into a completed effect.

## Verification and tests

Required tests before production use:

1. Concurrent writes in one session receive unique monotonic sequences.
2. Writes in separate sessions do not share sequence counters.
3. A failed receipt insert rolls back sequence allocation.
4. A duplicate receipt ID cannot consume a sequence permanently.
5. Parent references resolve only within the same session.
6. Missing, duplicate, cyclic, or forward parent edges fail closed.
7. Hashes are deterministic under object-key ordering and reject changed
   action arguments.
8. Approval metadata is excluded only where the existing canonical action
   hash contract explicitly excludes it; business arguments remain significant.
9. Legacy receipts remain readable but yield unavailable action trajectory
   evidence.
10. Receipt sequence cannot grant authority or alter executor disposition.
11. Denied, deferred, approval-pending, failed, completed, and unverified outcomes remain
    distinguishable.
12. Owner/tenant/session isolation tests prove that no caller can attach
    another owner's, tenant's, or session's receipt as a parent.

## Rollout

1. Add the event and per-session sequence tables, unique constraints, and
   transaction-safe sequence allocation.
2. Add server-only receipt metadata plumbing from the executor.
3. Add the server-only lifecycle writer, scoped durable reader, verifier, and
   unit/integration tests.
4. Run shadow verification only; do not feed it into live action CRS or state
   transitions.
5. Report coverage, legacy/unavailable rates, invalid lineage, duplicate
   sequence rates, cross-session rejection rates, and completion-verification
   coverage.
6. Propose a separate integration change only after evidence quality is
   demonstrated.

## Acceptance criteria

The implementation is ready for review only when sequence allocation and
receipt insertion are atomic, parent lineage is authenticated and session
scoped, malformed evidence fails closed, legacy evidence remains unavailable,
all authorization invariants remain unchanged, and CI covers concurrency,
rollback, replay, lineage, hash integrity, and tenant isolation.
