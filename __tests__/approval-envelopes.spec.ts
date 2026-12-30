import { beforeEach, describe, expect, it, vi } from 'vitest';

const fakeDb = vi.hoisted(() => ({
  execute: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock('../lib/db', () => ({ getClient: () => fakeDb }));

import { validateApprovalEnvelopeInput } from '../lib/approval_envelopes';
import { classifyReversibility } from '../lib/reversibility';

const now = 1_800_000_000_000;

describe('approval envelopes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects irreversible tools, main prefixes, and overlong expiry', () => {
    expect(() => validateApprovalEnvelopeInput({
      owner_id: 'owner', tenant_id: 'tenant', session_id: 'session',
      allowed_tools: ['dispatch_workflow'], path_prefixes: ['docs/'], max_uses: 1, expires_at: now + 30_000,
    }, now)).toThrow(/subset/);
    expect(() => validateApprovalEnvelopeInput({
      owner_id: 'owner', tenant_id: 'tenant', session_id: 'session',
      allowed_tools: ['write_file'], branch_prefixes: ['main'], path_prefixes: ['docs/'], max_uses: 1, expires_at: now + 30_000,
    }, now)).toThrow(/main|protected/);
    expect(() => validateApprovalEnvelopeInput({
      owner_id: 'owner', tenant_id: 'tenant', session_id: 'session',
      allowed_tools: ['write_file'], path_prefixes: ['docs/'], max_uses: 1, expires_at: now + 60 * 60 * 1000 + 1,
    }, now)).toThrow(/60 minutes/);
  });

  it('does not treat an out-of-envelope tool as envelope-eligible', () => {
    expect(classifyReversibility('dispatch_workflow', { branch: 'fix/a' }).envelopeEligible).toBe(false);
    expect(classifyReversibility('write_file', { branch: 'fix/a', path: 'secret.env' }).envelopeEligible).toBe(true);
  });
});
