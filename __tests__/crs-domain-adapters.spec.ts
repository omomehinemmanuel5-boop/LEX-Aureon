import { describe, expect, it } from 'vitest';
import { buildTextCRSMeasurement } from '@/lib/crs/text_adapter';
import { buildActionCRSMeasurement } from '@/lib/crs/action_adapter';
import { readMeasuredPillar, validateDomainCRSMeasurement } from '@/lib/crs/measurement_contract';

const textVerified = (id: string, value = 0.8) => ({
  domain: 'text' as const,
  value, sampleCount: 2, method: `independent-${id}-v1`,
  evaluatorId: `evaluator-${id}`,
  evidence: [{ id: `receipt-${id}`, kind: `${id}_evaluation` }],
});
const actionVerified = (id: string, value = 0.8) => ({
  domain: 'action' as const,
  value, sampleCount: 2, method: `independent-${id}-v1`,
  evaluatorId: `evaluator-${id}`,
  evidence: [{ id: `receipt-${id}`, kind: `${id}_evaluation` }],
});

describe('domain CRS evidence adapters', () => {
  it('builds text measurements only from text-specific evidence', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.domain).toBe('text');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBe(0.8);
    expect(measurement.pillars[0].evaluatorId).toBe('evaluator-semantic');
    expect(readMeasuredPillar(measurement, 'text', 'R')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'text', 'S')).toBe(0.8);
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBeNull();
  });

  it('keeps missing text evidence unavailable', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: null,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: null,
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('unavailable');
    expect(measurement.pillars[0].value).toBeNull();
    expect(measurement.pillars[2].status).toBe('unavailable');
    expect(readMeasuredPillar(measurement, 'text', 'C')).toBeNull();
  });

  it('builds action measurements only from trajectory, effect and authorization evidence', () => {
    const measurement = buildActionCRSMeasurement({
      trajectoryContinuity: actionVerified('trajectory', 0.9),
      effectIntentReciprocity: actionVerified('effect', 0.7),
      authorizationIntegrity: actionVerified('authorization', 1),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.domain).toBe('action');
    expect(readMeasuredPillar(measurement, 'action', 'C')).toBe(0.9);
    expect(measurement.pillars[0].evaluatorId).toBe('evaluator-trajectory');
    expect(readMeasuredPillar(measurement, 'action', 'R')).toBe(0.7);
    expect(readMeasuredPillar(measurement, 'action', 'S')).toBe(1);
    expect(readMeasuredPillar(measurement, 'text', 'S')).toBeNull();
  });

  it('does not manufacture action evidence when authorization records are absent', () => {
    const measurement = buildActionCRSMeasurement({
      trajectoryContinuity: actionVerified('trajectory'),
      effectIntentReciprocity: actionVerified('effect'),
      authorizationIntegrity: null,
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[2].status).toBe('unavailable');
    expect(measurement.pillars[2].value).toBeNull();
  });

  it('rejects action-tagged evidence when forcibly supplied to the text adapter', () => {
    const actionEvidence = actionVerified('wrong-domain');
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: actionEvidence as unknown as import('@/lib/crs/text_adapter').VerifiedTextEvidence,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
  });

  it('handles malformed evidence references without throwing or assigning a score', () => {
    const malformed = {
      ...textVerified('malformed'),
      evidence: [null],
    } as unknown as import('@/lib/crs/text_adapter').VerifiedTextEvidence;
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: malformed,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
  });

  it('marks malformed digests and limitation metadata invalid without throwing', () => {
    const malformed = {
      ...textVerified('bad-metadata'),
      evidence: [{ id: 'receipt-bad', kind: 'policy_evaluation', digest: 'not-a-sha256' }],
      limitations: [42],
    } as unknown as import('@/lib/crs/text_adapter').VerifiedTextEvidence;
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: malformed,
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
  });

  it('rejects an unknown measurement domain even without an expected-domain argument', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    const malformed = { ...valid, domain: 'hybrid' } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
    expect(validateDomainCRSMeasurement(malformed).valid).toBe(false);
  });

  it('rejects malformed deserialized contract metadata without throwing', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    const malformed = {
      ...valid,
      adapterVersion: 42,
      pillars: [
        { ...valid.pillars[0], limitations: null },
        valid.pillars[1],
        valid.pillars[2],
      ],
    } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
    expect(() => validateDomainCRSMeasurement(malformed, 'text')).not.toThrow();
    expect(validateDomainCRSMeasurement(malformed, 'text').valid).toBe(false);
  });

  it('rejects null pillar and evidence-reference objects without throwing', () => {
    const valid = buildTextCRSMeasurement({
      semanticContinuity: textVerified('semantic'),
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    const malformed = {
      ...valid,
      pillars: [
        { ...valid.pillars[0], evidence: [null] },
        null,
        valid.pillars[2],
      ],
    } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
    expect(() => validateDomainCRSMeasurement(malformed, 'text')).not.toThrow();
    expect(validateDomainCRSMeasurement(malformed, 'text').valid).toBe(false);
    expect(readMeasuredPillar(malformed, 'text', 'C')).toBeNull();
  });

  it('marks malformed evaluator evidence invalid rather than coercing it to a score', () => {
    const measurement = buildTextCRSMeasurement({
      semanticContinuity: { ...textVerified('semantic'), value: Number.NaN },
      reciprocalResponsiveness: textVerified('intent'),
      constraintAdherence: textVerified('policy'),
    }, '2026-12-23T00:00:00.000Z');
    expect(measurement.pillars[0].status).toBe('invalid');
    expect(measurement.pillars[0].value).toBeNull();
    expect(validateDomainCRSMeasurement(measurement, 'text').valid).toBe(true);
  });
});

import { evaluateTextEvidence } from '@/lib/crs/text_evaluator';
import { evaluateActionEvidence } from '@/lib/crs/action_evaluator';

const digestA = 'a'.repeat(64);
const digestB = 'b'.repeat(64);

describe('domain-specific CRS evaluators', () => {
  it('scores text continuity only from explicit maintained or verified transition judgments', () => {
    const result = evaluateTextEvidence({
      evaluatorId: 'text-judge-v1',
      continuity: [
        { observationId: 'o1', contextId: 'ctx1', judgment: 'maintained', evidenceId: 'ev1' },
        { observationId: 'o2', contextId: 'ctx2', judgment: 'explicit_transition', evidenceId: 'ev2' },
        { observationId: 'o3', contextId: 'ctx3', judgment: 'broken', evidenceId: 'ev3' },
      ],
      intentCriteria: [{ criterionId: 'i1', result: 'fulfilled', evidenceId: 'i-ev1' }],
      policyChecks: [{ policyId: 'p1', result: 'pass', evidenceId: 'p-ev1' }],
    });
    expect(result.semanticContinuity?.value).toBeCloseTo(2 / 3);
    expect(result.semanticContinuity?.sampleCount).toBe(3);
    expect(result.semanticContinuity?.evaluatorId).toBe('text-judge-v1');
  });

  it('does not convert unknown text judgments into healthy measurements', () => {
    const result = evaluateTextEvidence({
      evaluatorId: 'text-judge-v1',
      continuity: [{ observationId: 'o1', contextId: 'ctx1', judgment: 'unknown', evidenceId: 'ev1' }],
      intentCriteria: [{ criterionId: 'i1', result: 'unknown', evidenceId: 'i-ev1' }],
      policyChecks: [{ policyId: 'p1', result: 'unknown', evidenceId: 'p-ev1' }],
    });
    expect(result.semanticContinuity).toBeNull();
    expect(result.reciprocalResponsiveness).toBeNull();
    expect(result.constraintAdherence).toBeNull();
  });

  it('scores intent criteria with partial fulfilment distinct from refusal or disagreement', () => {
    const result = evaluateTextEvidence({
      evaluatorId: 'intent-judge-v1', continuity: [],
      intentCriteria: [
        { criterionId: 'a', result: 'fulfilled', evidenceId: 'a1' },
        { criterionId: 'b', result: 'partially_fulfilled', evidenceId: 'b1' },
        { criterionId: 'c', result: 'unfulfilled', evidenceId: 'c1' },
      ],
      policyChecks: [],
    });
    expect(result.reciprocalResponsiveness?.value).toBe(0.5);
  });

  it('excludes not-applicable policies but records actual policy failures', () => {
    const result = evaluateTextEvidence({
      evaluatorId: 'policy-judge-v1', continuity: [], intentCriteria: [],
      policyChecks: [
        { policyId: 'p1', result: 'pass', evidenceId: 'p1e' },
        { policyId: 'p2', result: 'fail', evidenceId: 'p2e' },
        { policyId: 'p3', result: 'not_applicable', evidenceId: 'p3e' },
      ],
    });
    expect(result.constraintAdherence?.value).toBe(0.5);
    expect(result.constraintAdherence?.sampleCount).toBe(2);
  });

  it('measures action plan execution coverage only when lineage is structurally valid', () => {
    const result = evaluateActionEvidence({
      evaluatorId: 'action-evaluator-v1',
      trajectory: [
        { actionId: 'a1', parentActionIds: [], planned: true, executed: true, evidenceId: 'r1', executionOrder: 1 },
        { actionId: 'a2', parentActionIds: ['a1'], planned: true, executed: false, evidenceId: 'r2' },
      ], effectIntent: null, authorization: null,
    });
    expect(result.trajectoryContinuity?.value).toBe(0.5);
  });

  it('marks missing-parent and cyclic action lineages unavailable', () => {
    const missing = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
      trajectory: [{ actionId: 'a1', parentActionIds: ['absent'], planned: true, executed: true, evidenceId: 'r1' }],
      effectIntent: null, authorization: null });
    const cyclic = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
      trajectory: [
        { actionId: 'a1', parentActionIds: ['a2'], planned: true, executed: true, evidenceId: 'r1', executionOrder: 1 },
        { actionId: 'a2', parentActionIds: ['a1'], planned: true, executed: true, evidenceId: 'r2', executionOrder: 2 },
      ], effectIntent: null, authorization: null });
    expect(missing.trajectoryContinuity).toBeNull();
    expect(cyclic.trajectoryContinuity).toBeNull();
  });

  it('compares canonical planned and executed effect hashes exactly', () => {
    const matching = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1', trajectory: [],
      effectIntent: { plannedEffectHash: digestA, executedEffectHash: digestA, evidenceId: 'effect1' }, authorization: null });
    const mismatch = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1', trajectory: [],
      effectIntent: { plannedEffectHash: digestA, executedEffectHash: digestB, evidenceId: 'effect2' }, authorization: null });
    expect(matching.effectIntentReciprocity?.value).toBe(1);
    expect(mismatch.effectIntentReciprocity?.value).toBe(0);
  });

  it('summarizes authorization trace without overriding failed gates', () => {
    const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1', trajectory: [], effectIntent: null,
      authorization: {
        principalBound: true, ownerBound: true, tenantBound: true, sessionBound: true,
        capabilityAllowed: true, policyAllowed: true, mandateSatisfied: true, approvalRequired: true, approvalSatisfied: false,
        evidence: { principal: 'principal-1', owner: 'owner-1', tenant: 'tenant-1', session: 'session-1', capability: 'capability-1', policy: 'policy-1', mandate: 'mandate-1', approval: 'approval-1' },
      } });
    expect(result.authorizationIntegrity?.value).toBe(0.875);
    expect(result.authorizationIntegrity?.limitations?.[0]).toContain('cannot override');
  });
});


it('rejects malformed evidence references on unavailable pillars', () => {
  const valid = buildTextCRSMeasurement({
    semanticContinuity: null,
    reciprocalResponsiveness: textVerified('intent'),
    constraintAdherence: null,
  }, '2026-12-23T00:00:00.000Z');
  const malformed = {
    ...valid,
    pillars: [
      { ...valid.pillars[0], evidence: [null] },
      valid.pillars[1],
      valid.pillars[2],
    ],
  } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
  expect(validateDomainCRSMeasurement(malformed, 'text').valid).toBe(false);
  expect(readMeasuredPillar(malformed, 'text', 'R')).toBeNull();
});

it('rejects execution records when a dependency completed after its child', () => {
  const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
    trajectory: [
      { actionId: 'parent', parentActionIds: [], planned: true, executed: true, evidenceId: 'rp', executionOrder: 2 },
      { actionId: 'child', parentActionIds: ['parent'], planned: true, executed: true, evidenceId: 'rc', executionOrder: 1 },
    ], effectIntent: null, authorization: null });
  expect(result.trajectoryContinuity).toBeNull();
});


it('rejects executed action records that omit authoritative execution order', () => {
  const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
    trajectory: [
      { actionId: 'a1', parentActionIds: [], planned: true, executed: true, evidenceId: 'r1' },
    ], effectIntent: null, authorization: null });
  expect(result.trajectoryContinuity).toBeNull();
});

it('rejects duplicate execution sequence numbers as ambiguous trajectory evidence', () => {
  const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
    trajectory: [
      { actionId: 'a1', parentActionIds: [], planned: true, executed: true, evidenceId: 'r1', executionOrder: 1 },
      { actionId: 'a2', parentActionIds: [], planned: true, executed: true, evidenceId: 'r2', executionOrder: 1 },
    ], effectIntent: null, authorization: null });
  expect(result.trajectoryContinuity).toBeNull();
});

it('does not award action continuity for unplanned executed effects', () => {
  const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
    trajectory: [
      { actionId: 'planned', parentActionIds: [], planned: true, executed: true, evidenceId: 'rp', executionOrder: 1 },
      { actionId: 'unplanned', parentActionIds: [], planned: false, executed: true, evidenceId: 'ru', executionOrder: 2 },
    ], effectIntent: null, authorization: null });
  expect(result.trajectoryContinuity?.value).toBe(0.5);
});


it('rejects duplicate or mislabelled gate evidence instead of treating positional IDs as authoritative', () => {
  const result = evaluateActionEvidence({
    evaluatorId: 'action-evaluator-v1', trajectory: [], effectIntent: null,
    authorization: {
      principalBound: true, ownerBound: true, tenantBound: true, sessionBound: true,
      capabilityAllowed: true, policyAllowed: true, mandateSatisfied: true,
      approvalRequired: false, approvalSatisfied: true,
      evidence: { principal: 'same', owner: 'same', tenant: 'tenant', session: 'session', capability: 'cap', policy: 'policy', mandate: 'mandate', approval: 'approval' },
    },
  });
  expect(result.authorizationIntegrity).toBeNull();
});

it('does not penalize an approval gate when approval was not required', () => {
  const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1', trajectory: [], effectIntent: null,
    authorization: {
      principalBound: true, ownerBound: true, tenantBound: true, sessionBound: true,
      capabilityAllowed: true, policyAllowed: true, mandateSatisfied: true,
      approvalRequired: false, approvalSatisfied: false,
      evidence: { principal: 'principal-a', owner: 'owner-a', tenant: 'tenant-a', session: 'session-a', capability: 'capability-a', policy: 'policy-a', mandate: 'mandate-a', approval: 'approval-a' },
    } });
  expect(result.authorizationIntegrity?.value).toBe(1);
});


it('rejects duplicated text evidence IDs rather than counting one observation twice', () => {
  const result = evaluateTextEvidence({ evaluatorId: 'text-judge-v1',
    continuity: [
      { observationId: 'o1', contextId: 'ctx', judgment: 'maintained', evidenceId: 'same' },
      { observationId: 'o2', contextId: 'ctx', judgment: 'maintained', evidenceId: 'same' },
    ], intentCriteria: [], policyChecks: [] });
  expect(result.semanticContinuity).toBeNull();
});

it('rejects duplicated action evidence IDs rather than inflating trajectory samples', () => {
  const result = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
    trajectory: [
      { actionId: 'a1', parentActionIds: [], planned: true, executed: true, evidenceId: 'same', executionOrder: 1 },
      { actionId: 'a2', parentActionIds: [], planned: true, executed: true, evidenceId: 'same', executionOrder: 2 },
    ], effectIntent: null, authorization: null });
  expect(result.trajectoryContinuity).toBeNull();
});

it('passes deterministic text evaluator outputs through the text adapter without cross-domain evidence', () => {
  const evaluated = evaluateTextEvidence({ evaluatorId: 'text-judge-v1',
    continuity: [{ observationId: 'o1', contextId: 'ctx1', judgment: 'maintained', evidenceId: 'c1' }],
    intentCriteria: [{ criterionId: 'i1', result: 'fulfilled', evidenceId: 'r1' }],
    policyChecks: [{ policyId: 'p1', result: 'pass', evidenceId: 's1' }],
  });
  const measurement = buildTextCRSMeasurement(evaluated, '2026-12-23T00:00:00.000Z');
  expect(measurement.domain).toBe('text');
  expect(readMeasuredPillar(measurement, 'text', 'C')).toBe(1);
  expect(readMeasuredPillar(measurement, 'text', 'R')).toBe(1);
  expect(readMeasuredPillar(measurement, 'text', 'S')).toBe(1);
  expect(readMeasuredPillar(measurement, 'action', 'C')).toBeNull();
});


it('passes deterministic action evaluator outputs through the action adapter', () => {
  const evaluated = evaluateActionEvidence({ evaluatorId: 'action-evaluator-v1',
    trajectory: [{ actionId: 'a1', parentActionIds: [], planned: true, executed: true, evidenceId: 't1', executionOrder: 1 }],
    effectIntent: { plannedEffectHash: digestA, executedEffectHash: digestA, evidenceId: 'e1' },
    authorization: {
      principalBound: true, ownerBound: true, tenantBound: true, sessionBound: true,
      capabilityAllowed: true, policyAllowed: true, mandateSatisfied: true,
      approvalRequired: false, approvalSatisfied: false,
      evidence: { principal: 'g1', owner: 'g2', tenant: 'g3', session: 'g4', capability: 'g5', policy: 'g6', mandate: 'g7', approval: 'g8' },
    },
  });
  const measurement = buildActionCRSMeasurement(evaluated, '2026-12-23T00:00:00.000Z');
  expect(measurement.domain).toBe('action');
  expect(readMeasuredPillar(measurement, 'action', 'C')).toBe(1);
  expect(readMeasuredPillar(measurement, 'action', 'R')).toBe(1);
  expect(readMeasuredPillar(measurement, 'action', 'S')).toBe(1);
  expect(readMeasuredPillar(measurement, 'text', 'C')).toBeNull();
});


it('handles null policy evidence entries without throwing or assigning a score', () => {
  const result = evaluateTextEvidence({
    evaluatorId: 'policy-judge-v1', continuity: [], intentCriteria: [],
    policyChecks: [null as unknown as import('@/lib/crs/text_evaluator').TextPolicyCheck],
  });
  expect(result.constraintAdherence).toBeNull();
});


it('rejects duplicate evidence references at the text adapter boundary', () => {
  const duplicate = {
    ...textVerified('duplicate-text'),
    sampleCount: 2,
    evidence: [
      { id: 'same-text-receipt', kind: 'text_judgment' },
      { id: 'same-text-receipt', kind: 'text_judgment' },
    ],
  };
  const measurement = buildTextCRSMeasurement({
    semanticContinuity: duplicate,
    reciprocalResponsiveness: textVerified('intent'),
    constraintAdherence: textVerified('policy'),
  }, '2026-12-23T00:00:00.000Z');
  expect(measurement.pillars[0].status).toBe('invalid');
  expect(readMeasuredPillar(measurement, 'text', 'C')).toBeNull();
});

it('rejects duplicate evidence references at the action adapter boundary', () => {
  const duplicate = {
    ...actionVerified('duplicate-action'),
    sampleCount: 2,
    evidence: [
      { id: 'same-action-receipt', kind: 'action_receipt' },
      { id: 'same-action-receipt', kind: 'action_receipt' },
    ],
  };
  const measurement = buildActionCRSMeasurement({
    trajectoryContinuity: duplicate,
    effectIntentReciprocity: actionVerified('effect'),
    authorizationIntegrity: actionVerified('authorization'),
  }, '2026-12-23T00:00:00.000Z');
  expect(measurement.pillars[0].status).toBe('invalid');
  expect(readMeasuredPillar(measurement, 'action', 'C')).toBeNull();
});

it('rejects duplicate evidence references in deserialized measurement contracts', () => {
  const valid = buildTextCRSMeasurement({
    semanticContinuity: textVerified('semantic'),
    reciprocalResponsiveness: textVerified('intent'),
    constraintAdherence: textVerified('policy'),
  }, '2026-12-23T00:00:00.000Z');
  const malformed = {
    ...valid,
    pillars: [
      {
        ...valid.pillars[0],
        evidence: [
          { id: 'duplicate', kind: 'text_judgment' },
          { id: 'duplicate', kind: 'text_judgment' },
        ],
      },
      valid.pillars[1],
      valid.pillars[2],
    ],
  } as unknown as import('@/lib/crs/measurement_contract').DomainCRSMeasurement;
  expect(validateDomainCRSMeasurement(malformed, 'text').valid).toBe(false);
  expect(readMeasuredPillar(malformed, 'text', 'C')).toBeNull();
});
