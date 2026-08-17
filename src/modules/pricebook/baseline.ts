/**
 * The industry-baseline starter catalog — ONE definition, applied to every
 * company that gets one.
 *
 * WHY THIS MODULE EXISTS. These rows used to live inline in
 * src/db/seed.ts, which seeds only the `demo-roofing` fixture tenant.
 * `scripts/provision-company.ts` — the founder-side CLI that creates every
 * REAL company — seeded no price book and no assemblies at all, and
 * `createAssembly`/`addAssemblyItem` (src/modules/pricebook/index.ts) have
 * no caller anywhere in `src/app`, so assemblies could not be authored
 * through the product either. A real tenant therefore had no assembly, ever.
 *
 * That was not only a first-run emptiness problem. src/jobs/estimate-draft.ts
 * caps an AI-proposed line's confidence at `medium` whenever no matching
 * assembly formula exists to sanity-check its quantity against (the
 * `hasFormulaBaseline` gate) — correct design, because a quantity with no
 * formula has no independent check. But with no assembly reachable, that cap
 * fired on EVERY line for EVERY real company: no line could ever be `high`,
 * and "Ink every high-confidence line" (`acceptAllHighConfidence`,
 * src/modules/estimate/dispositions.ts) was permanently unreachable outside
 * the demo tenant. Seeding the same formulas a real company would otherwise
 * never have is what lets that quality mechanism engage at all.
 *
 * CONSTITUTION VI ("Seeded/industry baseline data MUST be labeled as such and
 * never presented as the contractor's own numbers"). Every row written here
 * carries `origin: "baseline"` + `baseline_labeled: true` — the same pair
 * src/db/seed.ts already used and the exact flag
 * `getProposalReadinessInTx`'s FR-008 gate reads. The consequence is
 * deliberate and must not be "fixed": a line priced from one of these items
 * BLOCKS proposal generation with `reason: "baseline"` until a human
 * replaces the number with the company's own, regardless of its review
 * state. A formula is a quantity relationship, not a price — unlocking the
 * confidence check does NOT unlock sending, and
 * src/modules/pricebook/baseline.test.ts pins both halves of that
 * separation.
 *
 * IMPORT DISCIPLINE. This module is imported by two STANDALONE scripts
 * (`pnpm db:seed` -> src/db/seed.ts, `pnpm provision` ->
 * scripts/provision-company.ts, both run under tsx outside Next's server
 * bundle), so like evals/runner.ts it uses RELATIVE specifiers rather than
 * the `@/` alias, and it must NEVER import anything gated behind
 * `import "server-only"` — that rules out src/modules/pricebook/index.ts
 * (withCompany) and src/db/client.ts's runtime code. `Database` is a
 * TYPE-ONLY import, which TypeScript erases entirely, so importing this file
 * never pulls in the server-only chain behind it. For the same reason
 * `applyBaselineCatalog` issues plain queries on the handle it is given
 * rather than going through `withCompany`: both callers run as the
 * connection's own (system/provisioning) role, the sanctioned system-context
 * exception documented in src/db/tenancy.ts.
 */
import { eq } from "drizzle-orm";
import type { Database } from "../../db";
import { conditionModifier } from "../../db/schema/conditions";
import { assembly, assemblyItem, costComponentsForKind, crew, priceBookItem } from "../../db/schema/pricebook";
import type { AssemblyJobType, PriceBookItemKind, PriceBookItemUnit } from "../../db/schema/pricebook";
import type { ConditionPredicate } from "./conditions";
import { referencedVariables } from "./formula";

/** The one starter assembly. `replacement` because FR-007 scopes AI drafting to replacement jobs. */
export const BASELINE_ASSEMBLY_NAME = "Standard Asphalt Replacement";
export const BASELINE_ASSEMBLY_JOB_TYPE: AssemblyJobType = "replacement";
/**
 * Constitution VI in the one place a user actually reads it: the assembly's
 * own description says whose numbers these are.
 */
export const BASELINE_ASSEMBLY_DESCRIPTION =
  "Industry-baseline full tear-off + architectural shingle replacement. " +
  "Quantities are formula-derived from the measurement report; the prices are " +
  "Construction OS's published industry baseline, NOT this company's own costs — " +
  "review and replace each one before sending a proposal.";

/**
 * THE STEEP-SLOPE FIX (T029) — the highest-value line in feature 002.
 *
 * This item's quantity formula was literally `squares`, so it billed a
 * steep-slope labor charge on every square of every roof, at any pitch. A
 * 4/12 walk-on roof and a 12/12 roped-off one were charged identically, and
 * every company provisioned since `applyBaselineCatalog` existed carries
 * that row. It was not a coding slip: the formula grammar had no
 * conditionals, so `squares` was the only thing expressible. T022 added
 * them; this is what they were for.
 *
 * THE THRESHOLD IS THE PRODUCT'S OWN, not a new opinion. evals/README.md
 * has said since feature 001 that the adder "is included only when
 * `predominant_pitch >= 8/12`", and golden cases 04 (10/12) and 06 (8/12,
 * "at the steep threshold") carry it while the eight shallower cases do
 * not. This makes the seeded formula agree with the rule the golden set was
 * already scoring against.
 *
 * WHAT IT CHARGES WHEN IT FIRES: the whole roof, because `pitch_rise` is
 * the PREDOMINANT pitch — a roof that is predominantly 10/12 is worked as a
 * steep roof throughout. `steep_sqft` exists for the roof with a steep
 * SECTION, and a company that records it can write a formula against it;
 * reaching for it here would fail on every report that leaves it NULL,
 * which is nearly all of them.
 *
 * WHAT HAPPENS WITH NO PITCH RECORDED: the formula throws "No value
 * supplied for identifier pitch_rise" and `insertAssembly` refuses, naming
 * it. That is the intended behaviour and the safe direction — a pitch is
 * not optional information for a roof, `buildFormulaValues` already falls
 * back to parsing the `predominant_pitch` string feature 001 collected, and
 * the alternative (defaulting the rise to 0) would silently price every
 * unmeasured roof as flat.
 *
 * A NON-STEEP ROOF STILL GETS A LINE, at quantity zero and zero cost. The
 * cleaner outcome — no line at all — is `assembly_item.condition`
 * (migration 0041), which is in the schema and not yet read by the pricing
 * path (T036). Zero money now beats the right shape later.
 */
export const STEEP_SLOPE_LABOR_ADDER_NAME = "Steep-Slope Labor Adder";

/** Rise per 12 at or above which the adder applies. Xactimate's `RFG STEEP` band starts at 7/12; this product's own golden set has used 8 since feature 001. */
export const STEEP_SLOPE_PITCH_THRESHOLD = 8;

/** What the row used to say, and the ONLY value migration 0042 will overwrite. */
export const STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA = "squares";

export const STEEP_SLOPE_LABOR_ADDER_FORMULA = `if(pitch_rise >= ${STEEP_SLOPE_PITCH_THRESHOLD}, squares, 0)`;

/**
 * THE ITEM'S OWN CONDITION (review I-4), authored at last.
 *
 * T036 taught `insertAssembly` to read `assembly_item.condition` and NOTHING
 * COULD WRITE IT — not this seed, not `addAssemblyItem`, not a migration — so
 * `known-limitations.md` 1.13 was marked Resolved on a mechanism no tenant
 * could reach, and a 6/12 roof went on getting a steep-slope line at quantity
 * zero. This is the writer.
 *
 * BOTH HALVES, and they answer different questions. The FORMULA decides how
 * much (`squares` above the threshold, zero below); the CONDITION decides
 * whether the line belongs on this roof at all. They agree at 8/12 by
 * construction — both read `pitch_rise` against
 * `STEEP_SLOPE_PITCH_THRESHOLD` — and keeping both is deliberate rather than
 * redundant: the condition is what removes the line, and the formula is what
 * makes the item safe for an assembly editor to reuse without one.
 *
 * ONE BEHAVIOUR CHANGES FOR A ROOF WITH NO PITCH RECORDED, and it improves
 * (`known-limitations.md` 1.14). The formula alone made `insertAssembly`
 * refuse the WHOLE assembly with `invalid_formula`, naming `pitch_rise`.
 * With the condition read first, the predicate is UNKNOWN rather than false,
 * so the steep item is skipped and recorded — "this report records no pitch
 * rise" with `missingVars: ["pitch_rise"]`, returned to the caller and
 * written into the `assembly_inserted` audit row — and the other fourteen
 * lines are priced. An estimate plus an explicit unanswered question beats a
 * refusal, and it is still nothing like defaulting the rise to zero and
 * silently pricing an unmeasured roof as flat.
 */
export const STEEP_SLOPE_LABOR_ADDER_CONDITION: ConditionPredicate = {
  kind: "compare",
  var: "pitch_rise",
  op: "gte",
  value: STEEP_SLOPE_PITCH_THRESHOLD,
};

export interface BaselineCatalogItem {
  kind: PriceBookItemKind;
  name: string;
  unit: PriceBookItemUnit;
  unitCostCents: number;
  defaultMarkupBps: number;
  /**
   * Assembly quantity formula — a QUANTITY relationship over the whitelisted
   * measurement identifiers in src/modules/pricebook/formula.ts
   * (`MEASUREMENT_FORMULA_KEYS`), never a price. Evaluated server-side by
   * `evaluateFormula`.
   *
   * IT MUST NOT REFERENCE `waste_bps` (T038). Waste is applied to the LINE
   * now — `quantity = round(base_quantity x (1 + waste_bps/10000), 3)`,
   * contracts/api.md §1 step 3 — so a formula that also multiplies it in
   * applies it twice. `applyBaselineCatalog` refuses to seed one that does.
   */
  quantityFormula: string;
  /**
   * The typed JSON predicate deciding whether this item belongs on THIS roof
   * (`assembly_item.condition`, evaluated by ./conditions.ts). Absent means
   * "always", which is what fourteen of the fifteen seeded items want.
   *
   * Distinct from a conditional `quantity_formula`, and both are legitimate:
   * a formula that evaluates to zero still produces a line at zero quantity,
   * which is right for a charge that scales to nothing and wrong for an item
   * that simply does not belong on the job.
   */
  condition?: ConditionPredicate;
  /**
   * DECLARED, not inferred from the formula (T038).
   *
   * Until this feature the only way to express waste was inside the formula,
   * so "does this item take waste" could be READ OFF the formula — which is
   * what migration 0037's backfill and this module's own seeding both did.
   * Splitting waste out onto the line (research.md D7) removes the evidence
   * that inference rested on: the shingle formula no longer mentions
   * `waste_bps`, and inferring from it would now answer `false` for the one
   * item in the trade that most obviously takes waste.
   *
   * So it is stated. Field shingles and the underlayment that goes under
   * them take waste; ridge cap, drip edge, starter and flashing are measured
   * lengths and take none — which is exactly why they are the most commonly
   * forgotten items in the trade, and why a name-matched guess would be
   * wrong in both directions.
   */
  wasteApplies: boolean;
}

/**
 * ~15 labeled-baseline catalog rows, each paired with the quantity formula
 * that ties it to a measurement report. Unchanged from the set
 * src/db/seed.ts carried before this module existed — no formula here is
 * newly invented.
 */
export const BASELINE_PRICE_BOOK_ITEMS: readonly BaselineCatalogItem[] = [
  {
    kind: "material",
    name: "Architectural Shingles (bundle)",
    unit: "bundle",
    unitCostCents: 3500,
    defaultMarkupBps: 3500,
    // T038 — THE WASTE TERM IS GONE FROM HERE, and `wasteApplies` says so
    // instead. This formula used to read
    // `ceil(squares * (1 + waste_bps/10000) * 3)`, which was the only way to
    // express waste before it had a home on the line. Leaving it while the
    // line ALSO applies waste bills it twice: 66 bundles becomes 73 at 20
    // squares and 1000 bps, roughly 10% over on the largest material line on
    // the estimate.
    quantityFormula: "ceil(squares * 3)",
    wasteApplies: true,
  },
  {
    kind: "material",
    name: "Ridge Cap Shingles",
    unit: "lf",
    unitCostCents: 250,
    defaultMarkupBps: 3000,
    quantityFormula: "ridge_ft + hip_ft",
    wasteApplies: false,
  },
  {
    kind: "material",
    name: "Synthetic Underlayment (roll)",
    unit: "roll",
    unitCostCents: 8500,
    defaultMarkupBps: 3000,
    // T038, same as the shingles above: was
    // `ceil(squares * (1 + waste_bps/10000) / 4)`.
    quantityFormula: "ceil(squares / 4)",
    wasteApplies: true,
  },
  {
    kind: "material",
    name: "Ice & Water Shield (roll)",
    unit: "roll",
    unitCostCents: 9500,
    defaultMarkupBps: 3000,
    quantityFormula: "ceil((eave_ft + valley_ft) / 65)",
    wasteApplies: false,
  },
  {
    kind: "material",
    name: "Drip Edge",
    unit: "lf",
    unitCostCents: 180,
    defaultMarkupBps: 3000,
    quantityFormula: "eave_ft + rake_ft",
    wasteApplies: false,
  },
  {
    kind: "material",
    name: "Starter Strip",
    unit: "lf",
    unitCostCents: 150,
    defaultMarkupBps: 3000,
    quantityFormula: "eave_ft",
    wasteApplies: false,
  },
  {
    kind: "material",
    name: "Roofing Nails (box)",
    unit: "ea",
    unitCostCents: 4500,
    defaultMarkupBps: 2500,
    quantityFormula: "ceil(squares / 15)",
    wasteApplies: false,
  },
  {
    kind: "material",
    name: "Pipe Boot",
    unit: "ea",
    unitCostCents: 1800,
    defaultMarkupBps: 3000,
    quantityFormula: "penetrations_count",
    wasteApplies: false,
  },
  {
    kind: "material",
    name: "Ridge Vent",
    unit: "lf",
    unitCostCents: 900,
    defaultMarkupBps: 3000,
    quantityFormula: "ridge_ft",
    wasteApplies: false,
  },
  {
    kind: "labor",
    name: "Tear-Off Labor",
    unit: "sq",
    unitCostCents: 6000,
    defaultMarkupBps: 2000,
    quantityFormula: "squares",
    wasteApplies: false,
  },
  {
    kind: "labor",
    name: "Install Labor",
    unit: "sq",
    unitCostCents: 7500,
    defaultMarkupBps: 2000,
    quantityFormula: "squares",
    wasteApplies: false,
  },
  {
    kind: "labor",
    name: STEEP_SLOPE_LABOR_ADDER_NAME,
    unit: "sq",
    unitCostCents: 2500,
    defaultMarkupBps: 2000,
    // T029. See STEEP_SLOPE_LABOR_ADDER_FORMULA above — this was `squares`,
    // and it billed a steep-slope charge on every roof at every pitch.
    quantityFormula: STEEP_SLOPE_LABOR_ADDER_FORMULA,
    // Review I-4: the ONLY seeded item that does not belong on every roof.
    condition: STEEP_SLOPE_LABOR_ADDER_CONDITION,
    wasteApplies: false,
  },
  {
    kind: "disposal",
    name: "Tear-Off Disposal",
    unit: "sq",
    unitCostCents: 4000,
    defaultMarkupBps: 1500,
    quantityFormula: "squares",
    wasteApplies: false,
  },
  {
    kind: "other",
    name: "Roofing Permit",
    unit: "ea",
    unitCostCents: 15000,
    defaultMarkupBps: 0,
    quantityFormula: "1",
    wasteApplies: false,
  },
  {
    kind: "other",
    name: "Material Delivery",
    unit: "ea",
    unitCostCents: 5000,
    defaultMarkupBps: 0,
    quantityFormula: "1",
    wasteApplies: false,
  },
] as const;

/**
 * Does this quantity formula apply a waste factor BY ITSELF?
 *
 * ITS MEANING INVERTED WITH T038, and the rename records that. It began life
 * (as `wasteAppliesToFormula`) answering "does this item take waste?", read
 * off the formula, because before waste had a home on the line the formula
 * was the only place it could be expressed — which is exactly what migration
 * 0037's backfill read. Splitting waste onto the line makes the same fact
 * mean the opposite thing: a formula that still multiplies waste in is a
 * formula that will apply it TWICE, once itself and once at the line.
 *
 * So this is now the DOUBLE-APPLICATION DETECTOR. `applyBaselineCatalog`
 * refuses to seed a formula that trips it, and
 * src/modules/estimate/line-pricing.ts forces the line's waste to zero for
 * any formula that does — which is what protects a contractor's own
 * waste-bearing formula, and any seeded row migration 0046 deliberately
 * declined to rewrite, without either of them needing to be on a list.
 *
 * `referencedVariables` — the UNION — and NOT `requiredVariables` (review
 * N3). This is a CAPABILITY question: "could this formula ever apply a waste
 * factor?" Asking the necessity question instead drops `waste_bps` from a
 * conditional formula like
 * `if(pitch_rise >= 8, ceil(squares*(1+waste_bps/10000)), squares)`, which
 * does take waste on the branch that fires — and applying it twice on that
 * branch is just as wrong as applying it twice unconditionally.
 *
 * A parser rather than a regex: 0037's SQL needed a whole-identifier regex
 * only because SQL has no parser to hand. The two must agree, and
 * src/db/provisioning-invariants.test.ts checks that with an INDEPENDENT
 * regex rather than by calling this function back.
 *
 * EXPORTED so the rule can be tested directly, and that is not tidiness.
 * Every formula in the seed is unconditional, so union and necessity agree on
 * all fifteen — pointing this at the wrong query left the provisioning test
 * green, proved by mutation. The rule has to be pinned on its own terms
 * rather than through whatever the seed happens to contain this week.
 */
export function formulaAppliesWasteItself(quantityFormula: string): boolean {
  return referencedVariables(quantityFormula).includes("waste_bps");
}

// --- The starter crew and the industry condition bands (T039) --------------------

/**
 * ONE starter crew, so `labor_basis = crew_production` is reachable on the
 * first day rather than blocked behind a settings page nobody has opened.
 *
 * FOUR PEOPLE AT $28.00/HR WITH A 45% BURDEN. The wage is a placeholder and
 * the contractor will replace it; the BURDEN is the number worth shipping,
 * because it is the one contractors most reliably leave out of their own
 * arithmetic. Workers' compensation in roofing is quoted per $100 of payroll
 * and commonly runs $15-50, against roughly $0.50 for office staff, so the
 * generic construction figure of 20-35% understates roofing badly and
 * practitioners report 40%+ routinely (research.md D3). Seeding 20% would
 * teach a new company the wrong shape of the problem.
 *
 * `baseline_labeled`, like every other seeded number: it is ours until a
 * human replaces it, and `updateCrew` clears the flag the moment they touch
 * a figure that decides money.
 */
export const BASELINE_CREW = {
  name: "Standard roofing crew",
  size: 4,
  baseHourlyCents: 2800,
  burdenBps: 4500,
  hoursPerDay: 8,
} as const;

export interface BaselineConditionModifier {
  code: string;
  name: string;
  category: "pitch" | "story" | "layers" | "access" | "shift" | "complexity" | "region" | "other";
  target: "material" | "labor" | "equipment" | "sub" | "other" | "all";
  factorBps: number;
  applyOrder: number;
  condition: Record<string, unknown>;
  appliesToKinds: string[] | null;
  /**
   * SEEDED SWITCHED OFF, for the three pitch bands only — see the note on
   * `BASELINE_CONDITION_MODIFIERS`. `active` exists in the schema precisely
   * for "present but not firing", and it is the honest way to ship a band
   * that would otherwise double-charge against a mechanism already in the
   * seed.
   */
  active: boolean;
}

/**
 * THE INDUSTRY BANDS (T039, research.md D4). Not an invention: Xactimate
 * carries `RFG STEEP` for 7/12-9/12, `STEEP>` for 10/12-12/12, `STEEP>>`
 * above that, `RFG HIGH` for two storeys and above, and `ARMV`/`ARMV>` for
 * tear-off by layer count. NECA's Manual of Labor Units does the same for
 * electrical, with height factors from +0% at one to two floors up to +13% at
 * twenty to thirty. A product that cannot express a band cannot price the
 * jobs that lose money.
 *
 * EVERY ONE TARGETS `labor`, AND ONLY LABOUR ITEMS. A steep roof costs more
 * time on the roof and not one cent more shingle. Scoping to
 * `applies_to_kinds: ['labor']` also keeps the "why is this number what it
 * is" panel readable: an unrestricted band writes a zero-delta snapshot row
 * against every material line on the estimate, which is noise in a panel
 * whose whole job is to explain.
 *
 * THE THREE PITCH BANDS ARE MUTUALLY EXCLUSIVE by construction — `between`
 * is inclusive at both ends and the bands do not overlap, so at most one
 * fires. They stack with height and layers, which are independent physical
 * effects (research.md D4: additive stacking underprices exactly the steep,
 * multi-storey, multi-layer jobs).
 *
 * `apply_order` puts pitch first, then height, then layers — the order the
 * trade reasons in. It is not cosmetic: multiplication commutes, but
 * multiplication with a rounding step after each factor does not, so this is
 * the column that decides the cents.
 *
 * CONSTITUTION VI / FR-010: every one is `baseline_labeled`, and that blocks
 * BOTH sending a proposal and submitting a bid until a human has looked at
 * the factor and made it theirs. These numbers are the shape of the industry
 * rule, not this contractor's measured cost of steep work.
 *
 * ============================================================
 * THE THREE PITCH BANDS SHIP SWITCHED OFF, AND THAT IS DELIBERATE
 * ============================================================
 *
 * The seed ALREADY charges for pitch, as a line item: `Steep-Slope Labor
 * Adder`, $25.00 a square, gated on `pitch_rise >= 8` by T029. Seeding an
 * ACTIVE pitch multiplier beside it charges the same physical fact twice. On
 * a 10/12 roof that is (60 + 75 + 25) x 1.5 = $240 a square of labour against
 * $135 flat — a 1.78x spread where the published figure for steepness alone
 * is nearer 1.3-1.5x. Roughly twenty points of overcharge, arriving silently
 * on the day a company is provisioned.
 *
 * Both mechanisms are legitimate and the industry uses both: Xactimate prices
 * `RFG STEEP` as a per-square adder, NECA uses multipliers. Using BOTH for
 * one effect is the error, and choosing between them is a domain judgement
 * this seed cannot make on a contractor's behalf. So the bands are seeded,
 * labelled and visible — ready to switch on the moment someone decides
 * multipliers suit them better than the adder — and inert until then.
 *
 * ============================================================
 * THE TWO LAYER BANDS SHIP SWITCHED OFF TOO, FOR A DIFFERENT REASON
 * ============================================================
 *
 * They are not a double charge. They multiply the WRONG WORK (review I-7).
 * `applies_to_kinds` scopes by `price_book_item.kind`, and `kind` is the
 * wrong axis for "which work does this condition drive": scoped to `labor`,
 * `ARMV_2` lands on tear-off (right), on INSTALL (wrong — putting new
 * shingles down takes the same time whatever was under them), and on the
 * steep adder (wrong), while missing `Tear-Off Disposal` entirely because
 * that row is `kind = 'disposal'`. Measured on the seed at 20 squares and two
 * layers: $880 of a $1,408 band — 7.1% of a $12,436 estimate — is a surcharge
 * for a fact about the OLD roof charged against work on the NEW one, and the
 * one other line the layer count genuinely drives is excluded. Xactimate's
 * `ARMV`, the precedent this band is named for, is a REMOVAL line modifier.
 *
 * The schema cannot express item-level scoping today, so the honest thing is
 * to seed the band, label it, and leave it off until it can be aimed. Turning
 * it on as it stands would be the same error D2 declines for pitch, on a
 * band that would have shipped ON.
 *
 * HEIGHT SHIPS ACTIVE, and it is the only one that does. Storey height
 * genuinely drives ALL labour — staging, ladder time and material handling
 * cost more on a two-storey roof whether the crew is tearing off, installing
 * or working a steep pitch — so `labor` is the right scope for it and there
 * is nothing else in the seed expressing it. It is also inert on every report
 * written before this feature, since `stories` is a new column and NULL, and
 * an unreadable predicate never matches
 * (src/modules/pricebook/conditions.ts).
 */
export const BASELINE_CONDITION_MODIFIERS: readonly BaselineConditionModifier[] = [
  {
    code: "STEEP",
    name: "Steep slope 7/12 to 9/12",
    category: "pitch",
    target: "labor",
    // Roped-off work at a pitch a roofer can no longer simply walk.
    factorBps: 2500,
    applyOrder: 10,
    condition: { kind: "between", var: "pitch_rise", lower: 7, upper: 9 },
    appliesToKinds: ["labor"],
    active: false,
  },
  {
    code: "STEEP_GT",
    name: "Steep slope 10/12 to 12/12",
    category: "pitch",
    target: "labor",
    factorBps: 5000,
    applyOrder: 10,
    condition: { kind: "between", var: "pitch_rise", lower: 10, upper: 12 },
    appliesToKinds: ["labor"],
    active: false,
  },
  {
    code: "STEEP_GT2",
    name: "Steep slope above 12/12",
    category: "pitch",
    target: "labor",
    factorBps: 7500,
    applyOrder: 10,
    condition: { kind: "compare", var: "pitch_rise", op: "gt", value: 12 },
    appliesToKinds: ["labor"],
    active: false,
  },
  {
    code: "HIGH_2STORY",
    name: "Two storeys or more",
    category: "story",
    target: "labor",
    // Staging, ladder time and material handling, not the roof work itself.
    factorBps: 1000,
    applyOrder: 20,
    condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
    appliesToKinds: ["labor"],
    active: true,
  },
  {
    code: "ARMV_2",
    name: "Tear-off, two existing layers",
    category: "layers",
    target: "labor",
    factorBps: 4000,
    applyOrder: 30,
    condition: { kind: "compare", var: "layer_count", op: "eq", value: 2 },
    appliesToKinds: ["labor"],
    active: false,
  },
  {
    code: "ARMV_GT2",
    name: "Tear-off, three or more existing layers",
    category: "layers",
    target: "labor",
    factorBps: 7500,
    applyOrder: 30,
    condition: { kind: "compare", var: "layer_count", op: "gte", value: 3 },
    appliesToKinds: ["labor"],
    active: false,
  },
];

export interface BaselineCatalogResult {
  /** False when the company already had a price book or an assembly — nothing was written. */
  applied: boolean;
  priceBookItemCount: number;
  assemblyId: string | null;
  /** T039: the starter crew, and the industry bands seeded alongside it. */
  crewId: string | null;
  conditionModifierCount: number;
}

/**
 * Write the baseline catalog + the one starter assembly for `companyId`.
 *
 * IDEMPOTENT, and deliberately conservative about what counts as "already
 * has one": a single existing `price_book_item` OR `assembly` row (including
 * soft-deleted items — a contractor who deleted a baseline row meant it)
 * skips the whole write. A company that has imported its own catalog, or one
 * that is simply being re-provisioned, must never end up with a second,
 * duplicate baseline set silently interleaved with its own numbers.
 *
 * Runs as the caller's role on the handle it is given (see this module's
 * docstring) — both call sites are provisioning-context scripts. Not
 * transactional on its own: `seedInto` and `provision-company.ts` are both
 * re-runnable, and the guard above makes a partial application safe to
 * re-attempt only in the sense that it will NOT duplicate — a crash between
 * the item insert and the assembly insert leaves a catalog with no assembly,
 * which the next run reports as "already present". That is the same
 * re-runnability limit `seedInto` already documents for itself.
 */
/**
 * THE TRAP, DISARMED AT ITS SOURCE (T038). A seeded formula that applies
 * waste itself, on an item flagged `waste_applies`, bills it twice — 66
 * bundles becomes 73 at 20 squares and 1000 bps. That combination is exactly
 * what shipped, and the reason it survived review is that both halves were
 * individually correct: the formula was the only way to express waste, and
 * the flag was read off the formula.
 *
 * Checked on every provisioning run rather than trusted to stay true — the
 * seed is edited by hand and the failure is silent, arithmetic, and 10% of
 * the largest material line on the estimate.
 *
 * TAKES THE LIST AS AN ARGUMENT, so the refusal can be exercised on a
 * deliberately re-armed seed. A guard whose only witness is the constant it
 * guards is a guard nothing can prove works.
 */
export function assertBaselineFormulasDoNotApplyWaste(items: readonly BaselineCatalogItem[]): void {
  const doubleApplying = items.filter((item) => formulaAppliesWasteItself(item.quantityFormula));
  if (doubleApplying.length > 0) {
    throw new Error(
      `applyBaselineCatalog: the baseline quantity formula for ${doubleApplying
        .map((item) => `"${item.name}"`)
        .join(", ")} applies waste itself, and the line applies it again — take the (1 + waste_bps/10000) term out and set wasteApplies instead.`,
    );
  }
}

export async function applyBaselineCatalog(db: Database, companyId: string): Promise<BaselineCatalogResult> {
  assertBaselineFormulasDoNotApplyWaste(BASELINE_PRICE_BOOK_ITEMS);

  const [existingItem] = await db
    .select({ id: priceBookItem.id })
    .from(priceBookItem)
    .where(eq(priceBookItem.companyId, companyId))
    .limit(1);
  const [existingAssembly] = await db
    .select({ id: assembly.id })
    .from(assembly)
    .where(eq(assembly.companyId, companyId))
    .limit(1);
  if (existingItem || existingAssembly) {
    return { applied: false, priceBookItemCount: 0, assemblyId: null, crewId: null, conditionModifierCount: 0 };
  }

  const priceBookRows = await db
    .insert(priceBookItem)
    .values(
      BASELINE_PRICE_BOOK_ITEMS.map((item) => ({
        companyId,
        kind: item.kind,
        name: item.name,
        unit: item.unit,
        unitCostCents: item.unitCostCents,
        // Feature 002: the five components must sum to `unit_cost_cents`
        // (price_book_item_components_sum_check). Derived from `kind` by the
        // single shared mapping, so a freshly provisioned company's catalog
        // is split exactly as migration 0037 split an existing one's.
        ...costComponentsForKind(item.kind, item.unitCostCents),
        defaultMarkupBps: item.defaultMarkupBps,
        // T038: DECLARED on the item, not read off the formula. The
        // formulas no longer mention `waste_bps` — the line applies it now —
        // so inferring from them would answer `false` for field shingles,
        // the one item in the trade that most obviously takes waste.
        wasteApplies: item.wasteApplies,
        // Constitution VI / FR-008 — see this module's docstring.
        origin: "baseline" as const,
        baselineLabeled: true,
      })),
    )
    .returning({ id: priceBookItem.id, name: priceBookItem.name });

  const [assemblyRow] = await db
    .insert(assembly)
    .values({
      companyId,
      name: BASELINE_ASSEMBLY_NAME,
      jobType: BASELINE_ASSEMBLY_JOB_TYPE,
      description: BASELINE_ASSEMBLY_DESCRIPTION,
    })
    .returning({ id: assembly.id });
  if (!assemblyRow) {
    throw new Error("applyBaselineCatalog: assembly insert returned no row");
  }

  // Pair each returned row back to its formula by `name` (not array
  // position): `INSERT ... RETURNING` preserves input order for this exact
  // single-statement shape on Postgres in practice, but that is not a
  // documented guarantee, and price-book seeding is money-critical data —
  // an explicit name lookup costs nothing and removes the assumption
  // entirely. Every name above is unique, so this is a safe 1:1 join.
  const priceBookRowIdByName = new Map(priceBookRows.map((row) => [row.name, row.id]));
  await db.insert(assemblyItem).values(
    BASELINE_PRICE_BOOK_ITEMS.map((item, index) => {
      const priceBookItemId = priceBookRowIdByName.get(item.name);
      if (!priceBookItemId) {
        throw new Error(`applyBaselineCatalog: no inserted price_book_item row found for baseline item "${item.name}"`);
      }
      return {
        companyId,
        assemblyId: assemblyRow.id,
        priceBookItemId,
        quantityFormula: item.quantityFormula,
        // Review I-4: T036 shipped the reader; this is the writer. NULL
        // means "always", which is what every other seeded item is.
        condition: item.condition ?? null,
        // Feature 002 (review finding 7). Migration 0041 backfilled every
        // EXISTING assembly to a dense 1..n and then ASSERTS that shape,
        // raising an exception otherwise — while this writer went on
        // inserting fifteen rows all at the column default of 1, so every
        // company provisioned after 0041 violated the invariant 0041 itself
        // enforces and got its baseline estimate in random-UUID order. The
        // order here is the catalog order above, which is the order a
        // roofer works: materials, then labor, then disposal, then permits.
        position: index + 1,
        note: null,
      };
    }),
  );

  // T039 — the starter crew, so `labor_basis = crew_production` is reachable
  // on day one rather than blocked behind a settings page nobody has opened.
  const [crewRow] = await db
    .insert(crew)
    .values({
      companyId,
      name: BASELINE_CREW.name,
      size: BASELINE_CREW.size,
      baseHourlyCents: BASELINE_CREW.baseHourlyCents,
      burdenBps: BASELINE_CREW.burdenBps,
      hoursPerDay: BASELINE_CREW.hoursPerDay,
      origin: "baseline" as const,
      baselineLabeled: true,
    })
    .returning({ id: crew.id });
  if (!crewRow) {
    throw new Error("applyBaselineCatalog: crew insert returned no row");
  }

  // T039 — the industry bands. Baseline-labelled, so FR-010 blocks both a
  // proposal and a bid until a human has made each factor theirs.
  const conditionRows = await db
    .insert(conditionModifier)
    .values(
      BASELINE_CONDITION_MODIFIERS.map((band) => ({
        companyId,
        code: band.code,
        name: band.name,
        category: band.category,
        target: band.target,
        factorBps: band.factorBps,
        applyOrder: band.applyOrder,
        condition: band.condition,
        appliesToKinds: band.appliesToKinds,
        active: band.active,
        origin: "baseline" as const,
        baselineLabeled: true,
      })),
    )
    .returning({ id: conditionModifier.id });

  return {
    applied: true,
    priceBookItemCount: priceBookRows.length,
    assemblyId: assemblyRow.id,
    crewId: crewRow.id,
    conditionModifierCount: conditionRows.length,
  };
}
