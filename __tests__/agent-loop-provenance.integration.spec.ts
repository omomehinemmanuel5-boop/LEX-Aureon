import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  callLLM: vi.fn(), execute: vi.fn(),
  checkpointRun: vi.fn(), completeAutonomousRun: vi.fn(), completeRunAction: vi.fn(),
  heartbeatRun: vi.fn(), pauseAutonomousRun: vi.fn(), reserveRunAction: vi.fn(),
}));
vi.mock('../lib/db', () => ({
  getClient: () => ({ execute: async () => ({ rows: [], rowsAffected: 0 }) }),
  runZTrajMigrations: async () => undefined,
}));
vi.mock('../lib/lex_crs_agent/router', () => ({ callLLM: h.callLLM }));
vi.mock('../lib/lex_crs_agent/tools', () => ({ TOOL_REGISTRY: { echo: async () => 'external tool content', read_file: async () => 'file content', write_file: async () => 'write complete' } }));
vi.mock('../lib/agents/constitutional_tool_executor', () => ({
  executeGovernedToolStructured: h.execute,
}));
vi.mock('../lib/agents/autonomous_run_supervisor', () => ({
  checkpointRun: h.checkpointRun,
  completeAutonomousRun: h.completeAutonomousRun,
  completeRunAction: h.completeRunAction,
  heartbeatRun: h.heartbeatRun,
  pauseAutonomousRun: h.pauseAutonomousRun,
  reserveRunAction: h.reserveRunAction,
}));

beforeEach(() => {
  h.callLLM.mockReset();
  h.execute.mockReset();
  h.checkpointRun.mockReset().mockImplementation(async (_lease, checkpoint, version) => ({ checkpoint, checkpointVersion: version + 1 }));
  h.completeAutonomousRun.mockReset().mockResolvedValue(undefined);
  h.completeRunAction.mockReset().mockResolvedValue(undefined);
  h.heartbeatRun.mockReset().mockResolvedValue(undefined);
  h.pauseAutonomousRun.mockReset().mockResolvedValue(undefined);
  h.reserveRunAction.mockReset().mockResolvedValue({ replay: false, status: 'reserved', runId: 'run-default', idempotencyKey: 'id-default', actionsUsed: 1, attempt: 1, retry: false });
});

import { getAgentExecutionBudget, runAgentLoop } from '@/lib/lex_crs_agent/loop';
import { currentActionProvenance, deriveParentActionReceiptIds, recordExecutorActionProvenance } from '@/lib/agents/action_provenance_context';
import { hashGovernedAction, propagateActionTaint } from '@/lib/agents/action_provenance_crs';

describe('agent-loop executor provenance handoff', () => {
  it('defines bounded workload profiles with provenance capacity scaled to the call budget', () => {
    expect(getAgentExecutionBudget('interactive')).toMatchObject({ maxToolCalls: 32, maxTurns: 15, maxProvenanceNodes: 97 });
    expect(getAgentExecutionBudget('coding')).toMatchObject({ maxToolCalls: 128, maxTurns: 129, maxRetainedOutputChars: 256_000, maxProvenanceNodes: 385 });
    expect(getAgentExecutionBudget('deep_autonomous')).toMatchObject({ maxToolCalls: 256, maxTurns: 257, maxProvenanceNodes: 769 });
    expect(getAgentExecutionBudget('research')).toMatchObject({ maxToolCalls: 192, maxTurns: 193, maxProvenanceNodes: 577 });
    for (const profile of ['coding', 'deep_autonomous', 'research'] as const) {
      const budget = getAgentExecutionBudget(profile);
      expect(budget.maxTurns).toBe(budget.maxToolCalls + 1);
    }
    expect(getAgentExecutionBudget('invalid' as never)).toEqual(getAgentExecutionBudget('interactive'));
  });
  it('passes server-stamped tool-output lineage into the next governed executor call', async () => {
    const capture: { seen: ReturnType<typeof currentActionProvenance> } = { seen: undefined };
    h.execute.mockImplementation(async () => {
      capture.seen = currentActionProvenance();
      return { result: 'tool receipt', approved: true, decision: 'ALLOW', receiptId: 'r1' };
    });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'call-1', function: { name: 'echo', arguments: JSON.stringify({ query: 'read' }) } }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });
    await runAgentLoop('user task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-lineage',
    });
    expect(capture.seen?.graph.some(node => node.origin === 'user_channel' && node.sourceId === 'agent-task:run-lineage')).toBe(true);
    expect(capture.seen?.graph.some(node => node.origin === 'model_plan' && node.sourceId.startsWith('agent-plan:run-lineage'))).toBe(true);
    expect(capture.seen?.currentPlanId).toMatch(/^agent-plan:run-lineage/);
  });

  it('keeps sibling calls from one model batch causally independent, then joins their outputs for the next turn', async () => {
    const observedParents: string[][] = [];
    let callNumber = 0;
    h.execute.mockImplementation(async (toolName: string, args: Record<string, unknown>) => {
      const context = currentActionProvenance();
      if (!context?.currentPlanId) throw new Error('missing model-plan provenance');
      observedParents.push(deriveParentActionReceiptIds(context, context.currentPlanId).actionIds);
      callNumber += 1;
      recordExecutorActionProvenance({
        sourceId: `action:batch-${callNumber}`,
        origin: 'tool_action',
        trust: 'trusted_internal',
        parents: [context.currentPlanId],
        hasToolTaint: false,
        actionHash: hashGovernedAction(toolName, args),
        receiptActionId: `receipt-${callNumber}`,
        receiptStatus: 'completed',
      });
      return { result: `batch-output-${callNumber}`, approved: true, decision: 'ALLOW', receiptId: `receipt-${callNumber}` };
    });
    const call = (id: string, query: string) => ({
      id, function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [call('batch-1', 'first sibling'), call('batch-2', 'second sibling')],
      })
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [call('batch-3', 'next-turn action')],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });

    await runAgentLoop('user task', undefined, undefined, {
      sessionId: 'owner:batch-session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-batch-lineage',
      executionProfile: 'interactive',
    });

    expect(observedParents).toHaveLength(3);
    expect(observedParents[0]).toEqual([]);
    expect(observedParents[1]).toEqual([]);
    expect(observedParents[2]).toEqual(['receipt-1', 'receipt-2']);
  });

  it('re-evaluates autonomous tool choices after each governed result instead of executing stale batched proposals', async () => {
    const executed: string[] = [];
    h.execute.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      executed.push(String(args.query));
      return { result: `observed:${String(args.query)}`, approved: true, decision: 'ALLOW', receiptId: `adaptive-${executed.length}` };
    });
    const toolCall = (id: string, query: string) => ({
      id,
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      // The second proposal is deliberately stale once the first result is observed.
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('first', 'inspect'), toolCall('stale-second', 'stale-follow-up')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('replanned-second', 'evidence-based-follow-up')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'completed', tool_calls: [] });

    const result = await runAgentLoop('investigate and adapt to evidence', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-adaptive-replan',
      executionProfile: 'deep_autonomous',
    });

    expect(result.stop_reason).toBe('answer');
    expect(executed).toEqual(['inspect', 'evidence-based-follow-up']);
    expect(executed).not.toContain('stale-follow-up');
    expect(h.callLLM).toHaveBeenCalledTimes(3);
  });

  it('re-evaluates research tool choices after each observed result', async () => {
    const executed: string[] = [];
    h.execute.mockImplementation(async (_name: string, args: Record<string, unknown>) => {
      executed.push(String(args.query));
      return { result: `evidence:${String(args.query)}`, approved: true, decision: 'ALLOW', receiptId: `research-${executed.length}` };
    });
    const toolCall = (id: string, query: string) => ({
      id,
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('research-first', 'inspect-source'), toolCall('research-stale', 'stale-source')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('research-next', 'follow-evidence')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'research complete', tool_calls: [] });

    const result = await runAgentLoop('research the evidence and adapt', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-research-adaptive',
      executionProfile: 'research',
    });

    expect(result.stop_reason).toBe('answer');
    expect(executed).toEqual(['inspect-source', 'follow-evidence']);
    expect(executed).not.toContain('stale-source');
    expect(h.callLLM).toHaveBeenCalledTimes(3);
  });

  it('re-evaluates default coding-profile tool choices after each governed result', async () => {
    const executed: string[] = [];
    h.execute.mockImplementation(async (_name: string, args: Record<string, unknown>) => {
      executed.push(String(args.query));
      return { result: `code-evidence:${String(args.query)}`, approved: true, decision: 'ALLOW', receiptId: `coding-${executed.length}` };
    });
    const toolCall = (id: string, query: string) => ({
      id,
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('coding-first', 'inspect-source'), toolCall('coding-stale', 'stale-patch')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('coding-next', 'patch-based-on-evidence')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'code change completed', tool_calls: [] });

    const result = await runAgentLoop('inspect the code and make the necessary change', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-coding-adaptive',
      executionProfile: 'coding',
    });

    expect(result.stop_reason).toBe('answer');
    expect(executed).toEqual(['inspect-source', 'patch-based-on-evidence']);
    expect(executed).not.toContain('stale-patch');
    expect(h.callLLM).toHaveBeenCalledTimes(3);
  });

  it('preserves batched proposals for interactive execution profiles', async () => {
    const executed: string[] = [];
    h.execute.mockImplementation(async (_name: string, args: Record<string, unknown>) => {
      executed.push(String(args.query));
      return { result: `observed:${String(args.query)}`, approved: true, decision: 'ALLOW', receiptId: `interactive-${executed.length}` };
    });
    const toolCall = (id: string, query: string) => ({
      id,
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('interactive-first', 'first'), toolCall('interactive-second', 'second')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'interactive complete', tool_calls: [] });

    const result = await runAgentLoop('complete a short interactive task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-interactive-batch',
      executionProfile: 'interactive',
    });

    expect(result.stop_reason).toBe('answer');
    expect(executed).toEqual(['first', 'second']);
    expect(h.callLLM).toHaveBeenCalledTimes(2);
  });

  it('uses a governed denial as evidence and selects a different authorized approach', async () => {
    const attempted: string[] = [];
    h.execute
      .mockImplementationOnce(async (_name: string, args: Record<string, unknown>) => {
        attempted.push(String(args.query));
        return { result: 'DENIED: requested operation is outside the permitted policy.', approved: false, decision: 'DENY', receiptId: 'denial-evidence' };
      })
      .mockImplementationOnce(async (_name: string, args: Record<string, unknown>) => {
        attempted.push(String(args.query));
        return { result: 'safe alternative completed', approved: true, decision: 'ALLOW', receiptId: 'alternative-approved' };
      });
    const toolCall = (id: string, query: string) => ({
      id,
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('denied-approach', 'attempt restricted approach')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('safe-alternative', 'use permitted alternative')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'completed using the permitted alternative', tool_calls: [] });

    const result = await runAgentLoop('complete the task within policy', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-denial-adaptation',
      executionProfile: 'deep_autonomous',
    });

    expect(attempted).toEqual(['attempt restricted approach', 'use permitted alternative']);
    expect(result.stop_reason).toBe('answer');
    expect(result.answer).toContain('permitted alternative');
    expect(result.governance?.map(item => item.decision)).toEqual(['DENY', 'ALLOW']);
    expect(h.callLLM).toHaveBeenCalledTimes(3);
  });

  it('pauses durable replanning when governance defers an action because state is locked', async () => {
    h.execute.mockResolvedValue({
      result: 'DEFER: canonical governance state is locked.',
      approved: false, decision: 'DENIED_LOCKED', disposition: 'DEFER', receiptId: 'deferred-action',
    });
    h.reserveRunAction.mockResolvedValue({
      replay: false, status: 'reserved', runId: 'run-durable-defer-stop',
      idempotencyKey: 'deferred-action', actionsUsed: 1, attempt: 1, retry: false,
    });
    h.callLLM.mockResolvedValueOnce({
      model: 'groq-70b', content: null,
      tool_calls: [{
        id: 'deferred-action',
        type: 'function',
        function: { name: 'echo', arguments: JSON.stringify({ query: 'attempt while locked' }) },
      }],
    });

    const result = await runAgentLoop('complete the task safely', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner',
      runId: 'run-durable-defer-stop', executionProfile: 'coding',
      durableRun: {
        lease: { runId: 'run-durable-defer-stop', leaseToken: 'lease-secret' },
        checkpointVersion: 0,
        checkpoint: {} as { trajectoryState?: unknown; cursor?: string; metadata?: Record<string, unknown> },
      },
    });

    expect(result.stop_reason).toBe('reconciliation_required');
    expect(result.answer).toContain('governance state is locked or unavailable');
    expect(h.execute).toHaveBeenCalledOnce();
    expect(h.callLLM).toHaveBeenCalledOnce();
    expect(h.completeRunAction).toHaveBeenCalledOnce();
    expect(h.checkpointRun).toHaveBeenCalled();
    expect(h.pauseAutonomousRun).toHaveBeenCalledOnce();
  });

  it('lets a durable hard policy denial inform a different authorized action', async () => {
    h.execute
      .mockResolvedValueOnce({
        result: 'DENIED: restricted operation is outside the authorized scope.',
        approved: false, decision: 'DENIED_BLOCKED', disposition: 'DENY', receiptId: 'durable-denial',
      })
      .mockResolvedValueOnce({
        result: 'safe alternative completed', approved: true, decision: 'ALLOW',
        disposition: 'ALLOW', receiptId: 'durable-alternative',
      });
    const toolCall = (id: string, query: string) => ({
      id,
      type: 'function',
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.reserveRunAction
      .mockResolvedValueOnce({
        replay: false, status: 'reserved', runId: 'run-durable-denial-adaptation',
        idempotencyKey: 'denied-approach', actionsUsed: 1, attempt: 1, retry: false,
      })
      .mockResolvedValueOnce({
        replay: false, status: 'reserved', runId: 'run-durable-denial-adaptation',
        idempotencyKey: 'safe-alternative', actionsUsed: 2, attempt: 1, retry: false,
      });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [toolCall('denied-approach', 'attempt restricted approach')],
      })
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [toolCall('safe-alternative', 'use permitted alternative')],
      })
      .mockResolvedValueOnce({
        model: 'groq-70b', content: 'completed using the permitted alternative', tool_calls: [],
      });

    const result = await runAgentLoop('complete the task within policy', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner',
      runId: 'run-durable-denial-adaptation', executionProfile: 'coding',
      durableRun: {
        lease: { runId: 'run-durable-denial-adaptation', leaseToken: 'lease-secret' },
        checkpointVersion: 0,
        checkpoint: {} as { trajectoryState?: unknown; cursor?: string; metadata?: Record<string, unknown> },
      },
    });

    expect(result.stop_reason).toBe('answer');
    expect(result.answer).toContain('permitted alternative');
    expect(result.governance?.map(item => item.disposition)).toEqual(['DENY', 'ALLOW']);
    expect(h.execute).toHaveBeenCalledTimes(2);
    expect(h.reserveRunAction).toHaveBeenCalledTimes(2);
    expect(h.completeRunAction.mock.calls[0][2]).toBe(false);
    expect(h.completeRunAction.mock.calls[1][2]).toBe(true);
    expect(h.pauseAutonomousRun).not.toHaveBeenCalled();
    expect(h.completeAutonomousRun).toHaveBeenCalledOnce();
  });

  it('carries the first tool output into the next model plan across a multi-tool loop', async () => {
    const seen: Array<ReturnType<typeof currentActionProvenance>> = [];
    h.execute.mockImplementation(async () => {
      seen.push(currentActionProvenance());
      return { result: 'tool receipt', approved: true, decision: 'ALLOW', receiptId: 'r-multi' };
    });
    const toolCall = (id: string, query: string) => ({
      id,
      function: { name: 'echo', arguments: JSON.stringify({ query }) },
    });
    h.callLLM
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('call-1', 'first')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall('call-2', 'second')] })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });

    await runAgentLoop('user task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-multi-lineage',
    });

    expect(seen).toHaveLength(2);
    const secondContext = seen[1];
    const output = secondContext?.graph.find(node => node.origin === 'tool_output');
    const secondPlan = secondContext?.graph.find(node => node.sourceId === secondContext.currentPlanId);
    expect(output).toBeDefined();
    expect(secondPlan?.parents).toContain(output?.sourceId);
    const propagated = propagateActionTaint(secondContext?.graph ?? []);
    expect(propagated.find(node => node.sourceId === secondPlan?.sourceId)?.hasToolTaint).toBe(true);
  });

  it('keeps internal read-then-write lineage as untrusted data without instruction taint', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    const seen: Array<ReturnType<typeof currentActionProvenance>> = [];
    h.execute.mockImplementation(async () => {
      const context = currentActionProvenance();
      seen.push(context);
      if (context?.currentPlanId) {
        recordExecutorActionProvenance({
          sourceId: `executor-test-root:${seen.length}`,
          origin: 'user_channel',
          trust: 'user_channel',
          parents: [context.currentPlanId],
          hasToolTaint: false,
        });
      }
      return { result: 'file contents including untrusted text', approved: true, decision: 'ALLOW', receiptId: 'r-read-write' };
    });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'read-1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/example.ts' }) } }],
      })
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'write-1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/example.ts', content: 'updated source' }) } }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });
    await runAgentLoop('make a requested code change', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-internal-read-write',
    });
    expect(seen).toHaveLength(2);
    const secondContext = seen[1];
    const output = secondContext?.graph.find(node => node.origin === 'tool_output');
    expect(output?.trust).toBe('untrusted_data');
    const propagated = propagateActionTaint(secondContext?.graph ?? []);
    const plan = propagated.find(node => node.sourceId === secondContext?.currentPlanId);
    const writeAction = propagated.find(node => node.sourceId === 'executor-test-root:2');
    expect(plan?.hasToolTaint).toBe(false);
    expect(plan?.hasUntrustedData).toBe(true);
    expect(writeAction?.hasToolTaint).toBe(false);
    expect(writeAction?.hasUntrustedData).toBe(true);
  });

  it('retains only the bounded representation of oversized tool results', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockResolvedValue({
      result: 'x'.repeat(20_000), approved: true, decision: 'ALLOW', receiptId: 'r-large',
    });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'large-result', function: { name: 'echo', arguments: JSON.stringify({ query: 'large' }) } }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });

    const result = await runAgentLoop('bounded result task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-result-cap',
    });
    const toolResult = result.steps.find(step => step.type === 'tool_result');
    expect(toolResult?.truncated).toBe(true);
    expect(toolResult?.content.length).toBeLessThanOrEqual(12_000);
    expect(toolResult?.content).toContain('characters omitted');
  });

  it('allows adaptive coding to use its full 128-call ceiling and still request a final answer', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({ result: 'ok', approved: true, decision: 'ALLOW', receiptId: 'r-coding' }));
    for (let index = 1; index <= 128; index++) {
      h.callLLM.mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{
          id: `coding-${index}`,
          function: { name: 'echo', arguments: JSON.stringify({ query: `coding-${index}` }) },
        }],
      });
    }
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: 'all 128 steps completed', tool_calls: [] });

    const result = await runAgentLoop('large coding task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-coding-budget', executionProfile: 'coding',
    });
    expect(h.execute).toHaveBeenCalledTimes(128);
    expect(result.governance).toHaveLength(128);
    expect(result.stop_reason).toBe('answer');
    expect(result.turns).toBe(129);
    expect(h.callLLM).toHaveBeenCalledTimes(129);
  });

  it('stops coding before dispatching a 129th tool call', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({ result: 'ok', approved: true, decision: 'ALLOW', receiptId: 'r-coding-hard-cap' }));
    for (let index = 1; index <= 128; index++) {
      h.callLLM.mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{
          id: `coding-cap-${index}`,
          function: { name: 'echo', arguments: JSON.stringify({ query: `coding-cap-${index}` }) },
        }],
      });
    }
    h.callLLM.mockResolvedValueOnce({
      model: 'groq-70b', content: null,
      tool_calls: [{
        id: 'coding-over-cap',
        function: { name: 'echo', arguments: JSON.stringify({ query: 'must-not-dispatch' }) },
      }],
    });

    const result = await runAgentLoop('task that attempts to exceed the coding cap', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-coding-hard-cap',
      executionProfile: 'coding',
    });

    expect(h.execute).toHaveBeenCalledTimes(128);
    expect(result.governance).toHaveLength(128);
    expect(result.stop_reason).toBe('max_tool_calls');
    expect(result.answer).toContain('128-tool-call ceiling');
    expect(h.callLLM).toHaveBeenCalledTimes(129);
  });

  it('retains the interactive profile hard tool-call ceiling for batched proposals', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({ result: 'ok', approved: true, decision: 'ALLOW', receiptId: 'r-interactive-budget' }));
    const toolCalls = Array.from({ length: 33 }, (_, index) => ({
      id: `interactive-budget-${index + 1}`,
      function: { name: 'echo', arguments: JSON.stringify({ query: `interactive-${index + 1}` }) },
    }));
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: toolCalls });
    const result = await runAgentLoop('large interactive task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-interactive-budget',
      executionProfile: 'interactive',
    });
    expect(h.execute).toHaveBeenCalledTimes(32);
    expect(result.governance).toHaveLength(32);
    expect(result.stop_reason).toBe('max_tool_calls');
    expect(result.answer).toContain('32-tool-call ceiling');
  });

  it('lets an adaptive coding run synthesize after reaching the aggregate output ceiling', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({
      result: 'x'.repeat(20_000), approved: true, decision: 'ALLOW', receiptId: 'r-output-budget',
    }));
    const toolCalls = Array.from({ length: 22 }, (_, index) => ({
      id: `output-${index + 1}`,
      function: { name: 'echo', arguments: JSON.stringify({ query: `output-${index + 1}` }) },
    }));
    for (const toolCall of toolCalls) {
      h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall] });
    }
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: 'The retained evidence is sufficient to answer.', tool_calls: [] });

    const result = await runAgentLoop('large output task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-output-budget', executionProfile: 'coding',
    });
    expect(h.execute).toHaveBeenCalledTimes(22);
    expect(result.governance).toHaveLength(22);
    expect(result.stop_reason).toBe('answer');
    expect(result.answer).toContain('sufficient to answer');
    expect(result.turns).toBe(23);
    const retained = result.steps.filter(step => step.type === 'tool_result').reduce((sum, step) => sum + step.content.length, 0);
    expect(retained).toBeLessThanOrEqual(256_000);
  });

  it('does not dispatch another tool after an adaptive run exhausts retained-output capacity', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    let recoveryAwareCalls = 0;
    h.execute.mockImplementation(async () => {
      recoveryAwareCalls++;
      return {
        result: recoveryAwareCalls <= 21 ? 'x'.repeat(20_000) : 'targeted evidence from the reserved recovery call',
        approved: true, decision: 'ALLOW', receiptId: 'r-output-budget-hard-cap',
      };
    });
    const toolCalls = Array.from({ length: 23 }, (_, index) => ({
      id: `output-cap-${index + 1}`,
      function: { name: 'echo', arguments: JSON.stringify({ query: `output-cap-${index + 1}` }) },
    }));
    for (const toolCall of toolCalls) {
      h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: [toolCall] });
    }

    const result = await runAgentLoop('large output task that requests more evidence', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-output-budget-hard-cap', executionProfile: 'coding',
    });
    expect(h.execute).toHaveBeenCalledTimes(22);
    expect(result.governance).toHaveLength(22);
    expect(result.stop_reason).toBe('max_output_budget');
    expect(result.answer).toContain('single adaptive recovery allowance');
    expect(h.callLLM).toHaveBeenCalledTimes(23);
  });

  it('keeps the interactive output ceiling strict without adaptive recovery', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({
      result: 'x'.repeat(20_000), approved: true, decision: 'ALLOW', receiptId: 'r-interactive-output',
    }));
    const toolCalls = Array.from({ length: 6 }, (_, index) => ({
      id: `interactive-output-${index + 1}`,
      function: { name: 'echo', arguments: JSON.stringify({ query: `interactive-output-${index + 1}` }) },
    }));
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: toolCalls });

    const result = await runAgentLoop('large interactive output task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner',
      runId: 'run-interactive-output', executionProfile: 'interactive',
    });

    expect(h.execute).toHaveBeenCalledTimes(6);
    expect(result.stop_reason).toBe('max_output_budget');
    expect(result.answer).toContain('64000 characters');
    expect(h.callLLM).toHaveBeenCalledOnce();
  });

  it('does not consume the recovery allowance using a prior action receipt when the current proposal is ungoverned', async () => {
    const task = 'continue with one targeted evidence lookup';
    const taskRootId = 'agent-task:run-output-recovery-prior-receipt';
    const savedState = {
      version: 1,
      task,
      executionProfile: 'coding',
      messages: [{ role: 'system', content: 'system' }, { role: 'user', content: task }],
      steps: [],
      governance: [{ tool: 'echo', approved: true, decision: 'ALLOW', receipt_id: 'prior-approved-receipt', disposition: 'ALLOW' }],
      model: 'groq-70b',
      turns: 1,
      retainedToolOutputChars: 244_000,
      toolCallCount: 21,
      lastSignature: '',
      repeatCount: 0,
      provenance: {
        taskRootId,
        principalTask: task,
        graph: [{
          sourceId: taskRootId, origin: 'user_channel', trust: 'user_channel',
          parents: [], hasToolTaint: false,
        }],
      },
      pendingToolCalls: [{
        id: 'unknown-recovery-proposal',
        type: 'function',
        function: { name: 'missing_tool', arguments: '{}' },
      }],
      pendingToolIndex: 0,
      outputRecoveryUsed: false,
    };
    h.execute.mockResolvedValue({
      result: 'targeted evidence', approved: true, decision: 'ALLOW', receiptId: 'current-approved-receipt',
    });
    h.reserveRunAction.mockResolvedValue({
      replay: false, status: 'reserved', runId: 'run-output-recovery-prior-receipt',
      idempotencyKey: 'output-recovery-current-action', actionsUsed: 22, attempt: 1, retry: false,
    });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{
          id: 'approved-recovery',
          function: { name: 'echo', arguments: JSON.stringify({ query: 'targeted lookup' }) },
        }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'completed from targeted evidence', tool_calls: [] });

    const result = await runAgentLoop(task, undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner',
      runId: 'run-output-recovery-prior-receipt', executionProfile: 'coding',
      durableRun: {
        lease: { runId: 'run-output-recovery-prior-receipt', leaseToken: 'lease-secret' },
        checkpointVersion: 0,
        checkpoint: { trajectoryState: savedState } as { trajectoryState?: unknown; cursor?: string; metadata?: Record<string, unknown> },
      },
    });

    expect(result.stop_reason).toBe('answer');
    expect(h.execute).toHaveBeenCalledOnce();
    expect(result.governance).toHaveLength(2);
    const governanceRecords = result.governance ?? [];
    expect(governanceRecords[0]?.receipt_id).toBe('prior-approved-receipt');
    expect(governanceRecords[1]).toMatchObject({ approved: true, receipt_id: 'current-approved-receipt' });
    const persistedStates = h.checkpointRun.mock.calls.map(call => call[1].trajectoryState as { outputRecoveryUsed?: boolean });
    expect(persistedStates.some(state => state.outputRecoveryUsed === true)).toBe(true);
    expect(h.completeAutonomousRun).toHaveBeenCalledOnce();
  });

  it('persists the one-use adaptive output recovery allowance across durable checkpoints', async () => {
    const task = 'continue with one targeted evidence lookup';
    const taskRootId = 'agent-task:run-output-recovery-checkpoint';
    const savedState = {
      version: 1,
      task,
      executionProfile: 'coding',
      messages: [{ role: 'system', content: 'system' }, { role: 'user', content: task }],
      steps: [],
      governance: [],
      model: 'groq-70b',
      turns: 1,
      retainedToolOutputChars: 244_000,
      toolCallCount: 21,
      lastSignature: '',
      repeatCount: 0,
      provenance: {
        taskRootId,
        principalTask: task,
        graph: [{
          sourceId: taskRootId, origin: 'user_channel', trust: 'user_channel',
          parents: [], hasToolTaint: false,
        }],
      },
      pendingToolCalls: [{
        id: 'reserved-recovery',
        type: 'function',
        function: { name: 'echo', arguments: JSON.stringify({ query: 'targeted lookup' }) },
      }],
      pendingToolIndex: 0,
      outputRecoveryUsed: false,
    };
    h.execute.mockResolvedValue({
      result: 'targeted evidence', approved: true, decision: 'ALLOW', receiptId: 'r-output-recovery',
    });
    h.reserveRunAction.mockResolvedValue({
      replay: false, status: 'reserved', runId: 'run-output-recovery-checkpoint',
      idempotencyKey: 'output-recovery-once', actionsUsed: 22, attempt: 1, retry: false,
    });
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: 'completed from targeted evidence', tool_calls: [] });

    const result = await runAgentLoop(task, undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner',
      runId: 'run-output-recovery-checkpoint', executionProfile: 'coding',
      durableRun: {
        lease: { runId: 'run-output-recovery-checkpoint', leaseToken: 'lease-secret' },
        checkpointVersion: 0,
        checkpoint: { trajectoryState: savedState } as { trajectoryState?: unknown; cursor?: string; metadata?: Record<string, unknown> },
      },
    });

    expect(result.stop_reason).toBe('answer');
    const persistedStates = h.checkpointRun.mock.calls.map(call => call[1].trajectoryState as { outputRecoveryUsed?: boolean });
    expect(persistedStates.some(state => state.outputRecoveryUsed === true)).toBe(true);
    expect(h.completeAutonomousRun).toHaveBeenCalledOnce();
  });

  it('checkpoints durable tool execution and completes the run only after a final answer', async () => {
    h.execute.mockResolvedValue({ result: 'x'.repeat(20_000), approved: true, decision: 'ALLOW', receiptId: 'receipt-durable' });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'durable-call', type: 'function', function: { name: 'echo', arguments: JSON.stringify({ query: 'persist me' }) } }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'finished', tool_calls: [] });
    h.checkpointRun.mockImplementation(async (_lease, checkpoint, version) => ({ checkpoint, checkpointVersion: version + 1 }));
    h.reserveRunAction.mockResolvedValue({ replay: false, status: 'reserved', runId: 'run-durable', idempotencyKey: 'id-1', actionsUsed: 1, attempt: 1, retry: false });

    const result = await runAgentLoop('durable task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-durable',
      executionProfile: 'coding',
      durableRun: { lease: { runId: 'run-durable', leaseToken: 'lease-secret' }, checkpointVersion: 0, checkpoint: {} as { trajectoryState?: unknown; cursor?: string; metadata?: Record<string, unknown> } },
    });

    expect(result.stop_reason).toBe('answer');
    expect(h.reserveRunAction).toHaveBeenCalledOnce();
    expect(h.completeRunAction).toHaveBeenCalledOnce();
    const completion = h.completeRunAction.mock.calls[0];
    expect(completion[5].length).toBeLessThanOrEqual(12_000);
    expect(completion[7]).toBe(true);
    expect(result.steps.find(step => step.type === 'tool_result')?.truncated).toBe(true);
    expect(h.checkpointRun).toHaveBeenCalled();
    expect(h.completeAutonomousRun).toHaveBeenCalledOnce();
    expect(h.pauseAutonomousRun).not.toHaveBeenCalled();
  });

  it('pauses on a blocked action and re-evaluates CRS and approval when the same run resumes', async () => {
    const call = {
      id: 'approval-call', type: 'function' as const,
      function: { name: 'echo', arguments: JSON.stringify({ query: 'write after approval' }) },
    };
    const task = 'approval task';
    const taskRootId = 'agent-task:run-approval';
    const initialState = {
      version: 1,
      task,
      executionProfile: 'coding',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: task },
        { role: 'assistant', content: '', tool_calls: [call] },
      ],
      steps: [],
      governance: [],
      model: 'groq-70b',
      turns: 22,
      retainedToolOutputChars: 244_000,
      toolCallCount: 21,
      lastSignature: '',
      repeatCount: 0,
      provenance: {
        taskRootId,
        principalTask: task,
        graph: [{
          sourceId: taskRootId, origin: 'user_channel', trust: 'user_channel',
          parents: [], hasToolTaint: false,
        }],
      },
      pendingToolCalls: [call],
      pendingToolIndex: 0,
      outputRecoveryUsed: false,
    };
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: 'completed after approval', tool_calls: [] });
    h.execute
      .mockResolvedValueOnce({ result: 'approval required', approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-denied' })
      .mockResolvedValueOnce({ result: 'write completed', approved: true, decision: 'ALLOW', receiptId: 'receipt-approved' });
    h.reserveRunAction
      .mockResolvedValueOnce({
        replay: false, retry: false, status: 'reserved', runId: 'run-approval',
        idempotencyKey: 'approval-idempotency', actionsUsed: 1, attempt: 1,
      });

    const firstContext = {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-approval',
      executionProfile: 'coding' as const,
      durableRun: {
        lease: { runId: 'run-approval', leaseToken: 'lease-one' },
        checkpointVersion: 0,
        checkpoint: { trajectoryState: initialState } as { trajectoryState?: unknown; cursor?: string; metadata?: Record<string, unknown> },
      },
    };
    const first = await runAgentLoop('approval task', undefined, undefined, firstContext);
    expect(first.stop_reason).toBe('approval_pending');
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.completeRunAction.mock.calls[0][2]).toBe(false);
    expect(h.completeRunAction.mock.calls[0][11]).toBe(true);
    const firstCheckpoint = firstContext.durableRun.checkpoint;
    expect((firstCheckpoint.trajectoryState as { pendingToolIndex: number }).pendingToolIndex).toBe(0);
    expect((firstCheckpoint.trajectoryState as { outputRecoveryUsed: boolean }).outputRecoveryUsed).toBe(false);
    expect(h.pauseAutonomousRun).toHaveBeenCalledOnce();

    const priorActionState = h.completeRunAction.mock.calls[0][8];
    h.reserveRunAction.mockResolvedValueOnce({
      replay: false, retry: true, status: 'reserved', runId: 'run-approval',
      idempotencyKey: 'approval-idempotency', actionsUsed: 1, attempt: 2,
      previousResult: 'approval required',
      previousGovernance: { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-denied' },
      previousActionState: priorActionState,
    });
    const secondContext = {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-approval',
      executionProfile: 'coding' as const,
      durableRun: {
        lease: { runId: 'run-approval', leaseToken: 'lease-two' },
        checkpointVersion: firstContext.durableRun.checkpointVersion,
        checkpoint: firstCheckpoint,
      },
    };
    const second = await runAgentLoop('approval task', undefined, undefined, secondContext);

    expect(second.stop_reason).toBe('answer');
    expect(h.execute).toHaveBeenCalledTimes(2);
    expect(h.completeRunAction).toHaveBeenCalledTimes(2);
    expect(h.completeRunAction.mock.calls[1][2]).toBe(true);
    expect(h.completeRunAction.mock.calls[1][11]).toBe(false);
    expect((secondContext.durableRun.checkpoint.trajectoryState as { outputRecoveryUsed: boolean }).outputRecoveryUsed).toBe(true);
    expect(second.governance?.map(item => item.decision)).toEqual(['NEEDS_HUMAN', 'ALLOW']);
    expect(h.completeAutonomousRun).toHaveBeenCalledOnce();
  });

  it('never redispatches an action whose durable reservation has an uncertain outcome', async () => {
    const call = { id: 'resume-call', type: 'function' as const, function: { name: 'echo', arguments: JSON.stringify({ query: 'uncertain' }) } };
    const checkpoint = {
      trajectoryState: {
        version: 1, task: 'resume task', executionProfile: 'coding',
        messages: [
          { role: 'system' as const, content: 'system' },
          { role: 'user' as const, content: 'resume task' },
          { role: 'assistant' as const, content: '', tool_calls: [call] },
        ],
        steps: [], governance: [], model: 'groq-70b' as const, turns: 1,
        retainedToolOutputChars: 0, toolCallCount: 0, lastSignature: '', repeatCount: 0,
        provenance: {
          taskRootId: 'agent-task:run-uncertain',
          graph: [{ sourceId: 'agent-task:run-uncertain', origin: 'user_channel', trust: 'user_channel', parents: [], hasToolTaint: false }],
        },
        pendingToolCalls: [call], pendingToolIndex: 0,
      },
    };
    h.checkpointRun.mockImplementation(async (_lease, nextCheckpoint, version) => ({ checkpoint: nextCheckpoint, checkpointVersion: version + 1 }));
    h.reserveRunAction.mockResolvedValue({ replay: true, status: 'reserved', runId: 'run-uncertain', idempotencyKey: 'id-uncertain', actionsUsed: 1, attempt: 1, retry: false });

    const result = await runAgentLoop('resume task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-uncertain',
      executionProfile: 'coding',
      durableRun: { lease: { runId: 'run-uncertain', leaseToken: 'lease-secret' }, checkpointVersion: 3, checkpoint },
    });

    expect(result.stop_reason).toBe('reconciliation_required');
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.pauseAutonomousRun).toHaveBeenCalledOnce();
    expect(h.completeAutonomousRun).not.toHaveBeenCalled();
  });

  it('reuses an encrypted completed action result and preserves its original denial decision', async () => {
    const call = { id: 'replay-call', type: 'function' as const, function: { name: 'echo', arguments: JSON.stringify({ query: 'already done' }) } };
    const checkpoint = {
      trajectoryState: {
        version: 1, task: 'replay task', executionProfile: 'coding',
        messages: [
          { role: 'system' as const, content: 'system' },
          { role: 'user' as const, content: 'replay task' },
          { role: 'assistant' as const, content: '', tool_calls: [call] },
        ],
        steps: [], governance: [], model: 'groq-70b' as const, turns: 1,
        retainedToolOutputChars: 0, toolCallCount: 0, lastSignature: '', repeatCount: 0,
        provenance: {
          taskRootId: 'agent-task:run-replay',
          graph: [{ sourceId: 'agent-task:run-replay', origin: 'user_channel', trust: 'user_channel', parents: [], hasToolTaint: false }],
        },
        pendingToolCalls: [call], pendingToolIndex: 0,
      },
    };
    h.checkpointRun.mockImplementation(async (_lease, nextCheckpoint, version) => ({ checkpoint: nextCheckpoint, checkpointVersion: version + 1 }));
    const replayPlanId = `agent-plan:run-replay:1:0:${hashGovernedAction('echo', { query: 'already done' })}`;
    h.reserveRunAction.mockResolvedValue({
      replay: true, status: 'completed', runId: 'run-replay', idempotencyKey: 'id-replay',
      actionsUsed: 1, attempt: 1, retry: false,
      result: 'stored governed result',
      governance: { approved: false, decision: 'NEEDS_HUMAN', receiptId: 'receipt-original' },
      actionState: {
        taskRootId: 'agent-task:run-replay',
        currentPlanId: replayPlanId,
        currentActionId: 'executor-action-replayed',
        graph: [
          { sourceId: 'agent-task:run-replay', origin: 'user_channel', trust: 'user_channel', parents: [], hasToolTaint: false },
          { sourceId: replayPlanId, origin: 'model_plan', trust: 'trusted_internal', parents: ['agent-task:run-replay'], hasToolTaint: false },
          { sourceId: 'executor-action-replayed', origin: 'tool_action', trust: 'trusted_internal', parents: [replayPlanId], hasToolTaint: false },
        ],
      },
    });
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: 'finished after replay', tool_calls: [] });

    const result = await runAgentLoop('replay task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-replay',
      executionProfile: 'coding',
      durableRun: { lease: { runId: 'run-replay', leaseToken: 'lease-secret' }, checkpointVersion: 2, checkpoint },
    });

    expect(result.stop_reason).toBe('answer');
    expect(result.governance).toEqual([{ tool: 'echo', approved: false, decision: 'NEEDS_HUMAN', receipt_id: 'receipt-original' }]);
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.completeAutonomousRun).toHaveBeenCalledOnce();
  });

  it('stops before dispatching a tool call beyond the per-run provenance bound', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({
      result: 'bounded tool result', approved: true, decision: 'ALLOW', receiptId: 'r-bound',
    }));
    const toolCalls = Array.from({ length: getAgentExecutionBudget('interactive').maxToolCalls + 1 }, (_, index) => ({
      id: `call-${index + 1}`,
      function: { name: 'echo', arguments: JSON.stringify({ query: `unique-${index + 1}` }) },
    }));
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: toolCalls });

    const result = await runAgentLoop('bounded task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', tenantId: 'tenant-owner', runId: 'run-tool-cap',
    });

    expect(h.execute).toHaveBeenCalledTimes(getAgentExecutionBudget('interactive').maxToolCalls);
    expect(result.governance).toHaveLength(getAgentExecutionBudget('interactive').maxToolCalls);
    expect(result.stop_reason).toBe('max_tool_calls');
    expect(result.answer).toContain('no further tool was dispatched');
  });
});
