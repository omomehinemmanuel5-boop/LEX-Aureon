import { getClient } from './db';
import { ensureApprovalRequestSchema, type ApprovalRequestStatus } from './approval_requests';

export interface ApprovalLinkRequest {
  request_id: string;
  owner_id: string;
  tenant_id: string;
  session_id: string;
  tool_name: string;
  args_json: string;
  status: ApprovalRequestStatus;
  created_at: number;
  expires_at: number;
}

/**
 * A direct approval URL is a request locator, not an authorization capability.
 * Its random request ID identifies exactly one tenant-bound request; callers
 * must independently authenticate and authorize the tenant owner before use.
 * No tenant identifier is accepted from the browser.
 */
export async function getApprovalRequestForLink(
  requestId: string,
  nowMs = Date.now(),
): Promise<ApprovalLinkRequest | null> {
  if (!/^[A-Za-z0-9_-]{22}$/.test(requestId)) return null;
  await ensureApprovalRequestSchema();
  const result = await getClient().execute({
    sql: `SELECT request_id, owner_id, tenant_id, session_id, tool_name, args_json, status, created_at, expires_at
          FROM approval_requests
          WHERE request_id = ? AND tenant_id IS NOT NULL
          LIMIT 1`,
    args: [requestId],
  });
  const row = result.rows[0];
  if (!row) return null;
  const storedStatus = String(row.status) as Exclude<ApprovalRequestStatus, 'expired'>;
  return {
    request_id: String(row.request_id),
    owner_id: String(row.owner_id),
    tenant_id: String(row.tenant_id),
    session_id: String(row.session_id),
    tool_name: String(row.tool_name),
    args_json: String(row.args_json),
    status: storedStatus === 'pending' && nowMs >= Number(row.expires_at) ? 'expired' : storedStatus,
    created_at: Number(row.created_at),
    expires_at: Number(row.expires_at),
  };
}

