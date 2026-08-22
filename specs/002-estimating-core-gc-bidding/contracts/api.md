# Interface Contracts: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Feature**: 002-estimating-core-gc-bidding | **Date**: 2026-08-16

Surfaces follow feature 001's conventions: mutations are server actions in the office app, called
through a domain module whose only database access is `withCompany`; route handlers exist only where
an external caller or a download requires one. Every mutation is role-guarded and audited. Money
crosses no boundary as a float.

---

## 1. Pricing computation contract (internal, the load-bearing one)

The computation order is normative. Any implementation that produces a different order produces
different money.

```text
PER LINE
 1  base_quantity        formula result | manual entry
 2  waste_bps            assembly_item ?? item.default_waste_bps ?? measurement.waste_suggested_bps ?? 0
                         forced to 0 unless item.waste_applies
 3  quantity             round(base_quantity × (1 + waste_bps/10000), 3)
 4  m,l,e,s,o            catalog component costs (labor already derived and materialised)
 5  modifiers            active condition_modifiers whose predicate matches the VERIFIED measurement
                         and whose applies_to_kinds covers this item, ordered by (apply_order, code)
 6  per modifier         basis = running component
                         delta = round_half_up(basis × factor_bps / 10000)
                         running += delta;  write estimate_line_modifier
 7  unit_cost_cents      m'+l'+e'+s'+o'                              [CHECK-enforced]
 8  line_cost_cents      round_half_up(quantity × unit_cost_cents)   [BigInt]
 9  line_labor_cents     round_half_up(quantity × l')
10  labor_hours          round(quantity × crew_hours_per_unit, 2)
11  line_markup mode     customer_price = round_half_up(quantity × unit_cost × (1 + markup_bps/10000))

PER ESTIMATE  (standard + allowance lines only; rejected, unit_price, alternate, optional excluded)
12  direct_cost          Σ line_cost_cents
13  total_labor_hours    Σ labor_hours
14  contingency          round_half_up(direct_cost × contingency_bps/10000)
15  overhead             per_labor_hour   → round_half_up(total_labor_hours × overhead_rate_cents_per_hour)
                         percent_of_cost  → round_half_up((direct + contingency) × overhead_bps/10000)
                         none             → 0
16  burdened_cost        direct + contingency + overhead
17  cost_plus mode       profit = markup → round_half_up(burdened × profit_bps/10000)
                                  margin → round_half_up(burdened × profit_bps / (10000 − profit_bps))
                         subtotal = burdened + profit
18                       allocate subtotal across lines proportional to line_cost_cents,
                         LARGEST REMAINDER so Σ allocated == subtotal EXACTLY
    line_markup mode     subtotal = Σ customer_price   (overhead, contingency, profit are 0)
19  tax_base             full_subtotal → Σ price over taxable lines
                         material_only → Σ round(price × m'/unit_cost) over taxable lines
                         none          → 0
20  tax                  round_half_up(tax_base × tax_rate_bps/10000)
21  total                subtotal + tax
22  gross_profit         subtotal − direct_cost;  margin_bps as today
```

**Out-of-base groups — RULING, 2026-08-17.** Steps 12-18 describe the base bid and were silent on
`alternate`, `optional` and `unit_price` lines. Group F priced each excluded group as its own small
bid — the same steps 12-18 over its own lines — and that reading is CONFIRMED and now normative. An
alternate is an add the GC may accept; a sub who prices adds at bare cost loses money on every one
they win, on a document levelled against three competitors. So each group carries the same overhead
and profit as base work, and `Sigma linePriceCents` reconciles exactly WITHIN each group, never
across them. Tax (step 19) is charged on the BASE lines only — an alternate the GC did not take is
not part of the bid.

**Invariants that are tests, not comments**

| Invariant | Where |
|---|---|
| `Σ components == unit_cost_cents` | database CHECK + property test |
| `final_component == base_component + Σ delta_cents` | `modifiers.test.ts` (closure) |
| `Σ line_delta_cents == (post − pre) line component cost` | `modifiers.test.ts` |
| `Σ allocated_price == subtotal` exactly, ≥1000 generated estimates | `totals.overhead.test.ts` |
| Pre-existing estimates produce byte-identical totals | `totals.regression.test.ts` |
| `cost_plus` ⇒ every line `markup_bps = 0` | domain layer + test |

---

## 2. Estimating surfaces

| Action | Role | Contract |
|---|---|---|
| `addLine` / `updateLine` / `deleteLine` | owner_office, estimator | Accepts components or a total; a supplied total with no components is attributed to `other` and flagged uncategorised. A manually typed quantity sets `base_quantity = quantity`, `waste_bps = 0` |
| `insertAssembly` | owner_office, estimator | Evaluates variables then item formulas; a missing measurement variable returns which variable was missing rather than a generic failure |
| `applyConditions` | server-internal | Never callable with a caller-supplied factor. Returns the applied set with reasons and the unapplied set with the reason each did not match |
| `recomputeDerivedLabor` | owner_office | Explicit, audited, per-item pre-image. **Never implicit** |
| `setPricingMode` | owner_office | Refuses `cost_plus` while any line carries a non-zero markup, naming the offending lines |

**Error contract**: a domain refusal names what is required. `"soft_deleted"`, `"baseline_modifier"`,
`"markup_conflict"`, `"missing_measurement:<var>"` — never a bare 500, never a raw enum in user text.

---

## 3. Bidding surfaces

| Action | Role | Contract |
|---|---|---|
| `createBidPackage` | owner_office, estimator | From scratch, from a lead, or from an accepted opportunity (carrying `official_url` and `due_at`) |
| `recordBidNoBid` | owner_office, estimator | Reason required. Terminal |
| `attachEstimate` | owner_office, estimator | Estimate must be approved |
| `recordAddendum` | owner_office, estimator | Number unique per package; sets `requires_reprice` when the estimate was priced before it arrived |
| `acknowledgeAddendum` | owner_office, estimator | |
| `submitBid` | **owner_office only** | Refuses while any addendum is unacknowledged, naming them. Refuses when a required compliance document has expired, naming it. Records a `bid_delivery` row |
| `recordOutcome` | owner_office | `awarded` \| `lost` \| `no_decision`; awarded may carry subcontract value and execution date |

**Bid document contract** — the generated package contains, in order: letterhead; project and GC
identification; base bid; priced alternates as adds/deducts; unit-price schedule (rate, unit, and the
statement that it bills at actual); allowances with caps; scope statement (inclusions, exclusions,
clarifications, assumptions); addenda acknowledged by number; validity period; signature block for
the subcontractor. **No share token, no e-signature request, no payment affordance** (FR-029a).

---

## 4. Opportunity surfaces

| Action | Role | Contract |
|---|---|---|
| `refreshOpportunities` | owner_office, estimator | User-initiated only. Iterates `opportunity_source` where `enabled`. Returns counts of new, updated and withdrawn, plus `retrieved_at`. Partial source failure is reported per source, not swallowed |
| `listOpportunities` | owner_office, estimator | Filtered by the company's trade classification and service area; always accompanied by `retrieved_at` |
| `recordOpportunityDecision` | owner_office, estimator | `pursue` creates a bid package; `no_bid` requires a reason. Retained after close |

**Ingestion contract**: an adapter receives a source registry row and returns normalised
opportunities. It MUST NOT be given credentials belonging to a contractor. A source not present in
the registry is unreachable — there is no ad-hoc fetch path.

**Copy contract** (FR-038): opportunity surfaces say "public bid opportunities" and name the source.
No wording may imply coverage of private bid networks.

---

## 5. AI contract (extends feature 001)

**Model output** — quantities and judgement, never money:

```jsonc
{
  "lines": [{
    "price_book_item_id": "…",
    "base_quantity": 31.5,          // PRE-waste
    "quantity_basis": "measurement" | "assembly_formula" | "assumption",
    "line_type": "standard" | "unit_price" | "note",   // never allowance/alternate/optional
    "measurement_refs": ["squares", "eave_ft"],
    "rationale": "…",
    "confidence": "high" | "medium" | "low"
  }],
  "modifier_codes_suggested": ["STEEP_GT"],   // ADVISORY ONLY
  "conditions_observed": { "layer_count": 2 },// NEVER feeds pricing
  "scope_notes": ["…"],
  "exclusions": ["…"],
  "unknowns": [{ "item": "decking", "recommend": "unit_price" }]
}
```

**Server authority, non-negotiable**:

1. Every cent is computed server-side. The model's context no longer contains catalog unit costs.
2. `modifier_codes_suggested` is advisory. The server evaluates every predicate independently. A
   suggestion whose predicate fails is recorded on the `ai_event` as rejected and **not applied**; a
   matching condition the model did not suggest is applied anyway. Both directions land in
   `ai_event.suggestion_review` (migration 0058) — accepted, rejected with the server's own reason,
   and `appliedUnsuggested` — which is what FR-042 asks for.
   **The recorded reason is the one about the ROOF.** `selectConditions` reports a refusal per LINE,
   and a band scoped to `labor` is refused on a material line for being scoped to `labor` and on a
   labour line for the predicate's own verdict. The first is true of a line and false of the
   estimate, so the verdict records a `roof` reason wherever the run produced one, and the answer
   does not depend on the order the model listed its lines in.
   **A line the server REFUSED to write is recorded too** — `droppedLines`, with the reason
   (`unknown_item`, `invalid_quantity`, `quantity_exceeds_cap`, `line_type_not_ai_assignable`) —
   along with `clampedLineCount`. FR-042 says *every* rejected suggestion, and a line that never
   reached the estimate is the plainest one there is.
3. `conditions_observed` **never** feeds pricing, and the guarantee is structural rather than
   careful: the observed value is not in the measurement object the server builds, so
   `buildFormulaValues` never sees it and no predicate can read it. A model-supplied value for a
   NULL measurement field becomes a measurement *suggestion* requiring human confirmation, routed
   through the existing "editing quantities clears verification" path
   (`updateMeasurementQuantities`), and holds at low confidence every line whose conditions could
   not be evaluated for want of that exact field.
   **FR-041's confirmation route is for the NULL field, and that narrowing is deliberate.** A value
   the report ALREADY records is recorded as `already_recorded`, holds nothing, and is never offered
   as a swap — a choice between the number an estimator entered and the number a model guessed, on a
   screen headed "the AI observed", is how a verified measurement gets quietly replaced.
   **But agreement and contradiction are different facts and the record says which.** The suggestion
   carries `recordedValue`, the report's own number, so "the AI agrees with you" and "the AI thinks
   your report says one layer and it saw three" stop being the same word. The second changes no
   price and offers no control; it is *said*, and the estimator decides whether to go and measure the
   roof.
   **A field a human cannot record is not offered for confirmation at all.** The observable set is
   the intersection of the formula vocabulary and the quantity columns `updateMeasurementQuantities`
   writes — so `pitch_multiplier` and `field_squares`, which `buildFormulaValues` DERIVES, and
   `waste_bps`, which is `waste_suggested_bps` under its formula name, are `not_a_measurement_field`.
   Offering one of those for confirmation asks for a number with no field to put it in, on a line
   held until it arrives.
4. Waste resolution and `waste_applies` ignore the model entirely. **The model is still shown
   `waste_suggested_bps`** (it is one of the report's numbers, and hiding one field from a model that
   needs the rest is worse than showing it), so nothing at runtime distinguishes a `base_quantity`
   that quietly includes waste from one that does not — `docs/known-limitations.md` 1.39.
5. `allowance`, `alternate` and `optional` line types are human-only — an allowance IS a dollar
   figure, and an alternate or an optional decides what sits in the base bid. The output schema
   admits only the three above; `src/jobs/estimate-draft.ts` refuses the others again at the writer,
   dropping the line rather than repricing an allowance as ordinary work.
6. Quantity caps and the clamp against a formula baseline run against `base_quantity`, so a waste
   factor cannot eat the clamp headroom — **on both sides**. Where a contractor's own
   `quantity_formula` still multiplies waste in (the un-migrated company migration 0046 declines to
   rewrite), the baseline is evaluated with `waste_bps` at zero, so the threshold is the same
   multiple of the same kind of number for every company.
