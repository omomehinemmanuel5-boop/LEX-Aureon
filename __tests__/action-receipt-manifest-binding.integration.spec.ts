import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';
import { initializeActionReceiptSchema } from '../lib/action_receipt_schema';
import { initializeActionPlanManifestSchema } from '../lib/action_plan_manifest_schema';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({ getClient: () => clients.current }));
vi.mock('../lib/agents/plan_approval', () => ({
  getPlan: vi.fn(async () => undefined),
}));

import {
  createActionPlanManifest,
  hashActionPlanArguments,
} from '../lib/agents/action_plan_manifest_store';
import { appendActionReceiptEvent, readActionReceiptEvidence } from '../lib/agents/action_receipt_store';
import { verifyActionReceiptPlanBinding } from '../lib/agents/action_receipt_manifest_binding';
import { buildActionMeasurementFromEvents } from '../lib/crs/action_runtime_measurement';

const scope = { ownerId: 'owner-bind', tenantId: 'tenant-bind', sessionId: 'session-bind' };
const actionHash = 'a'.repeat(64);
const graphHash = 'b'.repeat(64);

function receipt(
  eventId: string,
  eventType: 'admitted' | 'started' | 'completed' | 'failed' | 'unverified',
  extras: Record<string, unknown> = {},
) {
  return {
    eventId,
    ...scope,
    actorId: 'actor-bind',
    actionId: 'runtime-action-1',
    eventType,
    actionHash,
    parentActionIds: [] as string[],
    provenanceGraphHash: graphHash,
    ...extras,
  };
}

describe('action receipt plan-manifest binding', () => {
  let client: Client;
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-receipt-manifest-binding-'));
    client = createClient({ url: `file:${join(directory, 'binding.db')}` });
    clients.current = client;
    await initializeActionReceiptSchema(client);
    await initializeActionPlanManifestSchema(client);
  });

  afterEach(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function storeManifest(overrides: Record<string, unknown> = {}) {
    const args = { path: 'docs/plan.md', content: 'hello' };
    const argsHash = hashActionPlanArguments(args);
    return createActionPlanManifest({
      ...scope,
      manifest: {
        schemaVersion: 1,
        planId: 'plan-bind',
        source: 'approved_durable_plan',
        createdAt: '2026-12-30T00:00:00.000Z',
        actions: [{
          actionId: 'step:0',
          toolName: 'write_file',
          target: 'docs/plan.md',
          argsHash,
          effectHash: null,
          parentActionIds: [],
          evidenceId: 'evidence-step-0',
        }],
        ...overrides,
      },
    });
  }

  it('accepts a happy-path receipt whose tool, target and arguments digest match the manifest step', async () => {
    const stored = await storeManifest();
    const binding = {
      planId: 'plan-bind',
      manifestHash: stored.manifestHash,
      planActionId: 'step:0',
      toolName: 'write_file',
      target: 'docs/plan.md',
      argsHash: stored.manifest.actions[0].argsHash,
    };
    await appendActionReceiptEvent(receipt('e1', 'admitted', { planBinding: binding }));
    await appendActionReceiptEvent(receipt('e2', 'started', { planBinding: binding }));
    await appendActionReceiptEvent(receipt('e3', 'completed', { planBinding: binding }));

    await expect(verifyActionReceiptPlanBinding({
      ...scope,
      binding,
      claimed: { toolName: 'write_file', target: 'docs/plan.md', argsHash: binding.argsHash },
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'crs_manifest' });

    const evidence = await readActionReceiptEvidence(scope);
    expect(evidence.validation.valid).toBe(true);
    expect(evidence.events[0]).toMatchObject({
      planId: 'plan-bind',
      manifestHash: stored.manifestHash,
      planActionId: 'step:0',
    });

    const measurement = buildActionMeasurementFromEvents(
      evidence.events, scope, '2026-12-30T00:00:00.000Z', undefined, [stored],
    );
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'C')).toMatchObject({
      status: 'measured',
    });
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'R')?.status).toBe('unavailable');
    expect(measurement.measurement?.pillars.find(pillar => pillar.pillar === 'S')?.status).toBe('unavailable');
  });

  it('fails closed when the stored manifest payload is tampered after approval', async () => {
    const stored = await storeManifest();
    const binding = {
      planId: 'plan-bind',
      manifestHash: stored.manifestHash,
      planActionId: 'step:0',
      toolName: 'write_file',
      target: 'docs/plan.md',
      argsHash: stored.manifest.actions[0].argsHash,
    };
    await appendActionReceiptEvent(receipt('e1', 'admitted', { planBinding: binding }));
    await client.execute('DROP TRIGGER action_plan_manifests_no_update');
    await client.execute({
      sql: 'UPDATE action_plan_manifests SET manifest_json = ? WHERE plan_id = ?',
      args: [JSON.stringify({
        ...stored.manifest,
        actions: [{ ...stored.manifest.actions[0], argsHash: 'c'.repeat(64) }],
      }), 'plan-bind'],
    });

    await expect(verifyActionReceiptPlanBinding({ ...scope, binding }))
      .resolves.toMatchObject({ bound: true, valid: false });
  });

  it('fails closed for a receipt that claims an off-manifest action', async () => {
    const stored = await storeManifest();
    const binding = {
      planId: 'plan-bind',
      manifestHash: stored.manifestHash,
      planActionId: 'step:9',
      toolName: 'write_file',
      target: 'docs/other.md',
      argsHash: stored.manifest.actions[0].argsHash,
    };
    await appendActionReceiptEvent(receipt('e1', 'admitted', { planBinding: binding }));
    await expect(verifyActionReceiptPlanBinding({ ...scope, binding }))
      .resolves.toMatchObject({ bound: true, valid: false, reason: 'off_manifest_action' });
  });

  it('fails closed when a receipt claims a plan binding and the manifest is missing', async () => {
    const binding = {
      planId: 'missing-plan',
      manifestHash: 'd'.repeat(64),
      planActionId: 'step:0',
      toolName: 'write_file',
      target: 'docs/plan.md',
      argsHash: 'e'.repeat(64),
    };
    await appendActionReceiptEvent(receipt('e1', 'admitted', { planBinding: binding }));
    await expect(verifyActionReceiptPlanBinding({ ...scope, binding }))
      .resolves.toMatchObject({ bound: true, valid: false, reason: 'manifest_missing' });
  });

  it('leaves no-plan receipts unchanged and valid', async () => {
    await appendActionReceiptEvent(receipt('e1', 'admitted'));
    await appendActionReceiptEvent(receipt('e2', 'started'));
    await appendActionReceiptEvent(receipt('e3', 'completed'));
    const evidence = await readActionReceiptEvidence(scope);
    expect(evidence.validation.valid).toBe(true);
    expect(evidence.events.every(event => !event.planId && !event.manifestHash && !event.planActionId)).toBe(true);
    await expect(verifyActionReceiptPlanBinding({ ...scope, binding: null }))
      .resolves.toMatchObject({ bound: false, valid: true, reason: 'no_plan_binding' });

    const measurement = buildActionMeasurementFromEvents(evidence.events, scope);
    expect(measurement.measurement?.pillars.every(pillar => pillar.status !== 'measured')).toBe(true);
  });
});
