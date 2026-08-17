# Research: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Feature**: 002-estimating-core-gc-bidding | **Date**: 2026-08-16

Three research streams informed this feature: an inventory of what the shipped estimating model can
express, a study of how estimating is actually practised in US roofing and commercial subcontracting,
and an investigation of where bid opportunities live and what may lawfully be integrated. Findings
that changed a decision are recorded below; the rest is context.

---

## D1 — Cost is decomposed into five components that sum to the line cost

**Decision**: `price_book_item` and `estimate_line` each carry `material`, `labor`, `equipment`,
`sub` and `other` cost columns in integer cents. `unit_cost_cents` remains and becomes the
CHECK-enforced sum. The existing `kind` column is demoted to a display/filter label.

**Rationale**: Every mature estimating system decomposes rather than blends. RSMeans structures each
line as crew, daily output, labor-hours per unit, then *separate* bare-material, bare-labor and
bare-equipment columns. Verisk decomposes every unit price into material plus a Retail Labor Rate.
Keeping `unit_cost_cents` as the sum is what lets `computeLineAmounts` keep working unchanged, so the
money path stays green through a multi-increment rebuild.

**Alternatives considered**: A Postgres `GENERATED ALWAYS AS (...) STORED` column would make drift
structurally impossible, but it requires dropping and re-adding a NOT NULL column that the assembly
insert, the AI pricing path, the CSV importer, the baseline seed and the export all read. A CHECK
gives the same guarantee with a reversible migration. Rejected. Keeping the existing
`cost_breakdown` jsonb was also rejected — it has no writer and no reader today, and two
representations of the same money is how they diverge.

---

## D2 — Derived labor is materialised, never computed on read

**Decision**: labor cost derived from crew and production rate is *stored* on the catalog row
alongside the inputs that produced it (`crew_id`, `production_rate`, `labor_cost_source`,
`labor_cost_recomputed_at`). When a crew's wage changes, dependent items are flagged stale and are
only repriced by an explicit, audited action.

**Rationale**: computing on read would mean editing one crew's wage silently reprices every drafted
estimate — with no audit row, and in defiance of the approved-lock. That is precisely the silent
money movement the audit trail exists to prevent, and it would make `newRevision` non-deterministic.

**Alternatives considered**: a database view or a join at read time. Rejected on the above, plus it
adds a join to the catalog load on every AI draft.

---

## D3 — A crew is an average burdened cost and a size, not a roster

**Decision**: `crew` carries `size`, `base_hourly_cents`, `burden_bps` and `hours_per_day`. No
member table in this feature.

**Rationale**: `size × hours × base × (1 + burden)` reproduces the loaded daily cost exactly. Named
members only matter for trade-mix reporting, which nothing in this feature needs. The upgrade path
is clean — members would sum into the same three fields.

**Evidence on burden**: workers' compensation in roofing is quoted per $100 of payroll and commonly
runs $15–50, against roughly $0.50 for office staff. Generic construction burden of 20–35% therefore
understates roofing badly; practitioners report 40%+ routinely. The schema must not assume a small
burden, hence bps rather than a percentage byte.

---

## D4 — Conditions are data, stack multiplicatively, and are snapshotted onto the line

**Decision**: `condition_modifier` defines a named, categorised adjustment with the component it
targets, its magnitude in bps, its application order, and a structured predicate. When a line is
priced, every matching modifier is applied in `(apply_order, code)` order, each rounded against the
*running* basis, and a row is written to `estimate_line_modifier` recording the code, name, target,
factor, basis, the cents it added, the cents it added to the whole line, and a human-readable reason.

**Rationale**: the industry treats these as banded, named adjustments — Xactimate's `RFG STEEP`
(7/12–9/12), `STEEP>` (10/12–12/12), `STEEP>>` (>12/12), `RFG HIGH` for two storeys and above, and
`ARMV`/`ARMV>`/`ARMV>>` for tear-off by layer count. NECA's Manual of Labor Units does the same for
electrical with normal/difficult/very-difficult columns and height factors from +0% at one to two
floors up to +13% at twenty to thirty. Snapshotting is what makes the approved-lock honest: a
later change to a catalog modifier must not alter an approved estimate.

**Multiplicative, not additive**: pitch, height and layers are independent physical effects.
Additive stacking underprices exactly the steep, multi-layer, difficult-access jobs that lose the
most money.

**The closure invariant**: because each step's delta is rounded against the running basis and stored,
`final = base + Σ deltas` holds exactly by construction. This is the acceptance test, and it is what
makes the "why is this number what it is" panel arithmetically honest — the amounts an estimator
reads add up to the number they see. Rounding once at the end would break that reconciliation.

---

## D5 — The formula grammar is extended, not replaced

**Decision**: extend the existing recursive-descent evaluator with `min`, `floor`, `abs`, unary
minus, comparison operators yielding 1/0, and a lazily-evaluated `if(cond, then, else)` with
`and`/`or`/`not`. Add measurement variables including `pitch_rise`, `pitch_multiplier`, `stories`,
`layer_count`, `field_squares`, `steep_sqft`, `low_slope_sqft`, `flashing_ft`, `gutter_ft`,
`skylight_count`, `chimney_count`. Split `parse()` into parse-to-AST and evaluate.

**Rationale**: the extension is provably backward compatible — `<`, `>`, `=` and `!` are currently
*tokenizer errors*, and `min`/`floor`/`abs`/`if` are currently *unknown function* errors, so no
existing formula string can change meaning. The 33 existing formula tests must stay green unmodified;
that is the acceptance criterion. Splitting parse from evaluate is required for lazy `if` (otherwise
`if(x > 0, y/x, 0)` throws on division by zero) and unlocks two things the product needs today:
validating a formula without inventing a measurement, and telling an estimator which measurement
fields a formula requires before they hit a failure at insert time.

**`pitch_multiplier`** is computed as `sqrt(1 + (rise/12)²)` in the value builder rather than exposed
as a `sqrt()` function, giving exactly the published values: 4/12 → 1.054, 6/12 → 1.118,
8/12 → 1.202, 12/12 → 1.414.

**Alternatives considered**: replacing formula strings with a nested JSON AST. Rejected — it is a
regression in diffability, authoring, review and the golden fixtures, for no gain.

**Cross-line references were rejected outright**: they introduce ordering and cycle problems into a
module that is currently pure and database-free. Named assembly variables, evaluated in order before
item formulas, cover every motivating case.

---

## D6 — Condition applicability is a structured predicate, not a string expression

**Decision**: `condition_modifier.condition` is typed JSON — `always`, `all`, `any`, `not`,
`compare`, `between` — evaluated by a pure module returning whether it matched, a human-readable
reason, and any variables that were missing.

**Rationale**: which modifier fires must be renderable as a form, explainable after the fact, and
authorable by a non-programmer. A string mini-language makes all three hard. The `missingVars` return
is what turns a silently absent modifier into an explainable one: "steep-slope did not apply because
this report records no storey count."

---

## D7 — Waste lives on the line and applies only to items that take it

**Decision**: the line stores `base_quantity` and `waste_bps`; `quantity` remains the billed
post-waste figure. Waste resolves from the assembly item, then the catalog item's default, then the
measurement's suggestion — but only when the item is marked `waste_applies`, which defaults to
**false**.

**Rationale**: waste applies to field shingles. Starter course, ridge and hip cap, drip edge and
flashing are separate quantities — which is precisely why they are the most commonly forgotten line
items in the trade. A single report-level waste factor folded invisibly into a quantity cannot be
seen, defended or overridden by the estimator who has to justify the number.

**Backfill is data-driven, not name-matched**: `waste_applies` is set true where an item's existing
assembly formula already references `waste_bps`. Guessing from item names would be wrong in both
directions.

---

## D8 — Line types carry the scope a general contractor reads

**Decision**: `standard`, `unit_price`, `allowance`, `alternate`, `optional`, `note`, each with
defined inclusion in totals and defined rendering.

**Rationale**: unknown-until-demolition scope — decking replacement is the canonical case — is
handled in every one of the four estimating markets as a unit price or an allowance, never as a
base-bid guess. This also fixes a shipped defect: the current "upgrade lines" on a proposal render
with no price at all, so an alternate cannot be offered as a priced choice.

---

## D9 — Overhead, profit and contingency are separated, and allocation reconciles exactly

**Decision**: overhead recovered per labor hour or as a percentage of cost; profit expressed as
markup on cost or as target margin on price; contingency separate from both. In cost-plus mode the
estimate-level result is allocated back across lines by largest remainder so the allocated amounts
sum exactly to the total. Per-line markup and estimate-level overhead-and-profit are mutually
exclusive, enforced in the domain layer.

**Rationale**: Verisk states plainly that general overhead and profit are *not* in its unit prices
and that surveyed contractors are instructed not to include them — the industry treats them as a
separate layer. The disciplined method for overhead is a per-labor-hour rate, which is why the line
must record labor hours. Allowing per-line markup *and* estimate-level O&P simultaneously is how
contractors double-count margin; refusing the combination is better than documenting the hazard.

---

## D10 — The AI may suggest conditions; the server decides them

**Decision**: the model returns quantities, line-type recommendations, scope notes, exclusions and
*suggested* condition codes. The server independently evaluates every condition predicate. A
suggested code whose predicate fails is recorded as rejected and not applied; a matching condition
the model did not suggest is applied anyway. Measurement values supplied by the model never feed
pricing — they become suggestions requiring human confirmation, and reduce affected lines' confidence
until confirmed. The catalog's unit costs are removed from the model's context entirely.

**Rationale**: this closes a hole the richer model would otherwise open. Under the current governance
rule the model must not return a price — but a model asserting `layer_count: 2` would add a
substantial labor multiplier while returning no price at all, and nothing would flag it. The
authority for anything that moves money must be a human-entered or verified measurement.

---

## D11 — A bid package is a separate document from a homeowner proposal

**Decision** (clarified with the founder): the estimate is shared; the bid package is its own entity
with its own lifecycle, carrying no share token, no electronic signature and no deposit. An awarded
subcontract arriving from the general contractor is *recorded*, not generated.

**Rationale**: a general contractor does not open a homeowner share link, sign a consumer contract,
or pay a deposit. Extending the proposal entity would put a "which kind is this" branch into every
rule on the money path — the part of the system with the highest cost of error.

---

## D12 — Bids are downloadable, and optionally emailed

**Decision** (clarified with the founder): the product generates a print-ready bid package for
download, and can additionally email it, recording what was sent, to whom and when, and surfacing
delivery failure.

**Rationale**: general contractors each demand their own bid form, their own portal, or a plain email
reply. A sub who cannot deviate from one delivery method is stuck. Download alone would have been the
smaller build; the founder chose both, and the email half brings a real failure mode — a bid believed
sent and never received is indistinguishable from a missed deadline — which is why delivery failure
must surface rather than be logged quietly.

---

## D13 — Opportunities come from official public sources, on demand

**Decision** (clarified with the founder): retrieval happens when the contractor opens the
opportunities view; nothing runs in the background. Opportunities and decisions are retained
indefinitely. The list shows when it was last retrieved.

**Sources**: the federal contract-opportunities API, and its published daily bulk extract which
requires no key and carries no rate limit — the publisher explicitly directs high-volume consumers
there rather than to the API. State and local coverage is best reached through the platforms that
consolidate many agencies, so one adapter covers many jurisdictions. Roofing is trade classification
NAICS 238160.

**Rationale for on-demand**: public solicitations post with weeks of lead time, so freshness in
minutes buys nothing; and no background schedule means no rate-limit pressure. The accepted cost,
recorded in the spec as a prohibition on claiming otherwise, is that the product cannot alert a
contractor to a new match or an approaching deadline before they accept it.

---

## D14 — Private bid networks are not ingested, in any form

**Decision**: an approved-source registry is the only ingestion path. Private bid networks are absent
from it. No crawler, no headless browser, no acting on a contractor's credentials.

**Rationale**: the major private networks prohibit automated collection in near-identical terms, and
several additionally prohibit repackaging their data or using it to train models — aimed squarely at
a product of this shape. The legal position is settled enough to plan around: scraping publicly
accessible pages is not a computer-crime after *hiQ v. LinkedIn*, **but LinkedIn won on breach of
contract and hiQ paid $500,000 and agreed to stop.** The practical risk is worse than the legal one —
logging in as a customer to pull their bid board gets *their* account banned, which is a churn event
we would have caused.

**Compliance note carried into the interface**: the FTC's $7.2M order against HomeAdvisor rested on
claims that leads matched providers' services and geography. Any matching or coverage claim this
product makes is measured against that, which is why FR-038 constrains the wording.

---

## D15 — An estimator role is added

**Decision** (clarified with the founder): a third role that may build and price estimates and
assemble bid packages, but may not submit a bid or alter compliance documents.

**Rationale**: preparing a number and committing the company to it are different acts, and a
submitted bid is binding on the subcontractor once a general contractor relies on it. The cost is a
permission-matrix change across existing surfaces; the spec bounds it by forbidding any widening of
the existing sales role.

---

## D16 — Migration is additive, then backfill, then enforce, then remove

**Decision**: seven ordered migrations, each reversible, never adding and dropping in the same file.
Neutral defaults everywhere, so totals are byte-identical until a contractor opts into the new
behaviour. A regression test seeds the demo tenant, records its totals, and asserts they are
unchanged through every increment.

**Rationale**: this rewrites the money model underneath live data. The only safe way to attempt it
incrementally is to make each step provably inert until switched on.

**Known honest residual**: legacy manual lines cannot have their cost attributed to a component, so
they land in `other`. Per-labor-hour overhead therefore sees no labor on them. Guessing a category
from a description would be worse; the builder surfaces them as uncategorised with a one-click split,
and the limitation is documented rather than hidden.
