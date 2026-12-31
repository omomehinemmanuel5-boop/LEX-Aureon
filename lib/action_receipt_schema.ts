import type { Client } from '@libsql/client';

/**
 * Idempotent production DDL for the append-only action receipt stream.
 * Kept separate so the exact migration used by db.ts can be exercised against
 * a fresh isolated libSQL database in integration tests.
 */
export async function initializeActionReceiptSchema(
  client: Pick<Client, 'execute' | 'transaction'>,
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
    event_type TEXT NOT NULL CHECK (event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed', 'unverified')),
    action_hash TEXT NOT NULL,
    parent_action_ids TEXT NOT NULL,
    provenance_graph_hash TEXT NOT NULL,
    decision_receipt_id TEXT,
    plan_id TEXT,
    manifest_hash TEXT,
    plan_action_id TEXT,
    tool_name TEXT,
    target TEXT,
    args_hash TEXT,
    coverage_status TEXT,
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

  // Older sequence tables used session_id alone as their primary key.
  // Adding nullable scope columns does not remove that legacy uniqueness rule,
  // which would block a new owner/tenant stream sharing the same session ID.
  // Rebuild only when the primary-key shape is not the authenticated tuple;
  // preserve old counters as NULL-scoped historical rows.
  const sequenceInfo = await client.execute('PRAGMA table_info(action_receipt_sequences)');
  const sequencePk = sequenceInfo.rows
    .filter(row => Number(row.pk ?? row[5] ?? 0) > 0)
    .sort((a, b) => Number(a.pk ?? a[5] ?? 0) - Number(b.pk ?? b[5] ?? 0))
    .map(row => String(row.name ?? row[1] ?? ''));
  if (sequencePk.join(',') !== 'owner_id,tenant_id,session_id') {
    // The legacy primary-key rebuild is one atomic unit. A process interruption
    // must not leave a half-swapped sequence table or lose historical counters.
    const sequenceTx = await client.transaction('write');
    try {
      const currentInfo = await sequenceTx.execute(
        "SELECT name, pk FROM pragma_table_info('action_receipt_sequences')",
      );
      const currentPk = currentInfo.rows
        .filter(row => Number(row.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map(row => String(row.name ?? ''));
      if (currentPk.join(',') !== 'owner_id,tenant_id,session_id') {
        await sequenceTx.execute('DROP TABLE IF EXISTS action_receipt_sequences_migrating');
        await sequenceTx.execute(`CREATE TABLE action_receipt_sequences_migrating (
          owner_id TEXT,
          tenant_id TEXT,
          session_id TEXT NOT NULL,
          last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
          PRIMARY KEY (owner_id, tenant_id, session_id)
        )`);
        await sequenceTx.execute(`INSERT INTO action_receipt_sequences_migrating
          (owner_id, tenant_id, session_id, last_sequence)
          SELECT owner_id, tenant_id, session_id, last_sequence
          FROM action_receipt_sequences`);
        await sequenceTx.execute('DROP TABLE action_receipt_sequences');
        await sequenceTx.execute('ALTER TABLE action_receipt_sequences_migrating RENAME TO action_receipt_sequences');
      }
      await sequenceTx.commit();
    } catch (error) {
      await sequenceTx.rollback().catch(() => undefined);
      throw error;
    }
  }

  // Older event tables predate the full authenticated receipt payload. Add
  // every field used by appendActionReceiptEvent before any writer can run.
  // Nullable additions intentionally leave legacy rows unauthenticated and
  // unverifiable; new events provide all values explicitly.
  const eventColumns: Array<{ name: string; definition: string }> = [
    { name: 'actor_id', definition: 'TEXT' },
    { name: 'action_hash', definition: 'TEXT' },
    { name: 'parent_action_ids', definition: 'TEXT' },
    { name: 'provenance_graph_hash', definition: 'TEXT' },
    { name: 'decision_receipt_id', definition: 'TEXT' },
    { name: 'created_at', definition: 'TEXT' },
    { name: 'plan_id', definition: 'TEXT' },
    { name: 'manifest_hash', definition: 'TEXT' },
    { name: 'plan_action_id', definition: 'TEXT' },
    { name: 'tool_name', definition: 'TEXT' },
    { name: 'target', definition: 'TEXT' },
    { name: 'args_hash', definition: 'TEXT' },
    { name: 'coverage_status', definition: 'TEXT' },
  ];
  for (const column of eventColumns) {
    const info = await client.execute('PRAGMA table_info(action_receipt_events)');
    const exists = info.rows.some(row => String(row.name ?? row[1] ?? '') === column.name);
    if (exists) continue;
    try {
      await client.execute(`ALTER TABLE action_receipt_events ADD COLUMN ${column.name} ${column.definition}`);
    } catch (error) {
      const refreshed = await client.execute('PRAGMA table_info(action_receipt_events)');
      if (!refreshed.rows.some(row => String(row.name ?? row[1] ?? '') === column.name)) {
        throw new Error(`Unable to migrate action_receipt_events.${column.name}: ${String(error)}`);
      }
    }
    const verified = await client.execute('PRAGMA table_info(action_receipt_events)');
    if (!verified.rows.some(row => String(row.name ?? row[1] ?? '') === column.name)) {
      throw new Error(`Receipt schema migration did not persist action_receipt_events.${column.name}`);
    }
  }

  // SQLite cannot alter a CHECK constraint in place. Rebuild the event table
  // transactionally when upgrading a database whose lifecycle vocabulary does
  // not yet include the explicit unverified terminal outcome. Legacy rows are
  // copied verbatim; NULL-scoped historical rows remain unauthenticated.
  const eventTable = await client.execute(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'action_receipt_events'",
  );
  const eventTableSql = String(eventTable.rows[0]?.sql ?? '');
  if (!eventTableSql.includes("'unverified'")) {
    const tx = await client.transaction('write');
    try {
      await tx.execute(`CREATE TABLE action_receipt_events_v2 (
        event_id TEXT PRIMARY KEY,
        owner_id TEXT,
        tenant_id TEXT,
        actor_id TEXT,
        session_id TEXT,
        action_id TEXT,
        event_sequence INTEGER,
        event_type TEXT NOT NULL CHECK (event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed', 'unverified')),
        action_hash TEXT,
        parent_action_ids TEXT,
        provenance_graph_hash TEXT,
        decision_receipt_id TEXT,
        plan_id TEXT,
        manifest_hash TEXT,
        plan_action_id TEXT,
        tool_name TEXT,
        target TEXT,
        args_hash TEXT,
        coverage_status TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE (owner_id, tenant_id, session_id, event_sequence),
        UNIQUE (owner_id, tenant_id, session_id, action_id, event_type)
      )`);
      await tx.execute(`INSERT INTO action_receipt_events_v2
        (event_id, owner_id, tenant_id, actor_id, session_id, action_id, event_sequence,
         event_type, action_hash, parent_action_ids, provenance_graph_hash, decision_receipt_id, created_at)
        SELECT event_id, owner_id, tenant_id, actor_id, session_id, action_id, event_sequence,
         event_type, action_hash, parent_action_ids, provenance_graph_hash, decision_receipt_id, created_at
        FROM action_receipt_events`);
      await tx.execute('DROP TABLE action_receipt_events');
      await tx.execute('ALTER TABLE action_receipt_events_v2 RENAME TO action_receipt_events');
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  const coverageInfo = await client.execute('PRAGMA table_info(action_receipt_events)');
  if (!coverageInfo.rows.some(row => String(row.name ?? row[1] ?? '') === 'coverage_status')) {
    await client.execute('ALTER TABLE action_receipt_events ADD COLUMN coverage_status TEXT');
  }

  // Enforce the append-only contract at the database boundary, not only
  // through the exported store API. Schema rebuilds drop table triggers, so
  // install them after all legacy event-table migrations have completed.
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_receipt_events_no_update
    BEFORE UPDATE ON action_receipt_events
    BEGIN
      SELECT RAISE(ABORT, 'action_receipt_events_are_append_only');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_receipt_events_no_delete
    BEFORE DELETE ON action_receipt_events
    BEGIN
      SELECT RAISE(ABORT, 'action_receipt_events_are_append_only');
    END`);

  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipt_sequences_scope ON action_receipt_sequences(owner_id, tenant_id, session_id)');
  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipt_events_scope_sequence_unique ON action_receipt_events(owner_id, tenant_id, session_id, event_sequence)');
  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipt_events_scope_action_type_unique ON action_receipt_events(owner_id, tenant_id, session_id, action_id, event_type)');
  await client.execute('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_action ON action_receipt_events(owner_id, tenant_id, session_id, action_id, event_sequence)');
  await client.execute('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_sequence ON action_receipt_events(owner_id, tenant_id, session_id, event_sequence)');

}
