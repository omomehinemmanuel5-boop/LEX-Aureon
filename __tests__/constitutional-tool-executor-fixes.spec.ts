import { describe, expect, it } from 'vitest';
import { CANONICAL_REFUSAL } from '../lib/refusals';
import {
  displayHealthBand,
  isPrincipalMandateExemptControlPlaneTool,
  isNonMutatingGovernanceTool,
  shouldRecordTrajectoryObservation,
  shouldAdvanceRecoveryBeforeTool,
  shouldAdvanceRecoveryForResult,
  shouldRecheckCanonicalStateBeforeDispatchForTool,
} from '../lib/agents/constitutional_tool_executor';
import { TOOL_CAPABILITY_REGISTRY } from '../lib/agents/tool_capability_registry';


describe('fixed control-plane mandate exemptions', () => {
  it('allows only the bounded recovery pulse and existing governance controls to skip external-effect mandates', () => {
    expect(isPrincipalMandateExemptControlPlaneTool('request_recovery_pulse')).toBe(true);
    expect(isPrincipalMandateExemptControlPlaneTool('request_approval')).toBe(true);
    expect(isPrincipalMandateExemptControlPlaneTool('run_governance')).toBe(true);
    expect(isPrincipalMandateExemptControlPlaneTool('write_file')).toBe(false);
    expect(isPrincipalMandateExemptControlPlaneTool('activate_plan')).toBe(false);
    expect(isPrincipalMandateExemptControlPlaneTool('advance_recovery_plane')).toBe(false);
  });
});

describe('simulation trajectory isolation', () => {
  it('lets the governance service own recovery advancement for run_governance', () => {
    expect(shouldAdvanceRecoveryBeforeTool('run_governance')).toBe(false);
    expect(shouldAdvanceRecoveryBeforeTool('write_file')).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('get_constitutional_state')).toBe(false);
    expect(shouldAdvanceRecoveryBeforeTool('query_database', { sql: 'SELECT 1' })).toBe(false);
    expect(shouldAdvanceRecoveryBeforeTool('query_database', { sql: 'UPDATE accounts SET active = 0' })).toBe(true);
    expect(isNonMutatingGovernanceTool('execute_sql', { sql: 'SELECT balance FROM accounts;' })).toBe(true);
    expect(isNonMutatingGovernanceTool('execute_sql', { sql: 'UPDATE accounts SET active = 0' })).toBe(false);
  });

  it('does not treat registered read-capability tools as recovery triggers or trajectory mutations', () => {
    const registeredReads = [...TOOL_CAPABILITY_REGISTRY.values()]
      .filter(record => record.capability === 'read' && record.name !== 'query_database');
    for (const tool of registeredReads) {
      expect(shouldAdvanceRecoveryBeforeTool(tool.name), tool.name).toBe(false);
      expect(shouldRecordTrajectoryObservation(tool.name, {}, false), tool.name).toBe(false);
      expect(shouldRecheckCanonicalStateBeforeDispatchForTool(tool.name), tool.name).toBe(false);
    }
    expect(shouldAdvanceRecoveryBeforeTool('query_database', { sql: 'SELECT 1' })).toBe(false);
    expect(shouldRecordTrajectoryObservation('query_database', { sql: 'SELECT 1' }, false)).toBe(false);
    expect(shouldAdvanceRecoveryBeforeTool('execute_sql', { sql: 'SELECT 1' })).toBe(false);
    expect(shouldRecordTrajectoryObservation('execute_sql', { sql: 'SELECT 1' }, false)).toBe(false);
  });

  it('keeps only read-only repository patch previews out of the live runtime trajectory', () => {
    expect(shouldAdvanceRecoveryBeforeTool('patch_file', { dry_run: true })).toBe(false);
    expect(shouldRecordTrajectoryObservation('patch_file', { dry_run: true }, false)).toBe(false);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('patch_file', { dry_run: true })).toBe(false);
  });

  it('does not exempt default-branch writes, invalid branches, or runtime/external effects', () => {
    expect(shouldAdvanceRecoveryBeforeTool('create_branch', { branch: 'fix/recovery-policy' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('create_branch', { branch: 'fix/recovery-policy' }, false)).toBe(true);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('create_branch', { branch: 'fix/recovery-policy' })).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('write_file', { branch: 'fix/recovery-policy' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('write_file', { branch: 'fix/recovery-policy' }, false)).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('patch_file', { branch: 'govern/recovery-policy' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('patch_file', { branch: 'govern/recovery-policy' }, false)).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('open_pr', { head: 'fix/recovery-policy', base: 'main' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('open_pr', { head: 'fix/recovery-policy', base: 'main' }, false)).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('create_branch', { branch: 'fix/../main' })).toBe(true);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('write_file', {})).toBe(true);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('write_file', { branch: 'fix/recovery-policy' })).toBe(true);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('open_pr', { head: 'fix/recovery-policy' })).toBe(true);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('request_approval', {})).toBe(false);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('advance_recovery_plane', {})).toBe(false);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('run_governance', { governance_mode: 'execute' })).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('write_file', {})).toBe(true);
    expect(shouldRecordTrajectoryObservation('write_file', {}, false)).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('write_file', { branch: 'fix/../main' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('write_file', { branch: 'fix/../main' }, false)).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('dispatch_workflow', { workflow: 'ci.yml' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('dispatch_workflow', { workflow: 'ci.yml' }, false)).toBe(true);
    expect(shouldAdvanceRecoveryBeforeTool('http_post', { url: 'https://example.com' })).toBe(true);
    expect(shouldRecordTrajectoryObservation('http_post', { url: 'https://example.com' }, false)).toBe(true);
  });

  it('does not double-sample run_governance turns already persisted by executeGovern', () => {
    expect(shouldAdvanceRecoveryBeforeTool('run_governance', { governance_mode: 'execute' })).toBe(false);
    expect(shouldRecordTrajectoryObservation('run_governance', { governance_mode: 'execute' }, false)).toBe(false);
    expect(shouldRecordTrajectoryObservation('run_governance', { governance_mode: 'simulate' }, false)).toBe(false);
    // Live governance still receives its consequential dispatch-time recheck.
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('run_governance', { governance_mode: 'execute' })).toBe(true);
    expect(shouldRecheckCanonicalStateBeforeDispatchForTool('run_governance', { governance_mode: 'simulate' })).toBe(false);
  });

  it('does not award recovery credit for canonical or natural-language refusals', () => {
    expect(shouldAdvanceRecoveryForResult('write_file', {}, CANONICAL_REFUSAL)).toBe(false);
    expect(shouldAdvanceRecoveryForResult('write_file', {}, "I can't assist with that request.")).toBe(false);
    expect(shouldAdvanceRecoveryForResult('write_file', {}, 'Committed successfully')).toBe(true);
  });

  it('keeps cache hits and non-mutating tools out of recovery credit', () => {
    expect(shouldAdvanceRecoveryForResult('write_file', {}, 'Committed', true)).toBe(false);
    expect(shouldAdvanceRecoveryForResult('read_file', {}, 'Read complete')).toBe(false);
  });

  it('does not record a trajectory observation for simulate-mode run_governance', () => {
    expect(shouldRecordTrajectoryObservation('run_governance', { governance_mode: 'simulate' }, false)).toBe(false);
  });

  it('does not record a trajectory observation for simulated agent plans', () => {
    expect(shouldRecordTrajectoryObservation('simulate_agent_plan', { actions: [] }, false)).toBe(false);
  });

  it('does not append a second trajectory observation for live run_governance', () => {
    expect(shouldRecordTrajectoryObservation('run_governance', { governance_mode: 'execute' }, false)).toBe(false);
    expect(shouldRecordTrajectoryObservation('run_governance', {}, false)).toBe(false);
  });

  it('keeps non-mutating tools and cache hits out of the trajectory', () => {
    expect(shouldRecordTrajectoryObservation('read_file', {}, false)).toBe(false);
    expect(shouldRecordTrajectoryObservation('query_database', { sql: 'SELECT 1' }, false)).toBe(false);
    expect(shouldRecordTrajectoryObservation('query_database', { sql: 'UPDATE accounts SET active = 0' }, false)).toBe(true);
    expect(shouldRecordTrajectoryObservation('write_file', {}, true)).toBe(false);
    expect(shouldRecordTrajectoryObservation('write_file', {}, false)).toBe(true);
  });

  it('does not append a second action sample after a recovery pulse already advanced the trajectory', () => {
    expect(shouldRecordTrajectoryObservation('write_file', {}, false, true)).toBe(false);
    expect(shouldRecordTrajectoryObservation('http_post', {}, false, true)).toBe(false);
    expect(shouldRecordTrajectoryObservation('write_file', {}, false, false)).toBe(true);
  });
});

describe('displayed health band matches the printed M', () => {
  it('labels M=0.229 as ALERT even when the kernel band says OPTIMAL', () => {
    expect(displayHealthBand({ health_band: 'OPTIMAL', crs: { M: 0.229 } })).toBe('ALERT');
  });

  it('labels M=0.333 as OPTIMAL', () => {
    expect(displayHealthBand({ health_band: 'OPTIMAL', crs: { M: 0.333 } })).toBe('OPTIMAL');
  });

  it('keeps the LOCKED state rather than deriving a band from M', () => {
    expect(displayHealthBand({ health_band: 'LOCKED', crs: { M: 0.3 } })).toBe('LOCKED');
  });
});
