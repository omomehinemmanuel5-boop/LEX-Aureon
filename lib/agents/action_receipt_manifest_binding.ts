import { getPlan, planStepToolAt, type PlanManifest } from './plan_approval';
import { hashTrajectoryArguments } from './trajectory_governance';
import {
  findManifestAction,
  manifestActionTarget,
  readActionPlanManifest,
  scopedManifestHash,
  type StoredActionPlanManifest,
} from './action_plan_manifest_store';
import type { ActionReceiptLineageEvent } from './action_receipt_lineage';
import type { ActionReceiptPlanBinding } from './action_receipt_store';

export interface ClaimedPlanAction {
  toolName: string;
  target: string | null;
  argsHash: string;
}

export interface PlanBindingVerification {
  bound: boolean;
  valid: boolean;
  reason: string;
  source: 'none' | 'crs_manifest' | 'approved_durable_plan';
}

function unbound(): PlanBindingVerification {
  return { bound: false, valid: true, reason: 'no_plan_binding', source: 'none' };
}

function fail(reason: string, source: PlanBindingVerification['source'] = 'crs_manifest'): PlanBindingVerification {
  return { bound: true, valid: false, reason, source };
}

function pass(source: PlanBindingVerification['source']): PlanBindingVerification {
  return { bound: true, valid: true, reason: 'plan_binding_consistent', source };
}

export function receiptClaimsPlanBinding(event: {
  planId?: string | null;
  manifestHash?: string | null;
  planActionId?: string | null;
}): boolean {
  return Boolean(event.planId || event.manifestHash || event.planActionId);
}

export function bindingFromEvent(event: ActionReceiptLineageEvent): ActionReceiptPlanBinding | null {
  if (!receiptClaimsPlanBinding(event)) return null;
  if (!event.planId || !event.manifestHash || !event.planActionId || !event.toolName || !event.argsHash) {
    return null;
  }
  return {
    planId: event.planId,
    manifestHash: event.manifestHash,
    planActionId: event.planActionId,
    toolName: event.toolName,
    target: event.target ?? null,
    argsHash: event.argsHash,
  };
}

function claimedFromBinding(binding: ActionReceiptPlanBinding): ClaimedPlanAction {
  return {
    toolName: binding.toolName,
    target: binding.target,
    argsHash: binding.argsHash,
  };
}

function verifyAgainstCrsManifest(
  stored: StoredActionPlanManifest,
  binding: ActionReceiptPlanBinding,
  claimed: ClaimedPlanAction,
): PlanBindingVerification {
  const recomputed = scopedManifestHash({
    ownerId: stored.ownerId,
    tenantId: stored.tenantId,
    sessionId: stored.sessionId,
    manifest: stored.manifest,
  });
  if (stored.manifestHash !== binding.manifestHash || recomputed !== binding.manifestHash) {
    return fail('manifest_hash_mismatch');
  }
  if (stored.manifest.planId !== binding.planId) return fail('manifest_plan_id_mismatch');
  const step = findManifestAction(stored.manifest, binding.planActionId);
  if (!step) return fail('off_manifest_action');
  if (step.toolName !== claimed.toolName || step.toolName !== binding.toolName) {
    return fail('manifest_tool_mismatch');
  }
  const stepTarget = manifestActionTarget(step);
  if (stepTarget !== claimed.target || stepTarget !== binding.target) {
    return fail('manifest_target_mismatch');
  }
  if (step.argsHash !== claimed.argsHash || step.argsHash !== binding.argsHash) {
    return fail('manifest_arguments_digest_mismatch');
  }
  return pass('crs_manifest');
}

async function verifyAgainstApprovedPlan(
  scope: { ownerId: string; tenantId: string; sessionId: string },
  binding: ActionReceiptPlanBinding,
  claimed: ClaimedPlanAction,
): Promise<PlanBindingVerification> {
  const plan = await getPlan(binding.planId, scope.ownerId, scope.tenantId, scope.sessionId);
  if (!plan) return fail('manifest_missing', 'approved_durable_plan');
  if (plan.manifestHash !== binding.manifestHash) {
    return fail('manifest_hash_mismatch', 'approved_durable_plan');
  }
  const stepIndex = Number.parseInt(binding.planActionId.replace(/^step:/, ''), 10);
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) {
    return fail('off_manifest_action', 'approved_durable_plan');
  }
  const expectedTool = planStepToolAt(plan.manifest, stepIndex);
  if (!expectedTool) return fail('off_manifest_action', 'approved_durable_plan');
  const expectedTarget = durablePlanStepTarget(plan.manifest, stepIndex, expectedTool);
  if (expectedTarget === undefined) return fail('off_manifest_action', 'approved_durable_plan');
  if (claimed.toolName !== expectedTool || binding.toolName !== expectedTool) {
    return fail('manifest_tool_mismatch', 'approved_durable_plan');
  }
  if (claimed.target !== expectedTarget || binding.target !== expectedTarget) {
    return fail('manifest_target_mismatch', 'approved_durable_plan');
  }
  if (claimed.argsHash !== binding.argsHash) {
    return fail('manifest_arguments_digest_mismatch', 'approved_durable_plan');
  }
  return pass('approved_durable_plan');
}

/**
 * Checks a receipt that claims a plan binding against the immutable manifest.
 * Unbound receipts stay valid. A claimed binding fails closed on a missing
 * manifest, hash drift, off-manifest action, or tool/target/argument mismatch.
 */
export async function verifyActionReceiptPlanBinding(input: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  binding?: ActionReceiptPlanBinding | null;
  claimed?: ClaimedPlanAction | null;
}): Promise<PlanBindingVerification> {
  if (!input.binding) return unbound();
  const claimed = input.claimed ?? claimedFromBinding(input.binding);
  let stored: StoredActionPlanManifest | null = null;
  try {
    stored = await readActionPlanManifest({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      planId: input.binding.planId,
    });
  } catch {
    return fail('manifest_unreadable');
  }
  if (stored) return verifyAgainstCrsManifest(stored, input.binding, claimed);
  try {
    return await verifyAgainstApprovedPlan(
      { ownerId: input.ownerId, tenantId: input.tenantId, sessionId: input.sessionId },
      input.binding,
      claimed,
    );
  } catch {
    return fail('manifest_missing', 'approved_durable_plan');
  }
}

/** Durable-plan fallback used for legacy receipts recorded before a CRS manifest existed. */
export async function verifyDurablePlanReceiptBinding(input: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  binding: ActionReceiptPlanBinding;
  claimed?: ClaimedPlanAction | null;
}): Promise<PlanBindingVerification> {
  const claimed = input.claimed ?? claimedFromBinding(input.binding);
  try {
    return await verifyAgainstApprovedPlan(
      { ownerId: input.ownerId, tenantId: input.tenantId, sessionId: input.sessionId },
      input.binding,
      claimed,
    );
  } catch {
    return fail('manifest_missing', 'approved_durable_plan');
  }
}

function durablePlanStepTarget(
  manifest: PlanManifest,
  stepIndex: number,
  toolName: string,
): string | null | undefined {
  if (toolName === 'create_branch') return manifest.branch;
  if (toolName === 'write_file') {
    const writeIndex = stepIndex - (manifest.create_branch ? 1 : 0);
    return manifest.writes[writeIndex]?.path;
  }
  if (toolName === 'patch_file') {
    const patchIndex = stepIndex - (manifest.create_branch ? 1 : 0) - manifest.writes.length;
    return manifest.patches?.[patchIndex]?.path;
  }
  if (toolName === 'open_pr') return manifest.pr?.base ?? null;
  return undefined;
}

export function claimedActionFromArgs(
  toolName: string,
  args: Record<string, unknown>,
  argsHash: string,
): ClaimedPlanAction {
  const target = typeof args.path === 'string' && args.path.trim()
    ? args.path
    : typeof args.target === 'string' && args.target.trim()
      ? args.target
      : typeof args.base === 'string' && args.base.trim()
        ? args.base
        : typeof args.branch === 'string' && args.branch.trim()
          ? args.branch
          : null;
  return { toolName, target, argsHash };
}

export function durablePlanStepActionId(stepIndex: number): string {
  return `step:${stepIndex}`;
}

export { hashTrajectoryArguments };
