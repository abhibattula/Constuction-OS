/**
 * Dedupe fingerprint normalization (pure) + suggestion/merge (T064), on
 * real Postgres (pglite, zero env vars).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { smsOptOutRegistry } from "@/db/schema/opt-out";
import { computeDedupeFingerprint, DedupeError, findDuplicateCustomers, mergeCustomers, normalizeEmail, normalizePhoneDigits, suggestDuplicatesForCustomer } from "./dedupe";

describe("normalizePhoneDigits", () => {
  it("strips non-digits and drops a leading US country code 1 from an 11-digit number", () => {
    expect(normalizePhoneDigits("+1 (512) 555-0142")).toBe("5125550142");
    expect(normalizePhoneDigits("15125550142")).toBe("5125550142");
    expect(normalizePhoneDigits("512-555-0142")).toBe("5125550142");
  });

  it("returns null for too-short or absent input", () => {
    expect(normalizePhoneDigits("555")).toBeNull();
    expect(normalizePhoneDigits(null)).toBeNull();
    expect(normalizePhoneDigits(undefined)).toBeNull();
    expect(normalizePhoneDigits("")).toBeNull();
  });
});

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Jane.Doe@Example.COM  ")).toBe("jane.doe@example.com");
  });
  it("returns null for empty/absent", () => {
    expect(normalizeEmail("")).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
  });
});

describe("computeDedupeFingerprint", () => {
  it("prefers phone over email when both present", () => {
    expect(computeDedupeFingerprint({ phone: "+15125550142", email: "a@b.com" })).toBe("phone:5125550142");
  });
  it("falls back to email when no phone", () => {
    expect(computeDedupeFingerprint({ email: "A@B.com" })).toBe("email:a@b.com");
  });
  it("returns null when neither is present/valid", () => {
    expect(computeDedupeFingerprint({})).toBeNull();
    expect(computeDedupeFingerprint({ phone: "12" })).toBeNull();
  });
});

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

async function makeCompany(): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Dedupe Test Co", slug: `dedupe-test-${Math.random().toString(36).slice(2)}` })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

async function makeUser(companyId: string, role: "owner_office" | "sales" = "owner_office"): Promise<string> {
  return withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx
        .insert(appUser)
        .values({ companyId, email: `${role}-${Math.random().toString(36).slice(2)}@test.local`, name: "Test User", role })
        .returning({ id: appUser.id });
      return row!.id;
    },
    testDb.db,
  );
}

interface CustomerFixture {
  customerId: string;
  propertyId: string;
  leadId: string;
}

async function makeCustomerWithLead(
  companyId: string,
  overrides: Partial<typeof customer.$inferInsert> = {},
  assignedUserId?: string,
): Promise<CustomerFixture> {
  return withCompany(
    companyId,
    async (tx) => {
      const [c] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Test Customer", dedupeFingerprint: "phone:5125550142", ...overrides })
        .returning({ id: customer.id });
      const [p] = await tx
        .insert(property)
        .values({ companyId, customerId: c!.id, addressLine1: "1 Main St", city: "Austin", state: "TX", zip: "78701" })
        .returning({ id: property.id });
      const [l] = await tx
        .insert(lead)
        .values({ companyId, customerId: c!.id, propertyId: p!.id, source: "manual", stage: "new", assignedUserId })
        .returning({ id: lead.id });
      return { customerId: c!.id, propertyId: p!.id, leadId: l!.id };
    },
    testDb.db,
  );
}

describe("findDuplicateCustomers / suggestDuplicatesForCustomer", () => {
  it("finds another customer sharing the same fingerprint, excluding self and soft-deleted rows", async () => {
    const companyId = await makeCompany();
    const a = await makeCustomerWithLead(companyId, { primaryName: "Robert Carter" });
    const b = await makeCustomerWithLead(companyId, { primaryName: "Bob Carter" });
    const deleted = await makeCustomerWithLead(companyId, { primaryName: "Deleted Dup" });
    await withCompany(companyId, (tx) => tx.update(customer).set({ deletedAt: new Date() }).where(eq(customer.id, deleted.customerId)), testDb.db);

    const found = await withCompany(companyId, (tx) => findDuplicateCustomers(tx, "phone:5125550142", a.customerId), testDb.db);
    expect(found.map((f) => f.customerId)).toEqual([b.customerId]);

    const session: Session = { userId: "irrelevant", companyId, role: "owner_office" };
    const viaSession = await suggestDuplicatesForCustomer(session, a.customerId, testDb.db);
    expect(viaSession.map((f) => f.customerId)).toEqual([b.customerId]);
  });

  it("returns [] when the customer has no fingerprint", async () => {
    const companyId = await makeCompany();
    const a = await makeCustomerWithLead(companyId, { dedupeFingerprint: null });
    const session: Session = { userId: "irrelevant", companyId, role: "owner_office" };
    expect(await suggestDuplicatesForCustomer(session, a.customerId, testDb.db)).toEqual([]);
  });
});

describe("mergeCustomers", () => {
  it("repoints properties/leads from the duplicate onto the primary, soft-deletes the duplicate, and audits it", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const primary = await makeCustomerWithLead(companyId, { primaryName: "Robert Carter" });
    const duplicate = await makeCustomerWithLead(companyId, { primaryName: "Bob Carter" });

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    const result = await mergeCustomers(session, { primaryCustomerId: primary.customerId, duplicateCustomerId: duplicate.customerId }, testDb.db);

    expect(result).toEqual({
      primaryCustomerId: primary.customerId,
      mergedCustomerId: duplicate.customerId,
      repointedPropertyCount: 1,
      repointedLeadCount: 1,
    });

    const [dupProperty] = await withCompany(companyId, (tx) => tx.select({ customerId: property.customerId }).from(property).where(eq(property.id, duplicate.propertyId)), testDb.db);
    expect(dupProperty!.customerId).toBe(primary.customerId);

    const [dupLead] = await withCompany(companyId, (tx) => tx.select({ customerId: lead.customerId }).from(lead).where(eq(lead.id, duplicate.leadId)), testDb.db);
    expect(dupLead!.customerId).toBe(primary.customerId);

    const [dupCustomer] = await withCompany(companyId, (tx) => tx.select({ deletedAt: customer.deletedAt }).from(customer).where(eq(customer.id, duplicate.customerId)), testDb.db);
    expect(dupCustomer!.deletedAt).not.toBeNull();

    // The primary's own row is untouched, still active.
    const [primaryCustomer] = await withCompany(companyId, (tx) => tx.select().from(customer).where(eq(customer.id, primary.customerId)), testDb.db);
    expect(primaryCustomer?.deletedAt).toBeNull();
  });

  it("refuses to merge a customer into itself", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId);
    const a = await makeCustomerWithLead(companyId);
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await expect(mergeCustomers(session, { primaryCustomerId: a.customerId, duplicateCustomerId: a.customerId }, testDb.db)).rejects.toThrow(DedupeError);
  });

  it("refuses to merge an already soft-deleted customer", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId);
    const a = await makeCustomerWithLead(companyId);
    const b = await makeCustomerWithLead(companyId);
    await withCompany(companyId, (tx) => tx.update(customer).set({ deletedAt: new Date() }).where(eq(customer.id, b.customerId)), testDb.db);
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await expect(mergeCustomers(session, { primaryCustomerId: a.customerId, duplicateCustomerId: b.customerId }, testDb.db)).rejects.toMatchObject({ code: "already_merged" });
  });

  it("a sales session assigned to neither lead is forbidden from merging", async () => {
    const companyId = await makeCompany();
    const salesId = await makeUser(companyId, "sales");
    const otherSalesId = await makeUser(companyId, "sales");
    const a = await makeCustomerWithLead(companyId, {}, otherSalesId);
    const b = await makeCustomerWithLead(companyId, {}, otherSalesId);
    const session: Session = { userId: salesId, companyId, role: "sales" };
    await expect(mergeCustomers(session, { primaryCustomerId: a.customerId, duplicateCustomerId: b.customerId }, testDb.db)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("a sales session assigned to one of the leads may merge", async () => {
    const companyId = await makeCompany();
    const salesId = await makeUser(companyId, "sales");
    const a = await makeCustomerWithLead(companyId, {}, salesId);
    const b = await makeCustomerWithLead(companyId);
    const session: Session = { userId: salesId, companyId, role: "sales" };
    const result = await mergeCustomers(session, { primaryCustomerId: a.customerId, duplicateCustomerId: b.customerId }, testDb.db);
    expect(result.mergedCustomerId).toBe(b.customerId);
  });

  it("CRITICAL 2 (code review fix round 1): merging a non-opted-out primary with an opted-out duplicate leaves the SURVIVING row opted out ('opted-out wins')", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const primary = await makeCustomerWithLead(companyId, { primaryName: "Primary", phone: "+15125550142", smsOptOut: false, smsConsentBasis: "web_form" });
    const duplicate = await makeCustomerWithLead(companyId, { primaryName: "Duplicate", phone: "+15125550143", smsOptOut: true, smsConsentBasis: "verbal" });

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await mergeCustomers(session, { primaryCustomerId: primary.customerId, duplicateCustomerId: duplicate.customerId }, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ smsOptOut: customer.smsOptOut, smsConsentBasis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, primary.customerId)), testDb.db);
    expect(row).toEqual({ smsOptOut: true, smsConsentBasis: "verbal" }); // opted-out wins; basis downgraded to the weaker (verbal < web_form)

    // The duplicate's OWN phone number is also registered opted-out, so a
    // future lead from THAT number is blocked too.
    const [registryRow] = await withoutTenant((tx) => tx.select().from(smsOptOutRegistry).where(eq(smsOptOutRegistry.phoneFingerprint, "5125550143")), testDb.db);
    expect(registryRow).toMatchObject({ companyId, source: "manual" });
  });

  it("consent basis is downgraded to the weaker of the two even when neither side is opted out", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const primary = await makeCustomerWithLead(companyId, { primaryName: "Primary", smsConsentBasis: "web_form" });
    const duplicate = await makeCustomerWithLead(companyId, { primaryName: "Duplicate", smsConsentBasis: "none" });

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await mergeCustomers(session, { primaryCustomerId: primary.customerId, duplicateCustomerId: duplicate.customerId }, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ smsOptOut: customer.smsOptOut, smsConsentBasis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, primary.customerId)), testDb.db);
    expect(row).toEqual({ smsOptOut: false, smsConsentBasis: "none" });
  });
});
