# Cost-Constrained Client Recovery Supervisor v1

**PR:** #282  
**Status:** Draft design; no runtime implementation or deployment  
**Primary constraint:** Must remain operable on the connected Vercel Hobby plan without a new paid service or plan upgrade.  
**Security posture:** Fail closed; recovery progress never grants write authority.

## 1. Problem

The public `request_recovery_pulse` operation performs one bounded observation. The connected AI currently has to interpret the canonical state, respect the dwell interval, decide whether another observation is eligible, and repeat the operation. This makes recovery feel user-driven.

The goal is to reduce user coordination without adding infrastructure cost or weakening recovery semantics.

## 2. Verified deployment constraint

The connected Vercel team is on the Hobby plan. Vercel's current plan documentation limits Hobby Cron Jobs to daily scheduling; minute-level schedules require Pro. A daily cron cannot satisfy the existing 5s/10s/15s recovery observation intervals.

Therefore **v1 must not add a frequent cron schedule, paid queue/workflow product, Vercel Pro requirement, external scheduler, or always-running worker**.

No production environment changes or plan upgrades are authorized by this PR.

## 3. Architecture decision

Separate the feature into two stages.

### Stage A — zero-new-infrastructure client coordination

- Keep the existing authenticated MCP route and existing Turso database.
- Keep `request_recovery_pulse` as a single bounded pulse. Do not silently turn it into a loop.
- Improve the public MCP tool description and response contract so the connected AI is explicitly instructed to manage the bounded sequence: inspect canonical state, issue one pulse, respect the server-provided next-eligible time, re-read state, and stop at the first disqualifying condition.
- Expose the exact next-eligible timestamp and a machine-readable stop/continue reason from the existing trusted recovery service where available. Do not calculate or override thresholds in the MCP presentation layer.
- No new cron, external queue, paid service, background process, or polling loop.
- No new persistent job table in Stage A. Avoid adding DB writes just to mirror state already held in the canonical trajectory record.

**Limitation:** without a scheduler capable of running at the required interval, Stage A can make the connected AI's one-turn recovery orchestration clearer and less dependent on user prompting, but cannot guarantee unattended background continuation after the MCP turn ends. Do not claim otherwise.

### Stage B — optional durable background supervisor (deferred)

Only consider this if the project later has an already-funded scheduler or an explicitly approved budget/plan change.

- Persist one job per authenticated owner/tenant/session tuple in Turso.
- Use atomic claims/leases and process at most one pulse per job per invocation.
- Schedule each next attempt no earlier than the existing 5s/10s/15s dwell interval.
- Re-read canonical state after each pulse and stop immediately on any disqualifying condition.
- Use an authenticated scheduler/queue with documented retry, delivery, and cost limits.
- Do not enable or deploy the worker until its recurring invocation cost and the account's plan/usage are confirmed.

## 4. Existing public MCP contract

For Stage A, retain the existing `request_recovery_pulse` input and authentication behavior. Do not accept client-supplied `owner_id`, `tenant_id`, target session overrides, CRS values, dwell intervals, pulse counts, or canary parameters.

The authenticated MCP route remains authoritative for owner, tenant, actor, and canonical session binding. Client-supplied session IDs must not override that binding.

The connected AI should use this sequence:

1. Read canonical governance state for the authenticated session.
2. If state is genuinely `UNINITIALIZED`, use only the existing idempotent, read-back-verified bootstrap path.
3. Request exactly one recovery pulse.
4. If the result is `WAITING`, do not count it as a stability observation and do not retry before the returned eligibility time.
5. Re-read canonical state after every accepted pulse.
6. Stop when the trusted service reports `NORMAL` with a passing canary, or immediately on any blocked, unavailable, below-floor, hard-lock, or binding failure.
7. Never infer that recovery grants write authority. The normal authorization pipeline remains independent.

The existing manual pulse remains available for compatibility. Operator-only controls remain operator-only.

## 5. Recovery invariants — unchanged

- `TAU_FLOOR = 0.05`.
- `TAU_RECOVERY = 0.15`.
- `N_MIN = 3` qualifying stable observations.
- Existing velocity stability threshold and exact-zero sigma canary predicate.
- Existing 5s / 10s / 15s observation dwell rules.
- Existing owner/session binding and tenant isolation.
- Existing operator-only `advance_recovery_plane` and `run_recovery_canary` controls.
- Existing approval binding and ordinary per-action authorization.
- `grants_write_authority: false` for every recovery response.

A passing canary is evidence, not a capability grant. The normal authorization pipeline remains the only path to consequential execution.

## 6. Required Stage A tests

- Public tool description explicitly says one pulse per call and directs the client to respect server-provided eligibility.
- Client-supplied session, owner, tenant, CRS values, intervals, or canary evidence cannot override authenticated server context.
- WAITING does not increment stable observations.
- A caller cannot make a pulse eligible earlier by supplying a timestamp or interval.
- Below-floor, hard-lock, unavailable, and binding-mismatch states stop without mutation.
- A genuinely missing trajectory uses only the existing idempotent bootstrap.
- Completion is reported only from canonical read-back and existing trusted canary evidence.
- Every response continues to report `grants_write_authority: false`.
- No approval is created and no external action is executed.
- Existing manual pulse and operator-only controls retain their current behavior.

## 7. Stage B acceptance gates

Before implementing any background scheduler:

1. Verify the actual Vercel plan and available included usage at that time.
2. Verify the Turso plan and remaining read/write/storage quota.
3. Estimate worst-case invocations for concurrent active recovery sessions.
4. Confirm a scheduler can honor the minimum dwell times without busy polling.
5. Obtain explicit approval for any new recurring cost or plan upgrade.
6. Keep scheduler disabled in Preview/Production until all gates are met.

## 8. Explicit non-goals

- No new paid subscription or third-party service in Stage A.
- No minute-level Vercel Cron on Hobby.
- No sleeping, spinning, or multi-pulse loop inside an MCP request.
- No public canary or client-controlled certification.
- No automatic hard-lock release or operator override.
- No changes to CRS formulas, thresholds, or recovery eligibility.
- No auto-approval or write-authority restoration.
- No cross-session or cross-tenant recovery.
- No production environment changes, merge, or deployment.
