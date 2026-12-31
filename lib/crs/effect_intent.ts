import crypto from 'crypto';
import { canonicalActionPlanJson } from '../agents/action_plan_manifest_store';
import { approvedPlanStepEffectHash } from '../agents/action_plan_manifest_producer';
import {
  getPlan,
  planStepToolAt,
  type PlanManifest,
  type PlanRecord,
} from '../agents/plan_approval';
import { readActionPlanManifest } from '../agents/action_plan_manifest_store';
import { durablePlanStepActionId } from '../agents/action_receipt_manifest_binding';

export const EFFECT_INTENT_DESCRIPTOR_VERSION = 'lex-action-effect-intent-v1' as const;
export const PLAN_POSTCONDITION_VERIFIER_ID = 'github-plan-postcondition';
export const PLAN_POSTCONDITION_VERIFIER_VERSION = 'v1';

const SHA256 = /^[a-f0-9]{64}$/i;
const PLAN_REPOSITORY = 'omomehinemmanuel5-boop/LEX-Aureon';

export type EffectIntentKind =
  | 'github.write_file'
  | 'github.open_pr'
  | 'github.patch_file'
  | 'github.create_branch';

export interface EffectIntentDescriptor {
  tag: typeof EFFECT_INTENT_DESCRIPTOR_VERSION;
  kind: EffectIntentKind;
  repository: string;
  branch: string;
  path: string | null;
  content_sha256: string | null;
  message_sha256: string | null;
  pr: { base: string; title_sha256: string; body_sha256: string; draft: true } | null;
  create_branch: { from_branch: string; from_sha: string } | null;
}

export interface PlanPostconditionObservation {
  kind: EffectIntentKind;
  repository: string;
  branch: string;
  path: string | null;
  content_sha256: string | null;
  message_sha256: string | null;
  pr: { base: string; title_sha256: string; body_sha256: string; draft: true } | null;
  create_branch: { from_branch: string; from_sha: string } | null;
  commit_sha: string | null;
  blob_sha: string | null;
  pr_number: number | null;
}

export type PlannedEffectSource = 'crs_manifest' | 'approved_durable_plan' | 'none';

export interface PlannedEffectResolution {
  source: PlannedEffectSource;
  plannedEffectHash: string | null;
  conflict: boolean;
  reason: string;
}

export type EffectVerificationStatus = 'verified' | 'failed' | 'unknown' | 'not_verifiable' | 'rejected';

export interface EffectOutcome {
  state: 'measured' | 'unavailable' | 'invalid';
  value: 0 | 1 | null;
  reason: string;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashEffectIntent(descriptor: EffectIntentDescriptor): string {
  return sha256(canonicalActionPlanJson(descriptor));
}

export function descriptorFromObservation(observation: PlanPostconditionObservation): EffectIntentDescriptor {
  return {
    tag: EFFECT_INTENT_DESCRIPTOR_VERSION,
    kind: observation.kind,
    repository: observation.repository,
    branch: observation.branch,
    path: observation.path,
    content_sha256: observation.content_sha256,
    message_sha256: observation.message_sha256,
    pr: observation.pr,
    create_branch: observation.create_branch,
  };
}

function writeStepIndex(manifest: PlanManifest, stepIndex: number): number {
  return stepIndex - (manifest.create_branch ? 1 : 0);
}

function patchStepIndex(manifest: PlanManifest, stepIndex: number): number {
  return stepIndex - (manifest.create_branch ? 1 : 0) - manifest.writes.length;
}

export function plannedDescriptorFromManifest(
  manifest: PlanManifest,
  stepIndex: number,
): EffectIntentDescriptor | null {
  const toolName = planStepToolAt(manifest, stepIndex);
  if (toolName === 'write_file') {
    const write = manifest.writes[writeStepIndex(manifest, stepIndex)];
    if (!write) return null;
    return {
      tag: EFFECT_INTENT_DESCRIPTOR_VERSION,
      kind: 'github.write_file',
      repository: manifest.repository || PLAN_REPOSITORY,
      branch: manifest.branch,
      path: write.path,
      content_sha256: write.result_sha256,
      message_sha256: write.message_sha256,
      pr: null,
      create_branch: null,
    };
  }
  if (toolName === 'open_pr' && manifest.pr) {
    return {
      tag: EFFECT_INTENT_DESCRIPTOR_VERSION,
      kind: 'github.open_pr',
      repository: manifest.repository || PLAN_REPOSITORY,
      branch: manifest.branch,
      path: null,
      content_sha256: null,
      message_sha256: null,
      pr: {
        base: manifest.pr.base,
        title_sha256: manifest.pr.title_sha256,
        body_sha256: manifest.pr.body_sha256,
        draft: true,
      },
      create_branch: null,
    };
  }
  if (toolName === 'patch_file') {
    const patch = manifest.patches?.[patchStepIndex(manifest, stepIndex)];
    if (!patch) return null;
    return {
      tag: EFFECT_INTENT_DESCRIPTOR_VERSION,
      kind: 'github.patch_file',
      repository: manifest.repository || PLAN_REPOSITORY,
      branch: manifest.branch,
      path: patch.path,
      content_sha256: patch.result_sha256,
      message_sha256: patch.message_sha256,
      pr: null,
      create_branch: null,
    };
  }
  if (toolName === 'create_branch' && manifest.create_branch) {
    return {
      tag: EFFECT_INTENT_DESCRIPTOR_VERSION,
      kind: 'github.create_branch',
      repository: manifest.repository || PLAN_REPOSITORY,
      branch: manifest.branch,
      path: null,
      content_sha256: null,
      message_sha256: null,
      pr: null,
      create_branch: {
        from_branch: manifest.create_branch.from_branch,
        from_sha: manifest.create_branch.from_sha,
      },
    };
  }
  return null;
}

export function plannedEffectHashFromPlan(plan: PlanRecord, stepIndex: number): string | null {
  const descriptor = plannedDescriptorFromManifest(plan.manifest, stepIndex);
  return descriptor ? hashEffectIntent(descriptor) : null;
}

function parseStepIndex(planActionId: string | null | undefined): number | null {
  if (!planActionId) return null;
  const match = /^step:(\d+)$/.exec(planActionId);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index >= 0 ? index : null;
}

/**
 * Resolve the planned-effect hash from the immutable CRS manifest and/or the
 * approved durable plan. #356 stored a per-tool producer digest on the
 * manifest; R uses the v1 descriptor recomputed from the approved plan.
 * A stored digest that disagrees with the #356 producer format is a conflict.
 */
export async function resolvePlannedEffect(input: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  planId?: string | null;
  planActionId?: string | null;
  manifestHash?: string | null;
}): Promise<PlannedEffectResolution> {
  if (!input.planId || !input.tenantId) {
    return { source: 'none', plannedEffectHash: null, conflict: false, reason: 'no_planned_effect' };
  }
  const stepIndex = parseStepIndex(input.planActionId) ?? 0;
  let storedEffectHash: string | null = null;
  let storedTool: string | null = null;
  try {
    const stored = await readActionPlanManifest({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      planId: input.planId,
    });
    if (stored) {
      if (input.manifestHash && stored.manifestHash !== input.manifestHash) {
        return { source: 'crs_manifest', plannedEffectHash: null, conflict: true, reason: 'manifest_hash_mismatch' };
      }
      const action = stored.manifest.actions.find(item => item.actionId === (input.planActionId ?? durablePlanStepActionId(stepIndex)))
        ?? stored.manifest.actions[stepIndex];
      storedEffectHash = action?.effectHash ?? null;
      storedTool = action?.toolName ?? null;
    }
  } catch {
    return { source: 'none', plannedEffectHash: null, conflict: true, reason: 'manifest_unreadable' };
  }

  const plan = await getPlan(input.planId, input.ownerId, input.tenantId, input.sessionId).catch(() => undefined);
  if (!plan) {
    return {
      source: storedEffectHash ? 'crs_manifest' : 'none',
      plannedEffectHash: null,
      conflict: false,
      reason: storedTool === 'patch_file' || storedTool === 'create_branch'
        ? 'no_resource_verifier'
        : 'no_planned_effect',
    };
  }

  const descriptorHash = plannedEffectHashFromPlan(plan, stepIndex);
  const producerHash = approvedPlanStepEffectHash(plan.manifest, stepIndex);
  if (storedEffectHash && producerHash && storedEffectHash !== producerHash) {
    return { source: 'crs_manifest', plannedEffectHash: null, conflict: true, reason: 'effect_hash_conflict' };
  }
  if (!descriptorHash) {
    return { source: 'approved_durable_plan', plannedEffectHash: null, conflict: false, reason: 'no_planned_effect' };
  }
  return {
    source: storedEffectHash ? 'crs_manifest' : 'approved_durable_plan',
    plannedEffectHash: descriptorHash,
    conflict: false,
    reason: 'planned_effect_resolved',
  };
}

export function mapEffectOutcome(input: {
  plannedEffectHash: string | null;
  executedEffectHash: string | null;
  verificationStatus: EffectVerificationStatus;
  conflict?: boolean;
  malformed?: boolean;
}): EffectOutcome {
  if (input.conflict || input.malformed) {
    return { state: 'invalid', value: null, reason: input.conflict ? 'effect_hash_conflict' : 'malformed_effect_evidence' };
  }
  if (input.plannedEffectHash && !SHA256.test(input.plannedEffectHash)) {
    return { state: 'invalid', value: null, reason: 'malformed_planned_hash' };
  }
  if (input.executedEffectHash && !SHA256.test(input.executedEffectHash)) {
    return { state: 'invalid', value: null, reason: 'malformed_executed_hash' };
  }
  if (input.verificationStatus === 'not_verifiable' || input.verificationStatus === 'unknown') {
    return { state: 'unavailable', value: null, reason: input.verificationStatus === 'not_verifiable' ? 'no_resource_verifier' : 'verification_unknown' };
  }
  if (!input.plannedEffectHash) {
    return { state: 'unavailable', value: null, reason: 'no_planned_effect' };
  }
  if (input.verificationStatus === 'failed' || input.verificationStatus === 'rejected') {
    return { state: 'measured', value: 0, reason: 'effect_failed_or_diverged' };
  }
  if (input.verificationStatus === 'verified' && input.executedEffectHash) {
    const matched = input.plannedEffectHash.toLowerCase() === input.executedEffectHash.toLowerCase();
    return {
      state: 'measured',
      value: matched ? 1 : 0,
      reason: matched ? 'effect_hash_match' : 'effect_hash_mismatch',
    };
  }
  return { state: 'unavailable', value: null, reason: 'verification_unknown' };
}

export function isResourceVerifiableTool(toolName: string | null | undefined): boolean {
  return toolName === 'write_file' || toolName === 'open_pr';
}
