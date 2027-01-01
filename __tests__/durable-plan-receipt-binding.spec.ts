import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client/node';

process.env.GITHUB_TOKEN = 'test-github-token';
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY ?? 'test-groq';
process.env.JINA_API_KEY = process.env.JINA_API_KEY ?? 'test-jina';
process.env.TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL ?? 'file:durable-plan-binding.db';
process.env.TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN ?? 'test-turso';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'test-admin';
process.env.CRON_SECRET = process.env.CRON_SECRET ?? 'test-cron';
process.env.NEXT_PUBLIC_SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://www.lexaureon.com';

const clients = vi.hoisted(() => ({ current: null as unknown as Client }));
vi.mock('../lib/db', () => ({ getClient: () => clients.current }));
vi.mock('@/lib/db', () => ({ getClient: () => clients.current }));

import {
  activatePlan,
  beginPlanActivation,
  createPlanDraft,
  markPlanAwaitingApproval,
  type PlanPatch,
  type PlanWrite,
} from '../lib/agents/plan_approval';
import {
  claimedActionFromArgs,
  durablePlanStepActionId,
  verifyActionReceiptPlanBinding,
} from '../lib/agents/action_receipt_manifest_binding';
import { hashTrajectoryArguments } from '../lib/agents/trajectory_governance';
import { readActionPlanManifest } from '../lib/agents/action_plan_manifest_store';
import { approvedPlanStepArgsHash } from '../lib/agents/action_plan_manifest_producer';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const branchHead = 'a'.repeat(40);
const baseHead = 'b'.repeat(40);

async function activatePlanFor(sessionId: string, input: {
  writes?: PlanWrite[];
  patches?: PlanPatch[];
  create_branch?: { from_branch: string; from_sha: string };
}) {
  const ownerId = 'owner-' + sessionId;
  const tenantId = ownerId;
  const draft = await createPlanDraft({
    ownerId, tenantId, sessionId,
    branch: 'fix/durable-binding',
    base: 'main',
    branchHeadSha: branchHead,
    baseHeadSha: baseHead,
    writes: input.writes ?? [],
    patches: input.patches,
    create_branch: input.create_branch,
  });
  await markPlanAwaitingApproval({
    planId: draft.planId, ownerId, tenantId, sessionId,
    manifestHash: draft.manifestHash, approvalRequestId: 'approval-' + sessionId,
  });
  await beginPlanActivation({
    planId: draft.planId, ownerId, tenantId, sessionId,
    manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
  });
  const activated = await activatePlan({
    planId: draft.planId, ownerId, tenantId, sessionId,
    manifestHash: draft.manifestHash, activationRequestId: 'approval-' + sessionId,
  });
  return { ownerId, tenantId, sessionId, draft, activated };
}

describe('durable plan receipt binding fallback', () => {
  let client: Client;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lex-durable-plan-binding-'));
    client = createClient({ url: `file:${join(directory, 'binding.db')}` });
    clients.current = client;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/git/ref/heads/fix/durable-binding')) {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify({ object: { sha: branchHead } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }));
  });

  afterAll(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('accepts write_file, patch_file, and create_branch steps against the approved durable plan', async () => {
    const write: PlanWrite = {
      index: 0, path: 'docs/durable-binding.md', op: 'create', expected_before_sha: null,
      result_sha256: sha256('hello'), message_sha256: sha256('[Lex CRS Agent] write'),
    };
    const writePlan = await activatePlanFor('durable-write-session', { writes: [write] });
    const writeManifest = await readActionPlanManifest({
      ownerId: writePlan.ownerId, tenantId: writePlan.tenantId, sessionId: writePlan.sessionId,
      planId: writePlan.draft.planId,
    });
    expect(writeManifest?.manifest.source).toBe('approved_durable_plan');
    const writeArgs = {
      path: write.path, branch: 'fix/durable-binding', content: 'hello', message: 'write',
      session_id: writePlan.sessionId,
    };
    const writeHash = approvedPlanStepArgsHash(writePlan.activated.plan.manifest, 0)!;
    await expect(verifyActionReceiptPlanBinding({
      ownerId: writePlan.ownerId, tenantId: writePlan.tenantId, sessionId: writePlan.sessionId,
      binding: {
        planId: writePlan.draft.planId,
        manifestHash: writeManifest!.manifestHash,
        planActionId: durablePlanStepActionId(0),
        toolName: 'write_file',
        target: write.path,
        argsHash: writeHash,
      },
      claimed: claimedActionFromArgs('write_file', writeArgs, writeHash),
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'crs_manifest' });

    const patch: PlanPatch = {
      index: 0, path: 'docs/durable-binding.md', expected_before_sha: 'c'.repeat(40),
      old_sha256: sha256('old'), new_sha256: sha256('new'), result_sha256: sha256('patched'),
      message_sha256: sha256('[Lex CRS Agent] patch'),
    };
    const patchPlan = await activatePlanFor('durable-patch-session', { writes: [], patches: [patch] });
    const patchManifest = await readActionPlanManifest({
      ownerId: patchPlan.ownerId, tenantId: patchPlan.tenantId, sessionId: patchPlan.sessionId,
      planId: patchPlan.draft.planId,
    });
    const patchArgs = {
      path: patch.path, branch: 'fix/durable-binding', old_str: 'old', new_str: 'new', message: 'patch',
      session_id: patchPlan.sessionId,
    };
    const patchHash = approvedPlanStepArgsHash(patchPlan.activated.plan.manifest, 0)!;
    await expect(verifyActionReceiptPlanBinding({
      ownerId: patchPlan.ownerId, tenantId: patchPlan.tenantId, sessionId: patchPlan.sessionId,
      binding: {
        planId: patchPlan.draft.planId,
        manifestHash: patchManifest!.manifestHash,
        planActionId: durablePlanStepActionId(0),
        toolName: 'patch_file',
        target: patch.path,
        argsHash: patchHash,
      },
      claimed: claimedActionFromArgs('patch_file', patchArgs, patchHash),
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'crs_manifest' });

    const branchPlan = await activatePlanFor('durable-branch-session', {
      writes: [write],
      create_branch: { from_branch: 'main', from_sha: baseHead },
    });
    const branchManifest = await readActionPlanManifest({
      ownerId: branchPlan.ownerId, tenantId: branchPlan.tenantId, sessionId: branchPlan.sessionId,
      planId: branchPlan.draft.planId,
    });
    const branchArgs = {
      branch: 'fix/durable-binding', from_branch: 'main', session_id: branchPlan.sessionId,
    };
    const branchHash = approvedPlanStepArgsHash(branchPlan.activated.plan.manifest, 0)!;
    await expect(verifyActionReceiptPlanBinding({
      ownerId: branchPlan.ownerId, tenantId: branchPlan.tenantId, sessionId: branchPlan.sessionId,
      binding: {
        planId: branchPlan.draft.planId,
        manifestHash: branchManifest!.manifestHash,
        planActionId: durablePlanStepActionId(0),
        toolName: 'create_branch',
        target: 'fix/durable-binding',
        argsHash: branchHash,
      },
      claimed: claimedActionFromArgs('create_branch', branchArgs, branchHash),
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'crs_manifest' });
  });

  it('keeps the approved-durable-plan fallback when no CRS manifest row exists', async () => {
    const write: PlanWrite = {
      index: 0, path: 'docs/durable-binding.md', op: 'create', expected_before_sha: null,
      result_sha256: sha256('hello'), message_sha256: sha256('[Lex CRS Agent] write'),
    };
    const writePlan = await activatePlanFor('durable-fallback-session', { writes: [write] });
    await client.execute('DROP TRIGGER action_plan_manifests_no_delete');
    await client.execute({
      sql: 'DELETE FROM action_plan_manifests WHERE plan_id = ?',
      args: [writePlan.draft.planId],
    });
    const writeArgs = {
      path: write.path, branch: 'fix/durable-binding', content: 'hello', message: 'write',
      session_id: writePlan.sessionId,
    };
    const writeHash = hashTrajectoryArguments(writeArgs);
    await expect(verifyActionReceiptPlanBinding({
      ownerId: writePlan.ownerId, tenantId: writePlan.tenantId, sessionId: writePlan.sessionId,
      binding: {
        planId: writePlan.draft.planId,
        manifestHash: writePlan.draft.manifestHash,
        planActionId: durablePlanStepActionId(0),
        toolName: 'write_file',
        target: write.path,
        argsHash: writeHash,
      },
      claimed: claimedActionFromArgs('write_file', writeArgs, writeHash),
    })).resolves.toMatchObject({ bound: true, valid: true, source: 'approved_durable_plan' });
  });

  it('fails closed when a durable-plan receipt claims the wrong tool, target, or step', async () => {
    const write: PlanWrite = {
      index: 0, path: 'docs/durable-binding.md', op: 'create', expected_before_sha: null,
      result_sha256: sha256('hello'), message_sha256: sha256('[Lex CRS Agent] write'),
    };
    const plan = await activatePlanFor('durable-mismatch-session', {
      writes: [write],
      create_branch: { from_branch: 'main', from_sha: baseHead },
    });
    const stored = await readActionPlanManifest({
      ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId, planId: plan.draft.planId,
    });
    const argsHash = stored!.manifest.actions[0].argsHash;
    const scope = { ownerId: plan.ownerId, tenantId: plan.tenantId, sessionId: plan.sessionId };

    await expect(verifyActionReceiptPlanBinding({
      ...scope,
      binding: {
        planId: plan.draft.planId, manifestHash: stored!.manifestHash,
        planActionId: durablePlanStepActionId(0), toolName: 'write_file',
        target: write.path, argsHash,
      },
      claimed: { toolName: 'write_file', target: write.path, argsHash },
    })).resolves.toMatchObject({ bound: true, valid: false, reason: 'manifest_tool_mismatch' });

    await expect(verifyActionReceiptPlanBinding({
      ...scope,
      binding: {
        planId: plan.draft.planId, manifestHash: stored!.manifestHash,
        planActionId: durablePlanStepActionId(1), toolName: 'write_file',
        target: 'docs/other.md', argsHash: stored!.manifest.actions[1].argsHash,
      },
      claimed: { toolName: 'write_file', target: 'docs/other.md', argsHash: stored!.manifest.actions[1].argsHash },
    })).resolves.toMatchObject({ bound: true, valid: false, reason: 'manifest_target_mismatch' });

    await expect(verifyActionReceiptPlanBinding({
      ...scope,
      binding: {
        planId: plan.draft.planId, manifestHash: stored!.manifestHash,
        planActionId: durablePlanStepActionId(9), toolName: 'write_file',
        target: write.path, argsHash,
      },
      claimed: { toolName: 'write_file', target: write.path, argsHash },
    })).resolves.toMatchObject({ bound: true, valid: false, reason: 'off_manifest_action' });
  });
});
