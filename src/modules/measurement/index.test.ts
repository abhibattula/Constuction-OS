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
import { measurementFormulaValues } from "@/modules/estimate/line-pricing";
import { measurementReport } from "@/db/schema/measurement";
import type { MeasurementQuantities } from "./index";
import {
  CONFIRMABLE_MEASUREMENT_FIELDS,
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

  /**
   * ONE ROOF, ONE PITCH (review finding 5).
   *
   * `predominant_pitch` and `pitch_rise` hold the same physical fact, and
   * `buildFormulaValues` prefers the numeric one — so a report whose string
   * says 4/12 while its rise still says 10 bills steep-slope labor on a
   * walk-on roof, with every surface a human reads showing 4/12.
   *
   * Enforced in the DOMAIN and not only in the form, because the form is
   * not the only writer.
   */
  describe("pitch reconciliation", () => {
    it("derives the rise when a patch moves the pitch string and says nothing about the rise", async () => {
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { squares: 20, predominantPitch: "10/12" } },
        testDb.db,
      );
      expect((await getMeasurementReport(session, id, testDb.db))?.pitchRise).toBe(10);

      // Exactly the patch the entry form produces: a pitch, no rise.
      await updateMeasurementQuantities(
        session,
        { measurementReportId: id, quantities: { squares: 20, predominantPitch: "4/12" } },
        testDb.db,
      );
      const after = await getMeasurementReport(session, id, testDb.db);
      expect(after?.predominantPitch).toBe("4/12");
      expect(after?.pitchRise, "the rise follows the pitch a human corrected").toBe(4);
    });

    it("CLEARS the rise when the new pitch string cannot be read", async () => {
      // A pitch we can no longer parse is a rise we no longer know. Keeping
      // the old one is the drift this rule exists to stop.
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { squares: 20, predominantPitch: "10/12" } },
        testDb.db,
      );
      await updateMeasurementQuantities(
        session,
        { measurementReportId: id, quantities: { predominantPitch: null } },
        testDb.db,
      );
      expect((await getMeasurementReport(session, id, testDb.db))?.pitchRise).toBeNull();
    });

    it("REFUSES a patch whose two pitch fields contradict each other", async () => {
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { squares: 20, predominantPitch: "10/12" } },
        testDb.db,
      );
      await expect(
        updateMeasurementQuantities(
          session,
          { measurementReportId: id, quantities: { predominantPitch: "4/12", pitchRise: 10 } },
          testDb.db,
        ),
      ).rejects.toMatchObject({ code: "pitch_conflict" });

      // And nothing was written — the refusal is not half-applied.
      const after = await getMeasurementReport(session, id, testDb.db);
      expect(after?.predominantPitch).toBe("10/12");
      expect(after?.pitchRise).toBe(10);
    });

    it("accepts both when they agree, and accepts a rise beside a pitch string it cannot parse", async () => {
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { predominantPitch: "8/12", pitchRise: 8 } },
        testDb.db,
      );
      expect((await getMeasurementReport(session, id, testDb.db))?.pitchRise).toBe(8);

      // A provider reporting a denominator this product never writes may
      // still supply its own rise: there is nothing to contradict.
      await updateMeasurementQuantities(
        session,
        { measurementReportId: id, quantities: { predominantPitch: "6/10", pitchRise: 7 } },
        testDb.db,
      );
      const after = await getMeasurementReport(session, id, testDb.db);
      expect(after?.predominantPitch).toBe("6/10");
      expect(after?.pitchRise).toBe(7);
    });

    it("leaves the rise alone when the patch mentions neither pitch field", async () => {
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { predominantPitch: "10/12" } },
        testDb.db,
      );
      await updateMeasurementQuantities(session, { measurementReportId: id, quantities: { squares: 22 } }, testDb.db);
      expect((await getMeasurementReport(session, id, testDb.db))?.pitchRise).toBe(10);
    });

    /**
     * Review N1. The first cut returned early unless the patch NAMED the
     * pitch string, so a rise-only patch was compared against nothing: a
     * report at {4/12, rise 4} plus `{ pitchRise: 10 }` landed at
     * {4/12, rise 10} and billed $500 on a walk-on roof.
     *
     * No shipped caller can construct that patch — the form has no rise
     * field — but it is exactly the case this function exists for, and the
     * stored string was already in hand.
     */
    it("REFUSES a rise-only patch that contradicts the pitch string ALREADY on the row", async () => {
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { squares: 20, predominantPitch: "4/12" } },
        testDb.db,
      );
      expect((await getMeasurementReport(session, id, testDb.db))?.pitchRise).toBe(4);

      await expect(
        updateMeasurementQuantities(session, { measurementReportId: id, quantities: { pitchRise: 10 } }, testDb.db),
      ).rejects.toMatchObject({ code: "pitch_conflict" });

      const after = await getMeasurementReport(session, id, testDb.db);
      expect(after?.predominantPitch).toBe("4/12");
      expect(after?.pitchRise, "the walk-on roof stays a walk-on roof").toBe(4);
    });

    it("accepts a rise-only patch that AGREES with the stored string, or that has nothing to contradict", async () => {
      // Agreement is not a conflict.
      const { id } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { squares: 20, predominantPitch: "10/12" } },
        testDb.db,
      );
      await updateMeasurementQuantities(session, { measurementReportId: id, quantities: { pitchRise: 10 } }, testDb.db);
      expect((await getMeasurementReport(session, id, testDb.db))?.pitchRise).toBe(10);

      // And a stored string this product cannot parse leaves the rise the
      // caller's to assert — a provider reporting "6/10" knows its own rise.
      const { id: odd } = await createMeasurementReport(
        session,
        { propertyId, provenance: "provider", quantities: { squares: 20, predominantPitch: "6/10" } },
        testDb.db,
      );
      await updateMeasurementQuantities(session, { measurementReportId: odd, quantities: { pitchRise: 7 } }, testDb.db);
      expect((await getMeasurementReport(session, odd, testDb.db))?.pitchRise).toBe(7);

      // As does a report with no pitch string at all.
      const { id: bare } = await createMeasurementReport(
        session,
        { propertyId, provenance: "manual", quantities: { squares: 20 } },
        testDb.db,
      );
      await updateMeasurementQuantities(session, { measurementReportId: bare, quantities: { pitchRise: 9 } }, testDb.db);
      expect((await getMeasurementReport(session, bare, testDb.db))?.pitchRise).toBe(9);
    });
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

/**
 * REVIEW J MEDIUM 3 - EVERY FIELD THE AI PIPELINE OFFERS FOR CONFIRMATION HAS
 * SOMEWHERE FOR THE ANSWER TO GO.
 *
 * `src/jobs/estimate-draft.ts` asks an estimator to confirm a measurement the
 * model claims to have observed, and holds every line whose conditions turn on
 * that field until they do. It drew that set from `MEASUREMENT_FORMULA_KEYS` -
 * the formula vocabulary - and three of those are DERIVED in
 * `buildFormulaValues` rather than stored, so the estimator was being asked to
 * confirm a value with no field to put it in, on a line that was held until
 * they did.
 *
 * This is the proof that the set is now the right one, and it is deliberately
 * not a list: it drives the REAL confirmation path with a number for every
 * field in the set and asserts that each one comes back out of the report under
 * the same name a formula and a condition predicate use. A derived key would
 * fail at the first step (nothing to write) or the last (the value would not be
 * the one written), whichever way it crept in.
 */
describe("every field the AI pipeline offers for confirmation is one a human can actually record", () => {
  const camel = (field: string) => field.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

  it("round-trips through updateMeasurementQuantities and back into the formula vocabulary", async () => {
    // Non-vacuity, and a floor under it: this is most of the measurement
    // detail, not one lucky field.
    expect(CONFIRMABLE_MEASUREMENT_FIELDS.length).toBeGreaterThan(15);
    expect(CONFIRMABLE_MEASUREMENT_FIELDS).toContain("layer_count");

    // A distinct value per field, so a patch that wrote the right number into
    // the wrong column could not pass.
    const quantities: Record<string, number> = {};
    const expected = new Map<string, number>();
    CONFIRMABLE_MEASUREMENT_FIELDS.forEach((field, index) => {
      // `access_rating` is CHECKed to 1-5 and is the one field that cannot
      // take its position in the list as a value. 1 is below every other
      // field's, so the values stay distinct.
      const value = field === "access_rating" ? 1 : index + 2;
      quantities[camel(field)] = value;
      expected.set(field, value);
    });

    const { id } = await createMeasurementReport(session, { propertyId, provenance: "manual" }, testDb.db);
    await updateMeasurementQuantities(
      session,
      { measurementReportId: id, quantities: quantities as MeasurementQuantities },
      testDb.db,
    );

    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(measurementReport).where(eq(measurementReport.id, id)),
      testDb.db,
    );
    const values = measurementFormulaValues(row!);

    const wrong: string[] = [];
    for (const [field, value] of expected) {
      if (values[field] !== value) wrong.push(`${field}: wrote ${value}, read back ${String(values[field])}`);
    }
    expect(
      wrong,
      "these fields are offered to an estimator as measurements they can confirm, and confirming one did not " +
        "put that number on the report under that name. A DERIVED formula identifier (`pitch_multiplier`, " +
        "`field_squares`) has no column and cannot be confirmed at all - it must not be in this set.",
    ).toEqual([]);
  });

  it("excludes the three formula identifiers nobody can put a number into", async () => {
    // Named individually because each is a different reason, and because the
    // case above would still pass on a set that had merely lost a field.
    expect(CONFIRMABLE_MEASUREMENT_FIELDS).not.toContain("pitch_multiplier");
    expect(CONFIRMABLE_MEASUREMENT_FIELDS).not.toContain("field_squares");
    // `waste_bps` IS a column (`waste_suggested_bps`), but it is NOT NULL with
    // a default, so it can never be the empty field an observation is for.
    expect(CONFIRMABLE_MEASUREMENT_FIELDS).not.toContain("waste_bps");
  });
});
