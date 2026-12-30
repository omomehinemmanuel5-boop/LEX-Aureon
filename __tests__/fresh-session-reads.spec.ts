import { describe, expect, it } from 'vitest';
import { canonicalExecutionAllowed } from '../lib/agents/canonical_governance_state';
import { isReadOnlyGovernanceTool } from '../lib/agents/tool_policy';

const uninitialized = {
  sessionId: 'fresh', actorId: 'agent', C: 0, R: 0, S: 0, M: 0,
  healthBand: 'UNINITIALIZED' as const, recoveryState: 'QUARANTINED' as const,
  sigmaViol: 1, velocity: 0, toolCalls: 0, trajectoryAvailable: false, nStable: 0,
  canaryPassed: false, authorization: 'denied' as const, policyRisk: 'read' as const,
  version: 'test', observedAt: '2026-12-30T00:00:00.000Z',
};

describe('fresh-session reads', () => {
  it('treats diagnostic reads and SELECT query_database as read-only without granting writes', () => {
    expect(isReadOnlyGovernanceTool('get_constitutional_state')).toBe(true);
    expect(isReadOnlyGovernanceTool('get_recent_receipts')).toBe(true);
    expect(isReadOnlyGovernanceTool('query_database', { sql: 'SELECT 1' })).toBe(true);
    expect(isReadOnlyGovernanceTool('query_database', { sql: 'DELETE FROM praxis_receipts' })).toBe(false);
    expect(canonicalExecutionAllowed({ ...uninitialized, policyRisk: 'read' }).allowed).toBe(true);
    expect(canonicalExecutionAllowed({ ...uninitialized, policyRisk: 'write' }).allowed).toBe(false);
    expect(canonicalExecutionAllowed({ ...uninitialized, policyRisk: 'write' }).reason)
      .toContain('uninitialized');
  });
});
