import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  validateApiKey: vi.fn(),
  consumeApiKeyById: vi.fn(),
  checkRateLimit: vi.fn(),
  runAgentLoop: vi.fn(),
  getAgentExecutionBudget: vi.fn(),
  createAutonomousRun: vi.fn(),
  getAutonomousRunForOwner: vi.fn(),
  recoverExpiredRun: vi.fn(),
  resumeAutonomousRun: vi.fn(),
  runCounter: 0,
}));

vi.mock('../lib/api_keys', () => ({
  validateApiKey: h.validateApiKey,
  consumeApiKeyById: h.consumeApiKeyById,
}));
vi.mock('../lib/rate_limit', () => ({ checkRateLimit: h.checkRateLimit }));
vi.mock('../lib/lex_crs_agent/loop', () => ({
  runAgentLoop: h.runAgentLoop,
  getAgentExecutionBudget: h.getAgentExecutionBudget,
}));
vi.mock('../lib/agents/autonomous_run_supervisor', () => ({
  createAutonomousRun: h.createAutonomousRun,
  getAutonomousRunForOwner: h.getAutonomousRunForOwner,
  recoverExpiredRun: h.recoverExpiredRun,
  resumeAutonomousRun: h.resumeAutonomousRun,
}));
vi.mock('../lib/safe_error', () => ({ publicError: () => 'error' }));

import { POST } from '../app/api/agent/route';

function req(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://lexaureon.com/api/agent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('POST /api/agent authentication', () => {
  beforeEach(() => {
    h.validateApiKey.mockReset();
    h.runAgentLoop.mockReset();
    h.runAgentLoop.mockResolvedValue({ answer: 'ok' });
    h.getAgentExecutionBudget.mockReturnValue({ maxToolCalls: 128 });
    h.runCounter = 0;
    h.createAutonomousRun.mockReset();
    h.createAutonomousRun.mockImplementation(async (input: { ownerId: string; tenantId?: string | null; sessionId: string }) => {
      const runId = `run-${++h.runCounter}`;
      return {
        run: { runId, ownerId: input.ownerId, tenantId: input.tenantId ?? '', sessionId: input.sessionId, status: 'active', checkpoint: {}, checkpointVersion: 0 },
        lease: { runId, leaseToken: 'test-lease-secret' },
      };
    });
    h.getAutonomousRunForOwner.mockReset();
    h.recoverExpiredRun.mockReset();
    h.resumeAutonomousRun.mockReset();
    h.consumeApiKeyById.mockReset();
    h.consumeApiKeyById.mockResolvedValue({ valid: true });
    h.checkRateLimit.mockReset();
    h.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 9, retryAfter: 0 });
  });

  it('rejects a request with no key and never runs the agent', async () => {
    const res = await POST(req({ task: 'do something' }));
    expect(res.status).toBe(401);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
    expect(h.validateApiKey).not.toHaveBeenCalled();
  });

  it('rejects an invalid key and never runs the agent', async () => {
    h.validateApiKey.mockResolvedValue({ valid: false, error: 'nope' });
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'bad' }));
    expect(res.status).toBe(401);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('fails closed when the key lookup throws', async () => {
    h.validateApiKey.mockRejectedValue(new Error('db down'));
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'any' }));
    expect(res.status).toBe(503);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('derives actor and session from the authenticated key, ignoring body identity fields', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    const res = await POST(req(
      { task: 'x', session_id: 'key_victim:mcp-abc', actor_id: 'api_key:key_victim', owner_id: 'key_victim' },
      { 'x-lex-api-key': 'own' },
    ));
    expect(res.status).toBe(200);
    expect(h.runAgentLoop).toHaveBeenCalledTimes(1);
    const context = h.runAgentLoop.mock.calls[0][3];
    expect(context.actorId).toBe('api_key:key_own');
    expect(context.tenantId).toBe('tenant_own');
    expect(context.sessionId.startsWith('key_own:')).toBe(true);
    expect(JSON.stringify(context)).not.toContain('key_victim');
  });

  it('falls back to the authenticated owner as tenant scope when the key has no tenant id', async () => {
    h.validateApiKey.mockResolvedValue({
      valid: true,
      key: { id: 'key_personal', plan: 'free', tenant_id: null },
    });
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'personal' }));
    expect(res.status).toBe(200);
    expect(h.runAgentLoop).toHaveBeenCalledTimes(1);
    const context = h.runAgentLoop.mock.calls[0][3];
    expect(context.ownerId).toBe('key_personal');
    expect(context.tenantId).toBe('key_personal');
  });

  it('returns 429 with Retry-After when the per-key rate limit is reached, without running the agent', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    h.checkRateLimit.mockResolvedValue({ allowed: false, remaining: 0, retryAfter: 42 });
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('42');
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('fails closed when the rate limiter storage is unavailable', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    h.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 0, retryAfter: 0, storageError: true });
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(503);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('returns 429 when the key has no quota left, without running the agent', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    h.consumeApiKeyById.mockResolvedValue({ valid: false, error: 'quota' });
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(429);
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('consumes one run from the authenticated key before running the agent', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    const res = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(200);
    expect(h.consumeApiKeyById).toHaveBeenCalledWith('key_own');
    expect(h.checkRateLimit).toHaveBeenCalledWith('agent.run:key_own', 10, 60);
    expect(h.runAgentLoop).toHaveBeenCalledTimes(1);
  });

  it('gives each request its own run identity and returns it to the caller', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    const first = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    const second = await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    const runA = h.runAgentLoop.mock.calls[0][3].runId;
    const runB = h.runAgentLoop.mock.calls[1][3].runId;
    expect(runA).toBeTruthy();
    expect(runA).not.toBe(runB);
    expect(h.runAgentLoop.mock.calls[0][3].ownerId).toBe('key_own');
    expect((await first.json()).run_id).toBe(runA);
    expect((await second.json()).run_id).toBe(runB);
  });

  it('rejects a free key requesting a profile above its server-side entitlement', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    const res = await POST(req({ task: 'x', execution_profile: 'deep_autonomous' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(403);
    expect(h.createAutonomousRun).not.toHaveBeenCalled();
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('resumes only the authenticated owner and tenant from the saved checkpoint', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'sovereign', tenant_id: 'tenant_own' } });
    h.getAutonomousRunForOwner.mockResolvedValue({
      runId: 'run-existing', ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:mcp-2e3223623f4b',
      status: 'paused', leaseExpiresAt: Date.now() - 1, checkpointVersion: 4,
      checkpoint: { trajectoryState: { task: 'original task', executionProfile: 'deep_autonomous' } },
    });
    h.resumeAutonomousRun.mockResolvedValue({
      run: {
        runId: 'run-existing', sessionId: 'key_own:mcp-2e3223623f4b', checkpointVersion: 4,
        checkpoint: { trajectoryState: { task: 'original task', executionProfile: 'deep_autonomous' } },
      },
      lease: { runId: 'run-existing', leaseToken: 'resumed-lease' },
    });
    const res = await POST(req({ resume_run_id: 'run-existing' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(200);
    expect(h.validateApiKey).toHaveBeenCalledWith('own', { allowExhaustedQuota: true });
    expect(h.getAutonomousRunForOwner).toHaveBeenCalledWith('run-existing', {
      ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:mcp-2e3223623f4b',
    });
    expect(h.resumeAutonomousRun).toHaveBeenCalledWith('run-existing', {
      ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:mcp-2e3223623f4b',
    });
    expect(h.consumeApiKeyById).not.toHaveBeenCalled();
    const context = h.runAgentLoop.mock.calls[0][3];
    expect(context.runId).toBe('run-existing');
    expect(context.executionProfile).toBe('deep_autonomous');
    expect(context.durableRun.lease.leaseToken).toBe('resumed-lease');
  });

  it('rejects a null JSON body without consuming quota or starting a run', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    const res = await POST(req(null, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(400);
    expect(h.consumeApiKeyById).not.toHaveBeenCalled();
    expect(h.createAutonomousRun).not.toHaveBeenCalled();
  });

  it('rejects malformed resume identifiers before consuming quota or reading run state', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    const res = await POST(req({ resume_run_id: { run_id: 'victim' } }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(400);
    expect(h.consumeApiKeyById).not.toHaveBeenCalled();
    expect(h.getAutonomousRunForOwner).not.toHaveBeenCalled();
  });

  it('rejects a run from another authenticated session under the same owner and tenant', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'sovereign', tenant_id: 'tenant_own' } });
    h.getAutonomousRunForOwner.mockResolvedValue({
      runId: 'run-other-session', ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:other-session',
      status: 'paused', leaseExpiresAt: Date.now() - 1, checkpointVersion: 1,
      checkpoint: { trajectoryState: { task: 'original task', executionProfile: 'coding' } },
    });
    const res = await POST(req({ resume_run_id: 'run-other-session' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(404);
    expect(h.resumeAutonomousRun).not.toHaveBeenCalled();
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('rejects a resumed run when the caller attempts to change its execution profile', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'sovereign', tenant_id: 'tenant_own' } });
    h.getAutonomousRunForOwner.mockResolvedValue({
      runId: 'run-existing', ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:mcp-2e3223623f4b',
      status: 'paused', leaseExpiresAt: Date.now() - 1, checkpointVersion: 1,
      checkpoint: { trajectoryState: { task: 'original task', executionProfile: 'deep_autonomous' } },
    });
    const res = await POST(req({ resume_run_id: 'run-existing', execution_profile: 'coding' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(409);
    expect(h.resumeAutonomousRun).not.toHaveBeenCalled();
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('rejects a resumed run if the authenticated plan no longer entitles its saved profile', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    h.getAutonomousRunForOwner.mockResolvedValue({
      runId: 'run-existing', ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:mcp-2e3223623f4b',
      status: 'paused', leaseExpiresAt: Date.now() - 1, checkpointVersion: 1,
      checkpoint: { trajectoryState: { task: 'original task', executionProfile: 'deep_autonomous' } },
    });
    const res = await POST(req({ resume_run_id: 'run-existing' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(403);
    expect(h.resumeAutonomousRun).not.toHaveBeenCalled();
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('rejects a resumed run when its original task is changed', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'sovereign', tenant_id: 'tenant_own' } });
    h.getAutonomousRunForOwner.mockResolvedValue({
      runId: 'run-existing', ownerId: 'key_own', tenantId: 'tenant_own', sessionId: 'key_own:mcp-2e3223623f4b',
      status: 'paused', leaseExpiresAt: Date.now() - 1, checkpointVersion: 1,
      checkpoint: { trajectoryState: { task: 'original task', executionProfile: 'coding' } },
    });
    const res = await POST(req({ resume_run_id: 'run-existing', task: 'different task' }, { 'x-lex-api-key': 'own' }));
    expect(res.status).toBe(409);
    expect(h.resumeAutonomousRun).not.toHaveBeenCalled();
    expect(h.runAgentLoop).not.toHaveBeenCalled();
  });

  it('passes the client abort signal into the run', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    await POST(req({ task: 'x' }, { 'x-lex-api-key': 'own' }));
    expect(h.runAgentLoop.mock.calls[0][3].signal).toBeDefined();
  });

  it('compact profile returns status, per-call governance, and next action, without the full steps', async () => {
    h.validateApiKey.mockResolvedValue({ valid: true, key: { id: 'key_own', plan: 'free', tenant_id: 'tenant_own' } });
    h.runAgentLoop.mockResolvedValue({
      answer: 'ok', turns: 2, stop_reason: 'answer', steps: [{ type: 'thought', content: 'long' }],
      governance: [{ tool: 'echo', approved: false, decision: 'DENIED_BLOCKED', receipt_id: 'R2' }],
    });
    const res = await POST(req({ task: 'x', profile: 'compact' }, { 'x-lex-api-key': 'own' }));
    const body = await res.json();
    expect(body.status).toBe('completed');
    expect(body.governance).toEqual([{ tool: 'echo', approved: false, decision: 'DENIED_BLOCKED', receipt_id: 'R2' }]);
    expect(body.next_action).toContain('denied');
    expect(body.steps).toBeUndefined();
    expect(body.run_id).toBeTruthy();
  });
});
