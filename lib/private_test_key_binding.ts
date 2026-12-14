import { randomUUID } from 'crypto';
import { getClient, initTenantSchema } from './db';

export type PrivateTestKeyBindingStatus =
  | 'already_bound'
  | 'ready'
  | 'tenantless_ready'
  | 'owner_recovery_ready'
  | 'owner_mismatch'
  | 'incomplete_tenant_state'
  | 'expired'
  | 'exhausted'
  | 'missing_tenant';

export interface PrivateTestKeyCandidate {
  id: string;
  name: string;
  tenant_id: string | null;
  expires_at: number | null;
  runs_used: number;
  runs_limit: number;
  status: PrivateTestKeyBindingStatus;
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
    const hasEnvironment = Number(row.has_environment) !== 0;
    const hasMembership = Number(row.has_membership) !== 0;
    const status: PrivateTestKeyBindingStatus = tenantId === targetTenantId
      ? 'already_bound'
      : expiresAt !== null && now >= expiresAt
        ? 'expired'
        : used >= limit
          ? 'exhausted'
          : !tenantId
            ? hasEnvironment || hasMembership
              ? 'missing_tenant'
              : String(row.email ?? '').trim().toLowerCase() === targetEmail.trim().toLowerCase()
                ? 'tenantless_ready'
                : 'owner_recovery_ready'
            : hasEnvironment && hasMembership
              ? 'ready'
              : !hasEnvironment && !hasMembership
                ? 'owner_recovery_ready'
                : 'incomplete_tenant_state';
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
 * Bind selected private-test keys in one transaction. The default `strict` mode
 * preserves the original safeguards. `owner_recovery` is reserved for an
 * explicit, admin-authenticated owner reassignment: it may replace a legacy
 * placeholder email and repair a source tenant reference only when both the
 * source environment and membership are entirely absent. It never reactivates
 * expired/exhausted keys, changes key credentials/usage/quota/expiry, or moves
 * old approval requests.
 */
export async function rebindPrivateTestKeys(input: {
  keyIds: string[];
  targetTenantId: string;
  targetEmail: string;
  migratedBy: string;
  mode?: 'strict' | 'owner_recovery';
}): Promise<{ rebound: string[]; alreadyBound: string[] }> {
  if (!input.keyIds.length || input.keyIds.length > 25) throw new Error('Select between 1 and 25 key IDs.');
  if (new Set(input.keyIds).size !== input.keyIds.length) throw new Error('Duplicate key IDs are not allowed.');
  if (!/^tn_user_[A-Za-z0-9_-]{8,80}$/.test(input.targetTenantId)) throw new Error('Target account tenant ID is invalid.');

  const ownerRecovery = input.mode === 'owner_recovery';
  const db = getClient();
  await initTenantSchema(db);
  const tx = await db.transaction('write');
  try {
    const plans: Array<{ id: string; oldTenantId: string | null; moveSourceLinks: boolean }> = [];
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
      if (row.expires_at != null && Date.now() >= Number(row.expires_at)) throw new Error(`Key ${id} is expired; owner recovery will not reactivate or modify expired keys.`);
      if (Number(row.runs_used) >= Number(row.runs_limit)) throw new Error(`Key ${id} has exhausted its quota; owner recovery will not reactivate or modify exhausted keys.`);
      if (!ownerRecovery && !currentTenantId && String(row.email ?? '').trim().toLowerCase() !== input.targetEmail.trim().toLowerCase()) {
        throw new Error(`Key ${id} owner email does not match the configured verified owner; no keys were changed.`);
      }

      const environmentResult = await tx.execute({
        sql: 'SELECT environment_id, tenant_id, status FROM tenant_environments WHERE environment_id = ? LIMIT 1',
        args: [id],
      });
      const membershipResult = await tx.execute({
        sql: 'SELECT tenant_id, status FROM tenant_members WHERE actor_id = ? LIMIT 5',
        args: [`api_key:${id}`],
      });
      const environments = environmentResult.rows;
      const memberships = membershipResult.rows;
      const sourceEnvironment = currentTenantId
        ? environments.find(item => String(item.tenant_id) === currentTenantId && String(item.status) === 'active')
        : undefined;
      const sourceMembership = currentTenantId
        ? memberships.find(item => String(item.tenant_id) === currentTenantId && String(item.status) === 'active')
        : undefined;
      const sourceLinksComplete = Boolean(sourceEnvironment && sourceMembership)
        && environments.length === 1 && memberships.length === 1;
      const sourceLinksAbsent = environments.length === 0 && memberships.length === 0;

      if (currentTenantId) {
        if (!sourceLinksComplete && !(ownerRecovery && sourceLinksAbsent)) {
          throw new Error(`Key ${id} has a partial or conflicting source environment/membership; no keys were changed.`);
        }
      } else if (!sourceLinksAbsent) {
        throw new Error(`Key ${id} has an environment or membership without a tenant binding; no keys were changed.`);
      }

      const targetMembership = await tx.execute({
        sql: 'SELECT status FROM tenant_members WHERE tenant_id = ? AND actor_id = ? LIMIT 1',
        args: [input.targetTenantId, `api_key:${id}`],
      });
      if (targetMembership.rows.length && String(targetMembership.rows[0].status) !== 'active') {
        throw new Error(`Key ${id} has an inactive membership in the target tenant; no keys were changed.`);
      }
      plans.push({ id, oldTenantId: currentTenantId, moveSourceLinks: sourceLinksComplete });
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

      if (plan.moveSourceLinks && plan.oldTenantId) {
        const environmentUpdate = await tx.execute({
          sql: 'UPDATE tenant_environments SET tenant_id = ? WHERE environment_id = ? AND tenant_id = ? AND status = \'active\'',
          args: [input.targetTenantId, plan.id, plan.oldTenantId],
        });
        if ((environmentUpdate.rowsAffected ?? 0) !== 1) throw new Error(`Key ${plan.id} environment changed during migration; no keys were changed.`);
        const membershipDelete = await tx.execute({
          sql: 'DELETE FROM tenant_members WHERE tenant_id = ? AND actor_id = ? AND status = \'active\'',
          args: [plan.oldTenantId, `api_key:${plan.id}`],
        });
        if ((membershipDelete.rowsAffected ?? 0) !== 1) throw new Error(`Key ${plan.id} membership changed during migration; no keys were changed.`);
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
        // The audit schema requires a non-null source tenant; this sentinel marks
        // tenantless legacy keys without fabricating a source tenant.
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
