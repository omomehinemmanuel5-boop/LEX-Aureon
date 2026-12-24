import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';
import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';

const clients = vi.hoisted(() => ({
  current: null as unknown as Client,
}));

vi.mock('../lib/db', () => ({
  getClient: () => clients.current,
}));

import { appendActionReceiptEvent, readActionReceiptLineage } from '../lib/agents/action_receipt_store';

const ownerId = 'owner-integration';
const tenantId = 'tenant-integration';
const sessionId = 'session-integration';
const actionHash = 'a'.repeat(64);
const provenanceGraphHash = 'b'.repeat(64);

function eventInput(
  eventId: string,
  actionId: string,
  eventType: 'admitted' | 'started' | 'completed' | 'failed' | 'unverified' = 'admitted',
  parentActionIds: string[] = [],
  scope = { ownerId, tenantId, sessionId },
) {
  return {
    eventId,
    ...scope,
    actorId: 'actor-integration',
    actionId,
    eventType,
    actionHash,
    parentActionIds,
    provenanceGraphHash,
  };
}

describe('authenticated action receipts — embedded libSQL integration', () => {
  let clientA: Client;
  let clientB: Client;
  let directory: string;
  let databasePath: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-action-receipts-'));
    databasePath = join(directory, 'action-receipts.db');
  });

  beforeEach(async () => {
    clientA = createClient({ url: `file:${databasePath}` });
    clientB = createClient({ url: `file:${databasePath}` });
    let nextClient = 0;
    clients.current = {
      execute: clientA.execute.bind(clientA),
      transaction: (...args: Parameters<Client['transaction']>) => {
        const selected = nextClient++ % 2 === 0 ? clientA : clientB;
        return selected.transaction(...args);
      },
    } as Client;

    await initializeActionReceiptSchema(clientA);
    await clientA.execute('DELETE FROM action_receipt_events');
    await clientA.execute('DELETE FROM action_receipt_sequences');
  });

  afterEach(async () => {
    await Promise.all([clientA.close(), clientB.close()]);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('additively migrates legacy receipt tables before creating owner/tenant indexes', async () => {
    await clientA.execute('DROP TABLE action_receipt_events');
    await clientA.execute('DROP TABLE action_receipt_sequences');
    await clientA.execute(`CREATE TABLE action_receipt_sequences (
      session_id TEXT PRIMARY KEY,
      last_sequence INTEGER NOT NULL DEFAULT 0
    )`);
    await clientA.execute(`CREATE TABLE action_receipt_events (
      event_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed')),
      event_sequence INTEGER NOT NULL
    )`);
    await clientA.execute(
      "INSERT INTO action_receipt_sequences (session_id, last_sequence) VALUES (?, 7)",
      [sessionId],
    );
    await clientA.execute(`INSERT INTO action_receipt_events
      (event_id, session_id, action_id, event_type, event_sequence)
      VALUES ('legacy-event', 'legacy-session', 'legacy-action', 'completed', 1)`);

    await expect(initializeActionReceiptSchema(clientA)).resolves.toBeUndefined();
    await expect(initializeActionReceiptSchema(clientA)).resolves.toBeUndefined();

    const migratedDdl = await clientA.execute(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'action_receipt_events'",
    );
    expect(String(migratedDdl.rows[0]?.sql ?? '')).toContain("'unverified'");
    const columns = await clientA.execute('PRAGMA table_info(action_receipt_events)');
    const names = columns.rows.map(row => String(row.name ?? row[1] ?? ''));
    for (const required of [
      'owner_id', 'tenant_id', 'actor_id', 'action_hash',
      'parent_action_ids', 'provenance_graph_hash', 'decision_receipt_id', 'created_at',
    ]) expect(names).toContain(required);

    const legacy = await clientA.execute(
      "SELECT owner_id, tenant_id, actor_id, action_hash, parent_action_ids, provenance_graph_hash FROM action_receipt_events WHERE event_id = 'legacy-event'",
    );
    expect(legacy.rows[0]?.owner_id ?? null).toBeNull();
    expect(legacy.rows[0]?.tenant_id ?? null).toBeNull();
    expect(legacy.rows[0]?.actor_id ?? null).toBeNull();
    expect(legacy.rows[0]?.action_hash ?? null).toBeNull();
    expect(legacy.rows[0]?.parent_action_ids ?? null).toBeNull();
    expect(legacy.rows[0]?.provenance_graph_hash ?? null).toBeNull();
    const legacySequence = await clientA.execute(
      'SELECT owner_id, tenant_id, session_id, last_sequence FROM action_receipt_sequences WHERE session_id = ?',
      [sessionId],
    );
    expect(legacySequence.rows[0]?.owner_id ?? null).toBeNull();
    expect(legacySequence.rows[0]?.tenant_id ?? null).toBeNull();
    expect(Number(legacySequence.rows[0]?.last_sequence)).toBe(7);

    // The upgraded schema must accept a new fully scoped event while retaining
    // legacy rows as NULL-scoped, non-authenticated historical data.
    const appended = await appendActionReceiptEvent(eventInput(
      'post-migration-event', 'post-migration-action',
    ));
    expect(appended.eventSequence).toBe(1);
    const fresh = await clientA.execute(
      "SELECT owner_id, tenant_id, actor_id, action_hash FROM action_receipt_events WHERE event_id = 'post-migration-event'",
    );
    expect(fresh.rows[0]).toMatchObject({
      owner_id: ownerId, tenant_id: tenantId, actor_id: 'actor-integration', action_hash: actionHash,
    });
    await appendActionReceiptEvent(eventInput('post-migration-started', 'post-migration-action', 'started'));
    await expect(appendActionReceiptEvent(eventInput(
      'post-migration-unverified', 'post-migration-action', 'unverified',
    ))).resolves.toMatchObject({ actionId: 'post-migration-action' });
  });

  it('serializes concurrent legacy schema upgrades across independent clients', async () => {
    await clientA.execute('DROP TABLE action_receipt_events');
    await clientA.execute('DROP TABLE action_receipt_sequences');
    await clientA.execute(`CREATE TABLE action_receipt_sequences (
      session_id TEXT PRIMARY KEY,
      last_sequence INTEGER NOT NULL DEFAULT 0
    )`);
    await clientA.execute(`CREATE TABLE action_receipt_events (
      event_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed')),
      event_sequence INTEGER NOT NULL
    )`);
    await clientA.execute(
      "INSERT INTO action_receipt_sequences (session_id, last_sequence) VALUES (?, 9)",
      [sessionId],
    );

    await Promise.all([
      initializeActionReceiptSchema(clientA),
      initializeActionReceiptSchema(clientB),
    ]);

    const sequenceInfo = await clientA.execute('PRAGMA table_info(action_receipt_sequences)');
    const primaryKey = sequenceInfo.rows
      .filter(row => Number(row.pk ?? row[5] ?? 0) > 0)
      .sort((a, b) => Number(a.pk ?? a[5] ?? 0) - Number(b.pk ?? b[5] ?? 0))
      .map(row => String(row.name ?? row[1] ?? ''));
    expect(primaryKey).toEqual(['owner_id', 'tenant_id', 'session_id']);

    const eventDdl = await clientA.execute(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'action_receipt_events'",
    );
    expect(String(eventDdl.rows[0]?.sql ?? '')).toContain("'unverified'");

    const first = await appendActionReceiptEvent(eventInput(
      'concurrent-migration-owner-a', 'action-owner-a', 'admitted', [],
      { ownerId: 'owner-a', tenantId: 'tenant-a', sessionId },
    ));
    const second = await appendActionReceiptEvent(eventInput(
      'concurrent-migration-owner-b', 'action-owner-b', 'admitted', [],
      { ownerId: 'owner-b', tenantId: 'tenant-b', sessionId },
    ));
    expect([first.eventSequence, second.eventSequence]).toEqual([1, 1]);

    const legacySequence = await clientA.execute(
      'SELECT owner_id, tenant_id, last_sequence FROM action_receipt_sequences WHERE session_id = ? AND owner_id IS NULL',
      [sessionId],
    );
    expect(Number(legacySequence.rows[0]?.last_sequence)).toBe(9);
  });

  it('allocates unique monotonic sequences across two independent concurrent libSQL clients', async () => {
    const results = await Promise.all([
      appendActionReceiptEvent(eventInput('concurrent-event-a', 'action-a')),
      appendActionReceiptEvent(eventInput('concurrent-event-b', 'action-b')),
    ]);

    expect(results.map(result => result.eventSequence).sort((a, b) => a - b)).toEqual([1, 2]);
    const persisted = await clientA.execute(`
      SELECT event_sequence FROM action_receipt_events
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      ORDER BY event_sequence ASC
    `, [ownerId, tenantId, sessionId]);
    expect(persisted.rows.map(row => Number(row.event_sequence))).toEqual([1, 2]);

    const lineage = await readActionReceiptLineage({ ownerId, tenantId, sessionId });
    expect(lineage).toMatchObject({
      valid: true,
      eventCount: 2,
      incompleteActionIds: ['action-a', 'action-b'],
    });
  });

  it('rolls back the allocated sequence when the event insert violates a real database constraint', async () => {
    const first = await appendActionReceiptEvent(eventInput('globally-unique-event', 'action-a'));
    expect(first.eventSequence).toBe(1);

    await expect(appendActionReceiptEvent(
      eventInput('globally-unique-event', 'action-b'),
    )).rejects.toThrow();

    const next = await appendActionReceiptEvent(eventInput('next-event', 'action-b'));
    expect(next.eventSequence).toBe(2);

    const persisted = await clientA.execute(`
      SELECT event_id, event_sequence FROM action_receipt_events
      WHERE owner_id = ? AND tenant_id = ? AND session_id = ?
      ORDER BY event_sequence ASC
    `, [ownerId, tenantId, sessionId]);
    expect(persisted.rows.map(row => [String(row.event_id), Number(row.event_sequence)])).toEqual([
      ['globally-unique-event', 1],
      ['next-event', 2],
    ]);
  });

  it('accepts only completed parents from the same owner, tenant, and session scope', async () => {
    await appendActionReceiptEvent(eventInput('parent-admitted', 'parent-action', 'admitted'));
    await appendActionReceiptEvent(eventInput('parent-started', 'parent-action', 'started'));
    await appendActionReceiptEvent(eventInput('parent-completed', 'parent-action', 'completed'));

    const child = await appendActionReceiptEvent(
      eventInput('child-admitted', 'child-action', 'admitted', ['parent-action']),
    );
    expect(child.eventSequence).toBe(4);

    await expect(appendActionReceiptEvent(eventInput(
      'cross-scope-child',
      'other-child',
      'admitted',
      ['parent-action'],
      { ownerId: 'other-owner', tenantId: 'other-tenant', sessionId },
    ))).rejects.toThrow('action_receipt_parent_not_completed');

    const lineage = await readActionReceiptLineage({ ownerId, tenantId, sessionId });
    expect(lineage).toMatchObject({
      valid: true,
      completedActionIds: ['parent-action'],
      incompleteActionIds: ['child-action'],
    });
  });
});
