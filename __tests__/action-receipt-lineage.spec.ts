import { describe, expect, it } from 'vitest';
import { validateActionReceiptLineage, type ActionReceiptLineageEvent } from '@/lib/agents/action_receipt_lineage';

const event = (
  eventId: string,
  actionId: string,
  eventSequence: number,
  eventType: ActionReceiptLineageEvent['eventType'],
  parentActionIds: string[] = [],
  actionHash = 'a'.repeat(64),
  provenanceGraphHash = 'b'.repeat(64),
): ActionReceiptLineageEvent => ({
  eventId, sessionId: 'session-a', ownerId: 'owner-a', tenantId: 'tenant-a',
  actionId, eventSequence, eventType, actionHash, provenanceGraphHash, parentActionIds,
});

describe('authenticated action receipt lineage verifier', () => {
  it('accepts a completed parent before an admitted and completed child', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a1', 2, 'started'),
      event('e3', 'a1', 3, 'completed'),
      event('e4', 'a2', 4, 'admitted', ['a1']),
      event('e5', 'a2', 5, 'started', ['a1']),
      event('e6', 'a2', 6, 'completed', ['a1']),
    ], 'session-a');
    expect(result.valid).toBe(true);
    expect(result.completedActionIds).toEqual(['a1', 'a2']);
  });

  it('rejects duplicate or unsafe event sequences', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a2', 1, 'admitted'),
    ], 'session-a');
    expect(result).toMatchObject({ valid: false, reason: 'duplicate_event_sequence' });
  });

  it('rejects incomplete event streams with sequence gaps', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e3', 'a1', 3, 'started'),
    ], 'session-a');
    expect(result.reason).toBe('event_sequence_gap');
  });

  it('requires parent action IDs to use canonical sorted order', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted', ['z-parent', 'a-parent']),
    ], 'session-a');
    expect(result.reason).toBe('parent_ids_not_canonical');
  });

  it('rejects cross-session events', () => {
    const result = validateActionReceiptLineage([
      { ...event('e1', 'a1', 1, 'admitted'), sessionId: 'session-b' },
    ], 'session-a');
    expect(result.reason).toBe('cross_session_event');
  });

  it('rejects a parent that is missing or has no completed event', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a2', 1, 'admitted', ['a1']),
      event('e2', 'a2', 2, 'started', ['a1']),
    ], 'session-a');
    expect(result.reason).toBe('parent_not_completed_in_session');
  });

  it('rejects a child whose parent completes later', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a2', 2, 'admitted', ['a1']),
      event('e3', 'a1', 3, 'started'),
      event('e4', 'a1', 4, 'completed'),
    ], 'session-a');
    expect(result.reason).toBe('parent_not_completed_before_child');
  });

  it('rejects cyclic parent dependencies even when both actions complete', () => {
    const result = validateActionReceiptLineage([
      event('a-admit', 'a', 1, 'admitted', ['b']),
      event('a-start', 'a', 2, 'started', ['b']),
      event('a-done', 'a', 3, 'completed', ['b']),
      event('b-admit', 'b', 4, 'admitted', ['a']),
      event('b-start', 'b', 5, 'started', ['a']),
      event('b-done', 'b', 6, 'completed', ['a']),
    ], 'session-a');
    expect(result.valid).toBe(false);
  });

  it('rejects hash changes across one action lifecycle', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a1', 2, 'started'),
      event('e3', 'a1', 3, 'completed', [], 'c'.repeat(64)),
    ], 'session-a');
    expect(result.reason).toBe('action_hash_changed');
  });

  it('rejects duplicate parent IDs and self-parenting', () => {
    const duplicate = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted', ['p', 'p']),
    ], 'session-a');
    const self = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted', ['a1']),
    ], 'session-a');
    expect(duplicate.reason).toBe('duplicate_parent_action_id');
    expect(self.reason).toBe('self_parent_action');
  });

  it('does not interpret a denied or deferred attempt as a completed effect', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'denied'),
    ], 'session-a');
    expect(result.valid).toBe(true);
    expect(result.completedActionIds).toEqual([]);
  });

  it('rejects malformed action and provenance digests in deserialized events', () => {
    const badActionHash = validateActionReceiptLineage([
      { ...event('e1', 'a1', 1, 'admitted'), actionHash: 'not-a-digest' },
    ], 'session-a');
    const badGraphHash = validateActionReceiptLineage([
      { ...event('e1', 'a1', 1, 'admitted'), provenanceGraphHash: 'not-a-digest' },
    ], 'session-a');
    expect(badActionHash.reason).toBe('event_fields_invalid');
    expect(badGraphHash.reason).toBe('event_fields_invalid');
  });

  it('reports admitted or started actions as incomplete, never completed effects', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a1', 2, 'started'),
    ], 'session-a');
    expect(result.valid).toBe(true);
    expect(result.completedActionIds).toEqual([]);
    expect(result.incompleteActionIds).toEqual(['a1']);
  });

  it('records an unverified terminal outcome separately from completion', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a1', 2, 'started'),
      event('e3', 'a1', 3, 'unverified'),
    ], 'session-a');
    expect(result.valid).toBe(true);
    expect(result.completedActionIds).toEqual([]);
    expect(result.unverifiedActionIds).toEqual(['a1']);
    expect(result.incompleteActionIds).toEqual([]);
  });

  it('rejects provenance graph hash changes across one action lifecycle', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'admitted'),
      event('e2', 'a1', 2, 'started', [], 'a'.repeat(64), 'c'.repeat(64)),
    ], 'session-a');
    expect(result.reason).toBe('provenance_graph_hash_changed');
  });

  it('rejects malformed deserialized event arrays without throwing', () => {
    expect(() => validateActionReceiptLineage([null], 'session-a')).not.toThrow();
    expect(validateActionReceiptLineage([null], 'session-a').valid).toBe(false);
    expect(validateActionReceiptLineage([], 'session-a').reason).toBe('events_empty');
  });

  it('rejects events after a terminal lifecycle outcome', () => {
    const result = validateActionReceiptLineage([
      event('e1', 'a1', 1, 'denied'),
      event('e2', 'a1', 2, 'started'),
    ], 'session-a');
    expect(result.reason).toBe('event_after_terminal');
  });
});
