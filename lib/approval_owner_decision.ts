import { getClient } from './db';
import { ensureApprovalRequestSchema } from './approval_requests';

/** Atomically records an authenticated owner decision for that owner's exact tenant-bound request. */
export async function decideApprovalRequestForOwner(input: {
  requestId: string;
  ownerId: string;
  tenantId: string;
  decision: 'approved' | 'denied';
  nowMs?: number;
}): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{22}$/.test(input.requestId) || !input.ownerId || !input.tenantId) return false;
  const now = input.nowMs ?? Date.now();
  await ensureApprovalRequestSchema();
  const result = await getClient().execute({
    sql: `UPDATE approval_requests
          SET status = ?, decided_at = ?, decided_by = ?
          WHERE request_id = ? AND tenant_id = ?
            AND EXISTS (SELECT 1 FROM api_keys k WHERE k.id = approval_requests.owner_id AND k.tenant_id = ?)
            AND EXISTS (
              SELECT 1 FROM tenant_members m
              JOIN account_users u ON u.id = ? AND u.tenant_id = m.tenant_id
              WHERE m.tenant_id = approval_requests.tenant_id
                AND m.actor_id = 'user:' || ? AND m.role = 'owner'
                AND m.status = 'active' AND u.email_verified = 1
            )
            AND status = 'pending' AND expires_at > ?`,
    args: [input.decision, now, `user:${input.ownerId}`, input.requestId, input.tenantId, input.tenantId, input.ownerId, input.ownerId, now],
  });
  return (result.rowsAffected ?? 0) === 1;
}
