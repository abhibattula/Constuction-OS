/**
 * estimate domain module (T036 binding decision 6), on real Postgres
 * (pglite, zero env vars): create/line CRUD/assembly insert/revision
 * clone/approve lock, plus the sales-vs-owner visibility scope.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  addLine,
  approve,
  createEstimate,
  deleteLine,
  EstimateDomainError,
  getWithLines,
  insertAssembly,
  listEstimates,
  newRevision,
  updateLine,
} from "./index";

let testDb: TestDb;
let ownerSession: Session;
let salesSession: Session;
let propertyId: string;
let measurementReportId: string;
let assemblyId: string;
let noFormulaMatchAssemblyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Mike Roofing", slug: "mike-roofing-estimate", taxRateBps: 825 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@mike-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@mike-roofing.test", name: "Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Estimate Test Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Estimate Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [mr] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          squares: 20,
          ridgeFt: 40,
          hipFt: 0,
          valleyFt: 0,
          eaveFt: 120,
          rakeFt: 30,
          penetrationsCount: 3,
          wasteSuggestedBps: 1000,
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });

      const [shingle] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "material",
          name: "Test Shingle Bundle",
          unit: "bundle",
          unitCostCents: 3500,
          defaultMarkupBps: 3000,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });
      const [labor] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "labor",
          name: "Test Install Labor",
          unit: "sq",
          unitCostCents: 7500,
          defaultMarkupBps: 2000,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });

      const [asm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Test Replacement Assembly", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values([
        { companyId, assemblyId: asm!.id, priceBookItemId: shingle!.id, quantityFormula: "ceil(squares * 3)" },
        { companyId, assemblyId: asm!.id, priceBookItemId: labor!.id, quantityFormula: "squares" },
      ]);

      const [badAsm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Bad Formula Assembly", jobType: "repair" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({
        companyId,
        assemblyId: badAsm!.id,
        priceBookItemId: shingle!.id,
        quantityFormula: "unknown_identifier_xyz",
      });

      return { ownerId: owner!.id, salesId: sales!.id, propertyId: prop!.id, measurementReportId: mr!.id, assemblyId: asm!.id, badAsmId: badAsm!.id };
    },
    testDb.db,
  );

  ownerSession = { userId: setup.ownerId, companyId, role: "owner_office" };
  salesSession = { userId: setup.salesId, companyId, role: "sales" };
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
  assemblyId = setup.assemblyId;
  noFormulaMatchAssemblyId = setup.badAsmId;
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("createEstimate", () => {
  it("copies company.tax_rate_bps and defaults status to draft/revision 1", async () => {
    const { id } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const result = await getWithLines(ownerSession, id, testDb.db);
    expect(result?.estimate.status).toBe("draft");
    expect(result?.estimate.revision).toBe(1);
    expect(result?.estimate.taxRateBps).toBe(825);
    expect(result?.estimate.createdBy).toBe(ownerSession.userId);
  });

  it("defaults tax_rate_bps to 0 when the company has none configured", async () => {
    const noTaxCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "No Tax Co", slug: "no-tax-co" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const setup = await withCompany(
      noTaxCompanyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId: noTaxCompanyId, email: "owner@no-tax-co.test", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId: noTaxCompanyId, primaryName: "No Tax Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId: noTaxCompanyId, customerId: cust!.id, addressLine1: "2 No Tax Ln", city: "Testville", state: "TX", zip: "78700" })
          .returning({ id: property.id });
        return { ownerId: owner!.id, propertyId: prop!.id };
      },
      testDb.db,
    );
    const noTaxSession: Session = { userId: setup.ownerId, companyId: noTaxCompanyId, role: "owner_office" };
    const { id } = await createEstimate(noTaxSession, { propertyId: setup.propertyId, jobType: "repair" }, testDb.db);
    const result = await getWithLines(noTaxSession, id, testDb.db);
    expect(result?.estimate.taxRateBps).toBe(0);
  });
});

describe("line CRUD", () => {
  it("adds, updates, and deletes lines, recomputing totals each time", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);

    const added = await addLine(
      ownerSession,
      { estimateId, line: { description: "Tear-off", quantity: 20, unit: "sq", unitCostCents: 6000, markupBps: 2000, source: "manual" } },
      testDb.db,
    );
    expect(added.totals.subtotalCents).toBe(144000); // 20*6000*1.2

    const updated = await updateLine(
      ownerSession,
      { estimateLineId: added.lineId, patch: { quantity: 10 } },
      testDb.db,
    );
    expect(updated.totals.subtotalCents).toBe(72000); // 10*6000*1.2

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(withLines?.lines).toHaveLength(1);
    expect(withLines?.lines[0]?.updatedBy).toBe(ownerSession.userId);
    expect(withLines?.lines[0]?.costCents).toBe(60000);

    const deleted = await deleteLine(ownerSession, { estimateLineId: added.lineId }, testDb.db);
    expect(deleted.totals.subtotalCents).toBe(0);
    expect(deleted.totals.lineCount).toBe(0);
  });

  it("assigns increasing position values across successive adds", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await addLine(ownerSession, { estimateId, line: { description: "A", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } }, testDb.db);
    await addLine(ownerSession, { estimateId, line: { description: "B", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } }, testDb.db);
    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    const positions = result!.lines.map((l) => l.position);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(new Set(positions).size).toBe(2);
  });

  it("an all-undefined patch is a no-op (no audit row, unchanged updatedBy)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const added = await addLine(
      ownerSession,
      { estimateId, line: { description: "Solo", quantity: 1, unit: "ea", unitCostCents: 500, source: "manual" } },
      testDb.db,
    );
    await updateLine(salesSession, { estimateLineId: added.lineId, patch: {} }, testDb.db);
    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.lines[0]?.updatedBy).toBe(ownerSession.userId); // not clobbered by salesSession's no-op call

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, added.lineId)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(0);
  });
});

describe("approve / lock / newRevision", () => {
  it("approve() locks line editing; addLine/updateLine/deleteLine/insertAssembly all reject with code 'locked'", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    const added = await addLine(
      ownerSession,
      { estimateId, line: { description: "Locked Line", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
      testDb.db,
    );

    await approve(ownerSession, estimateId, testDb.db);

    await expect(
      addLine(ownerSession, { estimateId, line: { description: "Too Late", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } }, testDb.db),
    ).rejects.toMatchObject({ code: "locked" });
    await expect(
      updateLine(ownerSession, { estimateLineId: added.lineId, patch: { quantity: 2 } }, testDb.db),
    ).rejects.toMatchObject({ code: "locked" });
    await expect(deleteLine(ownerSession, { estimateLineId: added.lineId }, testDb.db)).rejects.toMatchObject({
      code: "locked",
    });
    await expect(insertAssembly(ownerSession, { estimateId, assemblyId }, testDb.db)).rejects.toMatchObject({
      code: "locked",
    });
  });

  it("approve() rejects a sales user who did not create the estimate", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await expect(approve(salesSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("approve() allows the creator even as a sales user", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    await approve(salesSession, estimateId, testDb.db);
    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.estimate.status).toBe("approved");
  });

  it("approve() rejects an already-approved estimate", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await approve(ownerSession, estimateId, testDb.db);
    await expect(approve(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "already_approved" });
  });

  it("newRevision clones lines into a new draft estimate with revision + 1, editable again", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await addLine(
      ownerSession,
      { estimateId, line: { description: "Rev 1 Line", quantity: 5, unit: "sq", unitCostCents: 1000, markupBps: 1000, source: "manual" } },
      testDb.db,
    );
    await approve(ownerSession, estimateId, testDb.db);

    const { id: revisionId } = await newRevision(ownerSession, estimateId, testDb.db);
    const revisionResult = await getWithLines(ownerSession, revisionId, testDb.db);
    expect(revisionResult?.estimate.revision).toBe(2);
    expect(revisionResult?.estimate.status).toBe("draft");
    expect(revisionResult?.lines).toHaveLength(1);
    expect(revisionResult?.lines[0]?.description).toBe("Rev 1 Line");

    // Editable again: no "locked" rejection.
    await addLine(
      ownerSession,
      { estimateId: revisionId, line: { description: "Rev 2 addition", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
      testDb.db,
    );
    const afterAdd = await getWithLines(ownerSession, revisionId, testDb.db);
    expect(afterAdd?.lines).toHaveLength(2);

    // Original estimate is untouched by the new revision's edits.
    const original = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(original?.lines).toHaveLength(1);
  });
});

describe("insertAssembly", () => {
  it("blocks with 'no_measurement_linked' when the estimate has no measurement", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await expect(insertAssembly(ownerSession, { estimateId, assemblyId }, testDb.db)).rejects.toMatchObject({
      code: "no_measurement_linked",
    });
  });

  it("evaluates formulas against the linked measurement and appends lines with source assembly:<id>", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    const result = await insertAssembly(ownerSession, { estimateId, assemblyId }, testDb.db);
    expect(result.insertedLineIds).toHaveLength(2);

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    const shingleLine = withLines?.lines.find((l) => l.description === "Test Shingle Bundle");
    const laborLine = withLines?.lines.find((l) => l.description === "Test Install Labor");
    expect(shingleLine?.quantity).toBe(60); // ceil(20 squares * 3)
    expect(laborLine?.quantity).toBe(20); // squares
    expect(shingleLine?.source).toBe(`assembly:${assemblyId}`);
    expect(shingleLine?.reviewState).toBe("accepted");
    expect(shingleLine?.confidence).toBeNull();
  });

  it("surfaces a FormulaError as EstimateDomainError('invalid_formula') and commits nothing (transactional)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await expect(
      insertAssembly(ownerSession, { estimateId, assemblyId: noFormulaMatchAssemblyId }, testDb.db),
    ).rejects.toBeInstanceOf(EstimateDomainError);
    await expect(
      insertAssembly(ownerSession, { estimateId, assemblyId: noFormulaMatchAssemblyId }, testDb.db),
    ).rejects.toMatchObject({ code: "invalid_formula" });

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(withLines?.lines).toHaveLength(0); // nothing partially committed
  });
});

describe("listEstimates visibility scope (FR-021)", () => {
  it("a sales user sees only estimates they created; owner sees all", async () => {
    const ownerEstimate = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const salesEstimate = await createEstimate(salesSession, { propertyId, jobType: "repair" }, testDb.db);

    const salesView = await listEstimates(salesSession, testDb.db);
    expect(salesView.some((e) => e.id === salesEstimate.id)).toBe(true);
    expect(salesView.some((e) => e.id === ownerEstimate.id)).toBe(false);

    const ownerView = await listEstimates(ownerSession, testDb.db);
    expect(ownerView.some((e) => e.id === salesEstimate.id)).toBe(true);
    expect(ownerView.some((e) => e.id === ownerEstimate.id)).toBe(true);
  });
});
