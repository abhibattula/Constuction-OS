/**
 * Demo seed fixtures (T022; extended by T028/T031 — Group F), on real
 * Postgres (pglite, zero env vars): `seedInto` creates the documented
 * fixture set on a first run and is idempotent — a second run against the
 * same database inserts nothing more (identical row counts).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "./schema/company";
import { conversation, message } from "./schema/messaging";
import { customer } from "./schema/customer";
import { estimate, estimateLine } from "./schema/estimate";
import { lead } from "./schema/lead";
import { measurementReport } from "./schema/measurement";
import { assembly, assemblyItem, priceBookItem } from "./schema/pricebook";
import { property } from "./schema/property";
import { proposal, proposalOption } from "./schema/proposal";
import { appUser } from "./schema/user";
import { seedInto } from "./seed";
import { createTestDb, type TestDb } from "@/test/db";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

async function counts(): Promise<Record<string, number>> {
  const [
    companyRows,
    userRows,
    customerRows,
    propertyRows,
    leadRows,
    conversationRows,
    messageRows,
    priceBookItemRows,
    assemblyRows,
    assemblyItemRows,
    measurementReportRows,
    estimateRows,
    estimateLineRows,
    proposalRows,
    proposalOptionRows,
  ] = await Promise.all([
    testDb.db.select({ id: company.id }).from(company),
    testDb.db.select({ id: appUser.id }).from(appUser),
    testDb.db.select({ id: customer.id }).from(customer),
    testDb.db.select({ id: property.id }).from(property),
    testDb.db.select({ id: lead.id }).from(lead),
    testDb.db.select({ id: conversation.id }).from(conversation),
    testDb.db.select({ id: message.id }).from(message),
    testDb.db.select({ id: priceBookItem.id }).from(priceBookItem),
    testDb.db.select({ id: assembly.id }).from(assembly),
    testDb.db.select({ id: assemblyItem.id }).from(assemblyItem),
    testDb.db.select({ id: measurementReport.id }).from(measurementReport),
    testDb.db.select({ id: estimate.id }).from(estimate),
    testDb.db.select({ id: estimateLine.id }).from(estimateLine),
    testDb.db.select({ id: proposal.id }).from(proposal),
    testDb.db.select({ id: proposalOption.id }).from(proposalOption),
  ]);
  return {
    company: companyRows.length,
    appUser: userRows.length,
    customer: customerRows.length,
    property: propertyRows.length,
    lead: leadRows.length,
    conversation: conversationRows.length,
    message: messageRows.length,
    priceBookItem: priceBookItemRows.length,
    assembly: assemblyRows.length,
    assemblyItem: assemblyItemRows.length,
    measurementReport: measurementReportRows.length,
    estimate: estimateRows.length,
    estimateLine: estimateLineRows.length,
    proposal: proposalRows.length,
    proposalOption: proposalOptionRows.length,
  };
}

describe("seedInto", () => {
  it("creates the demo-roofing fixtures on the first run", async () => {
    const result = await seedInto(testDb.db);
    expect(result.created).toBe(true);
    expect(result.companyId).toBeTruthy();

    expect(await counts()).toEqual({
      company: 1,
      appUser: 2,
      customer: 2,
      property: 2,
      lead: 2,
      conversation: 1,
      message: 3,
      priceBookItem: 15,
      assembly: 1,
      assemblyItem: 15,
      measurementReport: 1,
      estimate: 1,
      estimateLine: 4,
      proposal: 1,
      proposalOption: 1,
    });
  });

  it("is idempotent: a second run yields identical row counts and reports created:false", async () => {
    const before = await counts();
    const result = await seedInto(testDb.db);
    expect(result.created).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it("sets the documented company settings", async () => {
    const [row] = await testDb.db
      .select({
        depositType: company.depositType,
        depositValue: company.depositValue,
        taxRateBps: company.taxRateBps,
        defaultMarkupBps: company.defaultMarkupBps,
        assignmentRule: company.assignmentRule,
        signVerificationMode: company.signVerificationMode,
        ackMessageTemplate: company.ackMessageTemplate,
      })
      .from(company);
    expect(row).toMatchObject({
      depositType: "percent",
      depositValue: 1000,
      taxRateBps: 825,
      defaultMarkupBps: 3500,
      assignmentRule: "round_robin",
      signVerificationMode: "stub",
    });
    expect(row!.ackMessageTemplate).toContain("{{company_name}}");
  });

  it("configures non-empty company terms_text (UPL guardrail — a demo company must be able to create/send a proposal)", async () => {
    const [row] = await testDb.db.select({ termsText: company.termsText }).from(company);
    expect(row!.termsText?.trim().length).toBeGreaterThan(0);
  });

  it("creates one owner_office and one sales user", async () => {
    const rows = await testDb.db.select({ email: appUser.email, role: appUser.role }).from(appUser);
    expect(rows).toEqual(
      expect.arrayContaining([
        { email: "owner@demo.local", role: "owner_office" },
        { email: "sales@demo.local", role: "sales" },
      ]),
    );
  });

  it("gives each property a manual_pin geocode status with plausible coordinates", async () => {
    const rows = await testDb.db
      .select({ lat: property.lat, lng: property.lng, geocodeStatus: property.geocodeStatus })
      .from(property);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.geocodeStatus).toBe("manual_pin");
      expect(row.lat).not.toBeNull();
      expect(row.lng).not.toBeNull();
    }
  });

  it("creates leads with distinct stage/source combinations", async () => {
    const rows = await testDb.db.select({ stage: lead.stage, source: lead.source }).from(lead);
    expect(rows).toEqual(
      expect.arrayContaining([
        { stage: "new", source: "manual" },
        { stage: "estimating", source: "web_form" },
      ]),
    );
  });

  it("threads a short SMS conversation onto exactly one lead", async () => {
    const messages = await testDb.db.select({ direction: message.direction, status: message.status }).from(message);
    expect(messages).toHaveLength(3);
    expect(messages.some((m) => m.direction === "in")).toBe(true);
    expect(messages.some((m) => m.direction === "out")).toBe(true);
  });

  it("seeds a labeled-baseline price book (~15 items, every one origin:baseline + baselineLabeled:true)", async () => {
    const rows = await testDb.db
      .select({ origin: priceBookItem.origin, baselineLabeled: priceBookItem.baselineLabeled })
      .from(priceBookItem);
    expect(rows).toHaveLength(15);
    for (const row of rows) {
      expect(row.origin).toBe("baseline");
      expect(row.baselineLabeled).toBe(true);
    }
  });

  it("wires the Standard Asphalt Replacement assembly to every price book item via a quantity formula", async () => {
    const [assemblyRow] = await testDb.db
      .select({ id: assembly.id, name: assembly.name, jobType: assembly.jobType })
      .from(assembly);
    expect(assemblyRow).toMatchObject({ name: "Standard Asphalt Replacement", jobType: "replacement" });

    const items = await testDb.db
      .select({ quantityFormula: assemblyItem.quantityFormula })
      .from(assemblyItem);
    expect(items).toHaveLength(15);
    for (const item of items) {
      expect(item.quantityFormula.length).toBeGreaterThan(0);
    }
  });

  it("pairs each assembly item with the RIGHT price book item's formula, not just any formula", async () => {
    // Guards against an item/formula mispairing bug (e.g. an off-by-one in
    // how seed.ts joins the two arrays it builds these rows from) — checks
    // actual (name -> formula) pairs, not just that 15 non-empty formulas
    // exist somewhere in the table.
    const rows = await testDb.db
      .select({ name: priceBookItem.name, quantityFormula: assemblyItem.quantityFormula })
      .from(assemblyItem)
      .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId));
    const formulaByName = new Map(rows.map((r) => [r.name, r.quantityFormula]));

    expect(formulaByName.get("Pipe Boot")).toBe("penetrations_count");
    expect(formulaByName.get("Drip Edge")).toBe("eave_ft + rake_ft");
    expect(formulaByName.get("Ridge Cap Shingles")).toBe("ridge_ft + hip_ft");
    expect(formulaByName.get("Roofing Permit")).toBe("1");
    // T038: the waste term is GONE from here. It used to read
    // `ceil(squares * (1 + waste_bps/10000) * 3)` — the only way to express
    // waste before it had a home on the line — and leaving it while the line
    // also applies waste bills it twice.
    expect(formulaByName.get("Architectural Shingles (bundle)")).toBe("ceil(squares * 3)");
    expect(formulaByName.get("Synthetic Underlayment (roll)")).toBe("ceil(squares / 4)");
  });

  it("seeds one complete, manually-measured measurement report", async () => {
    const [report] = await testDb.db
      .select({
        provenance: measurementReport.provenance,
        status: measurementReport.status,
        squares: measurementReport.squares,
        wasteSuggestedBps: measurementReport.wasteSuggestedBps,
        enteredBy: measurementReport.enteredBy,
      })
      .from(measurementReport);
    expect(report).toMatchObject({ provenance: "manual", status: "complete", squares: 22, wasteSuggestedBps: 1000 });
    expect(report!.enteredBy).toBeTruthy();
  });

  it("seeds one approved estimate, linked to the seeded measurement report, with FR-008-clean lines (group-I-brief.md binding decision 7)", async () => {
    const [estimateRow] = await testDb.db
      .select({ status: estimate.status, jobType: estimate.jobType, measurementReportId: estimate.measurementReportId, propertyId: estimate.propertyId })
      .from(estimate);
    expect(estimateRow).toMatchObject({ status: "approved", jobType: "replacement" });
    expect(estimateRow!.measurementReportId).toBeTruthy();

    const [measurementRow] = await testDb.db.select({ propertyId: measurementReport.propertyId }).from(measurementReport);
    expect(estimateRow!.propertyId).toBe(measurementRow!.propertyId); // estimate and its measurement agree on the property

    const lines = await testDb.db.select({ source: estimateLine.source, reviewState: estimateLine.reviewState }).from(estimateLine);
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(line.source).toBe("manual"); // never 'baseline:...' — FR-008 clean
      expect(line.reviewState).toBe("accepted"); // never 'unreviewed' — FR-008 clean
    }
  });

  it("seeds one draft proposal on that estimate, with a real share token and a priced Good option (FR-016: not sent — approved_by/sent_at are null)", async () => {
    const [proposalRow] = await testDb.db
      .select({ status: proposal.status, version: proposal.version, shareToken: proposal.shareToken, approvedBy: proposal.approvedBy, sentAt: proposal.sentAt, termsSnapshot: proposal.termsSnapshot })
      .from(proposal);
    expect(proposalRow).toMatchObject({ status: "draft", version: 1, approvedBy: null, sentAt: null });
    expect(proposalRow!.shareToken.length).toBeGreaterThanOrEqual(40);
    expect(proposalRow!.termsSnapshot.trim().length).toBeGreaterThan(0);

    // terms_snapshot must match the company's OWN terms_text (a real
    // createProposal call always copies it verbatim at creation time) — a
    // fixture drift here would misrepresent what production actually does.
    const [companyRow] = await testDb.db.select({ termsText: company.termsText }).from(company);
    expect(proposalRow!.termsSnapshot).toBe(companyRow!.termsText);

    const [optionRow] = await testDb.db
      .select({ tier: proposalOption.tier, totalPriceCents: proposalOption.totalPriceCents, includedLineIds: proposalOption.includedLineIds })
      .from(proposalOption);
    expect(optionRow).toMatchObject({ tier: "good" });
    expect(optionRow!.totalPriceCents).toBeGreaterThan(0);
    expect(optionRow!.includedLineIds).toHaveLength(4);
  });
});
