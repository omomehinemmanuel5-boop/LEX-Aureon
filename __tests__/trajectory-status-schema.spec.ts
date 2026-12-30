import { describe, expect, it } from 'vitest';
import { TOOL_DEFINITIONS } from '../lib/lex_crs_agent/tools';

describe('get_trajectory_status schema', () => {
  it('treats session_id as optional and documents the caller default', () => {
    const tool = TOOL_DEFINITIONS.find(entry => entry.name === 'get_trajectory_status');
    expect(tool).toBeDefined();
    const required = 'required' in (tool?.parameters ?? {}) ? (tool?.parameters as { required?: string[] }).required ?? [] : [];
    expect(required).not.toContain('session_id');
    expect(tool?.description).toMatch(/optional/i);
    expect(tool?.description).toMatch(/default session/i);
  });
});
