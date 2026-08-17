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
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { draftEstimateLinesMock } = vi.hoisted(() => ({ draftEstimateLinesMock: vi.fn() }));
vi.mock("@/modules/ai/draft-estimate", () => ({ draftEstimateLines: draftEstimateLinesMock }));

import { withCompany, withoutTenant } from "@/db";
import { conditionModifier } from "@/db/schema/conditions";
import { aiEvent } from "@/db/schema/ai";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { costComponentsForKind, assembly, assemblyItem, crew, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { runEstimateDraft } from "@/jobs/estimate-draft";
import { approve, createEstimate, getWithLines, insertAssembly } from "@/modules/estimate";
import { createMeasurementReport, updateMeasurementQuantities } from "@/modules/measurement";
import { acceptAllHighConfidence, acceptLine, getProposalReadiness } from "@/modules/estimate/dispositions";
import { buildFormulaValues, evaluateFormula } from "@/modules/pricebook/formula";
import { createProposal } from "@/modules/proposal";
import { createTestDb, type TestDb } from "@/test/db";
import {
  applyBaselineCatalog,
  BASELINE_ASSEMBLY_DESCRIPTION,
  BASELINE_CONDITION_MODIFIERS,
  BASELINE_CREW,
  BASELINE_ASSEMBLY_NAME,
  BASELINE_PRICE_BOOK_ITEMS,
  STEEP_SLOPE_LABOR_ADDER_FORMULA,
  STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA,
  STEEP_SLOPE_LABOR_ADDER_NAME,
  STEEP_SLOPE_PITCH_THRESHOLD,
} from "./baseline";
import { softDeletePriceBookItem, updatePriceBookItem } from "./index";

let testDb: TestDb;

/**
 * The measurement every case below drafts against. `squares`/`waste_bps`
 * chosen so the shingle line lands on a whole number.
 *
 * T038 SPLIT THAT NUMBER IN TWO. The formula used to read
 * `ceil(squares * (1 + waste_bps/10000) * 3)` and produce 66 in one step;
 * it now produces the PRE-WASTE 60, and the LINE multiplies the 1000 bps
 * back in to reach the same 66. Waste applied once, in the one place an
 * estimator can see, defend and override it (research.md D7).
 */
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
/** `ceil(20 * 3)` — PRE-waste. The line takes it to 66; see `MEASUREMENT` above. */
const SHINGLE_FORMULA_QUANTITY = 60;
/** What the line bills once `waste_suggested_bps` of 1000 is applied: 60 x 1.10. */
const SHINGLE_BILLED_QUANTITY = 66;

/** The fixture measurement at an arbitrary pitch — the one input T029's fix turns on. */
function valuesFor(predominantPitch: string | null) {
  return buildFormulaValues({
    total_area_sqft: MEASUREMENT.totalAreaSqft,
    squares: MEASUREMENT.squares,
    ridge_ft: MEASUREMENT.ridgeFt,
    hip_ft: MEASUREMENT.hipFt,
    valley_ft: MEASUREMENT.valleyFt,
    eave_ft: MEASUREMENT.eaveFt,
    rake_ft: MEASUREMENT.rakeFt,
    penetrations_count: MEASUREMENT.penetrationsCount,
    waste_suggested_bps: MEASUREMENT.wasteSuggestedBps,
    predominant_pitch: predominantPitch,
  });
}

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
      // `termsText` is the UPL guardrail `createProposal` checks after the
      // FR-008 gate — set here so a refusal in the cases below is always
      // the baseline block and never missing terms.
      .values({ name: `Baseline ${slug}`, slug, defaultMarkupBps: 3000, termsText: "Standard attorney-approved terms." })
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
});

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
    const values = valuesFor(MEASUREMENT.predominantPitch);
    for (const item of BASELINE_PRICE_BOOK_ITEMS) {
      const quantity = evaluateFormula(item.quantityFormula, values);
      // Zero also disables the check (estimate-draft.ts), so every
      // unconditional item has to produce a real quantity. The steep-slope
      // adder is the ONE that is allowed to be zero, and on this 6/12
      // fixture it must be — that is T029's whole point, asserted below.
      if (item.name === STEEP_SLOPE_LABOR_ADDER_NAME) {
        expect(quantity, "the steep adder does not fire on a 6/12 roof").toBe(0);
      } else {
        expect(quantity, item.name).toBeGreaterThan(0);
      }
    }
    const shingle = BASELINE_PRICE_BOOK_ITEMS.find((i) => i.name === SHINGLE_NAME)!;
    expect(evaluateFormula(shingle.quantityFormula, values)).toBe(SHINGLE_FORMULA_QUANTITY);
    // T038: the formula gives the PRE-waste figure and nothing else — the
    // waste term is gone from it, and the item declares that the line should
    // apply one. Both halves asserted, because the defect this replaced was
    // exactly the two halves agreeing when they should not have.
    expect(shingle.quantityFormula).not.toMatch(/waste_bps/);
    expect(shingle.wasteApplies).toBe(true);
    expect(SHINGLE_FORMULA_QUANTITY * (1 + MEASUREMENT.wasteSuggestedBps / 10000)).toBe(SHINGLE_BILLED_QUANTITY);
  });

  it("is idempotent — a second call writes nothing and reports applied:false", async () => {
    const fx = await provisionCompany("idempotent", { withBaseline: true });

    const second = await applyBaselineCatalog(testDb.db, fx.companyId);
    expect(second).toEqual({ applied: false, priceBookItemCount: 0, assemblyId: null, crewId: null, conditionModifierCount: 0 });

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
          ...costComponentsForKind("material", 3100),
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
            ...costComponentsForKind(seeded.kind, seeded.unitCostCents),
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
          .set({ origin: "manual", baselineLabeled: false, unitCostCents: 3300, ...costComponentsForKind("material", 3300) })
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

/**
 * `docs/known-limitations.md` 7.17 / launch gate 6.7. The block above is
 * correct and stays; what was missing was any way OUT of it. Nothing in the
 * product could clear `baseline_labeled` — `updatePriceBookItem` patched
 * name/cost/markup/sku and never touched it — so a contractor who followed
 * onboarding to the letter ("open Settings > Price book and put your own
 * costs in") edited all 15 seeded rows and still could not send a single
 * proposal. These cases drive the REAL onboarding step through the REAL
 * domain function and end at `createProposal`, the thing a homeowner
 * actually receives.
 */
describe("replacing a seeded price IN THE PRODUCT clears the block (known-limitations 7.17)", () => {
  const SEEDED_SHINGLE = BASELINE_PRICE_BOOK_ITEMS.find((i) => i.name === SHINGLE_NAME)!;

  async function readItem(companyId: string, itemId: string) {
    const [row] = await withCompany(
      companyId,
      (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.id, itemId)),
      testDb.db,
    );
    return row!;
  }

  async function priceBookAudits(companyId: string, itemId: string) {
    return withCompany(companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, itemId)), testDb.db);
  }

  /** An accepted, approved estimate whose one line is priced from the seeded shingle row — the state onboarding actually produces. */
  async function approvedEstimateOnSeededShingle(fx: Fixture, shingleId: string): Promise<{ estimateId: string; lineId: string }> {
    const { estimateId, lines } = await draftOneLine(fx, {
      price_book_item_id: shingleId,
      quantity: SHINGLE_FORMULA_QUANTITY,
      confidence: "high",
    });
    const lineId = lines[0]!.id;
    await acceptLine(fx.session, { estimateLineId: lineId }, testDb.db);
    await approve(fx.session, estimateId, testDb.db);
    return { estimateId, lineId };
  }

  function sendIt(fx: Fixture, estimateId: string, lineId: string) {
    return createProposal(
      fx.session,
      estimateId,
      {
        options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }],
        paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
      },
      testDb.db,
    );
  }

  it("typing your own unit cost over a seeded row clears the label and unblocks the send", async () => {
    const fx = await provisionCompany("reprice-unblocks", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);
    const { estimateId, lineId } = await approvedEstimateOnSeededShingle(fx, shingleId);

    // CONTROL — before the edit, the same call is refused by the same gate.
    // Without this the "it can be sent" assertion below could pass for free.
    await expect(sendIt(fx, estimateId, lineId)).rejects.toMatchObject({ code: "not_ready" });

    // The documented onboarding step, exactly as the settings form posts it:
    // all four fields, with only the cost typed over.
    await updatePriceBookItem(
      fx.session,
      {
        priceBookItemId: shingleId,
        name: SEEDED_SHINGLE.name,
        unitCostCents: SEEDED_SHINGLE.unitCostCents + 250,
        defaultMarkupBps: SEEDED_SHINGLE.defaultMarkupBps,
        sku: null,
      },
      testDb.db,
    );

    const after = await readItem(fx.companyId, shingleId);
    expect(after.baselineLabeled).toBe(false); // the "Industry baseline" chip is gone too — the page keys on this column
    expect(after.unitCostCents).toBe(SEEDED_SHINGLE.unitCostCents + 250);
    // Provenance is a historical fact, not a claim about whose number it is.
    expect(after.origin).toBe("baseline");

    const readiness = await getProposalReadiness(fx.session, estimateId, testDb.db);
    expect(readiness).toEqual({ ready: true, blockers: [] });

    const created = await sendIt(fx, estimateId, lineId);
    expect(created.shareToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });

  it("records the clear on the same audit row as the edit, over a true pre-image", async () => {
    // This write changes what may be put in front of a homeowner, so the
    // trail has to show `true` -> `false` next to the cost that moved it.
    const fx = await provisionCompany("reprice-audit", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    await updatePriceBookItem(
      fx.session,
      { priceBookItemId: shingleId, unitCostCents: SEEDED_SHINGLE.unitCostCents + 100 },
      testDb.db,
    );

    const updates = (await priceBookAudits(fx.companyId, shingleId)).filter((a) => a.action === "updated");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.previousValue).toMatchObject({
      baselineLabeled: true,
      unitCostCents: SEEDED_SHINGLE.unitCostCents,
    });
    // `materialCostCents` moves with the unit cost — feature 002's five
    // components are CHECK-enforced to sum to it, and this item is `kind:
    // material`, so the whole cost lands there.
    expect(updates[0]!.newValue).toEqual({
      unitCostCents: SEEDED_SHINGLE.unitCostCents + 100,
      materialCostCents: SEEDED_SHINGLE.unitCostCents + 100,
      baselineLabeled: false,
    });
  });

  it("a markup edit alone counts — it moves the money the homeowner is shown", async () => {
    const fx = await provisionCompany("remarkup-clears", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    await updatePriceBookItem(
      fx.session,
      {
        priceBookItemId: shingleId,
        name: SEEDED_SHINGLE.name,
        unitCostCents: SEEDED_SHINGLE.unitCostCents,
        defaultMarkupBps: SEEDED_SHINGLE.defaultMarkupBps + 500,
        sku: null,
      },
      testDb.db,
    );

    expect((await readItem(fx.companyId, shingleId)).baselineLabeled).toBe(false);
  });

  /**
   * THE RULING (see `updatePriceBookItem`'s docstring, rule 3): a name or
   * SKU edit does NOT clear the label. Renaming a row, or filling in the
   * part number you order it by, does not make the cost under it yours —
   * and clearing on a rename is exactly the constitution VI violation the
   * flag exists to prevent.
   */
  it("a name-only edit does NOT clear it, and the estimate still refuses to send", async () => {
    const fx = await provisionCompany("rename-keeps", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);
    const { estimateId, lineId } = await approvedEstimateOnSeededShingle(fx, shingleId);

    await updatePriceBookItem(
      fx.session,
      {
        priceBookItemId: shingleId,
        name: "Arch Shingles 30yr — what we call them",
        unitCostCents: SEEDED_SHINGLE.unitCostCents,
        defaultMarkupBps: SEEDED_SHINGLE.defaultMarkupBps,
        sku: null,
      },
      testDb.db,
    );

    const after = await readItem(fx.companyId, shingleId);
    expect(after.name).toBe("Arch Shingles 30yr — what we call them"); // the rename DID land
    expect(after.baselineLabeled).toBe(true); // ...and bought nothing

    await expect(sendIt(fx, estimateId, lineId)).rejects.toMatchObject({ code: "not_ready" });
  });

  it("a SKU-only edit does NOT clear it either — a part number is not a price", async () => {
    const fx = await provisionCompany("sku-keeps", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    await updatePriceBookItem(fx.session, { priceBookItemId: shingleId, sku: "OC-DUR-WW" }, testDb.db);

    const after = await readItem(fx.companyId, shingleId);
    expect(after.sku).toBe("OC-DUR-WW");
    expect(after.baselineLabeled).toBe(true);
  });

  it("a Save that types nothing leaves the label alone and writes no audit row", async () => {
    const fx = await provisionCompany("noop-save", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);

    // The settings form posts all four fields on every Save; this is the
    // contractor opening a seeded row, reading it, and pressing Save.
    await updatePriceBookItem(
      fx.session,
      {
        priceBookItemId: shingleId,
        name: SEEDED_SHINGLE.name,
        unitCostCents: SEEDED_SHINGLE.unitCostCents,
        defaultMarkupBps: SEEDED_SHINGLE.defaultMarkupBps,
        sku: null,
      },
      testDb.db,
    );

    expect((await readItem(fx.companyId, shingleId)).baselineLabeled).toBe(true);
    expect(await priceBookAudits(fx.companyId, shingleId)).toHaveLength(0);
  });

  /**
   * The other half of 7.17's report — and the one place its suggested fix
   * would have been wrong. `estimate_line` snapshots its `unit_cost_cents`
   * from the catalog row, so deleting the row leaves the BASELINE NUMBER on
   * the line. Filtering `getProposalReadinessInTx` on `deleted_at` would
   * make "Delete item" a one-click bypass that sends that number to a
   * homeowner. It stays unfiltered, and this pins it.
   */
  it("deleting a seeded row is NOT a way out — the line still carries its number, and still blocks", async () => {
    const fx = await provisionCompany("delete-still-blocks", { withBaseline: true });
    const shingleId = await priceBookItemIdByName(fx.companyId, SHINGLE_NAME);
    const { estimateId, lineId } = await approvedEstimateOnSeededShingle(fx, shingleId);

    await softDeletePriceBookItem(fx.session, shingleId, testDb.db);

    const readiness = await getProposalReadiness(fx.session, estimateId, testDb.db);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toEqual([{ lineId, reason: "baseline" }]);
    await expect(sendIt(fx, estimateId, lineId)).rejects.toMatchObject({ code: "not_ready" });
  });
});

/**
 * T029 — THE LIVE PRICING BUG.
 *
 * The seeded Steep-Slope Labor Adder charged $25.00 per square on every
 * square of every roof, at any pitch, because the formula grammar could not
 * express a condition. These are the assertions that say it no longer does.
 */
describe("T029: the steep-slope adder is conditional on the pitch", () => {
  const steepItem = () => BASELINE_PRICE_BOOK_ITEMS.find((i) => i.name === STEEP_SLOPE_LABOR_ADDER_NAME)!;

  it("is no longer the unconditional formula", () => {
    expect(steepItem().quantityFormula).not.toBe(STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA);
    expect(steepItem().quantityFormula).toBe(STEEP_SLOPE_LABOR_ADDER_FORMULA);
  });

  it.each([
    [1, 0],
    [3, 0],
    [4, 0],
    [6, 0],
    [7, 0],
    [8, MEASUREMENT.squares],
    [9, MEASUREMENT.squares],
    [10, MEASUREMENT.squares],
    [12, MEASUREMENT.squares],
  ])("bills %i/12 as %i squares", (rise, expected) => {
    // The whole band, not one shallow sample and one steep one: the
    // boundary is where a threshold bug lives, and 7 vs 8 is the boundary.
    expect(evaluateFormula(steepItem().quantityFormula, valuesFor(`${rise}/12`))).toBe(expected);
  });

  it("uses the threshold this product's own golden set has always scored against", () => {
    expect(STEEP_SLOPE_PITCH_THRESHOLD).toBe(8);
    expect(evaluateFormula(steepItem().quantityFormula, valuesFor(`${STEEP_SLOPE_PITCH_THRESHOLD}/12`))).toBe(
      MEASUREMENT.squares,
    );
    expect(evaluateFormula(steepItem().quantityFormula, valuesFor(`${STEEP_SLOPE_PITCH_THRESHOLD - 1}/12`))).toBe(0);
  });

  it("REFUSES to price a roof whose pitch nobody recorded, rather than treating it as flat", () => {
    // The safe direction is a named failure, not a silent zero and not a
    // silent full charge. `insertAssembly` surfaces the identifier.
    expect(() => evaluateFormula(steepItem().quantityFormula, valuesFor(null))).toThrow(/pitch_rise/);
    expect(() => evaluateFormula(steepItem().quantityFormula, valuesFor("steep"))).toThrow(/pitch_rise/);
  });

  it("reads the pitch a feature-001 report already carries, with no new column filled in", () => {
    // `valuesFor` supplies only `predominant_pitch`; `pitch_rise` is derived
    // from it. Without that fallback every report entered before migration
    // 0040 would fail to price this line at all.
    expect(evaluateFormula(steepItem().quantityFormula, valuesFor("10/12"))).toBe(MEASUREMENT.squares);
  });

  // BOTH steep-slope migrations, not just the first. A migration cannot
  // import these constants, so this is the only thing standing between the
  // seed and a migration that quietly stops matching it — and 0043 restates
  // every one of them.
  it.each(["0042_steep-slope-conditional", "0043_steep-slope-relabeled"])(
    "migration %s carries the same strings this module does",
    (tag) => {
      const sql = readFileSync(fileURLToPath(new URL(`../../db/migrations/${tag}.sql`, import.meta.url)), "utf8");
      expect(sql).toContain(`fixed_formula CONSTANT text := '${STEEP_SLOPE_LABOR_ADDER_FORMULA}'`);
      expect(sql).toContain(`legacy_formula CONSTANT text := '${STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA}'`);
      expect(sql).toContain(`'${STEEP_SLOPE_LABOR_ADDER_NAME}'`);
      expect(sql).toContain(`'${BASELINE_ASSEMBLY_NAME}'`);
      // The description is the longest string either migration matches on.
      // A one-character drift makes it decline to fix every row it exists
      // for, silently and with nothing else red.
      expect(sql).toContain(BASELINE_ASSEMBLY_DESCRIPTION.replace(/'/g, "''"));
    },
  );

  it("0043's exempt list names items that really are seeded, and really do bill per square", () => {
    // 0043's review step exempts the seeded items that legitimately price
    // per square, so a rename of one of THEM is not mistaken for a renamed
    // steep adder. That list is three hand-copied names; if one is renamed
    // in the seed and not there, the report starts crying wolf about it.
    const sql = readFileSync(
      fileURLToPath(new URL("../../db/migrations/0043_steep-slope-relabeled.sql", import.meta.url)),
      "utf8",
    );
    const exempt = ["Tear-Off Labor", "Install Labor", "Tear-Off Disposal"];
    for (const name of exempt) {
      const seeded = BASELINE_PRICE_BOOK_ITEMS.find((item) => item.name === name);
      expect(seeded, `${name} is a seeded item`).toBeDefined();
      expect(seeded!.quantityFormula, `${name} bills per square unconditionally`).toBe(
        STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA,
      );
      expect(sql, `0043 exempts ${name}`).toContain(`'${name}'`);
    }

    // And the exemption is exhaustive: any OTHER seeded item still on the
    // bare `squares` formula would be reported for review on every
    // provisioned company, forever.
    const unconditionalPerSquare = BASELINE_PRICE_BOOK_ITEMS.filter(
      (item) => item.quantityFormula === STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA,
    ).map((item) => item.name);
    expect(unconditionalPerSquare.sort()).toEqual([...exempt].sort());
  });

  /**
   * Review finding 5, closed at the money.
   *
   * The measurement form briefly carried a second, independently-posted
   * pitch control. An estimator correcting the pitch from 10/12 to 4/12
   * re-posted a backfilled rise of 10 alongside it and was billed $500 of
   * steep-slope labor on a walk-on roof — this group's own bug, back
   * through a door this group opened. The form now posts one pitch and the
   * domain derives the rise, and this is that fact stated in dollars.
   */
  it("REGRESSION: correcting the pitch through the real write path takes the steep charge off the roof", async () => {
    const fx = await provisionCompany("pitch-correction", { withBaseline: true });
    const [assemblyRow] = await withCompany(
      fx.companyId,
      (tx) => tx.select({ id: assembly.id }).from(assembly).limit(1),
      testDb.db,
    );

    // A steep report, written the way the form writes one: a pitch, no rise.
    const { id: reportId } = await createMeasurementReport(
      fx.session,
      {
        propertyId: fx.propertyId,
        provenance: "manual",
        status: "complete",
        quantities: { ...MEASUREMENT, predominantPitch: "10/12" },
      },
      testDb.db,
    );

    /**
     * What steepness costs on this report, in cents. ZERO when the adder is
     * not on the estimate at all — which is what a shallow roof now produces
     * (review I-4: the seeded item carries a `condition`, so it is not
     * inserted rather than inserted at quantity zero). Both shapes mean the
     * same thing to a homeowner and this helper says so.
     */
    async function steepLineCents(): Promise<number> {
      const { id: estimateId } = await createEstimate(
        fx.session,
        { propertyId: fx.propertyId, jobType: "replacement", measurementReportId: reportId },
        testDb.db,
      );
      await insertAssembly(fx.session, { estimateId, assemblyId: assemblyRow!.id }, testDb.db);
      const { lines } = (await getWithLines(fx.session, estimateId, testDb.db))!;
      return lines.find((l) => l.description === STEEP_SLOPE_LABOR_ADDER_NAME)?.costCents ?? 0;
    }

    expect(await steepLineCents(), "10/12 is genuinely steep").toBe(MEASUREMENT.squares * 2500);

    // The site visit says it is really 4/12. This is the ONLY field the
    // form posts about pitch, and the whole patch is what the form sends.
    await updateMeasurementQuantities(
      fx.session,
      {
        measurementReportId: reportId,
        quantities: { ...MEASUREMENT, predominantPitch: "4/12" },
      },
      testDb.db,
    );

    const corrected = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select({ pitchRise: measurementReport.pitchRise, predominantPitch: measurementReport.predominantPitch })
          .from(measurementReport)
          .where(eq(measurementReport.id, reportId)),
      testDb.db,
    );
    expect(corrected[0]).toEqual({ pitchRise: 4, predominantPitch: "4/12" });
    expect(await steepLineCents(), "and the money follows the correction").toBe(0);
  });

  it("END TO END: a freshly provisioned company charges nothing for steepness on a 6/12 roof, and the real amount on a 10/12", async () => {
    const fx = await provisionCompany("steep-slope-e2e", { withBaseline: true });
    const [assemblyRow] = await withCompany(
      fx.companyId,
      (tx) => tx.select({ id: assembly.id }).from(assembly).limit(1),
      testDb.db,
    );

    async function steepLineOn(
      pitch: string,
    ): Promise<{ line: { quantity: number; costCents: number } | null; skipped: readonly { name: string; reason: string; missingVars: readonly string[] }[] }> {
      const [report] = await withCompany(
        fx.companyId,
        (tx) =>
          tx
            .insert(measurementReport)
            .values({
              companyId: fx.companyId,
              propertyId: fx.propertyId,
              provenance: "manual",
              status: "complete",
              enteredBy: fx.session.userId,
              ...MEASUREMENT,
              predominantPitch: pitch,
            })
            .returning({ id: measurementReport.id }),
        testDb.db,
      );
      const { id: estimateId } = await createEstimate(
        fx.session,
        { propertyId: fx.propertyId, jobType: "replacement", measurementReportId: report!.id },
        testDb.db,
      );
      const result = await insertAssembly(fx.session, { estimateId, assemblyId: assemblyRow!.id }, testDb.db);
      const withLines = (await getWithLines(fx.session, estimateId, testDb.db))!;
      const found = withLines.lines.find((l) => l.description === STEEP_SLOPE_LABOR_ADDER_NAME);
      return {
        line: found ? { quantity: Number(found.quantity), costCents: found.costCents } : null,
        skipped: result.skipped,
      };
    }

    // REVIEW I-4. Before the seed could author `assembly_item.condition`,
    // this read `expect(line).toBeDefined()` then `expect(quantity).toBe(0)`
    // — the test asserting the very limitation `known-limitations.md` 1.13
    // claimed was closed. T036 shipped the reader and nothing could write
    // the column, so no real tenant could reach the mechanism.
    const shallow = await steepLineOn("6/12");
    expect(shallow.line, "no steep-slope line at all on a 6/12 roof").toBeNull();
    // And it is not silently absent: the reason travels back to the caller
    // and into the audit row.
    expect(shallow.skipped.map((s) => s.name)).toEqual([STEEP_SLOPE_LABOR_ADDER_NAME]);
    expect(shallow.skipped[0]!.reason).toContain("pitch rise is 6");
    expect(shallow.skipped[0]!.missingVars).toEqual([]);

    const steep = await steepLineOn("10/12");
    // THE T029 BUG, STILL PINNED. Before it, this was 20 squares at $25.00
    // whatever the pitch; the shallow case above is the half that moved.
    expect(steep.skipped).toEqual([]);
    expect(steep.line!.quantity).toBe(MEASUREMENT.squares);
    expect(steep.line!.costCents).toBe(MEASUREMENT.squares * 2500);
  });

  it("prices the rest of the roof when the report records no pitch at all", async () => {
    // `known-limitations.md` 1.14: the conditional FORMULA alone made
    // `insertAssembly` refuse the whole assembly with `invalid_formula`,
    // because `pitch_rise` had no value. With a CONDITION to read first the
    // predicate is UNKNOWN rather than false, so the steep item is skipped
    // and says why, and the other fourteen lines are priced.
    const fx = await provisionCompany("steep-slope-no-pitch", { withBaseline: true });
    const [assemblyRow] = await withCompany(
      fx.companyId,
      (tx) => tx.select({ id: assembly.id }).from(assembly).limit(1),
      testDb.db,
    );
    const [report] = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .insert(measurementReport)
          .values({
            companyId: fx.companyId,
            propertyId: fx.propertyId,
            provenance: "manual",
            status: "complete",
            enteredBy: fx.session.userId,
            ...MEASUREMENT,
            predominantPitch: null,
          })
          .returning({ id: measurementReport.id }),
      testDb.db,
    );
    const { id: estimateId } = await createEstimate(
      fx.session,
      { propertyId: fx.propertyId, jobType: "replacement", measurementReportId: report!.id },
      testDb.db,
    );

    const result = await insertAssembly(fx.session, { estimateId, assemblyId: assemblyRow!.id }, testDb.db);
    expect(result.insertedLineIds).toHaveLength(BASELINE_PRICE_BOOK_ITEMS.length - 1);
    expect(result.skipped.map((s) => s.name)).toEqual([STEEP_SLOPE_LABOR_ADDER_NAME]);
    // COULD NOT BE CHECKED, not "does not apply" — the distinction
    // data-model.md §7 requires to survive, and the one that tells an
    // estimator there is a field to go and fill in.
    expect(result.skipped[0]!.missingVars).toEqual(["pitch_rise"]);
    expect(result.skipped[0]!.reason).toContain("this report records no pitch rise");
  });
});

/**
 * T039 — the starter crew and the industry condition bands.
 */
describe("T039: the starter crew and the industry bands", () => {
  it("seeds one baseline-labelled crew with a roofing-shaped burden", async () => {
    const fx = await provisionCompany("crew-seed", { withBaseline: true });
    const crews = await withCompany(fx.companyId, (tx) => tx.select().from(crew), testDb.db);

    expect(crews).toHaveLength(1);
    expect(crews[0]).toMatchObject({
      name: BASELINE_CREW.name,
      size: 4,
      baseHourlyCents: 2800,
      // 45%, not the generic construction 20-35%: workers' compensation in
      // roofing is quoted per $100 of payroll and commonly runs $15-50
      // against roughly $0.50 for office staff (research.md D3). Seeding a
      // small burden teaches a new company the wrong shape of the problem.
      burdenBps: 4500,
      hoursPerDay: 8,
      origin: "baseline",
      baselineLabeled: true,
    });
  });

  it("seeds every band baseline-labelled, targeting labour and scoped to labour items", async () => {
    const fx = await provisionCompany("band-seed", { withBaseline: true });
    const bands = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(conditionModifier).orderBy(conditionModifier.applyOrder, conditionModifier.code),
      testDb.db,
    );

    expect(bands.map((b) => b.code).sort()).toEqual(
      [...BASELINE_CONDITION_MODIFIERS].map((b) => b.code).sort(),
    );
    for (const band of bands) {
      // Constitution VI / FR-010: an industry band blocks a proposal AND a
      // bid until a human makes the factor theirs.
      expect(band.baselineLabeled, band.code).toBe(true);
      expect(band.origin, band.code).toBe("baseline");
      // A steep roof costs more TIME and not one cent more shingle.
      expect(band.target, band.code).toBe("labor");
      expect(band.appliesToKinds, band.code).toEqual(["labor"]);
      expect(band.condition, band.code).not.toBeNull();
    }
  });

  it("ships every band that would charge the wrong thing SWITCHED OFF", async () => {
    const fx = await provisionCompany("band-active", { withBaseline: true });
    const bands = await withCompany(fx.companyId, (tx) => tx.select().from(conditionModifier), testDb.db);
    const activeByCode = new Map(bands.map((b) => [b.code, b.active]));

    // PITCH: `Steep-Slope Labor Adder` already bills $25.00 a square above
    // 8/12 (T029). An ACTIVE pitch multiplier beside it charges the same
    // physical fact twice — on a 10/12 roof, (60 + 75 + 25) x 1.5 = $240 a
    // square against $135 flat, a 1.78x spread where the published figure
    // for steepness alone is nearer 1.3-1.5x.
    expect(activeByCode.get("STEEP")).toBe(false);
    expect(activeByCode.get("STEEP_GT")).toBe(false);
    expect(activeByCode.get("STEEP_GT2")).toBe(false);

    // LAYERS: not a double charge — the wrong work. Scoped to `labor` these
    // land on INSTALL (putting new shingles down takes the same time
    // whatever was under them) and on the steep adder, while missing
    // `Tear-Off Disposal`, which is `kind = 'disposal'`. $880 of a $1,408
    // band on work the layer count does not drive. The schema cannot aim
    // them at an item, so they ship labelled and off.
    expect(activeByCode.get("ARMV_2")).toBe(false);
    expect(activeByCode.get("ARMV_GT2")).toBe(false);

    // HEIGHT is the one that ships on: storey height genuinely drives ALL
    // labour — staging, ladder time, material handling — so `labor` is the
    // right scope, and nothing else in the seed expresses it.
    expect(activeByCode.get("HIGH_2STORY")).toBe(true);
  });

  it("gives the three pitch bands non-overlapping ranges, so at most one can fire", async () => {
    // `between` is inclusive at both ends, so 9 and 10 are the boundary that
    // matters. A gap or an overlap here would either miss a roof or charge
    // one twice for the same pitch.
    const pitchBands = BASELINE_CONDITION_MODIFIERS.filter((b) => b.category === "pitch");
    expect(pitchBands).toHaveLength(3);
    for (const rise of [7, 8, 9, 10, 11, 12, 13, 20]) {
      const matched = pitchBands.filter((band) => {
        const c = band.condition as { kind: string; lower?: number; upper?: number; value?: number };
        return c.kind === "between" ? rise >= c.lower! && rise <= c.upper! : rise > c.value!;
      });
      expect(matched.map((b) => b.code), `pitch rise ${rise}`).toHaveLength(1);
    }
    // And nothing fires below the trade's own steep threshold.
    for (const rise of [0, 4, 6]) {
      const matched = pitchBands.filter((band) => {
        const c = band.condition as { kind: string; lower?: number; upper?: number; value?: number };
        return c.kind === "between" ? rise >= c.lower! && rise <= c.upper! : rise > c.value!;
      });
      expect(matched, `pitch rise ${rise}`).toEqual([]);
    }
  });

  it("gives the two layer bands non-overlapping counts", async () => {
    const layerBands = BASELINE_CONDITION_MODIFIERS.filter((b) => b.category === "layers");
    expect(layerBands).toHaveLength(2);
    for (const layers of [2, 3, 4]) {
      const matched = layerBands.filter((band) => {
        const c = band.condition as { op: string; value: number };
        return c.op === "eq" ? layers === c.value : layers >= c.value;
      });
      expect(matched.map((b) => b.code), `${layers} layers`).toHaveLength(1);
    }
    // A single-layer tear-off is the base case and carries no band.
    expect(
      layerBands.filter((band) => {
        const c = band.condition as { op: string; value: number };
        return c.op === "eq" ? 1 === c.value : 1 >= c.value;
      }),
    ).toEqual([]);
  });
});
