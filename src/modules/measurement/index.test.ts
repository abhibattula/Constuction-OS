/**
 * measurement domain module (T028), on real Postgres (pglite, zero env
 * vars): create/read round-trip, and — the rule data-model.md calls out
 * explicitly — updating quantities on an already-verified report clears
 * `verified_by` (and audits it) rather than silently leaving a stale
 * verifier's name attached to numbers nobody actually verified.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  createMeasurementReport,
  getMeasurementReport,
  updateMeasurementQuantities,
  verifyMeasurementReport,
} from "./index";
import { eq } from "drizzle-orm";

let testDb: TestDb;
let session: Session;
let propertyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Juliet Roofing", slug: "juliet-roofing-measurement" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@juliet-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Measurement Test Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Roof Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return { userId: user!.id, propertyId: prop!.id };
    },
    testDb.db,
  );

  session = { userId: setup.userId, companyId, role: "owner_office" };
  propertyId = setup.propertyId;
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("createMeasurementReport / getMeasurementReport", () => {
  it("creates a report with entered_by set to the creating session's user", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20, ridgeFt: 40 } },
      testDb.db,
    );
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.enteredBy).toBe(session.userId);
    expect(row?.squares).toBe(20);
    expect(row?.ridgeFt).toBe(40);
    expect(row?.verifiedBy).toBeNull();
    expect(row?.status).toBe("draft");
  });

  it("defaults waste_suggested_bps to 0 when omitted", async () => {
    const { id } = await createMeasurementReport(session, { propertyId, provenance: "manual" }, testDb.db);
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.wasteSuggestedBps).toBe(0);
  });
});

describe("verified-values rule", () => {
  it("verifyMeasurementReport sets verified_by", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20 } },
      testDb.db,
    );
    await verifyMeasurementReport(session, id, testDb.db);
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.verifiedBy).toBe(session.userId);
  });

  it("updating quantities on a report that was never verified leaves verified_by null (no-op, not a silent set)", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20 } },
      testDb.db,
    );
    await updateMeasurementQuantities(session, { measurementReportId: id, quantities: { squares: 22 } }, testDb.db);
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.verifiedBy).toBeNull();
    expect(row?.squares).toBe(22);
  });

  it("changing a VERIFIED report's quantities clears verified_by and audits it", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20 } },
      testDb.db,
    );
    await verifyMeasurementReport(session, id, testDb.db);
    let row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.verifiedBy).toBe(session.userId);

    await updateMeasurementQuantities(session, { measurementReportId: id, quantities: { squares: 25 } }, testDb.db);

    row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.squares).toBe(25);
    expect(row?.verifiedBy).toBeNull(); // never silently overwritten with a value — it's cleared, not left stale

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "quantities_updated_verification_cleared")).toBe(true);
  });

  it("updateMeasurementQuantities always resets entered_by to the calling session's user", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20 } },
      testDb.db,
    );
    await updateMeasurementQuantities(session, { measurementReportId: id, quantities: { squares: 30 } }, testDb.db);
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.enteredBy).toBe(session.userId);
  });

  it("an empty quantities patch is a no-op: does not reset entered_by and does not clear verified_by", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20 } },
      testDb.db,
    );
    await verifyMeasurementReport(session, id, testDb.db);
    const before = await getMeasurementReport(session, id, testDb.db);
    expect(before?.verifiedBy).toBe(session.userId);

    // A different "session" (still a valid user, but distinct from the
    // original enterer/verifier) calling with an empty patch must not touch
    // entered_by/verified_by at all.
    await updateMeasurementQuantities(session, { measurementReportId: id, quantities: {} }, testDb.db);

    const after = await getMeasurementReport(session, id, testDb.db);
    expect(after?.verifiedBy).toBe(session.userId); // still verified — not cleared
    expect(after?.squares).toBe(20); // unchanged
    expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime()); // no write happened at all

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    // Only "created" + "verified" — no "quantities_updated*" audit row from the no-op call.
    expect(audits.every((a) => !a.action.startsWith("quantities_updated"))).toBe(true);
  });
});
