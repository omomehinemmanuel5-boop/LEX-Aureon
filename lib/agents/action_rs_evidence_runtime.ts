import {
  appendActionEffectEvidence,
  recordRsEvidenceUnavailable,
} from './action_effect_evidence_store';
import { appendAuthorizationTrace } from './action_authorization_trace_store';
import {
  descriptorFromObservation,
  EFFECT_INTENT_DESCRIPTOR_VERSION,
  hashEffectIntent,
  isResourceVerifiableTool,
  PLAN_POSTCONDITION_VERIFIER_ID,
  PLAN_POSTCONDITION_VERIFIER_VERSION,
  resolvePlannedEffect,
  type PlanPostconditionObservation,
} from '../crs/effect_intent';
import type { GateTraceCollector } from '../crs/authorization_trace';
import type { PostActionVerification } from './tool_governance_gateway';
import type { ActionReceiptPlanBinding } from './action_receipt_store';
import { isActionMeasurementShadowEnabled } from '../crs/action_runtime_measurement';

export async function persistAuthorizationTraceBestEffort(
  collector: GateTraceCollector | undefined,
  decision: string,
  dispatched: boolean,
): Promise<boolean> {
  if (!collector || !isActionMeasurementShadowEnabled()) return true;
  if (!collector.tenantId.trim()) return true;
  try {
    await appendAuthorizationTrace(collector.snapshot(decision, dispatched));
    return true;
  } catch {
    await recordRsEvidenceUnavailable({
      ownerId: collector.ownerId,
      tenantId: collector.tenantId,
      sessionId: collector.sessionId,
    }, 'authorization_trace_write_failed');
    return false;
  }
}

export async function persistEffectEvidenceBestEffort(input: {
  ownerId: string;
  tenantId: string;
  sessionId: string;
  actionId: string;
  toolName: string;
  planBinding: ActionReceiptPlanBinding | null;
  dispatchedArgsHash: string | null;
  verification: PostActionVerification;
  terminalEvent: 'completed' | 'failed' | 'unverified';
}): Promise<boolean> {
  if (!isActionMeasurementShadowEnabled()) return true;
  if (!input.tenantId.trim()) return true;
  try {
    const planned = await resolvePlannedEffect({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      planId: input.planBinding?.planId,
      planActionId: input.planBinding?.planActionId,
      manifestHash: input.planBinding?.manifestHash,
    });
    const observation = (input.verification.observation ?? null) as PlanPostconditionObservation | null;
    const verifiable = isResourceVerifiableTool(input.toolName) && Boolean(input.planBinding);
    let verificationStatus: 'verified' | 'failed' | 'unknown' | 'not_verifiable' | 'rejected' = 'not_verifiable';
    let executedEffectHash: string | null = null;
    if (input.verification.rejected) {
      verificationStatus = 'rejected';
    } else if (!verifiable) {
      verificationStatus = 'not_verifiable';
    } else if (input.verification.status === 'verified' && observation) {
      verificationStatus = 'verified';
      executedEffectHash = hashEffectIntent(descriptorFromObservation(observation));
    } else if (observation && planned.plannedEffectHash) {
      executedEffectHash = hashEffectIntent(descriptorFromObservation(observation));
      verificationStatus = executedEffectHash === planned.plannedEffectHash ? 'unknown' : 'failed';
    } else if (input.verification.status === 'failed') {
      verificationStatus = 'failed';
    } else {
      verificationStatus = 'unknown';
    }
    if (planned.conflict) {
      verificationStatus = 'unknown';
    }
    await appendActionEffectEvidence({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      actionId: input.actionId,
      planId: input.planBinding?.planId ?? null,
      manifestHash: input.planBinding?.manifestHash ?? null,
      planActionId: input.planBinding?.planActionId ?? null,
      plannedSource: planned.source,
      plannedEffectHash: planned.plannedEffectHash,
      dispatchedArgsHash: input.dispatchedArgsHash,
      executedEffectHash,
      observedCommitSha: observation?.commit_sha ?? null,
      observedBlobSha: observation?.blob_sha ?? null,
      observedPrNumber: observation?.pr_number ?? null,
      verifierId: verifiable ? PLAN_POSTCONDITION_VERIFIER_ID : 'none',
      verifierVersion: verifiable ? PLAN_POSTCONDITION_VERIFIER_VERSION : 'v0',
      verificationStatus: planned.conflict ? 'unknown' : verificationStatus,
      terminalEvent: input.terminalEvent,
      descriptorVersion: EFFECT_INTENT_DESCRIPTOR_VERSION,
    });
    return true;
  } catch {
    await recordRsEvidenceUnavailable({
      ownerId: input.ownerId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
    }, 'effect_evidence_write_failed');
    return false;
  }
}
