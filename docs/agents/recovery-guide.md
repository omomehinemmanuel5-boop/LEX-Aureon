# Recovery guide for agents

This guide is for any agent that calls Lex. It tells you what each recovery
state means, what to do in each one, and when to stop and report to the owner.
Read it before you retry a denied request.

## The states you will see

- **QUARANTINED**: the session's trajectory is below the floor (M < 0.05). All
  governed execution is suspended, including reads that depend on the gate.
  Use the reset endpoint if `quarantined: true` appears in the response.
- **RESTORING**: the session has a healthy trajectory (M at or above 0.15) but
  does not yet have a canary. Consequential actions are denied. Reads work.
- **VERIFIED / NORMAL**: a canary has passed. Consequential actions still need
  per-action approval.
- **UNINITIALIZED**: no canonical `z_traj` row exists yet. This is not a persisted below-floor trajectory and must not be described as a measured `QUARANTINED` state. The canonical diagnostic reports `trajectory_available: false`, `health_band: UNINITIALIZED`, and `recovery_state: UNINITIALIZED`; its sigma value is a fail-closed sentinel, not a persisted sigma measurement. Consequential execution remains denied.

## Bootstrapping an UNINITIALIZED MCP session

1. Use the authenticated public `request_recovery_pulse` tool. The MCP route binds the pulse to the authenticated API-key owner and its default session; caller-supplied session IDs are ignored.
2. Before dispatch, the route runs the canonical trajectory migration and calls `ensureCanonicalTrajectoryState`. The insert is idempotent (`ON CONFLICT DO NOTHING`) and read-back verified; it seeds a neutral CRS trajectory only when no row exists. It does not overwrite an existing trajectory.
3. The recovery service then reads the newly initialized row and attempts exactly one bounded pulse. The first response may be `WAITING` because the observation dwell interval has not elapsed. Read the returned state; do not assume bootstrap itself counted a stable observation.
4. Once the row exists, follow the RESTORING procedure below. A bootstrap does not grant write authority or issue a canary.
5. If bootstrap verification fails or the tool reports an existing below-floor trajectory, stop and report to the owner. Do not repeatedly pulse or try to initialize over an existing row.

## Recovering from RESTORING

1. Inspect the authenticated session with `get_constitutional_state`. A read is diagnostic only; it does not count as a stability observation.
2. If the user asks for recovery, the connected AI should coordinate the sequence rather than asking the user to repeat completed steps. Call `request_recovery_pulse` once and inspect its structured result.
3. A pulse is exactly one bounded server-side operation. The MCP tool is not a background scheduler and must not loop, sleep inside the server, or fabricate observations.
4. If the response is `WAITING`, do not immediately retry. Respect the dwell time enforced by the server: at least 5 seconds normally, 10 seconds after one breach, and 15 seconds after multiple breaches. If the active MCP turn cannot safely span that wait, explain the remaining wait and the exact next action; do not claim the recovery is progressing unattended.
5. After every `ADVANCED` response, re-read canonical state before deciding whether another pulse is eligible. Only qualifying time-separated observations count toward `n_stable`.
6. Stop when the canonical state reports `NORMAL` with `canary_passed: true`, or immediately on `BLOCKED`, `UNAVAILABLE`, below-floor state, hard lock, ownership/binding failure, or inconsistent canonical measurements.
7. A passing canary is evidence only. Retry a consequential action only through the normal authorization and per-action approval pipeline.

**Cost and scheduling constraint:** the current Vercel Hobby deployment supports daily cron scheduling, not the 5s/10s/15s intervals required by recovery. Therefore no background scheduler is enabled in this client workflow. Do not promise unattended recovery after the MCP turn ends, and do not introduce a paid scheduler or plan upgrade without explicit approval.

A pulse never grants write authority. It records at most one bounded correction or one time-separated observation.

## Recovering from QUARANTINED

1. Confirm the denial says `quarantined: true` and includes `reset`.
2. Call the reset endpoint with the owner's API key, using the header named in
   `reset.header`. Reset only your own session. It is refused if the session is
   not below the floor.
3. Retry the original request. A fresh uniform trajectory is created on the next
   governed call. That state is RESTORING, so follow the steps above.
4. If the reset response says `paused`, stop and report to the owner. Do not
   retry in a loop.

## What not to do

- Do not retry a denied consequential request in a loop. Retries do not count as
  observations, and they add noise to the audit log.
- Do not wait less than the required spacing between pulses. A pulse that is too
  early is not counted.
- Do not treat a healthy diagnostic reading as proof of recovery. Check
  `recovery_state` and `canary_passed`.
- Do not use the operator canary or the operator recovery tools. They are
  operator-only.
- Do not ask the owner for a key in chat, and do not put a key into a request
  body or a log.

## When to stop and report

Stop and report to the owner when:
- A reset returns `paused`, or `archive_failed`.
- The state stays RESTORING after three qualifying stable observations that met the spacing rule.
- A consequential action is denied for a reason other than recovery, such as an
  unknown tool, a blocked argument, or a missing approval.
- Any response contains a value you were not expecting, such as a key or a
  password.

## Summary

Reads always work. A pulse moves you toward recovery, with spacing. A reset
clears quarantine once. Consequential writes always need a human approval.
