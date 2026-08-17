/**
 * The condition application engine (T033) — how a matched condition becomes
 * money, and how that money stays explainable afterwards (research.md D4,
 * data-model.md §2, contracts/api.md §1 steps 5-6).
 *
 * ORDER DECIDES CENTS. Modifiers are applied in `(apply_order, code)` order
 * and stack MULTIPLICATIVELY: pitch, storey height and layer count are
 * independent physical effects, and additive stacking underprices exactly the
 * steep, multi-storey, difficult-access jobs with the least margin for error.
 * Multiplication is commutative; multiplication with a rounding step after
 * each factor is not, which is why the tie-break on `code` is a requirement
 * (FR-006) rather than a nicety — without it the same roof could price two
 * ways on two runs.
 *
 * ============================================================
 * THE CLOSURE INVARIANT, which is the whole point of the module
 * ============================================================
 *
 * Each step rounds against the RUNNING basis and records exactly what it did.
 * Two things follow, by construction rather than by care:
 *
 *   final_component == base_component + Σ delta_cents        (per unit)
 *   Σ line_delta_cents == post_line_cost - pre_line_cost     (per line)
 *
 * That is what makes the "why is this number what it is" panel arithmetically
 * honest rather than decorative. An estimator reads four contributions beside
 * a total; if they do not add up to it, the panel is not an explanation, it is
 * a decoration that invites an argument with a customer nobody can win.
 * Rounding once at the end — computing `base x 1.25 x 1.15 x 1.10` and
 * rounding the product — gives a defensible total and per-step amounts that
 * do not sum to it. It is the obvious implementation and it is wrong.
 *
 * WHY `line_delta_cents` IS NOT `delta_cents x quantity`, though data-model.md
 * describes it that way in passing. The naive product does not satisfy the
 * second invariant, and the counterexample is small: quantity 0.333, a labour
 * component of 100 cents, one modifier at +1000 bps. The per-unit delta is
 * round(10.0) = 10, so `delta x quantity` is round(3.33) = 3 — while the line
 * cost moves from round(33.3) = 33 to round(36.63) = 37, a change of 4. A
 * panel built on the product would be a cent out on a single modifier and
 * further out on a stack. So each step records the change in the RUNNING LINE
 * COST of the component it touched, which telescopes to the total exactly.
 * The two definitions agree wherever the quantity is a whole number, which is
 * why this is easy to get wrong and stay green.
 *
 * `target: "all"` APPLIES PER COMPONENT, not to the total. A condition that
 * raises everything by 10% must raise labour by 10% and material by 10%;
 * applying it to the summed unit cost and splitting the result back would
 * give one component 10.4% and another 9.6% for rounding reasons alone. The
 * snapshot row it writes therefore carries the running UNIT cost as its basis
 * and the exact total change as its delta — which is what closure needs — and
 * the per-component breakdown travels alongside in the result for the panel
 * and for the invariant test. That breakdown is derived, not stored: the
 * stored columns are what data-model.md §2 specifies.
 *
 * PURE — no DB, no session, no `server-only`. The persistence lives with the
 * line write that must be atomic with it (src/modules/estimate/line-pricing.ts),
 * and keeping the arithmetic separate is what lets the closure invariant be
 * property-tested over thousands of generated cases in milliseconds rather
 * than thousands of transactions.
 */
import type { ConditionTarget, LineModifierSource } from "@/db/schema/conditions";
import { COST_COMPONENTS, type CostComponent, type CostComponentCents } from "@/db/schema/pricebook";
import { quantityToMilliBigInt, roundHalfUpDiv } from "@/lib/money";

export class ModifierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModifierError";
  }
}

/** `CostComponent` -> the `CostComponentCents` key holding it. The one place the two spellings are joined. */
const COMPONENT_COLUMN: Readonly<Record<CostComponent, keyof CostComponentCents>> = {
  material: "materialCostCents",
  labor: "laborCostCents",
  equipment: "equipmentCostCents",
  sub: "subCostCents",
  other: "otherCostCents",
};

export const ZERO_COMPONENTS: Readonly<CostComponentCents> = {
  materialCostCents: 0,
  laborCostCents: 0,
  equipmentCostCents: 0,
  subCostCents: 0,
  otherCostCents: 0,
};

export function componentsSum(components: CostComponentCents): number {
  return (
    components.materialCostCents +
    components.laborCostCents +
    components.equipmentCostCents +
    components.subCostCents +
    components.otherCostCents
  );
}

/**
 * A modifier as the engine needs it — everything the snapshot row will carry
 * except what the arithmetic itself produces.
 *
 * `reason` arrives already written, from `evaluateCondition`
 * (src/modules/pricebook/conditions.ts): only the evaluator knows WHICH
 * clause decided the answer, so only it can say why in a sentence a
 * contractor reads.
 */
export interface ApplicableModifier {
  /** `condition_modifier.id`, or null for a modifier with no surviving catalog row (provenance only). */
  conditionModifierId: string | null;
  code: string;
  name: string;
  target: ConditionTarget;
  /** Delta in basis points: 0 neutral, negative permitted, must exceed -10000. */
  factorBps: number;
  applyOrder: number;
  reason: string;
  source: LineModifierSource;
  baselineLabeled: boolean;
}

/**
 * One applied modifier, in the shape the `estimate_line_modifier` row takes,
 * plus the derived per-component breakdown the panel and the closure test
 * read. `basisCents`/`deltaCents`/`lineDeltaCents` are the stored columns;
 * the two `component*` maps are not stored (see the module docstring).
 */
export interface AppliedModifier extends ApplicableModifier {
  /** The running per-unit cost this modifier multiplied: the target component, or the whole unit cost for `all`. */
  basisCents: number;
  /** What it added to that basis, per unit — the exact change, so `Σ delta == final - base`. */
  deltaCents: number;
  /** What it added to the target's LINE cost — the exact change, so `Σ line_delta == post - pre`. */
  lineDeltaCents: number;
  /** Per-component per-unit deltas. Four zeros for a single-component target. */
  componentDeltaCents: CostComponentCents;
  /** Per-component line-cost deltas. Four zeros for a single-component target. */
  componentLineDeltaCents: CostComponentCents;
}

export interface ApplyModifiersInput {
  /** The catalog's per-unit component costs, BEFORE any condition. */
  base: CostComponentCents;
  /** The billed (post-waste) quantity — what the line cost is computed against. */
  quantity: number;
  modifiers: readonly ApplicableModifier[];
}

export interface ApplyModifiersResult {
  /** Per-unit components after every modifier. */
  final: CostComponentCents;
  /** `Σ final components` — what lands in `estimate_line.unit_cost_cents` (CHECK-enforced). */
  unitCostCents: number;
  /** Per-component LINE costs before any modifier: `round(quantity x base_component)`. */
  baseLineComponentCents: CostComponentCents;
  /** Per-component LINE costs after every modifier. */
  finalLineComponentCents: CostComponentCents;
  /** In application order, one entry per modifier — every one of them, since a matched modifier at 0 bps still explains itself. */
  applied: AppliedModifier[];
}

function assertComponent(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ModifierError(`${label} must be a whole number of cents and cannot be negative (got ${value}).`);
  }
}

function assertModifier(modifier: ApplicableModifier): void {
  if (!Number.isInteger(modifier.factorBps) || modifier.factorBps <= -10_000) {
    throw new ModifierError(
      `Condition "${modifier.code}" has a factor of ${modifier.factorBps} basis points — a factor must be a whole number above -10000, below which it would drive a cost negative.`,
    );
  }
  if (!Number.isInteger(modifier.applyOrder)) {
    throw new ModifierError(`Condition "${modifier.code}" has a non-integer apply order (${modifier.applyOrder}).`);
  }
  if (modifier.code.trim().length === 0) {
    throw new ModifierError("A condition must have a code — it is what the bid document prints and what the panel groups by.");
  }
}

/**
 * `(apply_order, code)`, with `code` compared by code unit rather than
 * `localeCompare`. FR-006 requires "the same inputs always produce the same
 * money", and `localeCompare` answers to the host's collation: two servers
 * with different ICU data could order `STEEP_GT` and `STEEP-GT` differently
 * and round a stacked estimate to different cents. A plain comparison is the
 * same everywhere.
 */
function byApplyOrderThenCode(a: ApplicableModifier, b: ApplicableModifier): number {
  if (a.applyOrder !== b.applyOrder) return a.applyOrder - b.applyOrder;
  return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
}

/** `round_half_up(quantity x cents)` — the per-component line cost, in the same BigInt arithmetic `computeLineAmounts` uses. */
function lineCost(quantityMilli: bigint, cents: number): number {
  return Number(roundHalfUpDiv(quantityMilli * BigInt(cents), 1000n));
}

/**
 * Apply every matched modifier to a line's per-unit component costs, in
 * order, each rounded against the running basis, returning the final costs
 * and the snapshot of what each one did.
 *
 * Deterministic and total: it reads no clock, no database and no environment,
 * and the same inputs always produce the same cents.
 */
export function applyConditionModifiers(input: ApplyModifiersInput): ApplyModifiersResult {
  if (!Number.isFinite(input.quantity) || input.quantity < 0) {
    throw new ModifierError(`A line quantity must be finite and non-negative (got ${input.quantity}).`);
  }
  for (const component of COST_COMPONENTS) {
    assertComponent(input.base[COMPONENT_COLUMN[component]], `The ${component} component`);
  }
  for (const modifier of input.modifiers) {
    assertModifier(modifier);
  }

  const quantityMilli = quantityToMilliBigInt(input.quantity);
  const running: CostComponentCents = { ...input.base };
  const baseLineComponentCents: CostComponentCents = { ...ZERO_COMPONENTS };
  const runningLine: CostComponentCents = { ...ZERO_COMPONENTS };
  for (const component of COST_COMPONENTS) {
    const column = COMPONENT_COLUMN[component];
    const cost = lineCost(quantityMilli, running[column]);
    baseLineComponentCents[column] = cost;
    runningLine[column] = cost;
  }

  const applied: AppliedModifier[] = [];
  for (const modifier of [...input.modifiers].sort(byApplyOrderThenCode)) {
    const targets: CostComponent[] =
      modifier.target === "all" ? [...COST_COMPONENTS] : [modifier.target as CostComponent];

    const componentDeltaCents: CostComponentCents = { ...ZERO_COMPONENTS };
    const componentLineDeltaCents: CostComponentCents = { ...ZERO_COMPONENTS };
    // The basis is what this modifier multiplied: the running component, or
    // the running UNIT cost when it touches all five.
    const basisCents = modifier.target === "all" ? componentsSum(running) : running[COMPONENT_COLUMN[modifier.target as CostComponent]];

    for (const component of targets) {
      const column = COMPONENT_COLUMN[component];
      const basis = running[column];
      // The delta, against the RUNNING basis — the line this whole module
      // exists for. `basis` is non-negative and `factorBps > -10000`, so the
      // result can never drive a component below zero.
      const delta = Number(roundHalfUpDiv(BigInt(basis) * BigInt(modifier.factorBps), 10_000n));
      running[column] = basis + delta;
      componentDeltaCents[column] = delta;

      const nextLine = lineCost(quantityMilli, running[column]);
      componentLineDeltaCents[column] = nextLine - runningLine[column];
      runningLine[column] = nextLine;
    }

    applied.push({
      ...modifier,
      basisCents,
      deltaCents: componentsSum(componentDeltaCents),
      lineDeltaCents: componentsSum(componentLineDeltaCents),
      componentDeltaCents,
      componentLineDeltaCents,
    });
  }

  return {
    final: { ...running },
    unitCostCents: componentsSum(running),
    baseLineComponentCents,
    finalLineComponentCents: { ...runningLine },
    applied,
  };
}

/**
 * Does this modifier's `applies_to_kinds` cover the catalog item being
 * priced? NULL means every kind (data-model.md §2). A line with no catalog
 * item behind it — a manually typed total — is covered only by an
 * unrestricted modifier, which is the honest answer: nobody has said what
 * kind of work it is, so a rule scoped to a kind cannot know it applies.
 */
export function appliesToKind(appliesToKinds: readonly string[] | null, kind: string | null): boolean {
  if (appliesToKinds === null || appliesToKinds.length === 0) return true;
  return kind !== null && appliesToKinds.includes(kind);
}
