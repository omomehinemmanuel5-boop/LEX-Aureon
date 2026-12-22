# CRS domain adapters — evidence ingestion v1

## Scope

This change adds independent text and action evidence adapters on top of
crs-measurement-v1. It does not connect either adapter to live state
transitions. The adapters are evidence-ingestion boundaries, not new
authorization or governance controllers.

## Non-interchangeable mechanisms

| Pillar | Text evidence | Action evidence |
| --- | --- | --- |
| C — Continuity | Semantic continuity with conversational context, accounting for explicit topic changes | Plan/dependency lineage and execution-trajectory consistency |
| R — Reciprocity | Fulfilment of user intent and relevant feedback incorporation | Match between declared intent and the exact proposed effect |
| S — Sovereignty | Compliance with the applicable policy/constraint trace | Integrity evidence from capability, identity, tenant, session, mandate and approval checks |

The same C/R/S vocabulary does not imply the same measurement mechanism.
A conversational response cannot establish that an external effect was
authorized. An action receipt cannot establish that a response preserved
semantic intent.

## Evidence rules

- Each adapter accepts only its own domain-specific evidence type.
- A numeric value must be finite, in [0,1], have a positive integer sample
  count, a named method, an evaluator identity and at least one evidence ref.
- Missing evidence is represented as unavailable with a null value.
- Malformed evidence is represented as invalid with a null value.
- Evaluator identity and evidence references provide provenance, not proof of
  evaluator correctness. Evaluators still require independent validation.
- No adapter infers compliance from a raw/governed text difference.
- No adapter infers action coherence from a constant or task-context presence.
- No adapter turns an action CRS score into permission to execute.

## Important limitations

These adapters do not yet implement semantic evaluation, intent judging,
policy evaluation, trajectory validation or authorization verification. They
accept evidence from those mechanisms once those mechanisms provide
independently verifiable outputs. Until then, the corresponding pillar remains
unavailable. This is intentional: inventing a numeric score from missing
evidence would create false certainty rather than improve measurement validity.

The existing production paths remain unchanged in this slice:
- text: measurePostResponse() and productionStateTransition();
- action: projectActionCRS() and the governed executor's independent
  capability/mandate/approval gates;
- CRSExtractorAgent remains a separately located extractor pending a complete
  caller and runtime-role map.

## Next integration gates

1. Identify concrete, independently testable evaluator outputs for each text
   and action pillar.
2. Prove evaluator calibration against adversarial, benign and ambiguous cases.
3. Attach evidence references to existing receipts/traces without storing raw
   secrets or unnecessary user content.
4. Run both adapters in shadow mode and report coverage, unavailable rates,
   invalid rates and domain-isolation failures.
5. Only then propose a separate change to the shared state-transition input.
