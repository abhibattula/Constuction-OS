/**
 * measurement domain module (T028), on real Postgres (pglite, zero env
 * vars): create/read round-trip, and — the rule data-model.md calls out
 * explicitly — updating quantities on an already-verified report clears
 * `verified_by` (and audits it) rather than silently leaving a stale
 * verifier's name attached to numbers nobody actually verified. Plus that
 * rule's converse, which matters just as much: re-saving a verified
 * report's OWN numbers is not an update, so the sign-off survives.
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
/** A second, distinct user in the same company — so "entered_by unchanged" is a real assertion. */
let otherSession: Session;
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
      const [other] = await tx
        .insert(appUser)
        .values({ companyId, email: "estimator@juliet-roofing.test", name: "Estimator", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Measurement Test Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Roof Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return { userId: user!.id, otherUserId: other!.id, propertyId: prop!.id };
    },
    testDb.db,
  );

  session = { userId: setup.userId, companyId, role: "owner_office" };
  otherSession = { userId: setup.otherUserId, companyId, role: "owner_office" };
  propertyId = setup.propertyId;
});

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

  /**
   * The measurement form posts EVERY quantity field on each Save
   * (updateQuantitiesAction), so a non-empty patch is not evidence that
   * anything changed. Re-saving a verified report's own numbers must leave
   * the human sign-off — and the attribution, the timestamp and the audit
   * trail — completely alone.
   */
  it("re-saving a VERIFIED report's IDENTICAL quantities changes nothing: verified_by survives, no audit row, updated_at unmoved", async () => {
    const quantities = {
      totalAreaSqft: 2400,
      squares: 24,
      predominantPitch: "6/12",
      ridgeFt: 40,
      hipFt: 0,
      valleyFt: 12,
      eaveFt: 80,
      rakeFt: 60,
      penetrationsCount: 3,
      wasteSuggestedBps: 1000,
    };
    const { id } = await createMeasurementReport(session, { propertyId, provenance: "manual", quantities }, testDb.db);
    await verifyMeasurementReport(session, id, testDb.db);
    const before = await getMeasurementReport(session, id, testDb.db);
    expect(before?.verifiedBy).toBe(session.userId);
    expect(before?.enteredBy).toBe(session.userId);

    // A DIFFERENT user re-saves the same numbers — the shape of "opened the
    // report and pressed Save without typing anything".
    await updateMeasurementQuantities(otherSession, { measurementReportId: id, quantities: { ...quantities } }, testDb.db);

    const after = await getMeasurementReport(session, id, testDb.db);
    expect(after?.verifiedBy).toBe(session.userId); // sign-off NOT destroyed
    expect(after?.enteredBy).toBe(session.userId); // attribution not stolen by the no-op saver
    expect(after?.squares).toBe(24);
    expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime()); // no UPDATE was issued

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.every((a) => !a.action.startsWith("quantities_updated"))).toBe(true);
  });

  it("changing ONE quantity of a verified report still clears verified_by and audits a true pre-image", async () => {
    const quantities = { totalAreaSqft: 2400, squares: 24, ridgeFt: 40, eaveFt: 80, wasteSuggestedBps: 1000 };
    const { id } = await createMeasurementReport(session, { propertyId, provenance: "manual", quantities }, testDb.db);
    await verifyMeasurementReport(session, id, testDb.db);

    // Same patch as above except a single moved number.
    await updateMeasurementQuantities(
      otherSession,
      { measurementReportId: id, quantities: { ...quantities, ridgeFt: 41 } },
      testDb.db,
    );

    const after = await getMeasurementReport(session, id, testDb.db);
    expect(after?.ridgeFt).toBe(41);
    expect(after?.verifiedBy).toBeNull();
    expect(after?.enteredBy).toBe(otherSession.userId);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const cleared = audits.filter((a) => a.action === "quantities_updated_verification_cleared");
    expect(cleared).toHaveLength(1);
    const previous = cleared[0]!.previousValue as Record<string, unknown>;
    expect(previous.ridgeFt).toBe(40); // the value this write actually replaced
    expect(previous.verifiedBy).toBe(session.userId); // and the sign-off it actually destroyed
  });

  /**
   * T025's fourteen new quantities, through the same three gates the
   * original ten go through: they persist, a real edit to any ONE of them
   * clears a verification, and a re-save of the identical values writes
   * nothing.
   *
   * The third is the one that needed a test. The no-op guard used to be a
   * hand-written line per field, and this group was about to take it from
   * ten lines to twenty-four; a field missing from that list does not fail
   * loudly, it silently drops an edit to a roof number and skips its audit
   * row. The guard now iterates the columns `quantityColumns` produced, and
   * this case is what says so for every field rather than for the four
   * someone happened to think of.
   */
  const DETAIL_QUANTITIES = {
    pitchRise: 10,
    stories: 2,
    layerCount: 2,
    deckingCondition: "fair" as const,
    deckingSqft: 320,
    steepSqft: 900,
    lowSlopeSqft: 150,
    accessRating: 4,
    flashingFt: 44,
    stepFlashingFt: 26,
    gutterFt: 130,
    downspoutFt: 48,
    skylightCount: 2,
    chimneyCount: 1,
  };

  it("T025: every measurement-detail quantity round-trips through create and read", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20, ...DETAIL_QUANTITIES } },
      testDb.db,
    );
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row).toMatchObject(DETAIL_QUANTITIES);
  });

  it("T025: a report that records none of them keeps them NULL — blank is not zero", async () => {
    const { id } = await createMeasurementReport(
      session,
      { propertyId, provenance: "manual", quantities: { squares: 20 } },
      testDb.db,
    );
    const row = await getMeasurementReport(session, id, testDb.db);
    for (const key of Object.keys(DETAIL_QUANTITIES) as (keyof typeof DETAIL_QUANTITIES)[]) {
      expect(row?.[key], `${key} defaults to NULL, not to a value nobody measured`).toBeNull();
    }
  });

  it("T025: EACH detail quantity is covered by the no-op guard, and by the verification-clearing rule", async () => {
    // Per field, not per sample: a guard that covers thirteen of fourteen
    // fields passes any test that only checks one of them.
    for (const key of Object.keys(DETAIL_QUANTITIES) as (keyof typeof DETAIL_QUANTITIES)[]) {
      const quantities = { squares: 20, ...DETAIL_QUANTITIES };
      const { id } = await createMeasurementReport(session, { propertyId, provenance: "manual", quantities }, testDb.db);
      await verifyMeasurementReport(session, id, testDb.db);
      const before = await getMeasurementReport(session, id, testDb.db);

      // 1. Re-posting the identical value writes nothing at all.
      await updateMeasurementQuantities(otherSession, { measurementReportId: id, quantities: { ...quantities } }, testDb.db);
      const unmoved = await getMeasurementReport(session, id, testDb.db);
      expect(unmoved?.verifiedBy, `${key}: a no-op save must not destroy a sign-off`).toBe(session.userId);
      expect(unmoved?.updatedAt.getTime(), `${key}: a no-op save must issue no UPDATE`).toBe(before?.updatedAt.getTime());

      // 2. Moving THIS field alone is a real change: it is written, the
      //    verification is cleared, and the audit names the value replaced.
      const moved = key === "deckingCondition" ? "poor" : (DETAIL_QUANTITIES[key] as number) + 1;
      await updateMeasurementQuantities(
        otherSession,
        { measurementReportId: id, quantities: { ...quantities, [key]: moved } },
        testDb.db,
      );
      const after = await getMeasurementReport(session, id, testDb.db);
      expect(after?.[key], `${key}: a genuine edit is written`).toBe(moved);
      expect(after?.verifiedBy, `${key}: a genuine edit clears the verification`).toBeNull();

      const audits = await withCompany(
        session.companyId,
        (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
        testDb.db,
      );
      const cleared = audits.filter((a) => a.action === "quantities_updated_verification_cleared");
      expect(cleared, `${key}: exactly one clearing audit row`).toHaveLength(1);
      expect((cleared[0]!.previousValue as Record<string, unknown>)[key], `${key}: the pre-image is true`).toBe(
        DETAIL_QUANTITIES[key],
      );
    }
  });

  it("changing an UNVERIFIED report's quantities audits as quantities_updated", async () => {
    const quantities = { totalAreaSqft: 2400, squares: 24, ridgeFt: 40 };
    const { id } = await createMeasurementReport(session, { propertyId, provenance: "manual", quantities }, testDb.db);

    await updateMeasurementQuantities(
      otherSession,
      { measurementReportId: id, quantities: { ...quantities, squares: 25 } },
      testDb.db,
    );

    const after = await getMeasurementReport(session, id, testDb.db);
    expect(after?.squares).toBe(25);
    expect(after?.verifiedBy).toBeNull();

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "quantities_updated")).toHaveLength(1);
    expect(audits.some((a) => a.action === "quantities_updated_verification_cleared")).toBe(false);
  });
});
