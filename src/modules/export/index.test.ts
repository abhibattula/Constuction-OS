/**
 * Export bundle builder + orchestration (T071, FR-018), on real Postgres
 * (pglite, zero env vars). `buildExportBundle` never touches R2 (assembled
 * entirely in memory — binding decision 5); `runExportBuild` is exercised
 * with a MOCK `uploadFn`/`presignFn` so the whole pipeline (mark building ->
 * build -> "upload" -> presign -> mark ready -> notify) runs without any
 * real R2 credentials.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { exportJob } from "@/db/schema/export";
import { notification } from "@/db/schema/notification";
import { priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { readZip } from "./zip";
import {
  buildExportBundle,
  createExportJob,
  ExportDomainError,
  getExportJob,
  runExportBuild,
  toCsv,
} from "./index";

let testDb: TestDb;
let session: Session;
let salesSession: Session;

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
      await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Export Ln", city: "Testville", state: "TX", zip: "78700" });
      await tx.insert(priceBookItem).values({ companyId, kind: "material", name: "Export Test Shingle", unit: "ea", unitCostCents: 500, origin: "manual", baselineLabeled: false });
      return { ownerId: owner!.id, salesId: sales!.id };
    },
    testDb.db,
  );

  session = { userId: ownerId, companyId, role: "owner_office" };
  salesSession = { userId: salesId, companyId, role: "sales" };
}, 60_000);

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

    const customersJson = JSON.parse(entries.find((e) => e.name === "customers/customers.json")!.data.toString("utf-8"));
    expect(customersJson.some((c: { primaryName: string }) => c.primaryName === "Export Test Customer")).toBe(true);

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
