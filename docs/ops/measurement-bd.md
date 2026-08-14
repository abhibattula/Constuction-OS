# Measurement-provider partnership tracker

**Status: PENDING — founder business development.** No provider agreement exists. This document
is the tracker that gates spec task **T087** (provider ordering activation) and the definition of
what "done" means for it.

Nothing here blocks the product. Manual and photo-assisted measurement entry are first-class,
fully shipped paths (FR-005), and the spec forbids the estimate flow from ever blocking on a
provider. What is missing is the convenience of ordering a report from inside the app.

## Why this is a business dependency and not an engineering task

Aerial measurement APIs (GAF QuickMeasure, Roofr, EagleView) are partner programs, not self-serve
signups. Access requires a commercial agreement, a volume commitment or per-report pricing, and in
most cases a review of the integrating platform. An engineer cannot unblock this; a signed
agreement can.

The build anticipated that. `src/integrations/measurement-providers/types.ts` declares a
`MeasurementProvider` interface where `order`, `status`, and `ingest` are **optional** members.
The manual adapter (`manual.ts`) implements `createReport` only and declares
`capabilities.ordering: false`. A future provider adds the three optional methods without
touching the interface or any existing call site. `measurement_report` already carries
`provenance`, `provider_name`, `provider_order_id`, `status`, and `report_document_url`, so
ingesting a provider report needs no migration.

## What "done" looks like for T087

T087 is complete when all of the following are true. Anything short of all of them means the
feature is half-activated and should not ship to a design partner.

| # | Condition | Verify by |
| --- | --- | --- |
| 1 | A signed agreement or approved API access with at least one provider, with per-report pricing known | Countersigned agreement on file; pricing recorded in the table below |
| 2 | Provider credentials stored as environment variables, added to `.env.example` and `src/lib/env.ts` with a `hasIntegration()` group, absent-by-default | `pnpm test` still green with no env vars set |
| 3 | An adapter in `src/integrations/measurement-providers/<provider>.ts` implementing `order`, `status`, and `ingest`, with `capabilities.ordering: true` | Unit tests against recorded provider fixtures |
| 4 | `POST /api/webhooks/measurement/[provider]` following the house webhook shape: verify signature → persist raw event → enqueue → 200 | Signature-verification test that fails closed when the secret is unset |
| 5 | `measurement/order.requested` and `measurement/report.completed` job consumers in `src/jobs/measurement.ts` | Job tests |
| 6 | **Ingestion never silently overwrites a human-verified value.** This is a spec rule (FR-004, data-model.md), not a preference | A test that ingests a report over a `verified_by`-stamped quantity and asserts the human value survives, with the conflict surfaced |
| 7 | Order and status visible in the property's measurement UI, including the failure state — the estimator can always fall back to manual entry from that screen | Manual walkthrough |
| 8 | Failure path: provider slow (> 1 hour), no imagery, or errored leaves `measurement_report.status = failed`, notifies the estimator, and leaves manual entry available | Job test + walkthrough |
| 9 | Per-report cost recorded so it can be absorbed into subscription allowances | Pricing row below filled in |
| 10 | `docs/manual/estimating.md` updated to describe ordering, replacing the "not enabled yet" statement | Documentation diff |

## Candidate providers

| Provider | Posture | Notes | Status |
| --- | --- | --- | --- |
| GAF QuickMeasure | Manufacturer-affiliated, contractor-friendly pricing | Named in research D8 as a first-choice adapter | Not contacted |
| Roofr | Competitor-adjacent (sells its own proposal tooling) | Reports are strong; commercial conflict worth weighing before depending on them | Not contacted |
| EagleView | Market incumbent, highest per-report cost | Named in D8 as a second adapter "if partners demand it" | Not contacted |

## Tracker

Update this table as each step happens. This is the single source of truth for measurement-provider
BD progress — do not track it anywhere else.

| Item | Status | Date | Notes |
| --- | --- | --- | --- |
| Provider shortlist decided | PENDING — founder action | — | |
| First provider contacted | PENDING — founder action | — | |
| API/partner program application submitted | PENDING — founder action | — | |
| Commercial terms agreed (per-report price) | PENDING — founder action | — | Record the price; it sets the subscription allowance |
| Sandbox/API credentials issued | PENDING — founder action | — | |
| Agreement signed | PENDING — founder action | — | Unblocks T087 engineering |
| T087 adapter + webhook + jobs built | BLOCKED on the row above | — | See the "done" table |
| Provider ordering enabled for design partners | BLOCKED | — | |

## If no partnership lands

This is an acceptable outcome and the product does not stall. Contractors buy measurement reports
today from these same vendors' own web portals and re-key the numbers. The manual entry path
covers that, and photo-assisted entry covers roofs where no imagery exists at all (new
construction, heavy tree cover) — which is a case provider ordering never solves.

The cost of no partnership is one re-keying step per job, not a broken workflow. Say so plainly to
design partners rather than implying ordering is coming soon.
