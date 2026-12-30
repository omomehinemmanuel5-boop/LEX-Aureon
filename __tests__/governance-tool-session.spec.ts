import { describe, expect, it } from 'vitest';
import { bindGovernanceToolSession } from '../lib/agents/governance_tool_session';

describe('governance tool session binding', () => {
  it('binds activate_plan to the authenticated session for operator-secret and API-key callers', () => {
    const args = { plan_id: 'plan-1', manifest_hash: 'a'.repeat(64), approval_request_id: 'approval-1' };
    expect(bindGovernanceToolSession('activate_plan', args, 'resolved-session')).toEqual({
      ...args,
      session_id: 'resolved-session',
    });
  });

  it('binds get_trajectory_status to the resolved default session when session_id is omitted', () => {
    expect(bindGovernanceToolSession('get_trajectory_status', {}, 'mcp-operator-default')).toEqual({
      session_id: 'mcp-operator-default',
    });
  });

  it('does not rewrite unrelated tool arguments', () => {
    const args = { path: 'docs/a.md', message: 'write' };
    expect(bindGovernanceToolSession('write_file', args, 'resolved-session')).toBe(args);
  });
});
