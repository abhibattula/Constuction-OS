# Quickstart: Feature 002 — Real Estimating Core, Commercial Bidding, Public Bid Search

**Feature**: 002-estimating-core-gc-bidding | **Date**: 2026-08-16

This is the delta from feature 001's quickstart, which remains the reference for getting the app
running (including `pnpm dev:db` for a local Postgres on a machine with neither Postgres nor Docker).

---

## Prerequisites

Unchanged: Node 22 LTS, pnpm 10. **This feature adds no new runtime dependency.**

Everything still runs green with **no environment variables, no database and no network**:

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm evals
```

That posture is load-bearing here specifically: the cost model, the formula grammar, the condition
predicates and the allocation arithmetic are all pure modules with no `server-only` import, so the
eval harness can exercise them under `tsx` and CI needs no secrets to prove the money math.

---

## New environment variables

**None, in the end.** This table used to hold one:

| Variable | Required | Purpose |
|---|---|---|
| ~~`OPPORTUNITY_SOURCE_FEDERAL_API_KEY`~~ | — | **Not read anywhere in the codebase, as shipped (group H).** It would have raised the federal opportunities API from its unauthenticated ceiling, and the shipped adapter does not use that API at all: it reads the published daily bulk extract, which needs no key, carries no rate limit, and is what the publisher directs high-volume consumers to (research.md D13). An environment variable nothing reads is worse than none, so it was never added. If a future adapter needs the per-request API, the variable belongs in `src/lib/env.ts` in the same change that reads it |

No variable is added. Bid delivery email reuses the existing mail integration; if it is
unconfigured, the download path still works and the email option reports the integration is off,
consistent with how every other integration degrades.

---

## Migrations

Seven, applied in order, additive → backfill → enforce → remove:

```bash
pnpm db:migrate
```

| # | Adds |
|---|---|
| 0037 | Price-book cost components, `crew`, waste and effective-date columns |
| 0038 | Estimate-line components, `base_quantity`, `waste_bps`, `labor_hours`, `line_type` |
| 0039 | Measurement detail (`pitch_rise`, `stories`, `layer_count`, steep/low-slope areas, `measurement_facet`) |
| 0040 | Assembly structure (`position`, optional items, per-item waste, `assembly_variable`) |
| 0041 | `condition_modifier`, `estimate_line_modifier` |
| 0042 | Drops the dead `cost_breakdown` column |
| 0043 | Estimate/company overhead, profit, contingency, tax basis |
| 0044 | Bidding tables; the `estimator` role |
| 0045 | Opportunity tables; company service area and trade classification |
| 0046 | `compliance_document`; the required-document designation |

**THE NUMBERS ABOVE ARE THE PLAN'S, AND THE PLAN WAS OPTIMISTIC.** Every fix round that needed its own
file spent one, so what actually shipped runs from `0037` to `0054` and is still growing — the bidding
tables are `0051`, the opportunity tables `0053`, and `compliance_document` is `0055` when it lands.
`src/db/migrations/meta/_journal.json` is the answer; this table is the shape of the work, not its
addressing.

Each is its own file. None is ever edited after it is authored — an environment that ran an earlier
version of an edited migration silently lacks whatever was added to it, which is a mistake this
project has already made once.

**Every default is neutral.** After migrating and before changing any setting, existing estimates
must produce byte-identical totals — that is SC-010, and `totals.regression.test.ts` asserts it.

---

## Seed

`pnpm db:seed` gains, all labelled as industry baseline and therefore blocking a send until the
contractor replaces them (the existing FR-008 discipline, now extended to conditions):

- a starter **crew** with a burdened rate
- a **condition set** on the industry-standard bands — steep-slope at 7–9/12, 10–12/12 and above
  12/12; a two-storey-and-above height adder; tear-off by layer count
- the **corrected steep-slope assembly item**, whose formula is now conditional on pitch instead of
  charging every square on every job

---

## Verifying the feature end to end

```bash
pnpm dev:db      # terminal 1
pnpm dev:turbo   # terminal 2 → http://localhost:3000
```

**1. The conditions actually condition.** Create two measurements on the same property — one at
6/12, single storey, one layer; one at 10/12, two storeys, two layers. Draft an estimate from each.
The first must carry **no** steep-slope charge. The second must carry steep-slope, height and
tear-off adders, each naming the band it matched.

**2. The number explains itself.** Open a line on the second estimate. Each condition shows its name,
why it applied, and the cents it added. Those amounts must sum exactly to the difference between the
line's unadjusted and adjusted cost. If they do not reconcile to the cent, the closure invariant is
broken and the panel is lying.

**3. Waste lands where it belongs.** The field-shingle line carries waste; starter, ridge cap and
drip edge do not. Type a quantity directly over a calculated one — waste must not be applied on top
of what you typed.

**4. Unknown scope is a rate, not a guess.** Mark decking replacement as a unit price. The base total
must not change. It must appear on the bid document as a rate billed at actual.

**5. The bid is submittable.** Approve the estimate, create a bid package, add a scope statement with
at least one exclusion, record an addendum, and try to submit. Submission must be refused, naming the
unacknowledged addendum. Acknowledge it, then submit — as an **estimator**, submission must still be
refused, naming owner/office as the required role.

**6. The bid is not a proposal.** Inspect every bid package surface: no share link, no signature
request, no payment affordance.

**7. Opportunities are honest.** Open the opportunities view. It shows when it was last retrieved.
Every opportunity links to its official public source. Nothing anywhere claims to alert you to new
matches — retrieval is on demand by design, and the page says so rather than leaving you to notice.

Before that: set a trade classification and a service area in Settings > Company. Until you do, the
opportunities view tells you which of the two is missing rather than showing an empty list (FR-033d).
Note that the federal source publishes city and state and no county, so a service area of counties
alone matches nothing from it — the settings field says as much, and so does the opportunities page
beside the empty list.

**And expect nothing to be retrieved.** The federal source is seeded **switched off**
(`endpointVerified: false` on the adapter), because its base URL was written from the extract's
published description rather than from a request nobody here could make. Pressing Refresh reads
nothing and the page says so and why. Four artefacts turn it on — `docs/ops/launch-gates.md` 6.8 and
task T124 — and until then this step verifies the copy, the configuration gate and the source block,
not a retrieval. To exercise a retrieval, `src/test/opportunity-fixtures.ts` switches the source on
the way an operator would.

---

## What is deliberately not here

- **Insurance restoration.** No claim-format estimate, no supplements, no depreciation handling.
  A different product with different rules; explicitly out of scope.
- **Public-works payroll compliance.** No prevailing-wage determinations, no certified payroll, no
  subcontractor listing. Public opportunities are used to find projects and the general contractors
  bidding them, not to bid public work directly — bidding it directly requires the above.
- **Private bid networks.** Not ingested in any form. The approved-source registry is the enforcement
  point, and they are absent from it.
- **Job actuals.** Still unwritten (constitution VI). The cost model records labor hours and
  per-component costs specifically so actuals become comparable when a job-closing slice lands, and
  that slice must implement it rather than defer again.
