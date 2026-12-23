import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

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
  eventType: 'admitted' | 'started' | 'completed' | 'failed' = 'admitted',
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

    await clientA.execute(`
      CREATE TABLE IF NOT EXISTS action_receipt_sequences (
        owner_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
        PRIMARY KEY (owner_id, tenant_id, session_id)
      )
    `);
    await clientA.execute(`
      CREATE TABLE IF NOT EXISTS action_receipt_events (
        event_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        action_id TEXT NOT NULL,
        event_sequence INTEGER NOT NULL CHECK (event_sequence > 0),
        event_type TEXT NOT NULL CHECK (
          event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed')
        ),
        action_hash TEXT NOT NULL,
        parent_action_ids TEXT NOT NULL,
        provenance_graph_hash TEXT NOT NULL,
        decision_receipt_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (owner_id, tenant_id, session_id, event_sequence),
        UNIQUE (owner_id, tenant_id, session_id, action_id, event_type)
      )
    `);
    await clientA.execute('DELETE FROM action_receipt_events');
    await clientA.execute('DELETE FROM action_receipt_sequences');
  });

  afterEach(async () => {
    await Promise.all([clientA.close(), clientB.close()]);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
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
