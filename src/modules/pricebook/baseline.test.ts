/**
 * The industry-baseline starter catalog (src/modules/pricebook/baseline.ts),
 * on real Postgres (pglite, zero env vars), with
 * src/modules/ai/draft-estimate.ts's `draftEstimateLines` MOCKED (same
 * discipline as src/jobs/estimate-draft.test.ts — no key, no network).
 *
 * This file exists for one defect and one invariant that must never be
 * traded for it:
 *
 *   THE DEFECT. `scripts/provision-company.ts` used to seed no price book
 *   and no assemblies, and `createAssembly`/`addAssemblyItem` have no caller
 *   anywhere in `src/app` — so no REAL company could ever hold an assembly
 *   formula. src/jobs/estimate-draft.ts's `hasFormulaBaseline` gate caps a
 *   line at `medium` whenever no formula exists to check its quantity
 *   against, so every AI line for every paying customer was permanently
 *   capped and `acceptAllHighConfidence` ("Ink every high-confidence line")
 *   could never fire. The "high confidence" case below is that regression
 *   test; the "control" case immediately after it drives the IDENTICAL
 *   model output through a company with no catalog and asserts `medium`, so
 *   the pair proves the assertion is capable of failing rather than passing
 *   for free.
 *
 *   THE INVARIANT. A formula is a QUANTITY relationship, not a price.
 *   Seeding formulas must not weaken FR-008: every baseline-priced line
 *   still blocks proposal generation until a human replaces the number with
 *   the company's own — including a line a human has already ACCEPTED, and
 *   including one accepted by the very bulk action the fix unlocks.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { draftEstimateLinesMock } = vi.hoisted(() => ({ draftEstimateLinesMock: vi.fn() }));
vi.mock("@/modules/ai/draft-estimate", () => ({ draftEstimateLines: draftEstimateLinesMock }));

import { withCompany, withoutTenant } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { runEstimateDraft } from "@/jobs/estimate-draft";
import { createEstimate } from "@/modules/estimate";
import { acceptAllHighConfidence, acceptLine, getProposalReadiness } from "@/modules/estimate/dispositions";
import { buildFormulaValues, evaluateFormula } from "@/modules/pricebook/formula";
import { createTestDb, type TestDb } from "@/test/db";
import {
  applyBaselineCatalog,
  BASELINE_ASSEMBLY_NAME,
  BASELINE_PRICE_BOOK_ITEMS,
} from "./baseline";

let testDb: TestDb;

/** The measurement every case below drafts against. `squares`/`waste_bps` chosen so the shingle formula lands on a whole number: ceil(20 * 1.10 * 3) = 66. */
const MEASUREMENT = {
  totalAreaSqft: 2000,
  squares: 20,
  predominantPitch: "6/12",
  ridgeFt: 40,
  hipFt: 10,
  valleyFt: 12,
  eaveFt: 100,
  rakeFt: 80,
  penetrationsCount: 3,
  wasteSuggestedBps: 1000,
} as const;

const SHINGLE_NAME = "Architectural Shingles (bundle)";
const SHINGLE_FORMULA_QUANTITY = 66;

interface Fixture {
  companyId: string;
  session: Session;
  propertyId: string;
  measurementReportId: string;
}

/**
 * Create a company EXACTLY the way `scripts/provision-company.ts` does —
 * company row + owner `app_user` mirror row, nothing else — then optionally
 * apply the baseline catalog the way step 3 of that script now does. The
 * `withBaseline: false` variant is what a provisioned company looked like
 * before this fix, and is what the control case uses.
 */
async function provisionCompany(slug: string, options: { withBaseline: boolean }): Promise<Fixture> {
  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: `Baseline ${slug}`, slug, defaultMarkupBps: 3000 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: `owner@${slug}.test`, name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Baseline Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Baseline Way", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [mr] = await tx
        .insert(measurementReport)
        .values({ companyId, propertyId: prop!.id, provenance: "manual", status: "complete", enteredBy: owner!.id, ...MEASUREMENT })
        .returning({ id: measurementReport.id });
      return { ownerId: owner!.id, propertyId: prop!.id, measurementReportId: mr!.id };
    },
    testDb.db,
  );

  if (options.withBaseline) {
    // Runs on the bare handle, unscoped by tenant — the same
    // system/provisioning context the CLI runs in.
    const result = await applyBaselineCatalog(testDb.db, companyId);
    expect(result.applied).toBe(true);
  }

  return {
    companyId,
    session: { userId: setup.ownerId, companyId, role: "owner_office" },
    propertyId: setup.propertyId,
    measurementReportId: setup.measurementReportId,
  };
}

async function priceBookItemIdByName(companyId: string, name: string): Promise<string> {
  const [row] = await withCompany(
    companyId,
    (tx) => tx.select({ id: priceBookItem.id }).from(priceBookItem).where(eq(priceBookItem.name, name)).limit(1),
    testDb.db,
  );
  if (!row) throw new Error(`no price book item named "${name}" for company ${companyId}`);
  return row.id;
}

/** Wire the mock to resolve with `lines`, backed by a real `ai_event` row (`estimate_line.ai_event_id` has a real FK). */
async function mockDraftResolvesWith(
  companyId: string,
  lines: { price_book_item_id: string; quantity: number; rationale: string; confidence: "high" | "medium" | "low" }[],
): Promise<void> {
  const aiEventId = await withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx
        .insert(aiEvent)
        .values({ companyId, kind: "estimate_draft", model: "claude-opus-5", inputHash: "baseline-test", output: { lines }, disposition: "pending" })
        .returning({ id: aiEvent.id });
      return row!.id;
    },
    testDb.db,
  );
  draftEstimateLinesMock.mockResolvedValueOnce({ aiEventId, lines });
}

async function draftOneLine(
  fx: Fixture,
  line: { price_book_item_id: string; quantity: number; confidence: "high" | "medium" | "low" },
): Promise<{ estimateId: string; lines: (typeof estimateLine.$inferSelect)[] }> {
  const { id: estimateId } = await createEstimate(
    fx.session,
    { propertyId: fx.propertyId, jobType: "replacement", measurementReportId: fx.measurementReportId },
    testDb.db,
  );
  await mockDraftResolvesWith(fx.companyId, [{ ...line, rationale: "formula-derived" }]);

  const result = await runEstimateDraft(
    { companyId: fx.companyId, estimateId, requestedBy: { userId: fx.session.userId, role: "owner_office" } },
    testDb.db,
  );
  expect(result.status).toBe("ready");

  const lines = await withCompany(
    fx.companyId,
    (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
    testDb.db,
  );
  return { estimateId, lines };
}

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("applyBaselineCatalog", () => {
  it("gives a newly provisioned company the full labeled-baseline catalog and the starter assembly", async () => {
    const fx = await provisionCompany("apply-catalog", { withBaseline: true });

    const items = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.companyId, fx.companyId)),
      testDb.db,
    );
    expect(items).toHaveLength(BASELINE_PRICE_BOOK_ITEMS.length);

    // Constitution VI: seeded/industry data is labeled as such, never
    // presented as the contractor's own numbers.
    for (const item of items) {
      expect(item.origin).toBe("baseline");
      expect(item.baselineLabeled).toBe(true);
    }

    const assemblies = await withCompany(fx.companyId, (tx) => tx.select().from(assembly), testDb.db);
    expect(assemblies).toHaveLength(1);
    expect(assemblies[0]).toMatchObject({ name: BASELINE_ASSEMBLY_NAME, jobType: "replacement" });
    // The label has to survive into what a human actually reads.
    expect(assemblies[0]!.description?.toLowerCase()).toContain("industry-baseline");

    const wired = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select({ name: priceBookItem.name, quantityFormula: assemblyItem.quantityFormula })
          .from(assemblyItem)
          .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId)),
      testDb.db,
    );
    expect(wired).toHaveLength(BASELINE_PRICE_BOOK_ITEMS.length);

    // Pairs, not just counts — an off-by-one join would otherwise pass.
    const formulaByName = new Map(wired.map((row) => [row.name, row.quantityFormula]));
    for (const item of BASELINE_PRICE_BOOK_ITEMS) {
      expect(formulaByName.get(item.name)).toBe(item.quantityFormula);
    }
  });

  it("every seeded formula actually evaluates against a real measurement report", async () => {
    // Guards the whole point of seeding these: a formula that throws leaves
    // `hasFormulaBaseline` false and silently re-imposes the medium cap.
    const values = buildFormulaValues({
      total_area_sqft: MEASUREMENT.totalAreaSqft,
      squares: MEASUREMENT.squares,
      ridge_ft: MEASUREMENT.ridgeFt,
      hip_ft: MEASUREMENT.hipFt,
      valley_ft: MEASUREMENT.valleyFt,
      eave_ft: MEASUREMENT.eaveFt,
      rake_ft: MEASUREMENT.rakeFt,
      penetrations_count: MEASUREMENT.penetrationsCount,
      waste_suggested_bps: MEASUREMENT.wasteSuggestedBps,
    });
    for (const item of BASELINE_PRICE_BOOK_ITEMS) {
      const quantity = evaluateFormula(item.quantityFormula, values);
      expect(quantity).toBeGreaterThan(0); // zero also disables the check (estimate-draft.ts)
    }
    expect(evaluateFormula(BASELINE_PRICE_BOOK_ITEMS.find((i) => i.name === SHINGLE_NAME)!.quantityFormula, values)).toBe(
      SHINGLE_FORMULA_QUANTITY,
    );
  });

  it("is idempotent — a second call writes nothing and reports applied:false", async () => {
    const fx = await provisionCompany("idempotent", { withBaseline: true });

    const second = await applyBaselineCatalog(testDb.db, fx.companyId);
    expect(second).toEqual({ applied: false, priceBookItemCount: 0, assemblyId: null });

    const items = await withCompany(fx.companyId, (tx) => tx.select({ id: priceBookItem.id }).from(priceBookItem), testDb.db);
    const assemblies = await withCompany(fx.companyId, (tx) => tx.select({ id: assembly.id }).from(assembly), testDb.db);
    expect(items).toHaveLength(BASELINE_PRICE_BOOK_ITEMS.length);
    expect(assemblies).toHaveLength(1);
  });

  it("never interleaves itself with a catalog the company already has", async () => {
    const fx = await provisionCompany("existing-catalog", { withBaseline: false });
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(priceBookItem).values({
          companyId: fx.companyId,
          kind: "material",
          name: "Our Own Shingle",
          unit: "bundle",
          unitCostCents: 3100,
          origin: "imported",
          baselineLabeled: false,
        }),
      testDb.db,
    );

    const result = await applyBaselineCatalog(testDb.db, fx.companyId);
    expect(result.applied).toBe(false);

    const items = await withCompany(fx.companyId, (tx) => tx.select({ name: priceBookItem.name }).from(priceBookItem), testDb.db);
    expect(items).toEqual([{ name: "Our Own Shingle" }]);
  });

  it("scopes the catalog to its own company (RLS holds for seeded rows too)", async () => {
    const a = await provisionCompany("scope-a", { withBaseline: true });
    const b = await provisionCompany("scope-b", { withBaseline: false });

    const seenFromB = await withCompany(b.companyId, (tx) => tx.select({ id: priceBookItem.id }).from(priceBookItem), testDb.db);
    expect(seenFromB).toEqual([]);
    const seenFromA = await withCompany(a.companyId, (tx) => tx.select({ id: priceBookItem.id }).from(priceBookItem), testDb.db);
    expect(seenFromA).toHaveLength(BASELINE_PRICE_BOOK_ITEMS.length);
  });
});

describe("the confidence cap a real tenant could never clear", () => {
  it("lets a freshly provisioned company receive a HIGH-confidence AI-drafted line", async () => {
    const fx = await provisionCompany("high-confidence", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    const { estimateId, lines } = await draftOneLine(fx, {
      price_book_item_id: shingleId,
      quantity: SHINGLE_FORMULA_QUANTITY,
      confidence: "high",
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]!.confidence).toBe("high");
    expect(lines[0]!.source).toBe(`price_book:${shingleId}`);
    expect(lines[0]!.reviewState).toBe("unreviewed");

    // ...and the bulk action that was unreachable outside the demo tenant
    // now actually admits it.
    const bulk = await acceptAllHighConfidence(fx.session, { estimateId }, testDb.db);
    expect(bulk.acceptedLineIds).toEqual([lines[0]!.id]);
  });

  it("CONTROL: the identical draft against a company with no assembly is still capped at medium", async () => {
    // Proves the assertion above can fail. This is exactly the state every
    // real tenant was in before scripts/provision-company.ts seeded the
    // catalog: the model asked for `high`, and estimate-draft.ts's
    // `hasFormulaBaseline` gate forces it down because nothing can check the
    // quantity.
    //
    // The item row inserted here is byte-for-byte the one
    // `applyBaselineCatalog` writes (same name, unit, cost, markup, origin
    // and label) — the ONLY difference from the case above is that no
    // assembly wires a formula to it, so nothing else can account for the
    // different outcome.
    const fx = await provisionCompany("no-assembly", { withBaseline: false });
    const seeded = BASELINE_PRICE_BOOK_ITEMS.find((i) => i.name === SHINGLE_NAME)!;
    const itemId = await withCompany(
      fx.companyId,
      async (tx) => {
        const [row] = await tx
          .insert(priceBookItem)
          .values({
            companyId: fx.companyId,
            kind: seeded.kind,
            name: seeded.name,
            unit: seeded.unit,
            unitCostCents: seeded.unitCostCents,
            defaultMarkupBps: seeded.defaultMarkupBps,
            origin: "baseline",
            baselineLabeled: true,
          })
          .returning({ id: priceBookItem.id });
        return row!.id;
      },
      testDb.db,
    );

    const { estimateId, lines } = await draftOneLine(fx, {
      price_book_item_id: itemId,
      quantity: SHINGLE_FORMULA_QUANTITY,
      confidence: "high",
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]!.confidence).toBe("medium");

    const bulk = await acceptAllHighConfidence(fx.session, { estimateId }, testDb.db);
    expect(bulk.acceptedLineIds).toEqual([]);
  });
});

describe("seeding formulas does NOT unlock sending (FR-008 / constitution VI)", () => {
  it("blocks proposal generation on a baseline-priced line, before and after a human accepts it", async () => {
    const fx = await provisionCompany("still-blocks", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    const { estimateId, lines } = await draftOneLine(fx, {
      price_book_item_id: shingleId,
      quantity: SHINGLE_FORMULA_QUANTITY,
      confidence: "high",
    });
    const lineId = lines[0]!.id;

    // Unreviewed: blocked twice over.
    const before = await getProposalReadiness(fx.session, estimateId, testDb.db);
    expect(before.ready).toBe(false);
    expect(before.blockers.some((b) => b.lineId === lineId && b.reason === "unreviewed")).toBe(true);

    // Reviewed and accepted — the review state clears, the BASELINE PRICE
    // does not. This is the separation the fix must preserve: a formula is a
    // quantity relationship, not a price.
    await acceptLine(fx.session, { estimateLineId: lineId }, testDb.db);
    const after = await getProposalReadiness(fx.session, estimateId, testDb.db);
    expect(after.ready).toBe(false);
    expect(after.blockers).toEqual([{ lineId, reason: "baseline" }]);

    const [reviewed] = await withCompany(
      fx.companyId,
      (tx) => tx.select({ reviewState: estimateLine.reviewState }).from(estimateLine).where(eq(estimateLine.id, lineId)),
      testDb.db,
    );
    expect(reviewed!.reviewState).toBe("accepted"); // the block is not a stale review state

    // Replacing the baseline number with the company's own is what clears
    // it — nothing about the seeded formula does.
    await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .update(priceBookItem)
          .set({ origin: "manual", baselineLabeled: false, unitCostCents: 3300 })
          .where(eq(priceBookItem.id, shingleId)),
      testDb.db,
    );
    const cleared = await getProposalReadiness(fx.session, estimateId, testDb.db);
    expect(cleared).toEqual({ ready: true, blockers: [] });
  });

  it("blocks a line the bulk high-confidence action just accepted", async () => {
    // The exact path the fix unlocks: "Ink every high-confidence line" now
    // fires for a real tenant, and it must still not produce a sendable
    // estimate off baseline prices.
    const fx = await provisionCompany("bulk-still-blocks", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    const { estimateId, lines } = await draftOneLine(fx, {
      price_book_item_id: shingleId,
      quantity: SHINGLE_FORMULA_QUANTITY,
      confidence: "high",
    });

    const bulk = await acceptAllHighConfidence(fx.session, { estimateId }, testDb.db);
    expect(bulk.acceptedLineIds).toEqual([lines[0]!.id]);

    const readiness = await getProposalReadiness(fx.session, estimateId, testDb.db);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toEqual([{ lineId: lines[0]!.id, reason: "baseline" }]);
  });

  it("keeps the estimate itself untouched by the block — the draft is still fully editable (FR-009)", async () => {
    const fx = await provisionCompany("editable", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);
    const { estimateId } = await draftOneLine(fx, {
      price_book_item_id: shingleId,
      quantity: SHINGLE_FORMULA_QUANTITY,
      confidence: "high",
    });

    const [row] = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select({ status: estimate.status, draftStatus: estimate.draftStatus, draftError: estimate.draftError })
          .from(estimate)
          .where(and(eq(estimate.id, estimateId), eq(estimate.companyId, fx.companyId))),
      testDb.db,
    );
    expect(row).toMatchObject({ status: "draft", draftStatus: "ready", draftError: null });
  });
});
