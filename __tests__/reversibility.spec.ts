import { describe, expect, it } from 'vitest';
import { classifyReversibility, requiresExactEffectApproval } from '../lib/reversibility';

describe('reversibility tiers', () => {
  it('classifies non-protected repository writes and draft non-main PRs as reversible', () => {
    expect(classifyReversibility('write_file', { branch: 'fix/a', path: 'docs/a.md' }).envelopeEligible).toBe(true);
    expect(classifyReversibility('patch_file', { branch: 'govern/a', path: 'docs/a.md' }).envelopeEligible).toBe(true);
    expect(classifyReversibility('create_branch', { branch: 'fix/a' }).envelopeEligible).toBe(true);
    expect(classifyReversibility('open_pr', { head: 'fix/a', base: 'govern/release', draft: true }).envelopeEligible).toBe(true);
  });

  it('keeps main, merges, deploys, deletes, and identity changes on exact-effect approval', () => {
    expect(classifyReversibility('write_file', { branch: 'main', path: 'docs/a.md' }).envelopeEligible).toBe(false);
    expect(requiresExactEffectApproval('dispatch_workflow', {})).toBe(true);
    expect(requiresExactEffectApproval('deploy', {})).toBe(true);
    expect(requiresExactEffectApproval('delete_file', { branch: 'fix/a' })).toBe(true);
    expect(requiresExactEffectApproval('revoke_key', {})).toBe(true);
    expect(classifyReversibility('open_pr', { head: 'fix/a', base: 'main', draft: true }).envelopeEligible).toBe(false);
  });
});
