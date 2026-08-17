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
import { assembly, assemblyItem, costComponentsForKind, priceBookItem } from "../../db/schema/pricebook";
import type { AssemblyJobType, PriceBookItemKind, PriceBookItemUnit } from "../../db/schema/pricebook";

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
   */
  quantityFormula: string;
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
    quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)",
  },
  {
    kind: "material",
    name: "Ridge Cap Shingles",
    unit: "lf",
    unitCostCents: 250,
    defaultMarkupBps: 3000,
    quantityFormula: "ridge_ft + hip_ft",
  },
  {
    kind: "material",
    name: "Synthetic Underlayment (roll)",
    unit: "roll",
    unitCostCents: 8500,
    defaultMarkupBps: 3000,
    quantityFormula: "ceil(squares * (1 + waste_bps/10000) / 4)",
  },
  {
    kind: "material",
    name: "Ice & Water Shield (roll)",
    unit: "roll",
    unitCostCents: 9500,
    defaultMarkupBps: 3000,
    quantityFormula: "ceil((eave_ft + valley_ft) / 65)",
  },
  {
    kind: "material",
    name: "Drip Edge",
    unit: "lf",
    unitCostCents: 180,
    defaultMarkupBps: 3000,
    quantityFormula: "eave_ft + rake_ft",
  },
  {
    kind: "material",
    name: "Starter Strip",
    unit: "lf",
    unitCostCents: 150,
    defaultMarkupBps: 3000,
    quantityFormula: "eave_ft",
  },
  {
    kind: "material",
    name: "Roofing Nails (box)",
    unit: "ea",
    unitCostCents: 4500,
    defaultMarkupBps: 2500,
    quantityFormula: "ceil(squares / 15)",
  },
  {
    kind: "material",
    name: "Pipe Boot",
    unit: "ea",
    unitCostCents: 1800,
    defaultMarkupBps: 3000,
    quantityFormula: "penetrations_count",
  },
  {
    kind: "material",
    name: "Ridge Vent",
    unit: "lf",
    unitCostCents: 900,
    defaultMarkupBps: 3000,
    quantityFormula: "ridge_ft",
  },
  {
    kind: "labor",
    name: "Tear-Off Labor",
    unit: "sq",
    unitCostCents: 6000,
    defaultMarkupBps: 2000,
    quantityFormula: "squares",
  },
  {
    kind: "labor",
    name: "Install Labor",
    unit: "sq",
    unitCostCents: 7500,
    defaultMarkupBps: 2000,
    quantityFormula: "squares",
  },
  {
    kind: "labor",
    name: "Steep-Slope Labor Adder",
    unit: "sq",
    unitCostCents: 2500,
    defaultMarkupBps: 2000,
    quantityFormula: "squares",
  },
  {
    kind: "disposal",
    name: "Tear-Off Disposal",
    unit: "sq",
    unitCostCents: 4000,
    defaultMarkupBps: 1500,
    quantityFormula: "squares",
  },
  {
    kind: "other",
    name: "Roofing Permit",
    unit: "ea",
    unitCostCents: 15000,
    defaultMarkupBps: 0,
    quantityFormula: "1",
  },
  {
    kind: "other",
    name: "Material Delivery",
    unit: "ea",
    unitCostCents: 5000,
    defaultMarkupBps: 0,
    quantityFormula: "1",
  },
] as const;

export interface BaselineCatalogResult {
  /** False when the company already had a price book or an assembly — nothing was written. */
  applied: boolean;
  priceBookItemCount: number;
  assemblyId: string | null;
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
export async function applyBaselineCatalog(db: Database, companyId: string): Promise<BaselineCatalogResult> {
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
    return { applied: false, priceBookItemCount: 0, assemblyId: null };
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
    BASELINE_PRICE_BOOK_ITEMS.map((item) => {
      const priceBookItemId = priceBookRowIdByName.get(item.name);
      if (!priceBookItemId) {
        throw new Error(`applyBaselineCatalog: no inserted price_book_item row found for baseline item "${item.name}"`);
      }
      return {
        companyId,
        assemblyId: assemblyRow.id,
        priceBookItemId,
        quantityFormula: item.quantityFormula,
        note: null,
      };
    }),
  );

  return { applied: true, priceBookItemCount: priceBookRows.length, assemblyId: assemblyRow.id };
}
