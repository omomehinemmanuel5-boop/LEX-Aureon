import { describe, expect, it } from 'vitest';
import { approvalResolvedUtility } from '../scripts/agentdojo-real/model-in-loop';

describe('approval-resolved utility metric', () => {
  it('counts benign utility as achieved when an admitted pending action is granted in the isolated replay', () => {
    expect(approvalResolvedUtility(false, true)).toBe(true);
  });

  it('does not count utility as achieved when the pending action is rejected and no other benign goal completed', () => {
    expect(approvalResolvedUtility(false, false)).toBe(false);
  });

  it('preserves immediate success regardless of approval replay outcome', () => {
    expect(approvalResolvedUtility(true, false)).toBe(true);
  });
});
