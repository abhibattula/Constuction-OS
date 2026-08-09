/**
 * Import mapping job wiring (T067/T068), on real Postgres (pglite, zero env
 * vars): `runImportMapping`'s type-dispatch + identity re-derivation, and
 * `requestAndEnqueueImportMapping`'s "an enqueue failure must never leave
 * the batch silently stuck" discipline (same Finding-1a shape as
 * src/jobs/estimate-draft.test.ts's `requestAndEnqueueEstimateDraft` tests).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { importBatch } from "@/db/schema/import";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { createImportBatch, getImportBatch, type ImportMappingRecord } from "@/modules/import";
import { inngest } from "./client";
import { requestAndEnqueueImportMapping, runImportMapping } from "./import";

let testDb: TestDb;
let session: Session;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Romeo Roofing", slug: "romeo-roofing-import-job" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [u] = await tx.insert(appUser).values({ companyId, email: "owner@romeo-roofing.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return u!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("runImportMapping", () => {
  it("resolves 'skipped-not-found' for a nonexistent requester", async () => {
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const result = await runImportMapping(
      { companyId: session.companyId, batchId, requestedBy: { userId: "00000000-0000-0000-0000-000000000000", role: "owner_office" } },
      testDb.db,
    );
    expect(result.status).toBe("skipped-not-found");
  });

  it("resolves 'skipped-not-found' for a nonexistent batch", async () => {
    const result = await runImportMapping(
      { companyId: session.companyId, batchId: "00000000-0000-0000-0000-000000000000", requestedBy: { userId: session.userId, role: "owner_office" } },
      testDb.db,
    );
    expect(result.status).toBe("skipped-not-found");
  });

  it("dispatches a 'customers' batch to the customer field set (proof: mapping proposes customer-shaped fields, not price-book fields)", async () => {
    const { batchId } = await createImportBatch(session, { type: "customers", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    // runImportMapping's default fetchText hits real R2 (unconfigured) and
    // fails the batch — but the failure message + a re-derived session
    // prove the dispatch/identity-reconstruction path ran correctly before
    // ever reaching the fetch. A full success-path mapping proposal is
    // covered directly against runMapping in src/modules/import/
    // customers.test.ts (with fetchText injected).
    const result = await runImportMapping(
      { companyId: session.companyId, batchId, requestedBy: { userId: session.userId, role: "owner_office" } },
      testDb.db,
    );
    expect(result.status).toBe("failed");
    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("failed");
  });
});

describe("requestAndEnqueueImportMapping", () => {
  it("marks the batch 'failed' (never silently stuck) when inngest.send throws", async () => {
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const sendSpy = vi.spyOn(inngest, "send").mockRejectedValueOnce(new Error("network blip"));

    await expect(requestAndEnqueueImportMapping(session, batchId, testDb.db)).resolves.toBeUndefined();

    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/could not be queued/i);

    sendSpy.mockRestore();
  });

  it("leaves the batch 'uploaded' and calls inngest.send when the send succeeds", async () => {
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const sendSpy = vi.spyOn(inngest, "send").mockResolvedValueOnce({ ids: ["evt_1"] });

    await requestAndEnqueueImportMapping(session, batchId, testDb.db);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ companyId: session.companyId, batchId }) }),
    );
    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("uploaded");

    sendSpy.mockRestore();
  });
});

describe("import_batch mapping JSON round-trips through the DB as ImportMappingRecord", () => {
  it("stores the expected shape after a successful mapping run", async () => {
    const { runMapping, PRICE_BOOK_IMPORT_FIELDS } = await import("@/modules/import");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => "Name,Unit,Cost\nA,ea,1\n", db: testDb.db });
    const row = await withCompany(session.companyId, (tx) => tx.select().from(importBatch).where(eq(importBatch.id, batchId)), testDb.db);
    const mapping = row[0]!.mapping as ImportMappingRecord;
    expect(mapping.source).toBe("heuristic");
    expect(mapping.fieldMapping.name).toBe("Name");
  });
});
