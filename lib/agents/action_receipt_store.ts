import { getClient } from '../db';
import { validateActionReceiptLineage, type ActionReceiptEventType, type ActionReceiptLineageValidation } from './action_receipt_lineage';

export interface AppendActionReceiptEventInput {
  eventId: string;
  sessionId: string;
  actionId: string;
  eventType: ActionReceiptEventType;
  actionHash: string;
  parentActionIds: string[];
  provenanceGraphHash: string;
  decisionReceiptId?: string | null;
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
 * per-session sequence. This function is deliberately not a policy or
 * authorization gate; callers must invoke it only after the existing executor
 * has made the corresponding admission decision.
 */
export async function appendActionReceiptEvent(
  input: AppendActionReceiptEventInput,
): Promise<{ eventId: string; actionId: string; eventSequence: number }> {
  if (!nonEmpty(input.eventId) || input.eventId.length > 128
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

  const client = getClient() as ReturnType<typeof getClient> & {
    transaction?: (mode?: 'read' | 'write') => Promise<ActionReceiptTransaction>;
  };
  if (typeof client.transaction !== 'function') {
    throw new Error('action_receipt_transaction_required');
  }

  const tx = await client.transaction('write');
  try {
    const existing = await tx.execute({
      sql: 'SELECT event_type, action_hash, parent_action_ids, provenance_graph_hash FROM action_receipt_events WHERE session_id = ? AND action_id = ? ORDER BY event_sequence ASC',
      args: [input.sessionId, input.actionId],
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
      }
      const lastType = rows[rows.length - 1].event_type;
      const allowedNext: Record<string, ActionReceiptEventType[]> = {
        admitted: ['started'],
        started: ['completed', 'failed'],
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
          WHERE session_id = ? AND event_type = 'completed'
            AND action_id IN (${placeholders})`,
        args: [input.sessionId, ...parents],
      });
      const completed = new Set((parentRows.rows ?? []).map(row => String(row.action_id)));
      if (parents.some(parent => !completed.has(parent))) {
        throw new Error('action_receipt_parent_not_completed');
      }
    }

    await tx.execute({
      sql: 'INSERT OR IGNORE INTO action_receipt_sequences (session_id, last_sequence) VALUES (?, 0)',
      args: [input.sessionId],
    });
    const increment = await tx.execute({
      sql: 'UPDATE action_receipt_sequences SET last_sequence = last_sequence + 1 WHERE session_id = ?',
      args: [input.sessionId],
    });
    if (increment.rowsAffected !== 1) throw new Error('action_receipt_sequence_allocation_failed');
    const sequenceResult = await tx.execute({
      sql: 'SELECT last_sequence FROM action_receipt_sequences WHERE session_id = ? LIMIT 1',
      args: [input.sessionId],
    });
    const sequence = Number(sequenceResult.rows?.[0]?.last_sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new Error('action_receipt_sequence_invalid');
    }

    await tx.execute({
      sql: `INSERT INTO action_receipt_events
        (event_id, session_id, action_id, event_sequence, event_type, action_hash,
         parent_action_ids, provenance_graph_hash, decision_receipt_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        input.eventId, input.sessionId, input.actionId, sequence, input.eventType,
        input.actionHash, parentJson, input.provenanceGraphHash,
        input.decisionReceiptId ?? null,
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
 * Loads one session's durable event stream and validates it before exposing
 * lineage evidence. The session predicate is mandatory; this is not an
 * authorization or tenant-discovery endpoint.
 */
export async function readActionReceiptLineage(
  sessionId: string,
): Promise<ActionReceiptLineageValidation> {
  if (!nonEmpty(sessionId) || sessionId.length > 256) {
    return validateActionReceiptLineage(null, sessionId);
  }
  const client = getClient() as ReturnType<typeof getClient> & {
    execute?: (statement: { sql: string; args: unknown[] }) => Promise<{
      rows?: Array<Record<string, unknown>>;
    }>;
  };
  if (typeof client.execute !== 'function') {
    return validateActionReceiptLineage(null, sessionId);
  }
  const result = await client.execute({
    sql: `SELECT event_id, session_id, action_id, event_sequence, event_type,
      action_hash, parent_action_ids, provenance_graph_hash
      FROM action_receipt_events WHERE session_id = ? ORDER BY event_sequence ASC`,
    args: [sessionId],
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
      sessionId: row.session_id,
      actionId: row.action_id,
      eventSequence: Number(row.event_sequence),
      eventType: row.event_type,
      actionHash: row.action_hash,
      provenanceGraphHash: row.provenance_graph_hash,
      parentActionIds: parents,
    };
  });
  return validateActionReceiptLineage(events, sessionId);
}
