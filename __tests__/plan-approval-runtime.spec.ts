import { describe, expect, it } from 'vitest';
import {
  canonicalPlanJson,
  planManifestHash,
  validatePlanDraftInput,
  type PlanWrite,
} from '../lib/agents/plan_approval';

const sha256 = (value: string) => {
  // Stable fixture hashes; the production module independently verifies the format.
  return value.toLowerCase().padEnd(64, 'a').slice(0, 64);
};
const sha1 = '0123456789abcdef0123456789abcdef01234567';
const write = (index: number, path = 'docs/a.md', content = 'A'): PlanWrite => ({
  index,
  path,
  op: 'create',
  expected_before_sha: null,
  result_sha256: sha256(content),
  message_sha256: sha256('commit-' + index),
});
const valid = (overrides: Record<string, unknown> = {}) => ({
  branch: 'fix/plan-runtime',
  base: 'main',
  writes: [write(0)],
  ...overrides,
});

describe('bounded plan manifest validation', () => {
  it('accepts a Tier 1 plan based on main', () => {
    expect(() => validatePlanDraftInput(valid())).not.toThrow();
  });

  it('allows only non-main fix/* or govern/* target branches', () => {
    expect(() => validatePlanDraftInput(valid({ branch: 'main' }))).toThrow(/non-main/);
    expect(() => validatePlanDraftInput(valid({ branch: 'feature/unsafe' }))).toThrow(/non-main/);
    expect(() => validatePlanDraftInput(valid({ branch: 'govern/policy-docs' }))).not.toThrow();
  });

  it('allows main as the branch base but refuses main as a PR target', () => {
    expect(() => validatePlanDraftInput(valid({ base: 'main' }))).not.toThrow();
    expect(() => validatePlanDraftInput(valid({
      pr: { draft: true, base: 'main', title_sha256: sha256('title'), body_sha256: sha256('body') },
    }))).toThrow(/must be draft and must not target main/);
  });

  it('allows only docs/** and __tests__/** paths', () => {
    expect(() => validatePlanDraftInput(valid({ writes: [write(0, 'docs/plan.md')] }))).not.toThrow();
    expect(() => validatePlanDraftInput(valid({ writes: [write(0, '__tests__/plan.test.ts')] }))).not.toThrow();
    expect(() => validatePlanDraftInput(valid({ writes: [write(0, 'lib/sovereign_kernel.ts')] }))).toThrow(/allowlist/);
    expect(() => validatePlanDraftInput(valid({ writes: [write(0, 'docs/../secrets/.env')] }))).toThrow(/traversal/);
  });

  it('enforces 20 writes and 10 unique files', () => {
    const twenty = Array.from({ length: 20 }, (_, index) => {
      const file = 'docs/' + Math.floor(index / 2) + '.md';
      return index % 2 === 0
        ? write(index, file, String(index))
        : { ...write(index, file, String(index)), op: 'replace' as const, expected_before_sha: 'previous_step' as const };
    });
    expect(() => validatePlanDraftInput(valid({ writes: twenty }))).not.toThrow();
    expect(() => validatePlanDraftInput(valid({
      writes: Array.from({ length: 21 }, (_, index) => write(index, 'docs/' + index + '.md', String(index))),
    }))).toThrow(/1–20 writes/);
    expect(() => validatePlanDraftInput(valid({
      writes: Array.from({ length: 11 }, (_, index) => write(index, 'docs/' + index + '.md', String(index))),
    }))).toThrow(/at most 10 unique files/);
  });

  it('requires repeated writes to derive the next blob precondition from the prior completed step', () => {
    expect(() => validatePlanDraftInput(valid({
      writes: [write(0, 'docs/a.md'), { ...write(1, 'docs/a.md'), op: 'replace', expected_before_sha: null }],
    }))).toThrow(/previous approved step/);
    expect(() => validatePlanDraftInput(valid({
      writes: [write(0, 'docs/a.md'), write(1, 'docs/a.md')],
    }))).toThrow(/previous approved step/);
    expect(() => validatePlanDraftInput(valid({
      writes: [write(0, 'docs/a.md'), { ...write(1, 'docs/a.md'), op: 'replace', expected_before_sha: 'previous_step' }],
    }))).not.toThrow();
  });

  it('rejects duplicate and case-fold-colliding paths', () => {
    expect(() => validatePlanDraftInput(valid({
      writes: [write(0, 'docs/Policy.md'), write(1, 'docs/policy.md')],
    }))).toThrow(/[Cc]ase-fold-colliding/);
  });

  it('requires exact SHA-256 content/message bindings and SHA-1 replacement preconditions', () => {
    expect(() => validatePlanDraftInput(valid({
      writes: [{ ...write(0), result_sha256: 'not-a-hash' }],
    }))).toThrow(/content and commit-message SHA-256/);
    expect(() => validatePlanDraftInput(valid({
      writes: [{ ...write(0), op: 'replace', expected_before_sha: 'bad' }],
    }))).toThrow(/expected Git blob SHA-1/);
    expect(() => validatePlanDraftInput(valid({
      writes: [{ ...write(0), op: 'replace', expected_before_sha: sha1 }],
    }))).not.toThrow();
  });

  it('requires contiguous zero-based write indices', () => {
    expect(() => validatePlanDraftInput(valid({ writes: [{ ...write(1) }] }))).toThrow(/contiguous and zero-based/);
  });
});

describe('canonical plan hashing', () => {
  it('is deterministic regardless of object key insertion order', () => {
    const left = { plan_id: 'p1', branch: 'fix/a', writes: [{ path: 'docs/a.md', op: 'create' }] };
    const right = { writes: [{ op: 'create', path: 'docs/a.md' }], branch: 'fix/a', plan_id: 'p1' };
    expect(canonicalPlanJson(left)).toBe(canonicalPlanJson(right));
    expect(planManifestHash(left)).toBe(planManifestHash(right));
    expect(planManifestHash(left)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('changes the manifest hash when any bound field changes', () => {
    const base = { plan_id: 'p1', branch: 'fix/a', writes: [write(0)] };
    const changed = { ...base, branch: 'fix/b' };
    expect(planManifestHash(base)).not.toBe(planManifestHash(changed));
  });
});
