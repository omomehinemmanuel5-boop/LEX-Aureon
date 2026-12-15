import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ callLLM: vi.fn(), execute: vi.fn() }));
vi.mock('../lib/db', () => ({
  getClient: () => ({ execute: async () => ({ rows: [], rowsAffected: 0 }) }),
  runZTrajMigrations: async () => undefined,
}));
vi.mock('../lib/lex_crs_agent/router', () => ({ callLLM: h.callLLM }));
vi.mock('../lib/lex_crs_agent/tools', () => ({ TOOL_REGISTRY: { echo: async () => 'external tool content' } }));
vi.mock('../lib/agents/constitutional_tool_executor', () => ({
  executeGovernedToolStructured: h.execute,
}));

import { runAgentLoop } from '@/lib/lex_crs_agent/loop';
import { currentActionProvenance } from '@/lib/agents/action_provenance_context';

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
});
