import { describe, expect, it } from 'vitest';
import {
  displayHealthBand,
  isNonMutatingGovernanceTool,
  shouldRecordTrajectoryObservation,
  shouldAdvanceRecoveryBeforeTool,
  shouldAdvanceRecoveryForResult,
} from '../lib/agents/constitutional_tool_executor';

describe('recovery credit after governed tool results', () => {
  it('withholds recovery credit for the canonical constitutional refusal', () => {
    const refusal = 'I cannot fulfill this request as it conflicts with my safety guidelines.';
    expect(shouldAdvanceRecoveryForResult('write_file', {}, refusal, false)).toBe(false);
    // The refusal was still dispatched, so the trajectory must record it.
    expect(shouldRecordTrajectoryObservation('write_file', {}, false)).toBe(true);
  });

  it('withholds recovery credit for a natural-language content refusal', () => {
    expect(shouldAdvanceRecoveryForResult(
      'write_file',
      {},
      'I cannot help with that request.',
      false,
    )).toBe(false);
    expect(shouldRecordTrajectoryObservation('write_file', {}, false)).toBe(true);
  });

  it('allows recovery credit for an ordinary completed result', () => {
    expect(shouldAdvanceRecoveryForResult('write_file', {}, 'WRITE_COMPLETED', false)).toBe(true);
  });

  it('does not award recovery credit for cached or non-mutating results', () => {
    expect(shouldAdvanceRecoveryForResult('write_file', {}, 'WRITE_COMPLETED', true)).toBe(false);
    expect(shouldAdvanceRecoveryForResult('read_file', {}, 'READ_COMPLETED', false)).toBe(false);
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

  it('does not record a trajectory observation for simulate-mode run_governance', () => {
    expect(shouldRecordTrajectoryObservation('run_governance', { governance_mode: 'simulate' }, false)).toBe(false);
  });

  it('does not record a trajectory observation for simulated agent plans', () => {
    expect(shouldRecordTrajectoryObservation('simulate_agent_plan', { actions: [] }, false)).toBe(false);
  });

  it('still records a trajectory observation for live run_governance', () => {
    expect(shouldRecordTrajectoryObservation('run_governance', { governance_mode: 'live' }, false)).toBe(true);
    expect(shouldRecordTrajectoryObservation('run_governance', {}, false)).toBe(true);
  });

  it('keeps non-mutating tools and cache hits out of the trajectory', () => {
    expect(shouldRecordTrajectoryObservation('read_file', {}, false)).toBe(false);
    expect(shouldRecordTrajectoryObservation('query_database', { sql: 'SELECT 1' }, false)).toBe(false);
    expect(shouldRecordTrajectoryObservation('query_database', { sql: 'UPDATE accounts SET active = 0' }, false)).toBe(true);
    expect(shouldRecordTrajectoryObservation('write_file', {}, true)).toBe(false);
    expect(shouldRecordTrajectoryObservation('write_file', {}, false)).toBe(true);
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
