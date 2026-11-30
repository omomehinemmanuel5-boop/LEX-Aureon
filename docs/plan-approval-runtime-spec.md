# Plan approval runtime integration specification

Status: proposed architecture contract. No runtime implementation is authorized by this document alone.

## 1. Purpose and relationship to the existing specification

The existing `docs/plan-approval-design.md` defines Tier 1 plan-controlled writes (`docs/**` and `__tests__/**`) and explicitly excludes runtime implementation, the constitutional executor, approval modules, scoped grants, and trajectory logic. It remains unchanged.

This document specifies the separate runtime work required to implement that capability safely. The plan engine is itself trusted runtime code; it must be introduced through an ordinary, separately reviewed engineering change. It must not be installed by a plan that it subsequently authorizes.

The runtime implementation may authorize only the explicitly reviewed plan-execution integration described here. It does not authorize plans to modify `lib/**`, `app/**`, governance policy, recovery thresholds, secrets, workflows, or protected authorization code.

## 2. Findings from the current implementation

The implementation must account for these existing contracts and limitations:

- `trajectory_session_store.ts` persists trajectory state in Turso and uses a monotonic version plus a conditional update for in-flight claims. `currentStep` is the existing execution cursor.
- The MCP route claims a trajectory step before dispatch, invokes `executeGovernedTrajectoryAction`, then compare-and-sets the resulting trajectory state.
- `approval_requests.ts` binds one approval to owner, tenant, session, tool, exact argument hash, expiry, and single-use consumption. It is a per-action approval primitive, not a reusable batch grant.
- `constitutional_tool_executor.ts` enforces canonical governance, interceptor approval, centralized policy, and approval consumption before dispatch.
- `scoped_grants.ts` is not a safe substitute for a plan grant: current grants bind owner, tool, branch/path prefixes, use count, and expiry, but do not bind tenant, session, manifest hash, exact ordered step, or exact resulting file hash. Prefix matching is broader than a plan manifest.
- `autonomous_run_supervisor.ts` demonstrates the repository's preferred transactional pattern for durable reservations and idempotency. It is supplementary; it must not introduce a second trajectory cursor.
- The current MCP route clears trajectory state whenever the resulting state is not active. That includes completed and locked states. A suspended plan must therefore remain independently non-executable even if its trajectory row is cleared; plan status cannot be inferred solely from the presence of a trajectory row.

## 3. Required trust model

### 3.1 Identity

Owner, tenant, authenticated MCP session, and operator status must come from the authenticated server-side request context. Caller-supplied identity fields are never authoritative. No raw API key, session secret, or bearer token may be stored in plan records or receipts.

Every plan lookup, mutation, activation, reservation, and receipt write must be scoped by the authenticated owner, tenant, and session. Cross-owner and cross-tenant access must fail closed.

### 3.2 Immutable manifest

A draft contains a versioned canonical manifest with at least:

- schema version and unique, non-reusable plan ID;
- owner, tenant, and authenticated session binding;
- allowed branch and base;
- creation time and requested expiry policy;
- ordered writes, each with index, path, operation, expected pre-write file state, and SHA-256 of the complete resulting content;
- optional single draft-PR action, with exact base/head and title/body hashes;
- explicit limits and policy tier.

The manifest hash is SHA-256 over a deterministic canonical JSON representation. Canonicalization must define object-key ordering, array order, UTF-8 handling, number representation, and rejection of unsupported values. Approval binds the complete manifest hash, not a mutable subset.

For each write, the plan must bind the expected pre-write state as well as the resulting content hash. A create operation requires the path to be absent on the target branch. A replace operation requires the expected existing blob hash. This prevents a plan from silently overwriting a file that changed after the dry run.

Paths must be normalized and validated before hashing. Reject absolute paths, empty segments, `.`, `..`, backslashes, control characters, non-NFC Unicode, case-fold collisions, and paths resolving through repository symlinks. Tier 1 permits only `docs/**` and `__tests__/**`; explicit path lists cannot broaden that allowlist.

### 3.3 One approval for the batch, continuing governance for every step

The current per-action approval request is single-use. It cannot be consumed once and then reused for 20 writes. Current scoped grants cannot be repurposed because their scope is too broad and their identity binding is incomplete.

A plan approval must therefore be represented as a distinct, server-verified plan authorization context. It must be supplied internally by the authenticated MCP route and plan coordinator, never accepted from tool arguments as a caller-provided grant ID or token.

The plan authorization context must bind:

- plan ID and manifest hash;
- owner, tenant, and authenticated session;
- exact current step index;
- exact tool name and canonical argument hash;
- exact branch, path, operation, expected prior file state, and expected result hash;
- active status and unexpired plan lifetime.

The constitutional executor must recognize this trusted context only through a narrowly scoped, explicitly reviewed integration. It may satisfy the batch's human-approval requirement for that exact manifest step, but it must not bypass the existing interceptor, canonical governance read, CRS/policy evaluation, capability classification, recovery checks, cancellation checks, or audit receipt path. A context for one step cannot authorize another step or any action outside the manifest.

No caller-controlled `__plan_id`, `plan_authorization`, `scoped_grant_id`, or similar argument may establish this context.

## 4. Lifecycle and durable state

Use explicit lifecycle states:

- `DRAFT`: editable only before approval; never executable.
- `AWAITING_APPROVAL`: immutable manifest; waiting for the operator.
- `ACTIVATING`: approval dispatch has begun; no writes may execute yet.
- `ACTIVE`: operator approval verified; bounded execution permitted.
- `SUSPENDED`: mismatch, failed write, fallback measurement, unknown outcome, or integrity failure; never automatically resumed.
- `COMPLETED`: all manifest steps and any listed draft-PR action completed.
- `EXPIRED`: plan lifetime elapsed.

The active-plan uniqueness constraint must be enforced in the database, not only in application code. It must cover the statuses that reserve execution authority (at least `ACTIVATING` and `ACTIVE`) and use the intended owner scope.

The existing approval request TTL is 15 minutes. The plan's maximum 60-minute execution lifetime begins only after successful activation. The approval request must be bound to a registered approval-gated plan-activation action and the exact `plan_id` plus `manifest_hash`.

Approval consumption and activation must fail closed. Because the existing approval API does not expose a transaction-aware consume operation, implementation must not duplicate approval-consumption SQL or write directly around the approval abstraction. The implementation must either:
1. introduce a separately reviewed transaction-aware approval integration, or
2. use a documented, idempotent activation protocol that can safely recover from a crash between approval consumption and plan activation, without accepting a different request, manifest, owner, tenant, or session.

The selected protocol must have tests for process interruption at every transition.

## 5. Trajectory integration and the single execution cursor

The existing trajectory `currentStep` remains the only execution cursor. The plan record stores the immutable manifest, lifecycle, and receipts; it must not store an independently advancing `next_index`.

On activation, the plan is associated with one authenticated trajectory session and one trajectory plan identity. The trajectory actions must be deterministically derived from the approved manifest. A pre-existing active or in-flight trajectory in that session blocks activation; it must not be overwritten with `setTrajectoryState`.

Before each side effect, a plan coordinator must validate plan status, owner, tenant, session, manifest hash, expiry, expected write index, and trajectory identity, then reserve that exact step. Plan validation and trajectory reservation must be coordinated so that a concurrent suspension/expiry cannot race a stale plan check into a new write. Use a libSQL write transaction and conditional version update; preserve the existing monotonic trajectory version semantics.

The receipt ledger may record per-step reservation and completion, but it must not become a second execution cursor. The trajectory's `currentStep` is authoritative.

A plan suspended after a step has been reserved may allow that already-reserved step to finish and be reconciled, but it must not reserve another step. A denied or unclaimed action must not advance the trajectory cursor.

## 6. Governed write and reconciliation protocol

Every step must:

1. Verify the plan is ACTIVE and the exact manifest entry is next.
2. Verify branch, path, operation, pre-write file state, content hash, and write/file limits.
3. Read canonical governance state and require the existing required recovery state (VERIFIED) immediately before the write.
4. Pass through the existing constitutional executor and existing governed GitHub write handler. Do not create a second GitHub write path.
5. Capture the actual full Git commit SHA, not an abbreviated display value.
6. Capture real before/after measurement from task context. Placeholder values are invalid. A fallback measurement is recorded and suspends the plan.
7. Persist the plan receipt and trajectory completion using conditional version checks.

GitHub is an external side effect and cannot participate in a Turso transaction. Persist a durable step reservation before dispatch. If GitHub may have committed but the receipt or trajectory update is missing, keep the plan suspended/in-flight and reconcile the branch, commit, path, and resulting blob hash before any retry. Never blindly replay an uncertain write.

The existing write handler currently exposes a string result with an abbreviated commit identifier. The implementation must provide a typed internal result containing the full commit SHA and measured evidence without bypassing the governed handler or breaking existing tool response compatibility.

A draft PR is permitted only when explicitly included in the manifest, must have `draft: true`, and must not target `main`. It is a separately recorded final plan action. No merge, ready-for-review transition, branch deletion, deployment, or workflow dispatch is authorized.

## 7. Required adversarial and integration tests

### Manifest and scope
- Canonical serialization is deterministic across key order and rejects unsupported values.
- Any change to owner, tenant, session, branch, base, write order, path, operation, expected prior state, result hash, PR metadata, limits, or expiry changes the manifest hash.
- Reject absolute paths, traversal, backslashes, control characters, non-NFC paths, case-fold collisions, and symlink escapes.
- Reject `lib/**`, `app/**`, protected governance files, and every path outside the Tier 1 allowlist.
- Reject a create when the path already exists and a replace when the expected prior blob hash differs.
- Reject a branch outside `fix/*` and `govern/*`; never write to `main`.

### Identity and approval
- Drafts cannot execute.
- Only the authenticated operator can approve.
- Approval for a different manifest hash, owner, tenant, session, or activation tool is rejected.
- A plan approval authorizes only the exact manifest steps; a caller-supplied plan ID or grant ID cannot create authority.
- One plan approval can authorize multiple exact manifest steps without reusing the single-use approval request.
- Cross-owner and cross-tenant reads, activation, reservation, and receipt writes fail closed.
- Concurrent activation requests produce at most one ACTIVE plan per owner.
- Crash/retry tests cover every approval/activation transition; no duplicate activation or unapproved execution is possible.

### Trajectory and concurrency
- The plan's step index always equals the trajectory's authoritative current step.
- A second concurrent request cannot claim the same step.
- A stale trajectory version cannot claim or complete a step.
- A suspended or expired plan cannot claim a new step, even if its trajectory row was cleared.
- A pre-existing trajectory is not overwritten during activation.
- A denied action does not advance the trajectory cursor.
- A plan cannot create a second execution cursor in its own tables.

### Execution and recovery
- Every step rechecks canonical recovery state; any state other than VERIFIED blocks execution.
- A manifest hash, argument hash, branch, path, operation, or content mismatch suspends the plan before the GitHub side effect.
- Fallback measurement suspends the plan.
- Actual full commit SHA and real before/after measurements are required in each completed receipt.
- A GitHub commit followed by receipt-storage failure leaves execution unknown/suspended and cannot be blindly retried.
- Reconciliation recognizes an already-created matching commit without duplicating it.
- A failed step suspends the plan and no subsequent step executes.
- A draft PR is created only if listed, only as draft, and never against main.
- No plan action can merge, deploy, dispatch workflows, modify secrets, or change governance policy.

## 8. Implementation boundaries and review gates

The runtime implementation requires a separate, explicit review of the narrowly scoped changes needed to:
- add durable plan/receipt storage and the plan coordinator;
- introduce a trusted plan-authorization context at the MCP route / constitutional executor boundary;
- bind that context to exact manifest steps while preserving all existing per-action governance checks;
- expose full commit evidence from the existing governed GitHub write path;
- add true libSQL integration tests for transactions, concurrent claims, restart durability, and reconciliation.

Do not modify recovery thresholds, canonical recovery calculations, `lib/mcp_oauth.ts`, membership, rate limits, existing approval semantics, or trajectory policy. Any required change to a protected module must be separately enumerated and reviewed before implementation. Do not merge automatically, change production environment variables, or run a production migration as part of the implementation PR.

The first implementation PR must be built from current `main`, remain on a feature branch, and stop for operator review. PR #269 remains a test reference only and must not be merged as-is.


## 9. Additional source-audit blocker: denial classification and GitHub preconditions

A further inspection of current `main` found two implementation gaps that must be closed before plan execution can safely rely on the existing trajectory and write adapters.

### 9.1 Authorization denial currently advances the trajectory cursor

`trajectory_executor.ts` passes `execution.approved` into `reconcileTrajectoryOutcome`. The current `trajectory_governance.ts` implementation increments `currentStep` and appends the action to `completed` even when `outcome.success` is false; it then locks the trajectory. This means a pre-dispatch authorization denial can mutate the cursor, contrary to the required invariant that authorization denials do not advance trajectory state.

The runtime work must not paper over this in the plan coordinator. Before plan integration, introduce an explicit outcome classification that distinguishes at least:
- pre-dispatch authorization/policy denial: preserve `currentStep`, completed actions, and recovery trajectory; record a non-state-moving denial receipt;
- action dispatched and kernel/content refusal returned: count the dispatched action in trajectory according to the existing policy, but grant no recovery credit;
- successful dispatched action: reconcile as a completed action;
- unknown external side-effect outcome: lock/suspend and reconcile; never advance optimistically.

Add regression tests proving that approval-required, approval-rejected, capability-denied, interceptor-denied, policy-denied, and cancellation-before-dispatch outcomes do not change the trajectory cursor or completed list. Keep content refusal semantics separate and test them explicitly. This narrowly scoped trajectory behavior correction must be reviewed as its own change before plan runtime integration.

### 9.2 Existing GitHub writer does not enforce the manifest's expected prior file state

The current `commitToGitHub` reads the target path and uses the returned blob SHA for the subsequent Contents API PUT. However, it does not compare that SHA with the plan manifest's expected prior blob SHA. If the path changes after the coordinator's preflight check but before this internal read, the writer can accept the new SHA and overwrite the changed file. It also treats every non-OK read response as though the file were absent rather than distinguishing a genuine 404 from authorization, rate-limit, or server errors.

The plan adapter must therefore provide a typed, expected-state-aware internal write contract:
- create requires a confirmed 404 for the exact target ref; every other non-OK response aborts;
- replace requires the live blob SHA to equal the manifest's expected prior blob SHA;
- the write must use that exact expected SHA as its Contents API precondition, so a concurrent same-path update fails rather than being silently overwritten;
- the result must return the full commit SHA and resulting blob SHA as structured data, while preserving the existing public tool response format;
- an ambiguous network/response outcome is treated as unknown and reconciled before retry.

Tests must simulate path mutation between coordinator preflight and writer dispatch, non-404 read failures, GitHub 409/422 conflicts, and a successful commit whose response is lost. None may cause an unapproved overwrite or blind duplicate write.

These are prerequisites, not permission to weaken or bypass the existing constitutional executor. The trajectory correction and expected-state-aware writer change must be separately visible in the implementation PR and reviewed against the protected-module boundaries above.
