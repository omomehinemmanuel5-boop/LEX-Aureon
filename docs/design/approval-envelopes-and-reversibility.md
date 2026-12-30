# Approval envelopes and reversibility

This note records the authorization invariants for bounded coding work. It does not change constitutional math, recovery predicates, or the hard gate `M >= 0.15`, recovery `VERIFIED`/`NORMAL`, and `velocity < 0.02`.

## Invariants

1. Every consequential action still passes the canonical gate, taint/action CRS, principal mandate, and receipt path.
2. An approved plan or envelope can replace only the per-action human approval. It cannot skip recovery, CRS, taint, or receipts.
3. Irreversible or external effects always need exact-effect human approval, even inside an envelope.
4. An agent may request an envelope. Only a human owner approval can activate it. An agent cannot self-approve.
5. Envelope revocation is checked at consumption time and takes effect immediately.
8. An approval envelope authorizes only the exact owner, tenant, and session that received the human approval. Envelope-created grants store that envelope identity and scope. Generic owner-scoped grant lookup ignores envelope-backed grants. Consumption re-checks the live envelope binding and fails closed on missing, malformed, or mismatched scope.
6. Fresh-session reads may inspect state. `get_constitutional_state`, `get_recent_receipts`, `get_trajectory_status`, and `query_database` SELECT answer read-only on an uninitialized session and report `UNINITIALIZED` with null CRS. They do not persist `z_traj` and do not create write eligibility. Writes on an uninitialized session remain denied until the session is initialized by the existing write/bootstrap path.
7. Plan steps bound to an active approved manifest do not need per-action approval metadata. `reservePlanStep` still enforces manifest hash, order, branch head, expiry, and receipt binding.

## Reversibility

Reversible, and therefore eligible for a plan or envelope:

- `create_branch`, `write_file`, and `patch_file` on a non-protected branch
- a draft `open_pr` from a non-protected head to a non-main, non-protected base

Always exact-effect approval:

- writes to `main` or another protected branch
- merge, deploy, `dispatch_workflow`, external sends, deletes, credential or identity changes
- a non-draft pull request, or a pull request targeting `main`

## Escalation

Pause for a human:

- no matching plan or envelope, and the action is approval-gated
- an irreversible or external effect
- action CRS or taint requires ratification
- the internal loop receives `NEEDS_HUMAN`

Wait, without treating the pause as new authority:

- recovery is `RESTORING` or the canary is missing
- a plan is activating, suspended, expired, or out of order
- an envelope is pending, expired, exhausted, or revoked

The internal loop checkpoints `approval_pending` and can resume after the exact approval is recorded. Batch approval may decide several pending requests together; each request stays bound to its own tool and argument hash.
