import { describe, expect, it } from 'vitest';
import { validatePrincipalDelegationInput } from '@/lib/agents/principal_delegation_store';

const base = {
  principalId: 'api_key:owner-1',
  ownerId: 'owner-1',
  tenantId: 'tenant-1',
  capability: 'email',
  operation: 'send_email',
  objective: 'Send routine supplier updates to the explicitly named supplier.',
  allowedFields: ['recipient', 'payload'],
  allowedRecipients: ['supplier@example.com'],
  expiresAt: 10_000,
};

describe('standing principal delegation scope validation', () => {
  it('accepts an exact recipient and operation scope', () => {
    const result = validatePrincipalDelegationInput(base, 1_000);
    expect(result.allowedRecipients).toEqual(['supplier@example.com']);
    expect(result.expiresAt).toBe(10_000);
  });

  it('rejects capability classes whose consequential effect fields are not modeled', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, capability: 'identity',
      allowedRecipients: undefined, allowedFields: ['payload'],
    }, 1_000)).toThrow(/not eligible for standing delegation/);
    expect(() => validatePrincipalDelegationInput({
      ...base, capability: 'execute',
      allowedRecipients: undefined, allowedFields: ['payload'],
    }, 1_000)).toThrow(/not eligible for standing delegation/);
  });

  it('rejects broad delegations without an explicit effect bound', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, allowedRecipients: undefined, allowedFields: ['payload'],
    }, 1_000)).toThrow(/Email and messaging delegations require explicit allowedRecipients/);
  });

  it('rejects recipient scopes without the recipient field permission', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, allowedFields: ['payload'],
    }, 1_000)).toThrow(/Recipient scope requires the recipient field/);
  });

  it('requires explicit allowed recipients and field permission for Reply-To changes', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, allowReplyToChanges: true,
    }, 1_000)).toThrow(/Reply-To delegation requires explicit allowedReplyToAddresses and the reply_to field/);
    expect(validatePrincipalDelegationInput({
      ...base, allowReplyToChanges: true,
      allowedRecipients: ['supplier@example.com'],
      allowedReplyToAddresses: ['accounts@example.com'],
      allowedFields: ['recipient', 'reply_to', 'payload'],
    }, 1_000).allowedFields).toContain('reply_to');
  });


  it('rejects wildcard recipients, destinations, accounts, and paths', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, allowedRecipients: ['*@example.com'],
    }, 1_000)).toThrow(/cannot contain wildcard values/);
    expect(() => validatePrincipalDelegationInput({
      ...base, allowedRecipients: undefined, allowedDestinations: ['https://*.example.com'],
      allowedFields: ['destination', 'payload'],
    }, 1_000)).toThrow(/cannot contain wildcard values/);
  });

  it('rejects unsafe or traversing resource paths', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, capability: 'write', operation: 'write_file', allowedRecipients: undefined,
      allowedFields: ['resource_path', 'payload'], allowedResourcePaths: ['docs/../secrets.env'],
    }, 1_000)).toThrow(/safe relative paths/);
  });

  it('requires explicit account and amount bounds for financial delegations', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, capability: 'financial', allowedRecipients: undefined,
      maxAmount: 500, currency: 'NGN', allowedFields: ['amount', 'currency', 'account_id'],
    }, 1_000)).toThrow(/explicit allowedAccountIds/);
    expect(() => validatePrincipalDelegationInput({
      ...base, capability: 'financial', allowedRecipients: undefined,
      allowedAccountIds: ['account-1'], maxAmount: 500, currency: 'NGN',
      allowedFields: ['payload', 'account_id'],
    }, 1_000)).toThrow(/Financial scope requires both amount and currency fields/);
  });

  it('rejects delegations with an expiry beyond 90 days', () => {
    expect(() => validatePrincipalDelegationInput({
      ...base, expiresAt: 1_000 + 91 * 24 * 60 * 60 * 1000,
    }, 1_000)).toThrow(/no more than 90 days ahead/);
  });
});
