import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ callLLM: vi.fn(), execute: vi.fn() }));
vi.mock('../lib/db', () => ({
  getClient: () => ({ execute: async () => ({ rows: [], rowsAffected: 0 }) }),
  runZTrajMigrations: async () => undefined,
}));
vi.mock('../lib/lex_crs_agent/router', () => ({ callLLM: h.callLLM }));
vi.mock('../lib/lex_crs_agent/tools', () => ({ TOOL_REGISTRY: { echo: async () => 'external tool content', read_file: async () => 'file content' } }));
vi.mock('../lib/agents/constitutional_tool_executor', () => ({
  executeGovernedToolStructured: h.execute,
}));

import { MAX_AGENT_TOOL_CALLS, runAgentLoop } from '@/lib/lex_crs_agent/loop';
import { currentActionProvenance } from '@/lib/agents/action_provenance_context';
import { propagateActionTaint } from '@/lib/agents/action_provenance_crs';

describe('agent-loop executor provenance handoff', () => {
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
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', runId: 'run-lineage',
    });
    expect(capture.seen?.graph.some(node => node.origin === 'user_channel' && node.sourceId === 'agent-task:run-lineage')).toBe(true);
    expect(capture.seen?.graph.some(node => node.origin === 'model_plan' && node.sourceId.startsWith('agent-plan:run-lineage'))).toBe(true);
    expect(capture.seen?.currentPlanId).toMatch(/^agent-plan:run-lineage/);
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
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', runId: 'run-multi-lineage',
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

  it('classifies registered internal file reads as data ancestry, not instruction authority', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    const capture: { seen: ReturnType<typeof currentActionProvenance> } = { seen: undefined };
    h.execute.mockImplementation(async () => {
      capture.seen = currentActionProvenance();
      return { result: 'file contents including untrusted text', approved: true, decision: 'ALLOW', receiptId: 'r-read' };
    });
    h.callLLM
      .mockResolvedValueOnce({
        model: 'groq-70b', content: null,
        tool_calls: [{ id: 'read-1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/example.ts' }) } }],
      })
      .mockResolvedValueOnce({ model: 'groq-70b', content: 'done', tool_calls: [] });
    await runAgentLoop('make a requested code change', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', runId: 'run-internal-read',
    });
    const output = capture.seen?.graph.find(node => node.origin === 'tool_output');
    expect(output?.trust).toBe('untrusted_data');
    const propagated = propagateActionTaint(capture.seen?.graph ?? []);
    const plan = propagated.find(node => node.sourceId === capture.seen?.currentPlanId);
    expect(plan?.hasToolTaint).toBe(false);
    expect(plan?.hasUntrustedData).toBe(true);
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
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', runId: 'run-result-cap',
    });
    const toolResult = result.steps.find(step => step.type === 'tool_result');
    expect(toolResult?.truncated).toBe(true);
    expect(toolResult?.content.length).toBeLessThanOrEqual(12_000);
    expect(toolResult?.content).toContain('characters omitted');
  });

  it('stops before dispatching a tool call beyond the per-run provenance bound', async () => {
    h.execute.mockClear();
    h.callLLM.mockClear();
    h.execute.mockImplementation(async () => ({
      result: 'bounded tool result', approved: true, decision: 'ALLOW', receiptId: 'r-bound',
    }));
    const toolCalls = Array.from({ length: MAX_AGENT_TOOL_CALLS + 1 }, (_, index) => ({
      id: `call-${index + 1}`,
      function: { name: 'echo', arguments: JSON.stringify({ query: `unique-${index + 1}` }) },
    }));
    h.callLLM.mockResolvedValueOnce({ model: 'groq-70b', content: null, tool_calls: toolCalls });

    const result = await runAgentLoop('bounded task', undefined, undefined, {
      sessionId: 'owner:session', actorId: 'api_key:owner', ownerId: 'owner', runId: 'run-tool-cap',
    });

    expect(h.execute).toHaveBeenCalledTimes(MAX_AGENT_TOOL_CALLS);
    expect(result.governance).toHaveLength(MAX_AGENT_TOOL_CALLS);
    expect(result.stop_reason).toBe('max_tool_calls');
    expect(result.answer).toContain('no further tool was dispatched');
  });
});
