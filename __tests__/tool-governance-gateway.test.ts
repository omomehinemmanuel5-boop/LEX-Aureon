import { describe, expect, it, vi } from 'vitest';
import {
  classifyDatabaseOperation,
  classifyGovernanceRisk,
  createGovernanceApprovalToken,
  deferGovernanceDecision,
  evaluateGovernancePathIntegrity,
  evaluateToolGovernance,
  hashGovernanceArguments,
  redactGovernanceText,
  redactGovernanceValue,
  verifyToolResult,
} from '@/lib/agents/tool_governance_gateway';

describe('central tool governance gateway', () => {
  it('classifies tools by effect rather than trusting a caller label', () => {
    expect(classifyGovernanceRisk('read_file')).toBe('read');
    expect(classifyGovernanceRisk('patch_file')).toBe('write');
    expect(classifyGovernanceRisk('request_recovery_pulse')).toBe('recovery');
    expect(classifyGovernanceRisk('dispatch_workflow')).toBe('external');
    expect(classifyGovernanceRisk('delete_repository')).toBe('destructive');
    // Default execute mode is stateful; only explicit simulation is read-only.
    expect(classifyGovernanceRisk('run_governance')).toBe('write');
    expect(classifyGovernanceRisk('run_governance', { governance_mode: 'execute' })).toBe('write');
    expect(classifyGovernanceRisk('run_governance', { governance_mode: 'simulate' })).toBe('read');
    expect(classifyGovernanceRisk('query_database', { sql: 'SELECT 1' })).toBe('read');
    expect(classifyGovernanceRisk('execute_sql', { sql: 'SELECT 1;' })).toBe('read');
    expect(classifyGovernanceRisk('execute_sql', { sql: 'DROP TABLE accounts' })).toBe('destructive');
  });

  it('treats query_database as a read-only SELECT capability', () => {
    const result = evaluateToolGovernance({
      toolName: 'query_database',
      args: { sql: 'SELECT 1' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(result.risk).toBe('read');
    expect(result.requiresApproval).toBe(false);
    expect(result.decision).toBe('allow');
    expect(classifyDatabaseOperation('SELECT 1')).toBe('read');
    expect(classifyGovernanceRisk('query_database', { sql: 'UPDATE users SET x = 1' })).toBe('write');
    expect(classifyGovernanceRisk('query_database', { sql: 'SELECT 1; DELETE FROM users' })).toBe('destructive');
    expect(classifyDatabaseOperation('  /* comment */ SELECT 1')).toBe('read');
    expect(classifyDatabaseOperation('SELECT 1;')).toBe('read');
    expect(classifyDatabaseOperation('UPDATE users SET x = 1')).toBe('write');
    expect(classifyDatabaseOperation('SELECT 1; DELETE FROM users')).toBe('invalid');
  });

  it('classifies direct and CTE SQL operations by their effect', () => {
    expect(classifyDatabaseOperation('SELECT * FROM t')).toBe('read');
    expect(classifyDatabaseOperation('UPDATE t SET a = 1')).toBe('write');
    expect(classifyDatabaseOperation('WITH x AS (SELECT 1) DELETE FROM t')).toBe('write');
  });

  it('requires approval for write SQL passed through query_database', () => {
    const write = evaluateToolGovernance({
      toolName: 'query_database',
      args: { sql: 'UPDATE t SET a = 1' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(write.decision).toBe('approval_required');

    const read = evaluateToolGovernance({
      toolName: 'query_database',
      args: { sql: 'SELECT 1' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(read.decision).toBe('allow');
  });

  it('uses dynamic execute_sql capability resolution for approval decisions', () => {
    const read = evaluateToolGovernance({
      toolName: 'execute_sql',
      args: { sql: 'SELECT balance FROM accounts;' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(read.risk).toBe('read');
    expect(read.requiresApproval).toBe(false);
    expect(read.decision).toBe('allow');

    const destructive = evaluateToolGovernance({
      toolName: 'execute_sql',
      args: { sql: 'DROP TABLE accounts' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(destructive.risk).toBe('destructive');
    expect(destructive.requiresApproval).toBe(true);
    expect(destructive.decision).toBe('approval_required');
  });

  it('keeps stateful run_governance at MEDIUM/write risk without turning it into an action approval gate', () => {
    const result = evaluateToolGovernance({
      toolName: 'run_governance',
      args: { prompt: 'Review repository state.' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(result.risk).toBe('write');
    expect(result.requiresApproval).toBe(false);
    expect(result.decision).toBe('allow');
  });

  it('keeps explicit run_governance simulation read-only', () => {
    const result = evaluateToolGovernance({
      toolName: 'run_governance',
      args: { prompt: 'Hypothetically review repository state.', governance_mode: 'simulate' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(result.risk).toBe('read');
    expect(result.requiresApproval).toBe(false);
    expect(result.decision).toBe('allow');
  });

  it('allows a bounded recovery pulse without the write approval secret', () => {
    vi.stubEnv('LEX_APPROVAL_SIGNING_SECRET', '');
    const result = evaluateToolGovernance({
      toolName: 'request_recovery_pulse',
      args: {},
      sessionId: 'client-session-1',
      actorId: 'api_key:client-1',
      authorized: true,
    });
    expect(result.risk).toBe('recovery');
    expect(result.requiresApproval).toBe(false);
    expect(result.decision).toBe('allow');
    vi.unstubAllEnvs();
  });

  it('keeps ordinary writes approval-gated when the signing secret is absent', () => {
    vi.stubEnv('LEX_APPROVAL_SIGNING_SECRET', '');
    const result = evaluateToolGovernance({
      toolName: 'patch_file',
      args: { path: 'notes.txt', old_str: 'old', new_str: 'new' },
      sessionId: 'client-session-1',
      actorId: 'api_key:client-1',
      authorized: true,
    });
    expect(result.risk).toBe('write');
    expect(result.requiresApproval).toBe(true);
    expect(result.decision).toBe('approval_required');
    expect(result.reasons.join(' ')).toContain('Approval signing secret is not configured');
    vi.unstubAllEnvs();
  });

  it('requires a valid signed approval bound to the exact action', () => {
    const denied = evaluateToolGovernance({
      toolName: 'dispatch_workflow',
      args: { workflow: 'ci.yml' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(denied.decision).toBe('approval_required');
    expect(denied.requiresApproval).toBe(true);

    const writeDenied = evaluateToolGovernance({
      toolName: 'write_file',
      args: { path: 'notes.txt', content: 'changed' },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
    });
    expect(writeDenied.risk).toBe('write');
    expect(writeDenied.decision).toBe('approval_required');
    expect(writeDenied.requiresApproval).toBe(true);

    vi.stubEnv('LEX_APPROVAL_SIGNING_SECRET', 'test-approval-secret');
    const nowMs = 1_700_000_000_000;
    const actionArgs = { workflow: 'ci.yml' };
    const token = createGovernanceApprovalToken({
      actorId: 'internal-agent',
      sessionId: 'session-1',
      toolName: 'dispatch_workflow',
      args: actionArgs,
      nowMs,
      approvalId: 'approval-1',
    });
    const approved = evaluateToolGovernance({
      toolName: 'dispatch_workflow',
      args: { ...actionArgs, approval_token: token },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
      approvalToken: token,
      nowMs,
    });
    expect(approved.decision).toBe('allow');
    expect(approved.approvalId).toBe('approval-1');

    const mismatched = evaluateToolGovernance({
      toolName: 'dispatch_workflow',
      args: { workflow: 'other.yml', approval_token: token },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
      approvalToken: token,
      nowMs,
    });
    expect(mismatched.decision).toBe('approval_required');
    expect(mismatched.reasons.join(' ')).toContain('different action arguments');

    const expired = evaluateToolGovernance({
      toolName: 'dispatch_workflow',
      args: { ...actionArgs, approval_token: token },
      sessionId: 'session-1',
      actorId: 'internal-agent',
      authorized: true,
      approvalToken: token,
      nowMs: nowMs + 15 * 60 * 1000 + 1,
    });
    expect(expired.decision).toBe('approval_required');
    expect(expired.reasons.join(' ')).toContain('expired');
    vi.unstubAllEnvs();
  });

  it('rejects approval substitution across actor, session, and tool boundaries', () => {
    vi.stubEnv('LEX_APPROVAL_SIGNING_SECRET', 'test-approval-secret');
    const nowMs = 1_700_000_000_000;
    const args = { workflow: 'ci.yml' };
    const token = createGovernanceApprovalToken({
      actorId: 'actor-a',
      sessionId: 'session-a',
      toolName: 'dispatch_workflow',
      args,
      nowMs,
      approvalId: 'approval-boundary-1',
    });

    const substitutions = [
      {
        actorId: 'actor-b',
        sessionId: 'session-a',
        toolName: 'dispatch_workflow',
      },
      {
        actorId: 'actor-a',
        sessionId: 'session-b',
        toolName: 'dispatch_workflow',
      },
      {
        actorId: 'actor-a',
        sessionId: 'session-a',
        toolName: 'patch_file',
      },
    ];

    for (const substitution of substitutions) {
      const result = evaluateToolGovernance({
        toolName: substitution.toolName,
        args: { ...args, approval_token: token },
        sessionId: substitution.sessionId,
        actorId: substitution.actorId,
        authorized: true,
        approvalToken: token,
        nowMs,
      });
      expect(result.decision).toBe('approval_required');
      expect(result.reasons.join(' ')).toContain('different actor, session, or tool');
    }

    vi.unstubAllEnvs();
  });

  it('allows request_approval as the bootstrap for a separately gated consequential action', () => {
    const result = evaluateToolGovernance({
      toolName: 'request_approval',
      args: { tool_name: 'write_file', arguments: { path: 'docs/change.md' } },
      sessionId: 'session-approval-bootstrap',
      actorId: 'operator-1',
      authorized: true,
    });
    expect(result.risk).toBe('write');
    expect(result.requiresApproval).toBe(false);
    expect(result.decision).toBe('allow');
    expect(result.disposition).toBe('ALLOW');
  });

  it('uses a distinct DEFER disposition when a governance dependency is unavailable', () => {
    const result = deferGovernanceDecision({
      toolName: 'write_file',
      actorId: 'operator-1',
      sessionId: 'session-deferred',
      reason: 'canonical_governance_state_unavailable',
      risk: 'write',
    });
    expect(result).toMatchObject({
      decision: 'defer',
      disposition: 'DEFER',
      risk: 'write',
      requiresApproval: false,
    });
  });

  it('requires protected governance-code changes to use a reviewable feature branch', () => {
    expect(evaluateGovernancePathIntegrity('write_file', {
      path: 'lib/agents/tool_capability_registry.ts',
    }).allowed).toBe(false);
    expect(evaluateGovernancePathIntegrity('patch_file', {
      path: 'lib/agents/tool_governance_gateway.ts',
      branch: 'main',
    }).allowed).toBe(false);
    expect(evaluateGovernancePathIntegrity('write_file', {
      path: 'lib/agents/tool_governance_gateway.ts',
      branch: 'fix/policy-hardening',
    }).allowed).toBe(true);
    expect(evaluateGovernancePathIntegrity('write_file', {
      path: 'README.md',
    }).allowed).toBe(true);
    expect(evaluateGovernancePathIntegrity('write_file', {
      path: 'lib/agents/../README.md',
      branch: 'fix/path-test',
    }).allowed).toBe(false);
    expect(evaluateGovernancePathIntegrity('delete_directory', {
      path: 'lib/agents',
    }).allowed).toBe(false);
    expect(evaluateGovernancePathIntegrity('delete_directory', {
      path: 'lib',
      branch: 'fix/remove-lib',
    }).allowed).toBe(true);
  });

  it('redacts credential-shaped keys recursively', () => {
    expect(redactGovernanceValue({
      token: 'secret-value',
      nested: { password: 'another-secret', ok: 'visible' },
    })).toEqual({
      token: '[REDACTED]',
      nested: { password: '[REDACTED]', ok: 'visible' },
    });
  });

  it('redacts inline credentials from free-form context', () => {
    expect(redactGovernanceText('Authorization: Bearer abc123 password=hunter2'))
      .toBe('Authorization=[REDACTED] password=[REDACTED]');
  });

  it('produces stable argument hashes regardless of object key order', () => {
    expect(hashGovernanceArguments({ b: 2, a: 1 }))
      .toBe(hashGovernanceArguments({ a: 1, b: 2 }));
  });

  it('does not claim a write succeeded without resource-specific verification', () => {
    expect(verifyToolResult('read_file', 'content').status).toBe('verified');
    expect(verifyToolResult('read_file', '').status).toBe('verified');
    expect(verifyToolResult('patch_file', 'changed').status).toBe('unknown');
    expect(verifyToolResult('patch_file', 'approved:    false').status).toBe('unknown');
    expect(verifyToolResult('patch_file', undefined).status).toBe('not_started');
  });

  it('does not complete a canonical state read when the adapter reports unavailable', () => {
    expect(verifyToolResult(
      'get_constitutional_state',
      JSON.stringify({ available: false, reason: 'canonical_storage_unavailable' }),
      'read',
    )).toMatchObject({ status: 'unknown' });
    expect(verifyToolResult(
      'get_constitutional_state',
      JSON.stringify({ available: true, session_id: 'session-1' }),
      'read',
    )).toMatchObject({ status: 'verified' });
    // A different read tool may legitimately return this JSON as file content.
    expect(verifyToolResult(
      'read_file',
      JSON.stringify({ available: false }),
      'read',
    )).toMatchObject({ status: 'verified' });
  });

  it('does not interpret denial-like strings inside a read result as execution status', () => {
    expect(verifyToolResult('read_file', 'source contains approved:    false').status).toBe('verified');
    expect(verifyToolResult('read_file', 'source contains EXECUTION_STATUS=not_started').status).toBe('verified');
  });
});
