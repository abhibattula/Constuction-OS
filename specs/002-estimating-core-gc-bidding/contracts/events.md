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

| Entity | Actions |
|---|---|
| `price_book_item` | `labor_recomputed`, `components_edited` |
| `crew` | `created`, `updated`, `deleted` |
| `condition_modifier` | `created`, `updated`, `deactivated`, `baseline_cleared` |
| `estimate` | `pricing_mode_changed`, `overhead_changed`, `profit_changed` |
| `estimate_line` | `conditions_applied` (with the applied set), `line_type_changed`, `waste_changed` |
| `bid_package` | `created`, `no_bid_recorded`, `estimate_attached`, `submitted`, `outcome_recorded`, `subcontract_recorded` |
| `bid_addendum` | `recorded`, `acknowledged` |
| `compliance_document` | `created`, `superseded`, `deleted` |
| `opportunity_decision` | `recorded` |

`estimate_line.conditions_applied` is the one that matters for trust: it records which conditions
moved the money and by how much, at the moment they were applied. Combined with the immutable
`estimate_line_modifier` rows, it is what lets a contractor answer a general contractor asking why a
number is what it is — months later, after the catalog has changed.
