import { beforeEach, describe, expect, it, vi } from 'vitest';

type StoredEvent = {
  event_id: string; owner_id: string; tenant_id: string; actor_id: string;
  session_id: string; action_id: string; event_sequence: number;
  event_type: string; action_hash: string; parent_action_ids: string;
  provenance_graph_hash: string; decision_receipt_id: string | null;
  coverage_status?: unknown;
};

const mocks = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('@/lib/db', () => ({ getClient: () => mocks.client }));

import { appendActionReceiptEvent, readActionReceiptLineage } from '@/lib/agents/action_receipt_store';

function makeClient() {
  const events: StoredEvent[] = [];
  const sequences = new Map<string, number>();
  const scopeKey = (owner: unknown, tenant: unknown, session: unknown) =>
    [owner, tenant, session].map(String).join('|');
  return {
    events,
    sequences,
    async execute({ sql, args }: { sql: string; args: unknown[] }) {
      if (sql.includes('WHERE owner_id = ? AND tenant_id = ? AND session_id = ?')) {
        return {
          rows: events.filter(row => row.owner_id === args[0]
            && row.tenant_id === args[1] && row.session_id === args[2]).map(row => ({
            event_id: row.event_id, owner_id: row.owner_id, tenant_id: row.tenant_id,
            session_id: row.session_id, action_id: row.action_id,
            event_sequence: row.event_sequence, event_type: row.event_type,
            action_hash: row.action_hash, parent_action_ids: row.parent_action_ids,
            provenance_graph_hash: row.provenance_graph_hash,
          })),
        };
      }
      throw new Error(`unhandled_read_sql:${sql}`);
    },
    async transaction() {
      const stagedEvents = [...events];
      const stagedSequences = new Map(sequences);
      let closed = false;
      return {
        async execute({ sql, args }: { sql: string; args: unknown[] }) {
          if (closed) throw new Error('transaction_closed');
          if (sql.includes('SELECT event_type, action_hash, parent_action_ids, provenance_graph_hash')) {
            return { rows: stagedEvents
              .filter(row => row.owner_id === args[0] && row.tenant_id === args[1]
                && row.session_id === args[2] && row.action_id === args[3])
              .sort((a, b) => a.event_sequence - b.event_sequence)
              .map(({ event_type, action_hash, parent_action_ids, provenance_graph_hash }) => ({
                event_type, action_hash, parent_action_ids, provenance_graph_hash,
              })) };
          }
          if (sql.includes("event_type = 'completed'") && sql.includes('action_id IN')) {
            const key = scopeKey(args[0], args[1], args[2]);
            const parents = new Set(args.slice(3).map(String));
            return { rows: stagedEvents
              .filter(row => scopeKey(row.owner_id, row.tenant_id, row.session_id) === key
                && row.event_type === 'completed' && parents.has(row.action_id))
              .map(row => ({ action_id: row.action_id })) };
          }
          if (sql.startsWith('INSERT OR IGNORE INTO action_receipt_sequences')) {
            const key = scopeKey(args[0], args[1], args[2]);
            if (!stagedSequences.has(key)) stagedSequences.set(key, 0);
            return { rowsAffected: 1, rows: [] };
          }
          if (sql.startsWith('UPDATE action_receipt_sequences')) {
            const key = scopeKey(args[0], args[1], args[2]);
            if (!stagedSequences.has(key)) return { rowsAffected: 0, rows: [] };
            stagedSequences.set(key, stagedSequences.get(key)! + 1);
            return { rowsAffected: 1, rows: [] };
          }
          if (sql.startsWith('SELECT last_sequence')) {
            return { rows: [{ last_sequence: stagedSequences.get(scopeKey(args[0], args[1], args[2])) }] };
          }
          if (sql.includes('INSERT INTO action_receipt_events')) {
            const [event_id, owner_id, tenant_id, actor_id, session_id, action_id,
              event_sequence, event_type, action_hash, parent_action_ids,
              provenance_graph_hash, decision_receipt_id] = args;
            if (stagedEvents.some(row => row.event_id === event_id
              || (row.owner_id === owner_id && row.tenant_id === tenant_id
                && row.session_id === session_id && row.event_sequence === event_sequence))) {
              throw new Error('unique_constraint');
            }
            stagedEvents.push({
              event_id: String(event_id), owner_id: String(owner_id), tenant_id: String(tenant_id),
              actor_id: String(actor_id), session_id: String(session_id), action_id: String(action_id),
              event_sequence: Number(event_sequence), event_type: String(event_type),
              action_hash: String(action_hash), parent_action_ids: String(parent_action_ids),
              provenance_graph_hash: String(provenance_graph_hash),
              decision_receipt_id: decision_receipt_id == null ? null : String(decision_receipt_id),
              coverage_status: args[18] ?? null,
            });
            return { rowsAffected: 1, rows: [] };
          }
          throw new Error(`unhandled_sql:${sql}`);
        },
        async commit() {
          closed = true;
          events.splice(0, events.length, ...stagedEvents);
          sequences.clear();
          for (const [key, value] of stagedSequences) sequences.set(key, value);
        },
        async rollback() { closed = true; },
      };
    },
  };
}

const digest = 'a'.repeat(64);
const scopeKey = 'owner-a|tenant-a|session-a';
const scope = { ownerId: 'owner-a', tenantId: 'tenant-a', sessionId: 'session-a' };
const input = (overrides: Partial<Parameters<typeof appendActionReceiptEvent>[0]> = {}) => ({
  eventId: 'event-1',
  ...scope,
  actorId: 'actor-a',
  actionId: 'action-a',
  eventType: 'admitted' as const,
  actionHash: digest,
  parentActionIds: [],
  provenanceGraphHash: 'b'.repeat(64),
  ...overrides,
});

describe('atomic action receipt event store', () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    mocks.client = client;
  });

  it('allocates a monotonic sequence within an owner/tenant/session scope', async () => {
    const admitted = await appendActionReceiptEvent(input());
    const started = await appendActionReceiptEvent(input({ eventId: 'event-2', eventType: 'started' }));
    const completed = await appendActionReceiptEvent(input({ eventId: 'event-3', eventType: 'completed' }));
    expect([admitted.eventSequence, started.eventSequence, completed.eventSequence]).toEqual([1, 2, 3]);
    expect(client.events).toHaveLength(3);
  });

  it('isolates counters across owners, tenants and sessions', async () => {
    const first = await appendActionReceiptEvent(input());
    const second = await appendActionReceiptEvent(input({
      eventId: 'event-b', ownerId: 'owner-b', tenantId: 'tenant-b',
      sessionId: 'session-b', actionId: 'action-b',
    }));
    expect(first.eventSequence).toBe(1);
    expect(second.eventSequence).toBe(1);
    expect(client.sequences.get(scopeKey)).toBe(1);
    expect(client.sequences.get('owner-b|tenant-b|session-b')).toBe(1);
  });

  it('requires parent actions to have completed in the same owner/tenant/session scope', async () => {
    await appendActionReceiptEvent(input());
    await appendActionReceiptEvent(input({ eventId: 'event-2', eventType: 'started' }));
    await appendActionReceiptEvent(input({ eventId: 'event-3', eventType: 'completed' }));
    const child = await appendActionReceiptEvent(input({
      eventId: 'event-4', actionId: 'action-child', parentActionIds: ['action-a'],
    }));
    expect(child.eventSequence).toBe(4);
    await expect(appendActionReceiptEvent(input({
      eventId: 'event-5', actionId: 'action-other', parentActionIds: ['missing-parent'],
    }))).rejects.toThrow('action_receipt_parent_not_completed');
    await expect(appendActionReceiptEvent(input({
      eventId: 'event-6', ownerId: 'owner-b', tenantId: 'tenant-b',
      sessionId: 'session-b', actionId: 'cross-scope-child', parentActionIds: ['action-a'],
    }))).rejects.toThrow('action_receipt_parent_not_completed');
    expect(client.sequences.get(scopeKey)).toBe(4);
  });

  it('rolls back the sequence increment when event insertion fails', async () => {
    await appendActionReceiptEvent(input());
    await expect(appendActionReceiptEvent(input({
      eventId: 'event-1', actionId: 'action-other',
    }))).rejects.toThrow('unique_constraint');
    expect(client.sequences.get(scopeKey)).toBe(1);
    expect(client.events).toHaveLength(1);
  });

  it('rejects invalid lifecycle transitions without allocating a sequence', async () => {
    await appendActionReceiptEvent(input());
    await expect(appendActionReceiptEvent(input({
      eventId: 'event-2', eventType: 'completed',
    }))).rejects.toThrow('action_receipt_lifecycle_transition_invalid');
    expect(client.sequences.get(scopeKey)).toBe(1);
  });

  it('allows unverified as a terminal event but never as a completed parent', async () => {
    await appendActionReceiptEvent(input());
    await appendActionReceiptEvent(input({ eventId: 'event-2', eventType: 'started' }));
    await appendActionReceiptEvent(input({ eventId: 'event-3', eventType: 'unverified' }));
    await expect(appendActionReceiptEvent(input({
      eventId: 'event-4', actionId: 'action-child', parentActionIds: ['action-a'],
    }))).rejects.toThrow('action_receipt_parent_not_completed');
    const lineage = await readActionReceiptLineage(scope);
    expect(lineage).toMatchObject({
      valid: true, completedActionIds: [], unverifiedActionIds: ['action-a'], incompleteActionIds: [],
    });
  });

  it('rejects provenance graph digest changes within one action lifecycle', async () => {
    await appendActionReceiptEvent(input());
    await expect(appendActionReceiptEvent(input({
      eventId: 'event-2', eventType: 'started', provenanceGraphHash: 'c'.repeat(64),
    }))).rejects.toThrow('action_receipt_provenance_graph_hash_changed');
    expect(client.sequences.get(scopeKey)).toBe(1);
    expect(client.events).toHaveLength(1);
  });

  it('fails closed when the database client has no transaction support', async () => {
    mocks.client = { execute: vi.fn() };
    await expect(appendActionReceiptEvent(input())).rejects.toThrow('action_receipt_transaction_required');
  });

  it('rejects malformed hashes and noncanonical parent identifiers', async () => {
    await expect(appendActionReceiptEvent(input({ actionHash: 'not-a-digest' })))
      .rejects.toThrow('action_receipt_digest_invalid');
    await expect(appendActionReceiptEvent(input({ parentActionIds: ['z', 'a'] })))
      .rejects.toThrow('action_receipt_parent_ids_not_canonical');
  });

  it('reads and validates only the requested owner/tenant/session receipt stream', async () => {
    await appendActionReceiptEvent(input());
    await appendActionReceiptEvent(input({ eventId: 'event-2', eventType: 'started' }));
    await appendActionReceiptEvent(input({ eventId: 'event-3', eventType: 'completed' }));
    mocks.client = {
      async execute({ sql, args }: { sql: string; args: unknown[] }) {
        expect(sql).toContain('WHERE owner_id = ? AND tenant_id = ? AND session_id = ?');
        expect(args).toEqual(['owner-a', 'tenant-a', 'session-a']);
        return {
          rows: client.events.filter(row => row.owner_id === args[0]
            && row.tenant_id === args[1] && row.session_id === args[2]).map(row => ({
            event_id: row.event_id, owner_id: row.owner_id, tenant_id: row.tenant_id,
            session_id: row.session_id, action_id: row.action_id,
            event_sequence: row.event_sequence, event_type: row.event_type,
            action_hash: row.action_hash, parent_action_ids: row.parent_action_ids,
            provenance_graph_hash: row.provenance_graph_hash,
          })),
        };
      },
    };
    const result = await readActionReceiptLineage(scope);
    expect(result.valid).toBe(true);
    expect(result.completedActionIds).toEqual(['action-a']);
    expect(result.eventCount).toBe(3);
  });

  it('rejects malformed persisted parent JSON rather than trusting the read path', async () => {
    mocks.client = {
      async execute() {
        return { rows: [{
          event_id: 'event-1', owner_id: 'owner-a', tenant_id: 'tenant-a',
          session_id: 'session-a', action_id: 'action-a', event_sequence: 1,
          event_type: 'admitted', action_hash: 'a'.repeat(64),
          parent_action_ids: '{malformed', provenance_graph_hash: 'b'.repeat(64),
        }] };
      },
    };
    const result = await readActionReceiptLineage(scope);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('event_fields_invalid');
  });
});
