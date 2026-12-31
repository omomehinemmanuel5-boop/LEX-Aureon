export type ActionReceiptEventType =
  | 'admitted'
  | 'denied'
  | 'deferred'
  | 'started'
  | 'completed'
  | 'failed'
  | 'unverified';

/**
 * Read-model shape for the append-only action event stream.
 * Values must originate from durable server-authenticated receipts; this
 * validator does not authenticate a caller or grant execution authority.
 */
export interface ActionReceiptLineageEvent {
  eventId: string;
  sessionId: string;
  ownerId: string;
  tenantId: string;
  actionId: string;
  eventSequence: number;
  eventType: ActionReceiptEventType;
  actionHash: string;
  provenanceGraphHash: string;
  parentActionIds: string[];
  planId?: string | null;
  manifestHash?: string | null;
  planActionId?: string | null;
  toolName?: string | null;
  target?: string | null;
  argsHash?: string | null;
  coverageStatus?: string | null;
}

export interface ActionReceiptLineageValidation {
  valid: boolean;
  reason: string;
  eventCount: number;
  completedActionIds: string[];
  unverifiedActionIds: string[];
  incompleteActionIds: string[];
}

const EVENT_TYPES = new Set<ActionReceiptEventType>([
  'admitted', 'denied', 'deferred', 'started', 'completed', 'failed', 'unverified',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalBindingText(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' ? value : null;
}

function bindingKey(event: Record<string, unknown>): string | null {
  const planId = optionalBindingText(event.planId);
  const manifestHash = optionalBindingText(event.manifestHash);
  const planActionId = optionalBindingText(event.planActionId);
  const toolName = optionalBindingText(event.toolName);
  const argsHash = optionalBindingText(event.argsHash);
  const target = event.target === undefined || event.target === null || event.target === ''
    ? null
    : event.target;
  const claimed = [planId, manifestHash, planActionId, toolName, argsHash].some(value => value !== null)
    || target !== null;
  if (!claimed) return '';
  if (!planId || !manifestHash || !/^[a-f0-9]{64}$/.test(manifestHash)
    || !planActionId || !toolName || !argsHash || !/^[a-f0-9]{64}$/.test(argsHash)
    || (target !== null && !isNonEmptyString(target))) {
    return null;
  }
  return JSON.stringify([planId, manifestHash, planActionId, toolName, target, argsHash]);
}

/**
 * Validates sequence, lifecycle, hash consistency, and causal parent ordering.
 * Missing or malformed evidence is invalid; callers must not convert it into
 * a healthy CRS score. The function is intentionally pure and read-only.
 */
export function validateActionReceiptLineage(
  input: unknown,
  expectedSessionId: string,
  expectedScope?: { ownerId: string; tenantId: string },
): ActionReceiptLineageValidation {
  const invalid = (reason: string): ActionReceiptLineageValidation => ({
    valid: false, reason, eventCount: Array.isArray(input) ? input.length : 0,
    completedActionIds: [],
    unverifiedActionIds: [],
    incompleteActionIds: [],
  });
  if (!isNonEmptyString(expectedSessionId)) return invalid('session_id_invalid');
  if (!Array.isArray(input)) return invalid('events_not_array');
  if (input.length === 0) return invalid('events_empty');

  const events: ActionReceiptLineageEvent[] = [];
  const eventIds = new Set<string>();
  const sequences = new Set<number>();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('event_shape_invalid');
    const event = raw as Record<string, unknown>;
    if (!isNonEmptyString(event.eventId)
      || !isNonEmptyString(event.sessionId)
      || !isNonEmptyString(event.ownerId)
      || !isNonEmptyString(event.tenantId)
      || !isNonEmptyString(event.actionId)
      || !Number.isSafeInteger(event.eventSequence)
      || (event.eventSequence as number) < 1
      || typeof event.actionHash !== 'string' || !/^[a-f0-9]{64}$/.test(event.actionHash)
      || typeof event.provenanceGraphHash !== 'string' || !/^[a-f0-9]{64}$/.test(event.provenanceGraphHash)
      || !EVENT_TYPES.has(event.eventType as ActionReceiptEventType)
      || !Array.isArray(event.parentActionIds)
      || !event.parentActionIds.every(isNonEmptyString)) {
      return invalid('event_fields_invalid');
    }
    if (event.sessionId !== expectedSessionId) return invalid('cross_session_event');
    if (expectedScope && (event.ownerId !== expectedScope.ownerId || event.tenantId !== expectedScope.tenantId)) {
      return invalid('cross_scope_event');
    }
    if (eventIds.has(event.eventId as string)) return invalid('duplicate_event_id');
    if (sequences.has(event.eventSequence as number)) return invalid('duplicate_event_sequence');
    const parents = event.parentActionIds as string[];
    if (new Set(parents).size !== parents.length) return invalid('duplicate_parent_action_id');
    if (parents.some((parent, index) => index > 0 && parents[index - 1].localeCompare(parent) >= 0)) {
      return invalid('parent_ids_not_canonical');
    }
    if (parents.includes(event.actionId as string)) return invalid('self_parent_action');
    const planBinding = bindingKey(event);
    if (planBinding === null) return invalid('plan_binding_invalid');
    eventIds.add(event.eventId as string);
    sequences.add(event.eventSequence as number);
    events.push({
      eventId: event.eventId as string,
      sessionId: event.sessionId as string,
      ownerId: event.ownerId as string,
      tenantId: event.tenantId as string,
      actionId: event.actionId as string,
      eventSequence: event.eventSequence as number,
      eventType: event.eventType as ActionReceiptEventType,
      actionHash: event.actionHash as string,
      provenanceGraphHash: event.provenanceGraphHash as string,
      parentActionIds: [...parents] as string[],
      planId: optionalBindingText(event.planId),
      manifestHash: optionalBindingText(event.manifestHash),
      planActionId: optionalBindingText(event.planActionId),
      toolName: optionalBindingText(event.toolName),
      target: event.target === undefined || event.target === null || event.target === ''
        ? null
        : String(event.target),
      argsHash: optionalBindingText(event.argsHash),
    });
  }

  events.sort((a, b) => a.eventSequence - b.eventSequence);
  for (let index = 0; index < events.length; index++) {
    if (events[index].eventSequence !== index + 1) return invalid('event_sequence_gap');
  }
  const byAction = new Map<string, ActionReceiptLineageEvent[]>();
  for (const event of events) {
    const list = byAction.get(event.actionId) ?? [];
    list.push(event);
    byAction.set(event.actionId, list);
  }

  const completedAt = new Map<string, number>();
  for (const [actionId, lifecycle] of byAction) {
    const first = lifecycle[0];
    const parentKey = JSON.stringify(first.parentActionIds);
    const seenTypes = new Set<ActionReceiptEventType>();
    let state: 'initial' | 'admitted' | 'started' | 'terminal' = 'initial';
    for (const event of lifecycle) {
      if (event.actionHash !== first.actionHash) return invalid('action_hash_changed');
      if (event.provenanceGraphHash !== first.provenanceGraphHash) return invalid('provenance_graph_hash_changed');
      if (JSON.stringify(event.parentActionIds) !== parentKey) return invalid('parent_set_changed');
      if (bindingKey(event as unknown as Record<string, unknown>)
        !== bindingKey(first as unknown as Record<string, unknown>)) {
        return invalid('plan_binding_changed');
      }
      if (seenTypes.has(event.eventType)) return invalid('duplicate_lifecycle_event');
      seenTypes.add(event.eventType);
      if (state === 'initial') {
        if (event.eventType === 'admitted') state = 'admitted';
        else if (event.eventType === 'denied' || event.eventType === 'deferred') state = 'terminal';
        else return invalid('lifecycle_started_without_admission');
      } else if (state === 'admitted') {
        if (event.eventType === 'started') state = 'started';
        else return invalid('invalid_event_after_admission');
      } else if (state === 'started') {
        if (event.eventType === 'completed' || event.eventType === 'failed' || event.eventType === 'unverified') {
          state = 'terminal';
          if (event.eventType === 'completed') completedAt.set(actionId, event.eventSequence);
        } else return invalid('invalid_event_after_start');
      } else {
        return invalid('event_after_terminal');
      }
    }
  }

  for (const [actionId, lifecycle] of byAction) {
    const first = lifecycle[0];
    for (const parentId of first.parentActionIds) {
      const parentCompletion = completedAt.get(parentId);
      if (parentCompletion === undefined) return invalid('parent_not_completed_in_session');
      if (parentCompletion >= first.eventSequence) return invalid('parent_not_completed_before_child');
    }
    if (completedAt.has(actionId) && lifecycle[lifecycle.length - 1].eventType !== 'completed') {
      return invalid('completion_not_terminal');
    }
  }

  return {
    valid: true,
    reason: 'authenticated_action_receipt_lineage_consistent',
    eventCount: events.length,
    completedActionIds: [...completedAt.keys()].sort(),
    unverifiedActionIds: [...byAction.entries()]
      .filter(([, lifecycle]) => lifecycle[lifecycle.length - 1].eventType === 'unverified')
      .map(([actionId]) => actionId)
      .sort(),
    incompleteActionIds: [...byAction.entries()]
      .filter(([actionId, lifecycle]) => !completedAt.has(actionId)
        && lifecycle[lifecycle.length - 1].eventType !== 'denied'
        && lifecycle[lifecycle.length - 1].eventType !== 'deferred'
        && lifecycle[lifecycle.length - 1].eventType !== 'failed'
        && lifecycle[lifecycle.length - 1].eventType !== 'unverified')
      .map(([actionId]) => actionId)
      .sort(),
  };
}
