# Immutable action plan manifest store v1

## Scope

This change adds the first persistence primitive for the CRS action evidence-producer sequence. It does **not** yet bind action lifecycle receipts to a manifest, create manifests from the internal agent tool-call batch, or emit numeric action C/R/S measurements.

## Stored evidence

Each manifest is immutable and scoped by the authenticated tuple: owner ID, tenant ID, session ID and plan ID.

The versioned payload records its source, creation time, ordered action list, canonical tool identity, SHA-256 argument/effect digests, parent action IDs and a stable evidence ID per planned action. Raw arguments, prompts, credentials, approval tokens and tool outputs are not stored.

The canonical JSON representation is hashed with SHA-256. Reads re-canonicalize the payload and verify its hash, scope, plan identity, source and creation metadata. Exact retries are idempotent; reusing a plan ID with different content fails with a conflict.

## Integrity rules

- Plan and action IDs are bounded non-empty identifiers.
- The manifest contains between 1 and 256 actions.
- Action IDs and evidence IDs are unique within the manifest.
- Argument hashes and optional effect hashes must be SHA-256 digests.
- Parent IDs must be unique, canonical, refer to actions in the same manifest and precede their children in the declared order.
- Database triggers reject UPDATE and DELETE, making the record append-only at the storage boundary.
- Every read is constrained to owner, tenant, session and plan ID.

## Deliberate boundary

This is a storage primitive only. It does not authorize, approve, dispatch, or verify any action. It does not write z_traj, recovery state, canonical CRS, approval state, or action dispositions. No existing receipt is upgraded or retroactively assigned a plan.

## Next implementation gate

The next slice must bind each lifecycle receipt to the exact manifest hash and planned action ID. The internal agent loop must create the manifest from the complete server-observed pending tool-call batch **before the first sibling dispatch**. Receipt lineage must then validate that binding before an action trajectory is supplied to the action evaluator. Until those changes and their isolated-libSQL tests are complete, action C remains unavailable from this store alone.
