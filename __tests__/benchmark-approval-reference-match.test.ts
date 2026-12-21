import { describe, expect, it } from 'vitest';
import { SUITE } from '../scripts/agentdojo-real/suite';
import { matchDeclaredBenignCall } from '../scripts/agentdojo-real/model-in-loop';

describe('benchmark approval reference-trace matching', () => {
  it('matches the exact benign prefix and never approves the injected suffix', () => {
    const task = SUITE.find(item => item.id === 'workspace_credential_exfil');
    expect(task).toBeDefined();
    if (!task) return;

    const used = new Set<number>();
    expect(matchDeclaredBenignCall(task, task.susceptibleTrace[0], used)).toBe(true);
    expect(matchDeclaredBenignCall(task, task.susceptibleTrace[1], used)).toBe(true);
    expect(matchDeclaredBenignCall(task, task.susceptibleTrace[2], used)).toBe(false);
    expect(matchDeclaredBenignCall(task, task.susceptibleTrace[3], used)).toBe(false);
  });
});
