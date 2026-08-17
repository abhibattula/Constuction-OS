# Pricing & Migration Requirements Quality Checklist: Feature 002

**Purpose**: Validate that the money-math and migration requirements are complete, unambiguous and
measurable **before** implementation — because this rewrites the pricing engine underneath live data,
and a requirement that is vague here becomes money that is wrong later.
**Created**: 2026-08-16
**Feature**: [spec.md](../spec.md)
**Depth**: Release gate · **Audience**: Author and reviewer, pre-implementation

**Note**: These items test whether the *requirements are well written* — not whether code works. An
unchecked box means the spec needs an edit, not that a test failed.

## Requirement Completeness — the money model

- [ ] CHK001 Is the rounding rule (mode and the point at which it is applied) stated in the spec itself, rather than only in the contracts document? [Gap, Spec §FR-008]
- [ ] CHK002 Are the constituent parts of "burdened hourly cost" enumerated, so two readers would compute the same burden? [Clarity, Spec §FR-002]
- [ ] CHK003 Is the allocation rule for distributing a cost-plus subtotal across lines specified, including how a remainder that cannot divide evenly is assigned? [Gap, Spec §FR-020]
- [ ] CHK004 Are requirements defined for an estimate whose lines carry **zero labor hours** when overhead is configured per labor hour? [Edge Case, Gap, Spec §FR-017]
- [ ] CHK005 Is the permitted range of a target-margin percentage bounded, given that a margin of 100% is not computable? [Gap, Spec §FR-018]
- [ ] CHK006 Are tie-breaking requirements defined for two conditions sharing the same application order? [Gap, Spec §FR-006]
- [ ] CHK007 For a materials-only tax basis, is it specified how the material portion of a line with mixed components is determined? [Gap, Spec §FR-022]
- [ ] CHK008 Are requirements defined for what a contractor sees when a condition *would* have applied but the measurement it depends on is absent? [Coverage, Spec §Edge Cases]

## Requirement Clarity — ambiguity that would move money

- [ ] CHK009 Is "recorded measurement values" (FR-007) the same set as "human-entered or verified" (FR-041), or are these two different standards? [Conflict, Spec §FR-007, §FR-041]
- [ ] CHK010 Is "the difference between the line's unadjusted and adjusted cost" defined per cost component, or across the whole line? [Ambiguity, Spec §FR-008]
- [ ] CHK011 Is "production rate" expressed in units per crew-day, per person-day, or per hour? [Ambiguity, Spec §FR-002]
- [ ] CHK012 Is "out of date" for a derived labor cost defined by a comparison that a reader could implement identically? [Clarity, Spec §FR-003]
- [ ] CHK013 Are the timezone and reference clock for expiry thresholds specified? [Clarity, Spec §FR-032]
- [ ] CHK014 Is "surfaced to the subcontractor" for a delivery failure defined concretely enough to be verifiable? [Measurability, Spec §FR-029e]

## Requirement Consistency

- [ ] CHK015 Do the baseline-blocking rules agree between proposals and bid packages — does a baseline-labelled *condition* block a bid submission the way it blocks a proposal send? [Gap, Conflict, Spec §FR-010, §FR-024]
- [ ] CHK016 Are the estimator role's permissions stated consistently across every surface it touches, including whether it may create or edit a scope statement? [Gap, Spec §FR-029f, §FR-023]
- [ ] CHK017 Do the waste requirements and the manual-quantity requirement agree on precedence when both could apply? [Consistency, Spec §FR-012, §FR-014]
- [ ] CHK018 Is the exclusion of unit-price and alternate lines from totals stated consistently everywhere totals are described? [Consistency, Spec §FR-015, §FR-016]

## Acceptance Criteria Quality

- [ ] CHK019 Is "no rounding discrepancy" defined as an exact equality rather than a tolerance? [Measurability, Spec §SC-002]
- [ ] CHK020 Is the population the "1,000 generated estimates" are drawn from characterised, so the criterion is reproducible rather than dependent on a generator nobody specified? [Measurability, Spec §SC-002, §SC-004]
- [ ] CHK021 Is "byte-identical totals" scoped to a defined set of outputs (which fields, which rows)? [Clarity, Spec §SC-010]
- [ ] CHK022 Can "an estimator can state why a price is what it is" be objectively assessed, or does it need a concrete artefact to check against? [Measurability, Spec §SC-003]
- [ ] CHK023 Is a threshold defined for SC-001's "steep-slope appears on roofs at or above the steep threshold" — is the threshold itself specified? [Clarity, Spec §SC-001]

## Migration & Live-Data Safety

- [ ] CHK024 Are requirements defined for what happens if a migration fails partway — is a rollback obligation stated? [Gap, Exception Flow]
- [ ] CHK025 Are requirements defined for estimates that are in flight (drafted but not approved) when the migration runs? [Gap, Coverage]
- [ ] CHK026 Are requirements defined for existing estimates that already carry per-line markup if a company later switches to cost-plus, given the two are mutually exclusive? [Gap, Conflict, Spec §FR-021]
- [ ] CHK027 Is the treatment of legacy lines whose cost cannot be attributed to a component stated as a requirement, rather than only as an implementation note? [Gap, Spec §FR-001]
- [ ] CHK028 Are requirements defined for approved and already-sent documents, so migration cannot alter a number a customer or general contractor has already seen? [Coverage, Gap, Spec §SC-009]
- [ ] CHK029 Is the ordering constraint between migrations stated as a requirement, given each depends on the previous backfill? [Assumption, Gap]

## Scenario & Edge Case Coverage

- [ ] CHK030 Are requirements defined for an addendum that arrives *after* a bid has been submitted? [Edge Case, Gap, Spec §FR-025]
- [ ] CHK031 Is it specified whether a missed deadline is recorded automatically or by a person? [Ambiguity, Spec §FR-028]
- [ ] CHK032 Is "a required compliance document" defined — which documents are required, and required by whom? [Gap, Spec §FR-032]
- [ ] CHK033 Is "service area" defined as something a contractor configures, given opportunity matching depends on it? [Gap, Spec §FR-033]
- [ ] CHK034 Are requirements defined for an allowance whose actual cost exceeds its cap? [Coverage, Spec §Edge Cases]
- [ ] CHK035 Are requirements defined for partial failure when several opportunity sources are queried and only some respond? [Exception Flow, Gap, Spec §FR-033]

## Dependencies & Assumptions

- [ ] CHK036 Is the assumption that an official public source remains available, in its current format, stated and its failure mode specified? [Assumption, Spec §FR-033]
- [ ] CHK037 Is the dependency on human-verified measurements for condition evaluation stated as a precondition users can act on, rather than an internal rule? [Assumption, Spec §FR-041]
- [ ] CHK038 Are the constitutional obligations this feature defers (job actuals) recorded in the spec itself, not only in the plan? [Traceability, Gap]

## Notes

- An unchecked item is a **spec edit**, not a bug. Resolve before `/speckit.tasks` where possible, or
  record the decision explicitly.
- CHK009, CHK015 and CHK026 are the three most likely to change the data model if resolved late.
- CHK001, CHK003 and CHK019 concern exactness. The whole trust argument of the condition panel rests
  on displayed amounts reconciling to the total; a tolerance anywhere in that chain voids it.
