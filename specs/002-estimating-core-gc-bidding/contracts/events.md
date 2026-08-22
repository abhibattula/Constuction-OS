# Event Contracts: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Feature**: 002-estimating-core-gc-bidding | **Date**: 2026-08-16

Background work uses the existing Inngest client and the established webhook discipline
(verify → persist → enqueue → mark). This feature adds few events by design: the founder chose
on-demand opportunity retrieval, so there is no ingestion schedule.

---

## Jobs

| Event | Trigger | Contract |
|---|---|---|
| `bid/package.due-soon` | Cron, daily | For packages in `bidding` or `priced` whose `due_at` is within the warning window, notify the owner. **Only for accepted packages** — an opportunity the contractor has not accepted is not tracked (FR-033c) |
| `bid/package.deadline-passed` | Cron, hourly | Moves still-unsubmitted packages (`invited`, `bidding` or `priced`) past `due_at` to `missed` — FR-028's own words are "still unsubmitted", not "priced", and an invitation nobody ever priced is just as missed; this row originally said `priced` only, following data-model.md's arrow list, and the shipped sweep is argued from the FR (G2 review, L8). Guarded UPDATE with a rowcount check; `missed` is distinct from `no_bid` |
| `compliance/document.expiring` | Cron, daily | Surfaces documents at 60, 30 and 7 days. Idempotent per document per threshold — a re-run must not re-notify |
| `bid/package.deliver` | On submit, when the method is email | Three-phase: persist the delivery record, send outside the transaction, then guarded-attach the result. Failure sets `delivery_status = failed` with a reason **and surfaces it** — a bid believed sent and never received is indistinguishable from a missed deadline |
| `pricebook/labor.recompute` | User action only | Never scheduled. Recomputes derived labor for the named items, writing an audit row per item with a true pre-image |

**Deliberately absent**: any scheduled opportunity ingestion. Retrieval happens in the request that
serves the opportunities view (D13). If that decision is revisited, the job belongs here and
`FR-033`/`FR-033c` must change with it.

---

## Retrieval (in-request, not a job)

`refreshOpportunities` runs inside the user's request:

- Iterates `opportunity_source` where `enabled`; a source absent from the registry is unreachable.
- Per-source failure is isolated and reported — one source being down must not blank the list.
- No external call is made inside a database transaction (the rule the 001 polish pass established).
- Upserts on `(source_key, external_id)`; absent-on-this-pass sets `withdrawn_at` rather than
  deleting (FR-036).
- Records `retrieved_at` for display (FR-033b).

**Rate discipline**: prefer the published bulk extract over the per-request API where a source offers
one; the extract requires no key and carries no documented rate limit, and the publisher directs
high-volume consumers to it.

---

## Audit events added

Every one carries a true pre-image and the acting role.

**RECONCILED WITH THE SHIPPED CODE, 2026-08-22 (T105).** This table was written before the domain
functions were, and named six actions the code spells differently and two it does not have at all.
Every row below is now driven for real by `src/modules/audit/wiring.test.ts` and checked in to its
`EXPECTED_AUDIT_SURFACE`, so the two can no longer drift. The "as shipped" column is what the trail
actually says; the original names are kept beside them, because each difference is a decision worth
being able to read back.

| Entity | As shipped | Originally specified, and why it differs |
|---|---|---|
| `price_book_item` | `labor_derived`, `labor_recomputed` | `labor_derived` was missing here — pointing an item at a crew for the first time is its own act |
| `price_book_item` | `updated` | `components_edited`: a component split IS a reprice (`unit_cost_cents` becomes their sum), so it writes the same row a reprice writes, carrying the five numbers |
| `crew` | `created`, `updated` | `deleted`: **not implemented.** There is no `deleteCrew`. A crew is referenced by every item whose labour derives from it, and nobody has decided what deleting one should do to those costs. **It is a gap rather than a never-intended feature**: `crew.deleted_at` exists (`src/db/schema/pricebook.ts`) and no writer ever sets it, so the schema anticipated the delete and the domain never arrived. A soft-delete column with no writer is the sort of thing a later group implements without noticing the open question about derived labour costs |
| `condition_modifier` | `created`, `updated`, `deleted` | `deactivated` is spelled `deleted` — a soft delete, the vocabulary every other catalog row uses. `baseline_cleared`: **not implemented.** `baseline_labeled` is cleared as part of an `updated` row when the factor moves, not as an act of its own |
| `estimate` | `pricing_mode_changed`, `pricing_changed` | `overhead_changed` + `profit_changed` are one `pricing_changed` row: `setEstimatePricing` sets overhead, profit, contingency and tax basis in one guarded write, and splitting it would claim four acts where there was one |
| `estimate_line` | `created`, `updated` (both carrying the fields below) | `conditions_applied`, `line_type_changed` and `waste_changed` are not separate actions. The applied set rides on `created` as `appliedConditions`; the line type and the waste factor ride on `updated` with their pre-image |
| `bid_package` | `created`, `no_bid_recorded`, `estimate_attached`, `submitted`, `outcome_recorded`, `subcontract_recorded`, `bidding_started`, `missed`, `reopened`, `scope_reordered` | as specified, plus four the lifecycle grew |
| `bid_addendum` | `recorded`, `acknowledged`, `reprice_cleared` | as specified, plus the flag coming back down |
| `compliance_document` | `created`, `updated`, `superseded`, `deleted` | as specified, plus an edit that is not a supersession |
| `company` | `bid_required_document_kinds_changed` | not previously listed; FR-030's requirement set is a company setting |
| `opportunity_decision` | `recorded` | as specified |

The `estimate_line` row is the one that matters for trust: `appliedConditions` records which
conditions moved the money, at the moment they were applied. Combined with the immutable
`estimate_line_modifier` rows — which carry the basis, the factor and the delta in cents — it is what
lets a contractor answer a general contractor asking why a number is what it is, months later, after
the catalog has changed.
