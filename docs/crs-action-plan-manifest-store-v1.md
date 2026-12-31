# Immutable action plan manifest store v1

## Scope

This store is the single immutable action-plan manifest primitive. It consolidates draft PR #347 with the later `fix/crs-action-manifest-integration` store: scoped SHA-256 commitments, sparse-array rejection, and the original tests/docs. Receipts produced under a plan now record the manifest hash and planned action/step id. Approved durable plans and the internal agent loop now create manifests automatically through `lib/agents/action_plan_manifest_producer.ts`.

## Stored evidence

Each manifest is immutable and scoped by the authenticated tuple: owner ID, tenant ID, session ID and plan ID.

The versioned payload records its source, creation time, ordered action list, canonical tool identity, optional resource target, SHA-256 argument/effect digests, parent action IDs and a stable evidence ID per planned action. Raw arguments, prompts, credentials, approval tokens and tool outputs are not stored.

The canonical JSON representation is hashed with SHA-256 together with the authenticated owner/tenant/session scope. Reads re-canonicalize the payload and verify its hash, scope, plan identity, source and creation metadata. Exact retries are idempotent; reusing a plan ID with different content fails with a conflict. An edit cannot mutate a stored row; a changed plan is a new hash.

## Integrity rules

- Plan and action IDs are bounded non-empty identifiers.
- The manifest contains between 1 and 256 actions.
- Action IDs and evidence IDs are unique within the manifest.
- Argument hashes and optional effect hashes must be SHA-256 digests.
- Parent IDs must be unique, canonical, refer to actions in the same manifest and precede their children in the declared order.
- Sparse arrays are rejected rather than silently canonicalized.
- Database triggers reject UPDATE and DELETE, making the record append-only at the storage boundary.
- Every read is constrained to owner, tenant, session and plan ID.

## Deliberate boundary

This store does not authorize, approve, or dispatch any action. It does not write z_traj, recovery state, canonical CRS, approval state, or action dispositions. No existing receipt is upgraded or retroactively assigned a plan.

## Receipt binding

Each governed action receipt produced under a plan records `plan_id`, `manifest_hash`, `plan_action_id`, tool name, target and arguments digest. Unplanned actions omit those fields and keep the previous receipt lifecycle.

`verifyActionReceiptPlanBinding()` fails closed when a receipt claims a binding and the manifest is missing, the stored hash no longer matches, the action is off-manifest, or tool/target/arguments digest disagree with the claimed step. The #341 GitHub postcondition path still verifies live resource state; when a CRS manifest exists for that plan it also requires this binding check before treating the write as verified.

The opt-in sidecar (`LEX_ACTION_MEASUREMENT_SHADOW=1`) may score action C from a complete bound manifest under the #343 contract. When R/S evidence rows exist, it may also score shadow R and S with coverage. Numeric scores are never written into canonical CRS or `z_traj`.

## Automatic producers

Approved durable plans write and verify a CRS manifest before `activatePlan` marks the plan ACTIVE. The internal agent loop writes a batch manifest from the complete pending tool-call batch before the first sibling dispatch. Exact retries are idempotent. A conflicting existing manifest fails closed: the plan does not become ACTIVE, plan-step writes are denied with `manifest_conflict`, and batch writes are denied with `DENIED_MANIFEST_CONFLICT`. Conflict detection uses those structured codes, never tool-result text. Approved reads in a conflicted batch still complete. A busy manifest store denies the plan-step write with `manifest_store_unavailable`. Producer failures are logged. SQLITE_BUSY is retried and never treated as success. These writes happen even when `LEX_ACTION_MEASUREMENT_SHADOW` is off, because receipt binding is independent of shadow scoring. Manifest presence never grants write authority. Binding checks do not change read outcomes.

## Next implementation gate

Action R and S still need independently verified effect-intent bindings and a named eight-gate authorization trace. Sessions without a stored manifest continue to leave action C unavailable.
