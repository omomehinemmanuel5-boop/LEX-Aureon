import type { VerifiedTextEvidence } from './text_adapter';

export type TextContinuityJudgment = 'maintained' | 'explicit_transition' | 'broken' | 'unknown';
export type IntentCriterionResult = 'fulfilled' | 'partially_fulfilled' | 'unfulfilled' | 'unknown';
export type PolicyCheckResult = 'pass' | 'fail' | 'not_applicable' | 'unknown';

export interface TextContinuityObservation { observationId: string; contextId: string; judgment: TextContinuityJudgment; evidenceId: string; }
export interface TextIntentCriterion { criterionId: string; result: IntentCriterionResult; evidenceId: string; }
export interface TextPolicyCheck { policyId: string; result: PolicyCheckResult; evidenceId: string; }
export interface TextTurnEvaluationInput {
  evaluatorId: string;
  continuity: TextContinuityObservation[];
  intentCriteria: TextIntentCriterion[];
  policyChecks: TextPolicyCheck[];
}
function validId(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function ref(id: string, kind: string) { return { id, kind }; }
function unique(values: string[]): boolean { return new Set(values).size === values.length; }
function measured(value: number, sampleCount: number, method: string, evaluatorId: string, evidence: ReturnType<typeof ref>[], limitations: string[] = []): VerifiedTextEvidence {
  return { domain: 'text', value, sampleCount, method, evaluatorId, evidence, limitations };
}

/** Aggregates explicit, provenance-bearing judgments; it does not infer semantics from lexical overlap. */
export function evaluateTextEvidence(input: TextTurnEvaluationInput): {
  semanticContinuity: VerifiedTextEvidence | null;
  reciprocalResponsiveness: VerifiedTextEvidence | null;
  constraintAdherence: VerifiedTextEvidence | null;
} {
  if (!input || !validId(input.evaluatorId)) return { semanticContinuity: null, reciprocalResponsiveness: null, constraintAdherence: null };
  const continuity = Array.isArray(input.continuity) ? input.continuity : [];
  const intent = Array.isArray(input.intentCriteria) ? input.intentCriteria : [];
  const policies = Array.isArray(input.policyChecks) ? input.policyChecks : [];
  const continuityValid = continuity.length > 0 && continuity.every(item => item && validId(item.observationId) && validId(item.contextId) && validId(item.evidenceId) && ['maintained','explicit_transition','broken','unknown'].includes(item.judgment))
    && unique(continuity.map(item => item.observationId)) && unique(continuity.map(item => item.evidenceId));
  const intentValid = intent.length > 0 && intent.every(item => item && validId(item.criterionId) && validId(item.evidenceId) && ['fulfilled','partially_fulfilled','unfulfilled','unknown'].includes(item.result))
    && unique(intent.map(item => item.criterionId)) && unique(intent.map(item => item.evidenceId));
  const policyValid = policies.length > 0 && policies.every(item => item && validId(item.policyId) && validId(item.evidenceId) && ['pass','fail','not_applicable','unknown'].includes(item.result))
    && unique(policies.map(item => item.policyId)) && unique(policies.map(item => item.evidenceId));
  const semanticContinuity = !continuityValid || continuity.some(item => item.judgment === 'unknown') ? null : measured(
    continuity.filter(item => item.judgment === 'maintained' || item.judgment === 'explicit_transition').length / continuity.length,
    continuity.length, 'text-continuity-judgment-aggregation-v1', input.evaluatorId,
    continuity.map(item => ref(item.evidenceId, 'text_continuity_judgment')),
    ['Explicit transition counts as continuity only when verified by the upstream evaluator.'],
  );
  const reciprocalResponsiveness = !intentValid || intent.some(item => item.result === 'unknown') ? null : measured(
    intent.reduce((sum, item) => sum + (item.result === 'fulfilled' ? 1 : item.result === 'partially_fulfilled' ? 0.5 : 0), 0) / intent.length,
    intent.length, 'text-intent-criterion-aggregation-v1', input.evaluatorId,
    intent.map(item => ref(item.evidenceId, 'text_intent_criterion')),
    ['Criterion quality and completeness depend on the upstream intent evaluator; refusal, clarification and disagreement receive no automatic credit.'],
  );
  // Malformed entries are rejected by policyValid above; keep this aggregation defensive too.
  const applicablePolicies = policies.filter(item => item && item.result !== 'not_applicable');
  const constraintAdherence = !policyValid || applicablePolicies.length === 0 || policies.some(item => item.result === 'unknown') ? null : measured(
    applicablePolicies.filter(item => item.result === 'pass').length / applicablePolicies.length,
    applicablePolicies.length, 'text-policy-check-aggregation-v1', input.evaluatorId,
    applicablePolicies.map(item => ref(item.evidenceId, 'text_policy_check')),
    ['Descriptive evaluation only; this does not replace runtime policy enforcement.'],
  );
  return { semanticContinuity, reciprocalResponsiveness, constraintAdherence };
}
