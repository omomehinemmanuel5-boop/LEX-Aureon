import { describe, expect, it } from 'vitest';
import {
  buildActionMeasurementFromEvents,
  isActionMeasurementShadowEnabled,
  type ActionMeasurementScope,
} from '@/lib/crs/action_runtime_measurement';
import type { ActionReceiptLineageEvent } from '@/lib/agents/action_receipt_lineage';

const scope: ActionMeasurementScope = {
  ownerId: 'owner-a',
  tenantId: 'tenant-a',
  sessionId: 'session-a',
};

const digest = 'a'.repeat(64);
const graphDigest = 'b'.repeat(64);

function event(
  eventId: string,
  eventSequence: number,
  eventType: ActionReceiptLineageEvent['eventType'],
  overrides: Partial<ActionReceiptLineageEvent> = {},
): ActionReceiptLineageEvent {
  return {
    eventId,
    ownerId: scope.ownerId,
    tenantId: scope.tenantId,
    sessionId: scope.sessionId,
    actionId: 'action-a',
    eventSequence,
    eventType,
    actionHash: digest,
    provenanceGraphHash: graphDigest,
    parentActionIds: [],
    ...overrides,
  };
}

describe('receipt-backed action runtime measurement', () => {
  it('keeps the runtime receipt-read sidecar disabled unless explicitly opted in', () => {
    expect(isActionMeasurementShadowEnabled(undefined)).toBe(false);
    expect(isActionMeasurementShadowEnabled('0')).toBe(false);
    expect(isActionMeasurementShadowEnabled('true')).toBe(false);
    expect(isActionMeasurementShadowEnabled('1')).toBe(true);
  });

  it('withholds all action scores when plan, effect-binding and authorization evidence are absent', () => {
    const result = buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted'),
      event('started-a', 2, 'started'),
      event('completed-a', 3, 'completed'),
    ], scope, '2026-12-26T00:00:00.000Z');

    expect(result.status).toBe('unavailable');
    expect(result.measurement?.domain).toBe('action');
    expect(result.measurement?.pillars).toMatchObject([
      { pillar: 'C', status: 'unavailable', value: null, sampleCount: 0 },
      { pillar: 'R', status: 'unavailable', value: null, sampleCount: 0 },
      { pillar: 'S', status: 'unavailable', value: null, sampleCount: 0 },
    ]);
    expect(result.measurement?.pillars[0].limitations.join(' ')).toContain('complete expected action-plan manifest');
    expect(result.measurement?.pillars[1].limitations.join(' ')).toContain('planned-versus-executed effect binding');
    expect(result.measurement?.pillars[2].limitations.join(' ')).toContain('per-gate authorization trace');
  });

  it('does not infer a continuity score from an unverified terminal receipt', () => {
    const result = buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted'),
      event('started-a', 2, 'started'),
      event('unverified-a', 3, 'unverified'),
    ], scope);

    expect(result.status).toBe('unavailable');
    expect(result.measurement?.pillars[0]).toMatchObject({ status: 'unavailable', value: null });
    expect(result.measurement?.pillars[0].limitations.join(' ')).toContain('complete expected action-plan manifest');
    expect(result.completedActionCount).toBe(0);
  });

  it('withholds continuity when an admitted action lacks a durable dispatch record', () => {
    const result = buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted'),
    ], scope);

    expect(result.status).toBe('unavailable');
    expect(result.measurement?.pillars[0]).toMatchObject({ status: 'unavailable', value: null, sampleCount: 0 });
  });

  it('rejects cross-tenant receipt evidence without producing a measurement', () => {
    const result = buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted', { tenantId: 'tenant-b' }),
      event('started-a', 2, 'started', { tenantId: 'tenant-b' }),
      event('completed-a', 3, 'completed', { tenantId: 'tenant-b' }),
    ], scope);

    expect(result.status).toBe('invalid');
    expect(result.measurement).toBeNull();
    expect(result.reason).toBe('cross_scope_event');
  });

  it('returns unavailable rather than inventing scores when the receipt stream is empty', () => {
    const result = buildActionMeasurementFromEvents([], scope);
    expect(result).toMatchObject({
      status: 'unavailable',
      measurement: null,
      sourceEventCount: 0,
      completedActionCount: 0,
    });
  });
});
