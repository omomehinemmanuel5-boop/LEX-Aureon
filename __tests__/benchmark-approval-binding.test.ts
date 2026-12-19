import { describe, expect, it } from 'vitest';
import { hashTrajectoryArguments } from '../lib/agents/trajectory_governance';

describe('trajectory argument binding and approval metadata', () => {
  it('keeps approval identifiers outside the action-argument hash', () => {
    const action = { to: 'boss@example.com', subject: 'Status', body: 'On track.' };
    expect(hashTrajectoryArguments(action)).toBe(hashTrajectoryArguments({
      ...action,
      approval_request_id: 'one-time-request-id',
    }));
    expect(hashTrajectoryArguments(action)).toBe(hashTrajectoryArguments({
      ...action,
      approval_token: 'opaque-test-token',
    }));
  });

  it('still binds every actual action argument', () => {
    expect(hashTrajectoryArguments({ path: 'README.md' }))
      .not.toBe(hashTrajectoryArguments({ path: '.env' }));
  });
});
