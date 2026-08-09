/**
 * Export job trigger wiring (T071), on real Postgres (pglite, zero env
 * vars): `requestAndEnqueueExport`'s "an enqueue failure must never leave
 * the job silently stuck 'queued'" discipline — same shape as
 * src/jobs/estimate-draft.test.ts's `requestAndEnqueueEstimateDraft` tests
 * and src/jobs/import.test.ts's `requestAndEnqueueImportMapping` tests.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { getExportJob } from "@/modules/export";
import { inngest } from "./client";
import { requestAndEnqueueExport } from "./export";

let testDb: TestDb;
let session: Session;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Sierra Roofing", slug: "sierra-roofing-export-job" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [u] = await tx.insert(appUser).values({ companyId, email: "owner@sierra-roofing.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return u!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("requestAndEnqueueExport", () => {
  it("marks the job 'failed' (never silently stuck 'queued') when inngest.send throws", async () => {
    const sendSpy = vi.spyOn(inngest, "send").mockRejectedValueOnce(new Error("network blip"));

    const { exportJobId } = await requestAndEnqueueExport(session, testDb.db);

    const job = await getExportJob(session, exportJobId, testDb.db);
    expect(job?.status).toBe("failed");
    expect(job?.error).toMatch(/could not be queued/i);

    sendSpy.mockRestore();
  });

  it("leaves the job 'queued' and calls inngest.send when the send succeeds", async () => {
    const sendSpy = vi.spyOn(inngest, "send").mockResolvedValueOnce({ ids: ["evt_1"] });

    const { exportJobId } = await requestAndEnqueueExport(session, testDb.db);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ companyId: session.companyId, exportJobId }) }),
    );
    const job = await getExportJob(session, exportJobId, testDb.db);
    expect(job?.status).toBe("queued");

    sendSpy.mockRestore();
  });
});
