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
  // Persistent evaluation databases may contain an earlier receipt-table
  // shape. CREATE TABLE IF NOT EXISTS does not evolve an existing table, so
  // add scope columns before creating indexes that reference them. Legacy rows
  // remain NULL-scoped and therefore cannot be mistaken for authenticated
  // owner/tenant evidence.
  const ensureScopeColumn = async (
    table: 'action_receipt_sequences' | 'action_receipt_events',
    column: 'owner_id' | 'tenant_id',
  ): Promise<void> => {
    const info = await client.execute(`PRAGMA table_info(${table})`);
    if (info.rows.some(row => String(row.name ?? row[1] ?? '') === column)) return;
    try {
      await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    } catch (error) {
      const refreshed = await client.execute(`PRAGMA table_info(${table})`);
      if (!refreshed.rows.some(row => String(row.name ?? row[1] ?? '') === column)) {
        throw new Error(`Unable to migrate ${table}.${column}: ${String(error)}`);
      }
    }
    const verified = await client.execute(`PRAGMA table_info(${table})`);
    if (!verified.rows.some(row => String(row.name ?? row[1] ?? '') === column)) {
      throw new Error(`Receipt schema migration did not persist ${table}.${column}`);
    }
  };

  for (const table of ['action_receipt_sequences', 'action_receipt_events'] as const) {
    await ensureScopeColumn(table, 'owner_id');
    await ensureScopeColumn(table, 'tenant_id');
  }

  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipt_sequences_scope ON action_receipt_sequences(owner_id, tenant_id, session_id)');
  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipt_events_scope_sequence_unique ON action_receipt_events(owner_id, tenant_id, session_id, event_sequence)');
  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipt_events_scope_action_type_unique ON action_receipt_events(owner_id, tenant_id, session_id, action_id, event_type)');
  await client.execute('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_action ON action_receipt_events(owner_id, tenant_id, session_id, action_id, event_sequence)');
  await client.execute('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_sequence ON action_receipt_events(owner_id, tenant_id, session_id, event_sequence)');

}
