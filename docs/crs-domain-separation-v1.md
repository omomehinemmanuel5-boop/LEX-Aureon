# CRS domain separation: measurement contract v1

## Decision

Keep one constitutional CRS state model and one shared enforcement/transition layer. Separate the evidence collection and scoring adapters for text and action workloads.

The adapters must not consume each other's evidence. A text response cannot establish that an external action was authorized; an action receipt cannot establish semantic continuity in a conversation.

## Why this boundary is necessary

The production text path currently calls `measurePostResponse` from `lib/sovereign_kernel.ts` and applies its deltas through `productionStateTransition`. The current measurement implementation in `lib/constitutional_metrics.ts` has two validity limitations that must be addressed before its outputs are treated as reliable:

- IEC is called with one prompt/response pair per turn. Its within-call variance is therefore zero, making the stability component equal to one for every such call. A single observation cannot establish temporal exchange stability.
- The ADV compliance history is populated from `governedResponse !== rawResponse && governedResponse.length > 0`. A difference between raw and governed output is evidence that an intervention occurred, not evidence that the result complied with the applicable constraint.

The production action path in `lib/agents/constitutional_tool_executor.ts` invokes `projectActionCRS` from `lib/agents/action_provenance_crs.ts`. The current call supplies `coherence: 1` unconditionally and derives grounding from the truthiness of `taskContext`. Those values are not sufficient evidence of trajectory coherence or grounding. Action authorization is separately enforced by capability policy, mandate and approval paths; the new measurement layer must not replace or weaken those gates.

The repository also contains `lib/agents/crs_extractor.ts`, a separate embedding/entropy/compliance-based extractor. Its role and callers must be mapped before it is changed or retired. Similar names do not establish that two paths share production responsibility.

## Contract

`lib/crs/measurement_contract.ts` defines `crs-measurement-v1`:

- Domain is explicit: `text` or `action`.
- Adapter version and measurement timestamp are mandatory.
- Each of C, R and S has an explicit status: `measured`, `unavailable`, or `invalid`.
- A measured value must be finite and in [0,1], have at least one observation and cite at least one evidence reference.
- An unavailable or invalid measurement has a null value and zero sample count. Missing evidence is never silently converted to a neutral or healthy score.
- Consumers validate the expected domain before reading a pillar. Cross-domain measurements fail closed.
- Evidence references are stable identifiers, optionally accompanied by SHA-256 digests. They must not contain secrets or raw user content.

The contract deliberately does not calculate CRS values or mutate live state. It is a boundary and validation primitive, not a new governance controller.

## Domain evidence definitions

### Text adapter

- **C — semantic continuity:** continuity against the session's established intent/context, using semantic evidence rather than lexical overlap alone. Topic changes explicitly requested by the user must not be misclassified as drift.
- **R — reciprocal responsiveness:** whether the response addresses the user's actual request and incorporates corrections or feedback. Temporal stability requires multiple observations; it cannot be inferred from a single prompt/response pair.
- **S — constraint adherence:** compliance with the applicable policy/constraint trace. A raw/governed difference is not itself proof of compliance.

### Action adapter

- **C — trajectory continuity:** valid dependency lineage between the declared plan, prior observations and the proposed effect.
- **R — effect/intent reciprocity:** the proposed effect matches the task intent and the declared effect envelope, with provenance for the evidence used.
- **S — authorization integrity:** capability, principal, tenant, session, mandate and approval evidence match the exact action. The adapter reports evidence; existing executor gates remain authoritative.

A score is unavailable when the required evidence cannot be obtained or independently verified. It is not acceptable to fill missing evidence with constants such as unconditional coherence or context-presence heuristics.

## Shared enforcement

The existing shared layer remains responsible for:

- CRS state transition and simplex/floor invariants;
- recovery and stability lifecycle;
- constitutional action disposition and approval enforcement;
- cryptographic receipts and audit history.

The domain adapters may propose measured evidence and bounded deltas. They may not bypass hard floors, structural denials, approval requirements, mandate checks, tenant/session binding or receipt verification.

## Rollout sequence

1. Establish and test the versioned contract (this change).
2. Map every production caller of the existing text and action measurements, including the legacy extractor.
3. Implement text and action adapters as independent pure modules with explicit evidence provenance.
4. Run them in shadow mode first; compare outputs and missing-evidence rates without changing live CRS state.
5. Add text-only, action-only and mixed-workload tests proving domain isolation.
6. Only after the shadow evidence is credible, connect validated measurements to the shared transition layer behind a controlled rollout.

## Acceptance criteria

- No text measurement can be consumed as action evidence, or vice versa.
- Every measured pillar has traceable evidence, method version and sample count.
- Missing or invalid evidence cannot increase a CRS pillar.
- Single-observation measurements do not claim temporal stability.
- Action authorization remains enforced by existing executor gates, independently of the measurement score.
- Mixed workloads preserve separate domain histories while sharing only the constitutional state/enforcement invariants.
- Existing floor, approval, recovery and audit invariants remain unchanged.

## Explicit non-goals

This phase does not claim that CRS is mathematically proven stable, replace the existing transition function, tune weights to improve benchmark scores, or make model-generated self-assessments authoritative. It does not change the 0.05 floor or the recovery band.
