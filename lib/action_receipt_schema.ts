import type { Client } from '@libsql/client';

/**
 * Idempotent production DDL for the append-only action receipt stream.
 * Kept separate so the exact migration used by db.ts can be exercised against
 * a fresh isolated libSQL database in integration tests.
 */
export async function initializeActionReceiptSchema(
  client: Pick<Client, 'execute'>,
): Promise<void> {
  await client.execute(`CREATE TABLE IF NOT EXISTS action_receipt_sequences (
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
    PRIMARY KEY (owner_id, tenant_id, session_id)
  )`);
  await client.execute(`CREATE TABLE IF NOT EXISTS action_receipt_events (
    event_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    action_id TEXT NOT NULL,
    event_sequence INTEGER NOT NULL CHECK (event_sequence > 0),
    event_type TEXT NOT NULL CHECK (event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed')),
    action_hash TEXT NOT NULL,
    parent_action_ids TEXT NOT NULL,
    provenance_graph_hash TEXT NOT NULL,
    decision_receipt_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (owner_id, tenant_id, session_id, event_sequence),
    UNIQUE (owner_id, tenant_id, session_id, action_id, event_type)
  )`);
  await client.execute('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_action ON action_receipt_events(owner_id, tenant_id, session_id, action_id, event_sequence)');
  await client.execute('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_sequence ON action_receipt_events(owner_id, tenant_id, session_id, event_sequence)');
}
