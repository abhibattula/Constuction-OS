/**
 * THE MODE INVARIANT, AND THE SNAPSHOT THAT MAKES IT SURVIVE A SETTINGS
 * CHANGE (T053 / T061 / T067c — FR-021, FR-021a).
 *
 * Per-line markup and estimate-level overhead-and-profit are two ways of
 * recovering the same margin. Carrying both charges it twice, and nothing
 * downstream would point at the double-count: the bid is simply high, on a
 * document a general contractor levels against three other subs. So it is a
 * MODE, enforced in the domain layer rather than documented as a hazard, and
 * it is refused from every direction a caller can arrive at it:
 *
 *   1. switching an estimate to `cost_plus` while its lines carry markup;
 *   2. switching one BACK to `line_markup` while it carries overhead or
 *      profit — the arm that keeps (3) from being one hop away from useless;
 *   3. writing a markup onto a line of a `cost_plus` estimate;
 *   4. setting a non-neutral overhead/profit on a `line_markup` estimate —
 *      the half that makes contracts/api.md §1 step 18's "(overhead,
 *      contingency, profit are 0)" a state you cannot reach rather than a
 *      figure the total silently ignores.
 *
 * Every refusal NAMES what blocks it. "Some line has a markup" on a
 * forty-line estimate is a refusal an estimator cannot act on, and
 * contracts/api.md §2's error contract says a domain refusal names what is
 * required.
 *
 * FR-021a's second sentence — "existing estimates MUST retain the pricing
 * mode they were created under" — is NOT a check anywhere. It is the
 * snapshot on `estimate.pricing_mode`, the same materialisation
 * `tax_rate_bps` has always used, and the last block below is what proves a
 * company-level change cannot reach an estimate that already exists.
 *
 * EACH BLOCK GETS ITS OWN TENANT. The company-level switch is refused by ANY
 * open estimate carrying markup, so a shared fixture would make these cases
 * pass or fail depending on which ran first — the exact dependency
 * `--sequence.shuffle` caught in `call-site-agreement.test.ts`. Separate
 * companies make each block's answer depend only on what that block wrote.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, costComponentsForKind, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  addLine,
  approve,
  createEstimate,
  EstimateDomainError,
  insertAssembly,
  newRevision,
  setCompanyPricingMode,
  setEstimatePricing,
  setPricingMode,
  updateLine,
} from "./index";
import { recomputeEstimateTotals } from "./totals";

let testDb: TestDb;

interface Tenant {
  companyId: string;
  session: Session;
  salesSession: Session;
  propertyId: string;
}

async function makeTenant(slug: string): Promise<Tenant> {
  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: slug, slug, termsText: "Terms." })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  return withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: `owner@${slug}.test`, name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [rep] = await tx
        .insert(appUser)
        .values({ companyId, email: `rep@${slug}.test`, name: "Rep", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Mode" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "9 Mode Way", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });
      return {
        companyId,
        session: { userId: owner!.id, companyId, role: "owner_office" } satisfies Session,
        salesSession: { userId: rep!.id, companyId, role: "sales" } satisfies Session,
        propertyId: prop!.id,
      };
    },
    testDb.db,
  );
}

/** A fresh draft estimate with the lines described, returning its id. */
async function makeEstimate(
  tenant: Tenant,
  lines: { description: string; markupBps: number; unitCostCents?: number }[],
): Promise<string> {
  const { id } = await createEstimate(tenant.session, { propertyId: tenant.propertyId, jobType: "replacement" }, testDb.db);
  for (const spec of lines) {
    await addLine(
      tenant.session,
      {
        estimateId: id,
        line: {
          description: spec.description,
          quantity: 10,
          unit: "ea",
          unitCostCents: spec.unitCostCents ?? 10_000,
          markupBps: spec.markupBps,
          source: "manual",
        },
      },
      testDb.db,
    );
  }
  return id;
}

async function auditRowsFor(tenant: Tenant, entityId: string, action: string): Promise<number> {
  const rows = await withCompany(
    tenant.companyId,
    (tx) =>
      tx
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(and(eq(auditLog.entityId, entityId), eq(auditLog.action, action))),
    testDb.db,
  );
  return rows.length;
}

async function estimateRow(tenant: Tenant, estimateId: string): Promise<typeof estimate.$inferSelect> {
  const [row] = await withCompany(
    tenant.companyId,
    (tx) => tx.select().from(estimate).where(eq(estimate.id, estimateId)),
    testDb.db,
  );
  return row!;
}

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

// --- T053 / T061: the estimate's own mode -------------------------------------------

describe("cost_plus is refused while any line carries a markup, and the refusal names them", () => {
  let tenant: Tenant;
  beforeAll(async () => {
    tenant = await makeTenant("mode-estimate-co");
  });

  it("names every offending line, and not the clean one", async () => {
    const estimateId = await makeEstimate(tenant, [
      { description: "Tear-off labor", markupBps: 2000 },
      { description: "Dumpster", markupBps: 0 },
      { description: "Ridge cap", markupBps: 1500 },
    ]);

    const error = await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(EstimateDomainError);
    const failure = error as EstimateDomainError;
    expect(failure.code).toBe("markup_conflict");
    // The lines, by position and description, with the markup each carries —
    // everything an estimator needs to go and clear them.
    expect(failure.message).toContain('line 1 "Tear-off labor" (20.00%)');
    expect(failure.message).toContain('line 3 "Ridge cap" (15.00%)');
    // And NOT the line that is already at zero: a refusal that names innocent
    // rows is a refusal nobody reads twice.
    expect(failure.message).not.toContain("Dumpster");
    expect(failure.message).toContain("2 line(s)");
  });

  it("leaves the mode, and the markups, exactly where they were", async () => {
    // It refuses; it does not "help" by zeroing numbers a human typed.
    const estimateId = await makeEstimate(tenant, [{ description: "Marked up", markupBps: 2000 }]);
    await expect(setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db)).rejects.toThrow();

    expect((await estimateRow(tenant, estimateId)).pricingMode).toBe("line_markup");
    const lines = await withCompany(
      tenant.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
      testDb.db,
    );
    expect(lines.map((line) => line.markupBps)).toEqual([2000]);
    expect(await auditRowsFor(tenant, estimateId, "pricing_mode_changed")).toBe(0);
  });

  it("ignores a REJECTED line's markup — a deleted line's margin is nobody's margin", async () => {
    const estimateId = await makeEstimate(tenant, [
      { description: "Live line", markupBps: 0 },
      { description: "Deleted upsell", markupBps: 5000 },
    ]);
    const lines = await withCompany(
      tenant.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
      testDb.db,
    );
    const doomed = lines.find((line) => line.description === "Deleted upsell")!;
    await withCompany(
      tenant.companyId,
      (tx) => tx.update(estimateLine).set({ reviewState: "rejected" }).where(eq(estimateLine.id, doomed.id)),
      testDb.db,
    );

    await expect(
      setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db),
    ).resolves.toMatchObject({ changed: true });
  });

  it("accepts the switch when every markup is zero, and audits it once", async () => {
    const estimateId = await makeEstimate(tenant, [
      { description: "Labor", markupBps: 0 },
      { description: "Material", markupBps: 0 },
    ]);
    expect(await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db)).toMatchObject({
      changed: true,
    });
    expect(await auditRowsFor(tenant, estimateId, "pricing_mode_changed")).toBe(1);

    // Setting the same mode again writes nothing — the no-op-write rule this
    // codebase has paid for four times.
    expect(await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db)).toMatchObject({
      changed: false,
    });
    expect(await auditRowsFor(tenant, estimateId, "pricing_mode_changed")).toBe(1);
  });

  it("refuses the way BACK to per-line pricing while overhead or profit is set", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db);
    await setEstimatePricing(
      tenant.session,
      { estimateId, patch: { overheadMethod: "percent_of_cost", overheadBps: 1000 } },
      testDb.db,
    );

    const error = await setPricingMode(tenant.session, { estimateId, pricingMode: "line_markup" }, testDb.db).then(
      () => null,
      (err: unknown) => err,
    );
    expect((error as EstimateDomainError).code).toBe("markup_conflict");
    expect((error as EstimateDomainError).message).toContain("1000 bps");

    // Clear the overhead deliberately and the switch is allowed.
    await setEstimatePricing(
      tenant.session,
      { estimateId, patch: { overheadMethod: "none", overheadBps: 0 } },
      testDb.db,
    );
    await expect(
      setPricingMode(tenant.session, { estimateId, pricingMode: "line_markup" }, testDb.db),
    ).resolves.toMatchObject({ changed: true });
  });

  it("refuses the switch on an APPROVED estimate — changing the mode reprices the document", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await approve(tenant.session, estimateId, testDb.db);
    await expect(
      setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db),
    ).rejects.toMatchObject({ code: "locked" });
  });

  it("requires the owner/office role", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await expect(
      setPricingMode(tenant.salesSession, { estimateId, pricingMode: "cost_plus" }, testDb.db),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("a cost_plus estimate refuses a line markup from either writer", () => {
  let tenant: Tenant;
  beforeAll(async () => {
    tenant = await makeTenant("mode-line-writers-co");
  });

  it("addLine refuses, naming the markup and what to do about it", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db);

    const error = await addLine(
      tenant.session,
      {
        estimateId,
        line: {
          description: "Sneaky markup",
          quantity: 1,
          unit: "ea",
          unitCostCents: 10_000,
          markupBps: 2000,
          source: "manual",
        },
      },
      testDb.db,
    ).then(
      () => null,
      (err: unknown) => err,
    );
    expect((error as EstimateDomainError).code).toBe("markup_conflict");
    expect((error as EstimateDomainError).message).toContain("20.00%");

    // A zero-markup line is still perfectly addable.
    await expect(
      addLine(
        tenant.session,
        {
          estimateId,
          line: { description: "Fine", quantity: 1, unit: "ea", unitCostCents: 10_000, markupBps: 0, source: "manual" },
        },
        testDb.db,
      ),
    ).resolves.toBeDefined();
  });

  it("updateLine refuses a markup that MOVES, and is untroubled by one that does not", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db);
    const [line] = await withCompany(
      tenant.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
      testDb.db,
    );

    await expect(
      updateLine(tenant.session, { estimateLineId: line!.id, patch: { markupBps: 1000 } }, testDb.db),
    ).rejects.toMatchObject({ code: "markup_conflict" });

    // The builder's form posts every field on every Save. Re-posting the
    // line's own existing zero must not turn pressing Save into a refusal.
    await expect(
      updateLine(
        tenant.session,
        { estimateLineId: line!.id, patch: { markupBps: 0, description: "Labor, renamed" } },
        testDb.db,
      ),
    ).resolves.toBeDefined();
  });
});

describe("a line_markup estimate refuses estimate-level overhead and profit", () => {
  let tenant: Tenant;
  beforeAll(async () => {
    tenant = await makeTenant("mode-rates-co");
  });

  it("refuses, and says which mode the setting belongs to", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 2000 }]);
    const error = await setEstimatePricing(
      tenant.session,
      { estimateId, patch: { overheadMethod: "per_labor_hour", overheadRateCentsPerHour: 9500 } },
      testDb.db,
    ).then(
      () => null,
      (err: unknown) => err,
    );
    expect((error as EstimateDomainError).code).toBe("markup_conflict");
    expect((error as EstimateDomainError).message).toContain("cost-plus");
  });

  it("refuses a CONTINGENCY on its own, with no overhead and no profit beside it", async () => {
    // M2/RM18: `isNeutralOverheadAndProfit` checks five fields and the case
    // above drives it with an overhead method and a rate, so dropping
    // `contingencyBps === 0` from the guard survived the whole domain suite.
    // Contingency is money — step 14 takes it on the direct cost — and under
    // `line_markup` step 18 discards it silently, which is precisely the trap
    // this refusal exists to make unreachable.
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 2000 }]);

    await expect(
      setEstimatePricing(tenant.session, { estimateId, patch: { contingencyBps: 1000 } }, testDb.db),
    ).rejects.toMatchObject({ code: "markup_conflict" });
  });

  it("allows the TAX BASIS under either mode — it narrows what is taxed, it does not recover margin", async () => {
    // FR-022 is not part of FR-021's exclusion: a contractor in a
    // materials-only state needs the basis whatever their pricing mode is.
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 2000 }]);
    expect(
      await setEstimatePricing(tenant.session, { estimateId, patch: { taxBasis: "material_only" } }, testDb.db),
    ).toMatchObject({ changed: true });
  });

  it("accepts overhead and profit once the estimate is cost_plus, and applies them", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0, unitCostCents: 10_000 }]);
    await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db);
    await setEstimatePricing(
      tenant.session,
      {
        estimateId,
        patch: { overheadMethod: "percent_of_cost", overheadBps: 1000, profitMethod: "margin", profitBps: 2000 },
      },
      testDb.db,
    );

    // Hand-derived: one line, 10 x 10000 = 100000 direct. No contingency.
    // Overhead 10% of 100000 = 10000. Burdened 110000. Margin 20%:
    // round_half_up(110000 x 2000 / 8000) = 27500. Subtotal 137500.
    const totals = await recomputeEstimateTotals(tenant.session, estimateId, testDb.db);
    expect(totals.overheadCents).toBe(10_000);
    expect(totals.burdenedCostCents).toBe(110_000);
    expect(totals.profitCents).toBe(27_500);
    expect(totals.subtotalCents).toBe(137_500);
    expect(totals.linePriceCents).toEqual([137_500]);
    // The PROFIT against the subtotal is exactly the 20% that was asked for —
    // the property a margin implementation satisfies and a markup one cannot.
    expect(Math.round((totals.profitCents * 10_000) / totals.subtotalCents)).toBe(2000);
    // The reported `marginBps` is 27.27%, and deliberately not 20%: step 22
    // defines gross profit as `subtotal - DIRECT cost`, so it carries the
    // overhead recovery too. Asserted rather than omitted, because "the
    // margin field should equal the margin setting" is the wrong intuition
    // and the next reader will have it.
    expect(totals.marginBps).toBe(2727);
  });

  it("refuses a profit MARGIN of 100% or more, which has no price at all", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db);
    await expect(
      setEstimatePricing(tenant.session, { estimateId, patch: { profitMethod: "margin", profitBps: 10_000 } }, testDb.db),
    ).rejects.toMatchObject({ code: "invalid_components" });
    // The same figure as a MARKUP is ordinary and is accepted.
    await expect(
      setEstimatePricing(tenant.session, { estimateId, patch: { profitMethod: "markup", profitBps: 12_000 } }, testDb.db),
    ).resolves.toMatchObject({ changed: true });
  });

  it("writes nothing when the patch changes nothing", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    expect(
      await setEstimatePricing(tenant.session, { estimateId, patch: { taxBasis: "full_subtotal" } }, testDb.db),
    ).toMatchObject({ changed: false });
    expect(await auditRowsFor(tenant, estimateId, "pricing_changed")).toBe(0);
  });

  it("requires the owner/office role", async () => {
    const estimateId = await makeEstimate(tenant, [{ description: "Labor", markupBps: 0 }]);
    await expect(
      setEstimatePricing(tenant.salesSession, { estimateId, patch: { taxBasis: "none" } }, testDb.db),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

// --- T067c: the company switch, and the snapshot underneath it -----------------------

describe("switching the company to estimate-level pricing is refused, naming the estimates (FR-021a)", () => {
  let tenant: Tenant;
  let blockerId: string;
  let legacyId: string;

  beforeAll(async () => {
    // ITS OWN TENANT AND ITS OWN FIXTURE, arranged entirely here so no case
    // below depends on another having run first.
    tenant = await makeTenant("mode-company-refusal-co");
    legacyId = await makeEstimate(tenant, [{ description: "Legacy line", markupBps: 3000 }]);
    blockerId = await makeEstimate(tenant, [
      { description: "Marked up", markupBps: 2500 },
      { description: "Also marked up", markupBps: 1000 },
    ]);
  });

  it("names every open estimate that carries per-line markup, with how many lines each", async () => {
    const error = await setCompanyPricingMode(tenant.session, "cost_plus", testDb.db).then(
      () => null,
      (err: unknown) => err,
    );
    expect((error as EstimateDomainError).code).toBe("markup_conflict");
    const message = (error as EstimateDomainError).message;
    expect(message).toContain(blockerId);
    expect(message).toContain("2 line(s)");
    expect(message).toContain(legacyId);
    expect(message).toContain("1 line(s)");
  });

  it("leaves the company default, and every markup, exactly where they were", async () => {
    await expect(setCompanyPricingMode(tenant.session, "cost_plus", testDb.db)).rejects.toThrow();
    const [row] = await withoutTenant(
      (tx) => tx.select({ pricingMode: company.pricingMode }).from(company).where(eq(company.id, tenant.companyId)),
      testDb.db,
    );
    expect(row!.pricingMode).toBe("line_markup");
    expect(await auditRowsFor(tenant, tenant.companyId, "pricing_mode_changed")).toBe(0);
  });

  it("requires the owner/office role", async () => {
    await expect(setCompanyPricingMode(tenant.salesSession, "line_markup", testDb.db)).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("once the switch is allowed, it reaches new estimates and NOT existing ones (FR-021a)", () => {
  let tenant: Tenant;
  let legacyId: string;

  beforeAll(async () => {
    tenant = await makeTenant("mode-company-switch-co");
    // An APPROVED estimate that keeps a 30% per-line markup. It is locked, it
    // keeps its own snapshotted mode forever, and it must therefore not stand
    // in the way of the company changing its default — otherwise a company
    // with any history at all could never change this setting.
    legacyId = await makeEstimate(tenant, [{ description: "Legacy line", markupBps: 3000 }]);
    await approve(tenant.session, legacyId, testDb.db);
    await setCompanyPricingMode(tenant.session, "cost_plus", testDb.db);
  });

  it("an approved estimate's markup does not block the switch, and the switch is audited once and is idempotent", async () => {
    expect(await auditRowsFor(tenant, tenant.companyId, "pricing_mode_changed")).toBe(1);
    expect(await setCompanyPricingMode(tenant.session, "cost_plus", testDb.db)).toMatchObject({ changed: false });
    expect(await auditRowsFor(tenant, tenant.companyId, "pricing_mode_changed")).toBe(1);
  });

  it("does not touch the estimates that already exist — and their totals do not move", async () => {
    // THE WHOLE OF FR-021a's second sentence, and the reason the mode is a
    // snapshot rather than a lookup: this estimate is APPROVED, its lines
    // carry a 30% markup, and the company has just switched to cost-plus. If
    // the mode were read from `company` at compute time, its subtotal would
    // have silently dropped to bare cost the moment somebody visited
    // Settings — a repricing of signed-off work with no audit row anywhere.
    const row = await estimateRow(tenant, legacyId);
    expect(row.pricingMode).toBe("line_markup");
    expect(row.overheadMethod).toBe("none");
    expect(row.profitBps).toBe(0);

    // 10 x 10000 = 100000 direct at 30% markup = 130000, exactly as it
    // priced before the switch.
    const totals = await recomputeEstimateTotals(tenant.session, legacyId, testDb.db);
    expect(totals.totalCostCents).toBe(100_000);
    expect(totals.subtotalCents).toBe(130_000);
    expect(totals.overheadCents).toBe(0);
    expect(totals.profitCents).toBe(0);
  });

  it("seeds a NEW estimate with the company's current defaults", async () => {
    const { id } = await createEstimate(tenant.session, { propertyId: tenant.propertyId, jobType: "replacement" }, testDb.db);
    expect((await estimateRow(tenant, id)).pricingMode).toBe("cost_plus");
  });

  it("a revision carries the estimate's OWN rates across, which the company does not have", async () => {
    // The case that most looks like a creation and is not: a revision is what
    // a contractor makes after a walkthrough, and re-reading the company's
    // settings there would silently reprice the whole job because somebody
    // visited Settings in between. The company's overhead is 0 bps; this
    // estimate's is 700, so a revision carrying 700 can only have come from
    // the estimate.
    const { id } = await createEstimate(tenant.session, { propertyId: tenant.propertyId, jobType: "replacement" }, testDb.db);
    await setEstimatePricing(
      tenant.session,
      { estimateId: id, patch: { overheadMethod: "percent_of_cost", overheadBps: 700, contingencyBps: 300 } },
      testDb.db,
    );
    await addLine(
      tenant.session,
      {
        estimateId: id,
        line: { description: "Labor", quantity: 1, unit: "ea", unitCostCents: 1000, markupBps: 0, source: "manual" },
      },
      testDb.db,
    );
    await approve(tenant.session, id, testDb.db);
    const { id: revisionId } = await newRevision(tenant.session, id, testDb.db);

    const row = await estimateRow(tenant, revisionId);
    expect({
      pricingMode: row.pricingMode,
      overheadMethod: row.overheadMethod,
      overheadBps: row.overheadBps,
      contingencyBps: row.contingencyBps,
    }).toEqual({
      pricingMode: "cost_plus",
      overheadMethod: "percent_of_cost",
      overheadBps: 700,
      contingencyBps: 300,
    });
  });

  it("a revision of a line_markup estimate stays line_markup while the company is cost_plus", async () => {
    // The mirror of the case above, on the field that FR-021a actually names.
    const row = await estimateRow(tenant, legacyId);
    expect(row.pricingMode).toBe("line_markup");
    const { id: revisionId } = await newRevision(tenant.session, legacyId, testDb.db);
    expect((await estimateRow(tenant, revisionId)).pricingMode).toBe("line_markup");
  });
});

/**
 * FR-021 ON THE PATHS NOBODY TYPES A NUMBER INTO (review M1).
 *
 * `assertMarkupAllowed` guarded two of the writers of `estimate_line.
 * markup_bps`. "Insert assembly" wrote `price_book_item.default_markup_bps`
 * straight onto the row, so on one cost-plus estimate `addLine` refused a 35%
 * markup and `insertAssembly` wrote one — and the seed company's default IS
 * 3500 bps, so this was the ordinary path through the demo tenant rather than
 * a corner.
 *
 * Both directions are asserted, because a guard that simply zeroes everything
 * would satisfy the first half and quietly destroy the catalog's own figure
 * on every ordinary estimate.
 */
describe("a catalog markup follows the estimate's mode (insertAssembly)", () => {
  let tenant: Tenant;
  let assemblyId: string;
  let measurementReportId: string;

  beforeAll(async () => {
    tenant = await makeTenant("mode-assembly-co");
    const fixture = await withCompany(
      tenant.companyId,
      async (tx) => {
        const [report] = await tx
          .insert(measurementReport)
          .values({
            companyId: tenant.companyId,
            propertyId: tenant.propertyId,
            provenance: "manual",
            status: "complete",
            squares: 20,
            enteredBy: tenant.session.userId,
          })
          .returning({ id: measurementReport.id });
        const [item] = await tx
          .insert(priceBookItem)
          .values({
            companyId: tenant.companyId,
            kind: "material",
            name: "Marked-up Bundle",
            unit: "bundle",
            unitCostCents: 3500,
            ...costComponentsForKind("material", 3500),
            // The seed company's own figure, which is what makes this the
            // ordinary path rather than a corner (src/db/seed.ts).
            defaultMarkupBps: 3500,
            origin: "manual",
          })
          .returning({ id: priceBookItem.id });
        const [asm] = await tx
          .insert(assembly)
          .values({ companyId: tenant.companyId, name: "Marked-up assembly", jobType: "replacement" })
          .returning({ id: assembly.id });
        await tx
          .insert(assemblyItem)
          .values({ companyId: tenant.companyId, assemblyId: asm!.id, priceBookItemId: item!.id, quantityFormula: "squares", position: 1 });
        return { reportId: report!.id, assemblyId: asm!.id };
      },
      testDb.db,
    );
    assemblyId = fixture.assemblyId;
    measurementReportId = fixture.reportId;
  });

  async function estimateWithMeasurement(): Promise<string> {
    const { id } = await createEstimate(
      tenant.session,
      { propertyId: tenant.propertyId, jobType: "replacement", measurementReportId },
      testDb.db,
    );
    return id;
  }

  it("writes the catalog's markup on a line_markup estimate", async () => {
    const estimateId = await estimateWithMeasurement();
    await insertAssembly(tenant.session, { estimateId, assemblyId }, testDb.db);

    const lines = await withCompany(
      tenant.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
      testDb.db,
    );
    expect(lines.map((line) => line.markupBps)).toEqual([3500]);
  });

  it("writes NONE of it on a cost_plus estimate, where addLine refuses the same number", async () => {
    const estimateId = await estimateWithMeasurement();
    await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db);

    // The refusal this path used to walk around, in the same test, on the
    // same estimate.
    await expect(
      addLine(
        tenant.session,
        { estimateId, line: { description: "Typed", quantity: 1, unit: "ea", unitCostCents: 3500, markupBps: 3500, source: "manual" } },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "markup_conflict" });

    await insertAssembly(tenant.session, { estimateId, assemblyId }, testDb.db);

    const lines = await withCompany(
      tenant.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
      testDb.db,
    );
    expect(lines.map((line) => line.markupBps)).toEqual([0]);
    // The cost is untouched: this zeroes a margin, not a price.
    expect(lines[0]!.unitCostCents).toBe(3500);
    // ...and the estimate is one `setPricingMode('cost_plus')` would still
    // accept, which is the invariant the stored 3500 broke.
    expect(await setPricingMode(tenant.session, { estimateId, pricingMode: "cost_plus" }, testDb.db)).toMatchObject({
      changed: false,
    });
  });
});

/**
 * ALL EIGHT COLUMNS, IN BOTH DIRECTIONS (review H3 / RM16).
 *
 * `pricingColumnsFrom` is the one copy from `company` to a new estimate and
 * from an estimate to its revision, and its docstring says a site that copies
 * seven "leaves the eighth at its column default, which is a silently
 * DIFFERENT price rather than an error". Nothing asserted that: hardcoding
 * `taxBasis: "full_subtotal"` there compiles and priced 145 tests green,
 * while FR-022's `material_only` basis went quietly dead down every path.
 *
 * The fixture is non-neutral in EVERY field on purpose — a copy that
 * substitutes a default lands on a different value rather than the same one.
 */
describe("every pricing column survives company -> estimate -> revision", () => {
  const PRICING = {
    pricingMode: "cost_plus",
    overheadMethod: "per_labor_hour",
    overheadRateCentsPerHour: 9550,
    overheadBps: 1337,
    profitMethod: "margin",
    profitBps: 1500,
    contingencyBps: 500,
    taxBasis: "material_only",
  } as const;

  let tenant: Tenant;
  beforeAll(async () => {
    tenant = await makeTenant("mode-snapshot-co");
    await withoutTenant((tx) => tx.update(company).set(PRICING).where(eq(company.id, tenant.companyId)), testDb.db);
  });

  function pricingOf(row: typeof estimate.$inferSelect): Record<string, unknown> {
    return {
      pricingMode: row.pricingMode,
      overheadMethod: row.overheadMethod,
      overheadRateCentsPerHour: row.overheadRateCentsPerHour,
      overheadBps: row.overheadBps,
      profitMethod: row.profitMethod,
      profitBps: row.profitBps,
      contingencyBps: row.contingencyBps,
      taxBasis: row.taxBasis,
    };
  }

  it("a new estimate carries the company's eight, field for field", async () => {
    const { id } = await createEstimate(tenant.session, { propertyId: tenant.propertyId, jobType: "replacement" }, testDb.db);
    expect(pricingOf(await estimateRow(tenant, id))).toEqual(PRICING);
  });

  it("a revision carries the ESTIMATE's eight, field for field — including the ones the company no longer has", async () => {
    const { id } = await createEstimate(tenant.session, { propertyId: tenant.propertyId, jobType: "replacement" }, testDb.db);
    await setEstimatePricing(
      tenant.session,
      { estimateId: id, patch: { overheadMethod: "percent_of_cost", overheadBps: 700, contingencyBps: 300, taxBasis: "none" } },
      testDb.db,
    );
    await addLine(
      tenant.session,
      { estimateId: id, line: { description: "Labor", quantity: 1, unit: "ea", unitCostCents: 1000, markupBps: 0, source: "manual" } },
      testDb.db,
    );
    await approve(tenant.session, id, testDb.db);
    const { id: revisionId } = await newRevision(tenant.session, id, testDb.db);

    // The company still says per_labor_hour/9550/1337/material_only; this
    // estimate says otherwise, and the revision is the estimate's.
    expect(pricingOf(await estimateRow(tenant, revisionId))).toEqual({
      ...PRICING,
      overheadMethod: "percent_of_cost",
      overheadBps: 700,
      contingencyBps: 300,
      taxBasis: "none",
    });
  });
});
