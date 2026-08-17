/**
 * Crew labour arithmetic (T034) — what an hour of a crew actually costs, and
 * the two ways a catalog item turns that into a per-unit labour cost
 * (data-model.md §1, research.md D2/D3).
 *
 * WHY A CREW IS THREE NUMBERS AND NOT A ROSTER (research.md D3). Roofing
 * crews change composition daily; a per-person model demands data no
 * contractor maintains and is wrong the day after it is entered. `size`,
 * `base_hourly_cents` and `burden_bps` reproduce the loaded daily cost
 * exactly, and members — if they ever arrive — sum into the same three
 * fields.
 *
 * BURDEN IS THE WHOLE POINT OF THE MODULE. A wage is not what an hour costs:
 * payroll taxes, unemployment insurance, workers' compensation and general
 * liability sit on top of it, and in roofing that uplift is not the generic
 * 20-35% a construction template assumes. Workers' compensation is quoted per
 * $100 of payroll and commonly runs $15-50 in roofing against roughly $0.50
 * for office staff, so practitioners report 40%+ routinely. `burden_bps` is
 * basis points rather than a percentage byte precisely so the schema does not
 * quietly assume a small one.
 *
 * TWO DERIVATION BASES, AND THEY ARE NOT THE SAME QUESTION:
 *
 *   - `crew_production` — "this crew does N squares in a day." The
 *     contractor's own daily output, which is the number they actually know,
 *     and the one RSMeans publishes as `Daily Output`. Unit cost is the
 *     loaded DAILY cost divided by it (spec.md AS4, verbatim: "its unit cost
 *     equals the crew's loaded daily cost divided by its daily production").
 *   - `crew_hours` — "this unit takes H crew-hours." RSMeans's `Labor-Hours`
 *     column, and the form a published labour-unit table takes. Unit cost is
 *     that multiplied by the loaded HOURLY cost.
 *
 * The two are interconvertible (`crew_hours_per_unit = hours_per_day /
 * production_rate`), which is what `crewHoursPerUnit` below exists to say —
 * contracts/api.md §1 step 10 computes a line's `labor_hours` from
 * crew-hours-per-unit, and an item on the production basis has to be able to
 * answer that question too or per-labour-hour overhead silently sees zero
 * hours on exactly the items that carry the labour.
 *
 * CREW-HOURS, NOT PERSON-HOURS, everywhere. The column is named
 * `crew_hours_per_unit` in full for the same reason this docstring keeps
 * saying it: that ambiguity is the classic way a labour estimate comes out N
 * times too big or too small, where N is the crew size. A crew-hour already
 * carries the whole crew.
 *
 * COMPOSED FROM DISPLAYED CENTS, DELIBERATELY. Both derivations round the
 * loaded cost to whole cents FIRST and then divide or multiply, rather than
 * evaluating one exact fraction end to end. That is what makes the price-book
 * editor's own arithmetic reconcile on screen: a contractor reading "loaded
 * daily cost $1,454.08 / 8.856 sq per day = $164.19 per square" must be able
 * to reproduce it on a calculator. A single exact fraction would occasionally
 * differ from that by a cent, and a number nobody can reproduce is a number
 * nobody trusts.
 *
 * Pure module — no env, no DB, and deliberately NO `import "server-only"`,
 * so evals/runner.ts (which runs standalone under `tsx`, outside Next's
 * `react-server` condition where the real `server-only` package throws
 * unconditionally) can import anything that composes it. Same constraint
 * src/modules/pricebook/formula.ts and src/lib/money.ts already carry — and,
 * like src/modules/pricebook/baseline.ts, it reaches its one dependency
 * through a RELATIVE specifier rather than the `@/` alias, because the
 * standalone runners resolve no tsconfig path mapping.
 */
import { roundHalfUpDiv } from "../../lib/money";

/** A crew's cost inputs — exactly the four `crew` columns the arithmetic reads. */
export interface CrewCostInputs {
  /** Number of people. Must be > 0: a crew of nobody costs nothing and would divide production by zero. */
  size: number;
  /** The base wage, per person, per hour, before burden. */
  baseHourlyCents: number;
  /** Payroll taxes + workers' comp + unemployment + GL, in basis points over the base wage. */
  burdenBps: number;
  /** Paid hours in a working day. `numeric(4,2)` — two decimals, so a 7.5-hour day is expressible. */
  hoursPerDay: number;
}

export class LaborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaborError";
  }
}

/** `crew.hours_per_day` is `numeric(4,2)`: exactly two decimal places. */
const HOURS_PER_DAY_SCALE = 100n;
/** `price_book_item.production_rate` is `numeric(10,3)`. */
const PRODUCTION_RATE_SCALE = 1000n;
/** `price_book_item.crew_hours_per_unit` is `numeric(10,4)`. */
const CREW_HOURS_SCALE = 10_000n;
/** Basis points. */
const BPS = 10_000n;

/**
 * Scale a decimal to an exact integer at the column's own precision. The
 * single `Math.round` is the same float concession `quantityToMilliBigInt`
 * makes and is safe for the same reason: at any magnitude this product deals
 * in, the float error is orders of magnitude below the 0.5 that would flip
 * the rounding.
 */
function scaled(value: number, scale: bigint): bigint {
  return BigInt(Math.round(value * Number(scale)));
}

/**
 * Validate a crew the way the `crew` CHECK constraints do, and name the field
 * — this is what a settings form shows next to the input, so "size must be
 * greater than zero" has to be the message, not a division-by-zero stack.
 */
function assertCrew(crew: CrewCostInputs): void {
  if (!Number.isFinite(crew.size) || !Number.isInteger(crew.size) || crew.size <= 0) {
    throw new LaborError("A crew's size must be a whole number greater than zero.");
  }
  if (!Number.isFinite(crew.baseHourlyCents) || !Number.isInteger(crew.baseHourlyCents) || crew.baseHourlyCents < 0) {
    throw new LaborError("A crew's base hourly cost must be a whole number of cents, and cannot be negative.");
  }
  if (!Number.isFinite(crew.burdenBps) || !Number.isInteger(crew.burdenBps) || crew.burdenBps < 0) {
    throw new LaborError("A crew's burden must be a whole number of basis points, and cannot be negative.");
  }
  if (!Number.isFinite(crew.hoursPerDay) || crew.hoursPerDay <= 0) {
    throw new LaborError("A crew's hours per day must be greater than zero.");
  }
}

/**
 * What one CREW-hour costs, burden included:
 * `size x base_hourly_cents x (1 + burden_bps/10000)`.
 *
 * Rounded half-up to whole cents once, from the exact expression — it is a
 * money figure a contractor reads, not an intermediate.
 */
export function loadedHourlyCostCents(crew: CrewCostInputs): number {
  assertCrew(crew);
  return Number(roundHalfUpDiv(BigInt(crew.size) * BigInt(crew.baseHourlyCents) * (BPS + BigInt(crew.burdenBps)), BPS));
}

/**
 * data-model.md §1's `loaded_daily_cost`:
 * `size x hours_per_day x base_hourly_cents x (1 + burden_bps/10000)`.
 *
 * Rounded half-up once, from the exact expression — NOT as `hours_per_day x
 * loadedHourlyCostCents`, which would round twice. The two therefore differ
 * by at most a cent on an awkward burden, and that is correct rather than a
 * defect: each is the exact rule stated in data-model.md rounded exactly once,
 * and neither is defined in terms of the other.
 */
export function loadedDailyCostCents(crew: CrewCostInputs): number {
  assertCrew(crew);
  return Number(
    roundHalfUpDiv(
      BigInt(crew.size) *
        scaled(crew.hoursPerDay, HOURS_PER_DAY_SCALE) *
        BigInt(crew.baseHourlyCents) *
        (BPS + BigInt(crew.burdenBps)),
      HOURS_PER_DAY_SCALE * BPS,
    ),
  );
}

/**
 * How an item derives its labour cost from a crew — `price_book_item`'s
 * `labor_basis` narrowed to the two forms that actually read the crew.
 * `none` and `flat` are absent on purpose: they derive nothing, so there is
 * no shape for them here and no branch that could silently return zero.
 */
export type LaborDerivation =
  | { readonly basis: "crew_production"; readonly productionRate: number }
  | { readonly basis: "crew_hours"; readonly crewHoursPerUnit: number };

function assertDerivation(derivation: LaborDerivation): void {
  if (derivation.basis === "crew_production") {
    if (!Number.isFinite(derivation.productionRate) || derivation.productionRate <= 0) {
      throw new LaborError("A production rate must be greater than zero — a crew that finishes nothing in a day has no unit cost.");
    }
    return;
  }
  if (!Number.isFinite(derivation.crewHoursPerUnit) || derivation.crewHoursPerUnit <= 0) {
    throw new LaborError("Crew-hours per unit must be greater than zero.");
  }
}

/**
 * The per-unit labour cost this crew and basis produce, in whole cents —
 * the number that lands in `price_book_item.labor_cost_cents` when
 * `labor_cost_source = 'derived'`.
 *
 *   crew_production: round(loaded_daily_cost / production_rate)
 *   crew_hours:      round(crew_hours_per_unit x loaded_hourly_cost)
 *
 * Both compose from the ALREADY-ROUNDED loaded cost above; see this module's
 * docstring for why that is the deliberate choice over one exact fraction.
 */
export function derivedLaborCostCents(crew: CrewCostInputs, derivation: LaborDerivation): number {
  assertCrew(crew);
  assertDerivation(derivation);

  if (derivation.basis === "crew_production") {
    // daily / rate, with the rate held exactly at its column precision.
    return Number(
      roundHalfUpDiv(
        BigInt(loadedDailyCostCents(crew)) * PRODUCTION_RATE_SCALE,
        scaled(derivation.productionRate, PRODUCTION_RATE_SCALE),
      ),
    );
  }
  return Number(
    roundHalfUpDiv(
      scaled(derivation.crewHoursPerUnit, CREW_HOURS_SCALE) * BigInt(loadedHourlyCostCents(crew)),
      CREW_HOURS_SCALE,
    ),
  );
}

/**
 * Crew-hours consumed by ONE unit of this item — contracts/api.md §1 step
 * 10's `crew_hours_per_unit`, answerable on either basis.
 *
 * On `crew_hours` it is the stored column. On `crew_production` it is
 * `hours_per_day / production_rate`, which is the same fact stated the other
 * way round: a crew that does 8.856 squares in an 8-hour day spends
 * 0.9033 crew-hours on a square.
 *
 * WITHOUT THIS, an item on the production basis reports zero labour hours and
 * per-labour-hour overhead (FR-005, FR-017) silently recovers nothing on
 * exactly the lines that carry the labour. Returned unrounded: the caller
 * multiplies by the line quantity and rounds ONCE, at the line, per step 10 —
 * rounding here as well would round twice and lose hours on a small item.
 */
export function crewHoursPerUnit(crew: CrewCostInputs, derivation: LaborDerivation): number {
  assertCrew(crew);
  assertDerivation(derivation);
  return derivation.basis === "crew_hours"
    ? derivation.crewHoursPerUnit
    : crew.hoursPerDay / derivation.productionRate;
}

/**
 * Has this item's derived labour cost fallen behind the crew it came from
 * (FR-003: "MUST flag derived costs as out of date when their inputs
 * change")?
 *
 * A COMPARISON, NOT A RECOMPUTE, and that is the whole design (research.md
 * D2). Deriving on read would mean editing one crew's wage silently reprices
 * every drafted estimate — with no audit row, in defiance of the
 * approved-lock, and making `newRevision` non-deterministic. So the derived
 * number is materialised on the catalog row next to the timestamp it was
 * derived at, this function says when that timestamp has been overtaken, and
 * a human decides what to do about it.
 *
 * A NULL `labor_cost_recomputed_at` is stale: a row claiming to be derived
 * that cannot say when is not something to trust as current.
 *
 * Equal timestamps are FRESH — the recompute and the crew edit that provoked
 * it can commit in the same transaction, and a recompute that immediately
 * reported itself out of date would be a permanent, unclearable warning.
 */
export function isDerivedLaborStale(recomputedAt: Date | null, crewUpdatedAt: Date): boolean {
  if (recomputedAt === null) return true;
  return recomputedAt.getTime() < crewUpdatedAt.getTime();
}
