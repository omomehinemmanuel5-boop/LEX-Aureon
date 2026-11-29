export interface GitHubWritePrecondition {
  expectedSha?: string;
  expectedAbsent?: boolean;
}

export type GitHubWritePreconditionResult =
  | { allowed: true; sha?: string }
  | { allowed: false; reason: string };

/**
 * Evaluate the live GitHub Contents API read immediately before a write.
 * A missing path is accepted only for an unconditioned create or an explicit
 * expectedAbsent create. Every non-404 read failure is fail-closed.
 */
export function evaluateGitHubWritePrecondition(
  response: { ok: boolean; status: number; sha?: string },
  expected: GitHubWritePrecondition = {},
): GitHubWritePreconditionResult {
  if (expected.expectedSha !== undefined && expected.expectedSha.length === 0) {
    return { allowed: false, reason: 'The expected blob SHA cannot be empty.' };
  }
  if (expected.expectedSha !== undefined && expected.expectedAbsent === true) {
    return { allowed: false, reason: 'Conflicting write preconditions.' };
  }
  if (expected.expectedAbsent === false && !expected.expectedSha) {
    return { allowed: false, reason: 'An expected SHA is required when the path must already exist.' };
  }

  if (response.ok) {
    if (!response.sha) return { allowed: false, reason: 'GitHub returned an existing file without a blob SHA.' };
    if (expected.expectedAbsent === true) {
      return { allowed: false, reason: 'The path was expected to be absent but already exists.' };
    }
    if (expected.expectedSha !== undefined && response.sha !== expected.expectedSha) {
      return { allowed: false, reason: 'The existing blob SHA no longer matches the approved expected SHA.' };
    }
    return { allowed: true, sha: response.sha };
  }

  if (response.status !== 404) {
    return { allowed: false, reason: `GitHub file preflight failed with HTTP ${response.status}; no write was attempted.` };
  }
  if (expected.expectedSha !== undefined || expected.expectedAbsent === false) {
    return { allowed: false, reason: 'The expected existing path is missing.' };
  }
  return { allowed: true };
}
