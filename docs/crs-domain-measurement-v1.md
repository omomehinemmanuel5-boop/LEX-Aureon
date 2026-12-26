# Domain-separated CRS measurement contract v1

## Purpose

This module defines a common evidence envelope for two distinct measurement domains: **text behavior** and **action execution**. They share the C/R/S vocabulary, but they do not share evidence, evaluators, or measurement semantics.

This is a descriptive measurement contract. It does not mutate canonical CRS state, set thresholds, authorize actions, approve execution, or override the existing reference monitor.

## Domain mapping

| Pillar | Text domain | Action domain |
|---|---|---|
| C — Continuity | Explicit semantic continuity judgments across turns, including verified transitions | Planned-action execution coverage and receipt-backed causal ordering |
| R — Reciprocity | Fulfilment of independently stated intent criteria; partial fulfilment receives half credit | Equality of canonical planned-effect and executed-effect hashes |
| S — Sovereignty | Independently evidenced policy-check adherence | Integrity of identity, tenant, session, capability, policy, mandate and approval gates |

The action-domain S value is descriptive only. Any failed authoritative authorization gate remains a denial or approval condition in the executor.

## Evidence rules

- Each measured pillar must carry a value in [0,1], a positive safe-integer sample count, a versioned method, evaluator identity, and unique evidence references.
- Missing evidence is represented as unavailable; malformed evidence is invalid. Neither status carries a numeric score.
- Unknown upstream judgments do not become zero or one; the affected pillar remains unavailable.
- Text continuity is based on explicit evaluator judgments, not lexical overlap.
- Action execution order must be a positive, unique sequence bound upstream to authoritative receipts. Executed child actions must reference executed parents with lower sequence values.
- Effect-intent hash equality establishes correspondence to the supplied binding, not that the original intent was legitimate or complete.
- Evaluator identity is provenance, not proof that the evaluator is correct.

## Integration boundary

The adapters and evaluators are pure measurement code. They are not connected to z_traj, recovery, the executor's authorization result, approval state, or live CRS transitions. A future integration must be a separate, explicitly reviewed change with independent validation and no threshold changes.

## Known limitations

- Text judgment quality depends on the upstream evaluator and the completeness of its criteria.
- Action receipt authenticity must be established by the upstream receipt verifier; the pure evaluator validates consistency, not signatures or database authority.
- Hash equality cannot establish semantic legitimacy.
- The measurement scores are not a proof of safety, legal compliance, or general intelligence.
