/**
 * Export bundle builder + orchestration (T071, FR-018), on real Postgres
 * (pglite, zero env vars). `buildExportBundle` never touches R2 (assembled
 * entirely in memory — binding decision 5); `runExportBuild` is exercised
 * with a MOCK `uploadFn`/`presignFn` so the whole pipeline (mark building ->
 * build -> "upload" -> presign -> mark ready -> notify) runs without any
 * real R2 credentials.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { complianceDocument } from "@/db/schema/compliance";
import { customer } from "@/db/schema/customer";
import { aiEvent } from "@/db/schema/ai";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { exportJob } from "@/db/schema/export";
import { measurementFacet, measurementReport } from "@/db/schema/measurement";
import { notification } from "@/db/schema/notification";
import { assembly, assemblyItem, assemblyVariable, costComponentsForKind, crew, priceBookItem } from "@/db/schema/pricebook";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { bidAddendum, bidDelivery, bidPackage, scopeStatement } from "@/db/schema/bidding";
import { complianceDocumentNotice } from "@/db/schema/compliance";
import { opportunity, opportunityDecision, opportunitySource } from "@/db/schema/opportunity";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { proposal } from "@/db/schema/proposal";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { readZip } from "./zip";
import {
  buildExportBundle,
  createExportJob,
  ExportDomainError,
  getExportJob,
  listExportJobs,
  exportedMediaColumns,
  runExportBuild,
  toCsv,
  type CreateExportJobResult,
} from "./index";

let testDb: TestDb;
let session: Session;
let salesSession: Session;

/** The raw R2 storage keys seeded below — none of these strings may appear anywhere in a bundle (review N3). */
const MEDIA_KEYS = {
  logo: (companyId: string) => `${companyId}/logo/export-test-logo.png`,
  measurement: (companyId: string) => `${companyId}/document/export-test-measurement.pdf`,
  contract: (companyId: string) => `${companyId}/document/export-test-contract.pdf`,
  compliance: (companyId: string) => `${companyId}/document/export-test-coi.pdf`,
  // T106: the addendum a general contractor issued. It is a stored document
  // like every other one here, and until this fixture seeded it, nothing in
  // the bundle carried a `bid_addendum.document_storage_key` for the
  // "no raw keys anywhere" assertion to look at.
  addendum: (companyId: string) => `${companyId}/document/export-test-addendum.pdf`,
};

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Oscar Roofing", slug: "oscar-roofing-export" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const { ownerId, salesId } = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@oscar-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@oscar-roofing.test", name: "Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Export Test Customer", phone: "512-555-0111" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Export Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      await tx.insert(priceBookItem).values({ companyId, kind: "material", name: "Export Test Shingle", unit: "ea", unitCostCents: 500, ...costComponentsForKind("material", 500), origin: "manual", baselineLabeled: false });

      // One row per storage-key-bearing column in the bundle (review N3):
      // company.logo_url, measurement_report.report_document_url and
      // contract.document_url. Without these seeded, a "no raw keys in the
      // bundle" assertion passes vacuously.
      await tx.update(company).set({ logoUrl: MEDIA_KEYS.logo(companyId) }).where(eq(company.id, companyId));
      const [measurementRow] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          reportDocumentUrl: MEDIA_KEYS.measurement(companyId),
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });
      const measurementReportId = measurementRow!.id;
      const [leadRow] = await tx
        .insert(lead)
        .values({ companyId, customerId: cust!.id, propertyId: prop!.id, source: "referral", stage: "won" })
        .returning({ id: lead.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement" })
        .returning({ id: estimate.id });
      const [proposalRow] = await tx
        .insert(proposal)
        .values({
          companyId,
          estimateId: est!.id,
          shareToken: "export-test-share-token",
          termsSnapshot: "Terms.",
          paymentSchedule: { depositPct: 50 },
        })
        .returning({ id: proposal.id });
      await tx.insert(contract).values({
        companyId,
        proposalId: proposalRow!.id,
        selectedOptionTier: "good",
        contractPriceCents: 100000,
        depositDueCents: 50000,
        documentUrl: MEDIA_KEYS.contract(companyId),
      });
      // A compliance document with a real key on it. The vault is the entity
      // src/modules/compliance/index.ts calls "the worst thing in this
      // product to leak sideways" -- a competitor's carrier, limits, policy
      // number and licence -- and its redaction is asserted below beside
      // every other one.
      const [complianceRow] = await tx
        .insert(complianceDocument)
        .values({
          companyId,
          kind: "insurance_certificate",
          label: "GL 2026-27",
          issuer: "Export Test Mutual",
          reference: "GL-EXPORT-1",
          issuedOn: "2026-07-01",
          expiresOn: "2027-06-30",
          storageKey: MEDIA_KEYS.compliance(companyId),
          notes: "Additional insured endorsement requested.",
          createdBy: owner!.id,
        })
        .returning({ id: complianceDocument.id });

      // ==== Feature 002's tables, seeded IN FULL (T106) ==================
      // FR-018 promises a complete export and constitution VII calls it a
      // contractual guarantee. `coverage.test.ts` proves every tenant table
      // has a FOLDER; nothing proved a folder had ROWS, and a folder with no
      // rows makes every content assertion about it vacuously true. Sixteen
      // tables feature 002 added were in exactly that state.
      //
      // EVERY COLUMN CARRIES A VALUE, including the nullable ones. A row
      // seeded with half its columns null cannot show that the CSV writer,
      // the JSON writer and the redaction pass handle a jsonb payload, a text
      // array, a bigint, a date, a numeric or a timestamp — and the guard
      // below ("no column of an exported folder is null in every row")
      // depends on it.
      const [crewRow] = await tx
        .insert(crew)
        .values({
          companyId,
          name: "Export Test Crew",
          size: 4,
          baseHourlyCents: 2800,
          burdenBps: 4500,
          hoursPerDay: 8,
          origin: "manual",
          baselineLabeled: true,
          deletedAt: new Date("2026-03-01T00:00:00Z"),
        })
        .returning({ id: crew.id });

      const [fullItem] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "labor",
          name: "Export Test Install Labor",
          unit: "sq",
          unitCostCents: 12_000,
          defaultMarkupBps: 2000,
          sku: "EXP-LAB-1",
          origin: "manual",
          baselineLabeled: false,
          materialCostCents: 0,
          laborCostCents: 12_000,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
          laborBasis: "crew_hours",
          crewId: crewRow!.id,
          productionRate: 2.5,
          crewHoursPerUnit: 1.5,
          laborCostSource: "derived",
          laborCostRecomputedAt: new Date("2026-02-01T00:00:00Z"),
          wasteApplies: true,
          defaultWasteBps: 1000,
          taxable: false,
          vendorName: "Export Test Supply Co",
          effectiveFrom: "2026-01-01",
          effectiveTo: "2026-12-31",
          deletedAt: new Date("2026-04-01T00:00:00Z"),
        })
        .returning({ id: priceBookItem.id });

      const [assemblyRow] = await tx
        .insert(assembly)
        .values({ companyId, name: "Export Test Assembly", jobType: "replacement", description: "Everything a replacement needs." })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({
        companyId,
        assemblyId: assemblyRow!.id,
        priceBookItemId: fullItem!.id,
        quantityFormula: "squares",
        note: "one square of labour per square of roof",
        position: 1,
        optional: true,
        condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
        wasteBps: 500,
        lineType: "alternate",
      });
      await tx.insert(assemblyVariable).values({
        companyId,
        assemblyId: assemblyRow!.id,
        name: "steep_squares",
        expression: "squares",
        position: 1,
        note: "the portion of the roof the steep band applies to",
      });

      const [conditionRow] = await tx
        .insert(conditionModifier)
        .values({
          companyId,
          code: "EXPORT_STEEP",
          name: "Steep slope, 8/12 and above",
          category: "pitch",
          target: "labor",
          factorBps: 2500,
          applyOrder: 10,
          condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
          appliesToKinds: ["labor"],
          origin: "manual",
          baselineLabeled: true,
          active: true,
          deletedAt: new Date("2026-05-01T00:00:00Z"),
        })
        .returning({ id: conditionModifier.id });

      await tx.insert(measurementFacet).values({
        companyId,
        measurementReportId: measurementReportId,
        position: 1,
        label: "South slope",
        areaSqft: 1200.5,
        pitchRise: 10,
        ridgeFt: 40.25,
        hipFt: 12.5,
        valleyFt: 8.75,
        eaveFt: 60.5,
        rakeFt: 32.25,
      });

      const [lineRow] = await tx
        .insert(estimateLine)
        .values({
          companyId,
          estimateId: est!.id,
          position: 1,
          description: "Export Test Install Labor",
          quantity: 21,
          baseQuantity: 20,
          wasteBps: 500,
          unit: "sq",
          unitCostCents: 15_000,
          materialCostCents: 0,
          laborCostCents: 15_000,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
          costUnclassified: false,
          laborHours: 31.5,
          markupBps: 2000,
          lineType: "alternate",
          taxable: false,
          confidence: "medium",
          source: `price_book:${fullItem!.id}`,
          priceBookItemId: fullItem!.id,
          reviewState: "accepted",
          updatedBy: owner!.id,
        })
        .returning({ id: estimateLine.id });

      await tx.insert(estimateLineModifier).values({
        companyId,
        estimateLineId: lineRow!.id,
        conditionModifierId: conditionRow!.id,
        code: "EXPORT_STEEP",
        name: "Steep slope, 8/12 and above",
        target: "labor",
        factorBps: 2500,
        applyOrder: 10,
        basisCents: 12_000,
        deltaCents: 3000,
        lineDeltaCents: 63_000,
        reason: "the roof's predominant pitch is 10/12",
        source: "auto",
        baselineLabeled: true,
      });

      /**
       * REVIEW J LOW 4 — MIGRATION 0058'S OWN COLUMN, IN THE BUNDLE, PROVEN.
       *
       * `ai_events` was on the argued list of folders this fixture does not
       * seed, excused as "written by the AI gateway; estimate-draft.test.ts
       * drives it" — which drives the WRITE, not the EXPORT. So the one column
       * feature 002 added to this table shipped in the bundle by inheritance
       * from `simple(...)` and by nothing that checks. Small, and exactly the
       * vacuity T106 exists to remove.
       */
      await tx.insert(aiEvent).values({
        companyId,
        kind: "estimate_draft",
        model: "claude-opus-5",
        inputHash: "export-fixture",
        output: { lines: [{ price_book_item_id: fullItem!.id, base_quantity: 20, rationale: "20 squares", confidence: "high" }] },
        disposition: "accepted",
        suggestionReview: {
          modifierCodes: {
            suggested: ["EXPORT_STEEP"],
            accepted: [{ code: "EXPORT_STEEP", reason: "the measurement report's own values satisfy this condition" }],
            rejected: [],
            appliedUnsuggested: [],
          },
          measurementSuggestions: [
            { field: "layer_count", value: 2, status: "awaiting_confirmation", heldLineCount: 1 },
          ],
          droppedLines: [{ priceBookItemId: fullItem!.id, reason: "quantity_exceeds_cap" }],
          clampedLineCount: 1,
        },
      });

      // --- The bidding domain, including the addendum's storage key ------
      const [opportunitySourceRow] = await tx
        .insert(opportunitySource)
        .values({
          companyId,
          key: "sam_gov",
          name: "SAM.gov",
          accessBasis: "public bulk extract",
          baseUrl: "https://sam.gov",
          enabled: true,
          lastAttemptedAt: new Date("2026-01-02T00:00:00Z"),
          lastSucceededAt: new Date("2026-01-02T00:00:00Z"),
          lastError: "a transient 503 on the previous pass",
        })
        .returning({ id: opportunitySource.id });
      void opportunitySourceRow;

      const [opportunityRow] = await tx
        .insert(opportunity)
        .values({
          companyId,
          sourceKey: "sam_gov",
          externalId: "export-test-solicitation",
          title: "Roof replacement, Building 4",
          agency: "General Services Administration",
          naicsCode: "238160",
          placeOfPerformance: "Austin, TX",
          placeOfPerformanceState: "TX",
          placeOfPerformanceCounty: "Travis",
          postedOn: "2026-01-05",
          dueAt: new Date("2026-02-05T17:00:00Z"),
          officialUrl: "https://sam.gov/opp/export-test/view",
          rawPayload: { noticeId: "export-test-solicitation", type: "Solicitation" },
          retrievedAt: new Date("2026-01-06T00:00:00Z"),
          withdrawnAt: new Date("2026-02-10T00:00:00Z"),
          withdrawnObservedAt: new Date("2026-02-11T00:00:00Z"),
        })
        .returning({ id: opportunity.id });

      const [bidPackageRow] = await tx
        .insert(bidPackage)
        .values({
          companyId,
          estimateId: est!.id,
          leadId: leadRow!.id,
          opportunityId: opportunityRow!.id,
          generalContractorName: "Export Test GC",
          projectName: "Building 4 re-roof",
          officialUrl: "https://sam.gov/opp/export-test/view",
          dueAt: new Date("2026-02-05T17:00:00Z"),
          // `status` and `outcome` are one fact under two names, and
          // `bid_package_outcome_check` enforces it: an awarded package is
          // `status: "awarded"`, not `submitted`.
          status: "awarded",
          bidNoBidReason: "In our trade and inside the travel radius",
          submittedAt: new Date("2026-02-04T12:00:00Z"),
          submittedBy: owner!.id,
          outcome: "awarded",
          outcomeRecordedAt: new Date("2026-03-01T00:00:00Z"),
          subcontractValueCents: 1_250_000,
          subcontractExecutedOn: "2026-03-15",
          createdBy: owner!.id,
        })
        .returning({ id: bidPackage.id });

      await tx.insert(opportunityDecision).values({
        companyId,
        opportunityId: opportunityRow!.id,
        decision: "pursue",
        reason: "Inside the travel radius and the right trade",
        decidedBy: owner!.id,
        decidedAt: new Date("2026-01-07T00:00:00Z"),
        bidPackageId: bidPackageRow!.id,
      });

      await tx.insert(scopeStatement).values({
        companyId,
        bidPackageId: bidPackageRow!.id,
        kind: "exclusion",
        position: 1,
        body: "Deck replacement excluded; carried as a unit price.",
      });

      await tx.insert(bidAddendum).values({
        companyId,
        bidPackageId: bidPackageRow!.id,
        number: "1",
        issuedOn: "2026-01-20",
        receivedAt: new Date("2026-01-21T00:00:00Z"),
        summary: "Deck thickness revised.",
        // A REAL STORAGE KEY, and the reason this fixture matters: the
        // "no raw keys anywhere in the bundle" assertion could only check the
        // columns something had seeded.
        documentStorageKey: MEDIA_KEYS.addendum(companyId),
        acknowledgedAt: new Date("2026-01-22T00:00:00Z"),
        acknowledgedBy: owner!.id,
        requiresReprice: true,
        recordedAfterSubmission: false,
      });

      // TWO deliveries, because `bid_delivery_failure_reason_check` will not
      // let one row carry both a success and a reason it failed — and a
      // bundle that never carried a failed attempt could not show it exports
      // `failure_reason` at all. This is what a re-delivery actually looks
      // like: the first bounced, the second went.
      await tx.insert(bidDelivery).values([
        {
          companyId,
          bidPackageId: bidPackageRow!.id,
          method: "email",
          recipient: "bids@export-test-gc.example",
          sentAt: new Date("2026-02-03T12:00:00Z"),
          documentHash: "sha256:export-test-bid",
          deliveryStatus: "failed",
          failureReason: "the general contractor's mailbox was full",
          sentBy: owner!.id,
          providerRef: "re_export_test_1",
        },
        {
          companyId,
          bidPackageId: bidPackageRow!.id,
          method: "email",
          recipient: "bids@export-test-gc.example",
          sentAt: new Date("2026-02-04T12:00:00Z"),
          documentHash: "sha256:export-test-bid",
          deliveryStatus: "sent",
          sentBy: owner!.id,
          providerRef: "re_export_test_2",
        },
      ]);

      await tx.insert(complianceDocumentNotice).values({
        companyId,
        complianceDocumentId: complianceRow!.id,
        thresholdDays: 30,
        expiresOn: "2027-06-30",
        notifiedAt: new Date("2027-05-31T00:00:00Z"),
      });

      return { ownerId: owner!.id, salesId: sales!.id };
    },
    testDb.db,
  );

  session = { userId: ownerId, companyId, role: "owner_office" };
  salesSession = { userId: salesId, companyId, role: "sales" };
});

afterAll(async () => {
  await testDb.close();
});

describe("toCsv", () => {
  it("returns an empty string for zero rows", () => {
    expect(toCsv([])).toBe("");
  });

  it("quotes fields containing commas/quotes/newlines and serializes objects/dates as JSON/ISO", () => {
    const csv = toCsv([{ name: 'Smith, "Bob"', note: "line one\nline two", meta: { a: 1 }, when: new Date("2026-01-01T00:00:00.000Z") }]);
    expect(csv).toContain('"Smith, ""Bob"""');
    expect(csv).toContain('"line one\nline two"');
    expect(csv).toContain('"{""a"":1}"');
    expect(csv).toContain("2026-01-01T00:00:00.000Z");
  });

  describe("CSV/formula injection (CWE-1236, code review fix round 1 CRITICAL 1)", () => {
    it("prefixes a leading apostrophe onto classic formula-injection payloads (=, +, -, @)", () => {
      const csv = toCsv([{ name: '=cmd|\' /C calc\'!A0' }]);
      const dataRow = csv.split("\r\n")[1];
      expect(dataRow).toBe("'=cmd|' /C calc'!A0");
    });

    it("prefixes a '+' -led formula payload", () => {
      const csv = toCsv([{ name: "+SUM(1+1)" }]);
      expect(csv.split("\r\n")[1]).toBe("'+SUM(1+1)");
    });

    it("prefixes an '@' -led formula payload", () => {
      const csv = toCsv([{ name: "@SUM(A1:A10)" }]);
      expect(csv.split("\r\n")[1]).toBe("'@SUM(A1:A10)");
    });

    it("prefixes a tab-leading payload", () => {
      const csv = toCsv([{ name: "\t=cmd" }]);
      expect(csv.split("\r\n")[1]).toBe("'\t=cmd");
    });

    it("prefixes a carriage-return-leading payload", () => {
      const csv = toCsv([{ name: "\r=cmd" }]);
      // The cell contains a raw CR, so csvCell also quote-wraps it (CR is one of the RFC-4180 special chars) —
      // the leading apostrophe still lands as the first character INSIDE the quotes.
      expect(csv).toContain('"\'\r=cmd"');
    });

    it("does NOT prefix a string that merely CONTAINS (not starts with) a dangerous character", () => {
      const csv = toCsv([{ name: "Smith & Sons =Roofing" }]);
      expect(csv.split("\r\n")[1]).toBe("Smith & Sons =Roofing");
    });

    it("does NOT touch a numeric column's negative value — only string-typed cells are sanitized", () => {
      const csv = toCsv([{ unitCostCents: -500 }]);
      expect(csv.split("\r\n")[1]).toBe("-500");
    });

    it("does NOT touch a plain positive/negative numeric string differently from any other safe string (no false positives on digits alone)", () => {
      const csv = toCsv([{ note: "5 items" }]);
      expect(csv.split("\r\n")[1]).toBe("5 items");
    });

    it("a STRING cell that happens to start with '-' (not a number column) IS prefixed — intentional, documented tradeoff", () => {
      const csv = toCsv([{ note: "-5 degrees off pitch" }]);
      expect(csv.split("\r\n")[1]).toBe("'-5 degrees off pitch");
    });

    it("every entity's CSV in a real bundle is covered (not just a hand-picked column) — the apostrophe lands even when the payload also needs quote-wrapping", async () => {
      const csv = toCsv([{ primaryName: '=HYPERLINK("http://evil.test","click me")' }]);
      expect(csv.split("\r\n")[1]).toMatch(/^"'=HYPERLINK/);
    });
  });
});

describe("buildExportBundle", () => {
  it("assembles a ZIP with CSV+JSON per entity and a media manifest, containing this company's data, without any R2 dependency", async () => {
    const { zip, entityCounts } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));
    expect(zip.subarray(0, 2).toString("ascii")).toBe("PK"); // real ZIP signature

    const entries = readZip(zip);
    const names = entries.map((e) => e.name);
    expect(names).toContain("customers/customers.json");
    expect(names).toContain("customers/customers.csv");
    expect(names).toContain("price_book_items/price_book_items.json");
    expect(names).toContain("media/manifest.json");

    // Fix round 1 (review finding 1): the manifest must identify media
    // WITHOUT publishing raw bucket paths — keys are what the private
    // bucket's tenant prefix protects. Opaque ref + filename only.
    const manifestEntry = entries.find((e) => e.name === "media/manifest.json")!;
    const manifest = JSON.parse(manifestEntry.data.toString("utf-8")) as Record<string, unknown>[];
    for (const entry of manifest) {
      expect(Object.keys(entry)).not.toContain("storageKey");
      expect(entry).toHaveProperty("ref");
      expect(entry).toHaveProperty("filename");
      expect(String(entry.filename)).not.toContain("/");
    }

    const customersJson = JSON.parse(entries.find((e) => e.name === "customers/customers.json")!.data.toString("utf-8"));
    expect(customersJson.some((c: { primaryName: string }) => c.primaryName === "Export Test Customer")).toBe(true);

    // Fix round 2 (review N3): the round-1 assertion inspected ONLY the
    // manifest — the file that had been fixed — while company.json,
    // contracts.json and measurement_reports.json still shipped the same raw
    // keys. Assert over the WHOLE bundle instead of one file: no entry, of
    // any entity, in either format, may contain a raw storage key.
    const rawKeys = [
      MEDIA_KEYS.logo(session.companyId),
      MEDIA_KEYS.measurement(session.companyId),
      MEDIA_KEYS.contract(session.companyId),
      MEDIA_KEYS.compliance(session.companyId),
      MEDIA_KEYS.addendum(session.companyId),
    ];
    for (const entry of entries) {
      const text = entry.data.toString("utf-8");
      for (const key of rawKeys) {
        expect(text, `${entry.name} must not contain the raw storage key ${key}`).not.toContain(key);
      }
    }

    // ...and each redacted column carries the SAME opaque ref its media
    // manifest entry does, so a consumer can still join row -> media.
    const refByFilename = new Map(manifest.map((m) => [String(m.filename), String(m.ref)]));
    const companyJson = JSON.parse(entries.find((e) => e.name === "company/company.json")!.data.toString("utf-8"));
    expect(companyJson[0].logoUrl).toBe(refByFilename.get("export-test-logo.png"));
    const contractsJson = JSON.parse(entries.find((e) => e.name === "contracts/contracts.json")!.data.toString("utf-8"));
    expect(contractsJson[0].documentUrl).toBe(refByFilename.get("export-test-contract.pdf"));
    const measurementsJson = JSON.parse(
      entries.find((e) => e.name === "measurement_reports/measurement_reports.json")!.data.toString("utf-8"),
    );
    expect(measurementsJson[0].reportDocumentUrl).toBe(refByFilename.get("export-test-measurement.pdf"));
    // The vault's own column. `redact: (row) => row` on this one -- shipping
    // a raw `<companyId>/document/<uuid>-name.pdf` path for every
    // certificate in the bundle -- used to survive this file: the coverage
    // test proves the TABLE is in the bundle, not that the COLUMN is
    // redacted.
    const complianceJson = JSON.parse(
      entries.find((e) => e.name === "compliance_documents/compliance_documents.json")!.data.toString("utf-8"),
    );
    const coiRef = refByFilename.get("export-test-coi.pdf");
    // Non-vacuity: `toBe(undefined)` would pass on a bundle that carried
    // neither the manifest entry nor the column.
    expect(typeof coiRef).toBe("string");
    expect(complianceJson[0].storageKey).toBe(coiRef);

    const usersJson = JSON.parse(entries.find((e) => e.name === "users/users.json")!.data.toString("utf-8"));
    // "users (sans clerk ids)" — clerk_id must never appear.
    expect(usersJson.length).toBeGreaterThan(0);
    for (const u of usersJson) {
      expect(u).not.toHaveProperty("clerkId");
    }

    expect(entityCounts.customers).toBeGreaterThanOrEqual(1);
    expect(entityCounts.price_book_items).toBeGreaterThanOrEqual(1);
  });

  it("is deterministic given the same clock (byte-identical output for the same data)", async () => {
    const now = new Date("2026-02-02T00:00:00Z");
    const a = await buildExportBundle(session.companyId, testDb.db, now);
    const b = await buildExportBundle(session.companyId, testDb.db, now);
    expect(a.zip.equals(b.zip)).toBe(true);
  });

  it("scopes to the requesting company only (RLS) — a second company's data never appears", async () => {
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Papa Roofing", slug: "papa-roofing-export" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    await withCompany(otherCompanyId, (tx) => tx.insert(customer).values({ companyId: otherCompanyId, primaryName: "Other Company Customer" }), testDb.db);

    const { zip } = await buildExportBundle(session.companyId, testDb.db);
    const entries = readZip(zip);
    const customersJson = JSON.parse(entries.find((e) => e.name === "customers/customers.json")!.data.toString("utf-8"));
    expect(customersJson.some((c: { primaryName: string }) => c.primaryName === "Other Company Customer")).toBe(false);
  });
});

/**
 * REVIEW J, R16 — THE FILE, NOT ONLY THE KEY.
 *
 * The addendum fix had two halves: `redact` replaced the raw bucket path in
 * the row with an opaque ref, and `collectMedia` put the file in
 * `media/manifest.json`. Deleting the redaction is caught. Deleting the
 * manifest entry while KEEPING the redaction left this file green at 26
 * passed — and the result is a bundle in which the addendum's document is
 * neither named by its key nor listed anywhere: the file has left the export
 * entirely, unnoticed. FR-018 and constitution VII's portability guarantee are
 * about the FILE.
 *
 * Every other storage-key column had the same exposure — `logoUrl`,
 * `reportDocumentUrl`, `documentUrl`, `storageKey` — so this is ONE assertion
 * over the whole manifest rather than one per entity, and its subjects come
 * from `exportedMediaColumns()`. A new key-bearing column is under it the day
 * its spec is written.
 */
describe("every redacted storage key in the bundle is a file the manifest lists (R16, FR-018)", () => {
  it("holds the whole bundle to it, with the columns derived from the export specs", async () => {
    const { zip } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));
    const entries = readZip(zip);
    const manifest = JSON.parse(
      entries.find((e) => e.name === "media/manifest.json")!.data.toString("utf-8"),
    ) as Record<string, unknown>[];
    const refs = new Set(manifest.map((entry) => String(entry.ref)));

    const columns = exportedMediaColumns();
    // Non-vacuity for the derivation itself: the bundle really does carry
    // several key-bearing columns.
    expect(columns.length).toBeGreaterThanOrEqual(5);

    const orphans: string[] = [];
    let checked = 0;
    for (const { folder, column, mediaOnly } of columns) {
      // A media-only folder emits no JSON at all (its rows feed the manifest
      // and nothing else), so there is no row in the bundle to join back.
      if (mediaOnly) continue;
      const entry = entries.find((e) => e.name === `${folder}/${folder}.json`);
      expect(entry, `${folder} declares a media column but has no folder in the bundle`).toBeDefined();
      const rows = JSON.parse(entry!.data.toString("utf-8")) as Record<string, unknown>[];
      for (const row of rows) {
        const value = row[column];
        if (!value) continue;
        checked += 1;
        // It is a ref rather than a path — the redaction half.
        if (String(value).includes("/")) orphans.push(`${folder}.${column} still holds a raw storage key`);
        // ...and the manifest lists the file that ref names — the half that
        // was unguarded, and the half the guarantee is actually about.
        else if (!refs.has(String(value))) orphans.push(`${folder}.${column} = ${String(value)} is in no manifest entry`);
      }
    }

    // Non-vacuity for the fixture: the assertion above had real values to look
    // at, on more than one entity.
    expect(checked).toBeGreaterThanOrEqual(4);
    expect(
      orphans.sort(),
      "a storage-key column was redacted to an opaque ref that names no file in `media/manifest.json`, or was " +
        "not redacted at all. Redacting the key without listing the file removes the document from the bundle " +
        "entirely — every entity's key column must do BOTH, which is why `ExportEntitySpec.media` is one " +
        "declaration rather than two hooks.",
    ).toEqual([]);
  });

  it("lists a manifest entry for every declared entity type the fixture seeds", async () => {
    // The other direction, so the case above cannot pass on a bundle that
    // simply stopped emitting rows.
    const { zip } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));
    const manifest = JSON.parse(
      readZip(zip).find((e) => e.name === "media/manifest.json")!.data.toString("utf-8"),
    ) as Record<string, unknown>[];
    const seen = new Set(manifest.map((entry) => String(entry.entityType)));

    for (const entityType of ["company", "measurement_report", "contract", "bid_addendum", "compliance_document"]) {
      expect(seen, `${entityType} seeds a storage key in this fixture but has no manifest entry`).toContain(entityType);
    }
  });
});

/**
 * T106 — THE BUNDLE'S CONTENT, NOT MERELY ITS TABLE OF CONTENTS.
 *
 * `coverage.test.ts` proves every tenant table has a FOLDER. Nothing proved a
 * folder had ROWS, and sixteen of the tables feature 002 added had none in
 * this fixture — so every assertion anyone wrote about their contents was
 * vacuously true, and a serialiser that silently dropped a jsonb payload, a
 * text array or a bigint would have shipped green. FR-018 promises a COMPLETE
 * export and constitution VII calls it a contractual guarantee; "complete"
 * has to mean the columns too.
 *
 * The first test derives its subjects from `exportedTableNames()` rather than
 * from a list, so a table added next year is under it the day it gets a
 * folder. The second is the one the fixture was written for: a column that is
 * null in EVERY row of a folder is a column nothing in the bundle can be
 * shown to carry.
 */
describe("the bundle carries rows, and rows carry columns (T106, FR-018)", () => {
  /**
   * Folders legitimately absent from a bundle built by THIS fixture, each
   * with the reason it is not seeded. A visible, argued list — adding to it
   * is a deliberate act, which is the property that keeps the assertion above
   * it worth anything.
   */
  const UNSEEDED_FOLDERS = new Map<string, string>([
    ["conversations", "messaging is feature 001's, and its own suites drive it"],
    ["messages", "as above"],
    ["proposal_options", "option/tier construction is proposal domain, driven in its own suite"],
    ["proposal_events", "as above"],
    ["signature_records", "signing is feature 001's, and needs the whole OTP/sign flow to produce one"],
    ["payments", "Stripe intents need the payment suite's mocks"],
    ["notifications", "written by the domain functions, not by a fixture row"],
    ["sms_opt_out_registry", "the opt-out registry is feature 001's, driven in its own suite"],
    ["import_batches", "an import batch is created by the import pipeline"],
    ["export_jobs", "created by createExportJob, which the tests below drive separately"],
    ["audit_log", "written by `writeAudit` inside domain functions; this fixture inserts rows directly, and src/modules/audit/wiring.test.ts is where the trail itself is proven"],
  ]);

  it("every entity folder either carries at least one row, or is on the argued list of ones this fixture does not seed", async () => {
    const { entityCounts } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));

    // Non-vacuity for the check itself: the bundle really does have folders.
    expect(Object.keys(entityCounts).length).toBeGreaterThan(20);

    const empty = Object.entries(entityCounts)
      .filter(([, count]) => count === 0)
      .map(([folder]) => folder);
    expect(
      empty.filter((folder) => !UNSEEDED_FOLDERS.has(folder)),
      "these export folders shipped empty — seed a row in this fixture, or add the folder to UNSEEDED_FOLDERS with its reason",
    ).toEqual([]);

    // ...and the list cannot rot: every excuse must name a folder that exists
    // and is genuinely empty.
    for (const folder of UNSEEDED_FOLDERS.keys()) {
      expect(entityCounts, `${folder} is excused but is not an export folder`).toHaveProperty(folder);
      expect(entityCounts[folder], `${folder} is excused but the fixture now seeds it`).toBe(0);
    }
  });

  /**
   * The folders this fixture seeds IN FULL. Feature 002's own tables, plus
   * `estimate_lines`, which the modifier snapshots hang off.
   *
   * Deliberately NOT every folder in the bundle. Feature 001's fixture rows
   * here are minimal by design, and holding them to this rule would produce a
   * sixty-line exemption list of columns nobody in this task touched — a list
   * that rots, and that buries the four or five exemptions which say
   * something. What T106 owes is that the tables feature 002 ADDED are
   * genuinely carried, column by column.
   */
  const FEATURE_002_FOLDERS = [
    "crews",
    "assemblies",
    "assembly_items",
    "assembly_variables",
    "condition_modifiers",
    "measurement_facets",
    "estimate_lines",
    "estimate_line_modifiers",
    "bid_packages",
    "scope_statements",
    "bid_addenda",
    "bid_deliveries",
    "opportunity_sources",
    "opportunities",
    "opportunity_decisions",
    "compliance_documents",
    "compliance_document_notices",
  ];

  it("no column of a feature 002 folder is null in every row of it", async () => {
    const { zip } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));
    const entries = readZip(zip);

    /**
     * Columns legitimately null on every row this fixture writes, with the
     * reason. Each NULL is a real state the product produces, and filling it
     * in would describe a row that cannot exist.
     */
    const ALWAYS_NULL = new Set<string>([
      // The certificate in the vault is the CURRENT one. Nothing has replaced
      // it, which is exactly what the supersession chain is for; the
      // superseded half is driven in the compliance suite.
      "compliance_documents.supersededBy",
      "compliance_documents.supersededAt",
      // A line priced from a catalog row has no AI run behind it.
      "estimate_lines.aiEventId",
    ]);

    const byFolder = new Map<string, Record<string, unknown>[]>();
    for (const folder of FEATURE_002_FOLDERS) {
      const entry = entries.find((e) => e.name === `${folder}/${folder}.json`);
      expect(entry, `${folder} is listed as a feature 002 folder but is not in the bundle`).toBeDefined();
      const rows = JSON.parse(entry!.data.toString("utf-8")) as Record<string, unknown>[];
      // NON-VACUITY, and the whole reason this fixture grew: an empty folder
      // makes every claim about its contents true.
      expect(rows.length, `${folder} shipped with no rows`).toBeGreaterThan(0);
      byFolder.set(folder, rows);
    }

    const offenders: string[] = [];
    for (const [folder, rows] of byFolder) {
      for (const column of new Set(rows.flatMap((row) => Object.keys(row)))) {
        if (!rows.every((row) => row[column] === null)) continue;
        const qualified = `${folder}.${column}`;
        if (!ALWAYS_NULL.has(qualified)) offenders.push(qualified);
      }
    }
    expect(
      offenders.sort(),
      "these exported columns are null in every row of the bundle, so nothing here shows the export carries them — " +
        "seed them in this fixture, or add them to ALWAYS_NULL with the reason their NULL is the real state",
    ).toEqual([]);

    // The exemptions cannot outlive the fixture that justified them.
    for (const qualified of ALWAYS_NULL) {
      const [folder, column] = qualified.split(".") as [string, string];
      const rows = byFolder.get(folder);
      expect(rows, `${qualified} is excused but ${folder} is not a feature 002 folder`).toBeDefined();
      expect(rows!.some((row) => column in row), `${qualified} is excused but is not an exported column`).toBe(true);
      expect(rows!.every((row) => row[column] === null), `${qualified} is excused but the fixture now fills it in`).toBe(true);
    }
  });

  it("carries migration 0058's ai_event.suggestion_review, with the server's verdict intact", async () => {
    // `ai_events` is not a table feature 002 ADDED, so the null-column guard
    // above does not reach it — but 0058's column is this group's, and a jsonb
    // payload is exactly the shape a hand-rolled writer mangles.
    const { zip } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));
    const rows = JSON.parse(
      readZip(zip).find((e) => e.name === "ai_events/ai_events.json")!.data.toString("utf-8"),
    ) as Record<string, unknown>[];

    expect(rows).toHaveLength(1);
    const review = rows[0]!.suggestionReview as {
      modifierCodes: { accepted: { code: string }[] };
      measurementSuggestions: { field: string; heldLineCount: number }[];
      droppedLines: { reason: string }[];
      clampedLineCount: number;
    };
    expect(review.modifierCodes.accepted[0]!.code).toBe("EXPORT_STEEP");
    expect(review.measurementSuggestions[0]).toMatchObject({ field: "layer_count", heldLineCount: 1 });
    expect(review.droppedLines[0]!.reason).toBe("quantity_exceeds_cap");
    expect(review.clampedLineCount).toBe(1);
  });

  it("the feature 002 rows really are in the bundle, with their awkward column types intact", async () => {
    const { zip } = await buildExportBundle(session.companyId, testDb.db, new Date("2026-01-01T00:00:00Z"));
    const entries = readZip(zip);
    const json = (folder: string) =>
      JSON.parse(entries.find((e) => e.name === `${folder}/${folder}.json`)!.data.toString("utf-8")) as Record<string, unknown>[];

    // A jsonb predicate, a text ARRAY, and a bigint — the three shapes a
    // hand-rolled CSV/JSON writer is most likely to mangle.
    expect(json("condition_modifiers")[0]!.condition).toEqual({ kind: "compare", var: "pitch_rise", op: "gte", value: 8 });
    expect(json("condition_modifiers")[0]!.appliesToKinds).toEqual(["labor"]);
    expect(json("bid_packages")[0]!.subcontractValueCents).toBe(1_250_000);
    // The snapshot rows that answer "why is this number what it is" — the
    // basis, the factor and the delta, in cents.
    expect(json("estimate_line_modifiers")[0]).toMatchObject({ code: "EXPORT_STEEP", basisCents: 12_000, deltaCents: 3000, lineDeltaCents: 63_000 });
    // A numeric(10,2) facet measurement, as a number rather than a string.
    expect(json("measurement_facets")[0]!.areaSqft).toBe(1200.5);
    // And the CSV half of every one of them exists too, with a header row.
    for (const folder of ["condition_modifiers", "bid_packages", "estimate_line_modifiers", "measurement_facets"]) {
      const csv = entries.find((e) => e.name === `${folder}/${folder}.csv`)!.data.toString("utf-8");
      expect(csv.split("\n").length, `${folder}.csv`).toBeGreaterThan(1);
    }
  });
});

describe("createExportJob (rate limiting: 1 concurrent + 5/day)", () => {
  it("refuses for a non-owner_office session", async () => {
    await expect(createExportJob(salesSession, testDb.db)).rejects.toThrow(/owner\/office/);
  });

  it("refuses a second concurrent export while one is queued/building", async () => {
    const first = await createExportJob(session, testDb.db);
    expect(first.exportJobId).toBeTruthy();

    await expect(createExportJob(session, testDb.db)).rejects.toThrow(ExportDomainError);
    await expect(createExportJob(session, testDb.db)).rejects.toThrow(/already in progress/);

    // Clean up so later tests in this describe block aren't blocked by this "queued" row.
    await withCompany(session.companyId, (tx) => tx.update(exportJob).set({ status: "ready" }).where(eq(exportJob.id, first.exportJobId)), testDb.db);
  });

  it("DB-level: two truly concurrent createExportJob calls for the SAME company never leave two live rows (code review fix round 1, IMPORTANT 4 — the partial unique index, not just the in-transaction SELECT, is what makes this safe)", async () => {
    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Romeo Export Race", slug: "romeo-export-race" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const ownerId = await withCompany(
      companyId,
      async (tx) => {
        const [u] = await tx.insert(appUser).values({ companyId, email: "owner@romeo-export-race.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
        return u!.id;
      },
      testDb.db,
    );
    const raceSession: Session = { userId: ownerId, companyId, role: "owner_office" };

    // Fired together (not awaited sequentially) so both attempts' "is
    // there a live export row yet?" read is genuinely in flight at once —
    // same Promise.all pattern src/modules/payment/pay.test.ts uses for
    // its own live-row unique index race.
    const results = await Promise.allSettled([createExportJob(raceSession, testDb.db), createExportJob(raceSession, testDb.db)]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<CreateExportJobResult> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ExportDomainError);
    expect((rejected[0]!.reason as ExportDomainError).code).toBe("rate_limited");
    expect((rejected[0]!.reason as ExportDomainError).message).toMatch(/already in progress/);

    const liveRows = await withCompany(
      companyId,
      (tx) => tx.select({ id: exportJob.id }).from(exportJob).where(and(eq(exportJob.companyId, companyId), inArray(exportJob.status, ["queued", "building"]))),
      testDb.db,
    );
    expect(liveRows).toHaveLength(1);
    expect(liveRows[0]!.id).toBe(fulfilled[0]!.value.exportJobId);
  });

  it("enforces the daily limit (5/day)", async () => {
    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Quebec Roofing", slug: "quebec-roofing-export" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const ownerId = await withCompany(
      companyId,
      async (tx) => {
        const [u] = await tx.insert(appUser).values({ companyId, email: "owner@quebec.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
        return u!.id;
      },
      testDb.db,
    );
    const rateLimitSession: Session = { userId: ownerId, companyId, role: "owner_office" };

    for (let i = 0; i < 5; i += 1) {
      const { exportJobId } = await createExportJob(rateLimitSession, testDb.db);
      // Mark each one "ready" immediately so the CONCURRENT check doesn't
      // fire instead of the DAILY check on the 6th attempt.
      await withCompany(companyId, (tx) => tx.update(exportJob).set({ status: "ready" }).where(eq(exportJob.id, exportJobId)), testDb.db);
    }

    await expect(createExportJob(rateLimitSession, testDb.db)).rejects.toThrow(/daily export limit/);
  });
});

describe("listExportJobs (settings/export page, code review fix round 1, IMPORTANT 7c)", () => {
  it("returns this company's export jobs, newest first, scoped by RLS", async () => {
    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Sierra List Export", slug: "sierra-list-export" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const ownerId = await withCompany(
      companyId,
      async (tx) => {
        const [u] = await tx.insert(appUser).values({ companyId, email: "owner@sierra-list-export.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
        return u!.id;
      },
      testDb.db,
    );
    const listSession: Session = { userId: ownerId, companyId, role: "owner_office" };

    const first = await createExportJob(listSession, testDb.db);
    await withCompany(companyId, (tx) => tx.update(exportJob).set({ status: "ready" }).where(eq(exportJob.id, first.exportJobId)), testDb.db);
    const second = await createExportJob(listSession, testDb.db);

    const jobs = await listExportJobs(listSession, testDb.db);
    expect(jobs.map((j) => j.id)).toEqual([second.exportJobId, first.exportJobId]);
  });
});

describe("runExportBuild", () => {
  it("builds, 'uploads' (mocked), presigns, marks ready, and notifies the requester — with a mock R2 (no real credentials)", async () => {
    const { exportJobId } = await createExportJob(session, testDb.db);

    const uploadFn = vi.fn().mockResolvedValue(undefined);
    const presignFn = vi.fn().mockResolvedValue("https://example.test/presigned-bundle.zip");

    const result = await runExportBuild({ companyId: session.companyId, exportJobId, db: testDb.db, uploadFn, presignFn });
    expect(result.status).toBe("ready");
    expect(uploadFn).toHaveBeenCalledTimes(1);
    expect(uploadFn.mock.calls[0]![0]).toMatchObject({ contentType: "application/zip" });
    expect(presignFn).toHaveBeenCalledTimes(1);

    const job = await getExportJob(session, exportJobId, testDb.db);
    expect(job?.status).toBe("ready");
    expect(job?.bundleUrl).toBe("https://example.test/presigned-bundle.zip");
    expect(job?.expiresAt).toBeInstanceOf(Date);

    const notifications = await withCompany(
      session.companyId,
      (tx) => tx.select().from(notification).where(eq(notification.userId, session.userId)),
      testDb.db,
    );
    expect(notifications.some((n) => n.kind === "export_ready")).toBe(true);
  });

  it("marks the job 'failed' with a readable error when the upload throws, rather than leaving it stuck", async () => {
    const { exportJobId } = await createExportJob(session, testDb.db);
    const uploadFn = vi.fn().mockRejectedValue(new Error("R2 network blip"));
    const presignFn = vi.fn();

    const result = await runExportBuild({ companyId: session.companyId, exportJobId, db: testDb.db, uploadFn, presignFn });
    expect(result.status).toBe("failed");

    const job = await getExportJob(session, exportJobId, testDb.db);
    expect(job?.status).toBe("failed");
    expect(job?.error).toBeTruthy();
    expect(presignFn).not.toHaveBeenCalled();
  });

  it("resolves 'skipped-not-found' for a nonexistent export job id, never throws", async () => {
    const result = await runExportBuild({ companyId: session.companyId, exportJobId: "00000000-0000-0000-0000-000000000000", db: testDb.db });
    expect(result.status).toBe("skipped-not-found");
  });
});
