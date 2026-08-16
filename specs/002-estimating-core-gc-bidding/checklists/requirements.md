# Specification Quality Checklist: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Purpose**: Validate specification completeness and quality before proceeding to planning
**Created**: 2026-08-16
**Feature**: [spec.md](../spec.md)

## Content Quality

- [X] No implementation details (languages, frameworks, APIs)
- [X] Focused on user value and business needs
- [X] Written for non-technical stakeholders
- [X] All mandatory sections completed

## Requirement Completeness

- [X] No [NEEDS CLARIFICATION] markers remain
- [X] Requirements are testable and unambiguous
- [X] Success criteria are measurable
- [X] Success criteria are technology-agnostic (no implementation details)
- [X] All acceptance scenarios are defined
- [X] Edge cases are identified
- [X] Scope is clearly bounded
- [X] Dependencies and assumptions identified

## Feature Readiness

- [X] All functional requirements have clear acceptance criteria
- [X] User scenarios cover primary flows
- [X] Feature meets measurable outcomes defined in Success Criteria
- [X] No implementation details leak into specification

## Validation notes

**Iteration 1 — two requirements failed "testable and unambiguous" and were corrected:**

- **FR-032** said "at defined thresholds", which defines nothing and cannot be tested. Now states 60,
  30 and 7 days — the intervals general contractors actually track certificates against.
- **FR-037** said the system "MUST NOT retrieve data from any source whose terms prohibit automated
  collection". That is a rule about the world, not about the system, and no test can evaluate it.
  Restated as a positive, checkable constraint: ingestion is only possible from an explicit recorded
  list of approved sources, each carrying the basis for access. The prohibition is then enforced by
  what is absent from the list, which a test *can* assert.

**Deliberate specification decisions worth recording:**

- Named external services were kept out of the spec (the description mentioned SAM.gov and NAICS
  238160). They are implementation choices about *how* FR-033 is satisfied and belong in the plan.
- No [NEEDS CLARIFICATION] markers were raised. Two candidates were considered and resolved by
  informed default instead, both recorded in Assumptions: whether public opportunities are for
  bidding directly (no — they identify projects and the GCs bidding them, since direct public work
  would drag in prevailing-wage payroll that is explicitly out of scope), and whether a crew is
  modelled as named members (no — an average burdened cost and a size reproduce the daily cost
  exactly, and members can be added later without changing the calculation).
- SC-010 ("existing estimates produce byte-identical totals after migration") exists because this
  feature rewrites the money model underneath a product with live data. It is the criterion that
  makes the rebuild safe to attempt incrementally.
