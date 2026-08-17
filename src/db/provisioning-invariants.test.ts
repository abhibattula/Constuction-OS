/**
 * WHAT A MIGRATION BACKFILLED, PROVISIONING MUST KEEP PRODUCING.
 *
 * Sibling to rls-coverage.test.ts and export/coverage.test.ts, and it exists
 * because the same seam opened twice in one feature (Group C review,
 * findings 6 and 7):
 *
 *   - migration 0037 backfilled `price_book_item.waste_applies` from the
 *     assembly formulas, and then NO writer set it — not the seed, not the
 *     settings page's create, not the CSV importer. Every catalog row
 *     created afterwards was `false`, including the shingle whose formula
 *     multiplies by `(1 + waste_bps/10000)`.
 *   - migration 0041 backfilled `assembly_item.position` to a dense 1..n
 *     and then ASSERTS that shape, raising an exception otherwise — while
 *     `applyBaselineCatalog` went on inserting fifteen rows all at the
 *     column default of 1. Every company provisioned after 0041 violated
 *     the invariant 0041 itself enforces.
 *
 * WHAT THIS FILE IS, STATED HONESTLY (fix round 2). It was described in the
 * first round as a guard for the CLASS, in the shape of
 * `rls-coverage.test.ts`. It is not, and the difference matters: those files
 * derive their SUBJECTS from `pg_catalog`, which is why they catch a table
 * nobody told them about. This one derives its EXPECTATIONS but enumerates
 * its SUBJECTS — three call sites, by name. A fourth writer inserting three
 * rows at `position: 1` left it 6/6 green, which the review demonstrated.
 *
 * So the two columns are guarded differently, and deliberately:
 *
 *   - `assembly_item.position` is guarded STRUCTURALLY, by
 *     `assembly_item_assembly_position_unique` (migration 0044). A writer
 *     that forgets fails at the database on its second row, whoever wrote
 *     it. That is the class-level guard; the cases here are its companion,
 *     covering catalog ORDER and density, which an index cannot express.
 *   - `price_book_item.waste_applies` is guarded by ENUMERATION, because no
 *     structural guard exists and — more importantly — none SHOULD. The
 *     flag is a human's assertion about a catalog item, not a derivable
 *     fact: an item is created before any assembly wires a formula to it,
 *     so `createPriceBookItem` and the CSV importer have nothing to derive
 *     from and the flag is genuinely theirs to be told. 0037's
 *     "formula mentions `waste_bps`" rule was a BACKFILL HEURISTIC for rows
 *     that already had formulas, not an invariant — and once T038 resolves
 *     waste from `waste_applies` + `default_waste_bps`, a contractor may
 *     legitimately set it on an item whose formula never mentions
 *     `waste_bps` at all. A CHECK cannot see another table, and a trigger
 *     asserting a non-invariant would be worse than the gap. The SEED is
 *     the one writer that authors item and formula together, so the seed is
 *     the one place the rule is checkable, and that is what is checked.
 *
 * DERIVED, NOT HAND-LISTED, for the expectations. They are computed from the
 * seeded formulas by 0037's own rule, so a new baseline item is covered the
 * day it is added — and computed by an INDEPENDENT implementation of that
 * rule, so the expectation cannot move with the bug (review N3).
 *
 * Real Postgres (pglite), zero env vars.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import {
  applyBaselineCatalog,
  assertBaselineFormulasDoNotApplyWaste,
  BASELINE_PRICE_BOOK_ITEMS,
  formulaAppliesWasteItself,
} from "@/modules/pricebook/baseline";
import { referencedVariables, requiredVariables } from "@/modules/pricebook/formula";
import { addAssemblyItem, createAssembly, createPriceBookItem } from "@/modules/pricebook";
import { createTestDb, type TestDb } from "@/test/db";

let testDb: TestDb;
let session: Session;
let companyId: string;
/** The seeded assembly. Every query below is scoped to it, so no case depends on what its neighbours created. */
let baselineAssemblyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Provisioned Roofing", slug: "provisioned-roofing" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@provisioned.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      return user!.id;
    },
    testDb.db,
  );
  session = { userId, companyId, role: "owner_office" };

  // THE REAL PROVISIONING PATH — the same call `scripts/provision-company.ts`
  // and `src/db/seed.ts` make, on the bare handle, in system context.
  const result = await applyBaselineCatalog(testDb.db, companyId);
  expect(result.applied).toBe(true);
  expect(result.assemblyId).not.toBeNull();
  baselineAssemblyId = result.assemblyId!;
});

afterAll(async () => {
  await testDb.close();
});

/**
 * Every message in a rejection's `cause` chain, joined. Drizzle wraps the
 * driver's error, and the constraint name lives on the wrapped one — so
 * asserting the CONSTRAINT rather than merely "it threw" needs the chain.
 */
function errorChainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const node = current as { message?: unknown; constraint_name?: unknown; cause?: unknown };
    if (typeof node.message === "string") parts.push(node.message);
    if (typeof node.constraint_name === "string") parts.push(node.constraint_name);
    current = node.cause;
  }
  return parts.join(" | ");
}

interface ItemRow {
  itemId: string;
  name: string;
  wasteApplies: boolean;
  quantityFormula: string;
  assemblyId: string;
  position: number;
}

async function assemblyItemRows(): Promise<ItemRow[]> {
  return withCompany(
    companyId,
    async (tx) => {
      const rows = await tx
        .select({
          itemId: priceBookItem.id,
          name: priceBookItem.name,
          wasteApplies: priceBookItem.wasteApplies,
          quantityFormula: assemblyItem.quantityFormula,
          assemblyId: assemblyItem.assemblyId,
          position: assemblyItem.position,
        })
        .from(assemblyItem)
        .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId))
        .where(eq(assemblyItem.assemblyId, baselineAssemblyId));
      return rows;
    },
    testDb.db,
  );
}

describe("a freshly provisioned company satisfies what migration 0041 backfilled", () => {
  it("gives every assembly a DENSE 1..n item order — the shape 0041 raises an exception over", async () => {
    const rows = await assemblyItemRows();
    expect(rows.length, "the baseline seed wrote its items").toBe(BASELINE_PRICE_BOOK_ITEMS.length);

    const byAssembly = new Map<string, number[]>();
    for (const row of rows) {
      byAssembly.set(row.assemblyId, [...(byAssembly.get(row.assemblyId) ?? []), row.position]);
    }
    for (const [assemblyId, positions] of byAssembly) {
      const sorted = [...positions].sort((a, b) => a - b);
      expect(sorted, `assembly ${assemblyId} is dense 1..${positions.length}`).toEqual(
        Array.from({ length: positions.length }, (_, index) => index + 1),
      );
    }
  });

  it("seeds the items in CATALOG order, so a new company's estimate is not in random-uuid order", async () => {
    const rows = (await assemblyItemRows()).sort((a, b) => a.position - b.position);
    expect(rows.map((row) => row.name)).toEqual(BASELINE_PRICE_BOOK_ITEMS.map((item) => item.name));
  });

  it("keeps the order dense when `addAssemblyItem` appends to an existing assembly", async () => {
    const { id: assemblyId } = await createAssembly(
      session,
      { name: "Appended", jobType: "replacement" },
      testDb.db,
    );
    const created: string[] = [];
    for (const name of ["First appended", "Second appended", "Third appended"]) {
      const { id } = await createPriceBookItem(
        session,
        { kind: "material", name, unit: "ea", unitCostCents: 100, origin: "manual" },
        testDb.db,
      );
      await addAssemblyItem(session, { assemblyId, priceBookItemId: id, quantityFormula: "1" }, testDb.db);
      created.push(name);
    }

    const rows = await withCompany(
      companyId,
      (tx) =>
        tx
          .select({ position: assemblyItem.position, priceBookItemId: assemblyItem.priceBookItemId })
          .from(assemblyItem)
          .where(eq(assemblyItem.assemblyId, assemblyId))
          .orderBy(assemblyItem.position),
      testDb.db,
    );
    expect(rows.map((row) => row.position)).toEqual([1, 2, 3]);
    expect(created).toHaveLength(3);
  });

  /**
   * THE GUARD THAT NEEDS NO LIST (migration 0044, fix round 2).
   *
   * Everything above this point enumerates its subjects: it knows
   * `applyBaselineCatalog` and `addAssemblyItem` by name. The review proved
   * that is not enough by adding a fourth, `duplicateAssembly`-shaped writer
   * that omits `position` — three rows at 1, and this file stayed green.
   *
   * These two cases exercise the database constraint instead, through a raw
   * insert that deliberately does NOT go through either domain writer —
   * standing in for the writer nobody has written yet.
   */
  describe("the database refuses a duplicate position, whoever wrote the row", () => {
    it("rejects the SECOND row a forgetful writer inserts, at the column default", async () => {
      const { id: assemblyId } = await createAssembly(
        session,
        { name: "Forgetful writer", jobType: "replacement" },
        testDb.db,
      );
      const items: string[] = [];
      for (const name of ["Forgetful A", "Forgetful B"]) {
        const { id } = await createPriceBookItem(
          session,
          { kind: "material", name, unit: "ea", unitCostCents: 100, origin: "manual" },
          testDb.db,
        );
        items.push(id);
      }

      // A writer that omits `position` entirely — the exact shape
      // `applyBaselineCatalog` and `addAssemblyItem` both had, and the shape
      // the review's fourth writer had.
      const insertForgetfully = (priceBookItemId: string) =>
        withCompany(
          companyId,
          (tx) => tx.insert(assemblyItem).values({ companyId, assemblyId, priceBookItemId, quantityFormula: "1" }),
          testDb.db,
        );

      // The first row is FINE, and that is why `DEFAULT 1` stays: for an
      // assembly's first item, 1 is the right answer.
      await expect(insertForgetfully(items[0]!)).resolves.toBeDefined();

      const rejection: unknown = await insertForgetfully(items[1]!).then(
        () => null,
        (error: unknown) => error,
      );
      expect(rejection, "the second insert is refused").not.toBeNull();
      // NAMED, not merely thrown. Drizzle wraps the driver error, so a bare
      // `rejects.toThrow()` here would pass on a NOT NULL violation, a
      // foreign-key failure or a typo in the fixture — every reason except
      // the one under test.
      expect(errorChainText(rejection)).toContain("assembly_item_assembly_position_unique");
    });

    it("does not stop two DIFFERENT assemblies from each having a position 1", async () => {
      // The index is scoped to the assembly. Without that it would reject
      // every second assembly in the company, which would be a far louder
      // bug than the one it is preventing.
      const rows = await withCompany(
        companyId,
        (tx) => tx.select({ position: assemblyItem.position, assemblyId: assemblyItem.assemblyId }).from(assemblyItem),
        testDb.db,
      );
      const firsts = rows.filter((row) => row.position === 1);
      expect(new Set(firsts.map((row) => row.assemblyId)).size, "several assemblies each hold a position 1").toBe(
        firsts.length,
      );
      expect(firsts.length).toBeGreaterThan(1);
    });
  });
});

describe("a freshly provisioned company satisfies what migration 0037 backfilled", () => {
  /**
   * 0037's rule, restated INDEPENDENTLY of the implementation (review N3).
   *
   * This is migration 0037's own SQL regex — a whole-identifier match on
   * `waste_bps` — transcribed, not `referencedVariables` called a second
   * time. The first fix round computed the expectation with the very
   * function under test, so when that function was pointed at the wrong
   * query the implementation and the expectation moved together and the
   * test was structurally incapable of noticing. That is the
   * circular-expectation shape this project already knows from the golden
   * evals: the test asking the code what the answer should be.
   *
   * Two independent implementations of one rule, required to agree: a
   * parser on one side, a regex on the other.
   */
  const WASTE_BPS_IDENTIFIER = /(^|[^A-Za-z0-9_])waste_bps([^A-Za-z0-9_]|$)/;

  function expectedWasteApplies(formula: string): boolean {
    return WASTE_BPS_IDENTIFIER.test(formula);
  }

  /**
   * THE RULE, ON ITS OWN TERMS.
   *
   * Every formula in the seed today is unconditional, so the capability
   * query and the necessity query agree on all fifteen — pointing
   * `formulaAppliesWasteItself` at the wrong one left every case below green.
   * Proved by mutation, and fixed by testing the rule rather than only its
   * effect on this week's seed. T039's banded seeds bring the
   * distinguishing case into the catalog for real.
   */
  it("formulaAppliesWasteItself is a CAPABILITY question — it sees waste on a branch", () => {
    // The case that separates the two queries. This formula applies waste on
    // the branch that fires; a necessity query drops `waste_bps` because the
    // other branch does not read it, and the item would be seeded `false`.
    expect(formulaAppliesWasteItself("if(pitch_rise >= 8, ceil(squares * (1 + waste_bps/10000)), squares)")).toBe(true);
    expect(formulaAppliesWasteItself("and(squares > 0, waste_bps > 0)")).toBe(true);
    expect(formulaAppliesWasteItself("or(waste_bps > 0, squares > 0)")).toBe(true);

    // And the unconditional cases the seed actually contains.
    expect(formulaAppliesWasteItself("ceil(squares * (1 + waste_bps/10000) * 3)")).toBe(true);
    expect(formulaAppliesWasteItself("ridge_ft + hip_ft")).toBe(false);
    expect(formulaAppliesWasteItself("squares")).toBe(false);
  });

  it("agrees with the independent regex on every one of those", () => {
    // Two implementations of one rule, checked against each other on the
    // cases that matter rather than only on the seed.
    for (const formula of [
      "if(pitch_rise >= 8, ceil(squares * (1 + waste_bps/10000)), squares)",
      "and(squares > 0, waste_bps > 0)",
      "ceil(squares * (1 + waste_bps/10000) * 3)",
      "ridge_ft + hip_ft",
      "squares",
    ]) {
      expect(formulaAppliesWasteItself(formula), formula).toBe(WASTE_BPS_IDENTIFIER.test(formula));
    }
  });

  it("the independent rule really is independent — it disagrees with the NECESSITY query", () => {
    // Guards the guard. If `expectedWasteApplies` were `requiredVariables`
    // in disguise, every assertion below would pass against a wrong
    // implementation. A conditional formula is where the two part company.
    const conditional = "if(pitch_rise >= 8, ceil(squares * (1 + waste_bps/10000)), squares)";
    expect(expectedWasteApplies(conditional), "the regex sees waste_bps on the branch that takes it").toBe(true);
    expect(referencedVariables(conditional), "and so does the capability query").toContain("waste_bps");
    expect(requiredVariables(conditional), "the necessity query does NOT — which is why it is the wrong one").not.toContain(
      "waste_bps",
    );
    // And it is not simply always true.
    expect(expectedWasteApplies("squares * waste_bps_override / 10000")).toBe(false);
    expect(expectedWasteApplies("ridge_ft + hip_ft")).toBe(false);
  });

  /**
   * T038 — THE INVARIANT THAT KEEPS THE TRAP DISARMED, and it is stronger
   * than the one it replaces.
   *
   * The old rule was `waste_applies == formula mentions waste_bps`, which was
   * true because the formula was the only place waste could live. Once the
   * LINE applies waste (contracts/api.md §1 step 3), that same agreement
   * becomes the bug: a formula that multiplies waste in, on an item flagged
   * to take waste, applies it twice — 66 bundles becomes 73 at 20 squares and
   * 1000 bps, roughly 10% over on the largest material line on the estimate.
   *
   * So the rule inverts. No seeded formula may reference `waste_bps` AT ALL,
   * and `waste_applies` is a DECLARED property of the catalog item. Written
   * as two independent assertions — the flag matches what the seed declares,
   * and no seeded formula mentions the identifier — because the second is
   * what would have caught the trap and it must not be able to pass by
   * agreeing with the first.
   */
  it("declares `waste_applies`, and no seeded formula applies waste itself", async () => {
    const rows = await assemblyItemRows();
    const declaredByName = new Map(BASELINE_PRICE_BOOK_ITEMS.map((item) => [item.name, item.wasteApplies]));

    for (const row of rows) {
      // NOT `expectedWasteApplies(row.quantityFormula)` any more: the
      // formula no longer carries the answer, which is precisely the point.
      expect(row.wasteApplies, `${row.name} declares waste_applies`).toBe(declaredByName.get(row.name));
      // The guard. Independent of the flag, so it cannot pass by agreement.
      expect(expectedWasteApplies(row.quantityFormula), `${row.name} (${row.quantityFormula}) must not apply waste itself`).toBe(
        false,
      );
    }

    // Guard against a vacuous pass: the seed must contain items on BOTH
    // sides of the rule, or "every row matches" says nothing.
    const takesWaste = rows.filter((row) => row.wasteApplies).map((row) => row.name);
    expect(takesWaste.length, "some seeded item takes waste").toBeGreaterThan(0);
    expect(takesWaste.length, "and some seeded item does not").toBeLessThan(rows.length);
    // The two the trade would name: field shingles and the underlayment
    // that goes under them. Ridge cap, drip edge and starter are measured
    // lengths and take none — which is exactly why a name-matched backfill
    // would have been wrong in both directions (research.md D7).
    expect(takesWaste).toContain("Architectural Shingles (bundle)");
    expect(takesWaste).toContain("Synthetic Underlayment (roll)");
    expect(takesWaste).not.toContain("Ridge Cap Shingles");
    expect(takesWaste).not.toContain("Drip Edge");
  });

  it("refuses to provision a seed whose formula would apply waste twice", () => {
    // The guard inside `applyBaselineCatalog`, exercised on a deliberately
    // RE-ARMED seed rather than only on the constant it guards. The seed is
    // edited by hand and the failure is silent arithmetic, so the refusal
    // has to be a thing that happens rather than a comment — and a guard
    // whose only witness is the constant it guards is a guard nothing can
    // prove works.
    const rearmed = BASELINE_PRICE_BOOK_ITEMS.map((item) =>
      item.name === "Architectural Shingles (bundle)"
        ? { ...item, quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)" }
        : item,
    );
    expect(() => assertBaselineFormulasDoNotApplyWaste(rearmed)).toThrow(/applies waste itself/);
    expect(() => assertBaselineFormulasDoNotApplyWaste(rearmed)).toThrow(/Architectural Shingles/);

    // And the seed as it actually stands passes.
    expect(() => assertBaselineFormulasDoNotApplyWaste(BASELINE_PRICE_BOOK_ITEMS)).not.toThrow();
    expect(formulaAppliesWasteItself("ceil(squares * (1 + waste_bps/10000) * 3)")).toBe(true);
  });

  it("does not set it on an item created through the settings path without asking for it", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "Plain manual item", unit: "ea", unitCostCents: 100, origin: "manual" },
      testDb.db,
    );
    const { id: withWaste } = await createPriceBookItem(
      session,
      { kind: "material", name: "Waste-taking manual item", unit: "sq", unitCostCents: 100, origin: "manual", wasteApplies: true },
      testDb.db,
    );

    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ id: priceBookItem.id, wasteApplies: priceBookItem.wasteApplies }).from(priceBookItem),
      testDb.db,
    );
    const byId = new Map(rows.map((row) => [row.id, row.wasteApplies]));
    // False is the important default (research.md D7) — but it must be a
    // default, not a ceiling. Before this it was a ceiling: nothing outside
    // migration 0037 could write the column at all.
    expect(byId.get(id)).toBe(false);
    expect(byId.get(withWaste)).toBe(true);
  });
});

describe("the seed is idempotent about all of it", () => {
  it("a second applyBaselineCatalog writes nothing and leaves both invariants intact", async () => {
    const before = await assemblyItemRows();
    const second = await applyBaselineCatalog(testDb.db, companyId);
    expect(second.applied).toBe(false);

    const after = await assemblyItemRows();
    expect(after.length).toBe(before.length);
    expect(after.map((r) => `${r.name}@${r.position}:${r.wasteApplies}`).sort()).toEqual(
      before.map((r) => `${r.name}@${r.position}:${r.wasteApplies}`).sort(),
    );
  });

});
