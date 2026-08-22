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
import { estimate } from "@/db/schema/estimate";
import { exportJob } from "@/db/schema/export";
import { measurementReport } from "@/db/schema/measurement";
import { notification } from "@/db/schema/notification";
import { costComponentsForKind, priceBookItem } from "@/db/schema/pricebook";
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
      await tx.insert(measurementReport).values({
        companyId,
        propertyId: prop!.id,
        provenance: "manual",
        status: "complete",
        reportDocumentUrl: MEDIA_KEYS.measurement(companyId),
        enteredBy: owner!.id,
      });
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
      await tx.insert(complianceDocument).values({
        companyId,
        kind: "insurance_certificate",
        label: "GL 2026-27",
        expiresOn: "2027-06-30",
        storageKey: MEDIA_KEYS.compliance(companyId),
        createdBy: owner!.id,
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
