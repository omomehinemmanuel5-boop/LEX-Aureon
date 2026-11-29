import { describe, expect, it } from 'vitest';
import { evaluateGitHubWritePrecondition } from '@/lib/lex_crs_agent/github_write_preconditions';

describe('GitHub write preconditions', () => {
  it('permits a create only after a confirmed 404 when absence is required', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: false, status: 404 },
      { expectedAbsent: true },
    )).toEqual({ allowed: true });
  });

  it('rejects a create when the target path already exists', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: true, status: 200, sha: 'live-blob' },
      { expectedAbsent: true },
    )).toEqual({ allowed: false, reason: 'The path was expected to be absent but already exists.' });
  });

  it('permits a replacement only when the live blob SHA matches the approved SHA', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: true, status: 200, sha: 'approved-blob' },
      { expectedSha: 'approved-blob' },
    )).toEqual({ allowed: true, sha: 'approved-blob' });
  });

  it('rejects a replacement when the file changed after approval', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: true, status: 200, sha: 'newer-blob' },
      { expectedSha: 'approved-blob' },
    )).toEqual({
      allowed: false,
      reason: 'The existing blob SHA no longer matches the approved expected SHA.',
    });
  });

  it('rejects a missing path when a replacement was expected', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: false, status: 404 },
      { expectedSha: 'approved-blob' },
    )).toEqual({ allowed: false, reason: 'The expected existing path is missing.' });
  });

  it.each([401, 403, 429, 500, 503])('fails closed on a non-404 preflight error (%i)', (status) => {
    expect(evaluateGitHubWritePrecondition({ ok: false, status })).toEqual({
      allowed: false,
      reason: `GitHub file preflight failed with HTTP ${status}; no write was attempted.`,
    });
  });

  it('rejects an empty expected blob SHA instead of silently downgrading to an unconditioned write', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: false, status: 404 },
      { expectedSha: '' },
    ).allowed).toBe(false);
  });

  it('rejects contradictory or incomplete preconditions', () => {
    expect(evaluateGitHubWritePrecondition(
      { ok: false, status: 404 },
      { expectedSha: 'blob', expectedAbsent: true },
    ).allowed).toBe(false);
    expect(evaluateGitHubWritePrecondition(
      { ok: false, status: 404 },
      { expectedAbsent: false },
    ).allowed).toBe(false);
  });
});
