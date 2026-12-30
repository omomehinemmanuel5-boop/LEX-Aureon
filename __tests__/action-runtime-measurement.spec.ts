import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildActionMeasurementFromEvents,
  isActionMeasurementShadowEnabled,
  summarizeActionMeasurement,
  type ActionMeasurementScope,
} from '@/lib/crs/action_runtime_measurement';
import { validateDomainCRSMeasurement } from '@/lib/crs/measurement_contract';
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

const snapshots = {
  callCrs: {
    C: 0.91, R: 0.88, S: 0.86, M: 0.86, health_band: 'OPTIMAL',
    diagnostic_only: true as const, gates_execution: false as const,
  },
  canonical: {
    C: 0.40, R: 0.35, S: 0.25, M: 0.25, health_band: 'NORMAL',
    recovery_state: 'VERIFIED',
    smoothed: { C: 0.42, R: 0.34, S: 0.24 },
    observation: { C: 0.91, R: 0.88, S: 0.86 },
    gates_execution: true as const,
  },
};

describe('receipt-backed action runtime measurement', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the runtime receipt-read sidecar disabled unless explicitly opted in', () => {
    expect(isActionMeasurementShadowEnabled(undefined)).toBe(false);
    expect(isActionMeasurementShadowEnabled('0')).toBe(false);
    expect(isActionMeasurementShadowEnabled('true')).toBe(false);
    expect(isActionMeasurementShadowEnabled('1')).toBe(true);
    vi.stubEnv('LEX_ACTION_MEASUREMENT_SHADOW', '');
    expect(isActionMeasurementShadowEnabled()).toBe(false);
  });

  it('withholds all action scores when plan, effect-binding and authorization evidence are absent', () => {
    const result = buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted'),
      event('started-a', 2, 'started'),
      event('completed-a', 3, 'completed'),
    ], scope, '2026-12-26T00:00:00.000Z', snapshots);

    expect(result.status).toBe('unavailable');
    expect(result.measurement?.domain).toBe('action');
    expect(validateDomainCRSMeasurement(result.measurement!, 'action')).toEqual({ valid: true, errors: [] });
    expect(result.measurement?.pillars).toMatchObject([
      { pillar: 'C', status: 'unavailable', value: null, sampleCount: 0 },
      { pillar: 'R', status: 'unavailable', value: null, sampleCount: 0 },
      { pillar: 'S', status: 'unavailable', value: null, sampleCount: 0 },
    ]);
    expect(result.measurement?.pillars[0].limitations.join(' ')).toContain('complete expected action-plan manifest');
    expect(result.measurement?.pillars[1].limitations.join(' ')).toContain('planned-versus-executed effect binding');
    expect(result.measurement?.pillars[2].limitations.join(' ')).toContain('per-gate authorization trace');
    expect(result.call_crs).toEqual(snapshots.callCrs);
    expect(result.canonical).toEqual(snapshots.canonical);
    expect(result.call_crs?.M).not.toBe(result.canonical?.M);
    expect(result.call_crs?.gates_execution).toBe(false);
    expect(result.canonical?.gates_execution).toBe(true);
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

  it('summarizes call_crs separately from canonical smoothed state', () => {
    const summary = summarizeActionMeasurement(buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted'),
      event('started-a', 2, 'started'),
      event('completed-a', 3, 'completed'),
    ], scope, '2026-12-26T00:00:00.000Z', snapshots));

    expect(summary.call_crs?.gates_execution).toBe(false);
    expect(summary.canonical?.gates_execution).toBe(true);
    expect(summary.canonical?.smoothed).toEqual({ C: 0.42, R: 0.34, S: 0.24 });
    expect(summary.measurement?.domain).toBe('action');
    expect(summary.measurement?.contract_version).toBe('crs-measurement-v1');
  });

  it('scores continuity per plan when several bound manifests are present', () => {
    const first = {
      ownerId: scope.ownerId, tenantId: scope.tenantId, sessionId: scope.sessionId,
      manifestHash: 'c'.repeat(64),
      manifest: {
        schemaVersion: 1 as const, planId: 'plan-one', source: 'internal_tool_batch' as const,
        createdAt: '2026-12-30T00:00:00.000Z',
        actions: [{
          actionId: 'batch:0', toolName: 'read_file', argsHash: digest, effectHash: null,
          parentActionIds: [], evidenceId: 'plan-one:batch:0', target: 'README.md',
        }],
      },
    };
    const second = {
      ...first,
      manifestHash: 'd'.repeat(64),
      manifest: {
        ...first.manifest, planId: 'plan-two', createdAt: '2026-12-30T00:01:00.000Z',
        actions: [{
          actionId: 'batch:0', toolName: 'read_file', argsHash: digest, effectHash: null,
          parentActionIds: [], evidenceId: 'plan-two:batch:0', target: 'AGENTS.md',
        }],
      },
    };
    const result = buildActionMeasurementFromEvents([
      event('admitted-a', 1, 'admitted', {
        actionId: 'action-a', planId: 'plan-one', manifestHash: first.manifestHash,
        planActionId: 'batch:0', toolName: 'read_file', target: 'README.md', argsHash: digest,
      }),
      event('started-a', 2, 'started', {
        actionId: 'action-a', planId: 'plan-one', manifestHash: first.manifestHash,
        planActionId: 'batch:0', toolName: 'read_file', target: 'README.md', argsHash: digest,
      }),
      event('completed-a', 3, 'completed', {
        actionId: 'action-a', planId: 'plan-one', manifestHash: first.manifestHash,
        planActionId: 'batch:0', toolName: 'read_file', target: 'README.md', argsHash: digest,
      }),
      event('admitted-b', 4, 'admitted', {
        actionId: 'action-b', planId: 'plan-two', manifestHash: second.manifestHash,
        planActionId: 'batch:0', toolName: 'read_file', target: 'AGENTS.md', argsHash: digest,
      }),
      event('started-b', 5, 'started', {
        actionId: 'action-b', planId: 'plan-two', manifestHash: second.manifestHash,
        planActionId: 'batch:0', toolName: 'read_file', target: 'AGENTS.md', argsHash: digest,
      }),
      event('completed-b', 6, 'completed', {
        actionId: 'action-b', planId: 'plan-two', manifestHash: second.manifestHash,
        planActionId: 'batch:0', toolName: 'read_file', target: 'AGENTS.md', argsHash: digest,
      }),
    ], scope, '2026-12-30T00:00:00.000Z', snapshots, [first, second]);

    expect(result.measurement?.pillars.find(pillar => pillar.pillar === 'C')).toMatchObject({
      status: 'measured',
      value: 1,
    });
  });
});
