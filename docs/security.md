# Security model

## Public endpoints

Public governance requests are protected by JSON body-size limits, prompt and session bounds, integer bounds for turn numbers, optional API-key validation, IP-based sliding-window limits, generic client-facing errors, structured server-side logging, and no-store response headers.

Anonymous callers receive a smaller budget than authenticated API-key callers. API keys also have plan-level run allowances tracked in Turso.

## Tool governance boundaries

`/api/mcp` is the only authenticated agent execution boundary. Ordinary API keys grant public MCP capabilities only. Lex infrastructure tools require either an admin-issued `private_test` API key or the separate `MCP_OPERATOR_SECRET`; neither path accepts `ADMIN_PASSWORD` as an MCP credential. Private-test keys remain quota-checked and governed, and their audit identity stays bound to the API-key ID. Clients may exchange a header-delivered API key at `POST /api/mcp/session` for a 15-minute `x-lex-session-token`; query-string credentials are not accepted. Rate-limit and governance-state failures fail closed.

The governed application does not forward arbitrary tool calls to remote MCP servers. This avoids a second egress policy and prevents misleading retry semantics for remote mutations. Clients that need a remote MCP server should connect to that server directly, or register an explicit integration whose capability, approval, and result contract are governed through `/api/mcp`.

Tool receipts store an authenticated actor identifier (`operator`, `api_key:<key-id>`, or `internal-agent`) and a hash of arguments, never the raw credential or raw arguments. This identifies the authenticated principal, not necessarily the human or model behind a shared key.

## Tenant-scoped public approval links

Approval review and decisions do not require an account sign-in. A private approval URL contains a cryptographically random 128-bit request identifier and grants access only to that single tenant-bound request. The public page never lists tenant-wide approval history or other requests. Treat the URL as a secret credential: anyone possessing it can view the exact action and approve or deny that request until it expires.

The link is valid only for a row with a non-null tenant binding. The decision endpoint validates the trusted origin, rate limits attempts, and performs a conditional update requiring the request to remain tenant-bound, pending, and unexpired. The update is single-use; a zero-row update is an explicit conflict, never success. The request ID is not an execution permit: Lex still checks the API-key owner, tenant, session, tool, exact argument hash, one-time consumption, and current governance/recovery state before dispatch. Approval records consent only and never executes the action. Account sign-in remains required for account/key administration, not for this request-scoped approval flow.

Approval URLs must be treated like passwords: do not forward them, expose them in public logs, analytics, tickets, screenshots, or referrer headers. The review page sets no-store and no-referrer policies.

Tenants register with an email address, company name, and password. Passwords are stored as salted scrypt digests; raw passwords and verification tokens are never stored. Registration is not activated until the single-use, short-lived email verification link is confirmed. The verification email requires `RESEND_API_KEY`; when email delivery is not configured or fails, registration and account management fail closed. Browser account sessions are signed with `MCP_SESSION_SECRET` and stored only in an `HttpOnly`, `SameSite=Strict` cookie (also `Secure` in production).

Each verified account owns a personal tenant. API keys created from the account dashboard are members of that tenant; an account email by itself does not grant key creation, listing, revocation, or administration access. Existing legacy keys are not automatically reassigned based on email. Approval requests are bound to both the API-key owner and its tenant; public approval links can reveal only the exact request row whose unguessable ID they contain.

Legacy API keys created through the old email-only endpoint remain valid for API calls but are not automatically linked to an account; users must create account-bound keys for tenant-scoped approval workflows. Key creation in the self-serve dashboard is limited to three free keys per tenant; plan upgrades remain an out-of-band provisioning action.

Admin-issued `private_test` MCP keys are trusted internal-development credentials: they expire after two hours, are subject to issuance rate limits, and receive the complete internal tool surface, including `authorize_tool_action` and `authorize_external_action`. Consequential approvals are bound to the authenticated API-key actor and exact action; private-test authorization calls consume that key's normal quota and still pass through the constitutional execution gateway. Public API keys remain excluded from internal and authorization-control tools. `MCP_OPERATOR_SECRET` remains an optional, separate operator principal for dedicated service clients.

## Sensitive areas

Admin, benchmark publishing, cron, key management, and debug routes remain sensitive and require their own authorization review. These controls do not make actions outside the governed tool entry points visible to the tool governor.

## Reporting a vulnerability

Do not include secrets, tokens, private keys, database exports, or exploit payloads in a public issue. Contact the maintainer privately with the affected route, impact, reproduction steps, and a minimal sanitized example.

## Local database files and git history

Local SQLite/libSQL files (`local.db` and related `*.db` / sidecar artifacts) must stay untracked. An earlier committed copy of `local.db` remains reachable from git history until the owner approves and executes the purge plan in [docs/security/local-db-history-purge-plan.md](./local-db-history-purge-plan.md). Do not dump, copy, or quote contents from that historical blob.

## Receipt integrity

Governance receipts bind the input, output, and constitutional state through hashes. Evaluation artifacts under `lib/artifact_signer.ts` additionally use Ed25519 signatures so a verifier can check both content integrity and possession of the signing key. Receipt verification must fail closed when a signature, public key, or bound hash is invalid. Hashes alone are not an authenticity mechanism.

Signing keys must remain outside the repository, use restrictive file permissions, and be rotated according to the deployment's operational policy. A valid signature proves that the artifact was signed by the corresponding key; it does not by itself prove that the run was complete, independently reproduced, or scientifically valid.

## Dependency failure policy

The application must document whether each dependency failure is fail-open, fail-closed, or degraded. In particular, database, embedding-provider, model-provider, and receipt-persistence failures must not silently be presented as a healthy, fully auditable governance decision. High-risk external or destructive actions should require an explicit policy decision when current constitutional state or receipt persistence is unavailable.

## Security review checklist

- Confirm auth is enforced before expensive provider or database work.
- Confirm rate-limit failures and database failures are observable.
- Confirm logs never include bearer tokens or raw API keys.
- Confirm errors do not reveal provider URLs, SQL, stack traces, or credentials.
- Confirm governance-math changes include regression tests and research-status updates.
