# Data Model: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Feature**: 002-estimating-core-gc-bidding | **Date**: 2026-08-16

Conventions inherited from feature 001 and not restated per-table: every tenant table is created via
`tenantTable`, carrying `company_id` with row-level security, `created_at`, `updated_at` and an
`id` UUID primary key. Money is integer cents. Rates are basis points (bps). Deletions are soft where
history matters. Every mutation writes an audit row carrying a true pre-image.

---

## 1. Cost model

### `price_book_item` (extended)

| Field | Type | Notes |
|---|---|---|
| `material_cost_cents` … `other_cost_cents` | int, NOT NULL, default 0 | Five components: material, labor, equipment, sub, other |
| `unit_cost_cents` | int, NOT NULL | **Retained.** CHECK-enforced equal to the sum of the five |
| `labor_basis` | enum | `none` \| `flat` \| `crew_production` \| `crew_hours` |
| `crew_id` | uuid → `crew` | Required when `labor_basis = crew_production` |
| `production_rate` | numeric(10,3) | Units of `unit` per crew-day. Must be > 0 when used |
| `crew_hours_per_unit` | numeric(10,4) | **Crew**-hours, not person-hours. Named to prevent the classic ambiguity |
| `labor_cost_source` | enum | `override` \| `derived` |
| `labor_cost_recomputed_at` | timestamptz | Compared against `crew.updated_at` for staleness |
| `waste_applies` | bool, default **false** | False is the important default — see D7 |
| `default_waste_bps` | int, nullable | |
| `taxable` | bool, default true | |
| `vendor_name` | text, nullable | |
| `effective_from` / `effective_to` | date, nullable | `to >= from` when both present |

**Retained unchanged**: `kind` (now a display/filter label only), `unit`, `name`, `sku`,
`default_markup_bps`, `origin`, `baseline_labeled`, `deleted_at`.

**Validation**: components sum to `unit_cost_cents`; `crew_production` requires a crew and a positive
production rate; an effective range must not invert.

### `crew` (new)

`name`, `size` (> 0), `base_hourly_cents`, `burden_bps` (>= 0), `hours_per_day` (default 8),
`origin` (`baseline` \| `manual`), `baseline_labeled`, `deleted_at`.

Derived: `loaded_daily_cost = size × hours_per_day × base_hourly_cents × (1 + burden_bps/10000)`.

### `estimate_line` (extended)

| Field | Type | Notes |
|---|---|---|
| `material_cost_cents` … `other_cost_cents` | int, NOT NULL, default 0 | Snapshotted **after** conditions applied |
| `unit_cost_cents` | int | CHECK-enforced sum, as above |
| `base_quantity` | numeric(12,3), NOT NULL | Pre-waste |
| `waste_bps` | int, NOT NULL, default 0 | |
| `quantity` | numeric(12,3) | **Retained.** Post-waste billed quantity |
| `labor_hours` | numeric(10,2), default 0 | Basis for per-labor-hour overhead |
| `line_type` | enum, default `standard` | `standard` \| `unit_price` \| `allowance` \| `alternate` \| `optional` \| `note` |
| `taxable` | bool, default true | |
| `estimated_quantity` | numeric(12,3), nullable | `unit_price` lines only; display, never billed |
| `allowance_cap_cents` | int, nullable | `allowance` lines only |
| `price_book_item_id` | uuid, nullable | Closes a blind spot: assembly-sourced lines currently cannot be traced to their catalog item |

**Removed**: `cost_breakdown` jsonb (no writer, no reader; superseded by real columns).

**Invariants**: `quantity = round(base_quantity × (1 + waste_bps/10000), 3)`; a manually entered
quantity sets `base_quantity = quantity` and `waste_bps = 0`; components sum to `unit_cost_cents`.

**Enforcement is deliberately two-stage.** The `estimate_line` sum CHECK and `base_quantity NOT NULL`
are *not* added with the columns. The columns necessarily exist before the writers that populate
them, so a constraint added in the same migration would reject every insert the shipped `addLine`,
`insertAssembly` and AI-draft paths make. The column migration asserts the invariant holds across
every existing row before it completes; a later migration (`0043_estimate-line-enforce.sql`, after
the writers are updated) adds the constraint `NOT VALID` then `VALIDATE`s it. `price_book_item` has
its CHECK immediately, because its writers were updated in the same group.

---

## 2. Conditions

### `condition_modifier` (new)

`code` (stable identifier, unique per company among non-deleted), `name`, `category`
(`pitch` \| `story` \| `layers` \| `access` \| `shift` \| `complexity` \| `region` \| `other`),
`target` (`material` \| `labor` \| `equipment` \| `sub` \| `other` \| `all`), `factor_bps`
(**delta**: 0 is neutral, negative permitted, > −10000), `apply_order` (default 100),
`condition` (typed JSON predicate, nullable = manual only), `applies_to_kinds` (text[], nullable =
all), `origin`, `baseline_labeled`, `active`, `deleted_at`.

**Predicate shape**: `always` | `all[]` | `any[]` | `not` | `compare{var, op, value}` |
`between{var, lower, upper}`. Evaluation returns `{matched, reason, missingVars}`.

### `estimate_line_modifier` (new)

Everything is **snapshotted at pricing time** — a later catalog change must not alter a priced line.

`estimate_line_id` (cascade delete), `condition_modifier_id` (nullable reference, for provenance
only), `code`, `name`, `target`, `factor_bps`, `apply_order`, `basis_cents` (the running per-unit
component cost this modifier multiplied), `delta_cents` (per unit), `line_delta_cents`
(**the change this modifier made to that component's line cost**), `reason` (the human sentence),
`source` (`auto` \| `manual` \| `ai_suggested`), `baseline_labeled`.

**`line_delta_cents` is NOT `delta_cents × quantity`**, which this document said until Group D
disproved it. The product does not telescope, so the closure invariant below cannot hold under it:
at quantity 0.333 with a 100-cent labour component and a +1000 bps modifier, the per-unit delta is
`round(10.0) = 10` and the product is `round(3.33) = 3`, while the line cost moves from
`round(33.3) = 33` to `round(36.63) = 37` — a change of 4. Where the two disagree the invariant
wins, because the invariant is what the "why is this number what it is" panel rests on. They agree
at every whole quantity, which is how the wrong definition survives a long time before anyone
notices.

**The closure invariant**: for each target component,
`final = base + Σ delta_cents` exactly, and `Σ line_delta_cents` equals the change in that
component's line cost. This is a property test, not a comment.

**Ordering**: `(apply_order, code)`. Stacking is multiplicative; each step rounds against the running
basis.

---

## 3. Estimate and company pricing

### `estimate` (extended)

`pricing_mode` (`line_markup` \| `cost_plus`, copied from company at creation, the pattern
`tax_rate_bps` already uses), `overhead_method` (`none` \| `per_labor_hour` \| `percent_of_cost`),
`overhead_rate_cents_per_hour`, `overhead_bps`, `profit_method` (`markup` \| `margin`),
`profit_bps`, `contingency_bps`, `tax_basis` (`full_subtotal` \| `material_only` \| `none`).

All default to neutral so migrated estimates compute identically (SC-010).

**Enforced invariant**: `cost_plus` requires every line's `markup_bps = 0`. Refused in the domain
layer rather than documented as a hazard.

### `company` (extended)

The same pricing defaults, seeding new estimates.

---

## 4. Commercial bidding

### `bid_package` (new)

`estimate_id` (nullable until priced), `lead_id` (nullable), `opportunity_id` (nullable — set when
created from a public opportunity), `general_contractor_name`, `project_name`,
`due_at` (timestamptz — **time matters, not just date**), `status`, `bid_no_bid_reason` (nullable),
`submitted_at`, `submitted_by`, `outcome` (`awarded` \| `lost` \| `no_decision`, nullable),
`outcome_recorded_at`, `subcontract_value_cents` (nullable), `subcontract_executed_on` (nullable).

**Status transitions**:
`invited` → `bidding` | `no_bid` ; `bidding` → `priced` ; `priced` → `submitted` | `missed` ;
`submitted` → `awarded` | `lost` | `no_decision`.
`missed` is entered when `due_at` passes with no submission — distinct from `no_bid`, which is a
decision. No transition out of `no_bid` or a terminal outcome except by creating a new package.

**Guard**: a package cannot enter `submitted` while any linked addendum is unacknowledged (FR-025),
and submission requires the owner/office role (FR-029g).

### `scope_statement` (new)

`bid_package_id`, and four ordered text collections: `inclusions`, `exclusions`, `clarifications`,
`assumptions`. Modelled as rows rather than free text so each can be reordered and rendered as a
list on the bid document.

**Correction (G1 review, M9).** This sentence used to say "reused across packages" as well, and the
schema cannot express it: `scope_statement.bid_package_id` is `NOT NULL` with no library table, so a
statement belongs to exactly one package for ever. That is the right call for this slice — FR-029
makes a submitted bid permanent, so a shared row an editor could change under ten submitted bids
would rewrite what ten general contractors were sent — but it is a call, and the document described a
capability the code does not have. **Reuse means COPY**: a template library plus a copy-on-add
action is T071a, and whoever builds the scope editor should build it that way rather than pointing
several packages at one row.

### `bid_addendum` (new)

`bid_package_id`, `number` (unique per package), `issued_on`, `received_at`, `summary`,
`document_storage_key` (nullable, tenant-prefixed), `acknowledged_at`, `acknowledged_by`,
`requires_reprice` (bool).

**Rule**: recording an addendum after the linked estimate was priced sets `requires_reprice`, and the
package cannot be submitted until every addendum is acknowledged.

### `bid_delivery` (new)

`bid_package_id`, `method` (`download` \| `email`), `recipient` (nullable), `sent_at`,
`document_hash`, `delivery_status` (`recorded` \| `sent` \| `failed`), `failure_reason` (nullable).

Append-only. A download is recorded as much as an email is, so "what did we send them, and when"
has one answer.

---

## 5. Compliance

### `compliance_document` (new)

`kind` (`insurance_certificate` \| `additional_insured_endorsement` \| `w9` \| `license` \|
`safety_rating` \| `bonding_capacity` \| `other`), `label`, `issued_on`, `expires_on` (nullable),
`storage_key` (tenant-prefixed), `issuer`, `reference`, `notes`, `superseded_by` (nullable self
reference).

**Endorsement is its own kind, deliberately**: a certificate of insurance does not itself confer
additional-insured status — that comes from an endorsement on the underlying policy. Recording them
as one field would let a contractor believe they are covered when they are not.

**Expiry**: surfaced at 60, 30 and 7 days. An expired document is flagged when a bid package is
assembled (FR-032).

---

## 6. Public opportunities

### `opportunity_source` (new, the approved-source registry)

`key`, `name`, `access_basis` (free text recording *why* access is permitted — public API, published
bulk extract, open-data portal), `base_url`, `enabled`.

**This table is the enforcement point for FR-037.** Retrieval iterates the registry; a source absent
from it cannot be reached. Adding a row is a deliberate, reviewable act.

### `opportunity` (new)

`source_key`, `external_id` (unique per source per company), `title`, `agency`, `naics_code`,
`place_of_performance`, `posted_on`, `due_at`, `official_url` (**required** — FR-034),
`raw_payload` jsonb, `retrieved_at`, `withdrawn_at` (nullable), `withdrawn_observed_at` (nullable).

### `opportunity_decision` (new)

`opportunity_id`, `decision` (`pursue` \| `no_bid`), `reason`, `decided_by`, `decided_at`,
`bid_package_id` (nullable, set when a pursue decision creates a package).

Retained indefinitely, including after the opportunity closes (FR-033a, FR-035).

---

## 7. Measurement (extended)

Added, all nullable so existing reports remain valid: `pitch_rise` (int, backfilled from
`predominant_pitch` where it parses), `stories`, `layer_count`, `decking_condition`,
`steep_sqft`, `low_slope_sqft`, `access_rating`, `flashing_ft`, `step_flashing_ft`, `gutter_ft`,
`downspout_ft`, `skylight_count`, `chimney_count`.

New child table `measurement_facet` for per-facet data; the existing `facets` jsonb is retained as
the raw provider payload rather than reinterpreted.

**Rule**: a condition predicate evaluates only against fields a human entered or verified (FR-041).
A NULL field means the condition does not apply *and* records that it could not be evaluated.

---

## 8. Roles

`app_user.role` gains `estimator` alongside `owner_office` and `sales`.

| Capability | owner_office | estimator | sales |
|---|---|---|---|
| Create/price estimates | ✅ | ✅ | assigned only |
| Assemble bid package | ✅ | ✅ | ❌ |
| **Submit** a bid | ✅ | ❌ | ❌ |
| Compliance documents | ✅ | read | ❌ |
| Crews, conditions, price book | ✅ | ❌ | ❌ |

Adding `estimator` must not widen what `sales` can see (FR-029h) — asserted by test.

---

## Entity relationships

```text
company ─┬─ crew ──────────────< price_book_item ──< assembly_item >── assembly
         ├─ condition_modifier ──< estimate_line_modifier >── estimate_line
         ├─ estimate ──< estimate_line
         │      └──< bid_package ─┬─< scope_statement
         │                        ├─< bid_addendum
         │                        └─< bid_delivery
         ├─ compliance_document
         └─ opportunity_source ──< opportunity ──< opportunity_decision
                                                        └── bid_package (nullable)
```

All new tables carry `company_id` under RLS, appear in the export bundle, and index every foreign
key — the three existing catalog-derived invariants (RLS coverage, index coverage, export
completeness) will fail the build otherwise, which is the intended safety net.
