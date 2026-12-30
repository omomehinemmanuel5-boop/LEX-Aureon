import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({ getClient: () => clients.current }));

import { createActionPlanManifest, readActionPlanManifest } from '../lib/agents/action_plan_manifest_store';

const scope = { ownerId: 'owner-it', tenantId: 'tenant-it', sessionId: 'session-it' };
const manifest = {
  schemaVersion: 1 as const,
  planId: 'plan-it',
  source: 'internal_tool_batch' as const,
  createdAt: '2026-12-26T00:00:00.000Z',
  actions: [
    { actionId: 'read-1', toolName: 'read_file', argsHash: 'a'.repeat(64), effectHash: null, parentActionIds: [], evidenceId: 'evidence-read-1' },
    { actionId: 'write-1', toolName: 'write_file', argsHash: 'b'.repeat(64), effectHash: 'c'.repeat(64), parentActionIds: ['read-1'], evidenceId: 'evidence-write-1' },
  ],
};

describe('action plan manifest — embedded libSQL integration', () => {
  let client!: Client;
  let directory!: string;

  beforeEach(async () => {
    if (!directory) directory = await mkdtemp(join(tmpdir(), 'lex-action-plan-manifest-'));
    client = createClient({ url: `file:${join(directory, 'manifests.db')}` });
    clients.current = client;
    await client.execute('DROP TABLE IF EXISTS action_plan_manifests');
  });

  afterEach(async () => { await client.close(); });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('persists an immutable manifest and verifies its canonical hash on read', async () => {
    const stored = await createActionPlanManifest({ ...scope, manifest });
    expect(stored.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    await expect(readActionPlanManifest({ ...scope, planId: manifest.planId })).resolves.toEqual(stored);

    await expect(client.execute({
      sql: 'UPDATE action_plan_manifests SET manifest_json = ? WHERE plan_id = ?',
      args: ['{}', manifest.planId],
    })).rejects.toThrow('action_plan_manifest_immutable');
    await expect(client.execute({
      sql: 'DELETE FROM action_plan_manifests WHERE plan_id = ?',
      args: [manifest.planId],
    })).rejects.toThrow('action_plan_manifest_immutable');
  });

  it('isolates manifests by owner, tenant, session and plan identity', async () => {
    await createActionPlanManifest({ ...scope, manifest });
    await expect(readActionPlanManifest({ ...scope, ownerId: 'other-owner', planId: manifest.planId })).resolves.toBeNull();
    await expect(readActionPlanManifest({ ...scope, tenantId: 'other-tenant', planId: manifest.planId })).resolves.toBeNull();
    await expect(readActionPlanManifest({ ...scope, sessionId: 'other-session', planId: manifest.planId })).resolves.toBeNull();
    await expect(readActionPlanManifest({ ...scope, planId: 'other-plan' })).resolves.toBeNull();
  });

  it('binds the cryptographic commitment independently to owner, tenant and session scope', async () => {
    const created = await createActionPlanManifest({ ...scope, manifest });
    const otherOwner = await createActionPlanManifest({ ...scope, ownerId: 'owner-b', manifest });
    const otherTenant = await createActionPlanManifest({ ...scope, tenantId: 'tenant-b', manifest });
    const otherSession = await createActionPlanManifest({ ...scope, sessionId: 'session-b', manifest });
    expect(otherOwner.manifestHash).not.toBe(created.manifestHash);
    expect(otherTenant.manifestHash).not.toBe(created.manifestHash);
    expect(otherSession.manifestHash).not.toBe(created.manifestHash);
  });

  it('rejects persisted payload tampering on read', async () => {
    await createActionPlanManifest({ ...scope, manifest });
    await client.execute('DROP TRIGGER action_plan_manifests_no_update');
    await client.execute({
      sql: 'UPDATE action_plan_manifests SET manifest_json = ? WHERE plan_id = ?',
      args: [JSON.stringify({ ...manifest, planId: 'tampered' }), manifest.planId],
    });
    await expect(readActionPlanManifest({ ...scope, planId: manifest.planId }))
      .rejects.toThrow('action_plan_manifest_hash_mismatch');
  });

  it('rejects sparse parent action ID arrays with a controlled validation error', async () => {
    const sparseParents = new Array<string>(1);
    await expect(createActionPlanManifest({
      ...scope,
      manifest: {
        ...manifest,
        actions: [{ ...manifest.actions[0], parentActionIds: sparseParents }],
      },
    })).rejects.toThrow('action_plan_manifest_action_invalid');
  });
});
