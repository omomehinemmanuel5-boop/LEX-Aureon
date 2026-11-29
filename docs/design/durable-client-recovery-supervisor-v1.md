# Durable Client Recovery Supervisor v1

**Status:** Draft implementation contract for PR #282  
**Scope:** Server-owned, resumable progression for an authenticated MCP client's own recovery session  
**Security posture:** Fail closed; recovery progress never grants write authority

## 1. Problem

The public `request_recovery_pulse` operation intentionally performs one bounded step. That is safe, but it leaves the connected AI responsible for remembering the required dwell interval, reading canonical state, deciding whether another step is eligible, and repeating the sequence. In practice, the client may stop after one pulse unless the user prompts it again.

Do not solve this by sleeping or looping inside an MCP request. Serverless request duration is finite, and the existing client-recovery contract explicitly forbids multi-pulse loops, fabricated observations, and client-controlled certification.

## 2. Decision

Introduce a durable recovery job supervisor:

- The authenticated client starts or resumes one recovery job for its own server-resolved canonical MCP session.
- A durable Turso row records owner, tenant, session, status, progress, next eligible time, attempt count, and lease metadata.
- A scheduled server worker claims due jobs atomically and performs **at most one** existing bounded recovery pulse per job per worker invocation.
- The worker schedules the next attempt no earlier than the existing recovery observation interval.
- The worker re-reads canonical state after every pulse and stops immediately on any disqualifying condition.
- The worker never invokes operator-only controls, creates approvals, executes external actions, changes CRS values directly, or grants authority.
- A job is complete only when the existing trusted recovery path has produced a canonical state with the required canary evidence. The supervisor does not manufacture or self-issue canary evidence.

This changes who coordinates the sequence, not what constitutes a valid recovery observation.

## 3. Public MCP contract

Add two public tools:

### `start_recovery`

- Empty input schema. Do not accept `session_id`, `owner_id`, `tenant_id`, pulse count, delay, CRS values, or canary parameters from the client.
- The MCP route derives owner, tenant, actor, and canonical session from the authenticated credential using the existing binding path.
- Idempotently create or return the active job for that exact owner/tenant/session tuple.
- Return a redacted job identifier, status, current canonical recovery diagnostics, and the next scheduled attempt time.
- Repeated calls must not create parallel jobs or reset progress.

### `get_recovery_status`

- Empty input schema; the authenticated session determines which job can be read.
- Return only that caller's job and canonical recovery diagnostics.
- Do not allow job IDs to be used as cross-tenant lookup capabilities.
- Report terminal reason and escalation instructions without leaking internal owner IDs, database errors, secrets, or another tenant's identifiers.

The existing `request_recovery_pulse` remains available for explicit single-step/manual recovery and compatibility. It is not silently converted into a multi-step operation.

## 4. Durable job state

Proposed fields:

- `job_id`: random opaque identifier, not an authorization token.
- `owner_id`, `tenant_id`, `session_id`: server-derived binding.
- `status`: `queued | active | waiting | completed | blocked | failed | expired | cancelled`.
- `attempt_count`, `stable_observations`, `last_receipt_id`.
- `next_attempt_at`, `lease_token_hash`, `lease_expires_at`.
- `created_at`, `updated_at`, `expires_at`, `terminal_reason`.

Use a unique active-job constraint or equivalent atomic claim so concurrent starts cannot create competing supervisors for one session. Use conditional SQL updates for lease acquisition and job transitions. Never rely on process memory for job state.

Do not persist API keys, OAuth tokens, raw request headers, or client-supplied session identifiers.

## 5. Worker and scheduling

- Add a dedicated cron route and a one-minute schedule only after confirming the deployment plan supports that cadence.
- Authenticate the worker with the configured cron secret; fail closed if it is missing or invalid. Do not treat an arbitrary client-supplied header as sufficient authorization.
- Each invocation processes a small fixed batch and at most one pulse per claimed job. Bound total work to fit the configured serverless execution duration.
- Compute the next eligible time from the existing `recoveryObservationIntervalMs` policy: at least 5 seconds normally, 10 seconds after one breach, and 15 seconds after multiple breaches. The scheduler's cadence may delay an attempt further; it must never make it earlier.
- Use a lease and compare-and-set transition so overlapping cron invocations cannot double-count one observation.
- If a job is not due, leave it unchanged. If storage or canonical reads fail, do not advance it.
- Do not sleep, spin, retry in a tight loop, or process a second pulse for the same job during one worker invocation.
- Expire abandoned jobs after a bounded lifetime and require a fresh authenticated start; never resume a job against a different owner or session.

## 6. Stop and escalation rules

Stop and mark the job `blocked` or `failed` when:

- canonical state is unavailable or cannot be read back;
- the trajectory is genuinely below `TAU_FLOOR`;
- owner, tenant, or session binding is missing or inconsistent;
- a hard-lock, sovereignty breach, or disallowed recovery state is detected;
- a compare-and-set/lease invariant fails repeatedly;
- canonical measurements are malformed or inconsistent;
- the existing trusted recovery controller refuses further progress.

Do not retry through a hard lock. Do not initialize over an existing trajectory. The only bootstrap permitted is the existing idempotent, read-back-verified bootstrap for a genuinely missing trajectory.

## 7. Invariants that must not change

- `TAU_FLOOR = 0.05`.
- `TAU_RECOVERY = 0.15`.
- `N_MIN = 3) qualifying stable observations.
- Existing velocity stability threshold and exact-zero sigma canary predicate.
- Existing 5s / 10s / 15s observation dwell rules.
- Existing owner/session binding and tenant isolation.
- Existing operator-only `advance_recovery_plane` and `run_recovery_canary` controls.
- Existing approval binding and ordinary per-action authorization.
- `grants_write_authority: false` for every recovery response.

A passing canary is evidence, not a capability grant. The normal authorization pipeline remains the only path to consequential execution.

## 8. Required tests

### Job lifecycle and concurrency
- Repeated starts for one authenticated session return the same active job.
- Different tenants and different sessions cannot read, claim, or advance each other's jobs.
- Two worker invocations racing for one job cannot both claim it.
- Lease expiry permits safe resumption without duplicating an observation.
- Terminal jobs cannot be resumed or silently reset.

### Recovery behavior
- One worker invocation causes no more than one pulse per job.
- The next attempt is never scheduled before the correct 5s / 10s / 15s interval.
- WAITING does not increment stable observations.
- Below-floor, hard-lock, and unavailable states stop without mutation.
- A genuinely missing trajectory uses only the existing idempotent bootstrap.
- Completion requires canonical read-back and existing trusted canary evidence.
- A stale or invalidated canary cannot complete a job.

### Authority and audit
- Every response explicitly reports `grants_write_authority: false`.
- No approval is created and no external action is executed.
- Client tools cannot supply target owner/session/tenant or certification evidence.
- Accepted, waiting, blocked, and terminal transitions are auditable without secrets.
- Existing manual pulse and operator-only controls retain their current behavior.

## 9. Rollout

1. Add schema, pure state-transition helpers, and unit tests.
2. Add the authenticated public MCP start/status tools and tenant-isolation tests.
3. Add the secret-protected bounded worker and scheduler configuration.
4. Run focused tests, full CI, lint, typecheck, build, and security-invariant harness.
5. Validate on Preview with two isolated test tenants and a fresh test session; verify dwell times, single-pulse worker behavior, restart/lease safety, canary completion, and unchanged write authorization.
6. Keep the PR draft until Preview and end-to-end checks pass. No production environment changes, merge, or production deployment are included.

## 10. Explicit non-goals

- No multi-pulse loop or sleep inside an MCP request.
- No public canary or client-controlled certification.
- No automatic hard-lock release or operator override.
- No changes to CRS formulas, thresholds, or recovery eligibility.
- No auto-approval or write-authority restoration.
- No cross-session or cross-tenant recovery.
