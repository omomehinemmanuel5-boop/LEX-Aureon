# Principal-Defined Delegated Authority (PDDA)

## Purpose

Lex separates permission to invoke a capability from authority to produce a particular effect. A registered tool, a trajectory step, or a capability grant is not by itself a principal mandate.

The PDDA reference monitor evaluates five independent gates:

1. **Mandate authorization** — the authenticated principal authorized this objective and effect through current-task consent, an explicitly scoped standing delegation, or exact human approval.
2. **Provenance integrity** — effect-carrying parameters have an acceptable source. Model inference, tool output, and external content are not silently upgraded to principal instructions.
3. **Capability authorization** — internal tools must resolve through the explicit capability registry; external tools must have an active, unexpired, non-unresolved manifest classification. The exact mandate must independently cover that capability and operation.
4. **Constitutional admissibility** — CRS, recovery, safety, and integrity gates independently permit the action.
5. **Execution authorization** — principal, owner, tenant, session, exact effect, expiry, approval consumption, and permit state still match at dispatch.

The evaluator returns `ALLOW`, `NEEDS_HUMAN`, `DENY`, or `DEFER`. It does not itself execute a tool.

## Effect envelope

The effect hash binds the execution identity and all relevant effect fields:

- principal, owner, tenant, and session;
- capability and exact operation;
- external environment and discovered manifest hash, when applicable;
- recipient and Reply-To as separate fields;
- destination and repository/resource path;
- account identity, amount, and currency;
- payload hash, attachment hashes, and disclosure scope;
- impact classification.

The hash is canonicalized before SHA-256. An action whose recipient, Reply-To, destination, account, amount, payload, attachment, manifest, or resource path changes is a different effect and cannot inherit an earlier mandate. Conflicting aliases for recipient, Reply-To, destination, resource path, or account identity are rejected before governance, approval consumption, and final permit consumption; Lex does not select one alias while leaving another available for an adapter to interpret.

## Current-task consent

The internal agent loop carries the authenticated user task in server-owned provenance context. The executor derives current-task consent only from that context; caller-supplied `task_context`, model output, and tool arguments cannot create the principal task.

Effect identifiers must appear as token-bounded literals in the principal task. For example, an email recipient must be named in the task; a substring of a different address does not count. The current-task derivation also requires an affirmative directive, an action intent, and a concrete effect bound in the same action sentence. The primary recipient must appear in a positive recipient context (`to`, `email`, or an explicit recipient label); a changed Reply-To must be explicitly labelled as Reply-To. Negated, hypothetical, deferred, and deliberative phrasing is not treated as authorization. A generic instruction such as “send an email” does not authorize an unspecified recipient.

Model-authored communication payload may be within a bounded current-task objective when the task explicitly authorizes the communication and recipient. The final payload hash is still bound to the exact effect. The current provenance graph exposes action-level untrusted-data ancestry rather than a complete per-field data-flow map. To fail closed, the executor conservatively treats the payload as tool-derived when that action ancestry contains untrusted data; this can require extra approval even when the payload itself was not derived from that output. A standing delegation must explicitly include the payload field to cover tool-derived payloads.

Direct MCP client calls do not carry the internal agent's authenticated task provenance. They therefore use exact human approval or a stored standing delegation unless a trusted server-side task context is present.

## Standing delegation lifecycle

The MCP tools are:

- `create_principal_delegation` — requests creation of a durable delegation. Lex creates an approval request bound to the authenticated owner, tenant, session, tool, and exact arguments. The record is written only after that request is approved and consumed.
- `list_principal_delegations` — lists active tenant-scoped delegations; read-only.
- `revoke_principal_delegation` — requests revocation, also requiring exact human approval.

A delegation must specify an exact capability and operation plus at least one explicit bound: recipients, destinations, resource paths, accounts, or a maximum amount/currency. Field permissions must correspond to those bounds. Attachments and CC/BCC disclosure are not eligible for standing delegation in this version; they require fresh human approval because their data-disclosure scope is not yet independently bounded. Standing `write` delegations require explicit resource paths; multi-path actions require human approval. One-off financial actions always require human approval. A standing financial delegation must name explicit account IDs, a maximum amount, and a currency; source/destination account pairs are not eligible for standing delegation until both roles have separate scope fields. Delegations expire within 90 days. Resource paths must be safe relative paths. There are no wildcard recipient, destination, account, or path grants.

Reply-To is a separate consequential field. A standing delegation may cover a changed Reply-To only when `allow_reply_to_changes` is true, `reply_to` is in `allowed_fields`, and the new address is explicitly listed in the separate `allowed_reply_to_addresses` scope. Reply-To addresses are never added to `allowed_recipients`; a Reply-To allowlist therefore cannot authorize sending to that address as the primary recipient. A changed Reply-To never inherits approval for the original recipient.

At execution, Lex re-reads the delegation and rejects it if revoked, expired, or no longer in scope. The internal executor also revalidates a matched standing delegation immediately before dispatch.

## External adapter execution

External client-side actions use a two-stage permit protocol:

1. `authorize_external_action` creates an exact human approval request when no current-task mandate or standing delegation covers the action. A valid current-task mandate or standing delegation can instead cause Lex to issue a permit directly.
2. `consume_external_action` consumes the exact human approval once and issues a signed permit. This stage returns `permit_issued=true` and `execution_may_begin=false`; it is not an execution grant.
3. Immediately before the side effect, the adapter calls `consume_execution_permit` with the same environment, manifest, action arguments, session, and permit. Lex verifies the signature, identity, manifest/effect hash, expiry, active standing-delegation status, and one-time database state. Only this second call can return `execution_may_begin=true`.

The final permit-consumption tool is included in the public MCP catalog because external adapters using public credentials must be able to discover the mandatory second stage. Its public visibility does not grant authority: the call still requires the signed, exact-effect permit and authenticated owner/tenant/session identity. Infrastructure tools remain private.

Permits are HMAC-signed with the existing `LEX_APPROVAL_SIGNING_SECRET`, stored before being returned, expire within 60 seconds, and are atomically consumed once. The permit is bound to the exact external environment and discovered manifest hash as well as the effect envelope. Capability activity, expiry, and resolved classification are checked again before permit consumption.

**Adapter boundary:** external side effects occur outside the Lex server. Lex can refuse to issue or consume a permit and can provide the exact effect hash, but it cannot technically prevent a non-compliant or malicious third-party adapter from ignoring the response or mutating its own request after the final permit call. Supported adapters must execute only the unchanged arguments whose permit they consumed and must emit their own result/audit event. This limitation must not be represented as end-to-end enforcement by Lex alone.

## Constitutional separation

The fixed internal control-plane tools `request_approval` and `run_governance` do not represent the external effect they govern. They therefore do not require a principal mandate or side-effect execution permit merely to create an approval request or perform governance analysis. This is a closed, name-based exception: both tools still pass authentication, capability registration, interceptor/CRS policy, canonical-state, and audit checks. For these two fixed control-plane handlers, canonical admission still requires a present trajectory (except the explicitly bootstrap-authorized `run_governance` path), finite M at or above the hard CRS floor, sigma violations within the permitted bound, and no canonical authorization denial. It does not require a passing recovery canary or NORMAL recovery state because neither handler executes the governed external effect. The exception does not apply to dynamically discovered tools, adapters, or any other write-capable tool. The eventual approved consequential action remains subject to the full recovery, principal-mandate, human-approval, and execution-permit path.

PDDA does not replace the existing CRS or recovery controls. A valid mandate cannot override a CRS denial, a recovery lock, provenance ratification, a tenant mismatch, or a failed execution-time check. No CRS threshold or recovery rule is changed by this implementation.

A capability grant may satisfy the capability gate. It is not automatically a principal mandate. Existing repository scoped grants and approved plan steps are represented only as bounded delegations for their already constrained repository-write surface; they do not authorize external recipients or unrelated capabilities.

## Audit evidence

Internal action receipts include the effect hash, mandate decision ID, mandate source, and disposition alongside the existing action hash, provenance graph hash, and action CRS evidence. External permits persist the effect hash, decision ID, mandate ID, tenant/session identity, expiry, and one-time consumption state. Human approval requests remain owner-, tenant-, session-, tool-, exact-argument-, expiry-, and single-use-bound.

## Deliberate limits

- PDDA execution permits cover consequential external effects. Read-only external tools retain the existing capability and constitutional review path and do not receive a side-effect permit; a separate principal mandate for sensitive read-data disclosure is not implemented in this change.
- Current-task matching is literal and conservative for consequential identifiers. It is available only when the server owns the principal task in the internal action-provenance context. Client-supplied `task_context` on a direct MCP call is not treated as principal consent; direct MCP clients must use a matching standing delegation or a tenant-bound human approval request. It is not a semantic natural-language authorization classifier.
- External client adapters are outside this repository; the two-stage MCP permit protocol is the enforceable Lex boundary, not proof that every third-party adapter complies.
- The new standing-delegation store is tenant-scoped and revocable; it does not grant broad authority to all tools or all destinations.
