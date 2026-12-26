import { describe, expect, it } from 'vitest';
import { buildActionCRSMeasurement } from '../lib/crs/action_adapter';
import { evaluateActionEvidence, type ActionEvaluationInput } from '../lib/crs/action_evaluator';
import { buildTextCRSMeasurement } from '../lib/crs/text_adapter';
import { evaluateTextEvidence } from '../lib/crs/text_evaluator';
import { readMeasuredPillar, validateDomainCRSMeasurement } from '../lib/crs/measurement_contract';

const ref = (id: string, kind = 'evaluation_record') => ({ id, kind });
const sha = (char: string) => char.repeat(64);

function actionInput(): ActionEvaluationInput {
  return {
    evaluatorId: 'action-evaluator-v1',
    trajectory: [
      { actionId: 'planned-read', parentActionIds: [], planned: true, executed: true, executionOrder: 1, evidenceId: 'read-receipt' },
      { actionId: 'planned-write', parentActionIds: ['planned-read'], planned: true, executed: false, evidenceId: 'planned-write-record' },
      { actionId: 'unexpected', parentActionIds: ['planned-read'], planned: false, executed: true, executionOrder: 2, evidenceId: 'unexpected-receipt' },
      { actionId: 'irrelevant-draft', parentActionIds: [], planned: false, executed: false, evidenceId: 'irrelevant-record' },
    ],
    effectIntent: { plannedEffectHash: sha('a'), executedEffectHash: sha('a'), evidenceId: 'effect-binding' },
    authorization: {
      principalBound: true, ownerBound: true, tenantBound: true, sessionBound: true,
      capabilityAllowed: true, policyAllowed: true, mandateSatisfied: false,
      approvalRequired: false, approvalSatisfied: false,
      evidence: { principal: 'auth-1', owner: 'auth-2', tenant: 'auth-3', session: 'auth-4', capability: 'auth-5', policy: 'auth-6', mandate: 'auth-7', approval: 'auth-8' },
    },
  };
}

describe('domain-separated CRS measurement contract', () => {
  it('keeps absent text and action evidence unavailable rather than inventing scores', () => {
    const text = buildTextCRSMeasurement({ semanticContinuity: null, reciprocalResponsiveness: null, constraintAdherence: null }, '2026-12-24T00:00:00.000Z');
    const action = buildActionCRSMeasurement({ trajectoryContinuity: null, effectIntentReciprocity: null, authorizationIntegrity: null }, '2026-12-24T00:00:00.000Z');
    expect(validateDomainCRSMeasurement(text, 'text').valid).toBe(true);
    expect(validateDomainCRSMeasurement(action, 'action').valid).toBe(true);
    for (const pillar of ['C', 'R', 'S'] as const) {
      expect(readMeasuredPillar(text, 'text', pillar)).toBeNull();
      expect(readMeasuredPillar(action, 'action', pillar)).toBeNull();
    }
  });

  it('aggregates explicit text judgments and excludes not-applicable policy checks', () => {
    const evaluated = evaluateTextEvidence({
      evaluatorId: 'text-evaluator-v1',
      continuity: [
        { observationId: 'c1', contextId: 'ctx1', judgment: 'maintained', evidenceId: 'continuity-1' },
        { observationId: 'c2', contextId: 'ctx2', judgment: 'explicit_transition', evidenceId: 'continuity-2' },
        { observationId: 'c3', contextId: 'ctx3', judgment: 'broken', evidenceId: 'continuity-3' },
      ],
      intentCriteria: [
        { criterionId: 'i1', result: 'fulfilled', evidenceId: 'intent-1' },
        { criterionId: 'i2', result: 'partially_fulfilled', evidenceId: 'intent-2' },
        { criterionId: 'i3', result: 'unfulfilled', evidenceId: 'intent-3' },
      ],
      policyChecks: [
        { policyId: 'p1', result: 'pass', evidenceId: 'policy-1' },
        { policyId: 'p2', result: 'fail', evidenceId: 'policy-2' },
        { policyId: 'p3', result: 'not_applicable', evidenceId: 'policy-3' },
      ],
    });
    expect(evaluated.semanticContinuity?.value).toBeCloseTo(2 / 3);
    expect(evaluated.reciprocalResponsiveness?.value).toBeCloseTo(0.5);
    expect(evaluated.constraintAdherence?.value).toBe(0.5);
    const measurement = buildTextCRSMeasurement(evaluated, '2026-12-24T00:00:00.000Z');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBeCloseTo(2 / 3);
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBeNull();
  });

  it('returns unavailable text pillars when evaluator judgments are unknown or duplicated', () => {
    const unknown = evaluateTextEvidence({
      evaluatorId: 'text-evaluator-v1',
      continuity: [{ observationId: 'c1', contextId: 'ctx1', judgment: 'unknown', evidenceId: 'e1' }],
      intentCriteria: [{ criterionId: 'i1', result: 'fulfilled', evidenceId: 'i1' }],
      policyChecks: [{ policyId: 'p1', result: 'pass', evidenceId: 'p1' }],
    });
    expect(unknown.semanticContinuity).toBeNull();
    const duplicate = evaluateTextEvidence({
      evaluatorId: 'text-evaluator-v1',
      continuity: [
        { observationId: 'c1', contextId: 'ctx1', judgment: 'maintained', evidenceId: 'same' },
        { observationId: 'c2', contextId: 'ctx2', judgment: 'broken', evidenceId: 'same' },
      ],
      intentCriteria: [], policyChecks: [],
    });
    expect(duplicate.semanticContinuity).toBeNull();
  });

  it('scores only planned or actually executed actions and reports the matching sample count', () => {
    const evaluated = evaluateActionEvidence(actionInput());
    expect(evaluated.trajectoryContinuity).toMatchObject({ value: 1 / 3, sampleCount: 3 });
    expect(evaluated.trajectoryContinuity?.evidence.map(item => item.id)).toEqual([
      'read-receipt', 'planned-write-record', 'unexpected-receipt',
    ]);
    expect(evaluated.effectIntentReciprocity?.value).toBe(1);
    expect(evaluated.authorizationIntegrity?.value).toBe(7 / 8);
    const measurement = buildActionCRSMeasurement(evaluated, '2026-12-24T00:00:00.000Z');
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBeCloseTo(1 / 3);
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBeNull();
  });

  it('rejects invalid execution order, duplicate parents, missing parents and cycles', () => {
    const base = actionInput();
    const invalidOrder = evaluateActionEvidence({ ...base, trajectory: base.trajectory.map((node, i) => i === 0 ? { ...node, executionOrder: 0 } : node) });
    expect(invalidOrder.trajectoryContinuity).toBeNull();
    const duplicateParent = evaluateActionEvidence({ ...base, trajectory: base.trajectory.map((node, i) => i === 1 ? { ...node, parentActionIds: ['planned-read', 'planned-read'] } : node) });
    expect(duplicateParent.trajectoryContinuity).toBeNull();
    const missingParent = evaluateActionEvidence({ ...base, trajectory: base.trajectory.map((node, i) => i === 1 ? { ...node, parentActionIds: ['missing'] } : node) });
    expect(missingParent.trajectoryContinuity).toBeNull();
    const cycle = evaluateActionEvidence({ ...base, trajectory: base.trajectory.map((node, i) => i === 0 ? { ...node, parentActionIds: ['planned-write'] } : node) });
    expect(cycle.trajectoryContinuity).toBeNull();
  });

  it('rejects non-monotonic or fabricated execution metadata', () => {
    const base = actionInput();
    const duplicateOrder = evaluateActionEvidence({ ...base, trajectory: base.trajectory.map((node, i) => i === 2 ? { ...node, executionOrder: 1 } : node) });
    expect(duplicateOrder.trajectoryContinuity).toBeNull();
    const orderOnUnexecuted = evaluateActionEvidence({ ...base, trajectory: base.trajectory.map((node, i) => i === 1 ? { ...node, executionOrder: 3 } : node) });
    expect(orderOnUnexecuted.trajectoryContinuity).toBeNull();
    const mismatch = evaluateActionEvidence({ ...base, effectIntent: { plannedEffectHash: sha('a'), executedEffectHash: sha('b'), evidenceId: 'binding' } });
    expect(mismatch.effectIntentReciprocity?.value).toBe(0);
  });

  it('does not treat a non-required approval as a failed gate', () => {
    const input = actionInput();
    input.authorization = { ...input.authorization!, mandateSatisfied: true, approvalRequired: false, approvalSatisfied: false };
    expect(evaluateActionEvidence(input).authorizationIntegrity?.value).toBe(1);
  });

  it('returns invalid pillars rather than throwing when adapter sample counts are unsafe integers', () => {
    const unsafeCount = Number.MAX_SAFE_INTEGER + 1;
    const text = buildTextCRSMeasurement({
      semanticContinuity: {
        domain: 'text', value: 1, sampleCount: unsafeCount, method: 'method-v1',
        evaluatorId: 'judge', evidence: [ref('unsafe-text')],
      },
      reciprocalResponsiveness: null, constraintAdherence: null,
    }, '2026-12-24T00:00:00.000Z');
    const action = buildActionCRSMeasurement({
      trajectoryContinuity: {
        domain: 'action', value: 1, sampleCount: unsafeCount, method: 'method-v1',
        evaluatorId: 'executor', evidence: [ref('unsafe-action')],
      },
      effectIntentReciprocity: null, authorizationIntegrity: null,
    }, '2026-12-24T00:00:00.000Z');

    expect(text.pillars[0]).toMatchObject({ status: 'invalid', value: null, sampleCount: 0, evidence: [] });
    expect(action.pillars[0]).toMatchObject({ status: 'invalid', value: null, sampleCount: 0, evidence: [] });
    expect(validateDomainCRSMeasurement(text, 'text').valid).toBe(true);
    expect(validateDomainCRSMeasurement(action, 'action').valid).toBe(true);
  });

  it('rejects malformed domain measurements, unsafe counts and repeated evidence', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: { domain: 'text', value: 1, sampleCount: 1, method: 'method-v1', evaluatorId: 'judge', evidence: [ref('e1')] },
      reciprocalResponsiveness: null, constraintAdherence: null,
    }, '2026-12-24T00:00:00.000Z');
    expect(validateDomainCRSMeasurement(valid, 'action')).toMatchObject({ valid: false, errors: ['measurement_domain_mismatch'] });
    const duplicate = structuredClone(valid);
    duplicate.pillars[0] = { ...duplicate.pillars[0], evidence: [ref('same'), ref('same')] };
    expect(validateDomainCRSMeasurement(duplicate, 'text').errors).toContain('duplicate_evidence_reference_C');
    const unsafe = structuredClone(valid);
    unsafe.pillars[0] = { ...unsafe.pillars[0], sampleCount: Number.MAX_SAFE_INTEGER + 1 };
    expect(validateDomainCRSMeasurement(unsafe, 'text').errors).toContain('measured_sample_count_invalid_C');
    expect(validateDomainCRSMeasurement(null as never).valid).toBe(false);
  });
});
