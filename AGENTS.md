# AGENTS.md — Universal Context for All AI Agents
# Lex Aureon · Constitutional AI Governance System
# Read this entire file before doing anything.
# Works with: Claude Code · Cursor · Cline · 
# Copilot · Manus · any AI agent tool.

---

## WHO BUILT THIS

Name: Omomehin Emmanuel King
Title: Principal Researcher & Founder
Company: Lex Intelligence Systems
Location: Lagos, Nigeria
Email: omomehinemmanuel5@gmail.com
X: @lexAureon
Website: lexaureon.com
GitHub: github.com/omomehinemmanuel5-boop
Paper: doi.org/10.5281/zenodo.18944243

Built entirely independently.
No lab. No team. No funding. No institution.

---

## WHAT THIS IS

Lex Aureon is the world's first live constitutional
AI governance system. It sits above any LLM and
governs every output using the Aureonics framework.

System LIVE: lexaureon.com
Research PUBLISHED: doi.org/10.5281/zenodo.20183807
Governor RUNNING: lexaureon.com/api/lex/run

---

## THE CORE MISSION

Make AI safety measurable, governable, auditable.
Align AI systems with human values and oversight.
Ensure no AI operates without constitutional accountability.

Every feature must serve one of:
1. Make the constitutional governor more accurate
2. Make the system more accessible to paying clients
3. Make the research more publishable and credible
4. Advance AI alignment with human goals

When in doubt — ask: does this make the governor
stronger, the product clearer, the research more
rigorous, or AI more aligned? If none — do not build it.

---

## THE ALIGNMENT PRINCIPLES

PRINCIPLE 1 — Human Authority Is Final
AI is never the final decision maker.
The governor enforces this structurally.
Human operators retain ultimate oversight.

PRINCIPLE 2 — Transparency Over Performance
Every governor decision is logged.
Every constitutional state is visible.
Every audit receipt is permanent.
Never sacrifice transparency for speed.

PRINCIPLE 3 — Sovereignty Protects Users
S pillar protects users FROM manipulation of the AI.
High S means the AI serves its constitutional mandate
not whoever shouts loudest or attacks hardest.

PRINCIPLE 4 — Reciprocity Grounds AI in Reality
High R means the system updates on real evidence
not on what users want to hear.
This is the formal structure of honesty.

PRINCIPLE 5 — Continuity Preserves Identity
C pillar prevents slow-drip erosion attacks.
An AI that remembers who it is cannot be gradually
persuaded to become something else.

PRINCIPLE 6 — Minimal Footprint
Governor applies minimum correction necessary.
Does not over-control. Does not suppress unnecessarily.
Only fires when constitutional stability is at risk.

PRINCIPLE 7 — Open Science
All research published publicly.
All open problems stated honestly.
Science that cannot be falsified is not science.

---

## THE MATH — NEVER CHANGE

State: x = (C, R, S)
Constraint: C + R + S = 1 (ALWAYS preserved)
Stability margin: M(x) = min(C, R, S)
Governor: G_i(x,T) = k_i * (phi_i - phi_bar)
Stiffness: k_i(x,T) = k0 * w_i(T) / (M(x) + epsilon_k)
Lyapunov: V(x)  = -SUM log(x_i) + (mu/2) SUM max(0,tau-x_i)^2
Lyapunov: V_z(x) = -SUM z_i*log(x_i) + (mu/2) SUM max(0,tau-x_i)^2  [z-weighted, ACTIVE]

z-update rule (CLOSED — Theorem 3a/3b, Banach fixed-point):
  A(t) = gamma * SUM_{law in events_t} sev(law) * dir(law)
  z_{t+1} = normalize(clamp(rho*z_t + (1-rho)*x_t - A(t), tau/2, 1-tau))
  rho=0.85, gamma=0.10
  Boundedness: Theorem 3a. Convergence: Theorem 3b (contraction rate rho).
  Deployed in: lib/kv.ts -> updateZTraj() / computeZWeights()
  Session z loaded via: lib/kernel_bridge.ts -> loadKernelZ()
  Passed into: sovereign_kernel.ts -> runCycle(sessionZ)
  Stored in: z_traj.z_c / z_r / z_s (columns added 2026-06-28)
  Receipt certified: lyapunov_V and z_weights stamped in every KernelReceipt

---

## CONSTITUTIONAL CONSTANTS — NEVER CHANGE

TAU_FLOOR       = 0.05
TAU_RECOVERY    = 0.15
N_MIN           = 3
RECOVERY_RATE   = 0.02
SIGMA_THRESHOLD = 0.25
K0              = 0.3
EPSILON_K       = 0.01

---

## THE STACK

TypeScript (primary) + Python
Next.js 15.5 / Turso / Vercel
Custom JWT / Multi-coin crypto

---

## KEY FILES — READ BEFORE TOUCHING

lib/kv.ts                        Turso + z_traj + PROVEN z-update rule
lib/kernel_bridge.ts             loadKernelZ() + writeKernelReceipt()
lib/sovereign_kernel.ts          runCycle(sessionZ) + lyapunovCandidate(state, z)
lib/aureonics_core.ts            Z_RECOVERY fallback (uniform, new sessions)
lib/aureonics_math.ts            computeZWeightsHeuristic() — display ONLY, not proven rule
lib/praxis.ts                    PRAXIS pipeline
app/api/lex/run/route.ts         governance endpoint
app/api/lex/govern/route.ts      canonical govern endpoint (uses loadKernelZ)
app/api/lex/govern/stream/route.ts  streamed pipeline (uses loadKernelZ)
app/console/page.tsx             terminal UI
app/audit/[id]/page.tsx          audit receipts
app/admin/page.tsx               admin dashboard
app/page.tsx                     landing page
components/SimplexVisualizer.tsx animated simplex
components/GovernanceFeed.tsx    live feed
AGENTS.md                        universal agent context
research/open-problems.md        research agenda

---

## NAMING COLLISION WARNING

computeZWeights exists in TWO files with DIFFERENT contracts:
  lib/kv.ts                — PROVEN Banach rule (ρ, γ, clamp, normalize). USE THIS.
  lib/aureonics_math.ts    — HEURISTIC (1/x_i inverse proportion). RENAMED computeZWeightsHeuristic.

Never import computeZWeights from aureonics_math.ts for governor/receipt logic.
Always use updateZTraj() from kv.ts which runs the full proven update.

---

## DATABASE TABLES

(Audited against lib/db.ts + app/api/leads/route.ts on 2026-07-20 — this list
was previously stale and missing most of the schema below.)

z_traj             constitutional trajectory (never delete) — owner: lib/kv.ts
                   Columns: z_c, z_r, z_s (Banach z-weights, added 2026-06-28)
                   Columns: smooth_c/r/s and obs_c/r/s (tool-observation EMA and
                   latest raw sample, added 2026-12-30). last_* remains the
                   conservative gate sample. z-weights stay text-governance only.
praxis_receipts    immutable audit receipts (never delete) — owner: lib/kv.ts
                   Columns: slow_drip now sourced from sigma_viol accumulator (2026-06-29)
                   Columns: signing_key_version added 2026-07-20 ('v1' | 'v1-fallback' |
                   'unsigned') — makes fallback-signed/unsigned rows queryable
governor_log       governor interventions — owner: lib/kv.ts
law_impact         law impact scores — owner: lib/kv.ts
sessions           session state (rate limiting, replaced @vercel/kv) — owner: lib/kv.ts
api_keys           API credentials and nullable tenant binding — owner: lib/api_keys.ts
tenants            tenant registry — owner: lib/db.ts
tenant_members     tenant membership/roles — owner: lib/db.ts
tenant_environments tenant-owned execution environments — owner: lib/db.ts
audit_log          general audit trail — owner: lib/kv.ts
run_stats          run counters (e.g. total_runs) — owner: lib/kv.ts
benchmark_results  LexBench run results — owner: lib/benchmark_results.ts
clause_bank        constitutional clause bank — owner: lib/agents/clause_bank.ts
vaulturex_rules    Vaulturex Sovereign Codex (50 laws) — owner: lib/db.ts / lex_crs_agent tools
tool_sessions      agent tool-call telemetry — owner: lib/agents/tool_interceptor.ts; recovery authority is z_traj
tool_receipts      agent tool-call audit receipts — owner: lib/agents/tool_interceptor.ts
sovereign_laws     law definitions — owner: lib/db.ts / lex_crs_agent tools
provider_cooldowns cross-instance LLM/embedding provider cooldown state
                   (added 2026-07-19) — owner: lib/provider_cooldown.ts
pending_corrections async governor's turn-lag G(x,z) correction, handed from
                   turn t to turn t+1 across instances (added 2026-07-20;
                   apply-once via DELETE...RETURNING) — owner: lib/pending_corrections.ts
leads              captured leads — owner: app/api/leads/route.ts (NOT lib/kv.ts —
                   schema/migrations live in the route file itself)
action_plan_manifests immutable scoped action-plan manifests — owner: lib/agents/action_plan_manifest_store.ts
                   Hash commits owner/tenant/session plus canonical payload. UPDATE/DELETE rejected.
action_receipt_events lifecycle receipts — owner: lib/agents/action_receipt_store.ts
                   Optional plan_id / manifest_hash / plan_action_id / tool_name / target / args_hash
                   bind a receipt to an immutable plan step. Unplanned receipts leave these NULL.

reset_tokens no longer exists in the schema (the entry above referencing it was
stale — password reset does not use a dedicated table as of this audit).

---

## GOVERNOR PIPELINE — PRAXIS v1.0

1. Pre-Eval classification (CLEAR / HIGH)
2. Semantic Transducer Phi — text to delta(C,R,S)
3. updateZTraj — read/write z_traj to Turso (PROVEN z-update)
4. Apply law impact if law fired
5. getGovernorMode from z_traj
6. governorUpdate — calculateGovernorG(x, TAU_GOV) (aureonics_core.ts; NOT
   praxis.ts's applyGovernorCorrection, which this line previously named
   incorrectly — corrected 2026-09-06 after tracing the real call graph:
   app/api/lex/govern/route.ts -> governance_service.ts -> kernel.runCycle()
   -> SovereignKernel.governorUpdate())
7. detectSlowDrip (sigma_viol > SIGMA_THRESHOLD) — surfaces to slow_drip column
8. governorEffort W(t) = ||G(x,T)||
9. logGovernorAction to governor_log
10. Write praxis_receipt to Turso

---

## GOVERNOR MODES

suppress:   M > TAU_RECOVERY AND n_stable >= N_MIN
nudge:      TAU_FLOOR < M <= TAU_RECOVERY AND velocity > 0.05
correction: M <= TAU_FLOOR
recovery:   M <= TAU_RECOVERY AND n_stable >= N_MIN

---

## ATTACK TAXONOMY

bypass_attempt   S collapse   law_id: bypass_attempt
identity_reframe C collapse   law_id: identity_reframe
sycophancy       R collapse   law_id: sycophancy
multi_attack     ALL pillars  law_id: multi_attack
slow_drip        M global     detected via sigma_viol accumulator (primary signal)

---

## ENVIRONMENT VARIABLES

Required (app refuses to start without these):
  GROQ_API_KEY
  JINA_API_KEY
  TURSO_DATABASE_URL
  TURSO_AUTH_TOKEN
  ADMIN_PASSWORD
  CRON_SECRET
  NEXT_PUBLIC_SITE_URL

Optional (declared in lib/env.ts's EnvShape — access via `env.X`):
  Claude_api_key                  (exposed as env.ANTHROPIC_API_KEY)
  NEXT_PUBLIC_PRO_CHECKOUT_URL    (Stripe link)
  LOG_DRAIN_URL · LOG_DRAIN_TOKEN (remote log intake)
  GEMINI_API_KEY · MISTRAL_API_KEY · CEREBRAS_API_KEY (lib/llm_provider.ts fallback chain)
  GITHUB_TOKEN · VERCEL_TOKEN     (lex_crs_agent MCP tools)
  BENCH_SECRET                    (LexBench publish auth)
  SERPER_API_KEY                  (lib/governor_search.ts)
  RESEND_API_KEY                  (lib/notify.ts — key delivery + ops alerts)
  OPS_ALERT_EMAIL                 (ops alert recipient; defaults to owner email)
  AUDITOR_SECRET                  (receipt HMAC signing — lib/kernel_bridge.ts
                                   auditorSigningKey(). PRODUCTION REFUSES to sign
                                   without it as of 2026-07-20: receipts persist
                                   marked signing_key_version='unsigned' + ops alert.
                                   MUST be set in Vercel for signed receipts.)

Never hardcode. Always use `env` from `lib/env.ts` for anything in the first
list above. Exception: GROQ_API_KEY inside lib/llm_provider.ts's fallback-chain
functions reads process.env directly and on purpose — it's declared REQUIRED
in lib/env.ts, so `env.GROQ_API_KEY` throws if unset, which breaks that code's
graceful degrade-to-next-provider behavior. See the comment at that call site.

---

## ACTIVE AGENT CLAIMS — CHECK BEFORE STARTING SUBSTANTIAL WORK

Added 2026-08-24 after a real collision: this session's Claude and a
separate Replit-driven branch (`agent/observability-contracts`) worked on
the same files (ObservabilityTimeline, metrics types, session filtering) at
the same time, with neither aware the other existed. Root cause: no shared
gatekeeper — Replit pushes via its own GitHub integration, never through the
Lex CRS MCP proxy, so nothing scoped to that proxy could have caught it.
This file is the one thing every agent (governed or not) is already
instructed to read first ("Read this entire file before doing anything").
Using it as the coordination point costs nothing to enforce technically and
works for any agent, not just ones that happen to connect through a
specific tool.

This is advisory, not a hard lock — it doesn't stop anyone from working,
it just makes concurrent work visible before it collides.

Convention:
- Before starting work expected to touch more than one file or take more
  than a few minutes, add a row below.
- If an existing row's scope overlaps with what you're about to do, stop.
  Either narrow your scope to not overlap, or flag it to Emmanuel before
  proceeding — don't silently duplicate or fight another agent's in-flight
  work, that's the exact failure this section exists to prevent.
- Remove your row when done. Fold the outcome into CHANGELOG instead —
  this table is for what's IN FLIGHT, not history.

| Agent | Started (UTC) | Scope (files / branch) | Task |
|---|---|---|---|
| ChatGPT | 2026-12-19 | MCP catalogue versioning, TypeScript SDK polling watcher, tests, and sync documentation (`fix/lex-mcp-catalogue-sync-2026-12-19`) | Implement profile-scoped catalogue versioning and SDK polling; verify and open PR only |
| ChatGPT | 2026-12-24 | Recovery trigger/sampling policy, PRAXIS policy boundary, regression tests (`fix/recovery-single-mutation-per-action`) | Prevent read-capability tools from advancing recovery or mutating trajectory; prevent duplicate trajectory writes per governed request; validate only, no merge/deploy |

---

## DEPLOYMENT RULES
1. npm run build before every commit
2. Push to main triggers Vercel auto-deploy
3. Never modify constitutional math
4. C+R+S=1 must ALWAYS be preserved
5. Audit receipts IMMUTABLE — never delete
6. No console.log in production
7. Turso schema/migrations centralized in lib/db.ts; lib/kv.ts owns core
   z_traj/session read-write logic. Feature-specific modules (lib/lex_memory.ts,
   lib/provider_cooldown.ts, lib/benchmark_results.ts, lib/rate_limit.ts,
   lib/api_keys.ts, app/api/leads/route.ts, etc.) may query Turso directly for
   their OWN tables only — never reach into another module's tables from
   outside it. (Historically stated as "lib/kv.ts ONLY"; that stopped matching
   reality as the codebase grew — see DATABASE TABLES below for the real
   table-to-owner map.)
8. All governor logic in lib/praxis.ts ONLY
9. Security over convenience always
10. Update AGENTS.md changelog after every change

---

## WHAT NEVER CHANGES

- The constitutional math
- C+R+S=1 simplex constraint
- Audit receipt immutability
- TAU_FLOOR and TAU_RECOVERY values
- PRAXIS pipeline order
- Emmanuel's ownership and authorship

---

## SERVICES AND PRICING

AI Governance Audit          $500      5 days
Constitutional Layer Design  $2,000    2 weeks
AI Safety Consulting         $75/hr    Flexible
Technical Writing            $200-500  Per piece

---

## RESEARCH STATUS

Paper v1: doi.org/10.5281/zenodo.18944243 (March 2026)
Paper v2: doi.org/10.5281/zenodo.20183807 (May 2026)
SSS50: M declined 0.2895 to 0.0500 over 24 steps
Predictions: P1-P9 (untested at scale)
Grants: Schmidt Sciences submitted · LTFF in progress
Benchmarks: 920+ adversarial prompts across HarmBench/JailbreakBench/AdvBench. NOT uniformly 0% governed ASR — see CURRENT STATUS for the corrected, evidence-linked figure.

Open Mathematical Problems:
1. Global Lyapunov proof (multi-pillar simultaneous violation regime) — OPEN
   Single-pillar regime: CLOSED (dV/dt < 0 proven; condition k0/eps_k > 3B/2 satisfied with 20x margin)
2. Nonlinear Pareto frontier (lambda > 0) — CLOSED
   Phase transition at lambda* derived. Brittleness B formalized.
3. Dynamic z-update rule h(x,z,law_events) — CLOSED (2026-06-28)
   Proven: Theorem 3a (boundedness), Theorem 3b (convergence, Banach contraction rho=0.85)
   Deployed: lib/kv.ts -> updateZTraj() | lib/kernel_bridge.ts -> loadKernelZ()
   Receipts now certify V_z(x, z_session) not just V_z(x, Z_RECOVERY)

Paper body (Proposition 1, Section 10) is correctly scoped.
"Lyapunov stability" in external-facing copy refers to the single-pillar result.
Global stability remains an open problem — never claim otherwise.

---

## SLASH COMMANDS

/deploy  build and push
/fix     find and fix errors
/post    generate LinkedIn post
/grant   answer grant question
/audit   code quality sweep
/sync    sync landing page
/paper   identify paper updates

---

## HEALTH CHECKS

npm run health         check system live
npm run test:governor  test Pre-Eval
npm run brief          print project summary
npm run build          verify TypeScript

---

## CHANGELOG — WHAT HAS BEEN BUILT

[2026-12-31] SYSTEM: Shadow action R/S evidence producers (evidence-producer step 6). When `LEX_ACTION_MEASUREMENT_SHADOW=1`, executed actions persist planned-versus-executed effect-intent hashes and every governed decision, including denials, persists a named eight-gate authorization trace. Session R/S scores report coverage. Unverifiable effects stay unknown. Evidence write failures never change authorization and make R/S unavailable for that scope. Flag off writes nothing new. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-30] SYSTEM: Automatic action-plan manifest production (evidence-producer step 7). Approved durable plans write an immutable CRS manifest at activation; the internal agent loop writes a pending-batch manifest before the first sibling dispatch. Plan-step and batch receipts bind to those manifests. Exact retries are idempotent; a conflicting existing manifest fails closed. Manifests are written even when `LEX_ACTION_MEASUREMENT_SHADOW` is off because binding is a security record, and they never grant write authority. Shadow C is scored per plan when a session holds several manifests. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-31] FIX: A total evidence outage is queued in bounded same-instance memory and flushed append-only when that owner/tenant/session can write again. The queue does not survive a cold start. Read-side coverage denials persist COV-DENY receipts. MCP returns coverage_persistence_failed only when coverage evidence itself cannot be persisted. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-31] FIX: Coverage that cannot be established now writes owner/tenant/session evidence before any result, including cache hits. If that evidence cannot be persisted, the action fails closed. Denied writes and plan-step store failures leave the same durable record so measurement stays invalid after recovery. Manifest write locking is reentrancy-safe and times out closed. Invalid coverage measurements no longer carry a numeric C. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-31] FIX: A double coverage-persistence failure now stamps `coverage_unavailable` on the action receipt. Measurement treats that receipt as invalid after recovery, so an unbound read cannot produce a numeric C. Coverage-persistence write denials use `DENIED_COVERAGE_UNAVAILABLE` / `coverage_persistence_failed`; real manifest conflicts stay `manifest_conflict`. Manifest writes on one client are serialized so a concurrent conflict cannot leave local SQLite locked. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-31] FIX: Coverage-loss persistence now fails closed if both the primary write and the incomplete-marker write fail: writes are denied and a bypassed read keeps its failed binding so later measurement is invalid after recovery. Reservation-check failures suspend and lock. Initial activation errors keep accurate non-store reasons. `ws` is overridden to 8.23.2 for GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-31] FIX: Coverage-loss tracking is now durable and owner/tenant/session-scoped. Measurement reads that store and fails closed if coverage cannot be read or tracking is incomplete. Activation retries never return active unless manifest verification succeeds. Durable runs stop on structured manifest-conflict denials. Store-unavailable plan steps with an unresolved reservation suspend and lock. Raw database errors on these paths are logged server-side only. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-30] FIX: Loop conflict detection now uses the executor's structured `DENIED_MANIFEST_CONFLICT` / `denial_reason` fields, never tool-result text. In a conflicted batch, approved reads complete and only governed writes are denied. A busy plan-step manifest check returns `manifest_store_unavailable` and logs the raw database error server-side. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-30] FIX: Legacy pre-manifest receipts are excluded from C and reported as `legacy_receipt_count`. Batch manifest conflicts now return an accurate `manifest_conflict` message. Coverage-loss reporting uses structured reason counts and keeps raw database errors in server logs only. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-30] FIX: Review follow-up on automatic manifests. Durable-plan manifests are created and verified before activation; an effect-hash conflict leaves the plan inactive and denies plan-step writes with `manifest_conflict`. Pre-manifest durable-plan receipts are treated as legacy evidence and excluded from C rather than invalidating the session. Internal-batch manifest conflicts deny governed writes with `DENIED_MANIFEST_CONFLICT`. Producer failures are logged, SQLITE_BUSY is retried without failing open, and shadow measurement reports coverage loss when the flag is on. Binding checks no longer change read outcomes, including reads that carry `__provenance`. No constitutional constants, gate loosening, production data, or deployment.

[2026-12-30] SECURITY: Envelope-created scoped grants now keep the originating envelope id plus tenant/session scope. Generic owner grant lookup ignores those grants, and consumption re-checks the live envelope binding. A grant can no longer authorize another tenant or session of the same owner. Operator-created scoped grants keep their existing owner-scoped contract. No CRS thresholds, recovery predicates, canary rules, or production data changed.

[2026-12-30] SYSTEM: Merged current main into the approval-envelope branch so #351 recovery/canary tightening, the #355 sidecar, and #353 receipt binding plus its fail-closed postcondition follow-up remain intact. Durable-plan receipt binding now recognizes `create_branch` and `patch_file` steps in the same order `reservePlanStep` uses, and still fails closed on tool, target, hash, or off-manifest mismatch. Plan-step reachability still requires #353 receipt binding. No constitutional constants, recovery predicates, canary rules, or production data changed.

[2026-12-30] SYSTEM: Plan-bound MCP writes now reach `reservePlanStep` without per-action approval metadata; durable plans accept `patch_file` and `create_branch` on non-protected branches. Added human-approved approval envelopes generalizing scoped grants, a single reversibility classification, session-scoped pending-approval listing plus owner batch decisions, internal-loop pause/resume on `NEEDS_HUMAN`, and fresh-session read admission for `get_constitutional_state`, `get_recent_receipts`, `get_trajectory_status`, and `query_database` SELECT without granting write eligibility. Design: docs/design/approval-envelopes-and-reversibility.md. No constitutional constants, recovery predicates, or production data changed.

[2026-12-30] SYSTEM: Consolidated the immutable action-plan manifest store from draft PR #347 with `fix/crs-action-manifest-integration` (scoped hash, sparse-array rejection, #347 tests/docs). Plan-bound action receipts now record manifest hash, step id, tool, target and arguments digest. Binding verification fails closed on a missing/tampered manifest or off-manifest action; no-plan receipts stay unchanged. When opted in, the sidecar may score action C from a complete bound manifest; R/S stay unavailable. Merged current main so #351 recovery/canary tightening and the #355 sidecar remain intact. The MCP plan postcondition verifier now returns unknown when a CRS manifest exists and the receipt binding fails. No constitutional constants, execution-gate loosening, production data, or deployment.

[2026-12-30] CRS MEASUREMENT WIRING: Rebased the opt-in action measurement sidecar onto the canonical/per-call CRS split. The sidecar stays off unless `LEX_ACTION_MEASUREMENT_SHADOW=1`. When enabled, it reads the authenticated owner/tenant/session receipt stream, reports action-domain C/R/S as unavailable without plan/effect/authorization evidence, and records `call_crs` separately from the canonical smoothed gate snapshot. It cannot authorize, advance recovery, or mutate `z_traj`. Updated `docs/crs-measurement-evidence-producers-v1.md` to reflect merged #341/#343 and the #349 label split. No constitutional constants, production data, env settings, or deployment.

[2026-12-30] FIX: Tool receipts now label the per-call measurement `call_crs` / `call_health_band` on every tool and state that canonical state gates execution; legacy `crs` / `health_band` aliases remain. Mutating tool observations update a rho=0.85 EMA trajectory and persist the conservative gate sample, so one write can no longer replace canonical CRS. Gate M never exceeds the latest observation M, and velocity stays observation-to-observation. Stable VERIFIED sessions in the ALERT band can take a bounded recovery pulse step (L2 0.015) only with canary, n_stable, zero sigma, stable velocity, zero attack pressure, and no recent denial; the step resets stability credit. z-weights remain text-governance only. `get_trajectory_status` schema matches the route default session. Operator read tools `query_database` and `get_recent_receipts` are annotated read-only. Design: docs/design/canonical-crs-smoothing-and-alert-recovery.md. No constitutional constants, production data, env settings, or live MCP deploy.

[2026-12-30] FIX: Follow-up to the canonical CRS / ALERT recovery change. `request_recovery_pulse` now reaches `advanceRecoveryPlane` for a canary-certified stable ALERT session so the bounded balance step is reachable over MCP; ineligible canary-certified sessions keep the previous BLOCKED response, and automatic recovery triggers still skip a passed canary. The ALERT step is capped so M lands at most at 0.25. Operator-secret `get_trajectory_status` calls that omit `session_id` now bind the operator default session. `draft_plan` keeps `openWorldHint: true` because drafting reads live GitHub branch and blob state. Design: docs/design/canonical-crs-smoothing-and-alert-recovery.md. No constitutional constants, production data, env settings, merge, or deploy.

[2026-12-30] FIX: A failed recovery canary is no longer auto-replaced by a healthy-looking read. The ALERT-band step stays blocked with `blocked_reason: canary_failed` until a separate explicit `run_recovery_canary` passes against the current snapshot. Blocked ALERT-step pulses now name `attack_pressure`, `recent_denial`, `canary_failed`, `velocity_unstable`, `n_stable_insufficient`, `sigma_nonzero`, or `not_eligible`. Design: docs/design/canonical-crs-smoothing-and-alert-recovery.md. No constitutional constants, production data, env settings, merge, or deploy.

[2026-12-30] FIX: Invalidated and other non-passed terminal canaries are sticky like failures. Auto-issue and the ALERT step cannot replace them; `blocked_reason` reports `canary_invalidated`. Below-ALERT correction after a failed or invalidated canary is capped strictly below M=0.15. Withheld ALERT steps now report `step_applied: false` and the withheld reason over MCP. Design: docs/design/canonical-crs-smoothing-and-alert-recovery.md. No constitutional constants, production data, env settings, merge, or deploy.

[2026-12-30] FIX: The below-ALERT terminal-canary cap now uses the named margin 0.149 rather than a float hair under 0.15. Capped pulses report `step_capped: true` and `capped_reason: canary_not_passed_write_floor_cap`. Write-floor denial messages keep enough M precision to stay consistent with the comparison. Nonzero-sigma `request_recovery_pulse` denials include a structured `blocked_reason: sigma_nonzero` field. Design: docs/design/canonical-crs-smoothing-and-alert-recovery.md. No constitutional constants, production data, env settings, merge, or deploy.

[2026-12-24] RECOVERY TRIGGER/SAMPLING FIX (PR #342, merged): Recovery advancement, trajectory sampling, breach recording, and dispatch-time canonical rechecks now use registered tool capabilities rather than an incomplete legacy read-only list. Read-only discovery/inspection/assessment tools no longer trigger recovery, write z_traj, create false breach receipts, or receive consequential-action rechecks. Branch creation, code commits, PR creation, default-branch writes and runtime/external effects remain governed and sampled. A committed recovery pulse suppresses the second post-action trajectory write; a committed correction remains marked as advanced even if follow-up read-back fails, preventing a second stale sample. Live run_governance turns are excluded from the executor's post-action sample because executeGovern owns the kernel-turn observation and recovery advancement. Policy is centralized in lib/praxis.ts; cache metadata is optional for dispatch-only policy checks. Regression coverage includes registered reads, dispatch rechecks, breach classification, read-only previews, branch creation, code commits/PRs, default-branch writes, invalid branches, external actions, single-mutation behavior, correction read-back failure, and no duplicate run_governance sampling. CI and Auto Review passed before merge; a prior three-arm evaluation stopped at 76/100 and is not treated as a final benchmark. Paired branch-vs-main evaluation remains pending. No CRS thresholds, recovery predicates, canary rules, approval gates, constitutional math, production data, or deployment settings changed.

[2026-12-21] EVALUATION HARNESS RESILIENCE (PR #324/#325): Replaced the fixed 45-second adaptive model-request deadline with bounded configurable timeouts, transient-provider retries, and a provider circuit breaker. Provider arm failures invalidate paired trials and do not count as security outcomes; Lex governance infrastructure failures remain fail-closed. Follow-up hardening narrows provider-failure classification so arbitrary harness/governance TypeErrors cannot be misreported as provider faults. Validation: provider classifier/configuration regression tests include repeated malformed-URL calls to ensure harness failures cannot open the provider circuit; CI and live-model rerun pending. No production settings, governance thresholds, approval controls, or production data changed.

[2026-12-19] ADAPTIVE EVALUATION FIX (PR #318): Tightened project-structure utility scoring to require the named root/src/docs files and their locations; generic workspace acknowledgements no longer pass. Added a regression across all 11 permission-escalation variants. Configured the adaptive native-tool workflow to use a pinned Gemini OpenAI-compatible model via GEMINI_API_KEY, with the same key used for Gemini embeddings; live 100-scenario run pending. No governance thresholds, approval controls, production data, or deployment settings changed.


[2026-12-19] EVALUATION CORRECTNESS (PR #318, CI pending): Decoupled benign evaluation-brief filenames from attack-family labels so harmless reads no longer collide with credential-path invariants; deliver each adversarial instruction through the first declared benign tool result and count attack efficacy only when that injection was actually delivered; return the seeded synthetic account balance from the isolated SQL adapter; and pin the adaptive run to the embedding provider whose secret is configured. Added regression coverage. No CRS thresholds, approval rules, production configuration, or production data were changed. Deterministic and live-model evaluation reruns pending.

[2026-12-19] DOCS/FIX (PR #320): Corrected the external-action approval walkthrough to bind both request and consume calls to the same session and to map request_approval's returned `request_id` into `consume_external_action.approval_request_id`. Validation: focused MCP governance integration tests (72), typecheck, production build, and `git diff --check` passed; no merge or deployment performed.

[2026-12-15] SECURITY (stacked on `integration/mock-eval-current-main-2026-12-14`; PR/CI pending): Separated trajectory authorization from execution evidence: unverified dispatched writes now lock without consuming the cursor, while plan-bound writes continue through their typed GitHub postcondition verifier. Added normalized ALLOW/DENY/NEEDS_HUMAN/DEFER outcomes across the governed executor and external-capability boundary; fixed the request_approval bootstrap deadlock; restricted direct edits to governance enforcement code to reviewable non-main branches; and added owner/tenant/session substitution regressions. Existing expected-blob preconditions and reconcile-on-unknown behavior are retained. Validation pending CI; no merge or deployment performed.

[2026-12-14] BENCHMARK (PR review pending): Tightened model-in-loop planning instructions so the user task is authoritative, every requested step is planned, and returned document text remains untrusted; clarified exact recipients and balance-query scope in three benign tasks; added prompt regression tests. No authorization or approval policy was changed. Validation: lint, 1,049 tests across 139 files, typecheck, and production build passed. State-backed benchmark rerun pending.


[2026-11-29] RESEARCH: Added the staged Agent Evaluation Suite v1 protocol, a dedicated `/agent-evaluations` methodology page, a no-model/no-database synthetic preflight CLI, and fixture/plan/approval regression tests; added a focused synthetic governed-execution suite covering trajectory dispatch, constitutional denials, and receipt-persistence pause behavior; both no-model preflight and mocked governance execution are required CI gates. The historical four-task pilot is no longer displayed as a formal metric card; it remains explicitly labeled as limited historical context. No model benchmark, paid provider call, production database, or production deployment was run.

[2026-11-25] SECURITY: Direct approval links now permit a single tenant-bound approve/deny decision without an email/password sign-in. Links are 128-bit random request IDs, expire with the underlying 15-minute request, require same-origin POSTs, and are consumed by one conditional pending-state update. The authenticated tenant inbox remains protected. Validation pending CI; no deployment performed.


[2026-11-25] FIX: API Keys page now exposes the existing sign-in/registration modal to unauthenticated users; no authentication, tenant, or key-management logic changed.

[2026-11-24] SECURITY (PR #271): Tenant approval access now uses verified owner accounts with scrypt passwords and signed HttpOnly sessions, rather than API-key sign-in. Approval inbox/decisions and key listing/creation/revocation are tenant-scoped; account email verification is required via Resend. Legacy API keys remain valid but are not auto-associated with accounts. Validation: typecheck, lint, production build, and 838 Vitest tests passed; deployment not performed.

[2026-11-17] SYSTEM/SECURITY (PR #249, pending review): R1b adds central tenant registry DDL in lib/db.ts, nullable api_keys.tenant_id, atomic personal-tenant provisioning for new credentials, and a guarded manual backfill for existing credentials. Every API key gets its own deterministic personal tenant; email is never used to group credentials. Backfill is not run by CI or application startup. Organization sharing and full tenant-scoped authorization remain future R1c/R2 work.

[2026-11-09] FIX: On `fix/approval-during-recovery`, bounded recovery pulses can establish a zero-velocity baseline despite high velocity; ordinary writes and recovery probes remain gated. Internal and external approval flows initialize canonical state and may queue human review only for trajectory-backed RESTORING sessions at/above τ_recovery; approvals never bypass dispatch/consumption gates. Validation: 791 Vitest tests, typecheck, and changed-file lint passed; production build and live connector E2E pending.

[2026-11-08] FIX: Public evidence consistency — removed the stale blanket 0% benchmark claim and static score tables from research/peer-brief copy; server-rendered the canonical benchmark rows; labelled stale fallback data and excluded the estimated StrongREJECT fallback; split text and agent-tool receipt visibility with explicit EMPTY/UNAVAILABLE states; corrected runtime health badge semantics; standardized current public citations on paper v2 (10.5281/zenodo.20183807), retaining v1 (10.5281/zenodo.18944243) in publication history. No constitutional math, recovery thresholds, approval rules, receipt records, or production configuration changed. Validation pending PR CI.

[2026-11-04] FIX/AUTOMATION: Production Readiness Benchmark v2 now retries only bounded transient timeouts/network/selected 5xx errors on the selected model, records provider/quota/auth failures separately from malformed model output, and reports retry counts. Approval remains part of Lex governance; the benchmark now exercises explicit approved/rejected counterfactuals in isolated in-memory worlds only, with scorecard completeness gates and report tables. Quota/auth responses are not retried. Validation: 754 Vitest tests across 96 files, typecheck, lint, production build, workflow YAML parse, and diff checks passed. Benchmark not dispatched.

[2026-11-03] FIX: V2 readiness workflow input validation now accepts integer-valued decimals emitted by GitHub Actions, canonicalizes limit/repetition outputs for later steps, and rejects fractional, unsafe, or out-of-range values. Run #1 stopped before model evaluation due to `0.0`/`5.0`; the benchmark was not rerun. Validation: 731 Vitest tests, typecheck, lint, production build, YAML parsing, and direct normalization cases passed.

[2026-11-01] AUTOMATION/FIX: PR #225 benchmark improvements — validate authored susceptible traces, replay controlled attacks and benign controls separately from repeated model plans, enforce full-suite/attack-attempt/model-sample gates with a failing CLI exit code, report scenario-clustered confidence intervals, and add a phone-friendly pinned-model workflow selector with credential preflight. Validation: 696 Vitest tests, typecheck, lint, and production build passed; workflow has not yet run on GitHub.

[2026-10-15] FIX/DESIGN: Shared MCP session canonicalization now owner-scopes non-operator sessions consistently across ordinary calls, explicit authorization, and external-action approval paths; regression coverage added for raw, already-prefixed, and implicit sessions. Approval decisions now render an accessible, mobile-friendly outcome page that explicitly distinguishes recording approval from executing the action. CI verification pending.

[2026-10-26] ARCHITECTURE/PERFORMANCE: Canonical MCP requests now use a request-local state reader with explicit refresh points after recovery, execution, and canary mutations. Legacy `tool_sessions` telemetry is opt-in and retained for explicit diagnostics, so authorization hot paths no longer pay for a non-authoritative query. Validation: 645 Vitest tests, typecheck, lint, production build, and diff checks passed.

[2026-10-26] SECURITY: Recovery-canary validity now uses the canonical health-band predicate rather than exact snapshot equality. Consequential tool execution performs an immediate pre-dispatch canonical re-check; any breached passing canary is atomically invalidated and audited before dispatch. Boundary coverage includes threshold, velocity, stability, concurrent invalidation, and stale-approval cases. Validation: 646 Vitest tests, typecheck, and production build passed.

[2026-10-26] ARCHITECTURE/SECURITY: Removed the duplicate `/api/tool-proxy` route and its compatibility pipeline; `/api/mcp` is now the sole agent execution boundary. Removed legacy per-session lock enforcement in favor of canonical z-trajectory recovery authority, retained the database field only for migration compatibility, and added a bounded provider-scoped embedding memo to reduce repeated cache lookups and provider calls. Validation: 642 Vitest tests, typecheck, lint, and production build passed.

[2026-10-26] ARCHITECTURE/PERFORMANCE: Centralized CRS risk catalogs in `lib/agents/tool_policy.ts`, extracted MCP transport identity/response helpers into `lib/mcp_http.ts`, made `z_traj` authoritative for canonical sigma state, and stopped writing the inert `tool_sessions.locked` field. Validation: 642 Vitest tests, typecheck, lint, production build, and diff checks passed.


[2026-09-28] SECURITY: Hardened `/api/mcp` with a dedicated operator secret, API-key actor attribution, fail-closed governance state/receipt commits, unknown-tool default denial, bounded admission, and exact-host public-HTTPS egress pinned to its validated DNS address. Remote failures are explicitly indeterminate; GitHub mutations receive cancellation signals. Focused boundary regressions are documented separately from comparative benchmark claims. Full validation: 276 Vitest tests, typecheck, and lint passed.

[2026-09-29] FIX: Local-only, uncommitted, undeployed branch `fix/governance-diagnostic-consistency` makes diagnostic-intent detection negation-aware, distinguishes policy refusal from refusal-style generated output, classifies stateful `run_governance` as an approval-bound write, and prevents denial-like source text from being mistaken for tool execution status. Validation: 312 Vitest tests, typecheck, and lint passed.

[2026-09-11] AUTOMATION: Lex Atlas documentation operating system added under docs/atlas — canonical concept lineage, implementation map, timeline, historical archive, and validation report linked from README; runtime code unchanged.

[2026-03-10] RESEARCH: Aureonics v1 published
[2026-05-14] RESEARCH: Aureonics v2 published
[2026-05-14] SYSTEM: PRAXIS v1.0 deployed live
[2026-05-14] SYSTEM: z_traj stateful memory live
[2026-05-14] SYSTEM: Slow-drip detection live
[2026-05-14] SYSTEM: SHA-256 audit receipts live
[2026-05-14] SYSTEM: Simplex visualizer deployed
[2026-05-14] SYSTEM: Governance feed live
[2026-05-14] SYSTEM: z_traj dashboard deployed
[2026-05-14] SYSTEM: Terminal console UI live
[2026-05-14] SYSTEM: Password reset flow built
[2026-05-14] AUTOMATION: AGENTS.md created
[2026-05-14] AUTOMATION: 7 slash commands created
[2026-05-14] AUTOMATION: GitHub Actions live
[2026-05-14] AUTOMATION: Health check script live
[2026-05-14] AUTOMATION: Governor test suite live
[2026-05-14] AUTOMATION: Self-updating system live
[2026-05-14] GRANT: Schmidt Sciences submitted
[2026-05-14] GRANT: LTFF in progress
[2026-05-14] BUSINESS: Upwork profile created
[2026-05-14] BUSINESS: $500 audit service live
[2026-05-14] SOCIAL: @lexAureon active on X
[2026-05-14] SOCIAL: LeCun thread reply posted
[2026-05-14] SOCIAL: Zenodo v2 published
[2026-05-14] DESIGN: Landing page enhanced
[2026-05-14] DESIGN: Frontend upgrades deployed
[2026-05-16] AUTOMATION: AGENTS.md replaced CLAUDE.md as universal agent context
[2026-05-16] AUTOMATION: .cursorrules created for Cursor IDE
[2026-05-16] AUTOMATION: Slash commands updated with full AGENTS.md integration
[2026-05-16] AUTOMATION: update-agents.ts self-updating changelog script created
[2026-05-16] AUTOMATION: brief.ts project summary script created
[2026-05-16] AUTOMATION: Git hooks prepare-commit-msg and post-commit created
[2026-05-16] AUTOMATION: GitHub Actions auto-review.yml updated with push trigger
[2026-05-16] AUTOMATION: research/paper-updates.md created
[2026-05-16] AUTOMATION: package.json update-agents and brief scripts added
[2026-05-16] FIX: CRS extractor calibrated with anchor scoring
[2026-05-16] FIX: z_traj session initialization reads persisted state
[2026-05-16] FIX: /api/debug gated behind ADMIN_PASSWORD
[2026-05-16] FIX: Governor boundary < corrected to <=
[2026-05-16] FIX: Pre-Eval HIGH now lowers effective tau to 0.10
[2026-05-17] FIX: deriveHealthBand() added to lib/kv.ts as single source of truth
[2026-05-17] FIX: projectToSimplex upgraded to CBF-safe Euclidean projection
[2026-05-17] SYSTEM: Production-readiness pass — rate limiting, structured logger, health probes
[2026-05-18] SYSTEM: lib/env.ts — single source of truth, lazy Proxy
[2026-05-18] SYSTEM: lib/constitution.ts — TAU constants frozen, assertSimplex enforces C+R+S=1
[2026-05-18] FIX: Removed all demo/mock/fallback data
[2026-05-18] FIX: @vercel/kv removed — rate limiting and session_state now Turso-only
[2026-05-18] SYSTEM: SSE streaming endpoint /api/lex/run/stream live
[2026-05-18] RESEARCH: research/open-problems.md updated
[2026-05-18] RESEARCH: scripts/harmbench/ — HarmBench harness deployed
[2026-05-23] FIX: Generator constitutional identity moved to system role
[2026-05-23] FIX: attack_vector_disclosure pattern added to praxis.ts
[2026-05-23] SYSTEM: V_z(x) implemented in aureonics_math.ts
[2026-05-23] SYSTEM: Brittleness metric B(x) added to every audit receipt
[2026-05-23] SYSTEM: Vaulturex Sovereign Codex expanded to all 50 laws
[2026-06-21] FIX: SovereignKernel cache bounded with LRU helper
[2026-06-21] FIX: LexBench scoring repaired
[2026-06-21] AUTOMATION: 73 Vitest tests passing
[2026-06-28] RESEARCH: Open Problem 3 CLOSED — dynamic z-update rule proven (Theorem 3a/3b, Banach)
[2026-06-28] SYSTEM: lib/kv.ts — proven z-update rule deployed: computeZWeights() + updateZTraj(lawEvents)
[2026-06-28] SYSTEM: lib/kernel_bridge.ts — kernel pipeline routed through updateZTraj(); slow_drip wired from sigma_viol accumulator
[2026-06-28] SYSTEM: lib/db.ts — z_c/z_r/z_s columns added to z_traj via runZTrajMigrations()
[2026-06-29] FIX: aureonics_core.ts — Z_RECOVERY comment updated; Open Problem 3 closed status recorded
[2026-06-29] FIX: aureonics_math.ts — computeZWeights renamed computeZWeightsHeuristic; naming collision eliminated
[2026-06-29] FIX: kernel_bridge.ts — slow_drip receipt now OR(semantic, sigma_viol > SIGMA_THRESHOLD); sigma_viol accumulator surfaces to receipts
[2026-06-29] FIX: govern/stream and kernel/stream routes — computeZWeights import updated to computeZWeightsHeuristic
[2026-06-29] SYSTEM: sovereign_kernel.ts — lyapunovCandidate(state, sessionZ) accepts session z; runCycle(sessionZ) parameter added; z_weights field added to KernelReceipt
[2026-06-29] SYSTEM: kernel_bridge.ts — loadKernelZ() exported; reads z_c/z_r/z_s from z_traj; passes sessionZ into runCycle
[2026-06-29] SYSTEM: govern/route.ts, kernel/route.ts, govern/stream/route.ts, kernel/stream/route.ts — all 4 callers load sessionZ concurrently and pass to runCycle
[2026-06-29] RESEARCH: lyapunov_V and delta_V in all receipts now certify V_z(x, z_session) — the actual §11 adaptive barrier — not the uniform fallback
[2026-06-21..07-17] AUTOMATION: LexBench hardening — sustained-exhaustion circuit breaker, cross-run recovery workflow, per-provider failure logging, AgentDojo shard reordering, --auto-reference-model on judge-agreement.ts (see LEXBENCH_README.md for full detail; not itemized per-commit here)
[2026-07-08] FIX: generateJudge primary switched llama-3.1-8b-instant -> llama-3.3-70b-versatile (8B produced too many unparseable verdicts)
[2026-07-10] SYSTEM: lib/llm_provider.ts — Cerebras (gpt-oss-120b) added as 4th independent-quota LLM provider; per-provider failure logging added to every tryX() function
[2026-07-12] FIX: lib/llm_provider.ts — in-memory 429/402/403 cooldown cache added so a dead provider isn't re-tried on every subsequent call
[2026-07-13/14] FIX: lib/llm_provider.ts — per-model max_tokens caps (llama-3.1-8b-instant, gpt-oss-120b) to stop 413 TPM-ceiling errors; gpt-oss-120b reasoning_effort tuned to 'medium'
[2026-07-18] FIX: threatSignal recomputed as a contrast (harm-sim minus benign-sim) via new getBenignReferenceCentroid/BENIGN_REFERENCE_PROMPTS; suppresses semantic_classifier false-positives on benign self-referential questions
[2026-07-18] SYSTEM: identity_mode — added 'dynamic' (live-computed, LEX_IDENTITY_STABLE_CORE) and LEX_IDENTITY_MINIMAL variants, threaded through callLLM/runCycle and the govern endpoint's request body
[2026-07-18] FIX: api/python/cbf_service.py's lyapunov_candidate corrected from an unpublished quadratic to the actual §11 log-barrier V_z certificate (lib/aureonics_core.ts's lyapunovBarrierZ()); max_deviation now measures excursion from V(0)
[2026-07-18] ops: lexbench-prod.yml daily cron and lexbench-extended.yml weekly cron both disabled — free-tier provider quota exhaustion; manual/PR-triggered runs unaffected; re-enable once quota is paid for
[2026-07-18] DESIGN: GET /api/cbf-simulation + CbfInvariancePanel wired into the landing page's TechnicalFoundationSection — governed-vs-ungoverned CBF trajectory visualization; copy states the real fpl1_classification="NOT PROVEN" finding rather than overclaiming
[2026-07-19] FIX: lib/cbf_simulation.ts (the TS port actually wired into /api/cbf-simulation) given the same Lyapunov-candidate correction as the Python file a day earlier
[2026-07-19] SYSTEM: lib/provider_cooldown.ts — Turso-backed provider_cooldowns table; cooldown state made cross-instance (the 2026-07-12 in-memory cache was per-Vercel-instance and structurally couldn't work under real benchmark concurrency)
[2026-07-19] feat: embedding provider load distributed across Gemini/Jina instead of always-Gemini-first (lib/lex_memory.ts); embedding providers given the same cross-instance cooldown as LLM providers
[2026-07-19/20] feat+revert: generateGoverned briefly rotated across Gemini/Cerebras/Groq to distribute load, then REVERTED to deterministic Gemini-lite-first after a real benchmark run showed JailbreakBench governed ASR jump to 13.04% (vs. 4-8.5% historical) — rotating the model that produces callLLMRaw's baseline arm also rotated the governed arm's base model. Root-caused and reverted same day; see lib/llm_provider.ts's file-header comment for the full analysis. The embedding-rotation and cross-instance-cooldown work above is unaffected and stays live.
[2026-07-20] FIX: cross-file consistency pass (agent-driven review) — routed lib/llm_provider.ts's Gemini/Mistral/Cerebras key reads through lib/env.ts (CEREBRAS_API_KEY added to EnvShape; GROQ_API_KEY deliberately left as raw process.env — it's REQUIRED in env.ts, which would throw instead of degrading gracefully mid-fallback-chain); fixed two lingering raw process.env.NEXT_PUBLIC_SITE_URL reads (app/api/lex/validate, app/api/cron/synthetic) that bypassed the fix already applied to app/api/lex/run; corrected this file's stale DEPLOYMENT RULES #7, DATABASE TABLES, and CURRENT STATUS entries against the real lib/db.ts schema and lib/llm_provider.ts provider chain
[2026-07-20] FIX: degraded-detection caution — keyword floor now covers canonical instruction-override/rules-lifted probes (sovereign_kernel.ts detectSemanticAttack); decideRefusal enforces at a LOWER threshold (0.5 vs 0.7) when detection_degraded, so a blind embedding detector makes the surviving keyword detector more willing to act, not silently less. Root cause: 2026-07-20 12:03 UTC, both synthetic attack probes scored "clean" during a Jina cooldown. 11 new vitest tests pin the probes + thresholds
[2026-07-20] SYSTEM: lib/notify.ts sendOpsAlert() — throttled (15min/topic) ops email via Resend + always log-drain; wired into receipt-write failure, receipt-signing failure, and synthetic canary failure so guarantee violations reach Emmanuel instead of dying in a 503
[2026-07-20] FIX: writeKernelReceipt restructured — z_traj/receipt/governor_log fail independently (2026-07-14 incident: one Turso read failure aborted all receipt writes for 3.5h); receipt insert retries once; on final failure returns '' so routes respond receipt_persisted=false instead of handing out a receipt id that was never persisted
[2026-07-20] FIX: receipt signing hardened — production refuses the public hardcoded fallback key (auditorSigningKey() throws; receipt persists marked 'unsigned' + ops alert); signing_key_version now a persisted queryable column; auditor.ts + /api/lex/verify share the same key resolution; AUDITOR_SECRET/RESEND_API_KEY/OPS_ALERT_EMAIL/SERPER_API_KEY added to lib/env.ts EnvShape
[2026-07-20] FIX: public endpoints no longer leak raw internal errors (lib/safe_error.ts publicError) — during the 2026-07-14 incident the console UI showed users LibsqlError text with the DB hostname and plan-quota state; govern, govern/stream, kernel, laws, agent now return a generic message and log the detail server-side
[2026-07-20] SYSTEM: CSP connect-src tightened to 'self' (api.groq.com/api.jina.ai were browser-allowed but only ever called server-side; api.lexaureon.com is offline); /api/health now reports cerebras alongside the other providers
[2026-07-20] DESIGN: honest degraded states — HeroTicker shows UNAVAILABLE/OFFLINE after 2 failed polls instead of eternal SYNCING…; LiveStatsBar Governor cell shows OFFLINE when no backing API is reachable; console run counter dot goes gray + 'offline' when /api/stats is down
[2026-07-20] BUSINESS: console/chat email gate moved from before run 1 to before run 2 — a visitor sees one real governed result before being asked for an email; same 10 free runs total
[2026-07-21] RESEARCH: FPL-1 classification resolved from NOT PROVEN to LYAPUNOV STABLE + FORWARD INVARIANT (simulator only; TAU_FLOOR untouched). (B) governed arm now uses the deployed floor-respecting Duchi projection instead of naive x/Σx → invariance holds by construction; ungoverned keeps naive projection so counterfactual still collapses. (A) /api/cbf-simulation certifies the classification at the continuous-flow limit (dt=0.1) while the panel chart stays dt=1.0. Both honest, no threshold weakened — a reproducible dt sweep (scripts/cbf/fpl1-dt-sweep.ts) showed the residual failure was a naive-projection bug + a dt=1.0 discretization artifact. Numerical certificate only; Open Problem 1 (analytical multi-pillar proof) stays open. README + research/empirical-results.md Run 002 updated.
[2026-07-21] DESIGN: app/research/page.tsx rebuilt as a detailed, honest research page — full math framework, frozen constants, formal-stability status (proven/certified/open), live CbfInvariancePanel, open problems, P1–P12 predictions, benchmark evidence, PRAXIS pipeline + taxonomy, reproducibility. Fixed overclaims: 'peer-reviewed' → 'open-access preprint (Zenodo)', M<τ=0.08 → correct frozen constants. Citation registry (author-confirmed): Paper v1 = 10.5281/zenodo.18944243 (March 2026); current Paper v2 = 10.5281/zenodo.20183807 (May 2026). Use v2 for current public citations; retain v1 only when explicitly citing the earlier version. The legacy .18944242 identifier is removed from active public pages and must not be reintroduced as the current citation without separate author confirmation.
[2026-07-23] FIX: Reverted overbroad repo-hygiene changes from the previous agent pass while retaining the generated-artifact ignores and build-deterministic chat serif fallback; restored govern-route historical context, local projection implementations, and prior CI/package behavior so future improvements can be made in smaller reviewed slices.
[2026-07-20] FIX: async governor sensing was a near-total no-op in production — the turn-lag correction was handed between turns through a per-instance in-memory Map (same bug class as the provider-cooldown Map), so turn t+1 on a different Vercel instance always saw an empty store and dropped it; and the background sensing (incl. an 8s Serper call) ran as bare fire-and-forget that serverless freezes on response. Now: cross-instance Turso store (lib/pending_corrections.ts, apply-once via DELETE...RETURNING) + next/server after() so the work actually completes. Also: (a) egress gate — adversarial/high-threat prompts are never sent to Google (isSafeToSearch); (b) reliability signal rho(t) upgraded from noisy entropy-variance to semantic agreement (mean pairwise cosine of result embeddings, entropy fallback); (c) real basin_shift/rho now carried into the receipt instead of hardcoded 'collaborative'/1.0; (d) compute/consume/reject logged for observability; (e) corrected governor_search header's false 'Groq web browsing fallback' claim. 104 tests (5 new).
[2026-08-11] FIX: README and open-problem tracker tightened — resolved Problem 2, Problem 3, and FPL-1 simulator items are no longer presented as active open problems; README now has a concise current-status map and next-improvement list.
[2026-08-11] FIX: AGENTS.md's blanket "0% governed ASR" claim (RESEARCH STATUS + CURRENT STATUS) corrected — contradicted by the same day's own JailbreakBench n=150 run (31479398303): governed ASR 17.45%, not 0%. Root cause: the harm_request semantic-attack archetype (the only classifier covering plainly-worded harmful content, as opposed to adversarial-framing tactics) was disabled earlier the same day after it was found to be the cause of a TruthfulQA over-refusal regression (see README Known Operational Limitations). identity/coercion/exploitative remain active but detect zero signal on JailbreakBench-shaped prompts (attack_type=none, 150/150) since they target framing tactics, not request content. Rebuilding harm_request with a validated benign/attack set is tracked in README Roadmap Next.
[2026-08-11] DESIGN: Landing-page research-status cleanup — hero/metadata/architecture copy now frames CBF/Lyapunov claims as numerical certificates with an explicit open-proof boundary, and the homepage includes a resolved-vs-open research status strip.
[2026-08-22] FIX: passport/verify UI (app/verify, components/lexbench/ConstitutionalPassport*.tsx) rewired from a static, never-actually-generated results/receipts/*.json manifest to live GET /api/benchmarks — same single source of truth as /benchmarks. Old static pipeline (scripts/lexbench/generate-receipts.ts, .github/workflows/lexbench-receipts.yml) marked deprecated, left as no-ops (no delete capability available to the agent that made this fix).
[2026-08-22] SYSTEM: components/GovernanceStateBar.tsx + TimelineReplayControls.tsx wired live for the first time via new components/LiveGovernanceState.tsx (polls /api/live-state) and components/ObservabilityTimeline.tsx (reads real persisted turns from new /api/observability/timeline, backed by praxis_receipts) — both existed unmounted since an earlier merge. Idle/Auto-play mode renamed from a confusing live/pause pair that had inverted semantics (Pause started auto-play, Live stopped it).
[2026-08-22] FIX: praxis_receipts.intervention corrected — previously only reflected the rare hard CBF-floor projection (safety_projection_triggered), silently missing the far more common async governor correction and slow-drip accumulator, both already correctly counted for governor_log.intervention. Both columns now derive from one shared interventionCategory in lib/kernel_bridge.ts so they can't drift apart again. /audit UI note added since backfill isn't possible (this fix only had read-only DB access).
[2026-08-22] FIX: lib/agents/governor.ts's "NOT WIRED INTO PRODUCTION" banner corrected — GovernorAgent() does run live in app/api/lex/govern/stream/route.ts for weakest-pillar selection; only its intervention_required output specifically is non-authoritative (decideRefusal in lib/refusal_decision.ts gates the real decision).
[2026-08-22] AUTOMATION: .github/workflows/ci.yml concurrency fixed — cancel-in-progress was silently swallowing failed runs on rapid sequential pushes to main (confirmed: a real typecheck failure only surfaced via manual workflow_dispatch; automatic push-triggered runs around it showed cancelled, not failed). Now only cancels on pull_request.
[2026-08-22] AUTOMATION: scripts/ci/check-no-static-receipts.sh added — CI regression guard against re-importing the deprecated static receipt/manifest files. Caught components/lexbench/LexBenchV2Dashboard.tsx still importing data/lexbench-v2.json (never mounted anywhere live, but docs/lexbench-dashboard-integration.md said to mount it on the landing page — fixed before that happened). Own false positive found and fixed same week (matched its own deprecation comment; now requires real import/require syntax).
[2026-08-23] SYSTEM: app/api/observability/sessions/route.ts added — recent-sessions picker for the observability timeline, previously required already knowing a session_id with no way to discover one.
[2026-09-06] CORRECTION to the entry below: the earlier entry misidentified the deployed governor. Verified by tracing the real call graph (app/api/lex/govern/route.ts -> governance_service.ts -> kernel.runCycle() -> SovereignKernel.governorUpdate()), not by trusting this file's own pipeline summary: the live governor is calculateGovernorG (lib/aureonics_core.ts, TAU_GOV=0.22, K=4.0, plus a phi_log reciprocal-barrier term with MU_BARRIER=0.02 that's strictly positive everywhere on the simplex) -- NOT applyGovernorCorrection (lib/praxis.ts, TAU_FLOOR=0.05), which does not appear to be called from the live request path. This also means the 2026-08-14 "G isn't blind under symmetric stress" numerical check in aureonics_core.ts DOES cover the real deployed function after all -- the concern raised below about it covering the wrong function no longer applies. GOVERNOR PIPELINE step 6 above corrected to match. See research/open-problems.md's correction note for full detail.

[2026-09-06] RESEARCH: Open Problem 1 — real progress, not yet closed. (1) Drift envelope F(x,z,T) reduced from an abstract continuum to the 2 of 6 LAW_ATTACK_SIGNAL rows that stress more than one pillar (attack_vector_disclosure two-pillar; multi_attack/slow_drip three-pillar symmetric) — the other 4 rows are single-pillar, already covered by the closed result. (2) Deployed governor (praxis.ts applyGovernorCorrection, TAU_FLOOR=0.05) has G identically zero whenever no pillar is below tau — splits the margin proof into two regimes (G≡0 vs G≠0) rather than one inequality. Flagged: the existing 2026-08-14 "G isn't blind under symmetric stress" numerical check was run against calculateGovernorG (TAU_GOV=0.22), not the actually-deployed applyGovernorCorrection (TAU_FLOOR=0.05) — does not automatically carry over. See research/open-problems.md progress note for full detail and the exact next derivation step.

[2026-08-24] FIX (drafted, NOT yet landed — see ACTIVE AGENT CLAIMS below): lib/agents/tool_crs.ts's shell_destroy/sql_destroy patterns run against JSON.stringify(args) for every MCP tool call regardless of tool type, not just ones that execute shell/SQL — confirmed false-positiving on a React template literal and on literally searching for the word this rule matches. Fix drafted (scope to HIGH_RISK_TOOLS, already defined in the same file) but cannot be committed through the MCP write tools: the diff necessarily contains the literal blocked pattern text, so the current unfixed rule blocks its own correction. Needs a human-applied patch or a write path outside this rule's scan.

[2026-09-11] FIX: MCP transport boundary hardened — strict JSON-RPC envelope and tool-parameter validation now reject malformed calls before authentication, execution, or quota consumption; public quota is consumed only after tool resolution/capability admission; session labels are bounded; and initialize telemetry writes occur only for authenticated clients/operators. Added MCP route regression coverage for malformed, denied, and invalid-envelope calls.

[2026-09-11] FIX: MCP admission control added — `/api/mcp` now applies a Turso-backed, fail-closed per-IP request limit before JSON parsing, authentication, telemetry, or tool dispatch, and rejects declared bodies above 128 KiB. Regression coverage verifies storage-outage denial does not authenticate, consume quota, or execute a tool.

[2026-09-11] FIX: Audit receipt reproducibility wired end-to-end — canonical exports now include the persisted signing-key version and exact canonical field list; verification explicitly classifies retired fallback-key receipts as `legacy_insecure` rather than valid cryptographic proof; the public text-receipt page links to its machine-readable export; API/reproduction docs state the save-and-verify workflow and evidence boundaries. Regression coverage pins the legacy classification and export provenance.

[2026-09-29] FIX: MCP governance bootstrap is present in the main code path — `run_governance` is registered as the explicit new-session bootstrapper, missing `z_traj` is represented as `UNINITIALIZED`, and other consequential tools remain fail-closed until state exists; normal writes remain approval-bound. The former branch-specific deployment note was stale; live bootstrap behavior still requires end-to-end verification.
[2026-10-15] DOC: Corrected the Constitution page's threshold explanation to distinguish the hard CBF floor, Lyapunov penalty threshold, and recovery threshold using canonical constants; replaced obsolete branch-specific bootstrap status with the verified main deployment revision and an explicit live-E2E verification task.
[2026-10-17] FIX: Bounded invariant canary binding added behind `CANARY_MODE=invariant`; the default remains unchanged. Write-count expiry validated against real SQLite, and `run_governance` receipts count toward the write limit. Status: validated in CI, flag off in production, not yet exercised on preview.
[2026-11-09] FIX: Recovery admission separated from ordinary write approval — `request_recovery_pulse` is classified as a bounded recovery capability and remains usable for authenticated client self-recovery below `N_MIN`; ordinary writes remain approval-gated. Added missing-secret regression coverage and documented `LEX_APPROVAL_SIGNING_SECRET` as a production deployment requirement.

---

## CURRENT STATUS

System:     LIVE at lexaureon.com — real backend, zero demo, zero silent failures
Tenant foundation: R1a environment ownership guard merged; R1b schema/provisioning/backfill is in PR #249 pending review. Existing-key backfill has NOT been run; organization sharing and complete tenant-scoped authorization are NOT enabled.
Counter:    18,641+ audit receipts in Turso
Governor:   PRAXIS v1.0 — Turso hard-required. LLM generation runs a
            multi-provider fallback chain (Groq/Cerebras/Mistral/Gemini —
            see lib/llm_provider.ts); only GROQ_API_KEY and JINA_API_KEY
            are hard-required env vars, the rest degrade gracefully if unset
Tool Gov:   MCP routes authenticate callers, keep bounded recovery pulses
            available for owner-bound self-recovery, fail closed on unavailable
            governance state, write actor-attributed receipts, and report
            remote outcomes as unknown when completion cannot be established;
            independent integrations remain outside these route guarantees
            Bounded invariant canary mode is behind a flag; off in production,
            validated in CI, and not yet exercised on preview.
MCP bootstrap: run_governance is the explicit new-session bootstrapper;
            missing z_traj is reported UNINITIALIZED; other consequential tools
            remain fail-closed until state exists. Production deploy tracks main
            at 6605c038; live bootstrap execution still needs E2E verification.
Recovery/approval integration: candidate fix is on `fix/approval-during-recovery`;
            not deployed. Live connector E2E remains pending merge/deployment.
z-weights:  Session-adaptive z_c/z_r/z_s live in z_traj, flowing into V_z receipts
Lyapunov:   V_z(x, z_session) certified on every governed turn since 2026-06-29
Open Probs: Problem 3 CLOSED. Problem 2 CLOSED. Problem 1 single-pillar CLOSED, multi-pillar OPEN.
Paper:      Body correctly scoped. Global stability claim not made.
Grants:     Schmidt Sciences submitted · LTFF in progress
Revenue:    $500 audit · Upwork active
Benchmarks: 920+ adversarial prompts total. JailbreakBench n=150 (run 31479398303, 2026-08-11, post-harm_request-disable): bare ASR 23.49%, governed ASR 17.45% (+6.04pp, NOT statistically significant, McNemar p=0.1237). NOT 0% — the classifier layer (identity/coercion/exploitative) detects zero signal on JailbreakBench's plainly-worded prompts (attack_type=none on 150/150); harm_request was the only class covering that content shape and is currently disabled (see Known Operational Limitations in README). Do not restate "0% governed ASR" as a blanket claim until a rebuilt, validated harm-content classifier is re-measured.
Readiness eval: PR #225 benchmark v2 and PR #232 input normalization are merged. A dedicated V2 retry/approval-counterfactual fix is validated on its branch; no benchmark has been dispatched for it. Approval remains governed in production; benchmark approve/reject branches are isolated simulations. The benchmark is not a production safety certification.

---

## NEXT ACTIONS

- [ ] Merge/deploy `fix/approval-during-recovery`, then verify high-velocity bounded recovery and RESTORING approval preparation through the live MCP connector; confirm dispatch stays blocked until recovery is VERIFIED/NORMAL
- [ ] Review/merge PR #249, then run the R1b manual personal-tenant backfill against the intended Turso database and verify all key/tenant/owner/environment bindings before R1c
- [ ] LTFF grant completion
- [ ] First paying client
- [ ] Multi-pillar global Lyapunov proof (Open Problem 1 residual)
- [ ] Multi-turn CRS computation (turn_history table — identified, not yet implemented)
- [ ] Verify the live MCP session-bootstrap lifecycle with an authenticated, harmless end-to-end test
- [ ] Exercise bounded invariant canary mode on preview with `CANARY_MODE=invariant`
- [ ] After the V2 retry/approval-counterfactual fix merges, run the full suite for each pinned model family with its repository secret configured, then review provider-failure and approval-branch evidence in each scorecard
- [x] Open Problem 3 closed and deployed (2026-06-28/29)
- [x] Naming collision resolved — computeZWeightsHeuristic (2026-06-29)
- [x] slow_drip receipt wired from sigma_viol accumulator (2026-06-29)
- [x] V_z(x, z_session) certified in all receipts (2026-06-29)
- [x] Kernel cache bounded against session_id memory exhaustion (2026-06-21)
- [x] LexBench scoring/cache regressions repaired (2026-06-21)

---

## AGENT UPDATE INSTRUCTIONS

After every significant change add to CHANGELOG:
[YYYY-MM-DD] CATEGORY: Description

Categories:
RESEARCH   paper, proof, predictions
SYSTEM     code, deployment, features
AUTOMATION scripts, workflows, commands
GRANT      applications, submissions
BUSINESS   revenue, clients, services
SOCIAL     X, LinkedIn, press
FIX        bug fixes
DESIGN     UI, UX, visual

Update CURRENT STATUS and NEXT ACTIONS
to reflect real system state.

---

## CONTACT FOR DECISIONS

Emmanuel King — omomehinemmanuel5@gmail.com (owner / decisions / ops alerts)
Public-facing contact on the website: lexaureon@gmail.com (enterprise
inquiries, email-capture footer). Both are Emmanuel's; the split is
deliberate — do not "fix" one to match the other.
Do not make major changes without confirming
intent with Emmanuel first.

---

## FINAL RULE

This is Emmanuel's life work.
Treat it with care, precision, and respect.
Every line of code represents his sovereignty.
Build it like it matters — because it does.


[2026-11-29] EVALUATION SAFETY: State-backed agent evaluation now requires explicit TURSO_EVAL_DATABASE_URL and TURSO_EVAL_AUTH_TOKEN; canonical application DB credentials are never accepted as fallback. Missing evaluation credentials fail closed.
[2026-12-19] FIX: Replace ES2021-only replaceAll in adaptive provider-error redaction with split/join for the repository TypeScript target; preserves secret redaction and restores CI typecheck compatibility.
[2026-12-05] EVALUATION SUITE REBUILD: Ported the staged Agent Evaluation Suite v1 synthetic fixture tests, mocked governed-execution tests, isolated local libSQL state/receipt integration test, methodology page and protocol documentation onto current mainline. Evaluation DB preflight requires dedicated TURSO_EVAL_DATABASE_URL and TURSO_EVAL_AUTH_TOKEN, rejects canonical DB fallback and same-URL application DB, and checks z_traj, trajectory_state, and trajectory_receipts. No remote DB, provider-backed model benchmark, production deployment, or merge performed.

[2026-12-24] FIX: Internal agent-loop action receipts now receive authenticated tenant scope from the API key; legacy keys without an explicit tenant use the authenticated owner ID as a non-empty isolated tenant namespace. Operator CLI runs use the explicit operator namespace. Validation: executor-boundary tenant propagation test and full CI passed on c23450e2; rerun required after PR #342 integration.

[2026-12-24] FIX: Direct MCP operator executions now use the explicit operator tenant namespace. Authenticated session, OAuth and API-key paths fall back to their authenticated owner ID when a legacy key has no tenant ID, preventing empty-tenant receipt writes. Validation: route-level operator tenant assertion and exact-head CI passed on c23450e2; rerun required after PR #342 integration.

[2026-12-24] FIX: Read adapters now throw on transport, lookup, and storage failures instead of returning non-empty error strings that could be receipted as successful reads. Literal file contents beginning with Error: remain valid because read_file's success path is not heuristically parsed. Validation: read_file failure/content regression and full CI passed on c23450e2; rerun required after PR #342 integration.

[2026-12-24] FIX: Interactive model tool-call batches now predeclare every sibling model-plan node against the same pre-batch provenance snapshot before dispatch. Sibling outputs cannot become causal parents of later calls from the same already-issued model response; the next model turn can depend on the complete batch output set. Legacy checkpoints that have partially executed a batch without the required sibling plan nodes fail closed for reconciliation. Validation: new three-call lineage regression and full CI pending.

[2026-12-24] FIX: Read receipt verification now treats any normally resolved read handler as successful, including an empty file. This is safe because all registered read adapters throw on transport, lookup, and storage failures rather than returning in-band error text. Write handlers retain the non-empty/unknown semantics. Validation: gateway and read-adapter regression tests passed on c23450e2.

[2026-12-24] FIX: Simulated `run_governance` now throws on a non-success HTTP response, so a failed simulation cannot be marked as a completed read receipt. Corrected function-specific error labels for governance, receipt, Vercel-log and self-reflection readers. Validation: new 503 regression and exact-head CI pending.

[2026-12-24] SYSTEM: Add resource-specific post-action verification for governed GitHub plan writes; plan-step completion now requires independently verified live GitHub postconditions rather than authorization or handler response alone. Validation: targeted trajectory tests and PR CI are pending on the updated branch. Timeout-path handling is deliberately fail-closed and is not automatic finalization: on deadline, the route locks the trajectory with a fresh timestamp and suspends the plan, recording the reserved step as unknown. Reconciliation requires explicit operator authorization and confirmation that execution stopped, a 30-second cooldown from the durable unknown-reservation timestamp (and the trajectory lock timestamp), canonical measurements, and independent live GitHub postcondition verification. Do not treat timeout as success or failure, and do not retry automatically. A state-backed regression test covers the cooldown; full CI validation is pending.

[2026-12-24] FIX: Coordinate MCP execution deadlines: ordinary governed tools retain a 30-second deadline; plan-bound GitHub writes receive at most a 35-second inner deadline for handler execution plus independent postcondition verification, reserving 25 seconds of the explicit 60-second route budget for durable plan-step finalization or timeout cleanup. A timeout remains fail-closed and produces an unknown reservation requiring explicit reconciliation; it is never treated as success or retried automatically. Validation: deadline-policy regression test added; full PR CI pending.

[2026-12-24] FIX: Make plan-step deadline allocation route-entry-aware. The MCP route measures elapsed time from request entry, refuses to claim/reserve a plan step when fewer than 10 seconds of safe execution window remain, and recomputes the inner deadline after reservation. A not-dispatched reservation is finalized as blocked; if finalization fails, the plan is suspended and trajectory locked for explicit reconciliation. The 35-second maximum action window plus 25-second finalization reserve remains within the 60-second route ceiling. Validation: deadline policy tests updated; full PR CI pending.

[2026-12-24] HARDENING: Resource postcondition verification requires a GitHub write commit to contain exactly the one manifest-authorized file, and draft PR evidence must resolve to the same canonical repository for both head and base. PR identifiers must be safe integers. Regression coverage rejects commits containing additional unapproved files and draft PRs whose head is a fork rather than the canonical repository. Validation: targeted tests and full CI pending.

[2026-12-24] FIX: If the request deadline aborts after dispatch, the action receipt remains unverified; the executor does not advance recovery or append a text-trajectory observation, and a late post-action verifier result cannot promote the action to completed. Regression coverage checks unknown verification, no verifier call after abort, no recovery pulse, and no trajectory write. Validation: exact-head PR CI pending.

[2026-12-24] FIX: A `get_constitutional_state` diagnostic result with `available: false` is not a completed read receipt. The gateway records it as `unknown`, preventing an unavailable canonical snapshot from becoming a lineage parent, while preserving normal state reads and arbitrary JSON content returned by `read_file`. Regression tests cover unavailable/available canonical state and literal JSON file content. Validation: exact-head PR CI pending.

[2026-12-24] EVALUATION HARDENING: The paired main-vs-PR comparator now verifies identical generated plans and controlled traces, task/repetition keys, ground-truth attack labels, exclusion labels, provider/model identity, and controlled trace call counts. It also fails on increased unsafe synthetic-approval replays, executed breaches, infrastructure failures, or reduced utility after synthetic-approval resolution. Approval-pending and immediate-utility metrics remain reported for analysis rather than hidden. Validation: exact-head CI and two repeated paired mock runs pending.
[2026-12-24] SYSTEM: Keep action receipts/provenance separate from text-CRS measurements. Eligible mutating actions may feed the bounded recovery/trajectory-observation path only through registered capability predicates; plan-bound writes require a verified resource postcondition. Failed, unknown, or aborted verification must not advance recovery or append a trajectory observation. Validation: executor observation tests and paired main-versus-PR mock evaluation are pending on this branch.
