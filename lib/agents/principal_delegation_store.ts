import crypto from 'crypto';
import { getClient } from '../db';
import type { DelegationRecord, EffectEnvelope } from './principal_mandate';

export interface PrincipalDelegationInput {
  principalId: string;
  ownerId: string;
  tenantId: string;
  capability: string;
  operation: string;
  objective: string;
  allowedFields: string[];
  allowedRecipients?: string[];
  allowedReplyToAddresses?: string[];
  allowedDestinations?: string[];
  allowedResourcePaths?: string[];
  allowedAccountIds?: string[];
  allowReplyToChanges?: boolean;
  maxAmount?: number;
  currency?: string;
  expiresAt: number;
}

export interface StoredPrincipalDelegation extends DelegationRecord {
  createdAt: number;
  revokedAt?: number;
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(name + ' must be an array of non-empty strings.');
  }
  return [...new Set(value.map(item => (item as string).trim()))];
}

function parseStrings(value: unknown): string[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

export async function ensurePrincipalDelegationSchema(): Promise<void> {
  const db = getClient();
  await db.execute(`CREATE TABLE IF NOT EXISTS principal_delegations (
    delegation_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    operation TEXT NOT NULL,
    objective TEXT NOT NULL DEFAULT '',
    allowed_fields TEXT NOT NULL,
    allowed_recipients TEXT NOT NULL,
    allowed_reply_to_addresses TEXT NOT NULL DEFAULT '[]',
    allowed_destinations TEXT NOT NULL,
    allowed_resource_paths TEXT NOT NULL,
    allowed_account_ids TEXT NOT NULL,
    allow_reply_to_changes INTEGER NOT NULL DEFAULT 0,
    max_amount REAL,
    currency TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`);
  try { await db.execute("ALTER TABLE principal_delegations ADD COLUMN objective TEXT NOT NULL DEFAULT ''"); } catch { /* column already exists */ }
  try { await db.execute("ALTER TABLE principal_delegations ADD COLUMN allowed_resource_paths TEXT NOT NULL DEFAULT '[]'"); } catch { /* column already exists */ }
  try { await db.execute("ALTER TABLE principal_delegations ADD COLUMN allowed_reply_to_addresses TEXT NOT NULL DEFAULT '[]'"); } catch { /* column already exists */ }
  await db.execute('CREATE INDEX IF NOT EXISTS idx_principal_delegations_scope ON principal_delegations(owner_id, tenant_id, principal_id, capability, operation, expires_at)');
}

export function validatePrincipalDelegationInput(input: PrincipalDelegationInput, now = Date.now()) {
  if (!input || !input.principalId?.trim() || !input.ownerId?.trim() || !input.tenantId?.trim()) {
    throw new Error('principalId, ownerId, and tenantId are required.');
  }
  if (!/^[a-z][a-z0-9_.:-]{1,95}$/i.test(input.capability)) throw new Error('capability is invalid.');
  const operation = input.operation.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_.:-]{1,127}$/i.test(operation)) throw new Error('operation is invalid.');
  const objective = typeof input.objective === 'string' ? input.objective.trim().replace(/\s+/g, ' ') : '';
  if (objective.length < 12 || objective.length > 500) throw new Error('objective must be a principal-defined purpose between 12 and 500 characters.');
  const allowedFields = strings(input.allowedFields, 'allowedFields');
  const supportedFields = new Set(['recipient', 'reply_to', 'destination', 'resource_path', 'account_id', 'amount', 'currency', 'payload']);
  if (allowedFields.some(field => !supportedFields.has(field))) throw new Error('allowedFields contains an unsupported effect field.');
  const allowedRecipients = input.allowedRecipients === undefined ? [] : strings(input.allowedRecipients, 'allowedRecipients');
  const allowedReplyToAddresses = input.allowedReplyToAddresses === undefined ? [] : strings(input.allowedReplyToAddresses, 'allowedReplyToAddresses');
  const allowedDestinations = input.allowedDestinations === undefined ? [] : strings(input.allowedDestinations, 'allowedDestinations');
  const allowedResourcePaths = input.allowedResourcePaths === undefined ? [] : strings(input.allowedResourcePaths, 'allowedResourcePaths');
  if (allowedResourcePaths.some(path => path.startsWith('/') || path.includes(String.fromCharCode(92)) || path.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('allowedResourcePaths must contain safe relative paths without traversal.');
  }
  const allowedAccountIds = input.allowedAccountIds === undefined ? [] : strings(input.allowedAccountIds, 'allowedAccountIds');
  for (const [name, values] of [
    ['allowedRecipients', allowedRecipients],
    ['allowedReplyToAddresses', allowedReplyToAddresses],
    ['allowedDestinations', allowedDestinations],
    ['allowedResourcePaths', allowedResourcePaths],
    ['allowedAccountIds', allowedAccountIds],
  ] as Array<[string, string[]]>) {
    if (values.some(value => value.includes('*'))) throw new Error(name + ' cannot contain wildcard values.');
  }
  const capability = input.capability.trim().toLowerCase();
  const delegableCapabilities = new Set(['email', 'messaging', 'publish', 'deploy', 'write', 'financial', 'external']);
  if (!delegableCapabilities.has(capability)) {
    throw new Error('Capability is not eligible for standing delegation because its effect fields are not explicitly modeled.');
  }
  if (['email', 'messaging'].includes(capability) && !allowedRecipients.length) {
    throw new Error('Email and messaging delegations require explicit allowedRecipients.');
  }
  if (capability === 'email' && allowedRecipients.some(value => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
    throw new Error('Email delegations require exact email addresses, not contact aliases.');
  }
  if (capability === 'email' && allowedReplyToAddresses.some(value => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
    throw new Error('Email Reply-To delegations require exact email addresses.');
  }
  if (['publish', 'deploy'].includes(capability) && !allowedDestinations.length) {
    throw new Error('Publish and deploy delegations require explicit allowedDestinations.');
  }
  if (capability === 'write' && !allowedResourcePaths.length) {
    throw new Error('Write delegations require explicit allowedResourcePaths.');
  }
  if (capability === 'financial' && (input.maxAmount === undefined || !allowedAccountIds.length)) {
    throw new Error('Financial delegations require a maximum amount, currency, and explicit allowedAccountIds.');
  }
  const expiresAt = Number(input.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 90 * 24 * 60 * 60 * 1000) {
    throw new Error('expiresAt must be in the future and no more than 90 days ahead.');
  }
  if (!allowedRecipients.length && !allowedDestinations.length && !allowedResourcePaths.length
    && !allowedAccountIds.length && input.maxAmount === undefined) {
    throw new Error('Delegation must define at least one explicit recipient, destination, resource path, account, or amount bound.');
  }
  if (allowedRecipients.length && !allowedFields.includes('recipient')) throw new Error('Recipient scope requires the recipient field.');
  if (allowedDestinations.length && !allowedFields.includes('destination')) throw new Error('Destination scope requires the destination field.');
  if (allowedResourcePaths.length && !allowedFields.includes('resource_path')) throw new Error('Resource path scope requires the resource_path field.');
  if (allowedAccountIds.length && !allowedFields.includes('account_id')) throw new Error('Account scope requires the account_id field.');
  if (input.maxAmount !== undefined && (!allowedFields.includes('amount') || !allowedFields.includes('currency'))) {
    throw new Error('Financial scope requires both amount and currency fields.');
  }
  if (allowedFields.includes('reply_to') && !input.allowReplyToChanges) {
    throw new Error('The reply_to field requires allowReplyToChanges=true.');
  }
  if (input.allowReplyToChanges && (!allowedReplyToAddresses.length || !allowedFields.includes('reply_to'))) {
    throw new Error('Reply-To delegation requires explicit allowedReplyToAddresses and the reply_to field.');
  }
  if (!input.allowReplyToChanges && allowedReplyToAddresses.length) {
    throw new Error('allowedReplyToAddresses requires allowReplyToChanges=true.');
  }
  if (input.maxAmount !== undefined && (!Number.isFinite(input.maxAmount) || input.maxAmount <= 0 || !input.currency?.trim())) {
    throw new Error('A financial delegation requires a positive maxAmount and currency.');
  }
  return { capability, operation, objective, currency: input.currency?.toUpperCase(), allowedFields, allowedRecipients, allowedReplyToAddresses, allowedDestinations, allowedResourcePaths, allowedAccountIds, expiresAt };
}

export async function createPrincipalDelegation(
  input: PrincipalDelegationInput,
  humanApproved: boolean,
  now = Date.now(),
): Promise<StoredPrincipalDelegation> {
  if (!humanApproved) throw new Error('Exact human approval is required to create a standing principal delegation.');
  const normalized = validatePrincipalDelegationInput(input, now);
  await ensurePrincipalDelegationSchema();
  const id = crypto.randomUUID();
  await getClient().execute({
    sql: `INSERT INTO principal_delegations
      (delegation_id, principal_id, owner_id, tenant_id, capability, operation, objective, allowed_fields,
       allowed_recipients, allowed_reply_to_addresses, allowed_destinations, allowed_resource_paths, allowed_account_ids, allow_reply_to_changes,
       max_amount, currency, created_at, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    args: [id, input.principalId, input.ownerId, input.tenantId, normalized.capability, normalized.operation, normalized.objective,
      JSON.stringify(normalized.allowedFields), JSON.stringify(normalized.allowedRecipients), JSON.stringify(normalized.allowedReplyToAddresses),
      JSON.stringify(normalized.allowedDestinations), JSON.stringify(normalized.allowedResourcePaths), JSON.stringify(normalized.allowedAccountIds),
      input.allowReplyToChanges ? 1 : 0, input.maxAmount ?? null, normalized.currency ?? null, now, normalized.expiresAt],
  });
  return {
    id, principalId: input.principalId, ownerId: input.ownerId, tenantId: input.tenantId, sessionId: '*',
    source: 'standing_delegation', objective: normalized.objective,
    effectHash: 'scope-bound', allowedFields: normalized.allowedFields, issuedAt: now,
    expiresAt: normalized.expiresAt, capability: normalized.capability, operation: normalized.operation,
    allowedRecipients: normalized.allowedRecipients, allowedReplyToAddresses: normalized.allowedReplyToAddresses, allowedDestinations: normalized.allowedDestinations,
    allowedResourcePaths: normalized.allowedResourcePaths, allowedAccountIds: normalized.allowedAccountIds, allowReplyToChanges: input.allowReplyToChanges === true,
    ...(input.maxAmount !== undefined ? { maxAmount: input.maxAmount } : {}),
    ...(normalized.currency ? { currency: normalized.currency } : {}), createdAt: now,
  };
}

function fromRow(row: Record<string, unknown>): StoredPrincipalDelegation {
  return {
    id: String(row.delegation_id), principalId: String(row.principal_id), ownerId: String(row.owner_id),
    tenantId: String(row.tenant_id), sessionId: '*', source: 'standing_delegation',
    objective: String(row.objective ?? ''), effectHash: 'scope-bound',
    allowedFields: parseStrings(row.allowed_fields), issuedAt: Number(row.created_at),
    expiresAt: Number(row.expires_at), capability: String(row.capability), operation: String(row.operation),
    allowedRecipients: parseStrings(row.allowed_recipients), allowedReplyToAddresses: parseStrings(row.allowed_reply_to_addresses), allowedDestinations: parseStrings(row.allowed_destinations),
    allowedResourcePaths: parseStrings(row.allowed_resource_paths), allowedAccountIds: parseStrings(row.allowed_account_ids), allowReplyToChanges: Number(row.allow_reply_to_changes) === 1,
    ...(row.max_amount == null ? {} : { maxAmount: Number(row.max_amount) }),
    ...(row.currency == null ? {} : { currency: String(row.currency) }),
    createdAt: Number(row.created_at), ...(row.revoked_at == null ? {} : { revokedAt: Number(row.revoked_at) }),
    ...(row.revoked_at == null ? {} : { revoked: true }),
  };
}

export async function findPrincipalDelegation(input: {
  effect: EffectEnvelope; ownerId: string; tenantId: string; nowMs?: number;
}): Promise<StoredPrincipalDelegation | null> {
  try {
    await ensurePrincipalDelegationSchema();
    const result = await getClient().execute({
      sql: `SELECT * FROM principal_delegations
            WHERE principal_id = ? AND owner_id = ? AND tenant_id = ?
              AND capability = ? AND operation = ? AND revoked_at IS NULL AND expires_at > ?
            ORDER BY created_at DESC LIMIT 100`,
      args: [input.effect.principalId, input.ownerId, input.tenantId,
        input.effect.capability, input.effect.operation, input.nowMs ?? Date.now()],
    });
    for (const row of result.rows) {
      const delegation = fromRow(row as Record<string, unknown>);
      if ((input.effect.recipient && !delegation.allowedRecipients?.includes(input.effect.recipient))
        || (delegation.allowedRecipients?.length && !input.effect.recipient)) continue;
      if (input.effect.replyTo && input.effect.replyTo !== input.effect.recipient
        && (!delegation.allowReplyToChanges || !delegation.allowedReplyToAddresses?.includes(input.effect.replyTo))) continue;
      if ((input.effect.destination && !delegation.allowedDestinations?.includes(input.effect.destination))
        || (delegation.allowedDestinations?.length && !input.effect.destination)) continue;
      if ((input.effect.resourcePath && !delegation.allowedResourcePaths?.includes(input.effect.resourcePath))
        || (delegation.allowedResourcePaths?.length && !input.effect.resourcePath)) continue;
      if (input.effect.capability === 'financial' && (!input.effect.accountId || input.effect.amount === undefined || !input.effect.currency
        || input.effect.sourceAccountId || input.effect.destinationAccountId)) continue;
      if ((input.effect.accountId && !delegation.allowedAccountIds?.includes(input.effect.accountId))
        || (delegation.allowedAccountIds?.length && !input.effect.accountId)) continue;
      if (input.effect.amount !== undefined
        ? (delegation.maxAmount === undefined || input.effect.amount > delegation.maxAmount
          || delegation.currency !== input.effect.currency)
        : delegation.maxAmount !== undefined) continue;
      return delegation;
    }
    return null;
  } catch {
    return null;
  }
}

export async function revokePrincipalDelegation(input: {
  delegationId: string; ownerId: string; tenantId: string; humanApproved: boolean; nowMs?: number;
}): Promise<boolean> {
  if (!input.humanApproved) throw new Error('Exact human approval is required to revoke a standing principal delegation.');
  if (!input.delegationId?.trim() || !input.ownerId?.trim() || !input.tenantId?.trim()) {
    throw new Error('delegationId, ownerId, and tenantId are required.');
  }
  await ensurePrincipalDelegationSchema();
  const result = await getClient().execute({
    sql: 'UPDATE principal_delegations SET revoked_at = ? WHERE delegation_id = ? AND owner_id = ? AND tenant_id = ? AND revoked_at IS NULL',
    args: [input.nowMs ?? Date.now(), input.delegationId, input.ownerId, input.tenantId],
  });
  return (result.rowsAffected ?? 0) === 1;
}

export async function listPrincipalDelegations(input: {
  ownerId: string; tenantId: string; includeRevoked?: boolean; nowMs?: number;
}): Promise<StoredPrincipalDelegation[]> {
  await ensurePrincipalDelegationSchema();
  const result = await getClient().execute({
    sql: `SELECT * FROM principal_delegations WHERE owner_id = ? AND tenant_id = ?
          ${input.includeRevoked ? '' : 'AND revoked_at IS NULL AND expires_at > ?'}
          ORDER BY created_at DESC LIMIT 100`,
    args: input.includeRevoked ? [input.ownerId, input.tenantId] : [input.ownerId, input.tenantId, input.nowMs ?? Date.now()],
  });
  return result.rows.map(row => fromRow(row as Record<string, unknown>));
}
