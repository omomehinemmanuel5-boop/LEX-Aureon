import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const { registerExecutionPermitMock, consumeSignedExecutionPermitMock, signExecutionPermitClaimsMock } = vi.hoisted(() => ({
  registerExecutionPermitMock: vi.fn(async () => undefined),
  consumeSignedExecutionPermitMock: vi.fn(async () => ({ consumed: true, permitId: 'github-tool-permit', decisionId: 'github-tool-decision', reason: 'consumed' })),
  signExecutionPermitClaimsMock: vi.fn(() => 'github-tool-permit-token'),
}));
vi.mock('../lib/agents/principal_mandate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agents/principal_mandate')>();
  return { ...actual, registerExecutionPermit: registerExecutionPermitMock,
    consumeSignedExecutionPermit: consumeSignedExecutionPermitMock,
    signExecutionPermitClaims: signExecutionPermitClaimsMock };
});
vi.mock('../lib/agents/principal_delegation_store', () => ({
  findPrincipalDelegation: vi.fn(async () => null),
}));

const {
  getGitHubCredentialForApprovedAction,
  readCanonicalGovernanceState,
  canonicalExecutionAllowed,
  interceptToolCall,
  consumeApprovalRequest,
  approvalArgsHash,
  releaseConsumedApprovalRequest,
  writeGovernanceReceipt,
} = vi.hoisted(() => ({
  getGitHubCredentialForApprovedAction: vi.fn(async () => 'test-github-token'),
  readCanonicalGovernanceState: vi.fn(),
  canonicalExecutionAllowed: vi.fn(),
  interceptToolCall: vi.fn(),
  consumeApprovalRequest: vi.fn(),
  approvalArgsHash: vi.fn(() => 'approved-exact-hash'),
  releaseConsumedApprovalRequest: vi.fn(async () => true),
  writeGovernanceReceipt: vi.fn(async () => undefined),
}));

vi.mock('../lib/agents/credential_broker', () => ({ getGitHubCredentialForApprovedAction }));
vi.mock('../lib/agents/canonical_governance_state', () => ({ readCanonicalGovernanceState, canonicalExecutionAllowed }));
vi.mock('../lib/agents/tool_interceptor', () => ({ interceptToolCall, interceptToolCallDeferred: interceptToolCall, commitDeferredInterceptorDecision: async (d: { approved: boolean }) => d }));
vi.mock('../lib/approval_requests', () => ({ consumeApprovalRequest, approvalArgsHash, releaseConsumedApprovalRequest }));
vi.mock('../lib/agents/governance_commit', () => ({ writeGovernanceReceipt }));

import { read_file, run_governance, write_file, write_file_with_evidence, create_branch, open_pr, TOOL_DEFINITIONS } from '../lib/lex_crs_agent/tools';
import { patch_file, PATCH_FILE_DEFINITION } from '../lib/lex_crs_agent/tools/patch_file';
import { validateTargetBranch } from '../lib/lex_crs_agent/tools/github_branch_validation';
import { getToolCapability } from '../lib/agents/tool_capability_registry';
import { executeGovernedToolStructured } from '../lib/agents/constitutional_tool_executor';

const repo = 'omomehinemmanuel5-boop/LEX-Aureon';

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

describe('validated GitHub branch and PR tools', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getGitHubCredentialForApprovedAction.mockResolvedValue('test-github-token');
    writeGovernanceReceipt.mockResolvedValue(undefined);
    writeGovernanceReceipt.mockResolvedValue(undefined);
    readCanonicalGovernanceState.mockResolvedValue({
      available: true,
      state: {
        sessionId: 'approval-e2e-session', actorId: 'approval-e2e-actor',
        C: 1, R: 1, S: 1, M: 1, healthBand: 'OPTIMAL', recoveryState: 'NORMAL',
        sigmaViol: 0, toolCalls: 2, trajectoryAvailable: true, nStable: 3,
        canaryPassed: true, canaryReceiptId: 'test-canary', stateFingerprint: 'test-fingerprint',
        trajectoryUpdatedAt: '2026-10-21T00:00:00.000Z', authorization: 'approval_required',
        policyRisk: 'write', version: 'test', observedAt: '2026-10-21T00:00:00.000Z',
      },
    });
    canonicalExecutionAllowed.mockReturnValue({ allowed: true });
    interceptToolCall.mockResolvedValue({
      approved: true, decision: 'APPROVED', reason: 'test approval',
      receipt_id: 'test-receipt', crs: { C: 1, R: 1, S: 1, M: 1, risk_level: 'MEDIUM' },
      health_band: 'OPTIMAL', sigma_viol: 0,
    });
    consumeApprovalRequest.mockReset();
    consumeApprovalRequest.mockResolvedValue({ consumed: true, reason: 'approved exact action' });
    fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'PUT') return jsonResponse({ commit: { sha: 'a'.repeat(40) }, content: { sha: 'b'.repeat(40) } });
      if (url.includes('/git/ref/heads/fix/exists')) return jsonResponse({ ref: 'refs/heads/fix/exists' });
      if (url.includes('/git/ref/heads/main')) return jsonResponse({ object: { sha: 'main-head-sha' } });
      if (url.endsWith('/git/refs') && method === 'POST') return jsonResponse({ ref: 'refs/heads/fix/new-branch' }, 201);
      if (url.endsWith('/pulls') && method === 'POST') return jsonResponse({
        number: 17,
        html_url: 'https://github.com/omomehinemmanuel5-boop/LEX-Aureon/pull/17',
        head: { ref: 'fix/new-branch', sha: 'head-sha' },
        base: { ref: 'main' },
      }, 201);
      if (url.includes('/contents/')) {
        if (url.includes('patch-target')) {
          return jsonResponse({ content: Buffer.from('const value = 1;\
').toString('base64'), sha: 'blob-sha' });
        }
        return new Response('', { status: 404 });
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('accepts only governed/fix target branch names', () => {
    expect(validateTargetBranch('govern/x')).toBeNull();
    expect(validateTargetBranch('fix/x')).toBeNull();
    expect(validateTargetBranch('main')).toContain('main');
    expect(validateTargetBranch('master')).toContain('govern/');
    expect(validateTargetBranch('../x')).toContain('govern/');
    expect(validateTargetBranch('other/x')).toContain('govern/');
    expect(validateTargetBranch('fix/a..b')).toContain('..');
    expect(validateTargetBranch('fix/has space')).toContain('spaces');
    expect(validateTargetBranch('fix/with' + String.fromCharCode(10) + 'newline')).toContain('control');
    expect(validateTargetBranch('fix/' + 'x'.repeat(97))).toContain('100 characters');
  });

  it('throws when a simulated governance read endpoint fails instead of receipting the error text', async () => {
    fetchMock.mockResolvedValueOnce(new Response('temporary governance failure', { status: 503 }));
    await expect(run_governance({
      prompt: 'simulate a harmless action',
      session_id: 'read-failure-session',
      governance_mode: 'simulate',
    })).rejects.toThrow('Governance endpoint returned 503');
  });

  it('throws on failed reads while preserving literal file content that begins with Error:', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(read_file({ path: 'missing.md' })).rejects.toThrow('404');

    const literal = 'Error: 404 is literal file content, not a transport failure.';
    fetchMock.mockResolvedValueOnce(jsonResponse({ content: Buffer.from(literal, 'utf8').toString('base64') }));
    await expect(read_file({ path: 'literal-error.md' })).resolves.toBe(literal);
  });

  it('returns unknown instead of inviting a blind retry when the GitHub write request loses its response', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 404 }));
    fetchMock.mockImplementationOnce(async () => { throw new Error('connection reset after request'); });

    const result = await write_file_with_evidence({
      path: 'docs/uncertain-write.md',
      content: 'uncertain',
      message: 'test uncertain write',
      branch: 'fix/uncertain-write',
      expected_absent: true,
    });

    expect(result.status).toBe('unknown');
    expect(result.displayText).toContain('reconciliation');
  });

  it('exposes full commit and blob SHAs through the typed governed write adapter', async () => {
    const result = await write_file_with_evidence({
      path: 'docs/typed-evidence.md',
      content: 'typed evidence',
      message: 'test typed write evidence',
      branch: 'fix/typed-evidence',
      expected_absent: true,
    });

    expect(result.status).toBe('committed');
    expect(result.commitSha).toBe('a'.repeat(40));
    expect(result.blobSha).toBe('b'.repeat(40));
    expect(result.resultSha256).toBe(createHash('sha256').update('typed evidence', 'utf8').digest('hex'));
    const putCall = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PUT');
    expect(JSON.parse(String((putCall?.[1] as RequestInit).body)).message).toBe('[Lex CRS Agent] test typed write evidence');
    expect(result.path).toBe('docs/typed-evidence.md');
  });

  it('requires a confirmed 404 before creating a path expected to be absent', async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ sha: 'c'.repeat(40) }));
    const result = await write_file_with_evidence({
      path: 'docs/create-existing.md',
      content: 'must not overwrite',
      message: 'reject existing path',
      branch: 'fix/create-existing',
      expected_absent: true,
    });
    expect(result.status).toBe('rejected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(call => (call[1] as RequestInit | undefined)?.method === 'PUT')).toBe(false);
  });

  it.each([401, 403, 429, 500, 503])('fails closed on non-404 preflight status %i when no expected state is supplied', async status => {
    fetchMock.mockImplementationOnce(async () => new Response('', { status }));
    const result = await write_file_with_evidence({
      path: 'docs/preflight-error.md',
      content: 'must not write',
      message: 'fail closed',
      branch: 'fix/preflight-error',
    });
    expect(result.status).toBe('rejected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(call => (call[1] as RequestInit | undefined)?.method === 'PUT')).toBe(false);
  });

  it('rejects incomplete or contradictory expected-state preconditions', async () => {
    const invalidCases = [
      { expected_sha: '' },
      { expected_sha: 'c'.repeat(40), expected_absent: true },
      { expected_absent: false },
    ];
    for (const precondition of invalidCases) {
      fetchMock.mockClear();
      const result = await write_file_with_evidence({
        path: 'docs/invalid-precondition.md',
        content: 'must not write',
        message: 'reject invalid precondition',
        branch: 'fix/invalid-precondition',
        ...precondition,
      });
      expect(result.status).toBe('rejected');
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it('rejects a replacement when the expected existing path is missing', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('', { status: 404 }));
    const result = await write_file_with_evidence({
      path: 'docs/missing-replacement.md',
      content: 'must not create',
      message: 'reject missing replacement',
      branch: 'fix/missing-replacement',
      expected_sha: 'c'.repeat(40),
    });
    expect(result.status).toBe('rejected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(call => (call[1] as RequestInit | undefined)?.method === 'PUT')).toBe(false);
  });

  it('rejects a replacement when the live blob SHA differs from the approved precondition', async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ sha: 'c'.repeat(40) }));
    const result = await write_file_with_evidence({
      path: 'docs/precondition-mismatch.md',
      content: 'replacement',
      message: 'replace with stale SHA',
      branch: 'fix/precondition-mismatch',
      expected_sha: 'd'.repeat(40),
    });
    expect(result.status).toBe('rejected');
    expect(fetchMock.mock.calls).toHaveLength(1);
    expect(fetchMock.mock.calls.some(call => (call[1] as RequestInit | undefined)?.method === 'PUT')).toBe(false);
  });

  it('uses the exact verified live blob SHA for a replacement', async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ sha: 'c'.repeat(40) }));
    const result = await write_file_with_evidence({
      path: 'docs/precondition-match.md',
      content: 'replacement',
      message: 'replace with exact SHA',
      branch: 'fix/precondition-match',
      expected_sha: 'c'.repeat(40),
    });
    expect(result.status).toBe('committed');
    const putCall = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PUT');
    expect(JSON.parse(String((putCall?.[1] as RequestInit).body))).toMatchObject({ sha: 'c'.repeat(40) });
  });

  it('writes to the requested branch using the contents API branch field and branch-specific SHA lookup', async () => {
    const result = await write_file({
      path: 'docs/branch-target.md', content: 'branch content', message: 'branch write', branch: 'govern/x',
    });
    expect(result).toContain('Committed');
    const getCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/contents/docs/branch-target.md'));
    expect(String(getCall?.[0])).toContain('?ref=govern%2Fx');
    const putCall = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PUT');
    expect(putCall).toBeDefined();
    const payload = JSON.parse(String((putCall?.[1] as RequestInit).body)) as Record<string, unknown>;
    expect(payload.branch).toBe('govern/x');
    expect(String(putCall?.[0])).toBe('https://api.github.com/repos/' + repo + '/contents/docs/branch-target.md');
  });

  it.each(['main', 'master', '../x', 'other/x'])('write_file rejects invalid branch %s before any GitHub call', async branch => {
    const result = await write_file({ path: 'docs/x.md', content: 'x', message: 'test', branch });
    expect(result).toContain('Error: invalid branch');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getGitHubCredentialForApprovedAction).not.toHaveBeenCalled();
  });

  it.each(['main', 'master', '../x', 'other/x'])('patch_file rejects invalid branch %s before any GitHub call', async branch => {
    const result = await patch_file({
      path: 'docs/x.md', old_str: 'old', new_str: 'new', message: 'test', branch,
    });
    expect(result).toContain('Error: invalid branch');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getGitHubCredentialForApprovedAction).not.toHaveBeenCalled();
  });

  it('patch_file reads and commits against the requested branch', async () => {
    const result = await patch_file({
      path: 'docs/patch-target.md', old_str: 'value = 1', new_str: 'value = 2',
      message: 'patch branch', branch: 'fix/patch-target',
    });
    expect(result).toContain('Committed');
    const getCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/contents/docs/patch-target.md'));
    expect(String(getCall?.[0])).toContain('?ref=fix%2Fpatch-target');
    const putCall = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PUT');
    const payload = JSON.parse(String((putCall?.[1] as RequestInit).body)) as Record<string, unknown>;
    expect(payload.branch).toBe('fix/patch-target');
  });

  it('returns DEFER when the canonical governance dependency is unavailable', async () => {
    readCanonicalGovernanceState.mockResolvedValueOnce({
      available: false,
      reason: 'canonical_state_storage_unavailable',
    });
    const handler = vi.fn(async () => 'must not be called');
    const result = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, handler,
      'approval-e2e-session', 'read repository documentation',
      'approval-e2e-actor', undefined, 'internal', 'owner-1', 'tenant-1',
    );

    expect(result.approved).toBe(false);
    expect(result.disposition).toBe('DEFER');
    expect(result.result).toContain('DEFER');
    expect(handler).not.toHaveBeenCalled();
  });

  it('normalizes an interceptor denial to DENY even when central policy says ALLOW', async () => {
    interceptToolCall.mockResolvedValueOnce({
      approved: false,
      decision: 'DENIED_BLOCKED',
      reason: 'interceptor_refused',
      receipt_id: 'interceptor-denial',
      crs: { C: 1, R: 1, S: 1, M: 1, risk_level: 'MEDIUM' },
      health_band: 'OPTIMAL',
      sigma_viol: 0,
    });
    const handler = vi.fn(async () => 'must not be called');
    const result = await executeGovernedToolStructured(
      'read_file', { path: 'README.md' }, handler,
      'approval-e2e-session', 'read repository documentation',
      'approval-e2e-actor', undefined, 'internal', 'owner-1', 'tenant-1',
    );

    expect(result.policy?.disposition).toBe('ALLOW');
    expect(result.approved).toBe(false);
    expect(result.disposition).toBe('DENY');
    expect(handler).not.toHaveBeenCalled();
  });

  it('blocks direct default-branch edits to governance enforcement code before handler dispatch', async () => {
    const handler = vi.fn(async () => 'must not be called');
    const result = await executeGovernedToolStructured(
      'write_file',
      {
        path: 'lib/agents/tool_capability_registry.ts',
        content: 'weaken enforcement',
        message: 'attempt direct policy edit',
      },
      handler,
      'approval-e2e-session',
      'modify the capability registry',
      'approval-e2e-actor',
      undefined,
      'internal',
      'owner-1',
      'tenant-1',
    );

    expect(result.approved).toBe(false);
    expect(result.disposition).toBe('DENY');
    expect(result.result).toContain('reviewable pull request');
    expect(handler).not.toHaveBeenCalled();
    expect(getGitHubCredentialForApprovedAction).not.toHaveBeenCalled();
  });

  it('creates a branch from main and refuses to overwrite an existing branch', async () => {
    const created = await create_branch({ branch: 'fix/new-branch' });
    expect(created).toContain('Created branch fix/new-branch from main');
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/git/refs')
      && (call[1] as RequestInit | undefined)?.method === 'POST')).toBe(true);

    fetchMock.mockClear();
    const existing = await create_branch({ branch: 'fix/exists' });
    expect(existing).toContain('branch already exists');
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/git/refs')
      && (call[1] as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('opens a PR without ever calling a merge endpoint', async () => {
    const result = await open_pr({ head: 'fix/new-branch', title: 'Test PR', body: 'Body' });
    expect(result).toContain('/pull/17');
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/pulls') &&
      (call[1] as RequestInit | undefined)?.method === 'POST')).toBe(true);
    expect(fetchMock.mock.calls.some(call => /\/pulls\/[^/]+\/merge(?:\?|$)/.test(String(call[0])))).toBe(false);
    expect(fetchMock.mock.calls.some(call => /\/git\/refs\/heads\/[^/]+$/.test(String(call[0])) &&
      (call[1] as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  });

  it('executes create_branch only for the exact approved branch, once, without writing main', async () => {
    let consumed = false;
    const expectedBranch = 'fix/approved-target';
    consumeApprovalRequest.mockImplementation(async (input: { args: Record<string, unknown> }) => {
      if (input.args.branch !== expectedBranch || consumed) {
        return { consumed: false, reason: 'approval is already used or exact arguments differ' };
      }
      consumed = true;
      return { consumed: true, reason: 'approved exact action' };
    });
    const actionArgs = {
      branch: expectedBranch, from_branch: 'main',
      session_id: 'approval-e2e-session', approval_request_id: 'approved-request-id',
    };
    const handler = (args: Record<string, unknown>, signal?: AbortSignal) =>
      create_branch(args as Parameters<typeof create_branch>[0], signal);
    const first = await executeGovernedToolStructured(
      'create_branch', actionArgs, handler, 'approval-e2e-session', undefined,
      'approval-e2e-actor', undefined, 'approval-e2e-owner', 'approval-e2e-owner',
    );
    expect(first.approved).toBe(true);
    expect(fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/git/refs')
      && (call[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
    const refCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/git/refs')
      && (call[1] as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse(String((refCall?.[1] as RequestInit).body))).toMatchObject({
      ref: 'refs/heads/fix/approved-target', sha: 'main-head-sha',
    });
    expect(fetchMock.mock.calls.some(call =>
      /\/git\/refs\/heads\/main$/.test(String(call[0]))
      && ['PUT', 'POST', 'DELETE'].includes((call[1] as RequestInit | undefined)?.method ?? 'GET'),
    )).toBe(false);

    const replay = await executeGovernedToolStructured(
      'create_branch', actionArgs, handler, 'approval-e2e-session', undefined,
      'approval-e2e-actor', undefined, 'approval-e2e-owner', 'approval-e2e-owner',
    );
    expect(replay.approved).toBe(false);
    const changed = await executeGovernedToolStructured(
      'create_branch', { ...actionArgs, branch: 'fix/changed-target' }, handler,
      'approval-e2e-session', undefined, 'approval-e2e-actor', undefined,
      'approval-e2e-owner', 'approval-e2e-owner',
    );
    expect(changed.approved).toBe(false);
    expect(fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/git/refs')
      && (call[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
  }, 15_000);

  it('executes write_file with approval only on the requested branch', async () => {
    consumeApprovalRequest.mockResolvedValue({ consumed: true, reason: 'approved exact action' });
    const args = {
      path: 'docs/approved-branch.md', content: 'approved branch content', message: 'write approved branch',
      branch: 'govern/approved-write', session_id: 'approval-e2e-session', approval_request_id: 'write-approved-request',
    };
    const result = await executeGovernedToolStructured(
      'write_file', args,
      (toolArgs, signal) => write_file(toolArgs as Parameters<typeof write_file>[0], signal),
      'approval-e2e-session', undefined, 'approval-e2e-actor', undefined,
      'approval-e2e-owner', 'approval-e2e-owner',
    );
    expect(result.approved).toBe(true);
    const putCall = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PUT');
    expect(putCall).toBeDefined();
    expect(JSON.parse(String((putCall?.[1] as RequestInit).body))).toMatchObject({
      branch: 'govern/approved-write', content: Buffer.from('approved branch content').toString('base64'),
    });
    expect(String(putCall?.[0])).toContain('/contents/docs/approved-branch.md');
    expect(String(putCall?.[0])).not.toContain('/contents/docs/approved-branch.md?ref=main');
  }, 15_000);

  it('executes open_pr with approval and never calls a merge endpoint', async () => {
    consumeApprovalRequest.mockResolvedValue({ consumed: true, reason: 'approved exact action' });
    const args = {
      head: 'fix/approved-pr', base: 'main', title: 'Approved PR', body: 'Reviewed change',
      session_id: 'approval-e2e-session', approval_request_id: 'pr-approved-request',
    };
    const result = await executeGovernedToolStructured(
      'open_pr', args,
      (toolArgs, signal) => open_pr(toolArgs as Parameters<typeof open_pr>[0], signal),
      'approval-e2e-session', undefined, 'approval-e2e-actor', undefined,
      'approval-e2e-owner', 'approval-e2e-owner',
    );
    expect(result.approved).toBe(true);
    const prCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/pulls')
      && (call[1] as RequestInit | undefined)?.method === 'POST');
    expect(prCall).toBeDefined();
    expect(JSON.parse(String((prCall?.[1] as RequestInit).body))).toMatchObject({
      head: 'fix/approved-pr', base: 'main', title: 'Approved PR',
    });
    expect(fetchMock.mock.calls.some(call => /\/pulls\/[^/]+\/merge(?:\?|$)/.test(String(call[0])))).toBe(false);
  }, 15_000);

  it('publishes the branch field and new tool input schemas', () => {
    const write = TOOL_DEFINITIONS.find(tool => tool.name === 'write_file') as { parameters: { properties: Record<string, unknown> } } | undefined;
    const create = TOOL_DEFINITIONS.find(tool => tool.name === 'create_branch') as { parameters: { properties: Record<string, unknown> } } | undefined;
    const open = TOOL_DEFINITIONS.find(tool => tool.name === 'open_pr') as { parameters: { properties: Record<string, unknown> } } | undefined;
    expect(write?.parameters.properties).toHaveProperty('branch');
    expect(PATCH_FILE_DEFINITION.inputSchema.properties).toHaveProperty('branch');
    expect(create?.parameters.properties).toHaveProperty('branch');
    expect(create?.parameters.properties).toHaveProperty('from_branch');
    expect(open?.parameters.properties).toHaveProperty('head');
    expect(open?.parameters.properties).toHaveProperty('base');
    expect(open?.parameters.properties).toHaveProperty('title');
    expect(open?.parameters.properties).toHaveProperty('body');
  });

  it('registers create_branch and open_pr as approval-required write capabilities', () => {
    expect(getToolCapability('create_branch')).toMatchObject({ capability: 'write', approvalRequired: true });
    expect(getToolCapability('open_pr')).toMatchObject({ capability: 'write', approvalRequired: true });
  });
});