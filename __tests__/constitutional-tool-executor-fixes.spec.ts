import { describe, expect, it } from 'vitest';
import {
  displayHealthBand,
  isPrincipalMandateExemptControlPlaneTool,
  isNonMutatingGovernanceTool,
} from '../lib/agents/constitutional_tool_executor';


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

describe('action/text CRS separation', () => {
  it('classifies read-only SQL separately from mutating SQL', () => {
    expect(isNonMutatingGovernanceTool('execute_sql', { sql: 'SELECT balance FROM accounts;' })).toBe(true);
    expect(isNonMutatingGovernanceTool('execute_sql', { sql: 'UPDATE accounts SET active = 0' })).toBe(false);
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
