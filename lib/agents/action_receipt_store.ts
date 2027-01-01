import { getClient } from '../db';
import {
  validateActionReceiptLineage,
  type ActionReceiptEventType,
  type ActionReceiptLineageEvent,
  type ActionReceiptLineageValidation,
} from './action_receipt_lineage';

export interface ActionReceiptPlanBinding {
  planId: string;
  manifestHash: string;
  planActionId: string;
  toolName: string;
  target: string | null;
  argsHash: string;
}

export interface AppendActionReceiptEventInput {
  eventId: string;
  ownerId: string;
  tenantId: string;
  actorId: string;
  sessionId: string;
  actionId: string;
  eventType: ActionReceiptEventType;
  actionHash: string;
  parentActionIds: string[];
  provenanceGraphHash: string;
  decisionReceiptId?: string | null;
  planBinding?: ActionReceiptPlanBinding | null;
  coverageStatus?: 'bound' | 'unbound' | 'coverage_unavailable' | null;
}

interface ActionReceiptTransaction {
  execute: (statement: { sql: string; args: unknown[] }) => Promise<{
    rowsAffected?: number;
    rows?: Array<Record<string, unknown>>;
  }>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

async function beginWriteTransaction(
  client: { transaction: (mode?: 'read' | 'write') => Promise<ActionReceiptTransaction> },
): Promise<ActionReceiptTransaction> {
  const maxAttempts = 7;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await client.transaction('write');
    } catch (error) {
      const details = error && typeof error === 'object'
        ? error as { code?: unknown; rawCode?: unknown }
        : {};
      const busy = details.code === 'SQLITE_BUSY' || details.rawCode === 5;
      if (!busy || attempt === maxAttempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 10 * (2 ** attempt)));
    }
  }
  throw new Error('action_receipt_transaction_unavailable');
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function normalizePlanBinding(
  binding: ActionReceiptPlanBinding | null | undefined,
): ActionReceiptPlanBinding | null {
  if (binding == null) return null;
  if (!nonEmpty(binding.planId) || binding.planId.length > 128
    || !isSha256(binding.manifestHash)
    || !nonEmpty(binding.planActionId) || binding.planActionId.length > 128
    || !nonEmpty(binding.toolName) || binding.toolName.length > 128
    || (binding.target !== null && (!nonEmpty(binding.target) || binding.target.length > 512))
    || !isSha256(binding.argsHash)) {
    throw new Error('action_receipt_plan_binding_invalid');
  }
  return {
    planId: binding.planId,
    manifestHash: binding.manifestHash,
    planActionId: binding.planActionId,
    toolName: binding.toolName,
    target: binding.target,
    argsHash: binding.argsHash,
  };
}

function samePlanBinding(
  row: Record<string, unknown>,
  binding: ActionReceiptPlanBinding | null,
): boolean {
  const rowPlanId = optionalText(row.plan_id);
  const rowHash = optionalText(row.manifest_hash);
  const rowActionId = optionalText(row.plan_action_id);
  const rowTool = optionalText(row.tool_name);
  const rowTarget = row.target == null || row.target === '' ? null : String(row.target);
  const rowArgs = optionalText(row.args_hash);
  if (!binding) {
    return rowPlanId === null && rowHash === null && rowActionId === null
      && rowTool === null && rowTarget === null && rowArgs === null;
  }
  return rowPlanId === binding.planId
    && rowHash === binding.manifestHash
    && rowActionId === binding.planActionId
    && rowTool === binding.toolName
    && rowTarget === binding.target
    && rowArgs === binding.argsHash;
}

function canonicalParents(parents: unknown, actionId: string): string[] {
  if (!Array.isArray(parents) || !parents.every(nonEmpty)) {
    throw new Error('action_receipt_parent_ids_invalid');
  }
  const normalized = [...parents] as string[];
  if (normalized.length > 256) throw new Error('action_receipt_parent_limit_exceeded');
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('action_receipt_parent_ids_duplicate');
  }
  if (normalized.includes(actionId)) throw new Error('action_receipt_self_parent');
  const sorted = [...normalized].sort((a, b) => a.localeCompare(b));
  if (normalized.some((parent, index) => parent !== sorted[index])) {
    throw new Error('action_receipt_parent_ids_not_canonical');
  }
  return sorted;
}

/**
 * Atomically appends one immutable action lifecycle event and allocates its
 * per-owner/tenant/session sequence. This is evidence storage, not an
 * authorization gate.
 */
export async function appendActionReceiptEvent(
  input: AppendActionReceiptEventInput,
): Promise<{ eventId: string; actionId: string; eventSequence: number }> {
  if (!nonEmpty(input.eventId) || input.eventId.length > 128
    || !nonEmpty(input.ownerId) || input.ownerId.length > 256
    || !nonEmpty(input.tenantId) || input.tenantId.length > 256
    || !nonEmpty(input.actorId) || input.actorId.length > 256
    || !nonEmpty(input.sessionId) || input.sessionId.length > 256
    || !nonEmpty(input.actionId) || input.actionId.length > 128) {
    throw new Error('action_receipt_identity_invalid');
  }
  if (!isSha256(input.actionHash) || !isSha256(input.provenanceGraphHash)) {
    throw new Error('action_receipt_digest_invalid');
  }
  const parents = canonicalParents(input.parentActionIds, input.actionId);
  if (input.decisionReceiptId !== undefined && input.decisionReceiptId !== null
    && !nonEmpty(input.decisionReceiptId)) {
    throw new Error('action_receipt_decision_reference_invalid');
  }
  const binding = normalizePlanBinding(input.planBinding);

  const client = getClient() as ReturnType<typeof getClient> & {
    transaction?: (mode?: 'read' | 'write') => Promise<ActionReceiptTransaction>;
  };
  if (typeof client.transaction !== 'function') {
    throw new Error('action_receipt_transaction_required');
  }

  const tx = await beginWriteTransaction(client as { transaction: (mode?: 'read' | 'write') => Promise<ActionReceiptTransaction> });
  try {
    const scopeArgs = [input.ownerId, input.tenantId, input.sessionId];
    const existing = await tx.execute({
      sql: `SELECT event_type, action_hash, parent_action_ids, provenance_graph_hash,
          plan_id, manifest_hash, plan_action_id, tool_name, target, args_hash, coverage_status
        FROM action_receipt_events
        WHERE owner_id = ? AND tenant_id = ? AND session_id = ? AND action_id = ?
        ORDER BY event_sequence ASC`,
      args: [...scopeArgs, input.actionId],
    });
    const rows = existing.rows ?? [];
    const parentJson = JSON.stringify(parents);
    if (rows.length > 0) {
      for (const row of rows) {
        if (row.action_hash !== input.actionHash) throw new Error('action_receipt_hash_changed');
        if (row.parent_action_ids !== parentJson) throw new Error('action_receipt_parent_set_changed');
        if (row.provenance_graph_hash !== input.provenanceGraphHash) {
          throw new Error('action_receipt_provenance_graph_hash_changed');
        }
        if (!samePlanBinding(row, binding)) {
          throw new Error('action_receipt_plan_binding_changed');
        }
        if (optionalText(row.coverage_status) !== (input.coverageStatus ?? null)) {
          throw new Error('action_receipt_coverage_status_changed');
        }
      }
      const lastType = rows[rows.length - 1].event_type;
      const allowedNext: Record<string, ActionReceiptEventType[]> = {
        admitted: ['started'],
        started: ['completed', 'failed', 'unverified'],
      };
      if (!allowedNext[String(lastType)]?.includes(input.eventType)) {
        throw new Error('action_receipt_lifecycle_transition_invalid');
      }
    } else if (!['admitted', 'denied', 'deferred'].includes(input.eventType)) {
      throw new Error('action_receipt_lifecycle_must_start_with_admission');
    }

    if (rows.length === 0 && parents.length > 0) {
      const placeholders = parents.map(() => '?').join(', ');
      const parentRows = await tx.execute({
        sql: `SELECT action_id FROM action_receipt_events
          WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
            AND event_type = 'completed' AND action_id IN (${placeholders})`,
        args: [...scopeArgs, ...parents],
      });
      const completed = new Set((parentRows.rows ?? []).map(row => String(row.action_id)));
      if (parents.some(parent => !completed.has(parent))) {
        throw new Error('action_receipt_parent_not_completed');
      }
    }

    await tx.execute({
      sql: `INSERT OR IGNORE INTO action_receipt_sequences
        (owner_id, tenant_id, session_id, last_sequence) VALUES (?, ?, ?, 0)`,
      args: scopeArgs,
    });
    const increment = await tx.execute({
      sql: `UPDATE action_receipt_sequences
        SET last_sequence = last_sequence + 1
        WHERE owner_id = ? AND tenant_id = ? AND session_id = ?`,
      args: scopeArgs,
    });
    if (increment.rowsAffected !== 1) throw new Error('action_receipt_sequence_allocation_failed');
    const sequenceResult = await tx.execute({
      sql: `SELECT last_sequence FROM action_receipt_sequences
        WHERE owner_id = ? AND tenant_id = ? AND session_id = ? LIMIT 1`,
      args: scopeArgs,
    });
    const sequence = Number(sequenceResult.rows?.[0]?.last_sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new Error('action_receipt_sequence_invalid');
    }

    await tx.execute({
      sql: `INSERT INTO action_receipt_events
        (event_id, owner_id, tenant_id, actor_id, session_id, action_id, event_sequence,
         event_type, action_hash, parent_action_ids, provenance_graph_hash, decision_receipt_id,
         plan_id, manifest_hash, plan_action_id, tool_name, target, args_hash, coverage_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        input.eventId, input.ownerId, input.tenantId, input.actorId, input.sessionId,
        input.actionId, sequence, input.eventType, input.actionHash, parentJson,
        input.provenanceGraphHash, input.decisionReceiptId ?? null,
        binding?.planId ?? null, binding?.manifestHash ?? null, binding?.planActionId ?? null,
        binding?.toolName ?? null, binding?.target ?? null, binding?.argsHash ?? null,
        input.coverageStatus ?? null,
      ],
    });
    await tx.commit();
    return { eventId: input.eventId, actionId: input.actionId, eventSequence: sequence };
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

/**
 * Loads one owner/tenant/session event stream and validates it before exposing
 * lineage evidence. All three scope keys are required; this is not a
 * tenant-discovery endpoint or an authorization grant.
 */
export async function readActionReceiptLineage(
  scope: { ownerId: string; tenantId: string; sessionId: string },
): Promise<ActionReceiptLineageValidation> {
  return (await readActionReceiptEvidence(scope)).validation;
}

export interface ActionReceiptEvidenceRead {
  events: ActionReceiptLineageEvent[];
  validation: ActionReceiptLineageValidation;
}

/**
 * Returns the server-scoped durable receipt events for one exact owner/tenant/session
 * scope. This is an evidence read, not a tenant-discovery endpoint or grant.
 */
export async function readActionReceiptEvidence(
  scope: { ownerId: string; tenantId: string; sessionId: string },
): Promise<ActionReceiptEvidenceRead> {
  if (!nonEmpty(scope?.ownerId) || scope.ownerId.length > 256
    || !nonEmpty(scope?.tenantId) || scope.tenantId.length > 256
    || !nonEmpty(scope?.sessionId) || scope.sessionId.length > 256) {
    return {
      events: [],
      validation: validateActionReceiptLineage(null, scope?.sessionId ?? ''),
    };
  }
  const client = getClient() as ReturnType<typeof getClient> & {
    execute?: (statement: { sql: string; args: unknown[] }) => Promise<{
      rows?: Array<Record<string, unknown>>;
    }>;
  };
  if (typeof client.execute !== 'function') {
    return {
      events: [],
      validation: validateActionReceiptLineage(null, scope.sessionId),
    };
  }
  const result = await client.execute({
    sql: `SELECT event_id, owner_id, tenant_id, session_id, action_id, event_sequence,
      event_type, action_hash, parent_action_ids, provenance_graph_hash,
      plan_id, manifest_hash, plan_action_id, tool_name, target, args_hash, coverage_status
      FROM action_receipt_events
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      ORDER BY event_sequence ASC`,
    args: [scope.ownerId, scope.tenantId, scope.sessionId],
  });
  const events = (result.rows ?? []).map(row => {
    let parents: unknown = row.parent_action_ids;
    if (typeof parents === 'string') {
      try {
        parents = JSON.parse(parents);
      } catch {
        parents = null;
      }
    }
    return {
      eventId: row.event_id,
      ownerId: row.owner_id,
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      actionId: row.action_id,
      eventSequence: Number(row.event_sequence),
      eventType: row.event_type,
      actionHash: row.action_hash,
      provenanceGraphHash: row.provenance_graph_hash,
      parentActionIds: parents,
      planId: optionalText(row.plan_id),
      manifestHash: optionalText(row.manifest_hash),
      planActionId: optionalText(row.plan_action_id),
      toolName: optionalText(row.tool_name),
      target: row.target == null || row.target === '' ? null : String(row.target),
      argsHash: optionalText(row.args_hash),
      coverageStatus: optionalText(row.coverage_status),
    } as ActionReceiptLineageEvent;
  });
  return {
    events,
    validation: validateActionReceiptLineage(events, scope.sessionId, {
      ownerId: scope.ownerId,
      tenantId: scope.tenantId,
    }),
  };
}
