/**
 * T069 — the bid package document, against contracts/api.md section 3.
 *
 * TWO KINDS OF ASSERTION HERE, and neither is derived from the code under
 * test:
 *
 *   1. THE ORDER. Section 3's order is normative, and the document's own key
 *      order is the mechanism both renderers iterate — so the order is
 *      asserted as a literal list, written from the contract, not read from
 *      the object.
 *   2. THE MONEY. Every figure in the cost-plus case below is HAND-DERIVED
 *      from section 1's computation order (the arithmetic is written out in
 *      the fixture comment), so a document that priced an alternate at bare
 *      cost — the exact defect the out-of-base ruling exists to prevent —
 *      fails against a number on paper, not against the engine agreeing with
 *      itself.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { estimate, estimateLine, unclassifiedLineCost, type EstimateLineType } from "@/db/schema/estimate";
import { withCompany } from "@/db/tenancy";
import { createBiddingFixture, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  acknowledgeAddendum,
  addScopeStatement,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  recordAddendum,
} from "./index";
import { bidDocumentHash, renderBidDocument, UNIT_PRICE_BILLS_AT_ACTUAL } from "./render";

let fx: BiddingFixture;
const DUE_AT = new Date("2026-10-01T14:00:00.000Z");

interface RawLineSpec {
  description: string;
  quantity: number;
  unit: string;
  unitCostCents: number;
  markupBps?: number;
  lineType: EstimateLineType;
  taxable?: boolean;
  reviewState?: "unreviewed" | "accepted" | "edited" | "rejected";
}

interface RawPricing {
  pricingMode?: "line_markup" | "cost_plus";
  overheadMethod?: "none" | "per_labor_hour" | "percent_of_cost";
  overheadBps?: number;
  overheadRateCentsPerHour?: number;
  profitMethod?: "markup" | "margin";
  profitBps?: number;
  contingencyBps?: number;
  taxBasis?: "full_subtotal" | "material_only" | "none";
  taxRateBps?: number;
}

/** RAW rows, so the fixture is exactly what it says — a test that builds its subject through the code under test cannot fail on that code being wrong. */
async function makeTypedEstimate(pricing: RawPricing, lines: RawLineSpec[]): Promise<string> {
  return withCompany(
    fx.companyId,
    async (tx) => {
      const [est] = await tx
        .insert(estimate)
        .values({
          companyId: fx.companyId,
          propertyId: fx.propertyId,
          createdBy: fx.ownerId,
          jobType: "replacement",
          revision: 1,
          status: "approved",
          taxRateBps: pricing.taxRateBps ?? 0,
          pricingMode: pricing.pricingMode ?? "line_markup",
          overheadMethod: pricing.overheadMethod ?? "none",
          overheadBps: pricing.overheadBps ?? 0,
          overheadRateCentsPerHour: pricing.overheadRateCentsPerHour ?? 0,
          profitMethod: pricing.profitMethod ?? "markup",
          profitBps: pricing.profitBps ?? 0,
          contingencyBps: pricing.contingencyBps ?? 0,
          taxBasis: pricing.taxBasis ?? "full_subtotal",
        })
        .returning({ id: estimate.id });
      let position = 1;
      for (const spec of lines) {
        await tx.insert(estimateLine).values({
          companyId: fx.companyId,
          estimateId: est!.id,
          position: position++,
          description: spec.description,
          quantity: spec.quantity,
          baseQuantity: spec.quantity,
          unit: spec.unit,
          unitCostCents: spec.unitCostCents,
          ...unclassifiedLineCost(spec.unitCostCents),
          markupBps: spec.markupBps ?? 0,
          lineType: spec.lineType,
          taxable: spec.taxable ?? true,
          source: "manual",
          reviewState: spec.reviewState ?? "accepted",
          updatedBy: fx.ownerId,
        });
      }
      return est!.id;
    },
    fx.testDb.db,
  );
}

async function pricedPackage(estimateId: string, projectName: string): Promise<string> {
  const { bidPackageId } = await createBidPackage(
    fx.owner,
    { generalContractorName: "Turner Construction", projectName, dueAt: DUE_AT, officialUrl: "https://plans.example/inv/77" },
    fx.testDb.db,
  );
  await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
  await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
  return bidPackageId;
}

beforeAll(async () => {
  fx = await createBiddingFixture("bid-render");
});

afterAll(async () => {
  await fx.close();
});

/**
 * The cost-plus fixture, hand-derived (contracts/api.md section 1, steps
 * 12-18 per GROUP, tax on the base only):
 *
 *   pricing: percent_of_cost 1000 bps overhead, markup 2000 bps profit,
 *            0 contingency, full_subtotal tax basis, 1000 bps tax rate
 *
 *   BASE (standard 10 x 10000 = 100000; allowance 1 x 50000 = 50000):
 *     direct 150000 -> contingency 0 -> overhead 15000 -> burdened 165000
 *     -> profit 33000 -> subtotal 198000
 *     allocation: 198000 x 100/150 = 132000 ; x 50/150 = 66000
 *     tax 10% of 198000 = 19800 ; total 217800
 *   ALTERNATE (5 x 10000 = 50000):  50000 -> +5000 -> +11000 -> 66000
 *   OPTIONAL  (2 x 25000 = 50000):  same arithmetic          -> 66000
 *   UNIT PRICE (17 x 1000 = 17000): 17000 -> +1700 -> +3740  -> 22440
 *     rate = 22440 / 17 = 1320 exactly
 */
describe("the cost-plus bid document, against hand-derived money", () => {
  let bidPackageId: string;

  beforeAll(async () => {
    const estimateId = await makeTypedEstimate(
      {
        pricingMode: "cost_plus",
        overheadMethod: "percent_of_cost",
        overheadBps: 1000,
        profitMethod: "markup",
        profitBps: 2000,
        taxRateBps: 1000,
      },
      [
        { description: "Tear-off and install", quantity: 10, unit: "sq", unitCostCents: 10_000, lineType: "standard" },
        { description: "Rooftop unit flashing allowance", quantity: 1, unit: "ea", unitCostCents: 50_000, lineType: "allowance" },
        { description: "Struck line", quantity: 4, unit: "sq", unitCostCents: 99_999, lineType: "standard", reviewState: "rejected" },
        { description: "Standing-seam upgrade", quantity: 5, unit: "sq", unitCostCents: 10_000, lineType: "alternate" },
        { description: "Walkway pads", quantity: 2, unit: "ea", unitCostCents: 25_000, lineType: "optional" },
        { description: "Deck replacement", quantity: 17, unit: "lf", unitCostCents: 1_000, lineType: "unit_price" },
        { description: "Crane access from the north lot", quantity: 1, unit: "ea", unitCostCents: 0, lineType: "note" },
      ],
    );
    bidPackageId = await pricedPackage(estimateId, "Cost-plus document");
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "Structural deck repair beyond 17 lf." }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "All field membrane and insulation." }, fx.testDb.db);
    const first = await recordAddendum(fx.owner, { bidPackageId, number: "1", summary: "Insulation R-value raised", issuedOn: "2026-09-01" }, fx.testDb.db);
    await recordAddendum(fx.owner, { bidPackageId, number: "2", summary: "Phasing changed" }, fx.testDb.db);
    await acknowledgeAddendum(fx.owner, { addendumId: first.addendumId }, fx.testDb.db);
  });

  it("carries the sections in exactly the order the contract specifies", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    // Written from contracts/api.md section 3, not read from the object.
    // `optionalItems` is the one recorded addition (see render.ts); every
    // named section keeps the contract's relative order.
    expect(Object.keys(document)).toEqual([
      "letterhead",
      "identification",
      "baseBid",
      "alternates",
      "optionalItems",
      "unitPriceSchedule",
      "allowances",
      "scope",
      "addendaAcknowledged",
      "validity",
      "execution",
    ]);
  });

  it("identifies the company, the project and the general contractor", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.letterhead.companyName).toBe("Bidding bid-render");
    expect(document.identification).toEqual({
      projectName: "Cost-plus document",
      generalContractorName: "Turner Construction",
      officialUrl: "https://plans.example/inv/77",
      dueAt: "2026-10-01T14:00:00.000Z",
    });
    expect(document.execution.subcontractorName).toBe("Bidding bid-render");
  });

  it("prices the base bid at the allocated figures, excludes the struck line, and prints the note unpriced", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.baseBid.lines).toEqual([
      { description: "Tear-off and install", quantity: 10, unit: "sq", priceCents: 132_000, lineType: "standard" },
      { description: "Rooftop unit flashing allowance", quantity: 1, unit: "ea", priceCents: 66_000, lineType: "allowance" },
      { description: "Crane access from the north lot", quantity: 1, unit: "ea", priceCents: null, lineType: "note" },
    ]);
    expect(document.baseBid.subtotalCents).toBe(198_000);
    expect(document.baseBid.taxCents).toBe(19_800);
    expect(document.baseBid.totalCents).toBe(217_800);
    // The priced base lines sum to the subtotal beside them, exactly.
    expect(132_000 + 66_000).toBe(document.baseBid.subtotalCents);
  });

  it("prices the alternate as an ADD carrying its own overhead and profit — never bare cost", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.alternates).toEqual([
      { description: "Standing-seam upgrade", quantity: 5, unit: "sq", priceCents: 66_000, direction: "add" },
    ]);
    // The out-of-base ruling: a sub who prices adds at bare cost loses money
    // on every one they win. 50000 is the bare cost; the document must not
    // carry it.
    expect(document.alternates[0]!.priceCents).not.toBe(50_000);
  });

  it("prices the optional item as its own small bid too", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.optionalItems).toEqual([
      { description: "Walkway pads", quantity: 2, unit: "ea", priceCents: 66_000, lineType: "optional" },
    ]);
  });

  it("quotes the unit-price schedule as a RATE with the bills-at-actual statement", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.unitPriceSchedule.lines).toEqual([
      {
        description: "Deck replacement",
        unit: "lf",
        rateCents: 1_320,
        assumedQuantity: 17,
        extendedCents: 22_440,
      },
    ]);
    // The rate carries the overhead and profit: the bare rate was 1000/lf.
    expect(document.unitPriceSchedule.lines[0]!.rateCents).not.toBe(1_000);
    expect(document.unitPriceSchedule.billsAtActual).toBe(UNIT_PRICE_BILLS_AT_ACTUAL);
    expect(UNIT_PRICE_BILLS_AT_ACTUAL).toContain("billed at the actual quantity");
  });

  it("restates each allowance with its cap", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.allowances).toEqual([
      { description: "Rooftop unit flashing allowance", capCents: 66_000 },
    ]);
  });

  it("carries the scope statement collections in their stored order", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.scope.inclusions).toEqual(["All field membrane and insulation."]);
    expect(document.scope.exclusions).toEqual(["Structural deck repair beyond 17 lf."]);
    expect(document.scope.clarifications).toEqual([]);
    expect(document.scope.assumptions).toEqual([]);
  });

  it("acknowledges addenda by number — and only the acknowledged ones", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.addendaAcknowledged).toEqual([{ number: "1", issuedOn: "2026-09-01" }]);
  });

  it("states no validity period, because none is configured anywhere — a blank, never an invented term", async () => {
    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.validity.statedDays).toBeNull();
  });

  it("hashes deterministically, and the hash MOVES when the content does", async () => {
    const first = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    const second = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(first.documentHash).toBe(second.documentHash);
    expect(first.documentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.documentHash).toBe(bidDocumentHash(first.document));

    await addScopeStatement(
      fx.owner,
      { bidPackageId, kind: "assumption", body: "Existing drains are serviceable." },
      fx.testDb.db,
    );
    const third = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(third.documentHash).not.toBe(first.documentHash);
    expect(third.document.scope.assumptions).toEqual(["Existing drains are serviceable."]);
  });
});

describe("the line-markup bid document", () => {
  it("prices lines at their own customer price — the allocation IS the line's markup arithmetic there", async () => {
    // 10 x 10000 at 20% markup -> 120000; the alternate 5 x 10000 at 10% -> 55000.
    const estimateId = await makeTypedEstimate({ taxRateBps: 0 }, [
      { description: "Shingle replacement", quantity: 10, unit: "sq", unitCostCents: 10_000, markupBps: 2000, lineType: "standard" },
      { description: "Ridge vent upgrade", quantity: 5, unit: "sq", unitCostCents: 10_000, markupBps: 1000, lineType: "alternate" },
    ]);
    const bidPackageId = await pricedPackage(estimateId, "Line-markup document");

    const { document } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    expect(document.baseBid.lines).toEqual([
      { description: "Shingle replacement", quantity: 10, unit: "sq", priceCents: 120_000, lineType: "standard" },
    ]);
    expect(document.baseBid.subtotalCents).toBe(120_000);
    expect(document.baseBid.totalCents).toBe(120_000);
    expect(document.alternates).toEqual([
      { description: "Ridge vent upgrade", quantity: 5, unit: "sq", priceCents: 55_000, direction: "add" },
    ]);
  });
});

describe("refusals", () => {
  it("refuses to render a package with no estimate attached, naming what is missing", async () => {
    const { bidPackageId } = await createBidPackage(
      fx.owner,
      { generalContractorName: "Turner Construction", projectName: "Nothing priced", dueAt: DUE_AT },
      fx.testDb.db,
    );
    let error: BidDomainError | null = null;
    try {
      await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    } catch (caught) {
      if (caught instanceof BidDomainError) error = caught;
      else throw caught;
    }
    expect(error?.code).toBe("not_ready");
    expect(error?.message).toContain("no estimate attached");
  });

  it("refuses sales the document, like every other bid read", async () => {
    const estimateId = await makeTypedEstimate({}, [
      { description: "Anything", quantity: 1, unit: "ea", unitCostCents: 1_000, lineType: "standard" },
    ]);
    const bidPackageId = await pricedPackage(estimateId, "Sales refused the document");
    let error: BidDomainError | null = null;
    try {
      await renderBidDocument(fx.sales, bidPackageId, fx.testDb.db);
    } catch (caught) {
      if (caught instanceof BidDomainError) error = caught;
      else throw caught;
    }
    expect(error?.code).toBe("forbidden");
    expect(error?.message).toContain("owner/office or estimator");
  });
});
