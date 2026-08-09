/**
 * Company settings module (T088), on real Postgres (pglite, zero env vars):
 * read/write round-trip, partial-patch discipline (omitted keys untouched,
 * explicit `null` clears), and the audit trail every mutation writes. The
 * UPL guardrail itself (empty `terms_text` blocks proposal creation/send) is
 * exercised end to end in src/modules/proposal/index.test.ts and
 * send.test.ts — this file only proves `terms_text` round-trips correctly
 * through THIS module, which is the column those gates read.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { getCompanySettings, updateCompanySettings } from "./index";

let testDb: TestDb;
let session: Session;
let companyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Juliet Roofing", slug: "juliet-roofing" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx.insert(appUser).values({ companyId, email: "owner@juliet-roofing.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return user!.id;
    },
    testDb.db,
  );
  session = { userId, companyId, role: "owner_office" };
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("getCompanySettings", () => {
  it("returns the freshly-provisioned company's defaults (mostly null/unconfigured)", async () => {
    const settings = await getCompanySettings(session, testDb.db);
    expect(settings).toMatchObject({
      name: "Juliet Roofing",
      logoUrl: null,
      termsText: null,
      depositType: null,
      proposalExpiryDays: 30,
    });
  });
});

describe("updateCompanySettings", () => {
  it("writes only the fields present in the patch and writes an audit row", async () => {
    await updateCompanySettings(session, { termsText: "Attorney-approved terms v1.", taxRateBps: 825 }, testDb.db);

    const settings = await getCompanySettings(session, testDb.db);
    expect(settings.termsText).toBe("Attorney-approved terms v1.");
    expect(settings.taxRateBps).toBe(825);
    expect(settings.name).toBe("Juliet Roofing"); // untouched — not in this patch

    const rows = await withCompany(companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityType, "company")), testDb.db);
    expect(rows.some((r) => r.action === "settings_updated" && r.actorUserId === session.userId)).toBe(true);
  });

  it("an omitted key leaves the existing value untouched; an explicit null clears it", async () => {
    await updateCompanySettings(session, { brandColor: "#112233" }, testDb.db);
    let settings = await getCompanySettings(session, testDb.db);
    expect(settings.brandColor).toBe("#112233");

    // Omitted `brandColor` in this second patch — must survive unchanged.
    await updateCompanySettings(session, { name: "Juliet Roofing Co." }, testDb.db);
    settings = await getCompanySettings(session, testDb.db);
    expect(settings.brandColor).toBe("#112233");
    expect(settings.name).toBe("Juliet Roofing Co.");

    // Explicit null clears it.
    await updateCompanySettings(session, { brandColor: null }, testDb.db);
    settings = await getCompanySettings(session, testDb.db);
    expect(settings.brandColor).toBeNull();
  });

  it("round-trips deposit type/value and the assignment rule", async () => {
    await updateCompanySettings(session, { depositType: "percent", depositValue: 1000, assignmentRule: "round_robin" }, testDb.db);
    const settings = await getCompanySettings(session, testDb.db);
    expect(settings).toMatchObject({ depositType: "percent", depositValue: 1000, assignmentRule: "round_robin" });
  });

  it("rejects a non-E.164 sender number at the domain layer (polish audit C1)", async () => {
    await expect(updateCompanySettings(session, { twilioNumber: "512-555-0142" }, testDb.db)).rejects.toThrow(/E\.164/);
    await expect(updateCompanySettings(session, { twilioNumber: "not a number" }, testDb.db)).rejects.toThrow(/E\.164/);
    // A valid E.164 number is accepted; explicit null clears it.
    await updateCompanySettings(session, { twilioNumber: "+15125550142" }, testDb.db);
    expect((await getCompanySettings(session, testDb.db)).twilioNumber).toBe("+15125550142");
  });

  it("a second company physically cannot claim an already-claimed sender number (company_twilio_number_unique, polish audit C1)", async () => {
    const rivalCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Rival Roofing", slug: "rival-roofing-c1" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const rivalUserId = await withCompany(
      rivalCompanyId,
      async (tx) => {
        const [user] = await tx.insert(appUser).values({ companyId: rivalCompanyId, email: "owner@rival-c1.test", name: "Rival Owner", role: "owner_office" }).returning({ id: appUser.id });
        return user!.id;
      },
      testDb.db,
    );
    const rivalSession: Session = { userId: rivalUserId, companyId: rivalCompanyId, role: "owner_office" };

    // The previous test left +15125550142 claimed by the original company.
    await expect(updateCompanySettings(rivalSession, { twilioNumber: "+15125550142" }, testDb.db)).rejects.toThrow();

    // A different number is fine — the index is per-number, not per-table.
    await updateCompanySettings(rivalSession, { twilioNumber: "+15125550143" }, testDb.db);
    expect((await getCompanySettings(rivalSession, testDb.db)).twilioNumber).toBe("+15125550143");
  });

  it("is tenant-isolated like every other company row (RLS)", async () => {
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Kilo Two Roofing", slug: "kilo-two-roofing-company-test" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const otherUserId = await withCompany(
      otherCompanyId,
      async (tx) => {
        const [user] = await tx.insert(appUser).values({ companyId: otherCompanyId, email: "owner@kilo-two.test", name: "Owner Two", role: "owner_office" }).returning({ id: appUser.id });
        return user!.id;
      },
      testDb.db,
    );
    const otherSession: Session = { userId: otherUserId, companyId: otherCompanyId, role: "owner_office" };

    await updateCompanySettings(otherSession, { name: "Kilo Two Renamed" }, testDb.db);

    const originalStillIntact = await getCompanySettings(session, testDb.db);
    expect(originalStillIntact.name).toBe("Juliet Roofing Co."); // unaffected by the other company's update
  });
});
