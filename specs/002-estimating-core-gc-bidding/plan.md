# Implementation Plan: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Branch**: `002-estimating-core-gc-bidding` | **Date**: 2026-08-16 | **Spec**: [spec.md](./spec.md)
**Input**: Feature specification from `/specs/002-estimating-core-gc-bidding/spec.md`

## Summary

Replace the single blended `unit_cost_cents` with a five-component cost model (material, labor,
equipment, sub, other) that sums to the line cost under a database CHECK; derive labor from crew,
burdened rate and production rate with an override; make job conditions (pitch band, storey height,
tear-off layers, access, shift) first-class data that snapshot onto each priced line with the reason
and the cents each contributed; extend the quantity formula grammar so a charge can be conditional
at all. On top of that, add the documents a general contractor requires — scope statement, priced
alternates, unit-price schedule, allowances, addenda acknowledgment — as a bid package that is a
separate document from the homeowner proposal, and an on-demand feed of public bid opportunities
from official sources only.

The governing constraint is that this rewrites the money model underneath live data: every
increment must leave existing estimates producing byte-identical totals (SC-010).

## Technical Context

**Language/Version**: TypeScript 5.x (strict), Node 22 LTS
**Primary Dependencies**: Next.js 15 (App Router), Drizzle ORM, Zod, Inngest, Clerk (optional),
Resend, Anthropic SDK — all already in the project; **this feature adds no new runtime dependency**
**Storage**: PostgreSQL with row-level security on `company_id`; integer cents for money, bps for rates
**Testing**: Vitest with pglite (real Postgres in-process), Playwright (environment-gated), the
deterministic eval harness
**Target Platform**: Vercel-style serverless web, desktop and mobile browsers
**Project Type**: Single Next.js application (web)
**Performance Goals**: Interactions p75 < 100 ms; estimate repricing with conditions completes within
one request; opportunity retrieval is user-initiated and must show progress rather than block
**Constraints**: Zero-environment-variable rule — typecheck, lint, test, build and evals must stay
green with no secrets; money arithmetic in BigInt with one rounding rule; no external HTTP inside a
database transaction
**Scale/Scope**: Small contractors (3–100 employees); estimates of tens to low hundreds of lines;
opportunity retrieval bounded by the source's published limits

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-checked after Phase 1 design.*

| Principle | Assessment |
|---|---|
| **I. One Connected Data Model** | **PASS.** Bid packages, opportunities and compliance documents attach to the existing Company → Customer → Property → Lead → Estimate spine. A bid package references an existing `estimate`; it does not copy priced lines. No entity is duplicated. |
| **II. AI Drafts, Humans Approve** | **PASS, and strengthened.** FR-039 forbids the model returning any monetary value — already true, now extended to *factors*. FR-040/041 close a new hole this feature would otherwise open: a model asserting `layer_count: 2` would move money through a condition without ever returning a price. Conditions are evaluated server-side from human-entered or verified measurements only. |
| **III. Money Path Ships First** | **PASS.** This feature *is* the money path. Ordering puts the cost model before the documents that render it. |
| **IV. Field-First Simplicity** | **N/A.** No field surface in this feature. The 48px field-target rule is unaffected. |
| **V. Embed Commodities, Build Differentiators** | **PASS.** Bid delivery reuses the existing email integration; opportunity retrieval uses official public APIs and bulk extracts; the print-ready document reuses the existing print view. Nothing commodity is built in-house. See Complexity Tracking for the one item that needs recording. |
| **VI. Construction Memory From Day One** | **DEFERRED, WITH A CONDITION — see Complexity Tracking.** `job_actuals` still has no writers. This feature does not add a job-completion flow, so the obligation's trigger still cannot occur. But it makes the debt sharper: the whole point of a derived cost model is calibration against actuals. The condition below is binding. |
| **VII. Data Portability & Contractor Trust** | **PASS.** Every new table uses `tenantTable` (RLS on `company_id`) and must appear in the export bundle — enforced by the existing catalog-derived export completeness invariant. Every mutation of a cost, condition or bid state writes an audit row with a true pre-image. Opportunity data is public record and carries no contractor data outward. |

**Quality standards**: TDD on all money math (the closure invariant and the allocation invariant are
property tests). AI quality gate unchanged, and SC-008 adds an inspection that no monetary value
originates from the model. Accessibility and performance budgets unchanged.

**Legal guardrails**: No claim-negotiation features — insurance restoration is explicitly out of
scope. No money transmission. Contractors supply their own scope and contract language; the product
supplies structure, not legal text. Public opportunity data is used within the terms of its official
source, and FR-037 makes the approved-source list the enforcement point.

## Project Structure

### Documentation (this feature)

```text
specs/002-estimating-core-gc-bidding/
├── plan.md              # This file
├── research.md          # Phase 0 output
├── data-model.md        # Phase 1 output
├── quickstart.md        # Phase 1 output
├── contracts/           # Phase 1 output
│   ├── api.md
│   └── events.md
├── checklists/
│   └── requirements.md  # From /speckit.specify
└── tasks.md             # Phase 2 output (/speckit.tasks)
```

### Source Code (repository root)

```text
src/
├── db/
│   ├── schema/
│   │   ├── pricebook.ts        # + cost components, crew, waste, effective dates
│   │   ├── estimate.ts         # + components, base_quantity, waste_bps, labor_hours, line_type
│   │   ├── measurement.ts      # + stories, layer_count, pitch_rise, steep/low-slope areas
│   │   ├── conditions.ts       # NEW: condition_modifier, estimate_line_modifier
│   │   ├── bidding.ts          # NEW: bid_package, addendum, scope_statement, bid_delivery
│   │   ├── compliance.ts       # NEW: compliance_document
│   │   └── opportunity.ts      # NEW: opportunity, opportunity_source, opportunity_decision
│   └── migrations/             # 0037..0043, additive → backfill → enforce → remove
├── lib/
│   ├── money.ts                # NEW: the single rounding primitive, lifted from totals.ts
│   └── patch.ts                # existing isChanged — reused for every no-op guard
├── modules/
│   ├── pricebook/
│   │   ├── formula.ts          # parse → AST → evaluate; conditionals; new variables
│   │   ├── conditions.ts       # NEW: structured predicate evaluation
│   │   ├── labor.ts            # NEW: crew → burdened → production → unit cost
│   │   └── baseline.ts         # + baseline condition set; fixes the steep-slope formula
│   ├── estimate/
│   │   ├── totals.ts           # components, overhead, profit, contingency, allocation
│   │   ├── modifiers.ts        # NEW: application engine + closure invariant
│   │   └── index.ts            # line CRUD over the richer model
│   ├── bidding/                # NEW: bid package lifecycle, addenda, delivery record
│   ├── compliance/             # NEW: documents, expiry thresholds
│   └── opportunity/            # NEW: on-demand retrieval, matching, decisions
├── integrations/
│   └── opportunity-sources/    # NEW: one adapter per approved source, behind a registry
├── jobs/
│   └── estimate-draft.ts       # AI contract: base_quantity, suggestions-only modifiers
└── app/
    ├── (office)/
    │   ├── estimates/[id]/     # component editor, waste, line type, the "why" panel
    │   ├── bids/               # NEW: bid packages, addenda, delivery
    │   ├── opportunities/      # NEW: on-demand feed, bid/no-bid
    │   └── settings/
    │       ├── crews/          # NEW
    │       ├── conditions/     # NEW
    │       └── compliance/     # NEW
    └── api/
```

**Structure Decision**: Single Next.js application, unchanged from feature 001. New domain modules
follow the established shape — a `src/db/schema/*.ts` table module using `tenantTable`, a
`src/modules/*/index.ts` domain module whose only database access is via `withCompany`, and route
handlers or server actions that call the domain layer. Pure computation modules (`money.ts`,
`formula.ts`, `conditions.ts`, `labor.ts`) carry no `server-only` import so the eval harness can
import them under `tsx`, matching the existing `formula.ts` precedent.

## Complexity Tracking

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| **Principle VI deferred a second time** (`job_actuals` still has no writers) | This feature adds no job-completion flow, so the "every completed job writes actuals" trigger still cannot fire. Adding job completion here would double an already large feature and delay the fix to a live pricing bug. | Implementing actuals now was rejected because there is nothing to record actuals *against* — no job execution exists in the product. **Binding condition:** the cost model must record labor hours and per-component costs on every line (FR-005, FR-001) specifically so that actuals become comparable when they land, and the first slice that closes a job MUST implement VI rather than defer it again. |
| **A new role (estimator)** touching every existing permission check | Chosen deliberately in clarification: preparing a number and committing the company to it are different acts, and a GC bid is a binding commitment. | Reusing the two existing roles was the recommended, cheaper option and was rejected by the founder. The cost is a permission matrix change across existing surfaces; FR-029h bounds it by forbidding any widening of the `sales` role. |
| **Per-step rounding in the condition engine** rather than a single rounding at the end | The closure invariant (FR-008) requires the amounts shown to an estimator to sum *exactly* to the change in cost. That is only achievable if each step is rounded against the running basis and the recorded delta is the rounded amount. | Rounding once at the end was rejected because the displayed contributions would then not reconcile with the total, which defeats the entire purpose of showing them. The cost is sub-cent per unit. |
