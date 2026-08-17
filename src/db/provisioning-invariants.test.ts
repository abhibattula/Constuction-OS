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
 * Two point fixes would have closed those two. This closes the CLASS: every
 * column a migration derives is a column some writer must now derive, and
 * the cheapest way to notice the third instance is to provision a company
 * through the real path and assert the derived invariants on the result.
 *
 * DERIVED, NOT HAND-LISTED. The expectations below are computed from the
 * seeded formulas by the same rule 0037's SQL used, so a new baseline item
 * is covered the day it is added and a changed formula moves the
 * expectation with it — an enumerated list of item names would go stale
 * silently, which is the failure mode this file is about.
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
import { applyBaselineCatalog, BASELINE_PRICE_BOOK_ITEMS } from "@/modules/pricebook/baseline";
import { referencedVariables } from "@/modules/pricebook/formula";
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
});

describe("a freshly provisioned company satisfies what migration 0037 backfilled", () => {
  /**
   * 0037's rule, in TypeScript: an item takes waste when its own assembly
   * formula references the `waste_bps` identifier. Computed here rather
   * than enumerated, so this expectation cannot drift from the seed.
   */
  function expectedWasteApplies(formula: string): boolean {
    return referencedVariables(formula).includes("waste_bps");
  }

  it("sets `waste_applies` on exactly the items whose formula references waste_bps", async () => {
    const rows = await assemblyItemRows();

    for (const row of rows) {
      expect(row.wasteApplies, `${row.name} (${row.quantityFormula})`).toBe(expectedWasteApplies(row.quantityFormula));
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
    expect(takesWaste).not.toContain("Ridge Cap Shingles");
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
