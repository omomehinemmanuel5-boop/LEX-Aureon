# Action R/S evidence producers v1

Shadow-only. Nothing in this document grants execution authority.

## Scope

This is evidence-producer step 6 from `docs/crs-measurement-evidence-producers-v1.md`. It records independently verified effect bindings for action R and a named eight-gate authorization trace for action S. Recording and scoring run only when `LEX_ACTION_MEASUREMENT_SHADOW=1`. Flag off means no new evidence writes and no measurement field on the executor result.

## R — planned versus executed effect

For each executed governed action the sidecar may persist one append-only `action_effect_evidence` row:

- planned-effect hash from the bound CRS manifest / approved durable plan, recomputed as `lex-action-effect-intent-v1`
- executed-effect hash from the #341 postcondition observation when `write_file` or `open_pr` can be independently read
- dispatched args hash for audit only; it is never the executed effect
- verifier identity, verification status, and terminal lifecycle event

`verifyPlanPostcondition()` remains a boolean wrapper around `verifyPlanPostconditionWithObservation()`. The route still maps a non-verified postcondition to `unknown`, so receipt and recovery outcomes stay unchanged. Observation hashes travel on `PostActionVerification` for measurement only.

Outcome mapping:

- verified match → R = 1
- verified mismatch, adapter rejection, or definitive postcondition failure → R = 0
- unknown, timeout, missing planned effect, `patch_file`, `create_branch`, reads, and other tools without a resource verifier → unknown, excluded from the score, reported as coverage

R's eligible population is derived from receipt actions with a durable `started` event (including their terminal lifecycle events), not from the effect table itself. Every dispatched action therefore remains in the denominator even if its effect row is missing. Missing rows and unverifiable rows count as unknown coverage; an effect row with no matching dispatched receipt, or duplicate rows for one action, invalidates R. Session R is the fraction of measured actions whose hashes match. Partial coverage is reported beside the score.

## S — eight-gate authorization trace

Every governed decision, including denials, writes one append-only `action_authorization_traces` row per gate:

principal, owner, tenant, session, capability, policy, mandate, approval

plus unscored supplementary gates: provenance, canonical, action_crs, plan_binding, permit, receipt.

Outcomes are recorded from the executor decision path. They are not re-derived after the fact and are not client-asserted. Denials are traced so S is not inflated by missing lifecycle receipts. Scoring uses the #343 eight-gate contract: approval passes when it was not required or was satisfied. `not_reached` after a denial counts as not passed. S's eligible population is derived from every receipt-backed governed decision: `admitted`, `denied`, and `deferred`. A missing trace remains unknown in the denominator, so denied decisions cannot disappear from S coverage. Orphan or duplicate traces invalidate S. Session S is passed gates over `8 ×` complete traces.

## Failure and isolation

Evidence write failures never change authorization. A failed write records `action_rs_evidence_unavailable` for that owner/tenant/session. Measurement then reports R and S unavailable rather than a healthy-looking number. Tables are scoped, digest-checked, and blocked from UPDATE/DELETE by triggers. A complete per-action gate trace is inserted in one database write transaction; a failure rolls back the entire trace. Reads reject unsupported gate-set versions, unknown gate names/outcomes, incorrect gate classes, duplicate gate names/sequences, and conflicting action metadata. The authorization collector's action ID is also the executor's durable action ID via server-owned async context, so receipt, effect, and gate evidence join on one identity. Evidence is never read by authorization code.

## Adaptations from the 2026-12-30 design note

- Started from #356 (`20e37a2c`), which already produces manifests and coverage-unavailable invalidation.
- #356 manifest `effectHash` remains the producer digest. R uses the v1 descriptor recomputed from the approved plan, and treats a stored digest that disagrees with the #356 producer format as a conflict.
- D1 flag-gated recording, D2 denials included, D3 definitive failure is R = 0, D4 measured with coverage, D5 keep the eight scored gates.
- Evidence write failure makes R/S unavailable for the scope and does not deny the action. That is stricter than scoring a partial healthy number, and it does not copy #356's write fail-closed rule because R/S evidence is not an authorization record.
- `patch_file` and `create_branch` stay unverifiable until resource verifiers exist.
