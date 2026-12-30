# Canonical CRS smoothing and stable ALERT recovery

This note records the 2026-12-30 design for tool-call receipt labels, canonical trajectory blending, and the bounded path out of a stable ALERT band.

## Receipt labels

Every governed tool receipt now prints the per-call measurement as `call_crs` and `call_health_band`. The previous `crs` / `health_band` lines remain as aliases so existing parsers keep working. Canonical state is printed separately and the receipt states that canonical state gates execution. The per-call reading never authorizes a write.

## Canonical trajectory

A completed mutating tool call no longer replaces `z_traj.last_*` with that one call's normalized CRS.

Parameters:

- `rho = 0.85`, the same memory convention as the proven z-weight update.
- Latest observation is stored in `obs_*`.
- EMA trajectory is stored in `smooth_*`.
- Execution gates continue to read `last_*`.

Update rule for a tool observation:

1. Project the call CRS onto the constitutional simplex.
2. `smooth_{t+1} = project(0.85 * smooth_t + 0.15 * observation)`.
3. If the observation M is less than or equal to the smoothed M, `last_*` becomes the observation. A worse call still drops the gate immediately, matching the previous overwrite.
4. If the observation is healthier, `last_*` becomes the EMA sample. The gate therefore rises more slowly than a raw overwrite.

Velocity is the distance between consecutive raw observations, not the smaller EMA step. Stability and velocity gates therefore stay intact.

Safety invariant: after a tool observation, gate M is never higher than the latest observation M. Because the previous rule stored the observation itself, the new gate is never more permissive than the old overwrite for the same call. Write and destructive admission remain functions of that gate M, `n_stable`, sigma, velocity, and canary evidence.

Recovery corrections and no-op pulses still use compare-and-set replacement. A pulse that re-records the current gate does not clobber `obs_*` / `smooth_*`.

Reads still record no observation. A read's per-call CRS is often high; recording it would let inspection traffic pull the trajectory toward OPTIMAL and would weaken the conservative gate.

## z-weights

`z_c` / `z_r` / `z_s` remain text-governance Lyapunov weights. They are updated only by `updateZTraj()` on the kernel path. Tool observations do not rewrite them. Recovery uses the persisted z-weights when it applies a governor step. The two quantities share a row and must not be read as the same measurement.

## Stable ALERT recovery

Health band ALERT is `0.15 <= M < 0.25`. Recovery state VERIFIED means the same M range plus current stability evidence. The pairing is coherent and now explained in `recovery_meaning`.

A recovery pulse may apply one bounded balance step only when all of the following hold:

- `TAU_RECOVERY <= M < OPTIMAL_M_THRESHOLD`
- canary passed, `n_stable >= 3`, sigma exactly 0, velocity `< 0.02`
- attack pressure is 0
- no denial receipt in the last 15 minutes

The step uses the existing z-aware governor, capped at L2 `0.015`, and is rejected if M would fall. The L2 cap alone does not bound M, so the final sample is also capped to land at most at the OPTIMAL threshold `0.25`. The write uses compare-and-set and resets `n_stable`, so the session must rebuild the same stability evidence before writes resume. Crossing into NORMAL still requires M `>= 0.25` plus that evidence. The pulse never grants write authority.

`request_recovery_pulse` is the MCP path that can apply this step. When the session is a canary-certified stable ALERT case and every step guard holds, the client facade lets the pulse reach `advanceRecoveryPlane`. The controller re-checks the same guards. If the canary has passed but the session is not eligible, the previous BLOCKED response is unchanged and the certified snapshot is left intact. Automatic recovery triggers still skip the controller after a canary passes, so ordinary tool retries cannot mutate a certified snapshot.

The step is not applied under attack pressure, sigma residual, recent denial, unstable velocity, missing canary, or incomplete stability count.

A recorded canary failure or invalidation is sticky. The server does not auto-issue a replacement pass while the latest canary for the session is `failed` or `invalidated`, even if the stored snapshot currently looks healthy. `request_recovery_pulse` then returns `BLOCKED` with `blocked_reason: canary_failed` or `canary_invalidated` and leaves M unchanged. Clearing that outcome requires a separate explicit `run_recovery_canary` evaluated against the current snapshot. The pulse that would apply the ALERT step cannot perform that re-run.

Below the ALERT band, the older correction path may still raise M while a canary is failed or invalidated, because quarantine recovery needs that path. The correction is capped at the named margin `TERMINAL_CANARY_WRITE_FLOOR_CAP = 0.149` (`τ_recovery - 0.001`), so it cannot lift the session to or above the write floor until a fresh canary passes. A capped pulse still reports `ADVANCED` when the correction commits, and also returns `step_capped: true` with `capped_reason: canary_not_passed_write_floor_cap`. Denial messages format M with enough precision that a below-threshold sample cannot display as `0.150` while claiming it is below `0.15`.

When a pulse records only a stability observation and the ALERT step is withheld, the response keeps the observation behavior and adds `step_applied: false` plus the withheld reason (`velocity_unstable` or `n_stable_insufficient`). A nonzero sigma pulse is denied earlier by the control-plane executor; that denial includes a structured `blocked_reason: sigma_nonzero` field.

An explicit passing canary may clear a failed or invalidated flag even if attack pressure or a recent denial is present. Those remain separate ALERT-step guards, so the step still cannot apply. Refusing to record the pass would add a second canary requirement without changing the write gate, and would not be required for legitimate recovery.

Blocked ALERT-step pulses include a machine-readable `blocked_reason` of `attack_pressure`, `recent_denial`, `canary_failed`, `canary_invalidated`, `velocity_unstable`, `n_stable_insufficient`, `sigma_nonzero`, or `not_eligible`, plus a human message. `grants_write_authority` remains `false`.

## Shared API keys

Auth is unchanged. Non-operator callers may already pass an owner-bound `session_id`. Agents that share one API key should send a distinct session id per agent. `request_recovery_pulse` remains bound to the actor default session; allowing a per-agent pulse session is follow-up work.

## get_trajectory_status

The schema no longer lists `session_id` as required. The MCP route substitutes the caller default session when it is omitted, including operator-secret callers. An operator-supplied `session_id` is preserved. Defaulting does not widen access to another tenant's session.

## draft_plan annotation

`draft_plan` reads live GitHub branch, ancestry, tree, and blob state before writing a local draft. It does not execute repository writes. `openWorldHint` stays `true` because the tool interacts with that external GitHub world.
