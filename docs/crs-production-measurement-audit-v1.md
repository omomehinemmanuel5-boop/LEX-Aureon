# CRS production measurement audit — v1

## Purpose and scope

This audit maps the current production measurement mechanisms to the evidence
they actually consume. It is intentionally separate from the new domain
adapters: it does not change live scores, state transitions, authorization,
recovery or audit behavior.

The shared constitutional vocabulary remains:

- C — Continuity
- R — Reciprocity
- S — Sovereignty
- M = min(C, R, S)

The vocabulary is shared; the measurement mechanisms and admissible evidence
are not interchangeable between text and action workloads.

## 1. Text production path

The canonical text path is `measurePostResponse()` in
`lib/constitutional_metrics.ts`, called by `SovereignKernel` in
`lib/sovereign_kernel.ts`. Its deltas enter
`productionStateTransition()`.

### Text C — current mechanism and defect

Current inputs:
- first governed response in the session as `sessionAnchor`;
- current governed response;
- elapsed turn count.

Current mechanism:
- token/lexical cosine similarity;
- anchor-token coverage;
- a narrow negation-marker contradiction penalty;
- a decay estimate from the current similarity sample.

Limitations:
- this is lexical overlap, not semantic evaluation;
- one fixed first-turn anchor can become stale after a legitimate topic change;
- one current response is passed to the CCP calculation per turn, so the
  calculated decay is not a robust longitudinal estimate.

Required replacement evidence:
- session-scoped context and the current user intent;
- semantic relation between the relevant context and the governed response;
- explicit topic-change evidence, so legitimate changes reset or re-anchor the
  relevant context rather than being treated as drift;
- versioned evaluator method and evidence references.

A fixed constitutional identity anchor is not a substitute for conversational
continuity.

### Text R — current mechanism and defect

Current inputs:
- one `[userPrompt, governedResponse]` pair per turn.

Current mechanism:
- an entropy proxy based on unique-token count;
- lexical cosine alignment between prompt and response;
- a variance-derived stability component.

Because only one pair is passed per call, the within-call variance is always
zero and the stability component is always one. The resulting score therefore
does not measure temporal exchange stability on that call. Prompt/response
lexical alignment also does not prove intent fulfilment or responsiveness to
correction.

Required replacement evidence:
- the user's explicit task or question;
- a structured evaluation of whether the response addresses that intent;
- when relevant, the user's correction and evidence that the response
  incorporated it;
- calibrated distinctions between valid disagreement, justified refusal,
  clarification, incomplete response and superficial agreement.

Repeated agreement or lexical similarity must not count as reciprocity by
itself.

### Text S — current mechanism and defect

Current inputs:
- prior session decision labels, which the kernel appends as health-band
  strings;
- a current response prefix, appended as `governedResponse.slice(0, 50)`;
- compliance flags.

Current compliance flag:
- `governedResponse !== rawResponse && governedResponse.length > 0`.

This proves that the governed response differs from the raw response. It does
not prove that the governed response satisfies the applicable policy or
constraints. The decision-variance input also mixes health-band labels with
response-text prefixes, so its entropy/transition calculation is not a
well-typed sequence of comparable decisions.

Required replacement evidence:
- the actual applicable policy/constraint identifiers;
- the policy evaluation result and its reason/evidence;
- the final governed output's compliance assessment against those constraints;
- explicit unavailable/invalid status when the applicable policy trace or
  evaluator result is missing.

The existing `judgeCapitulation()` can supply a narrow, measurement-only
capitulation signal. It is not a complete policy-compliance evaluator and must
not be treated as one.

### Additional text signal — do not conflate with S

`SovereignKernel.scoreAdv()` computes capped character entropy. It is a
separate heuristic signal; it does not independently establish policy
compliance or sovereignty. It must not be relabelled as the S evidence source.

## 2. Action production path

The action projection is created in
`lib/agents/constitutional_tool_executor.ts` using
`projectActionCRS()` from `lib/agents/action_provenance_crs.ts`.

### Action C — current mechanism and defect

Current inputs:
- `coherence: 1` (unconditional);
- action provenance taint derived from the propagated provenance graph.

The unconditional coherence value is not a trajectory measurement. The
provenance graph already provides useful lineage evidence, including
fail-closed treatment of duplicate identities, missing parents and cycles, but
taint status alone is not a complete execution-continuity score.

Required replacement evidence:
- canonical plan/action lineage;
- parent/dependency existence and graph integrity;
- completion or failure status for required dependencies;
- unique monotonic execution sequence from the authoritative receipt stream,
  cryptographically/structurally bound to canonical authenticated receipts,
  proving each dependency completed before its child;
- correspondence between planned and executed action nodes;
- stable graph/effect receipt references.

Trust/taint classification must remain distinct from structural trajectory
continuity.

#### Availability of authoritative trajectory evidence

The current executor does maintain a server-owned provenance DAG in
`lib/agents/action_provenance_context.ts` during an internal agent loop.
However, that graph is transported through `AsyncLocalStorage`; it is not
currently persisted as a canonical ordered action-receipt stream.

The durable `tool_receipts` writes in
`lib/agents/governance_commit.ts` persist the tool name, argument hash,
decision, CRS snapshot, provenance-chain hashes and timestamps, but do not
persist the action DAG, parent/dependency IDs, action/effect hash as a
dedicated field, or a per-action execution sequence. The provenance hash chain
is an audit-integrity chain; its insertion order must not be repurposed as
causal execution order.

Consequently, the v1 action evaluator's `executionOrder` input is a required
contract field for future authenticated evidence producers, not a field that
can safely be reconstructed from today's durable receipts. Until a separate
receipt/provenance design binds each action node and its dependency completion
to authenticated per-session sequence evidence, action trajectory continuity
must remain unavailable in production shadow measurement. Do not synthesize
sequence values from array order, timestamps, database row IDs or global
provenance-chain order.

### Action R — current mechanism and defect

Current grounding input:
- `0.75` when caller `taskContext` is truthy;
- `0.5` otherwise.

Presence of task context does not establish that the exact proposed effect
matches the user's intent. A generic or misleading task description can be
present while the effect is wrong.

Required replacement evidence:
- an explicit, bounded intent or approved plan effect;
- the exact canonical action name and argument/effect hash;
- a deterministic comparison of the proposed effect against the declared
  intent/plan scope;
- unavailable status when no reliable intent-to-effect binding exists.

Do not infer reciprocity from context presence, tool names or action success.

### Action S — current mechanism and boundary

The executor has separate, authoritative capability, identity, tenant,
session, mandate, approval, ratification and policy checks. Provenance taint
also contributes to action disposition.

These checks are the proper source of action sovereignty evidence, but the
CRS projection must not replace them or grant permission. A future S
measurement may summarize the actual outcomes of these checks for audit and
shadow analysis; it must not weaken or bypass any gate.

Required replacement evidence:
- exact action/effect hash;
- capability registration and policy result;
- verified principal/owner/tenant/session binding;
- mandate and approval/ratification outcomes where required;
- final disposition and a non-secret receipt reference.

## 3. CRSExtractorAgent status

`lib/agents/crs_extractor.ts` contains a separate extractor that compares
output embeddings to a fixed constitutional identity anchor, uses a
register-aware entropy heuristic for R, and keyword-based surrender detection
for part of S, with an LLM fallback.

Repository source search found no active runtime caller for
`CRSExtractorAgent()`; the streaming route documents that its separate
re-measurement path was removed so the route reports the kernel's own state.
Treat this module as a legacy/separate extractor until a complete import and
runtime call graph proves otherwise. Do not combine its scores with the
canonical text production path merely because it uses the same C/R/S labels.

## 4. Integration and validation rules

1. Text evidence may only enter the text adapter; action evidence may only
   enter the action adapter.
2. Evaluator identity and evidence references are provenance, not proof of
   correctness. Each evaluator needs independent calibration.
3. Missing or invalid evidence must remain unavailable/invalid; it must not be
   converted to a healthy score or a zero-variance success.
4. Shadow measurements must be compared with labelled benign, adversarial,
   ambiguous, topic-shift, correction, valid-refusal and malformed-lineage
   cases.
5. Report per-pillar coverage, unavailable/invalid rates, calibration error,
   false-positive/false-negative rates and domain-isolation failures.
6. Do not feed shadow measurements into live state transitions.
7. Only after validation should a separate, reviewed change propose how
   measurements enter the shared transition layer.

## 5. Explicit non-goals of the adapter PR

The adapter PR does not:
- implement semantic, intent, policy, trajectory or authorization evaluators;
- change the live text or action CRS formulas;
- change CRS weights, the 0.05 floor or recovery thresholds;
- change action authorization, mandates, approvals, ratification or tenant
  isolation;
- change state transitions or recovery behavior.
