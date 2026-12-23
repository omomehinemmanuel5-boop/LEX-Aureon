# Authenticated action receipts — design v1

## Status

Design proposal for a separate implementation PR. This work is intentionally
isolated from CRS evaluator PR #337. It does not change live CRS scores,
authorization, approval, mandate, ratification, recovery, or state transitions.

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

1. Persist a unique, monotonically increasing sequence for each governed
   action receipt within its authenticated session.
2. Bind each receipt to the exact canonical governed-action SHA-256 hash.
3. Persist the action's direct parent source identifiers and a canonical
   provenance-graph digest, without persisting raw prompts, tool arguments,
   secrets, approval tokens, or untrusted payloads.
4. Allocate sequence and insert the receipt atomically in one libSQL write
   transaction.
5. Preserve the existing receipt ID, tenant/actor/session authorization
   bindings, approval and mandate gates, and global provenance hash chain.
6. Make legacy receipts explicitly distinguishable from new sequence-bound
   receipts; never backfill fabricated order or lineage.
7. Provide deterministic verification that detects duplicate sequence
   numbers, missing parents, cross-session references, cycles, hash mismatch,
   and parent-after-child ordering.
8. Fail closed for action trajectory measurement when the new evidence is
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

## Proposed receipt fields

Add nullable fields to `tool_receipts` so historical rows remain valid:

- `action_sequence INTEGER`: per-session sequence assigned transactionally.
- `action_hash TEXT`: SHA-256 of the exact canonical governed action.
- `action_parent_ids TEXT`: canonical JSON array of direct parent source IDs.
- `provenance_graph_hash TEXT`: SHA-256 of the canonical server-owned graph
  representation used for this receipt.
- `action_receipt_version TEXT`: explicit schema/encoding version.

Do not store raw action arguments or raw provenance node content. Parent IDs
must be server-generated opaque identifiers and must not contain user data.

A dedicated `action_receipt_sequences` table should hold one counter per
session. The session ID is the primary key and the counter is updated only
inside the same write transaction that inserts the corresponding receipt.

## Atomic write protocol

Within one libSQL write transaction:

1. Validate the authenticated session and the receipt metadata supplied by
   the server-side executor. Never accept sequence or parent IDs from a model,
   MCP arguments, task context, or caller-controlled JSON.
2. Initialize the per-session counter row if absent.
3. Increment and read the counter under the write transaction.
4. Insert the governance receipt with the allocated sequence and action
   metadata.
5. Append the existing global provenance-chain hash as part of the same
   transaction.
6. Commit. On any error, roll back both sequence allocation and receipt write.

The production path must require transaction support. A test-double
compatibility path must not be reachable from a real production client.

## Causal lineage rules

- A direct parent must already have a durable receipt in the same session.
- Parent references must resolve to earlier per-session sequence values.
- Duplicate parent IDs are invalid.
- Missing parents, cross-session parents, cycles, or parent sequences greater
  than or equal to the child's sequence invalidate the evidence.
- A plan/root that is not itself an executed action receipt must be represented
  as an explicit non-action provenance anchor, not silently treated as a
  completed tool effect.
- Tool output nodes must link to the receipt for the tool action that produced
  them. A subsequent model plan may depend on those outputs, but must not
  retroactively rewrite prior receipt lineage.
- The canonical graph digest must include node type, trust classification,
  action hash where applicable, and normalized parent edges. It must exclude
  secrets and raw content.

## Execution semantics

A receipt records a governed attempt and its decision. It must distinguish:
- denied/deferred/pending attempts;
- admitted actions;
- handler execution start;
- verified completion or failure.

A sequence number alone must not imply successful execution. If completion
verification is not part of the same durable receipt write, use explicit
nullable status fields and a later append-only completion event tied to the
same receipt ID and action hash. Never overwrite an earlier denial into an
allow or a pending action into a completed effect.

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
11. Denied, deferred, approval-pending, failed, and completed outcomes remain
    distinguishable.
12. Tenant/session isolation tests prove that no caller can attach another
    tenant's or session's receipt as a parent.

## Rollout

1. Add nullable schema fields and transaction-safe sequence allocation.
2. Add server-only receipt metadata plumbing from the executor.
3. Add a read-only verifier and unit/integration tests.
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
