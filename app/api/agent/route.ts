/**
 * Lex CRS Agent — Direct API endpoint
 * POST /api/agent
 * Headers: x-lex-api-key (required)
 * Body: { task?: string, resume_run_id?: string, model?: 'groq-70b' | 'groq-8b' | 'gemini-flash', stream?: boolean, execution_profile?: 'interactive' | 'coding' | 'deep_autonomous' | 'research' }
 *
 * Authentication happens before the body is read, so an unauthenticated request
 * never reaches a model call or a tool call. Identity comes only from the key:
 * the actor and session are derived server-side. Any session_id or actor field
 * in the body is ignored.
 */

import { publicError } from '@/lib/safe_error';
import { NextResponse } from 'next/server';
import { runAgentLoop, getAgentExecutionBudget, type AgentExecutionProfile, type AgentRunContext } from '@/lib/lex_crs_agent/loop';
import {
  createAutonomousRun, getAutonomousRunForOwner, recoverExpiredRun, resumeAutonomousRun,
} from '@/lib/agents/autonomous_run_supervisor';
import type { ModelId } from '@/lib/lex_crs_agent/router';
import { extractApiKey, canonicalMcpSessionId, defaultMcpSessionId } from '@/lib/mcp_http';
import { validateApiKey, consumeApiKeyById } from '@/lib/api_keys';
import { checkRateLimit } from '@/lib/rate_limit';

// Per-key limit on agent runs. Each run also consumes one unit of the key's quota.
const AGENT_RUNS_PER_WINDOW = 10;
const AGENT_WINDOW_SECONDS = 60;

export const maxDuration = 300; // 5 min for complex tasks

export async function POST(req: Request) {
  // 1. Authenticate first. Fail closed: a lookup error is treated as unauthenticated.
  const rawKey = extractApiKey(req);
  if (!rawKey) {
    return NextResponse.json({ error: 'API key required' }, { status: 401 });
  }
  let validation;
  try {
    validation = await validateApiKey(rawKey, { allowExhaustedQuota: true });
  } catch {
    return NextResponse.json({ error: 'Authentication unavailable' }, { status: 503 });
  }
  if (!validation.valid || !validation.key) {
    return NextResponse.json({ error: 'API key is invalid' }, { status: 401 });
  }

  // 2. Derive identity from the authenticated key only.
  const ownerId = validation.key.id;
  const actorId = `api_key:${ownerId}`;
  const context: AgentRunContext = {
    actorId,
    ownerId,
    tenantId: validation.key.tenant_id ?? ownerId,
    runId: crypto.randomUUID(),
    sessionId: canonicalMcpSessionId(ownerId, defaultMcpSessionId(actorId), false),
    signal: req.signal,
  };

  // 2. Rate limit per key. Fail closed if the limiter's storage is unavailable.
  let rate;
  try {
    rate = await checkRateLimit(`agent.run:${ownerId}`, AGENT_RUNS_PER_WINDOW, AGENT_WINDOW_SECONDS);
  } catch {
    return NextResponse.json({ error: 'Rate limiter unavailable' }, { status: 503 });
  }
  if (rate.storageError) {
    return NextResponse.json({ error: 'Rate limiter unavailable' }, { status: 503 });
  }
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Agent run rate limit reached' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfter) } },
    );
  }

  // 3. Parse the body. Any identity field in it is ignored by design.
  let body: { task?: string; model?: string; stream?: boolean; profile?: string; execution_profile?: string; resume_run_id?: string };
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    body = parsed as typeof body;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  let task = body.task;
  const { model, stream = false, profile = 'standard', execution_profile, resume_run_id } = body;
  const executionProfiles: AgentExecutionProfile[] = ['interactive', 'coding', 'deep_autonomous', 'research'];
  if (task !== undefined && typeof task !== 'string') {
    return NextResponse.json({ error: 'task must be a string' }, { status: 400 });
  }
  if (resume_run_id !== undefined &&
      (typeof resume_run_id !== 'string' || !resume_run_id.trim() || resume_run_id.length > 128)) {
    return NextResponse.json({ error: 'resume_run_id must be a valid run identifier' }, { status: 400 });
  }
  const requestedProfile = execution_profile ?? 'coding';
  const entitledProfiles: AgentExecutionProfile[] =
    validation.key.plan === 'sovereign' || validation.key.plan === 'private_test'
      ? executionProfiles
      : validation.key.plan === 'free'
        ? ['interactive', 'coding']
        : ['interactive'];
  if (!executionProfiles.includes(requestedProfile as AgentExecutionProfile)) {
    return NextResponse.json({ error: 'execution_profile must be interactive, coding, deep_autonomous, or research' }, { status: 400 });
  }

  const identity = { ownerId, tenantId: validation.key.tenant_id };
  if (resume_run_id) {
    let existing;
    try {
      existing = await getAutonomousRunForOwner(resume_run_id, { ...identity, sessionId: context.sessionId });
    } catch {
      return NextResponse.json({ error: 'Run state unavailable' }, { status: 503 });
    }
    if (!existing) return NextResponse.json({ error: 'Run not found' }, { status: 404 });
    // A run is bound to the authenticated session as well as owner and tenant.
    // Never use the stored session ID as the authority for a resume request:
    // doing so would let another session under the same key adopt the run.
    if (existing.sessionId !== context.sessionId) {
      return NextResponse.json({ error: 'Run not found' }, { status: 404 });
    }
    const savedState = existing.checkpoint.trajectoryState as { task?: unknown; executionProfile?: unknown } | undefined;
    if (typeof savedState?.task !== 'string' ||
        !executionProfiles.includes(savedState.executionProfile as AgentExecutionProfile)) {
      return NextResponse.json({ error: 'Run checkpoint is not resumable' }, { status: 409 });
    }
    const savedProfile = savedState.executionProfile as AgentExecutionProfile;
    if (!entitledProfiles.includes(savedProfile)) {
      return NextResponse.json({ error: 'The authenticated key is not entitled to resume this execution profile' }, { status: 403 });
    }
    if (execution_profile && execution_profile !== savedProfile) {
      return NextResponse.json({ error: 'A resumed run cannot change its execution profile or budget' }, { status: 409 });
    }
    if (task && task !== savedState.task) {
      return NextResponse.json({ error: 'A resumed run cannot change its original task' }, { status: 409 });
    }
    if (existing.status === 'active' && existing.leaseExpiresAt <= Date.now()) {
      try { existing = (await recoverExpiredRun(resume_run_id)) ?? existing; }
      catch { return NextResponse.json({ error: 'Run recovery unavailable' }, { status: 503 }); }
    }
    if (existing.status !== 'paused') {
      return NextResponse.json({ error: 'Run is not paused or its lease is still active', status: existing.status }, { status: 409 });
    }
    try {
      const resumed = await resumeAutonomousRun(resume_run_id, {
        ownerId, tenantId: validation.key.tenant_id, sessionId: context.sessionId,
      });
      task = savedState.task;
      context.runId = resumed.run.runId;
      context.sessionId = resumed.run.sessionId;
      context.executionProfile = savedProfile;
      context.durableRun = {
        lease: resumed.lease,
        checkpointVersion: resumed.run.checkpointVersion,
        checkpoint: resumed.run.checkpoint,
      };
    } catch {
      return NextResponse.json({ error: 'Run resume rejected; its identity, lease, or deadline is invalid' }, { status: 409 });
    }
  } else {
    if (!task?.trim()) return NextResponse.json({ error: 'task required' }, { status: 400 });
    if (!entitledProfiles.includes(requestedProfile as AgentExecutionProfile)) {
      return NextResponse.json({ error: 'The authenticated key is not entitled to this execution profile' }, { status: 403 });
    }
    let consumption;
    try {
      consumption = await consumeApiKeyById(ownerId);
    } catch {
      return NextResponse.json({ error: 'Quota unavailable' }, { status: 503 });
    }
    if (!consumption.valid) {
      return NextResponse.json({ error: 'Run quota exhausted for this key' }, { status: 429 });
    }
    const selectedProfile = requestedProfile as AgentExecutionProfile;
    const budget = getAgentExecutionBudget(selectedProfile);
    try {
      const created = await createAutonomousRun({
        ownerId,
        tenantId: validation.key.tenant_id,
        sessionId: context.sessionId,
        actionBudget: budget.maxToolCalls,
        riskBudget: budget.maxToolCalls,
      });
      context.runId = created.run.runId;
      context.durableRun = {
        lease: created.lease,
        checkpointVersion: created.run.checkpointVersion,
        checkpoint: created.run.checkpoint,
      };
      context.executionProfile = selectedProfile;
    } catch {
      return NextResponse.json({ error: 'Durable run storage unavailable; no agent actions were started' }, { status: 503 });
    }
  }

  if (typeof task !== 'string' || !task.trim()) {
    return NextResponse.json({ error: 'task required or resume_run_id is invalid' }, { status: 400 });
  }

  const validModels: ModelId[] = ['groq-70b', 'groq-8b', 'gemini-flash'];
  const selectedModel = validModels.includes(model as ModelId) ? (model as ModelId) : undefined;

  // Streaming mode — sends each step as an SSE event
  if (stream) {
    const encoder = new TextEncoder();
    const readable = new ReadableStream({
      async start(controller) {
        try {
          await runAgentLoop(task, selectedModel, (step) => {
            const data = `data: ${JSON.stringify(step)}\n\n`;
            controller.enqueue(encoder.encode(data));
          }, context);
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        } catch (e) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'error', content: publicError('agent.stream', e) })}\n\n`));
        }
        controller.close();
      },
    });
    return new Response(readable, {
      headers: {
        'Content-Type':  'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection':    'keep-alive',
        'X-Lex-Run-Id': context.runId,
      },
    });
  }

  // Non-streaming — wait for full result
  try {
    const result = await runAgentLoop(task, selectedModel, undefined, context);
    const governance = result.governance ?? [];
    if (profile === 'compact') {
      // Compact profile: status, governance per tool call, and next action. The full
      // governance record stays in receipts, correlated by run_id.
      const status = result.stop_reason === 'answer' ? 'completed' : result.stop_reason === 'cancelled' ? 'cancelled' : 'incomplete';
      const denied = governance.filter(g => !g.approved);
      return NextResponse.json({
        run_id: context.runId,
        status,
        answer: result.answer,
        turns: result.turns,
        stop_reason: result.stop_reason,
        governance: governance.map(g => ({
          tool: g.tool, approved: g.approved, decision: g.decision,
          ...(g.disposition ? { disposition: g.disposition } : {}),
          receipt_id: g.receipt_id,
          ...(g.action_measurement ? { action_measurement: g.action_measurement } : {}),
        })),
        next_action: result.stop_reason === 'reconciliation_required'
          ? 'A governance action was deferred or its dispatch state is uncertain. Reconcile its governance receipt and restore governance health before retrying.'
          : result.stop_reason === 'approval_pending'
            ? `Complete the existing owner approval flow if applicable, then resume run_id ${context.runId}; Lex will re-evaluate current CRS and approval conditions.`
            : ['max_turns', 'max_tool_calls', 'max_output_budget', 'repeated_tool_call'].includes(result.stop_reason ?? '')
              ? 'A cumulative run budget or loop guard stopped execution. Resume will not reset it; review the partial result before starting a separate run.'
              : status !== 'completed'
                ? `Run incomplete. Resume with resume_run_id ${context.runId} to continue from its authenticated checkpoint.`
                : denied.length > 0
                  ? 'The agent completed after one or more denied tool calls. Review the denial receipts to audit how it adapted.'
                  : 'None.',
      });
    }
    return NextResponse.json({ ...result, run_id: context.runId });
  } catch (e) {
    return NextResponse.json({ error: publicError('agent.route', e), run_id: context.runId }, { status: 500 });
  }
}
