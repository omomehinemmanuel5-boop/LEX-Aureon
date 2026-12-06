import { randomUUID } from 'crypto';
import { getClient } from './db';

export interface PrivateTestKeyCandidate {
  id: string;
  name: string;
  tenant_id: string | null;
  expires_at: number | null;
  runs_used: number;
  runs_limit: number;
  status: 'already_bound' | 'ready' | 'tenantless_ready' | 'owner_mismatch' | 'expired' | 'exhausted' | 'missing_tenant';
}

export async function listPrivateTestKeyBindingCandidates(targetTenantId: string, targetEmail: string): Promise<PrivateTestKeyCandidate[]> {
  const result = await getClient().execute({
    sql: `SELECT id, name, email, tenant_id, expires_at, runs_used, runs_limit,
            EXISTS (SELECT 1 FROM tenant_environments e WHERE e.environment_id = api_keys.id) AS has_environment,
            EXISTS (SELECT 1 FROM tenant_members m WHERE m.actor_id = 'api_key:' || api_keys.id) AS has_membership
          FROM api_keys WHERE plan = 'private_test' ORDER BY created_at DESC`,
    args: [],
  });
  const now = Date.now();
  return result.rows.map(row => {
    const tenantId = row.tenant_id == null ? null : String(row.tenant_id);
    const expiresAt = row.expires_at == null ? null : Number(row.expires_at);
    const used = Number(row.runs_used);
    const limit = Number(row.runs_limit);
    const status: PrivateTestKeyCandidate['status'] = tenantId === targetTenantId
      ? 'already_bound'
      : expiresAt !== null && now >= expiresAt
        ? 'expired'
        : used >= limit
          ? 'exhausted'
        : !tenantId
            ? Number(row.has_environment) || Number(row.has_membership)
              ? 'missing_tenant'
              : String(row.email ?? '').trim().toLowerCase() === targetEmail.trim().toLowerCase()
                ? 'tenantless_ready'
                : 'owner_mismatch'
            : 'ready';
    return {
      id: String(row.id),
      name: String(row.name),
      tenant_id: tenantId,
      expires_at: expiresAt,
      runs_used: used,
      runs_limit: limit,
      status,
    };
  });
}

/**
 * Bind selected, active private-test keys in one database transaction.
 * The API key ID, secret hash, quota, expiry, session identity, and environment ID
 * remain unchanged. For a clean tenantless legacy key, the missing environment and
 * membership are provisioned in place. Old approval requests are not migrated.
 */
export async function rebindPrivateTestKeys(input: {
  keyIds: string[];
  targetTenantId: string;
  targetEmail: string;
  migratedBy: string;
}): Promise<{ rebound: string[]; alreadyBound: string[] }> {
  if (!input.keyIds.length || input.keyIds.length > 25) throw new Error('Select between 1 and 25 key IDs.');
  if (new Set(input.keyIds).size !== input.keyIds.length) throw new Error('Duplicate key IDs are not allowed.');
  if (!/^tn_user_[A-Za-z0-9_-]{8,80}$/.test(input.targetTenantId)) throw new Error('Target account tenant ID is invalid.');

  const db = getClient();
  await db.execute({
    sql: `CREATE TABLE IF NOT EXISTS private_test_key_binding_audit (
      event_id TEXT PRIMARY KEY,
      key_id TEXT NOT NULL,
      old_tenant_id TEXT NOT NULL,
      new_tenant_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    args: [],
  });

  const tx = await db.transaction('write');
  try {
    const plans: Array<{ id: string; oldTenantId: string | null }> = [];
    const alreadyBound: string[] = [];
    for (const id of input.keyIds) {
      const keyResult = await tx.execute({
        sql: `SELECT id, plan, email, tenant_id, expires_at, runs_used, runs_limit
              FROM api_keys WHERE id = ? LIMIT 1`,
        args: [id],
      });
      const row = keyResult.rows[0];
      if (!row || String(row.plan) !== 'private_test') throw new Error(`Key ${id} was not found as a private-test key.`);
      const currentTenantId = row.tenant_id == null ? null : String(row.tenant_id);
      if (currentTenantId === input.targetTenantId) {
        alreadyBound.push(id);
        continue;
      }
      if (row.expires_at != null && Date.now() >= Number(row.expires_at)) throw new Error(`Key ${id} is expired; rebinding will not reactivate it.`);
      if (Number(row.runs_used) >= Number(row.runs_limit)) throw new Error(`Key ${id} has exhausted its quota; rebinding will not reactivate it.`);
      if (!currentTenantId && String(row.email ?? '').trim().toLowerCase() !== input.targetEmail.trim().toLowerCase()) {
        throw new Error(`Key ${id} owner email does not match the configured verified owner; no keys were changed.`);
      }

      if (currentTenantId) {
        const environment = await tx.execute({
          sql: 'SELECT environment_id FROM tenant_environments WHERE environment_id = ? AND tenant_id = ? LIMIT 1',
          args: [id, currentTenantId],
        });
        if (!environment.rows.length) throw new Error(`Key ${id} is missing its expected source environment; no keys were changed.`);
        const oldMembership = await tx.execute({
          sql: 'SELECT role, status FROM tenant_members WHERE tenant_id = ? AND actor_id = ? LIMIT 1',
          args: [currentTenantId, `api_key:${id}`],
        });
        if (!oldMembership.rows.length || String(oldMembership.rows[0].status) !== 'active') {
          throw new Error(`Key ${id} is missing an active source membership; no keys were changed.`);
        }
      } else {
        const existingEnvironment = await tx.execute({
          sql: 'SELECT environment_id FROM tenant_environments WHERE environment_id = ? LIMIT 1',
          args: [id],
        });
        if (existingEnvironment.rows.length) throw new Error(`Key ${id} has an environment without a tenant binding; no keys were changed.`);
        const existingMembership = await tx.execute({
          sql: 'SELECT tenant_id, status FROM tenant_members WHERE actor_id = ? LIMIT 1',
          args: [`api_key:${id}`],
        });
        if (existingMembership.rows.length) throw new Error(`Key ${id} has a membership without a tenant binding; no keys were changed.`);
      }

      const targetMembership = await tx.execute({
        sql: 'SELECT status FROM tenant_members WHERE tenant_id = ? AND actor_id = ? LIMIT 1',
        args: [input.targetTenantId, `api_key:${id}`],
      });
      if (targetMembership.rows.length && String(targetMembership.rows[0].status) !== 'active') {
        throw new Error(`Key ${id} has an inactive membership in the target tenant; no keys were changed.`);
      }
      plans.push({ id, oldTenantId: currentTenantId });
    }

    for (const plan of plans) {
      await tx.execute({
        sql: `INSERT INTO tenant_members (tenant_id, actor_id, role, status, created_at)
              VALUES (?, ?, 'member', 'active', ?) ON CONFLICT(tenant_id, actor_id) DO NOTHING`,
        args: [input.targetTenantId, `api_key:${plan.id}`, Math.floor(Date.now() / 1000)],
      });
      const keyUpdate = await tx.execute(plan.oldTenantId
        ? {
            sql: `UPDATE api_keys SET tenant_id = ?, email = ?
                  WHERE id = ? AND plan = 'private_test' AND tenant_id = ?
                    AND (expires_at IS NULL OR expires_at > ?) AND runs_used < runs_limit`,
            args: [input.targetTenantId, input.targetEmail, plan.id, plan.oldTenantId, Date.now()],
          }
        : {
            sql: `UPDATE api_keys SET tenant_id = ?, email = ?
                  WHERE id = ? AND plan = 'private_test' AND tenant_id IS NULL
                    AND (expires_at IS NULL OR expires_at > ?) AND runs_used < runs_limit`,
            args: [input.targetTenantId, input.targetEmail, plan.id, Date.now()],
          });
      if ((keyUpdate.rowsAffected ?? 0) !== 1) throw new Error(`Key ${plan.id} changed during migration; no keys were changed.`);

      if (plan.oldTenantId) {
        const environmentUpdate = await tx.execute({
          sql: 'UPDATE tenant_environments SET tenant_id = ? WHERE environment_id = ? AND tenant_id = ?',
          args: [input.targetTenantId, plan.id, plan.oldTenantId],
        });
        if ((environmentUpdate.rowsAffected ?? 0) !== 1) throw new Error(`Key ${plan.id} environment changed during migration; no keys were changed.`);
        await tx.execute({
          sql: 'DELETE FROM tenant_members WHERE tenant_id = ? AND actor_id = ?',
          args: [plan.oldTenantId, `api_key:${plan.id}`],
        });
      } else {
        await tx.execute({
          sql: `INSERT INTO tenant_environments (environment_id, tenant_id, display_name, status, created_at)
                VALUES (?, ?, 'Default environment', 'active', ?)`,
          args: [plan.id, input.targetTenantId, Math.floor(Date.now() / 1000)],
        });
      }
      await tx.execute({
        sql: `INSERT INTO private_test_key_binding_audit
                (event_id, key_id, old_tenant_id, new_tenant_id, actor, created_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
        // The existing audit schema requires a non-null old tenant; this explicit
        // sentinel records that the legacy key had no tenant binding.
        args: [randomUUID(), plan.id, plan.oldTenantId ?? '__unbound__', input.targetTenantId, input.migratedBy, Date.now()],
      });
    }
    await tx.commit();
    return { rebound: plans.map(plan => plan.id), alreadyBound };
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}
