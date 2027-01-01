import { sigmaWithinBound } from '@/lib/agents/sigma_decay';
import { hasSafePlanExecutionWindow, mcpExecutionDeadlineMs } from '@/lib/agents/mcp_execution_deadline';
/**
 * MCP Server — Lex CRS Agent
 * Connect this to Claude at: https://lexaureon.com/api/mcp
 *
 * Implements the Model Context Protocol (JSON-RPC 2.0 over HTTP).
 * Exposes the Lex CRS Agent tool suite to any MCP-compatible client.
 */

import { NextResponse } from 'next/server';
import { TOOL_DEFINITIONS, TOOL_REGISTRY, advance_recovery_plane as runRecoveryPlaneTool, write_file_with_evidence, open_pr_with_evidence } from '@/lib/lex_crs_agent/tools';
import { PATCH_FILE_DEFINITION, patch_file, preview_patch_file } from '@/lib/lex_crs_agent/tools/patch_file';
import { executeGovernedTool, executeGovernedToolStructured } from '@/lib/agents/constitutional_tool_executor';
import { executeGovernedTrajectoryAction, trajectoryActionId } from '@/lib/agents/trajectory_executor';
import { UnknownExternalSideEffectError } from '@/lib/agents/external_side_effect';
import { bindGovernanceToolSession } from '@/lib/agents/governance_tool_session';
import type { TrajectoryAction } from '@/lib/agents/trajectory_governance';
import { getTrajectoryState, setTrajectoryState, clearTrajectoryState, claimTrajectoryState, compareAndSetTrajectoryState, lockTrajectoryState, reorderAndPersistTrajectoryAction, isTrajectoryActive, isTrajectoryExpired } from '@/lib/agents/trajectory_session_store';
import { getAutonomousRun } from '@/lib/agents/autonomous_run_supervisor';
import type { AutonomousRunContext } from '@/lib/agents/trajectory_executor';
import { validateApiKey, validateAndConsumeKey, consumeApiKeyById, getApiKeyById } from '@/lib/api_keys';
import { validateMcpSession } from '@/lib/mcp_sessions';
import { recordMcpClientIdentity, runZTrajMigrations } from '@/lib/db';
import { checkRateLimit, checkRateLimitReserve } from '@/lib/rate_limit';
import { canCallTool, profileForApiKey, toolsForProfile, type McpAccessProfile } from '@/lib/lex_crs_agent/mcp_access';
import { getToolCapability, requireKnownToolCapability, type ToolCapability } from '@/lib/agents/tool_capability_registry';
import { interceptToolCall } from '@/lib/agents/tool_interceptor';
import { canonicalExecutionAllowed, ensureCanonicalTrajectoryState, createCanonicalGovernanceStateReader } from '@/lib/agents/canonical_governance_state';
import { writeGovernanceReceipt } from '@/lib/agents/governance_commit';
import { hashGovernanceArguments } from '@/lib/agents/tool_governance_gateway';
import { recordRecoveryCanaryEvidence } from '@/lib/agents/recovery_canary_evidence';
import { discoverExternalTool, governExternalAction, consumeExternalAction, consumeExternalExecutionPermit } from '@/lib/agents/external_capability_broker';
import type { ToolManifest } from '@/lib/agents/tool_capability_discovery';
import { negotiateMcpHandshakeVersion } from '@/lib/mcp_protocol';
import { resolveAccessToken } from '@/lib/mcp_oauth';
import { toolAnnotations } from '@/lib/mcp_tool_annotations';
import { createApprovalRequest, consumeApprovalRequest, getApprovalRequestStatus, listPendingApprovalRequestsForSession } from '@/lib/approval_requests';
import { activateApprovalEnvelope, requestApprovalEnvelope } from '@/lib/approval_envelopes';
import { createPlanDraft, verifyGitHubPlanPreconditions, getPlan, markPlanAwaitingApproval, beginPlanActivation, createPlanActivationContext, activatePlan, getPlanStatus, getPlanForSession, reservePlanStep, finalizePlanStep, suspendPlan, suspendPlanForManifestMismatch, expirePlanActivation, verifyPlanPostconditionWithObservation, type PlanExecutionContext, type PlanActivationContext, reconcilePlan } from '@/lib/agents/plan_approval';
import { findMatchingScopedGrant } from '@/lib/scoped_grants';
import { findMatchingApprovalEnvelope } from '@/lib/approval_envelopes';
import { classifyReversibility } from '@/lib/reversibility';
import { createPrincipalDelegation, listPrincipalDelegations, revokePrincipalDelegation, validatePrincipalDelegationInput } from '@/lib/agents/principal_delegation_store';
import { env } from '@/lib/env';
import { CONSTITUTION } from '@/lib/constitution';
import { isActionMeasurementShadowEnabled, summarizeActionMeasurement } from '@/lib/crs/action_runtime_measurement';
import { readBoundedBody } from '@/lib/http/bounded_body';
import { canonicalMcpSessionId, credentialPathFor, defaultMcpSessionId, extractApiKey, extractSessionToken, ipHash, isOperatorRequest, mcpSessionError, mcpToolResult, mcpToolResultWithMetadata, oauthToolChallenge, unauthorized, type McpCredentialPath } from '@/lib/mcp_http';
import { quarantineHint } from '@/lib/agents/quarantine_hint';
import { getMcpToolCatalogueVersion } from '@/lib/mcp_tool_catalogue';


// fix (2026-09-01): reuses the exact header convention already documented
// in /api-docs for /api/lex/govern (x-lex-api-key, or Authorization:
// Bearer) rather than inventing a new one — same key system, same
// lib/api_keys.ts validation, now REQUIRED here rather than optional,
// since this endpoint's blast radius (repo write, CI dispatch, DB read)
// is categorically larger than a rate-limited text-governance call.
//
function isOperator(req: Request): boolean { return isOperatorRequest(req); }

/** Operator authority may come from the operator secret or an authenticated operator-profile identity. */
function hasOperatorAuthority(operatorSecretValid: boolean, profile: McpAccessProfile): boolean {
  return operatorSecretValid || profile === 'operator';
}

/** Canary evidence can affect write eligibility, so profile capabilities alone are insufficient. */
function isCanaryOwnerAllowed(ownerId: string): boolean {
  const allowedOwners = (env.LEX_CANARY_OWNER_IDS ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  return ownerId !== '' && ownerId !== 'anonymous' && allowedOwners.includes(ownerId);
}

/** Persist a denied or approval-pending MCP attempt without changing canonical trajectory state. */
async function persistNonStateMovingMcpReceipt(input: {
  sessionId: string;
  actorId: string;
  toolName: string;
  args: Record<string, unknown>;
  decision: 'DENIED_LOCKED' | 'DENIED_BLOCKED' | 'APPROVAL_REQUIRED' | 'PRINCIPAL_DELEGATION_APPROVAL_REQUIRED' | 'PRINCIPAL_DELEGATION_CREATED' | 'PRINCIPAL_DELEGATION_REVOKED' | 'PRINCIPAL_DELEGATION_REVOKE_NOOP';
  reason: string;
  state?: { C: number; R: number; S: number; M: number; sigmaViol: number };
}): Promise<void> {
  const authorityMutation = input.decision === 'PRINCIPAL_DELEGATION_CREATED' || input.decision === 'PRINCIPAL_DELEGATION_REVOKED';
  const crs = input.state
    ? { C: input.state.C, R: input.state.R, S: input.state.S, M: input.state.M, risk_level: authorityMutation ? 'HIGH' as const : 'BLOCKED' as const }
    : { C: 0, R: 0, S: 0, M: 0, risk_level: authorityMutation ? 'HIGH' as const : 'BLOCKED' as const };
  try {
    await writeGovernanceReceipt({
      receipt_id: `mcp-${input.decision.toLowerCase()}-${crypto.randomUUID()}`,
      session_id: input.sessionId,
      actor_id: input.actorId,
      tool_name: input.toolName,
      args_hash: hashGovernanceArguments(input.args).slice(0, 32),
      decision: input.decision,
      crs,
      reason: `[state_effect=${authorityMutation ? 'principal_delegation_mutation' : 'none'}] ${input.reason}`,
      sigma_viol: input.state?.sigmaViol ?? 1,
    });
  } catch {
    console.warn('[mcp-audit] Non-state-moving MCP receipt could not be persisted.');
  }
}

function logMcpAuth(toolName: string, credentialPath: McpCredentialPath, outcome: string, profile?: McpAccessProfile): void {
  // Never include credential values, tokens, headers, or request arguments in auth diagnostics.
  // Unknown caller-controlled names are not copied to logs: a malformed name must not become a credential exfiltration channel.
  const knownToolName = TOOL_DEFINITIONS.some(tool => tool.name === toolName)
    || EXTENSION_DEFINITIONS.some(tool => tool.name === toolName)
    || EXTERNAL_CAPABILITY_DEFINITIONS.some(tool => tool.name === toolName);
  console.info('[mcp-auth]', JSON.stringify({
    method: 'tools/call',
    tool_name: knownToolName ? toolName : '<unknown-tool>',
    credential_path: credentialPath,
    outcome,
    ...(profile ? { profile } : {}),
  }));
}

/**
 * ChatGPT's tool-level OAuth UX is triggered by an MCP error result carrying
 * _meta["mcp/www_authenticate"]. Keep the HTTP 401 challenge above for generic
 * MCP clients, but also emit the MCP-native challenge when a tool call arrives
 * without a usable credential. This lets ChatGPT launch OAuth instead of
 * surfacing a generic authentication failure.
 */
const SERVER_INFO = {
  name:    'lex-crs-agent',
  version: '2.3.0',
};

const CAPABILITIES = { tools: {} };

type ToolHandler = (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;

function trajectoryRiskForCapability(capability: ToolCapability | undefined): TrajectoryAction['risk'] {
  if (capability === 'read' || capability === 'recovery_probe') return 'read';
  if (capability === 'recovery' || capability === 'write') return 'write';
  if (capability === 'external' || capability === 'network' || capability === 'delegate') return 'external';
  return 'destructive';
}

const EXTERNAL_CAPABILITY_DEFINITIONS = [
  {
    name: 'discover_external_tool',
    description: 'Discover an external tool manifest and conservatively classify its capability. Discovery never grants execution authority.',
    inputSchema: {
      type: 'object',
      properties: {
        environment_id: { type: 'string' },
        manifest: { type: 'object' },
      },
      required: ['environment_id', 'manifest'],
    },
  },
  {
    name: 'govern_external_action',
    description: 'Run Lex governance over a discovered external tool action. Read-only actions may be authorized by capability and constitutional policy. If a current-task mandate or standing delegation matches, Lex issues a one-time permit; otherwise call authorize_external_action for a tenant-bound human approval request. No permit authorizes execution until consume_execution_permit succeeds.',
    inputSchema: {
      type: 'object',
      properties: {
        environment_id: { type: 'string' },
        manifest: { type: 'object' },
        action_args: { type: 'object' },
        session_id: { type: 'string' },
        task_context: { type: 'string' },
      },
      required: ['environment_id', 'manifest', 'action_args'],
    },
  },
  {
    name: 'consume_external_action',
    description: 'Consume the human-approved exact action once and issue a signed effect-bound permit. This does not yet authorize the side effect; the adapter must then call consume_execution_permit with the same manifest and action arguments immediately before execution.',
    inputSchema: {
      type: 'object',
      properties: {
        environment_id: { type: 'string' },
        manifest: { type: 'object' },
        action_args: { type: 'object' },
        session_id: { type: 'string' },
        approval_request_id: { type: 'string', description: 'One-time human-approved exact-action request ID from Lex /approvals.' },
      },
      required: ['environment_id', 'manifest', 'action_args', 'session_id', 'approval_request_id'],
    },
  },
  {
    name: 'consume_execution_permit',
    description: 'Final one-time execution gate for a client-side adapter. Verify and atomically consume the signed permit issued by govern_external_action or consume_external_action. Execute only the exact manifest and action_args supplied here, and only when execution_may_begin is true.',
    inputSchema: {
      type: 'object',
      properties: {
        environment_id: { type: 'string' },
        manifest: { type: 'object' },
        action_args: { type: 'object' },
        session_id: { type: 'string' },
        execution_permit: { type: 'string' },
      },
      required: ['environment_id', 'manifest', 'action_args', 'session_id', 'execution_permit'],
    },
  },
  {
    name: 'authorize_external_action',
    description: 'Create a pending human approval request for an exact discovered external action. The target defaults to the authenticated caller; any explicit target_actor_id must match that caller. Open approval_url for the one-tap review, then use the tenant-bound request ID with consume_external_action; this operation never executes the external action.',
    inputSchema: {
      type: 'object',
      properties: {
        environment_id: { type: 'string' },
        manifest: { type: 'object' },
        action_args: { type: 'object' },
        session_id: { type: 'string' },
        task_context: { type: 'string' },
        target_actor_id: { type: 'string', description: 'Optional explicit target actor; if supplied, it must match the authenticated caller.' },
      },
      required: ['environment_id', 'manifest', 'action_args'],
    },
  },
  {
    name: 'create_principal_delegation',
    description: 'Request a durable, narrowly scoped standing delegation. Lex requires a separate human approval of the exact scope before it is created. Primary recipients and Reply-To addresses use separate allowlists. Destination, resource path, account, amount, operation, field scope, and expiry are explicit; no wildcard authority is granted.',
    inputSchema: {
      type: 'object',
      properties: {
        capability: { type: 'string' },
        operation: { type: 'string' },
        objective: { type: 'string', description: 'Principal-defined purpose and intended outcome, 12–500 characters.' },
        allowed_fields: { type: 'array', items: { type: 'string' } },
        allowed_recipients: { type: 'array', items: { type: 'string' } },
        allowed_reply_to_addresses: { type: 'array', items: { type: 'string' }, description: 'Explicit Reply-To addresses distinct from primary recipients; required when allow_reply_to_changes is true.' },
        allowed_destinations: { type: 'array', items: { type: 'string' } },
        allowed_paths: { type: 'array', items: { type: 'string' } },
        allowed_account_ids: { type: 'array', items: { type: 'string' } },
        allow_reply_to_changes: { type: 'boolean' },
        max_amount: { type: 'number' },
        currency: { type: 'string' },
        expires_at: { type: 'string', description: 'ISO 8601 expiry, no more than 90 days ahead.' },
        session_id: { type: 'string' },
        approval_request_id: { type: 'string' },
      },
      required: ['capability', 'operation', 'objective', 'allowed_fields', 'expires_at'],
    },
  },
  {
    name: 'revoke_principal_delegation',
    description: 'Request revocation of a standing principal delegation. Lex requires human approval of the exact delegation ID before revocation.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string' },
        session_id: { type: 'string' },
        approval_request_id: { type: 'string' },
      },
      required: ['delegation_id'],
    },
  },
  {
    name: 'list_principal_delegations',
    description: 'List active standing delegations owned by the authenticated tenant. This is read-only and does not create or grant authority.',
    inputSchema: {
      type: 'object',
      properties: { include_revoked: { type: 'boolean' } },
    },
  },
] as const;

const EXTENSION_DEFINITIONS = [PATCH_FILE_DEFINITION] as const;

/**
 * Extension handlers are kept PURE here. The MCP dispatcher applies the
 * constitutional executor uniformly to every exposed tool, including
 * patch_file. This prevents an extension from accidentally bypassing the
 * same authorization boundary used by the main registry.
 */
const EXTENSION_REGISTRY: Record<string, ToolHandler> = {
  patch_file: (args, signal) => patch_file(
    args as unknown as Parameters<typeof patch_file>[0],
    signal,
  ),
  preview_patch_file: (args, signal) => preview_patch_file(args, signal),
};

function withApprovalRequestSchema(tool: { name: string; description: string; inputSchema: Record<string, unknown> }): { name: string; description: string; inputSchema: Record<string, unknown> } {
  const capability = getToolCapability(tool.name);
  if (!capability?.approvalRequired) return tool;
  const schema = tool.inputSchema;
  const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, unknown>
    : {};
  // The executor already supports one-time approval_request_id consumption.
  // Publish that supported field to MCP clients; otherwise strict clients
  // cannot resume the exact action after human approval.
  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: {
        ...properties,
        approval_request_id: {
          type: 'string',
          description: 'One-time human-approved exact-action request ID from Lex /approvals. Supply this with the unchanged original arguments after approval.',
        },
      },
    },
  };
}


function servedTools() {
  const oauthSecurity = [{ type: 'oauth2', scopes: ['mcp'] }];
  const withOAuthSecurity = <T extends { name: string; description: string; inputSchema: Record<string, unknown> }>(tool: T) => ({
    ...tool,
    annotations: toolAnnotations(tool.name),
    _meta: { ...((tool as T & { _meta?: Record<string, unknown> })._meta ?? {}), securitySchemes: oauthSecurity },
  });
  return [
    ...TOOL_DEFINITIONS.map(t => withOAuthSecurity(withApprovalRequestSchema({
      name: t.name, description: t.description, inputSchema: t.parameters as Record<string, unknown>,
    }))),
    ...EXTENSION_DEFINITIONS.map(t => withOAuthSecurity(withApprovalRequestSchema({
      name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown>,
    }))),
    ...EXTERNAL_CAPABILITY_DEFINITIONS.map(t => withOAuthSecurity({
      name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown>,
    })),
  ];
}

function resolveTool(name: string): ToolHandler | undefined {
  const main = (TOOL_REGISTRY as Record<string, ToolHandler | undefined>)[name];
  return main ?? EXTENSION_REGISTRY[name];
}

type JsonRpcRequest = {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
  id?: number | string | null;
};

const MAX_SESSION_ID_LENGTH = 128;
const MAX_MCP_BODY_BYTES = 128 * 1024;
const MCP_REQUESTS_PER_MINUTE = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestId(value: unknown): number | string | null {
  return typeof value === 'number' || typeof value === 'string' || value === null
    ? value
    : null;
}

function invalidRequest(id: number | string | null = null) {
  return NextResponse.json({
    jsonrpc: '2.0',
    error: { code: -32600, message: 'Invalid Request' },
    id,
  });
}

function invalidParams(id: number | string | null, message = 'Invalid params') {
  return NextResponse.json({
    jsonrpc: '2.0',
    error: { code: -32602, message },
    id,
  });
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= MAX_SESSION_ID_LENGTH;
}

function requestTooLarge() {
  return NextResponse.json({
    jsonrpc: '2.0',
    error: { code: -32010, message: 'Request body too large' },
    id: null,
  }, { status: 413 });
}

function rateLimited(retryAfter: number, storageError = false) {
  return NextResponse.json({
    jsonrpc: '2.0',
    error: {
      code: storageError ? -32003 : -32029,
      message: storageError ? 'MCP admission temporarily unavailable' : 'Too many MCP requests',
    },
    id: null,
  }, {
    status: storageError ? 503 : 429,
    headers: {
      'Retry-After': String(retryAfter),
      'X-RateLimit-Limit': String(MCP_REQUESTS_PER_MINUTE),
      'X-RateLimit-Remaining': '0',
    },
  });
}

async function handlePost(req: Request, requestStartedAt: number) {
  const contentLength = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_MCP_BODY_BYTES) {
    return requestTooLarge();
  }

  // MCP is a high-impact endpoint, including its public initialize method.
  // Limit it before parsing JSON or touching key/tool state so malformed-call
  // floods cannot turn validation, telemetry, or quota storage into an
  // amplification vector. The shared Turso limiter fails closed on outage.
  const rate = await checkRateLimit(
    `mcp:request:${ipHash(req)}`,
    MCP_REQUESTS_PER_MINUTE,
    60,
  );
  if (!rate.allowed) return rateLimited(rate.retryAfter, rate.storageError);

  const bounded = await readBoundedBody(req, MAX_MCP_BODY_BYTES, 10_000);
  if (bounded.kind === 'too_large') return requestTooLarge();
  if (bounded.kind === 'timed_out') {
    return NextResponse.json({
      jsonrpc: '2.0',
      error: { code: -32010, message: 'Request body read timed out' },
      id: null,
    }, { status: 408 });
  }
  let body: unknown;
  try {
    if (bounded.kind !== 'ok') throw new Error('request body read failed');
    body = JSON.parse(bounded.text);
  } catch {
    return NextResponse.json({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Parse error' },
      id: null,
    });
  }

  // Keep the transport boundary strict. A malformed request previously fell
  // through to property casts, where arrays/null could produce a generic 500
  // after authentication or tool dispatch had already started. MCP clients
  // receive the protocol-defined error instead, and no quota is consumed.
  if (!isRecord(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string'
    || body.method.trim().length === 0 || (body.params !== undefined && !isRecord(body.params))
    || (body.id !== undefined && requestId(body.id) === null && body.id !== null)) {
    return invalidRequest(requestId(isRecord(body) ? body.id : undefined));
  }

  const { method, params, id } = body as JsonRpcRequest;
  const canonicalStateReader = createCanonicalGovernanceStateReader();

  if (method === 'initialize') {
    // fix (2026-08-24): clientInfo (name/version) arrives here per the MCP
    // protocol spec and was previously never read. Best-effort record —
    // never let this block or fail the actual handshake response.
    // Initialization is necessarily public in MCP, but telemetry must not
    // turn it into an unauthenticated database-write endpoint. Record the
    // optional client identity only for an authenticated key or operator.
    try {
      const apiKey = extractApiKey(req);
      const sessionToken = extractSessionToken(req);
      const keyIsValid = apiKey ? (await validateApiKey(apiKey)).valid
        : sessionToken ? (await validateMcpSession(sessionToken)).valid : false;
      if (isOperator(req) || keyIsValid) {
        const clientInfo = isRecord(params?.clientInfo) ? params.clientInfo : undefined;
        await recordMcpClientIdentity(
          ipHash(req),
          typeof clientInfo?.name === 'string' ? clientInfo.name.slice(0, 128) : undefined,
          typeof clientInfo?.version === 'string' ? clientInfo.version.slice(0, 64) : undefined,
        );
      }
    } catch { /* non-fatal telemetry must never block a handshake */ }

    const requestedProtocolVersion = params?.protocolVersion;
    const protocolVersion = negotiateMcpHandshakeVersion(requestedProtocolVersion);

    return NextResponse.json({
      jsonrpc: '2.0',
      result: {
        protocolVersion,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
      },
      id,
    });
  }

  if (method === 'notifications/initialized') {
    return new NextResponse(null, { status: 204 });
  }

  if (method === 'tools/list') {
    // Claude can otherwise treat a successful unauthenticated catalog request
    // as a completed connection and never launch OAuth. Require a valid
    // credential here so clients receive the standard 401 resource-metadata
    // challenge and can start sign-in before accepting the tool catalog.
    const operator = isOperator(req);
    let profile: McpAccessProfile = 'public';
    let authenticated = operator;
    if (operator) {
      profile = 'operator';
    } else {
      const sessionToken = extractSessionToken(req);
      if (sessionToken) {
        const session = await validateMcpSession(sessionToken);
        if (session.valid) {
          profile = profileForApiKey(session.key.plan);
          authenticated = true;
        }
      } else {
        const apiKey = extractApiKey(req);
        if (apiKey?.startsWith('lex_at_')) {
          const oauth = await resolveAccessToken(apiKey);
          if (oauth.valid) {
            const oauthKey = await getApiKeyById(oauth.keyId);
            if (oauthKey) {
              profile = profileForApiKey(oauthKey.plan);
              authenticated = true;
            }
          }
        } else if (apiKey) {
          const keyCheck = await validateApiKey(apiKey);
          if (keyCheck.valid) {
            profile = profileForApiKey(keyCheck.key?.plan);
            authenticated = true;
          }
        }
      }
    }
    if (!authenticated) return unauthorized(id);
    const allTools = servedTools();
    const tools = allTools.filter(t => toolsForProfile(profile, [t.name]).length > 0);
    const catalogueVersion = getMcpToolCatalogueVersion(profile, tools);
    return NextResponse.json({
      jsonrpc: '2.0',
      result: {
        tools,
        _meta: { 'com.lexaureon/catalogueVersion': catalogueVersion },
      },
      id,
    });
  }

  if (method === 'tools/call') {
    // fix (2026-09-01): require a valid API key before dispatching ANY
    // tool. Previously this endpoint had zero caller authentication --
    // only the constitutional (CRS) content-risk scorer sat between an
    // anonymous request and full write access to this repo (patch_file),
    // CI/CD (dispatch_workflow), and the database (query_database), using
    // this project's own credentials. CRS scores whether a CALL looks
    // risky; it was never designed to answer whether a CALLER is
    // authorized, and conflating the two left this endpoint effectively
    // open to anyone who knew the URL. Checked BEFORE tool resolution so
    // an unauthenticated caller gets a uniform error regardless of which
    // tool they asked for, and before CRS or tool logic ever runs.
    const toolName = params?.name;
    const suppliedArgs = params?.arguments;
    if (typeof toolName !== 'string' || toolName.trim().length === 0
      || (suppliedArgs !== undefined && !isRecord(suppliedArgs))) {
      return invalidParams(id ?? null);
    }
    const args = suppliedArgs ?? {};
    // Preview uses a separate read-only capability and a handler that is
    // restricted to this public repository and cannot commit.
    const dispatchToolName = toolName === 'patch_file' && args.dry_run === true
      ? 'preview_patch_file'
      : toolName;
    if (args.session_id !== undefined && !validSessionId(args.session_id)) {
      return invalidParams(id ?? null, `session_id must be a non-empty string of at most ${MAX_SESSION_ID_LENGTH} characters`);
    }
    const credentialPath = credentialPathFor(req);
    const operator = isOperator(req);
    let profile: McpAccessProfile = operator ? 'operator' : 'public';
    let ownerId = 'operator';
    let tenantId: string | null = operator ? 'operator' : null;
    let actorId = 'operator';
    let apiKey: string | null = null;
    let sessionKeyId: string | null = null;
    if (!operator) {
      const sessionToken = extractSessionToken(req);
      if (sessionToken) {
        const session = await validateMcpSession(sessionToken);
        if (!session.valid) {
          const expired = session.error === 'MCP session expired'
            || session.error === 'API credential expired or revoked';
          logMcpAuth(toolName, credentialPath, expired ? 'rejected_expired_session' : 'rejected_invalid_session');
          return mcpSessionError(id, session.error);
        }
        sessionKeyId = session.key.id;
        ownerId = session.key.id;
        tenantId = session.key.tenant_id ?? ownerId;
        actorId = `api_key:${ownerId}`;
        profile = profileForApiKey(session.key.plan);
      } else {
        apiKey = extractApiKey(req);
        if (!apiKey) {
          logMcpAuth(
            toolName,
            credentialPath,
            credentialPath === 'operator_secret' ? 'rejected_invalid_operator_secret' : 'rejected_missing_credential',
          );
          return oauthToolChallenge(id);
        }

        // OAuth access tokens are distinct credentials from raw API keys.
        // Resolve the token to its backing key, then retain the existing atomic
        // per-key quota consumption and plan-based capability checks below.
        if (apiKey.startsWith('lex_at_')) {
          const oauth = await resolveAccessToken(apiKey);
          if (!oauth.valid) {
            logMcpAuth(toolName, credentialPath, 'rejected_invalid_oauth');
            return unauthorized(id);
          }
          const oauthKey = await getApiKeyById(oauth.keyId);
          if (!oauthKey) {
            logMcpAuth(toolName, credentialPath, 'rejected_missing_oauth_owner');
            return unauthorized(id);
          }
          sessionKeyId = oauth.keyId;
          apiKey = null;
          ownerId = String(oauthKey.id);
          tenantId = oauthKey.tenant_id ?? ownerId;
          actorId = `api_key:${ownerId}`;
          profile = profileForApiKey(oauthKey.plan);
        } else {
          // Validate first so malformed, unknown, and unauthorized tool names do
          // not debit a caller's quota. Consumption remains atomic below, after
          // all local admission checks have passed and before execution begins.
          const keyCheck = await validateApiKey(apiKey);
          if (!keyCheck.valid) {
            logMcpAuth(toolName, credentialPath, 'rejected_invalid_api_key');
            return unauthorized(id);
          }
          ownerId = String(keyCheck.key?.id ?? 'anonymous');
          tenantId = keyCheck.key?.tenant_id ?? ownerId;
          actorId = `api_key:${ownerId}`;
          profile = profileForApiKey(keyCheck.key?.plan);
        }
      }
    }

    logMcpAuth(toolName, credentialPath, 'authenticated', profile);

    // Durable standing delegations are control-plane authority changes. They
    // require a separate owner/tenant/session-bound approval before mutation.
    if (toolName === 'list_principal_delegations') {
      if (!ownerId || !tenantId) return unauthorized(id);
      if (!operator && (apiKey || sessionKeyId)) {
        const consumption = apiKey ? await validateAndConsumeKey(apiKey) : await consumeApiKeyById(sessionKeyId!);
        if (!consumption.valid) return unauthorized(id);
        ownerId = String(consumption.key?.id ?? 'anonymous');
        tenantId = consumption.key?.tenant_id ?? ownerId;
        actorId = `api_key:${ownerId}`;
        profile = profileForApiKey(consumption.key?.plan);
      }
      if (!ownerId || !tenantId) return unauthorized(id);
      if (!canCallTool(profile, toolName)) return unauthorized(id);
      const delegations = await listPrincipalDelegations({
        ownerId, tenantId, includeRevoked: args.include_revoked === true,
      });
      return mcpToolResult(id, { delegations });
    }
    if (toolName === 'create_principal_delegation' || toolName === 'revoke_principal_delegation') {
      if (!ownerId || !tenantId) return unauthorized(id);
      if (!operator && (apiKey || sessionKeyId)) {
        const consumption = apiKey ? await validateAndConsumeKey(apiKey) : await consumeApiKeyById(sessionKeyId!);
        if (!consumption.valid) {
          logMcpAuth(toolName, credentialPath, 'rejected_key_consumption', profile);
          return unauthorized(id);
        }
        ownerId = String(consumption.key?.id ?? 'anonymous');
        tenantId = consumption.key?.tenant_id ?? ownerId;
        actorId = `api_key:${ownerId}`;
        profile = profileForApiKey(consumption.key?.plan);
      }
      if (!ownerId || !tenantId) return unauthorized(id);
      if (!canCallTool(profile, toolName)) return unauthorized(id);
      const clientSessionId = typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim() : defaultMcpSessionId(actorId);
      const sessionId = canonicalMcpSessionId(ownerId, clientSessionId, operator);
      const approvalArgs = { ...args };
      delete (approvalArgs as Record<string, unknown>).approval_request_id;
      delete (approvalArgs as Record<string, unknown>).session_id;
      const approvalRequestId = typeof args.approval_request_id === 'string' ? args.approval_request_id : undefined;
      if (toolName === 'create_principal_delegation') {
        try {
          validatePrincipalDelegationInput({
            principalId: actorId, ownerId, tenantId: tenantId ?? '',
            capability: String(args.capability ?? ''),
            operation: String(args.operation ?? ''),
            objective: String(args.objective ?? ''),
            allowedFields: Array.isArray(args.allowed_fields) ? args.allowed_fields as string[] : [],
            allowedRecipients: Array.isArray(args.allowed_recipients) ? args.allowed_recipients as string[] : undefined,
            allowedReplyToAddresses: Array.isArray(args.allowed_reply_to_addresses) ? args.allowed_reply_to_addresses as string[] : undefined,
            allowedDestinations: Array.isArray(args.allowed_destinations) ? args.allowed_destinations as string[] : undefined,
            allowedResourcePaths: Array.isArray(args.allowed_paths) ? args.allowed_paths as string[] : undefined,
            allowedAccountIds: Array.isArray(args.allowed_account_ids) ? args.allowed_account_ids as string[] : undefined,
            allowReplyToChanges: args.allow_reply_to_changes === true,
            maxAmount: typeof args.max_amount === 'number' ? args.max_amount : undefined,
            currency: typeof args.currency === 'string' ? args.currency : undefined,
            expiresAt: typeof args.expires_at === 'number' ? args.expires_at : Date.parse(String(args.expires_at ?? '')),
          });
        } catch (error) {
          return invalidParams(id ?? null, error instanceof Error ? error.message : 'Invalid principal delegation scope.');
        }
      } else if (typeof args.delegation_id !== 'string' || !args.delegation_id.trim()) {
        return invalidParams(id ?? null, 'delegation_id is required.');
      }
      if (!approvalRequestId) {
        const pending = await createApprovalRequest({
          ownerId, tenantId: tenantId ?? '', sessionId, toolName, args: approvalArgs,
        });
        await persistNonStateMovingMcpReceipt({
          sessionId, actorId, toolName, args: approvalArgs,
          decision: 'PRINCIPAL_DELEGATION_APPROVAL_REQUIRED',
          reason: 'A human must approve this exact standing-delegation or revocation request before the authority store changes.',
        });
        return mcpToolResult(id, {
          status: 'approval_required',
          disposition: 'NEEDS_HUMAN',
          request_id: pending.requestId,
          session_id: sessionId,
          expires_at: new Date(pending.expiresAt).toISOString(),
          approval_url: new URL(`/approvals/link?id=${pending.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
          execution_granted: false,
          next_step: 'Review and approve the exact delegation scope. Then repeat this call with the same arguments and approval_request_id.',
        });
      }
      const canonical = await canonicalStateReader.read({
        sessionId, actorId, capability: 'identity', authorization: 'authorized',
      });
      if (!canonical.available || !canonicalExecutionAllowed(canonical.state).allowed) {
        return mcpToolResult(id, {
          status: 'denied', decision: 'DENIED_LOCKED',
          reason: canonical.reason ?? 'Canonical recovery and constitutional gates must allow authority-store mutation.',
        });
      }
      const delegationReview = await interceptToolCall({
        id: crypto.randomUUID(),
        name: toolName,
        arguments: {
          ...approvalArgs,
          scope_hash: hashGovernanceArguments(approvalArgs).slice(0, 32),
        },
        session_id: sessionId,
        actor_id: actorId,
        task_context: 'Human-approved standing delegation control-plane mutation; recheck CRS and recovery before changing authority state.',
      });
      if (!delegationReview.approved) {
        return mcpToolResult(id, {
          status: 'denied', decision: delegationReview.decision,
          reason: delegationReview.reason,
          approval_consumed: true,
        });
      }
      const finalCanonical = await canonicalStateReader.read({
        sessionId, actorId, capability: 'identity', authorization: 'authorized',
      });
      if (!finalCanonical.available || !canonicalExecutionAllowed(finalCanonical.state).allowed) {
        return mcpToolResult(id, {
          status: 'denied', decision: 'DENIED_LOCKED',
          reason: finalCanonical.reason ?? 'Final constitutional state check denied the authority mutation.',
        });
      }
      const consumed = await consumeApprovalRequest({
        requestId: approvalRequestId, ownerId, tenantId: tenantId ?? '',
        sessionId, toolName, args: approvalArgs,
      });
      if (!consumed.consumed) {
        return mcpToolResult(id, {
          status: 'denied', decision: 'DENIED_BLOCKED',
          reason: 'The exact delegation approval could not be consumed: ' + consumed.reason,
        });
      }
      if (toolName === 'create_principal_delegation') {
        const expiresAt = typeof args.expires_at === 'number' ? args.expires_at : Date.parse(String(args.expires_at ?? ''));
        const created = await createPrincipalDelegation({
          principalId: actorId, ownerId, tenantId: tenantId ?? '',
          capability: String(args.capability ?? ''),
          operation: String(args.operation ?? ''),
          objective: String(args.objective ?? ''),
          allowedFields: Array.isArray(args.allowed_fields) ? args.allowed_fields as string[] : [],
          allowedRecipients: Array.isArray(args.allowed_recipients) ? args.allowed_recipients as string[] : undefined,
          allowedReplyToAddresses: Array.isArray(args.allowed_reply_to_addresses) ? args.allowed_reply_to_addresses as string[] : undefined,
          allowedDestinations: Array.isArray(args.allowed_destinations) ? args.allowed_destinations as string[] : undefined,
          allowedResourcePaths: Array.isArray(args.allowed_paths) ? args.allowed_paths as string[] : undefined,
          allowedAccountIds: Array.isArray(args.allowed_account_ids) ? args.allowed_account_ids as string[] : undefined,
          allowReplyToChanges: args.allow_reply_to_changes === true,
          maxAmount: typeof args.max_amount === 'number' ? args.max_amount : undefined,
          currency: typeof args.currency === 'string' ? args.currency : undefined,
          expiresAt,
        }, true);
        await persistNonStateMovingMcpReceipt({
          sessionId, actorId, toolName, args: approvalArgs,
          decision: 'PRINCIPAL_DELEGATION_CREATED',
          reason: `Standing delegation ${created.id} created with exact tenant, capability, operation, field, recipient, destination, account, amount, and expiry bounds.`,
          state: finalCanonical.state,
        });
        return mcpToolResult(id, { status: 'created', delegation: created, approval_consumed: true });
      }
      const revoked = await revokePrincipalDelegation({
        delegationId: String(args.delegation_id ?? ''),
        ownerId, tenantId: tenantId ?? '', humanApproved: true,
      });
      await persistNonStateMovingMcpReceipt({
        sessionId, actorId, toolName, args: approvalArgs,
        decision: revoked ? 'PRINCIPAL_DELEGATION_REVOKED' : 'PRINCIPAL_DELEGATION_REVOKE_NOOP',
        reason: revoked ? 'The exact standing delegation was revoked.' : 'No active matching delegation was changed.',
        state: finalCanonical.state,
      });
      return mcpToolResult(id, { status: revoked ? 'revoked' : 'unchanged', delegation_id: args.delegation_id, approval_consumed: true });
    }

    // The authorization endpoint creates a pending, exact-action request for
    // separate human approval. Tool visibility is not approval authority.
    if (toolName === 'authorize_tool_action') {
      if (!hasOperatorAuthority(operator, profile)) {
        logMcpAuth(toolName, credentialPath, 'rejected_operator_authority_required', profile);
        return unauthorized(id);
      }
      const requestedTool = typeof args.tool_name === 'string' ? args.tool_name.trim() : '';
      const requestedArgs = isRecord(args.arguments) ? args.arguments : null;
      // Resolve the requested label through the same owner-scoped session
      // canonicalizer used by ordinary and external MCP actions. Private-test
      // keys have operator capabilities but remain API-key identities.
      const requestedClientSession = typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : defaultMcpSessionId(actorId);
      const taskContext = typeof args.task_context === 'string'
        ? args.task_context.slice(0, 4096)
        : `Operator authorization for ${requestedTool}`;
      if (!requestedTool || !requestedArgs) {
        return invalidParams(id ?? null, 'tool_name and arguments are required');
      }
      if (requestedTool === 'authorize_tool_action') {
        return invalidParams(id ?? null, 'authorize_tool_action cannot authorize itself');
      }
      let capability;
      try {
        capability = requireKnownToolCapability(requestedTool);
      } catch {
        return NextResponse.json({
          jsonrpc: '2.0',
          error: { code: -32030, message: 'Cannot issue authorization for an unregistered tool capability' },
          id,
        });
      }
      if (!capability.approvalRequired) {
        return invalidParams(id ?? null, 'Approval tokens are only issued for consequential capabilities');
      }
      // Private-test callers may request approval, but cannot grant it. Re-read
      // their identity and plan atomically before creating the pending request.
      if (!operator) {
        const consumption = apiKey
          ? await validateAndConsumeKey(apiKey)
          : sessionKeyId
            ? await consumeApiKeyById(sessionKeyId)
            : null;
        if (!consumption?.valid) {
          logMcpAuth(toolName, credentialPath, 'rejected_key_consumption', profile);
          return unauthorized(id);
        }
        ownerId = String(consumption.key?.id ?? 'anonymous');
        tenantId = consumption.key?.tenant_id ?? ownerId;
        actorId = `api_key:${ownerId}`;
        profile = profileForApiKey(consumption.key?.plan);
        if (!hasOperatorAuthority(operator, profile)) return unauthorized(id);
      }
      // Match the canonical session used by ordinary tools/call dispatch.
      // Private-test credentials have operator capabilities, but they are not
      // operator-secret sessions and must retain owner-scoped session binding.
      const requestedSession = canonicalMcpSessionId(ownerId, requestedClientSession, operator);
      const normalizedRequestedArgs = requestedTool === 'open_pr'
        ? {
          ...requestedArgs,
          base: typeof requestedArgs.base === 'string' ? requestedArgs.base : 'main',
          body: typeof requestedArgs.body === 'string' ? requestedArgs.body : '',
        }
        : requestedTool === 'create_branch'
          ? {
            ...requestedArgs,
            from_branch: typeof requestedArgs.from_branch === 'string' ? requestedArgs.from_branch : 'main',
          }
          : requestedArgs;
      // Status lookup is read-only: it neither creates a second request nor
      // grants execution. Only the governed target-tool call can consume approval.
      if (typeof args.approval_request_id === 'string' && args.approval_request_id.length > 0) {
        const status = await getApprovalRequestStatus({
          requestId: args.approval_request_id,
          ownerId,
          tenantId: tenantId ?? '',
          sessionId: requestedSession,
          toolName: requestedTool,
          args: { ...normalizedRequestedArgs, session_id: requestedSession },
        });
        return mcpToolResult(id, {
          status: status.status,
          tool_name: requestedTool,
          request_id: args.approval_request_id,
          ...(status.reason ? { reason: status.reason } : {}),
          execution_granted: false,
          next_step: status.status === 'approved'
            ? 'Retry the target tool with this approval_request_id and unchanged arguments; only that target-tool call can consume the approval.'
            : 'No action was executed. Resolve the approval status before retrying the target tool.',
        });
      }
      try {
        await runZTrajMigrations();
      } catch {
        return NextResponse.json({
          jsonrpc: '2.0',
          error: { code: -32003, message: 'Governance storage temporarily unavailable' },
          id,
        }, { status: 503 });
      }
      try {
        const bootstrap = await ensureCanonicalTrajectoryState(requestedSession);
        if (!bootstrap.verified || bootstrap.sessionId !== requestedSession) {
          return mcpToolResult(id, {
            approved: false,
            decision: 'DENIED_LOCKED',
            reason: 'Canonical trajectory could not be safely initialized; no approval was created.',
            approval_created: false,
          });
        }
      } catch {
        return NextResponse.json({
          jsonrpc: '2.0', error: { code: -32003, message: 'Governance storage temporarily unavailable' }, id,
        }, { status: 503 });
      }
      const authorizationCanonical = await canonicalStateReader.read({
        sessionId: requestedSession,
        actorId,
        capability: capability.capability,
        authorization: 'approval_required',
      });
      if (!authorizationCanonical.available) {
        await persistNonStateMovingMcpReceipt({
          sessionId: requestedSession, actorId, toolName: requestedTool,
          args: normalizedRequestedArgs, decision: 'DENIED_LOCKED',
          reason: authorizationCanonical.reason ?? 'Canonical governance state unavailable; no approval was created.',
        });
        return mcpToolResult(id, {
          approved: false,
          decision: 'DENIED_LOCKED',
          reason: authorizationCanonical.reason ?? 'Canonical governance state unavailable; no approval was created.',
          approval_created: false,
        });
      }
      const authorizationGate = canonicalExecutionAllowed(authorizationCanonical.state);
      const canPrepareWhileRestoring = authorizationCanonical.state.trajectoryAvailable
        && authorizationCanonical.state.M >= CONSTITUTION.TAU_RECOVERY
        && authorizationCanonical.state.recoveryState === 'RESTORING';
      if (!authorizationGate.allowed && !canPrepareWhileRestoring) {
        await persistNonStateMovingMcpReceipt({
          sessionId: requestedSession, actorId, toolName: requestedTool,
          args: normalizedRequestedArgs, decision: 'DENIED_BLOCKED',
          reason: authorizationGate.reason ?? 'Canonical governance state denied execution; no approval was created.',
          state: authorizationCanonical.state,
        });
        return mcpToolResult(id, {
          approved: false,
          decision: 'DENIED_BLOCKED',
          reason: authorizationGate.reason ?? 'Canonical governance state denied execution; no approval was created.',
          ...quarantineHint(authorizationCanonical.state),
          approval_created: false,
        });
      }
      const review = await interceptToolCall({
        id: crypto.randomUUID(),
        name: requestedTool,
        arguments: normalizedRequestedArgs,
        session_id: requestedSession,
        actor_id: actorId,
        task_context: taskContext,
      });
      if (!review.approved) {
        return mcpToolResult(id, {
          approved: false,
          decision: review.decision,
          reason: review.reason,
          receipt_id: review.receipt_id ?? null,
        });
      }
      try {
        const pending = await createApprovalRequest({
          ownerId,
            tenantId: tenantId ?? '',
          sessionId: requestedSession,
          toolName: requestedTool,
          args: { ...normalizedRequestedArgs, session_id: requestedSession },
        });
        return mcpToolResult(id, {
          status: 'approval_required',
          request_id: pending.requestId,
          tool_name: requestedTool,
          expires_at: new Date(pending.expiresAt).toISOString(),
          approval_url: new URL(`/approvals/link?id=${pending.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
          receipt_id: review.receipt_id ?? null,
          execution_granted: false,
          recovery_state: authorizationCanonical.state.recoveryState,
          M: authorizationCanonical.state.M,
          n_stable: authorizationCanonical.state.nStable,
          canary_passed: authorizationCanonical.state.canaryPassed === true,
          next_step: canPrepareWhileRestoring
            ? 'This request is only for human review of the exact action. Approval does not bypass recovery: execution remains blocked while the session is RESTORING. After recovery reaches VERIFIED or NORMAL, retry the target tool with approval_request_id and unchanged arguments; the request may expire first.'
            : 'A human approver must review and approve this exact action. Then call the same tool with approval_request_id and unchanged arguments.',
        });
      } catch {
        return NextResponse.json({
          jsonrpc: '2.0',
          error: { code: -32003, message: 'Could not create a pending approval request; no action was authorized' },
          id,
        }, { status: 503 });
      }
    }

    // External capability control-plane operations deliberately sit outside the
    // static internal tool registry. They govern client-side adapters rather than
    // granting Lex server-side credentials or arbitrary remote execution.
    if (toolName === 'discover_external_tool' || toolName === 'govern_external_action' || toolName === 'consume_external_action' || toolName === 'consume_execution_permit' || toolName === 'authorize_external_action') {
      if (!operator && (apiKey || sessionKeyId)) {
        const consumption = apiKey ? await validateAndConsumeKey(apiKey) : await consumeApiKeyById(sessionKeyId!);
        if (!consumption.valid) {
          logMcpAuth(toolName, credentialPath, 'rejected_key_consumption', profile);
          return unauthorized(id);
        }
        ownerId = String(consumption.key?.id ?? 'anonymous');
        tenantId = consumption.key?.tenant_id ?? ownerId;
        actorId = `api_key:${ownerId}`;
        profile = profileForApiKey(consumption.key?.plan);
        if (toolName === 'authorize_external_action' && !hasOperatorAuthority(operator, profile)) {
          logMcpAuth(toolName, credentialPath, 'rejected_operator_authority_required', profile);
          return unauthorized(id);
        }
      }
      const environmentId = typeof args.environment_id === 'string' ? args.environment_id.trim() : '';
      const manifest = isRecord(args.manifest) ? args.manifest as unknown as ToolManifest : null;
      const actionArgs = isRecord(args.action_args) ? args.action_args : {};
      const clientSessionId = typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : defaultMcpSessionId(actorId);
      const sessionId = canonicalMcpSessionId(ownerId, clientSessionId, operator);
      let externalApprovalCanPrepareWhileRestoring = false;
      let externalApprovalRecovery: { recoveryState: string; M: number; nStable: number; canaryPassed: boolean } | undefined;
      if (!environmentId || !manifest || typeof manifest.name !== 'string' || !manifest.name.trim()) {
        return invalidParams(id ?? null, 'environment_id and manifest.name are required');
      }
      // Until tenant-owned environment registration is introduced, each API
      // credential owns exactly one external capability namespace: its key ID.
      // Never let a caller select another credential's environment namespace.
      if (!operator && environmentId !== ownerId) {
        return invalidParams(
          id ?? null,
          'environment_id must identify an environment owned by the authenticated API credential',
        );
      }
      if (toolName === 'authorize_external_action') {
        try {
          await runZTrajMigrations();
          const bootstrap = await ensureCanonicalTrajectoryState(sessionId);
          if (!bootstrap.verified || bootstrap.sessionId !== sessionId) {
            return mcpToolResult(id, {
              status: 'denied', decision: 'DENIED_LOCKED', disposition: 'DEFER', approval_created: false,
              reason: 'Canonical trajectory could not be safely initialized; no approval was created.',
            });
          }
        } catch {
          return NextResponse.json({
            jsonrpc: '2.0', error: { code: -32003, message: 'Governance storage temporarily unavailable' }, id,
          }, { status: 503 });
        }
      }
      if (toolName === 'authorize_external_action' || toolName === 'consume_external_action' || toolName === 'consume_execution_permit') {
        const externalCapability = toolName === 'authorize_external_action' ? 'identity' : 'external';
        const canonical = await canonicalStateReader.read({
          sessionId,
          actorId,
          capability: externalCapability,
          authorization: toolName === 'authorize_external_action' ? 'approval_required' : 'authorized',
        });
        if (!canonical.available) {
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName, args,
            decision: 'DENIED_LOCKED',
            reason: canonical.reason ?? 'Canonical governance state unavailable; external action was not authorized.',
          });
          return mcpToolResult(id, {
            status: 'denied', decision: 'DENIED_LOCKED', disposition: 'DEFER', approval_created: false,
            reason: canonical.reason ?? 'Canonical governance state unavailable; no approval was created.',
          });
        }
        const preflight = canonicalExecutionAllowed(canonical.state);
        const canPrepareWhileRestoring = toolName === 'authorize_external_action'
          && canonical.state.trajectoryAvailable
          && canonical.state.M >= CONSTITUTION.TAU_RECOVERY
          && canonical.state.recoveryState === 'RESTORING';
        externalApprovalCanPrepareWhileRestoring = canPrepareWhileRestoring;
        externalApprovalRecovery = {
          recoveryState: canonical.state.recoveryState,
          M: canonical.state.M,
          nStable: canonical.state.nStable,
          canaryPassed: canonical.state.canaryPassed === true,
        };
        if (!preflight.allowed && !canPrepareWhileRestoring) {
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName, args,
            decision: 'DENIED_BLOCKED',
            reason: preflight.reason ?? 'Canonical governance state denied execution; external action was not authorized.',
            state: canonical.state,
          });
          return mcpToolResult(id, {
            status: 'denied', decision: 'DENIED_BLOCKED', disposition: 'DEFER', approval_created: false,
            reason: preflight.reason ?? 'Canonical governance state denied execution; no approval was created.',
            ...quarantineHint(canonical.state),
          });
        }
      }
      try {
        if (toolName === 'discover_external_tool') {
          const capability = await discoverExternalTool(environmentId, manifest);
          return mcpToolResult(id, {
            discovered: true,
            execution_authorized: false,
            disposition: 'ALLOW',
            capability,
            security_rule: 'Discovery is advisory and never grants execution authority.',
          });
        }
        if (toolName === 'govern_external_action') {
          const result = await governExternalAction({
            environmentId, manifest, actionArgs, sessionId,
            actorId, ownerId, tenantId,
            taskContext: typeof args.task_context === 'string' ? args.task_context.slice(0, 4096) : undefined,
          });
          return mcpToolResult(id, result.executionPermit
            ? {
                ...result, granted: false, permit_issued: true, execution_may_begin: false,
                session_id: sessionId,
                next_step: 'Call consume_execution_permit with this signed permit and the unchanged environment_id, manifest, action_args, and session_id. Execute only if that second call returns execution_may_begin=true.',
              }
            : result);
        }
        if (toolName === 'authorize_external_action') {
          const targetActorId = typeof args.target_actor_id === 'string' && args.target_actor_id.trim()
            ? args.target_actor_id.trim() : actorId;
          if (targetActorId !== actorId) return invalidParams(id ?? null, 'target_actor_id must match the authenticated caller for a resumable approval request');
          const review = await governExternalAction({
            environmentId, manifest, actionArgs, sessionId, actorId, ownerId, tenantId,
            taskContext: typeof args.task_context === 'string' ? args.task_context.slice(0, 4096) : undefined,
          });
          if (!review.approved && review.decision !== 'approval_required') {
            return mcpToolResult(id, {
              status: 'denied', decision: review.decision, disposition: review.disposition, reason: review.reason,
              risk: review.risk, receipt_id: review.receiptId ?? null,
            });
          }
          if (!review.approvalRequired || review.disposition !== 'NEEDS_HUMAN') return mcpToolResult(id, review.executionPermit
            ? {
                ...review, granted: false, permit_issued: true, execution_may_begin: false,
                session_id: sessionId,
                next_step: 'Call consume_execution_permit with this signed permit and the unchanged environment_id, manifest, action_args, and session_id. Execute only if that second call returns execution_may_begin=true.',
              }
            : review);
          const pending = await createApprovalRequest({
            ownerId,
            tenantId: tenantId ?? '',
            sessionId,
            toolName: 'consume_external_action',
            args: { environment_id: environmentId, manifest, action_args: actionArgs, session_id: sessionId },
          });
          return mcpToolResult(id, {
            status: 'approval_required',
            disposition: 'NEEDS_HUMAN',
            request_id: pending.requestId,
            session_id: sessionId,
            tool_name: manifest.name,
            risk: review.risk,
            expires_at: new Date(pending.expiresAt).toISOString(),
            approval_url: new URL(`/approvals/link?id=${pending.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
            receipt_id: review.receiptId ?? null,
            execution_granted: false,
            recovery_state: externalApprovalRecovery?.recoveryState,
            M: externalApprovalRecovery?.M,
            n_stable: externalApprovalRecovery?.nStable,
            canary_passed: externalApprovalRecovery?.canaryPassed,
            next_step: externalApprovalCanPrepareWhileRestoring
              ? 'This request is only for human review of the exact external action. Approval does not bypass recovery: consumption remains blocked while the session is RESTORING. After recovery reaches VERIFIED or NORMAL, call consume_external_action with the same manifest and arguments plus approval_request_id, then consume_execution_permit with the returned permit and unchanged arguments. The adapter must act only if the second call returns execution_may_begin=true. The request may expire first.'
              : 'A human approver must review this exact external action. After approval, call consume_external_action with the same manifest and arguments plus approval_request_id to obtain a signed permit; then call consume_execution_permit with that permit and unchanged arguments. The adapter must act only if the second call returns execution_may_begin=true.',
          });
        }
        if (toolName === 'consume_execution_permit') {
          const executionPermit = typeof args.execution_permit === 'string' ? args.execution_permit : '';
          if (!executionPermit) return invalidParams(id ?? null, 'execution_permit is required');
          const finalReview = await interceptToolCall({
            id: crypto.randomUUID(),
            name: 'consume_execution_permit',
            arguments: {
              environment_id: environmentId,
              manifest_hash: typeof manifest.name === 'string' ? hashGovernanceArguments({ manifest }).slice(0, 32) : 'invalid',
              effect_hash: hashGovernanceArguments({ action_args: actionArgs }).slice(0, 32),
            },
            session_id: sessionId,
            actor_id: actorId,
            task_context: 'Final execution-time constitutional recheck for a signed external effect permit.',
          });
          if (!finalReview.approved) {
            return mcpToolResult(id, {
              granted: false, execution_may_begin: false,
              decision: finalReview.decision, disposition: 'DENY',
              reason: finalReview.reason,
            });
          }
          const finalCanonical = await canonicalStateReader.read({
            sessionId, actorId, capability: 'external', authorization: 'authorized',
          });
          if (!finalCanonical.available || !canonicalExecutionAllowed(finalCanonical.state).allowed) {
            return mcpToolResult(id, {
              granted: false, execution_may_begin: false, decision: 'DENIED_LOCKED',
              reason: finalCanonical.reason ?? 'Final canonical recovery check denied execution permit consumption.',
            });
          }
          const result = await consumeExternalExecutionPermit({
            environmentId, manifest, actionArgs, sessionId, actorId,
            ownerId, tenantId: tenantId ?? '', executionPermit,
          });
          if (!result.granted) {
            return mcpToolResult(id, {
              ...result, session_id: sessionId, execution_may_begin: false,
            });
          }
          try {
            await writeGovernanceReceipt({
              receipt_id: `EXTERNAL-PERMIT-${result.permitId}`,
              session_id: sessionId,
              actor_id: actorId,
              tool_name: manifest.name,
              args_hash: hashGovernanceArguments({
                environment_id: environmentId,
                session_id: sessionId,
                permit_id: result.permitId,
                effect_sha256: result.effectHash,
              }).slice(0, 32),
              decision: 'EXTERNAL_EXECUTION_PERMIT_CONSUMED',
              crs: finalReview.crs,
              reason: `External one-time execution permit consumed before adapter side effect; decision_id=${result.decisionId}; effect_sha256=${result.effectHash}; permit_id=${result.permitId}; manifest_sha256=${hashGovernanceArguments({ manifest }).slice(0, 32)}.`,
              sigma_viol: finalCanonical.state.sigmaViol,
            });
          } catch {
            return mcpToolResult(id, {
              ...result,
              granted: false,
              execution_may_begin: false,
              decision: 'DENIED_LOCKED',
              disposition: 'DEFER',
              reason: 'The exact permit was consumed, but its execution receipt could not be persisted. The adapter must not execute; a new authorization is required.',
            });
          }
          return mcpToolResult(id, {
            ...result,
            session_id: sessionId,
            execution_may_begin: true,
            warning: 'The signed exact-effect permit was consumed once and its audit receipt persisted. Execute only the unchanged action_args from this call and emit the external result/audit event.',
          });
        }
        const approvalRequestId = typeof args.approval_request_id === 'string' ? args.approval_request_id : undefined;
        if (!approvalRequestId) {
          return invalidParams(id ?? null, 'tenant-bound approval_request_id is required after human approval');
        }
        const result = await consumeExternalAction({
          environmentId, manifest, actionArgs, sessionId, actorId, ownerId, tenantId,
          approvalRequestId,
        });
        return mcpToolResult(id, {
          ...result,
          session_id: sessionId,
          granted: false,
          approval_consumed: result.granted,
          permit_issued: result.granted,
          execution_may_begin: false,
          execution_permit: result.executionPermit ?? null,
          effect_sha256: result.effectHash ?? null,
          mandate_decision_id: result.mandateDecisionId ?? null,
          next_step: result.granted
            ? 'Call consume_execution_permit with this execution_permit and the unchanged environment_id, manifest, action_args, and session_id. Execute only if that second call returns execution_may_begin=true.'
            : undefined,
          warning: result.granted
            ? 'The human approval was consumed and a signed effect-bound permit was issued, but execution is not yet authorized. A second one-time permit-consumption call is mandatory. Any changed recipient, reply-to, destination, account, amount, payload, or attachment invalidates the permit.'
            : undefined,
        });
      } catch (error) {
        return NextResponse.json({ jsonrpc: '2.0', error: {
          code: -32031,
          message: error instanceof Error ? error.message : 'External capability governance failed closed',
        }, id }, { status: 400 });
      }
    }

    // Reference-monitor admission happens at the MCP transport boundary too.
    // A guessed or dynamically invented tool name must not be treated as a
    // harmless "not found" case or allowed to reach any extension resolver.
    // Capability is explicit and fail-closed; execution applies the same
    // check again inside executeGovernedTool for defense in depth.
    try {
      requireKnownToolCapability(dispatchToolName);
    } catch {
      // Discovery is advisory only. It can inform registration workflows, but
      // it must never become an authorization source at the execution boundary.
      // A tool is executable only after explicit capability registration.
      return NextResponse.json({
        jsonrpc: '2.0',
        error: {
          code: -32030,
          message: 'Tool capability is not explicitly registered for this environment; execution denied by the Lex reference monitor',
        },
        id,
      });
    }

    // Capability filtering is enforced again at call time. Hiding a tool from
    // tools/list is not an authorization boundary by itself because clients
    // can still guess a tool name.
    if (!canCallTool(profile, dispatchToolName)) {
      return NextResponse.json({
        jsonrpc: '2.0',
        error: { code: -32601, message: `Tool not found: ${toolName}` },
        id,
      });
    }
    const resolvedToolFn = resolveTool(dispatchToolName);

    if (!resolvedToolFn) {
      return NextResponse.json({
        jsonrpc: '2.0',
        error: { code: -32601, message: `Tool not found: ${toolName}` },
        id,
      });
    }
    let toolFn: ToolHandler = resolvedToolFn;

    if (!operator && (apiKey || sessionKeyId)) {
      const consumption = apiKey ? await validateAndConsumeKey(apiKey) : await consumeApiKeyById(sessionKeyId!);
      if (!consumption.valid) {
        logMcpAuth(toolName, credentialPath, 'rejected_key_consumption', profile);
        return unauthorized(id);
      }
      // Use the atomically re-read key after consumption for ownership and
      // profile selection, so a concurrent revoke/plan change cannot retain
      // stale privileges from the preflight validation above.
      ownerId = String(consumption.key?.id ?? 'anonymous');
      tenantId = consumption.key?.tenant_id ?? ownerId;
      actorId = `api_key:${ownerId}`;
      profile = profileForApiKey(consumption.key?.plan);
      if (!canCallTool(profile, dispatchToolName)) return unauthorized(id);
    }

    // Recovery control never accepts a caller-selected session. Bind the pulse
    // to the authenticated principal's default session for both client and operator callers.
    const clientSessionId = dispatchToolName === 'request_recovery_pulse'
      ? defaultMcpSessionId(actorId)
      : (args.session_id as string | undefined) ?? defaultMcpSessionId(actorId);
    const ownerSessionPrefix = `${ownerId}:`;
    const diagnosticSessionTools = new Set([
      'get_constitutional_state', 'get_recent_receipts', 'explain_denial',
    ]);
    if (!operator && diagnosticSessionTools.has(dispatchToolName)
      && args.session_id !== undefined
      && !clientSessionId.startsWith(ownerSessionPrefix)) {
      return invalidParams(id ?? null, 'session_id must belong to the authenticated caller');
    }
    const sessionId = canonicalMcpSessionId(ownerId, clientSessionId, operator);
    if (dispatchToolName === 'request_recovery_pulse') {
      const pulseRate = await checkRateLimit(`recovery-pulse:${ownerId}`, 6, 60);
      if (pulseRate.storageError) {
        return NextResponse.json({ jsonrpc: '2.0', error: { code: -32003, message: 'Recovery control temporarily unavailable; no pulse was requested' }, id }, { status: 503 });
      }
      if (!pulseRate.allowed) {
        return NextResponse.json({ jsonrpc: '2.0', error: { code: -32029, message: 'Recovery pulse rate limit reached; wait before requesting another pulse' }, id }, { status: 429, headers: { 'Retry-After': String(pulseRate.retryAfter) } });
      }
    }
    try {
      await runZTrajMigrations();
      if (dispatchToolName === 'request_recovery_pulse' || dispatchToolName === 'advance_recovery_plane') {
        const bootstrap = await ensureCanonicalTrajectoryState(sessionId);
        if (!bootstrap.verified || bootstrap.sessionId !== sessionId) {
          return NextResponse.json({
            jsonrpc: '2.0',
            error: { code: -32003, message: 'Canonical governance state temporarily unavailable' },
            id,
          }, { status: 503 });
        }
      }
    } catch {
      return NextResponse.json({
        jsonrpc: '2.0',
        error: { code: -32003, message: 'Governance storage temporarily unavailable' },
        id,
      }, { status: 503 });
    }

    try {
      // Non-operator sessions are namespaced by authenticated API-key identity,
      // independent of plan/profile. A supplied label is never an authorization
      // credential; already-canonical own-prefix IDs are accepted without doubling.
      if (dispatchToolName === 'request_approval_envelope') {
        toolFn = async requestArgs => {
          try {
            const created = await requestApprovalEnvelope({
              owner_id: ownerId,
              tenant_id: tenantId ?? '',
              session_id: sessionId,
              allowed_tools: Array.isArray(requestArgs.allowed_tools) ? requestArgs.allowed_tools as string[] : [],
              branch_prefixes: Array.isArray(requestArgs.branch_prefixes) ? requestArgs.branch_prefixes as string[] : undefined,
              path_prefixes: Array.isArray(requestArgs.path_prefixes) ? requestArgs.path_prefixes as string[] : [],
              max_uses: Number(requestArgs.max_uses),
              risk_ceiling: requestArgs.risk_ceiling === 'external' ? 'external' : 'write',
              expires_at: typeof requestArgs.expires_at === 'number' || typeof requestArgs.expires_at === 'string'
                ? requestArgs.expires_at : Number.NaN,
            });
            return JSON.stringify({
              status: 'pending_human_approval',
              envelope_id: created.envelope.envelope_id,
              envelope_hash: created.envelope.envelope_hash,
              request_id: created.requestId,
              expires_at: new Date(created.expiresAt).toISOString(),
              approval_url: new URL(`/approvals/link?id=${created.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
              next_step: 'A human owner must approve this exact envelope. After approval, call activate_approval_envelope with envelope_id, envelope_hash, and approval_request_id. The envelope is inactive until that activation succeeds.',
            });
          } catch (error) {
            return `Error: ${error instanceof Error ? error.message : 'Envelope request failed.'}`;
          }
        };
      } else if (dispatchToolName === 'activate_approval_envelope') {
        toolFn = async requestArgs => {
          try {
            const activated = await activateApprovalEnvelope({
              envelopeId: String(requestArgs.envelope_id ?? ''),
              envelopeHash: String(requestArgs.envelope_hash ?? ''),
              ownerId, tenantId: tenantId ?? '', sessionId,
              approvalRequestId: String(requestArgs.approval_request_id ?? args.approval_request_id ?? ''),
            });
            return JSON.stringify({
              status: 'active',
              envelope_id: activated.envelope_id,
              grant_id: activated.grant_id,
              expires_at: new Date(activated.expires_at).toISOString(),
              max_uses: activated.max_uses,
            });
          } catch (error) {
            return `Error: ${error instanceof Error ? error.message : 'Envelope activation failed.'}`;
          }
        };
      } else if (dispatchToolName === 'list_pending_approvals') {
        toolFn = async () => JSON.stringify({
          pending: await listPendingApprovalRequestsForSession({
            ownerId, tenantId: tenantId ?? '', sessionId,
          }),
          next_step: 'An owner may approve each request independently, including through the batch approval endpoint. Listing does not grant authority.',
        });
      } else if (dispatchToolName === 'request_approval') {
        toolFn = async requestArgs => {
          const requestedTool = requestArgs.tool_name;
          const proposedArgs = requestArgs.arguments;
          if (typeof requestedTool !== 'string' || !isRecord(proposedArgs)) {
            return 'Error: tool_name and an arguments object are required.';
          }
          if (requestedTool === 'request_approval') return 'Error: request_approval cannot approve itself.';
          try { requireKnownToolCapability(requestedTool); } catch {
            return 'Error: the requested tool is not registered as a governed capability.';
          }
          if (!canCallTool(profile, requestedTool)) return 'Error: this caller is not authorized for the requested tool.';
          const rate = await checkRateLimitReserve(`approval-request:${ownerId}`, 25, 60 * 60);
          if (rate.storageError) throw new Error('Approval request admission is unavailable.');
          if (!rate.allowed) return 'Error: approval request rate limit reached; try again later.';
          const exactArgs: Record<string, unknown> = { ...proposedArgs, session_id: sessionId };
          if (requestedTool === 'activate_plan') {
            const planId = typeof exactArgs.plan_id === 'string' ? exactArgs.plan_id : '';
            const manifestHash = typeof exactArgs.manifest_hash === 'string' ? exactArgs.manifest_hash : '';
            const draft = planId ? await getPlan(planId, ownerId, tenantId ?? '', sessionId) : undefined;
            if (!draft || draft.status !== 'DRAFT' || draft.manifestHash !== manifestHash) {
              return 'Error: activate_plan approval must reference an existing draft and its exact manifest_hash.';
            }
            exactArgs.plan_summary = {
              plan_id: draft.planId, manifest_hash: draft.manifestHash,
              repository: draft.manifest.repository, branch: draft.manifest.branch,
              branch_head_sha: draft.manifest.branch_head_sha, base: draft.manifest.base,
              base_head_sha: draft.manifest.base_head_sha, pr_base_head_sha: draft.manifest.pr_base_head_sha ?? null,
              writes: draft.manifest.writes.map(write => ({ ...write })),
              pr: draft.manifest.pr ?? null,
            };
          }
          const created = await createApprovalRequest({ ownerId, tenantId: tenantId ?? '', sessionId, toolName: requestedTool, args: exactArgs });
          if (requestedTool === 'activate_plan') {
            await markPlanAwaitingApproval({
              planId: String(exactArgs.plan_id), ownerId, tenantId: tenantId ?? '', sessionId,
              manifestHash: String(exactArgs.manifest_hash), approvalRequestId: created.requestId,
            });
          }
          return JSON.stringify({
            request_id: created.requestId,
            expires_at: new Date(created.expiresAt).toISOString(),
            approval_url: new URL(`/approvals/link?id=${created.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
          });
        };
      }
      const scopedArgs = !operator
        ? { ...args, session_id: sessionId }
        : args;
      const runId = typeof args.run_id === 'string' ? args.run_id : undefined;
      const leaseToken = typeof args.lease_token === 'string' ? args.lease_token : undefined;
      const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key : undefined;
      const hasRunMetadata = runId !== undefined || leaseToken !== undefined || idempotencyKey !== undefined;
      if (hasRunMetadata && (!runId || !leaseToken || !idempotencyKey)) {
        return invalidParams(id ?? null, 'run_id, lease_token, and idempotency_key are required together');
      }
      const baseToolArgs = hasRunMetadata
        ? Object.fromEntries(Object.entries(scopedArgs).filter(([key]) =>
          !['run_id', 'lease_token', 'idempotency_key', 'risk_cost'].includes(key)))
        : scopedArgs;
      const executionArgs = dispatchToolName === 'preview_patch_file'
        ? Object.fromEntries(Object.entries(baseToolArgs).filter(([key]) => key !== 'approval_token'))
        : baseToolArgs;
      // Normalize optional defaults before approval hashing. This ensures the
      // exact approved action binds the effective PR base/body and branch source,
      // even when a client omits optional fields on both attempts.
      const normalizedExecutionArgs = dispatchToolName === 'open_pr'
        ? {
          ...executionArgs,
          base: typeof executionArgs.base === 'string' ? executionArgs.base : 'main',
          body: typeof executionArgs.body === 'string' ? executionArgs.body : '',
        }
        : dispatchToolName === 'create_branch'
          ? {
            ...executionArgs,
            from_branch: typeof executionArgs.from_branch === 'string' ? executionArgs.from_branch : 'main',
          }
          : executionArgs;
      let toolArgs = bindGovernanceToolSession(dispatchToolName, normalizedExecutionArgs, sessionId);
      // Caller-supplied internal grant metadata is never trusted.
      delete (toolArgs as Record<string, unknown>).__scoped_grant_id;
      const requestedCapability = getToolCapability(dispatchToolName);
      let planAuthorization: PlanExecutionContext | PlanActivationContext | undefined;
      let planEvidence: Awaited<ReturnType<typeof write_file_with_evidence>> | Awaited<ReturnType<typeof open_pr_with_evidence>> | undefined;
      let planBeforeState: Awaited<ReturnType<typeof canonicalStateReader.refresh>> | undefined;
      let planPostconditionVerified: boolean | undefined;

      if (dispatchToolName === 'draft_plan') {
        toolFn = async handlerArgs => {
          const branchName = typeof handlerArgs.branch === 'string' ? handlerArgs.branch : '';
          const baseName = typeof handlerArgs.base === 'string' ? handlerArgs.base : '';
          const writes = handlerArgs.writes as Parameters<typeof createPlanDraft>[0]['writes'];
          const preflight = await verifyGitHubPlanPreconditions({
            branch: branchName, base: baseName, writes,
            prBase: isRecord(handlerArgs.pr) && typeof handlerArgs.pr.base === 'string' ? handlerArgs.pr.base : undefined,
          });
          const draft = await createPlanDraft({
            ownerId, tenantId: tenantId ?? '', sessionId,
            branch: branchName, base: baseName,
            branchHeadSha: preflight.branchHeadSha, baseHeadSha: preflight.baseHeadSha,
            prBaseHeadSha: preflight.prBaseHeadSha, writes,
            ...(isRecord(handlerArgs.pr) ? { pr: handlerArgs.pr as unknown as Parameters<typeof createPlanDraft>[0]['pr'] } : {}),
          });
          return JSON.stringify({
            status: draft.status, plan_id: draft.planId, manifest_hash: draft.manifestHash,
            repository: draft.manifest.repository, branch: draft.manifest.branch,
            branch_head_sha: draft.manifest.branch_head_sha, base: draft.manifest.base,
            base_head_sha: draft.manifest.base_head_sha, pr_base_head_sha: draft.manifest.pr_base_head_sha ?? null,
            writes: draft.manifest.writes.length,
            approval_next_step: 'Review this exact manifest, then call request_approval with tool_name=activate_plan and arguments={plan_id, manifest_hash}.',
          });
        };
      } else if (dispatchToolName === 'get_plan_status') {
        toolFn = async handlerArgs => JSON.stringify(await getPlanStatus({
          planId: String(handlerArgs.plan_id ?? ''), ownerId, tenantId: tenantId ?? '', sessionId,
        }));
      } else if (dispatchToolName === 'reconcile_plan') {
        if (!operator) return mcpToolResult(id, { status: 'denied', reason: 'Plan reconciliation is operator-only.' });
        toolFn = async handlerArgs => {
          const stepIndex = Number(handlerArgs.step_index);
          const after = await canonicalStateReader.refresh({ sessionId, actorId, capability: 'recovery' });
          return JSON.stringify(await reconcilePlan({
            planId: String(handlerArgs.plan_id ?? ''), ownerId, tenantId: tenantId ?? '', sessionId,
            stepIndex,
            confirmExecutionStopped: handlerArgs.confirm_execution_stopped === true,
            operatorAuthorized: operator,
            afterMeasurement: after.available ? {
              C: after.state.C, R: after.state.R, S: after.state.S, M: after.state.M,
            } : undefined,
          }));
        };
      } else if (dispatchToolName === 'activate_plan') {
        const planId = typeof toolArgs.plan_id === 'string' ? toolArgs.plan_id : '';
        const manifestHash = typeof toolArgs.manifest_hash === 'string' ? toolArgs.manifest_hash : '';
        const activationRequestId = typeof args.approval_request_id === 'string' ? args.approval_request_id : '';
        if (!planId || !manifestHash || !activationRequestId) {
          return invalidParams(id ?? null, 'plan_id, manifest_hash, and the exact approval_request_id are required.');
        }
        const activationPlan = await getPlan(planId, ownerId, tenantId ?? '', sessionId);
        if (!activationPlan || activationPlan.manifestHash !== manifestHash
          || !['AWAITING_APPROVAL', 'ACTIVATING', 'ACTIVE'].includes(activationPlan.status)) {
          return mcpToolResult(id, { status: 'denied', reason: 'Plan manifest is not awaiting this activation.' });
        }
        toolArgs.plan_summary = {
          plan_id: activationPlan.planId, manifest_hash: activationPlan.manifestHash,
          repository: activationPlan.manifest.repository, branch: activationPlan.manifest.branch,
          branch_head_sha: activationPlan.manifest.branch_head_sha, base: activationPlan.manifest.base,
          base_head_sha: activationPlan.manifest.base_head_sha, pr_base_head_sha: activationPlan.manifest.pr_base_head_sha ?? null,
          writes: activationPlan.manifest.writes.map(write => ({ ...write })),
          pr: activationPlan.manifest.pr ?? null,
        };
        const approvalState = await getApprovalRequestStatus({
          requestId: activationRequestId, ownerId, tenantId: tenantId ?? '', sessionId,
          toolName: 'activate_plan', args: toolArgs,
        });
        if (approvalState.status === 'approved') {
          if (activationPlan.status === 'ACTIVE') {
            return mcpToolResult(id, { status: 'denied', reason: 'Plan is already active but its approval request is not marked used; inspect durable state.' });
          }
          await beginPlanActivation({
            planId, ownerId, tenantId: tenantId ?? '', sessionId,
            manifestHash, activationRequestId,
          });
        } else if (approvalState.status === 'used') {
          if (activationPlan.status === 'ACTIVE'
            && activationPlan.activationRequestId === activationRequestId) {
            const existingTrajectory = await getTrajectoryState(sessionId);
            try {
              const { ensureApprovedDurablePlanManifest, planStepManifestFailureReason, logManifestProducerFailure } = await import('@/lib/agents/action_plan_manifest_producer');
              const verified = await ensureApprovedDurablePlanManifest(activationPlan);
              if (!verified) {
                return mcpToolResult(id, {
                  status: 'denied',
                  decision: 'DENIED_MANIFEST_STORE',
                  reason: 'manifest_missing',
                  execution_granted: false,
                });
              }
            } catch (error) {
              const { planStepManifestFailureReason, logManifestProducerFailure } = await import('@/lib/agents/action_plan_manifest_producer');
              const reason = planStepManifestFailureReason(error);
              logManifestProducerFailure({
                ownerId, tenantId: tenantId ?? '', sessionId, planId,
              }, reason ?? 'manifest_store_unavailable', error);
              if (reason === 'manifest_conflict') {
                return mcpToolResult(id, {
                  status: 'denied',
                  decision: 'DENIED_MANIFEST_CONFLICT',
                  reason: 'manifest_conflict',
                  execution_granted: false,
                });
              }
              if (error instanceof Error && error.message === 'action_plan_manifest_plan_not_approved') {
                return mcpToolResult(id, {
                  status: 'denied',
                  decision: 'DENIED_MANIFEST_STORE',
                  reason: 'manifest_missing',
                  execution_granted: false,
                });
              }
              return mcpToolResult(id, {
                status: 'denied',
                decision: 'DENIED_MANIFEST_STORE',
                reason: reason === 'manifest_store_unavailable' || !reason ? 'manifest_store_unavailable' : reason,
                execution_granted: false,
              });
            }
            return mcpToolResult(id, {
              status: 'active', plan_id: planId, manifest_hash: manifestHash,
              trajectory_plan_id: existingTrajectory?.plan.planId ?? activationPlan.trajectoryPlanId,
              expires_at: existingTrajectory?.expiresAt ? new Date(existingTrajectory.expiresAt).toISOString() : null,
              idempotent_activation_retry: true,
            });
          }
          if (activationPlan.status !== 'ACTIVATING'
            || activationPlan.activationRequestId !== activationRequestId) {
            return mcpToolResult(id, { status: 'denied', reason: 'Used approval is not bound to this durable plan activation checkpoint.' });
          }
        } else if (approvalState.status === 'denied' || approvalState.status === 'expired') {
          await expirePlanActivation({
            planId, ownerId, tenantId: tenantId ?? '', sessionId, activationRequestId,
          });
          return mcpToolResult(id, {
            status: 'expired', approval_status: approvalState.status,
            reason: approvalState.reason ?? 'The plan approval was denied or expired; draft a new plan.',
            execution_granted: false,
          });
        } else {
          return mcpToolResult(id, {
            status: 'approval_required', approval_status: approvalState.status,
            reason: approvalState.reason ?? 'The exact operator approval is not yet available.',
            execution_granted: false,
          });
        }
        planAuthorization = await createPlanActivationContext({
          planId, ownerId, tenantId: tenantId ?? '', sessionId, manifestHash, activationRequestId,
        });
        toolFn = async () => {
          try {
            const activated = await activatePlan({
              planId, ownerId, tenantId: tenantId ?? '', sessionId, manifestHash, activationRequestId,
            });
            return JSON.stringify({
              status: 'active', plan_id: planId, manifest_hash: manifestHash,
              trajectory_plan_id: activated.trajectoryState.plan.planId,
              expires_at: new Date(activated.trajectoryState.expiresAt ?? Date.now()).toISOString(),
              next_step: 'Submit the exact next write_file action from the approved manifest. Each step is checked against the manifest and live GitHub state.',
            });
          } catch (error) {
            if (error instanceof Error && error.message === 'manifest_conflict') {
              return JSON.stringify({
                status: 'denied',
                decision: 'DENIED_MANIFEST_CONFLICT',
                reason: 'manifest_conflict',
                execution_granted: false,
              });
            }
            const { planStepManifestFailureReason, logManifestProducerFailure } = await import('@/lib/agents/action_plan_manifest_producer');
            const storeReason = planStepManifestFailureReason(error);
            const message = error instanceof Error ? error.message : '';
            const activationReason = message === 'Plan is not at the exact approved activation checkpoint.'
              ? 'plan_activation_checkpoint_mismatch'
              : message === 'Plan activation state changed before trajectory creation.'
                ? 'plan_activation_state_changed'
                : message === 'An existing trajectory is active, locked, or in flight; resolve it before activating a plan.'
                  ? 'trajectory_busy'
                  : message === 'Plan could not be activated atomically with its trajectory.'
                    ? 'plan_activation_not_atomic'
                    : message === 'Plan activation committed but status verification failed.'
                      ? 'plan_activation_unverified'
                      : null;
            const storeFailure = storeReason === 'manifest_conflict'
              || (storeReason === 'manifest_store_unavailable'
                && /SQLITE_|database is locked|SQLITE_LOCKED|manifest_store|manifest_busy|manifest_producer|action_plan_manifest_/i.test(message));
            const reason = activationReason
              ?? (storeFailure ? storeReason : null)
              ?? (/SQLITE_|database is locked|constraint/i.test(message) ? 'manifest_store_unavailable' : 'plan_activation_failed');
            logManifestProducerFailure({
              ownerId, tenantId: tenantId ?? '', sessionId, planId,
            }, reason, error);
            return JSON.stringify({
              status: 'denied',
              decision: reason === 'manifest_conflict'
                ? 'DENIED_MANIFEST_CONFLICT'
              : reason === 'manifest_store_unavailable'
                ? 'DENIED_MANIFEST_STORE'
                : 'DENIED_BLOCKED',
              reason,
              execution_granted: false,
            });
          }
        };
      }


      // Approved retries are checked against the current canonical snapshot
      // before trajectory-plan admission. This preflight is read-only: a denied
      // retry cannot trigger recovery advancement or alter the trajectory.
      if (requestedCapability?.approvalRequired
        && (args.approval_token !== undefined || args.approval_request_id !== undefined)) {
        const recoveryPreflight = await canonicalStateReader.read({
          sessionId,
          actorId,
          capability: requestedCapability.capability,
          authorization: 'approval_required',
        });
        if (!recoveryPreflight.available) {
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName: dispatchToolName, args: toolArgs,
            decision: 'DENIED_LOCKED',
            reason: recoveryPreflight.reason ?? 'Canonical governance state unavailable; no action was executed.',
          });
          return mcpToolResult(id, {
            status: 'denied',
            decision: 'DENIED_LOCKED',
            reason: recoveryPreflight.reason ?? 'Canonical governance state unavailable; no action was executed.',
            approval_created: false,
          });
        }
        const recoveryGate = canonicalExecutionAllowed(recoveryPreflight.state);
        if (!recoveryGate.allowed) {
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName: dispatchToolName, args: toolArgs,
            decision: 'DENIED_BLOCKED',
            reason: recoveryGate.reason ?? 'Canonical governance state denied execution; no action was executed.',
            state: recoveryPreflight.state,
          });
          return mcpToolResult(id, {
            status: 'denied',
            decision: 'DENIED_BLOCKED',
            reason: recoveryGate.reason ?? 'Canonical governance state denied execution; no action was executed.',
            recovery_state: recoveryPreflight.state.recoveryState,
            ...quarantineHint(recoveryPreflight.state),
            M: recoveryPreflight.state.M,
            n_stable: recoveryPreflight.state.nStable,
            canary_passed: recoveryPreflight.state.canaryPassed === true,
            approval_created: false,
            next_step: recoveryPreflight.state.M >= 0.15
              && recoveryPreflight.state.nStable >= 3
              && !recoveryPreflight.state.canaryPassed
              ? 'The server issues the recovery canary automatically once velocity is below the stability threshold; retry the action after the next governed observation.'
              : 'Continue safe governed observations, at least 5 seconds apart (10 to 15 seconds after a recent breach), until the stability and velocity requirements are met. The server then issues the recovery canary automatically. See docs/recovery-runbook.md.',
          });
        }
      }

      const sessionPlan = await getPlanForSession({
        ownerId, tenantId: tenantId ?? '', sessionId,
      });
      const PLAN_STEP_TOOLS = new Set(['write_file', 'open_pr', 'patch_file', 'create_branch']);
      const manifestBoundPlanStep = sessionPlan?.status === 'ACTIVE' && PLAN_STEP_TOOLS.has(dispatchToolName);

      if (requestedCapability?.approvalRequired
        && args.approval_token === undefined
        && args.approval_request_id === undefined
        && !manifestBoundPlanStep
        && dispatchToolName !== 'activate_approval_envelope') {
        // Do the non-human governance work first. A human approval is useful
        // only after Lex establishes that this session is healthy enough to
        // reach the execution gate; otherwise we create an approval that can
        // never be consumed and force the user through avoidable friction.
        const canonical = await canonicalStateReader.read({
          sessionId,
          actorId,
          capability: requestedCapability.capability,
          authorization: 'approval_required',
        });
        if (!canonical.available) {
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName: dispatchToolName, args: toolArgs,
            decision: 'DENIED_LOCKED',
            reason: canonical.reason ?? 'Canonical governance state unavailable; no approval was created.',
          });
          return mcpToolResult(id, {
            status: 'denied',
            decision: 'DENIED_LOCKED',
            reason: canonical.reason ?? 'Canonical governance state unavailable; no approval was created.',
            approval_created: false,
          });
        }
        const preflight = canonicalExecutionAllowed(canonical.state);
        if (!preflight.allowed) {
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName: dispatchToolName, args: toolArgs,
            decision: 'DENIED_BLOCKED',
            reason: preflight.reason ?? 'Canonical governance state denied execution; no approval was created.',
            state: canonical.state,
          });
          return mcpToolResult(id, {
            status: 'denied',
            decision: 'DENIED_BLOCKED',
            reason: preflight.reason ?? 'Canonical governance state denied execution; no approval was created.',
            recovery_state: canonical.state.recoveryState,
            ...quarantineHint(canonical.state),
            M: canonical.state.M,
            n_stable: canonical.state.nStable,
            canary_passed: canonical.state.canaryPassed === true,
            approval_created: false,
            next_step: canonical.state.M >= 0.15 && canonical.state.nStable >= 3 && !canonical.state.canaryPassed
              ? `The server issues the recovery canary automatically once the requirements are met; n_stable is ${canonical.state.nStable}/3 and velocity must be below the stability threshold before the canary can pass, then retry the action.`
              : `Continue safe governed observations, at least 5 seconds apart, until n_stable reaches 3/3 and velocity is below the stability threshold${canonical.state.canaryPassed ? '' : '; the recovery canary is still needed once those requirements are met'}, then retry the action. See docs/recovery-runbook.md.`,
          });
        }
        // Match is read-only. The executor consumes the grant only after its own canonical recovery gate passes.
        const envelopeCandidate = classifyReversibility(dispatchToolName, toolArgs).envelopeEligible
          ? await findMatchingApprovalEnvelope({
            ownerId, tenantId: tenantId ?? '', sessionId, toolName: dispatchToolName, args: toolArgs, nowMs: Date.now(),
          })
          : null;
        const scopedGrantCandidate = envelopeCandidate ?? await findMatchingScopedGrant({
          ownerId, toolName: dispatchToolName, args: toolArgs, nowMs: Date.now(),
        });
        if (scopedGrantCandidate) {
          (toolArgs as Record<string, unknown>).__scoped_grant_id = scopedGrantCandidate.grant_id;
        } else {
          const configuredApprovalLimit = Number(env.LEX_APPROVAL_IMPLICIT_LIMIT ?? '20');
        const approvalLimit = Number.isSafeInteger(configuredApprovalLimit) && configuredApprovalLimit > 0
          ? Math.min(configuredApprovalLimit, 1000)
          : 20;
        const approvalRate = await checkRateLimit(`approval-implicit:${ownerId}`, approvalLimit, 3600);
        if (approvalRate.storageError) {
          return NextResponse.json({
            jsonrpc: '2.0',
            error: { code: -32003, message: 'Approval admission temporarily unavailable; no request was created' },
            id,
          }, { status: 503 });
        }
        if (!approvalRate.allowed) {
          return NextResponse.json({
            jsonrpc: '2.0',
            error: { code: -32029, message: 'Implicit approval request rate limit reached; no request was created' },
            id,
          }, { status: 429, headers: { 'Retry-After': String(approvalRate.retryAfter) } });
        }
        try {
          const pending = await createApprovalRequest({
            ownerId,
            tenantId: tenantId ?? '',
            sessionId,
            toolName: dispatchToolName,
            args: toolArgs,
          });
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName: dispatchToolName, args: toolArgs,
            decision: 'APPROVAL_REQUIRED',
            reason: 'Human approval is pending; the governed action was not dispatched.',
            state: canonical.state,
          });
          return mcpToolResult(id, {
            status: 'approval_required',
            request_id: pending.requestId,
            tool_name: dispatchToolName,
            expires_at: new Date(pending.expiresAt).toISOString(),
            approval_url: new URL(`/approvals/link?id=${pending.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
            recovery_state: canonical.state.recoveryState,
            ...quarantineHint(canonical.state),
            M: canonical.state.M,
            n_stable: canonical.state.nStable,
            canary_passed: canonical.state.canaryPassed === true,
            next_step: 'A human approver must review this exact action. After approval, retry the same tool with approval_request_id and unchanged arguments.',
          });
        } catch {
          return NextResponse.json({
            jsonrpc: '2.0',
            error: { code: -32003, message: 'Could not create a pending approval request; no action was started' },
            id,
          }, { status: 503 });
        }
        }
      }
      let runContext: AutonomousRunContext | undefined;
      if (runId && leaseToken && idempotencyKey) {
        const run = await getAutonomousRun(runId);
        if (!run || run.sessionId !== sessionId) {
          return NextResponse.json({ jsonrpc: '2.0', error: { code: -32041, message: 'Autonomous run not found for this session' }, id });
        }
        runContext = {
          lease: { runId, leaseToken },
          idempotencyKey,
          expectedCheckpointVersion: run.checkpointVersion,
          riskCost: typeof args.risk_cost === 'number' ? args.risk_cost : 1,
        };
      }

      // Constitutional authorization is the single dispatch boundary for
      // every MCP-exposed tool. Read-only results may be reused by the
      // executor's cache, but authorization is recomputed for every call.
      // Non-read tools are never cached and still pass through the same
      // constitutional decision point.
      // fix (2026-09-06): trajectory-aware dispatch. Plan-declaring/status/
      // clear tools always go through bare executeGovernedTool — they
      // manage trajectory state, so gating them BY a trajectory would be
      // circular. For every other tool: if this session has declared an
      // active (unlocked, incomplete) plan via declare_trajectory_plan,
      // route through executeGovernedTrajectoryAction instead — plan-level
      // scope/order/drift enforcement on top of, not instead of, the same
      // per-call constitutional authorization as before. Sessions that
      // never declare a plan are completely unaffected: falls straight
      // through to the original bare path.
      // Recovery pulses mutate canonical trajectory state, so authorization must
      // be checked before trajectory-plan dispatch can execute any handler.
      if (dispatchToolName === 'advance_recovery_plane' && !operator) {
        logMcpAuth(toolName, credentialPath, 'rejected_operator_authority_required', profile);
        return unauthorized(id);
      }
      if (dispatchToolName === 'run_recovery_canary' && !operator && !isCanaryOwnerAllowed(ownerId)) {
        logMcpAuth(toolName, credentialPath, 'rejected_canary_owner_not_allowlisted', profile);
        return NextResponse.json({
          jsonrpc: '2.0',
          result: {
            content: [{ type: 'text', text: 'run_recovery_canary is restricted to allowlisted operator owners. Your credential is valid, but this owner is not in LEX_CANARY_OWNER_IDS. Ask the operator to add it.' }],
            isError: true,
          },
          id,
        });
      }
      const TRAJECTORY_META_TOOLS = new Set(['declare_trajectory_plan', 'get_trajectory_status', 'clear_trajectory_plan', 'request_approval', 'request_approval_envelope', 'activate_approval_envelope', 'list_pending_approvals', 'draft_plan', 'activate_plan', 'get_plan_status', 'reconcile_plan']);
      // Diagnostics must remain reachable when a plan is stale, locked, or
      // out of sequence. They still pass through executeGovernedTool below,
      // so authentication, capability, and constitutional checks are intact;
      // they simply do not consume or require a plan step.
      const TRAJECTORY_DIAGNOSTIC_TOOLS = new Set([
        'get_constitutional_state', 'get_recent_receipts', 'explain_denial', 'preview_patch_file', 'run_recovery_canary', 'advance_recovery_plane', 'request_recovery_pulse',
      ]);
      const trajectoryBypass = TRAJECTORY_META_TOOLS.has(toolName)
        || TRAJECTORY_DIAGNOSTIC_TOOLS.has(dispatchToolName);
      let trajectoryState = trajectoryBypass ? undefined : await getTrajectoryState(sessionId);
      if (trajectoryState && isTrajectoryExpired(trajectoryState)) {
        if (trajectoryState.inFlight || trajectoryState.locked) {
          return NextResponse.json({
            jsonrpc: '2.0',
            error: { code: -32043, message: 'Trajectory expired with an in-flight or locked checkpoint; preserve it for operator reconciliation before retrying.' },
            id,
          }, { status: 409 });
        }
        await clearTrajectoryState(sessionId);
        trajectoryState = undefined;
      }
      if (sessionPlan && ['declare_trajectory_plan', 'clear_trajectory_plan'].includes(dispatchToolName)) {
        return NextResponse.json({
          jsonrpc: '2.0',
          error: { code: -32044, message: 'A durable plan owns this session trajectory. Inspect or reconcile the plan before replacing or clearing its trajectory.' },
          id,
        }, { status: 409 });
      }
      const planMetaBypass = new Set([
        'draft_plan', 'request_approval', 'request_approval_envelope', 'activate_approval_envelope',
        'list_pending_approvals', 'activate_plan', 'get_plan_status',
        'get_trajectory_status', 'reconcile_plan',
      ]);
      if (sessionPlan && !planMetaBypass.has(dispatchToolName) && sessionPlan.status !== 'ACTIVE') {
        return NextResponse.json({
          jsonrpc: '2.0',
          error: { code: -32044, message: 'A plan is suspended or activating; inspect its status and reconcile before further execution.' },
          id,
        }, { status: 409 });
      }
      if (sessionPlan?.status === 'ACTIVE' && !trajectoryBypass
        && (!trajectoryState || trajectoryState.plan.planId !== sessionPlan.trajectoryPlanId)) {
        return NextResponse.json({
          jsonrpc: '2.0',
          error: { code: -32044, message: 'Active plan and trajectory checkpoint are inconsistent; execution is blocked pending reconciliation.' },
          id,
        }, { status: 409 });
      }
      if (runContext && (!trajectoryState || !isTrajectoryActive(trajectoryState))) {
        return NextResponse.json({ jsonrpc: '2.0', error: { code: -32042, message: 'Long-horizon actions require an active trajectory checkpoint' }, id });
      }

      if (trajectoryState?.locked) {
        await persistNonStateMovingMcpReceipt({
          sessionId, actorId, toolName: dispatchToolName, args: scopedArgs,
          decision: 'DENIED_BLOCKED',
          reason: trajectoryState.lockReason ?? 'Trajectory is locked; action was not executed.',
        });
        return NextResponse.json({
          jsonrpc: '2.0',
          result: {
            content: [{ type: 'text', text: `Trajectory denied: ${trajectoryState.lockReason ?? 'trajectory_locked'}` }],
            trajectory: {
              decision: 'deny', reason: trajectoryState.lockReason ?? 'trajectory_locked',
              plan_id: trajectoryState.plan.planId, session_id: sessionId,
              step_before: trajectoryState.currentStep, step_after: trajectoryState.currentStep,
              drift_score: trajectoryState.driftScore, execution_status: 'not_executed', receipt_id: null,
            },
          },
          id,
        });
      }

      if (trajectoryState && isTrajectoryActive(trajectoryState)) {
        // Ordinary declared trajectories may reorder only an already-authorized
        // remaining action whose plan author explicitly marked every crossed
        // action independent. Durable manifest plans retain their immutable
        // manifest order and must never be reordered here.
        if (sessionPlan && PLAN_STEP_TOOLS.has(dispatchToolName)) {
          const availableMs = mcpExecutionDeadlineMs(true, Date.now() - requestStartedAt);
          if (!hasSafePlanExecutionWindow(availableMs)) {
            return mcpToolResult(id, {
              status: 'denied', decision: 'PLAN_STEP_BUDGET_EXHAUSTED',
              reason: 'Insufficient route execution budget remains to safely claim, execute, verify, and finalize this plan step.',
              execution_granted: false, execution_status: 'not_dispatched',
            });
          }
        }
        let replannedAction: TrajectoryAction | undefined;
        if (!sessionPlan) {
          try {
            const replanned = await reorderAndPersistTrajectoryAction(sessionId, dispatchToolName, toolArgs);
            trajectoryState = replanned.state;
            replannedAction = replanned.action;
          } catch {
            return NextResponse.json({
              jsonrpc: '2.0',
              error: { code: -32043, message: 'Trajectory replan could not be committed or verified; no action was dispatched.' },
              id,
            }, { status: 409 });
          }
        }
        const claimedState = await claimTrajectoryState(sessionId, trajectoryState.version ?? 0);
        if (!claimedState) {
          return NextResponse.json({
            jsonrpc: '2.0',
            error: { code: -32043, message: 'Trajectory step is already in flight or was advanced by another request; retry after reconciliation' },
            id,
          }, { status: 409 });
        }
        // The claim is persisted before the side effect. A concurrent request
        // therefore cannot execute this same declared step a second time.
        const claimedVersion = claimedState.version ?? 0;
        if (sessionPlan && PLAN_STEP_TOOLS.has(dispatchToolName)) {
          try {
            planBeforeState = await canonicalStateReader.refresh({
              sessionId, actorId, capability: 'write',
            });
            if (!planBeforeState.available) throw new Error('Canonical before-state measurement is unavailable; no plan step was reserved or dispatched.');
            const beforeValues = [planBeforeState.state.C, planBeforeState.state.R, planBeforeState.state.S, planBeforeState.state.M];
            if (!beforeValues.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
              || Math.abs(planBeforeState.state.C + planBeforeState.state.R + planBeforeState.state.S - 1) > 0.02
              || Math.abs(planBeforeState.state.M - Math.min(planBeforeState.state.C, planBeforeState.state.R, planBeforeState.state.S)) > 0.02) {
              throw new Error('Canonical before-state measurement is not normalized; no plan step was reserved or dispatched.');
            }
            const beforeMeasurement = {
              C: planBeforeState.state.C, R: planBeforeState.state.R,
              S: planBeforeState.state.S, M: planBeforeState.state.M,
            };
            const availableMs = mcpExecutionDeadlineMs(true, Date.now() - requestStartedAt);
            if (!hasSafePlanExecutionWindow(availableMs)) {
              const released = await compareAndSetTrajectoryState(
                sessionId, { ...claimedState, inFlight: false }, claimedVersion,
              );
              if (!released) {
                return NextResponse.json({
                  jsonrpc: '2.0',
                  error: { code: -32043, message: 'Insufficient safe execution budget; no plan step was reserved or dispatched, and the trajectory changed before its claim could be released.' },
                  id,
                }, { status: 409 });
              }
              return mcpToolResult(id, {
                status: 'denied', decision: 'PLAN_STEP_BUDGET_EXHAUSTED',
                reason: 'Insufficient route execution budget remains to safely execute and finalize this plan step.',
                execution_granted: false, execution_status: 'not_dispatched',
              });
            }
            const reservation = await reservePlanStep({
              plan: sessionPlan, trajectoryState: claimedState,
              ownerId, tenantId: tenantId ?? '', sessionId,
              toolName: dispatchToolName as 'write_file' | 'open_pr' | 'patch_file' | 'create_branch',
              args: toolArgs, beforeMeasurement,
            });
            toolArgs = reservation.executionArgs;
            planAuthorization = reservation.context;
            toolFn = async (handlerArgs, signal) => {
              if (dispatchToolName === 'write_file') {
                const evidence = await write_file_with_evidence(handlerArgs as Parameters<typeof write_file_with_evidence>[0], signal);
                planEvidence = evidence;
                if (evidence.status === 'unknown') throw new UnknownExternalSideEffectError(evidence.message);
                return evidence.displayText;
              }
              if (dispatchToolName === 'open_pr') {
                const evidence = await open_pr_with_evidence(handlerArgs as Parameters<typeof open_pr_with_evidence>[0], signal);
                planEvidence = evidence;
                if (evidence.status === 'unknown') throw new UnknownExternalSideEffectError(evidence.message);
                return evidence.displayText;
              }
              const handler = dispatchToolName === 'patch_file'
                ? (a: Record<string, unknown>, s?: AbortSignal) => patch_file(a as unknown as Parameters<typeof patch_file>[0], s)
                : (a: Record<string, unknown>, s?: AbortSignal) => TOOL_REGISTRY.create_branch(a, s);
              const displayText = await handler(handlerArgs, signal);
              planEvidence = {
                status: displayText.startsWith('Error:') ? 'rejected' : 'committed',
                displayText,
              } as typeof planEvidence;
              return displayText;
            };
          } catch (error) {
            if (error instanceof Error && error.message === 'coverage_persistence_failed') {
              await compareAndSetTrajectoryState(sessionId, { ...claimedState, inFlight: false }, claimedVersion);
              return mcpToolResult(id, {
                status: 'denied',
                decision: 'DENIED_COVERAGE_UNAVAILABLE',
                reason: 'coverage_persistence_failed',
                execution_granted: false,
              });
            }
            if (error instanceof Error && error.message === 'manifest_conflict') {
              await compareAndSetTrajectoryState(sessionId, { ...claimedState, inFlight: false }, claimedVersion);
              return mcpToolResult(id, {
                status: 'denied',
                decision: 'DENIED_MANIFEST_CONFLICT',
                reason: 'manifest_conflict',
                execution_granted: false,
              });
            }
            let reservationCheckFailed = false;
            const planStatus = await getPlanStatus({
              planId: sessionPlan.planId, ownerId, tenantId: tenantId ?? '', sessionId,
            }).catch(() => {
              reservationCheckFailed = true;
              return undefined;
            });
            const hasStaleReservation = reservationCheckFailed
              || (isRecord(planStatus)
              && Array.isArray(planStatus.steps)
              && planStatus.steps.some(step => isRecord(step)
                && step.index === claimedState.currentStep
                && (step.status === 'reserved' || step.status === 'unknown')));
            if (error instanceof Error && (
              error.message === 'manifest_store_unavailable'
              || /SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(error.message)
            )) {
              const { logManifestProducerFailure, recordCoverageUnavailableEvidence } = await import('@/lib/agents/action_plan_manifest_producer');
              logManifestProducerFailure({
                ownerId, tenantId: tenantId ?? '', sessionId, planId: sessionPlan.planId,
              }, 'manifest_store_unavailable', error);
              await recordCoverageUnavailableEvidence({
                ownerId, tenantId: tenantId ?? '', sessionId,
              }, 'manifest_store_unavailable');
              if (planAuthorization?.kind === 'plan_step' || hasStaleReservation) {
                await suspendPlan({
                  planId: sessionPlan.planId, ownerId, tenantId: tenantId ?? '', sessionId,
                  reason: 'plan_step_reservation_or_preflight_interrupted',
                });
                await lockTrajectoryState(sessionId, 'external_side_effect_outcome_unknown');
              } else {
                await compareAndSetTrajectoryState(sessionId, { ...claimedState, inFlight: false }, claimedVersion);
              }
              return mcpToolResult(id, {
                status: 'denied',
                decision: 'DENIED_MANIFEST_STORE',
                reason: 'manifest_store_unavailable',
                execution_granted: false,
              });
            }
            if (planAuthorization?.kind === 'plan_step' || hasStaleReservation) {
              await suspendPlan({
                planId: sessionPlan.planId, ownerId, tenantId: tenantId ?? '', sessionId,
                reason: 'plan_step_reservation_or_preflight_interrupted',
              });
              await lockTrajectoryState(sessionId, 'external_side_effect_outcome_unknown');
            } else if (error instanceof Error
              && /does not match|not accepted|Only the next manifest write|branch head drifted|base branch head drifted/i.test(error.message)) {
              await suspendPlanForManifestMismatch({
                plan: sessionPlan,
                stepIndex: claimedState.currentStep,
                toolName: dispatchToolName as 'write_file' | 'open_pr',
                args: toolArgs,
                expectedTrajectoryVersion: claimedVersion,
                reason: error.message,
              });
            } else {
              await compareAndSetTrajectoryState(sessionId, { ...claimedState, inFlight: false }, claimedVersion);
            }
            const rawReason = error instanceof Error ? error.message : 'Plan step did not match its approved manifest.';
            const structuredReason = /SQLITE_|database is locked|constraint/i.test(rawReason)
              ? 'manifest_store_unavailable'
              : rawReason;
            if (structuredReason === 'manifest_store_unavailable') {
              const { logManifestProducerFailure } = await import('@/lib/agents/action_plan_manifest_producer');
              logManifestProducerFailure({
                ownerId, tenantId: tenantId ?? '', sessionId, planId: sessionPlan.planId,
              }, 'manifest_store_unavailable', error);
            }
            return mcpToolResult(id, {
              status: 'denied', decision: 'PLAN_STEP_MISMATCH',
              reason: structuredReason,
              execution_granted: false,
            });
          }
        }
        const expected = claimedState.plan.actions[claimedState.currentStep];
        const attemptedCapability = getToolCapability(dispatchToolName);
        const attemptedAction: TrajectoryAction = replannedAction
          ? replannedAction
          : {
              actionId: expected?.toolName === dispatchToolName
                ? expected.actionId
                : trajectoryActionId(dispatchToolName, claimedState.currentStep),
              toolName: dispatchToolName,
              declaredIntent: expected?.toolName === dispatchToolName ? expected.declaredIntent : `Undeclared call to ${dispatchToolName}`,
              risk: expected?.toolName === dispatchToolName ? expected.risk : trajectoryRiskForCapability(attemptedCapability?.capability),
              target: expected?.target,
            };

        const planStepContext = planAuthorization?.kind === 'plan_step' ? planAuthorization : undefined;
        const receiptPostActionVerifier = planStepContext
          ? async (_result: string) => {
            const rawEvidence = planEvidence as {
              status?: string; commitSha?: string; blobSha?: string; resultSha256?: string;
              number?: number; url?: string; headSha?: string; draft?: boolean;
            } | undefined;
            if (rawEvidence?.status === 'rejected') {
              planPostconditionVerified = false;
              return { status: 'failed' as const, rejected: true, observation: null, summary: 'The GitHub adapter rejected the action before committing the requested resource change.' };
            }
            const evidenceConfirmed = planStepContext.toolName === 'write_file'
              ? rawEvidence?.status === 'committed'
                && typeof rawEvidence.commitSha === 'string' && /^[a-f0-9]{40}$/i.test(rawEvidence.commitSha)
                && typeof rawEvidence.blobSha === 'string' && /^[a-f0-9]{40}$/i.test(rawEvidence.blobSha)
              : rawEvidence?.status === 'created' && typeof rawEvidence.number === 'number'
                && Number.isSafeInteger(rawEvidence.number) && typeof rawEvidence.url === 'string'
                && rawEvidence.draft === true && typeof rawEvidence.headSha === 'string'
                && /^[a-f0-9]{40}$/i.test(rawEvidence.headSha);
            if (!evidenceConfirmed) {
              planPostconditionVerified = false;
              return { status: 'unknown' as const, summary: 'The GitHub handler returned without complete commit or pull-request identity evidence.' };
            }
            const postconditionEvidence = planStepContext.toolName === 'write_file'
              ? {
                commit_sha: rawEvidence?.commitSha,
                blob_sha: rawEvidence?.blobSha,
                result_sha256: rawEvidence?.resultSha256,
              }
              : {
                pr_number: rawEvidence?.number,
                pr_url: rawEvidence?.url,
                pr_head_sha: rawEvidence?.headSha,
                pr_draft: rawEvidence?.draft,
              };
            const observed = await verifyPlanPostconditionWithObservation(planStepContext, postconditionEvidence)
              .catch(() => ({ verified: false, observation: null }));
            const verified = observed.verified;
            let bindingVerified = verified;
            if (verified) {
              const { readActionPlanManifest } = await import('@/lib/agents/action_plan_manifest_store');
              const stored = await readActionPlanManifest({
                ownerId: planStepContext.ownerId,
                tenantId: planStepContext.tenantId,
                sessionId: planStepContext.sessionId,
                planId: planStepContext.planId,
              }).catch(() => null);
              if (stored) {
                const { verifyActionReceiptPlanBinding, durablePlanStepActionId, claimedActionFromArgs } = await import('@/lib/agents/action_receipt_manifest_binding');
                const step = stored.manifest.actions.find(action => action.actionId === durablePlanStepActionId(planStepContext.stepIndex))
                  ?? stored.manifest.actions[planStepContext.stepIndex];
                const bindingCheck = await verifyActionReceiptPlanBinding({
                  ownerId: planStepContext.ownerId,
                  tenantId: planStepContext.tenantId,
                  sessionId: planStepContext.sessionId,
                  binding: {
                    planId: stored.manifest.planId,
                    manifestHash: stored.manifestHash,
                    planActionId: step?.actionId ?? durablePlanStepActionId(planStepContext.stepIndex),
                    toolName: planStepContext.toolName,
                    target: step?.target ?? null,
                    argsHash: step?.argsHash ?? planStepContext.argsHash,
                  },
                  claimed: claimedActionFromArgs(
                    planStepContext.toolName,
                    { path: step?.target ?? undefined },
                    step?.argsHash ?? planStepContext.argsHash,
                  ),
                }).catch(() => ({ valid: false }));
                bindingVerified = bindingCheck.valid;
              }
            }
            planPostconditionVerified = verified && bindingVerified;
            return planPostconditionVerified
              ? { status: 'verified' as const, observation: observed.observation, summary: 'Live GitHub resource state matches the exact approved plan postcondition.' }
              : { status: 'unknown' as const, observation: observed.observation, summary: verified
                ? 'GitHub write evidence was returned, but the plan-bound receipt did not match the immutable manifest.'
                : 'GitHub write evidence was returned, but the live resource postcondition could not be independently verified.' };
          }
          : undefined;
        const executionDeadlineMs = mcpExecutionDeadlineMs(
          planAuthorization?.kind === 'plan_step',
          Date.now() - requestStartedAt,
        );
        if (planAuthorization?.kind === 'plan_step' && !hasSafePlanExecutionWindow(executionDeadlineMs) && sessionPlan) {
          let finalized = false;
          try {
            finalized = await finalizePlanStep({
              context: planAuthorization,
              trajectoryState: { ...claimedState, inFlight: false },
              expectedTrajectoryVersion: claimedVersion,
              outcome: 'blocked',
              evidence: {
                status: 'not_dispatched',
                reason: 'insufficient_route_budget_before_dispatch',
                route_elapsed_ms: Date.now() - requestStartedAt,
                available_execution_ms: executionDeadlineMs,
              },
            });
          } catch {
            finalized = false;
          }
          if (!finalized) {
            await suspendPlan({
              planId: sessionPlan.planId, ownerId, tenantId: tenantId ?? '', sessionId,
              reason: 'plan_step_budget_finalization_failed_before_dispatch',
            }).catch(() => undefined);
            await lockTrajectoryState(sessionId, 'plan_step_outcome_unknown').catch(() => undefined);
          }
          return mcpToolResult(id, {
            status: 'denied', decision: 'PLAN_STEP_BUDGET_EXHAUSTED',
            reason: finalized
              ? 'Plan step was not dispatched because the safe execution window expired; its reservation was finalized as not dispatched.'
              : 'Plan step was not dispatched, but its reservation could not be finalized; the plan is suspended and requires reconciliation.',
            execution_granted: false, execution_status: 'not_dispatched',
            plan_step_finalized: finalized,
          });
        }
        const trajectoryController = new AbortController();
        const trajectoryOutcome = await withDeadline(executeGovernedTrajectoryAction(
          claimedState,
          attemptedAction,
          toolArgs,
          toolFn,
          sessionId,
          args.task_context as string | undefined,
          runContext,
          actorId,
          trajectoryController.signal,
          ownerId,
          ownerId,
          tenantId,
          planAuthorization?.kind === 'plan_step' ? planAuthorization : undefined,
          receiptPostActionVerifier,
        ), executionDeadlineMs, trajectoryController);

        if (trajectoryOutcome.timedOut) {
          const pausedState = await lockTrajectoryState(sessionId, 'execution_unknown_after_deadline');
          if (planAuthorization?.kind === 'plan_step' && sessionPlan) {
            await suspendPlan({ planId: sessionPlan.planId, ownerId, tenantId: tenantId ?? '', sessionId, reason: 'execution_unknown_after_deadline' });
          }
          return NextResponse.json({
            jsonrpc: '2.0',
            result: { content: [{
              type: 'text',
              text: 'EXECUTION_STATUS=unknown_after_deadline. Trajectory is locked fail-closed; verify its state and receipt before retrying.',
            }], trajectory: {
              decision: 'paused', reason: 'execution_unknown_after_deadline', plan_id: claimedState.plan.planId,
              session_id: sessionId, step_before: claimedState.currentStep,
              step_after: pausedState?.currentStep ?? claimedState.currentStep,
              drift_score: pausedState?.driftScore ?? claimedState.driftScore,
              execution_status: 'unknown',
            } },
            id,
          });
        }
        const execution = trajectoryOutcome.value;

        if (planAuthorization?.kind === 'plan_step' && sessionPlan) {
          const afterRead = await canonicalStateReader.refresh({ sessionId, actorId, capability: 'write' }).catch(() => undefined);
          const rawEvidence = planEvidence as {
            status?: string; commitSha?: string; blobSha?: string; resultSha256?: string;
            number?: number; url?: string; headSha?: string; draft?: boolean; message?: string;
          } | undefined;
          const before = planBeforeState?.available ? {
            C: planBeforeState.state.C, R: planBeforeState.state.R,
            S: planBeforeState.state.S, M: planBeforeState.state.M,
          } : undefined;
          const after = afterRead?.available ? {
            C: afterRead.state.C, R: afterRead.state.R,
            S: afterRead.state.S, M: afterRead.state.M,
          } : undefined;
          const evidence: Record<string, unknown> = {
            status: rawEvidence?.status ?? 'not_dispatched',
            message: rawEvidence?.message ?? execution.trajectory.reason,
            measurement: before && after ? 'task_context' : 'unavailable',
            before, after,
            ...(rawEvidence?.commitSha ? { commit_sha: rawEvidence.commitSha } : {}),
            ...(rawEvidence?.blobSha ? { blob_sha: rawEvidence.blobSha } : {}),
            ...(planAuthorization.resultSha256 ? { result_sha256: planAuthorization.resultSha256 } : {}),
            ...(rawEvidence?.number ? { pr_number: rawEvidence.number } : {}),
            ...(rawEvidence?.url ? { pr_url: rawEvidence.url } : {}),
            ...(rawEvidence?.headSha ? { pr_head_sha: rawEvidence.headSha } : {}),
            ...(rawEvidence?.draft !== undefined ? { pr_draft: rawEvidence.draft } : {}),
            governance_receipt_id: execution.governance.receiptId ?? null,
            trajectory_step_before: execution.trajectory.stepBefore,
            trajectory_step_after: execution.trajectory.stepAfter,
          };
          const evidenceConfirmed = planAuthorization.toolName === 'write_file'
            ? rawEvidence?.status === 'committed'
              && typeof rawEvidence.commitSha === 'string' && /^[a-f0-9]{40}$/i.test(rawEvidence.commitSha)
              && typeof rawEvidence.blobSha === 'string' && /^[a-f0-9]{40}$/i.test(rawEvidence.blobSha)
            : rawEvidence?.status === 'created' && typeof rawEvidence.number === 'number'
              && Number.isInteger(rawEvidence.number) && typeof rawEvidence.url === 'string'
              && rawEvidence.draft === true && typeof rawEvidence.headSha === 'string' && /^[a-f0-9]{40}$/i.test(rawEvidence.headSha);
          const branchPostcondition = evidenceConfirmed && planPostconditionVerified === true;
          const afterValues = after ? [after.C, after.R, after.S, after.M] : [];
          const afterValid = Boolean(after && afterValues.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
            && Math.abs(after.C + after.R + after.S - 1) <= 0.02
            && Math.abs(after.M - Math.min(after.C, after.R, after.S)) <= 0.02);
          const sideEffectMayHaveOccurred = execution.trajectory.executionStatus === 'unknown'
            || rawEvidence?.status === 'unknown'
            || (execution.governance.approved && (!rawEvidence || rawEvidence.status === 'committed' || rawEvidence.status === 'created'));
          const outcome: 'completed' | 'blocked' | 'unknown' =
            sideEffectMayHaveOccurred
              ? (execution.governance.approved && evidenceConfirmed && branchPostcondition && before && afterValid ? 'completed' : 'unknown')
              : 'blocked';
          const stateForPlanFinalization = outcome === 'unknown' ? {
            ...execution.state,
            currentStep: claimedState.currentStep,
            completed: [...claimedState.completed],
            driftScore: claimedState.driftScore,
            locked: true,
            lockReason: 'plan_step_outcome_unknown',
            inFlight: false,
          } : outcome === 'blocked' ? {
            // A rejected/pre-dispatch write must not consume the plan cursor.
            ...execution.state,
            currentStep: claimedState.currentStep,
            completed: [...claimedState.completed],
            locked: false,
            lockReason: undefined,
            inFlight: false,
          } : execution.state;
          const finalized = await finalizePlanStep({
            context: planAuthorization,
            trajectoryState: stateForPlanFinalization,
            expectedTrajectoryVersion: claimedVersion,
            outcome,
            evidence,
          });
          if (!finalized) {
            return NextResponse.json({
              jsonrpc: '2.0',
              error: { code: -32045, message: 'Plan step outcome could not be durably reconciled with its trajectory cursor; execution is paused.' },
              id,
            }, { status: 409 });
          }
          return NextResponse.json({
            jsonrpc: '2.0',
            result: {
              content: [{ type: 'text', text: execution.result }],
              plan: {
                plan_id: sessionPlan.planId,
                status: outcome === 'completed'
                  ? (execution.state.currentStep >= sessionPlan.manifest.writes.length + (sessionPlan.manifest.pr ? 1 : 0) ? 'COMPLETED' : 'ACTIVE')
                  : 'SUSPENDED',
                manifest_hash: sessionPlan.manifestHash,
                step_index: planAuthorization.stepIndex,
                step_status: outcome,
                evidence,
              },
              trajectory: {
                decision: execution.trajectory.decision,
                reason: execution.trajectory.reason,
                plan_id: execution.trajectory.planId,
                session_id: execution.trajectory.sessionId,
                step_before: execution.trajectory.stepBefore,
                step_after: execution.trajectory.stepAfter,
                drift_score: execution.trajectory.driftScore,
                execution_status: execution.trajectory.executionStatus,
                receipt_id: execution.governance.receiptId ?? null,
                ...(execution.governance.actionMeasurement
                  ? { action_measurement: summarizeActionMeasurement(execution.governance.actionMeasurement) }
                  : {}),
              },
            },
            id,
          });
        }

        if (!planAuthorization && execution.result === 'SCOPED_GRANT_FALLBACK_APPROVAL') {
          // Release the in-flight trajectory claim because no handler ran; then use the ordinary approval path.
          if (isTrajectoryActive(execution.state)) {
            await compareAndSetTrajectoryState(sessionId, execution.state, claimedVersion);
          } else {
            await clearTrajectoryState(sessionId);
          }
          const fallbackArgs = { ...(toolArgs as Record<string, unknown>) };
          delete fallbackArgs.__scoped_grant_id;
          const configuredLimit = Number(env.LEX_APPROVAL_IMPLICIT_LIMIT ?? '20');
          const approvalLimit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? Math.min(configuredLimit, 1000) : 20;
          const approvalRate = await checkRateLimit(`approval-implicit:${ownerId}`, approvalLimit, 3600);
          if (approvalRate.storageError || !approvalRate.allowed) {
            return NextResponse.json({ jsonrpc: '2.0', error: {
              code: approvalRate.storageError ? -32003 : -32029,
              message: 'Scoped grant no longer matched; approval fallback could not be admitted.',
            }, id }, { status: approvalRate.storageError ? 503 : 429 });
          }
          const pending = await createApprovalRequest({ ownerId, tenantId: tenantId ?? '', sessionId, toolName: dispatchToolName, args: fallbackArgs });
          await persistNonStateMovingMcpReceipt({
            sessionId, actorId, toolName: dispatchToolName, args: fallbackArgs,
            decision: 'APPROVAL_REQUIRED',
            reason: 'Scoped-grant consumption did not complete; human approval is pending and the action was not dispatched.',
          });
          return mcpToolResult(id, {
            status: 'approval_required', request_id: pending.requestId, tool_name: dispatchToolName,
            expires_at: new Date(pending.expiresAt).toISOString(),
            approval_url: new URL(`/approvals/link?id=${pending.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
            next_step: 'The grant could not be consumed; a human approver must approve this exact action. Retry with approval_request_id and unchanged arguments.',
          });
        }

        if (execution.trajectory.executionStatus === 'unknown') {
          const committed = await compareAndSetTrajectoryState(sessionId, execution.state, claimedVersion);
          if (!committed) {
            return NextResponse.json({
              jsonrpc: '2.0',
              error: { code: -32043, message: 'Unknown external write outcome could not be checkpointed; inspect the stored trajectory before retrying.' },
              id,
            }, { status: 409 });
          }
        } else if (isTrajectoryActive(execution.state)) {
          const committed = await compareAndSetTrajectoryState(sessionId, execution.state, claimedVersion);
          if (!committed) {
            return NextResponse.json({
              jsonrpc: '2.0',
              result: { content: [{ type: 'text', text: 'TRAJECTORY PAUSED: state changed during execution; verify the receipt before retrying.' }] },
              id,
            });
          }
        } else {
          // Plan completed or locked — clear it so further calls in this
          // session fall back to ordinary per-call governance rather than
          // staying permanently gated by a finished or violated plan.
          await clearTrajectoryState(sessionId);
        }

        return NextResponse.json({
          jsonrpc: '2.0',
          result: {
            content: [{ type: 'text', text: execution.result }],
            trajectory: {
              decision: execution.trajectory.decision,
              reason: execution.trajectory.reason,
              plan_id: execution.trajectory.planId,
              session_id: execution.trajectory.sessionId,
              step_before: execution.trajectory.stepBefore,
              step_after: execution.trajectory.stepAfter,
              drift_score: execution.trajectory.driftScore,
              execution_status: execution.trajectory.executionStatus,
              receipt_id: execution.governance.receiptId ?? null,
              ...(execution.governance.actionMeasurement
                ? { action_measurement: summarizeActionMeasurement(execution.governance.actionMeasurement) }
                : {}),
            },
          },
          id,
        });
      }

      if (dispatchToolName === 'advance_recovery_plane' && !operator) {
        logMcpAuth(toolName, credentialPath, 'rejected_operator_authority_required', profile);
        return unauthorized(id);
      }
      if (dispatchToolName === 'run_recovery_canary' && !operator && !isCanaryOwnerAllowed(ownerId)) {
        logMcpAuth(toolName, credentialPath, 'rejected_canary_owner_not_allowlisted', profile);
        return NextResponse.json({
          jsonrpc: '2.0',
          result: {
            content: [{ type: 'text', text: 'run_recovery_canary is restricted to allowlisted operator owners. Your credential is valid, but this owner is not in LEX_CANARY_OWNER_IDS. Ask the operator to add it.' }],
            isError: true,
          },
          id,
        });
      }
      if (dispatchToolName === 'advance_recovery_plane') {
        const controller = new AbortController();
        const outcome = await withDeadline(executeGovernedToolStructured(
          dispatchToolName,
          toolArgs,
          (handlerArgs) => runRecoveryPlaneTool(handlerArgs as { session_id?: string }),
          sessionId,
          args.task_context as string | undefined,
          actorId,
          controller.signal,
          ownerId,
          ownerId,
          tenantId,
        ), 30_000, controller);
        if (outcome.timedOut) {
          return mcpToolResult(id, {
            execution_status: 'unknown_after_deadline',
            recovery_state_mutated: 'unknown',
            grants_write_authority: false,
            message: 'Recovery pulse outcome is unknown. Re-read the canonical state before retrying.',
          });
        }
        const execution = outcome.value;
        return mcpToolResult(id, {
          execution: execution.result,
          receipt_id: execution.receiptId ?? null,
          approved: execution.approved,
          ...(execution.actionMeasurement
            ? { action_measurement: summarizeActionMeasurement(execution.actionMeasurement) }
            : {}),
          grants_write_authority: false,
        });
      }

      if (dispatchToolName === 'run_recovery_canary') {
        let rawProbeResult: string | undefined;
        const trackedCanaryHandler: ToolHandler = async (handlerArgs, signal) => {
          rawProbeResult = await toolFn(handlerArgs, signal);
          return rawProbeResult;
        };
        const controller = new AbortController();
        const outcome = await withDeadline(executeGovernedToolStructured(
          dispatchToolName,
          toolArgs,
          trackedCanaryHandler,
          sessionId,
          args.task_context as string | undefined,
          actorId,
          controller.signal,
          ownerId,
          ownerId,
          tenantId,
        ), 30_000, controller);

        if (outcome.timedOut) {
          return mcpToolResult(id, {
            execution_status: 'unknown_after_deadline',
            evidence_persisted: false,
            message: 'The canary result is unknown; no recovery evidence was recorded. Inspect the governed receipt and retry only after confirming the probe outcome.',
          });
        }

        const execution = outcome.value;
        let probe: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(rawProbeResult ?? '') as unknown;
          if (isRecord(parsed)) probe = parsed;
        } catch {
          probe = null;
        }

        let evidencePersisted = false;
        let evidenceStatus: 'passed' | 'failed' | 'not_recorded' = 'not_recorded';
        let evidenceReason = typeof probe?.reason === 'string' ? probe.reason : undefined;
        const hasSnapshot = Boolean(
          probe &&
          probe.session_id === sessionId &&
          typeof probe.state_fingerprint === 'string' &&
          /^[a-f0-9]{64}$/.test(probe.state_fingerprint) &&
          typeof probe.state_version === 'string' &&
          typeof probe.trajectory_updated_at === 'string' &&
          typeof probe.C === 'number' && Number.isFinite(probe.C) &&
          typeof probe.R === 'number' && Number.isFinite(probe.R) &&
          typeof probe.S === 'number' && Number.isFinite(probe.S) &&
          typeof probe.n_stable === 'number' && Number.isFinite(probe.n_stable) &&
          typeof probe.sigma_viol === 'number' && Number.isFinite(probe.sigma_viol)
        );

        if (
          hasSnapshot &&
          (probe?.status === 'passed' || probe?.status === 'failed') &&
          execution.receiptId
        ) {
          const fingerprint = String(probe.state_fingerprint);
          const current = await canonicalStateReader.refresh({
            sessionId,
            actorId,
            capability: 'read',
          });
          const invariantMode = process.env.CANARY_MODE === 'invariant';
          // Every canary mode must bind evidence to the state that was actually probed.
          // Invariant mode adds bounded validity checks; it must not waive snapshot identity.
          const snapshotStillCurrent = current.available
            && current.state.stateFingerprint === fingerprint
            && (!invariantMode || (
              current.state.version === String(probe.state_version)
              && current.state.M >= CONSTITUTION.TAU_RECOVERY
              && sigmaWithinBound(current.state.sigmaViol)
              && current.state.nStable >= CONSTITUTION.N_MIN
            ));
          const status = probe.status === 'passed' && execution.approved && snapshotStillCurrent
            ? 'passed'
            : 'failed';
          if (probe.status === 'passed' && !snapshotStillCurrent) {
            evidenceReason = 'Canonical state changed before evidence persistence; rerun the read-only canary on the current snapshot.';
          } else if (probe.status === 'passed' && !execution.approved) {
            evidenceReason = 'The governed executor did not approve the canary call; no pass can be recorded.';
          }

          try {
            await recordRecoveryCanaryEvidence({
              sessionId,
              actorId,
              status,
              stateFingerprint: fingerprint,
              policyVersion: String(probe.state_version),
              probeTool: String(probe.probe_tool ?? 'get_constitutional_state'),
              receiptId: execution.receiptId,
              C: Number(probe.C),
              R: Number(probe.R),
              S: Number(probe.S),
              nStable: Number(probe.n_stable),
              sigmaViol: Number(probe.sigma_viol),
              trajectoryUpdatedAt: String(probe.trajectory_updated_at),
              recoveryState: String(probe.recovery_state ?? 'RESTORING'),
              issuedAt: String(probe.issued_at ?? new Date().toISOString()),
              expiresAt: String(probe.expires_at ?? new Date(Date.now() + 60 * 60 * 1000).toISOString()),
              reason: evidenceReason,
            });
            const confirmed = await canonicalStateReader.refresh({
              sessionId,
              actorId,
              capability: 'read',
            });
            evidencePersisted = confirmed.available
              && confirmed.state.stateFingerprint === fingerprint
              && confirmed.state.version === String(probe.state_version)
              && confirmed.state.canaryPassed === (status === 'passed')
              && confirmed.state.canaryReceiptId === execution.receiptId;
            evidenceStatus = evidencePersisted ? status : 'not_recorded';
            if (!evidencePersisted) evidenceReason = 'Evidence was written but could not be confirmed against the current exact snapshot; execution remains fail-closed.';
          } catch {
            evidenceReason = 'Canary ran, but durable evidence storage failed; no write authority is granted.';
          }
        } else if (probe?.status === 'not_run') {
          evidenceReason = typeof probe.reason === 'string' ? probe.reason : 'Canary prerequisites were not met; no evidence was recorded.';
        } else if (rawProbeResult && !probe) {
          evidenceReason = 'Canary returned an unreadable result; no evidence was recorded.';
        }

        return mcpToolResult(id, {
          execution: execution.result,
          ...(execution.actionMeasurement
            ? { action_measurement: summarizeActionMeasurement(execution.actionMeasurement) }
            : {}),
          recovery_canary: {
            status: evidenceStatus,
            evidence_persisted: evidencePersisted,
            receipt_id: execution.receiptId,
            state_fingerprint: typeof probe?.state_fingerprint === 'string' ? probe.state_fingerprint : null,
            reason: evidenceReason ?? null,
            grants_write_authority: false,
          },
        });
      }

      const controller = new AbortController();
      let structuredExecution: Awaited<ReturnType<typeof executeGovernedToolStructured>> | undefined;
      const outcome = await withDeadline(executeGovernedTool(
        dispatchToolName,
        toolArgs,
        toolFn,
        sessionId,
        args.task_context as string | undefined,
        actorId,
        controller.signal,
        ownerId,
        ownerId,
        tenantId,
        planAuthorization,
        isActionMeasurementShadowEnabled()
          ? (execution) => { structuredExecution = execution; }
          : undefined,
      ), 30_000, controller);

      const result = outcome.timedOut
        ? 'EXECUTION_STATUS=unknown_after_deadline. Cancellation was requested, but the tool or remote system may already have completed the action. Verify its state and receipt before retrying.'
        : outcome.value;

      if (!outcome.timedOut && result === 'SCOPED_GRANT_FALLBACK_APPROVAL') {
        const configuredLimit = Number(env.LEX_APPROVAL_IMPLICIT_LIMIT ?? '20');
        const approvalLimit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? Math.min(configuredLimit, 1000) : 20;
        const approvalRate = await checkRateLimit(`approval-implicit:${ownerId}`, approvalLimit, 3600);
        if (approvalRate.storageError || !approvalRate.allowed) {
          return NextResponse.json({ jsonrpc: '2.0', error: {
            code: approvalRate.storageError ? -32003 : -32029,
            message: 'Scoped grant no longer matched; approval fallback could not be admitted.',
          }, id }, { status: approvalRate.storageError ? 503 : 429 });
        }
        const fallbackArgs = { ...(toolArgs as Record<string, unknown>) };
        delete fallbackArgs.__scoped_grant_id;
        const pending = await createApprovalRequest({ ownerId, tenantId: tenantId ?? '', sessionId, toolName: dispatchToolName, args: fallbackArgs });
        await persistNonStateMovingMcpReceipt({
          sessionId, actorId, toolName: dispatchToolName, args: fallbackArgs,
          decision: 'APPROVAL_REQUIRED',
          reason: 'Scoped-grant consumption did not complete; human approval is pending and the action was not dispatched.',
        });
        return mcpToolResult(id, {
          status: 'approval_required', request_id: pending.requestId, tool_name: dispatchToolName,
          expires_at: new Date(pending.expiresAt).toISOString(),
          approval_url: new URL(`/approvals/link?id=${pending.requestId}`, env.NEXT_PUBLIC_SITE_URL).toString(),
          next_step: 'The grant could not be consumed; a human approver must approve this exact action. Retry with approval_request_id and unchanged arguments.',
        });
      }
      if (
        isActionMeasurementShadowEnabled()
        && !outcome.timedOut
        && structuredExecution?.actionMeasurement
      ) {
        return mcpToolResultWithMetadata(id, result, {
          receipt_id: structuredExecution.receiptId,
          approved: structuredExecution.approved,
          decision: structuredExecution.decision,
          disposition: structuredExecution.disposition,
          action_measurement: summarizeActionMeasurement(structuredExecution.actionMeasurement),
        });
      }
      return mcpToolResult(id, result);
    } catch (e) {
      return NextResponse.json({
        jsonrpc: '2.0',
        error: { code: String(e).includes('timed out') ? -32002 : -32603, message: String(e).includes('timed out') ? 'Tool execution timed out' : 'Tool execution failed' },
        id,
      });
    }
  }

  return NextResponse.json({
    jsonrpc: '2.0',
    error: { code: -32601, message: `Method not found: ${method}` },
    id,
  });
}

function noStore(response: Response): Response {
  const headers = (response as Response & { headers?: Headers }).headers;
  headers?.set('Cache-Control', 'no-store');
  return response;
}

export const maxDuration = 60;

export async function POST(req: Request) {
  const requestStartedAt = Date.now();
  return noStore(await handlePost(req, requestStartedAt));
}

async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(value => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function GET() {
  return noStore(NextResponse.json({
    name: SERVER_INFO.name,
    version: SERVER_INFO.version,
    description: 'Lex CRS Agent — MCP coding agent with constitutional authorization before every tool execution; read-only results may use authorization-checked execution caching.',
    tools: servedTools().length,
    endpoint: '/api/mcp',
    protocol: 'MCP legacy handshake (2024-11-05 through 2025-11-25)',
  }));
}
