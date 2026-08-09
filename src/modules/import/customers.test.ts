/**
 * Customer/history CSV import (T069), on real Postgres (pglite, zero env
 * vars). Covers: TCPA (imported contacts NEVER get an affirmative consent
 * basis — `sms_consent_basis` is always `"none"`), STOP-registry honored
 * even for a brand-new imported row, dedupe_fingerprint set so the
 * EXISTING live dedupe-suggestion query picks up duplicates (no separate
 * import-time merge logic), and property creation only when a full
 * address is present.
 */
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { findDuplicateCustomers } from "@/modules/crm/dedupe";
import { recordPhoneOptOut } from "@/modules/crm/optout";
import { createImportBatch, getLastApplyAudit } from "./index";
import {
  applyCustomerImportBatch,
  CUSTOMER_IMPORT_FIELDS,
  confirmCustomerMapping,
  runCustomerMapping,
} from "./customers";

let testDb: TestDb;
let session: Session;

async function makeReviewCustomerBatch(csv: string, type: "customers" | "history" = "customers") {
  const { batchId } = await createImportBatch(session, { type, fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
  const fetchText = async () => csv;
  await runCustomerMapping(session, batchId, testDb.db, fetchText);
  const finalMapping: Record<string, string | null> = {};
  for (const field of CUSTOMER_IMPORT_FIELDS) finalMapping[field.key] = field.key;
  // Match the exact header casing used by the CSVs below (Title Case headers).
  const headerByKey: Record<string, string> = {
    name: "Name",
    secondaryName: "SecondaryName",
    email: "Email",
    phone: "Phone",
    addressLine1: "AddressLine1",
    addressLine2: "AddressLine2",
    city: "City",
    state: "State",
    zip: "Zip",
    notes: "Notes",
  };
  const csvHeaders = csv.split(/\r?\n/, 1)[0]!.split(",");
  for (const field of CUSTOMER_IMPORT_FIELDS) {
    finalMapping[field.key] = csvHeaders.includes(headerByKey[field.key]!) ? headerByKey[field.key]! : null;
  }
  await confirmCustomerMapping(session, batchId, finalMapping, testDb.db);
  return { batchId, fetchText };
}

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Mike Roofing", slug: "mike-roofing-import" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@mike-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      return user!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("applyCustomerImportRow (via applyCustomerImportBatch)", () => {
  it("creates a customer with sms_consent_basis 'none' ALWAYS, even when the row implies consent", async () => {
    const csv = "Name,Phone,Notes\nJane Homeowner,512-555-0142,customer said yes to texts\n";
    const { batchId, fetchText } = await makeReviewCustomerBatch(csv);
    const result = await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);

    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(customer).where(eq(customer.primaryName, "Jane Homeowner")),
      testDb.db,
    );
    expect(row?.smsConsentBasis).toBe("none");
    expect(row?.smsOptOut).toBe(false);
  });

  it("honors an existing STOP registry entry for the phone number, even on a brand-new imported row", async () => {
    const phoneFingerprint = "5125550199";
    await withCompany(session.companyId, (tx) => recordPhoneOptOut(tx, session.companyId, phoneFingerprint, "stop"), testDb.db);

    const csv = "Name,Phone\nOpted Out Guy,512-555-0199\n";
    const { batchId, fetchText } = await makeReviewCustomerBatch(csv);
    await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchText);

    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(customer).where(eq(customer.primaryName, "Opted Out Guy")),
      testDb.db,
    );
    expect(row?.smsOptOut).toBe(true);
    expect(row?.smsConsentBasis).toBe("none");
  });

  it("sets dedupe_fingerprint so the existing live dedupe query surfaces a duplicate — no separate import-time merge", async () => {
    const csv1 = "Name,Phone\nDup Person,512-555-0175\n";
    const { batchId: b1, fetchText: f1 } = await makeReviewCustomerBatch(csv1);
    await applyCustomerImportBatch(session, b1, {}, testDb.db, f1);

    const csv2 = "Name,Phone\nDup Person Two,512-555-0175\n";
    const { batchId: b2, fetchText: f2 } = await makeReviewCustomerBatch(csv2);
    const result = await applyCustomerImportBatch(session, b2, {}, testDb.db, f2);
    // Both rows are applied — imported duplicates are never silently merged
    // or skipped (binding decision 3: "suggestion rows, not silent merges").
    expect(result.appliedCount).toBe(1);

    const rows = await withCompany(
      session.companyId,
      (tx) => tx.select({ id: customer.id, fingerprint: customer.dedupeFingerprint }).from(customer).where(eq(customer.primaryName, "Dup Person Two")),
      testDb.db,
    );
    const newCustomerId = rows[0]!.id;
    const duplicates = await withCompany(
      session.companyId,
      (tx) => findDuplicateCustomers(tx, rows[0]!.fingerprint!, newCustomerId),
      testDb.db,
    );
    expect(duplicates.some((d) => d.primaryName === "Dup Person")).toBe(true);
  });

  it("code review fix round 1, IMPORTANT 7b: a duplicate row STILL applies but surfaces a note in the batch's issues list (never silently invisible), naming the existing customer it matches", async () => {
    const csv1 = "Name,Phone\nOriginal Customer,512-555-0177\n";
    const { batchId: b1, fetchText: f1 } = await makeReviewCustomerBatch(csv1);
    await applyCustomerImportBatch(session, b1, {}, testDb.db, f1);

    const csv2 = "Name,Phone\nDuplicate Import Row,512-555-0177\n";
    const { batchId: b2, fetchText: f2 } = await makeReviewCustomerBatch(csv2);
    const result = await applyCustomerImportBatch(session, b2, {}, testDb.db, f2);

    // Applied, not skipped — a duplicate is a suggestion, never a block.
    expect(result.appliedCount).toBe(1);
    expect(result.unmatchedCount).toBe(0);
    // But visibly flagged in the issues list, tagged `applied: true` (never
    // counted toward unmatchedCount) so the UI can tell "applied with a
    // note" apart from "skipped".
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.applied).toBe(true);
    expect(result.issues[0]?.reason).toMatch(/possible duplicate of existing customer Original Customer/);

    // Persisted in the batch's apply audit row too, so it survives past the
    // immediate apply-call return value.
    const audit = await getLastApplyAudit(session, b2, testDb.db);
    expect(audit?.appliedCount).toBe(1);
    expect(audit?.issues[0]?.reason).toMatch(/possible duplicate/);

    // The duplicate customer row genuinely exists (never silently dropped).
    const rows = await withCompany(
      session.companyId,
      (tx) => tx.select({ id: customer.id }).from(customer).where(eq(customer.primaryName, "Duplicate Import Row")),
      testDb.db,
    );
    expect(rows).toHaveLength(1);
  });

  it("no duplicate note when the row's fingerprint doesn't match anyone", async () => {
    const csv = "Name,Phone\nUnique Customer,512-555-0166\n";
    const { batchId, fetchText } = await makeReviewCustomerBatch(csv);
    const result = await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);
    expect(result.issues).toHaveLength(0);
  });

  it("creates a property only when the full address is present", async () => {
    const csvFull =
      "Name,AddressLine1,City,State,Zip\nFull Address Guy,123 Main St,Austin,TX,78701\n";
    const { batchId: b1, fetchText: f1 } = await makeReviewCustomerBatch(csvFull);
    await applyCustomerImportBatch(session, b1, {}, testDb.db, f1);
    const [c1] = await withCompany(session.companyId, (tx) => tx.select().from(customer).where(eq(customer.primaryName, "Full Address Guy")), testDb.db);
    const props1 = await withCompany(session.companyId, (tx) => tx.select().from(property).where(eq(property.customerId, c1!.id)), testDb.db);
    expect(props1).toHaveLength(1);
    expect(props1[0]?.addressLine1).toBe("123 Main St");

    const csvPartial = "Name,City\nPartial Address Guy,Austin\n";
    const { batchId: b2, fetchText: f2 } = await makeReviewCustomerBatch(csvPartial);
    await applyCustomerImportBatch(session, b2, {}, testDb.db, f2);
    const [c2] = await withCompany(session.companyId, (tx) => tx.select().from(customer).where(eq(customer.primaryName, "Partial Address Guy")), testDb.db);
    const props2 = await withCompany(session.companyId, (tx) => tx.select().from(property).where(eq(property.customerId, c2!.id)), testDb.db);
    expect(props2).toHaveLength(0);
  });

  it("skips a row with no name (missing name)", async () => {
    const csv = "Name,Phone\n,512-555-0100\n";
    const { batchId, fetchText } = await makeReviewCustomerBatch(csv);
    const result = await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchText);
    expect(result.appliedCount).toBe(0);
    expect(result.unmatchedCount).toBe(1);
    expect(result.issues[0]?.reason).toBe("missing name");
  });

  it("'history' batches use the same customer field set/apply path as 'customers'", async () => {
    const csv = "Name,Phone\nHistorical Customer,512-555-0188\n";
    const { batchId, fetchText } = await makeReviewCustomerBatch(csv, "history");
    const result = await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);
    const [row] = await withCompany(session.companyId, (tx) => tx.select().from(customer).where(eq(customer.primaryName, "Historical Customer")), testDb.db);
    expect(row?.smsConsentBasis).toBe("none");
  });

  it("never applies a customer batch before it reaches 'review' (US4-AS1)", async () => {
    const { batchId } = await createImportBatch(session, { type: "customers", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runCustomerMapping(session, batchId, testDb.db, async () => "Name\nA\n");
    await expect(applyCustomerImportBatch(session, batchId, {}, testDb.db, async () => "Name\nA\n")).rejects.toThrow(
      /must be in "review" status/,
    );
  });
});

describe("soft-deleted rows never interfere (isNull deletedAt scoping used elsewhere)", () => {
  it("sanity: imported customers are not soft-deleted on creation", async () => {
    const csv = "Name\nFresh Import\n";
    const { batchId, fetchText } = await makeReviewCustomerBatch(csv);
    await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchText);
    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(customer).where(and(eq(customer.primaryName, "Fresh Import"), isNull(customer.deletedAt))),
      testDb.db,
    );
    expect(row).toBeDefined();
  });
});
