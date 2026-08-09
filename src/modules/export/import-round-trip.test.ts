/**
 * T072 (group-N-brief.md): import -> apply -> export round-trip
 * completeness, as a plain vitest test (real Postgres, pglite, zero env
 * vars) — independent of the gated e2e spec (e2e/export.spec.ts), so the
 * anti-lock-in completeness guarantee (FR-018) is proven even in
 * environments where the e2e suite never runs. Imports a small price-book
 * CSV, applies it (human-reviewed, per US4-AS1), builds an export bundle,
 * and asserts the bundle's price_book_items CSV/JSON contain the imported
 * rows BYTE-FAITHFULLY — not just "some row exists", but the exact
 * name/unit/cost/sku/origin values round-tripping unchanged.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  applyPriceBookImportBatch,
  confirmPriceBookMapping,
  createImportBatch,
  runPriceBookMapping,
} from "@/modules/import";
import { applyCustomerImportBatch, confirmCustomerMapping, runCustomerMapping } from "@/modules/import/customers";
import { buildExportBundle } from "./index";
import { readZip } from "./zip";

let testDb: TestDb;
let session: Session;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Tango Roofing", slug: "tango-roofing-round-trip" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [u] = await tx.insert(appUser).values({ companyId, email: "owner@tango-roofing.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return u!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("import -> apply -> export round trip", () => {
  it("an imported price book row is byte-faithfully present in the export bundle", async () => {
    const priceBookCsv = "Name,Kind,Unit,Unit Cost,Markup,SKU\nRound Trip Shingle Bundle,material,bundle,42.50,12.5,RT-SHINGLE-1\n";

    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const fetchPriceBookCsv = async () => priceBookCsv;
    await runPriceBookMapping(session, batchId, testDb.db, fetchPriceBookCsv);
    await confirmPriceBookMapping(
      session,
      batchId,
      { name: "Name", kind: "Kind", unit: "Unit", unitCost: "Unit Cost", markup: "Markup", sku: "SKU" },
      testDb.db,
    );
    const applyResult = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchPriceBookCsv);
    expect(applyResult.appliedCount).toBe(1);
    expect(applyResult.unmatchedCount).toBe(0);

    const { zip } = await buildExportBundle(session.companyId, testDb.db);
    const entries = readZip(zip);

    const csvEntry = entries.find((e) => e.name === "price_book_items/price_book_items.csv")!;
    const csvText = csvEntry.data.toString("utf-8");
    expect(csvText).toContain("Round Trip Shingle Bundle");
    expect(csvText).toContain("RT-SHINGLE-1");
    expect(csvText).toContain("4250"); // unit_cost_cents: 42.50 -> 4250
    expect(csvText).toContain("1250"); // markup_bps: 12.5% -> 1250 bps
    expect(csvText).toContain("imported"); // origin

    const jsonEntry = entries.find((e) => e.name === "price_book_items/price_book_items.json")!;
    const items = JSON.parse(jsonEntry.data.toString("utf-8")) as Array<{
      name: string;
      sku: string | null;
      unit: string;
      unitCostCents: number;
      defaultMarkupBps: number | null;
      origin: string;
      baselineLabeled: boolean;
    }>;
    const imported = items.find((i) => i.name === "Round Trip Shingle Bundle");
    expect(imported).toBeDefined();
    expect(imported).toMatchObject({
      name: "Round Trip Shingle Bundle",
      sku: "RT-SHINGLE-1",
      unit: "bundle",
      unitCostCents: 4250,
      defaultMarkupBps: 1250,
      origin: "imported",
      baselineLabeled: false,
    });
  });

  it("an imported customer row (TCPA-safe: sms_consent_basis 'none') is byte-faithfully present in the export bundle", async () => {
    const customerCsv = "Name,Phone,Email\nRound Trip Customer,512-555-0177,roundtrip@example.test\n";
    const { batchId } = await createImportBatch(session, { type: "customers", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const fetchCustomerCsv = async () => customerCsv;
    await runCustomerMapping(session, batchId, testDb.db, fetchCustomerCsv);
    await confirmCustomerMapping(session, batchId, { name: "Name", phone: "Phone", email: "Email" }, testDb.db);
    const applyResult = await applyCustomerImportBatch(session, batchId, {}, testDb.db, fetchCustomerCsv);
    expect(applyResult.appliedCount).toBe(1);

    const { zip } = await buildExportBundle(session.companyId, testDb.db);
    const entries = readZip(zip);
    const jsonEntry = entries.find((e) => e.name === "customers/customers.json")!;
    const customers = JSON.parse(jsonEntry.data.toString("utf-8")) as Array<{
      primaryName: string;
      phone: string | null;
      email: string | null;
      smsConsentBasis: string | null;
      smsOptOut: boolean;
    }>;
    const imported = customers.find((c) => c.primaryName === "Round Trip Customer");
    expect(imported).toBeDefined();
    expect(imported).toMatchObject({
      primaryName: "Round Trip Customer",
      phone: "512-555-0177",
      email: "roundtrip@example.test",
      smsConsentBasis: "none",
      smsOptOut: false,
    });
  });

  it("the import_batch itself (status applied, counts) is present in the export bundle's import_batches entity — the migration record is part of the exported completeness", async () => {
    const { zip } = await buildExportBundle(session.companyId, testDb.db);
    const entries = readZip(zip);
    const jsonEntry = entries.find((e) => e.name === "import_batches/import_batches.json")!;
    const batches = JSON.parse(jsonEntry.data.toString("utf-8")) as Array<{ status: string; type: string }>;
    expect(batches.some((b) => b.status === "applied" && b.type === "price_book")).toBe(true);
    expect(batches.some((b) => b.status === "applied" && b.type === "customers")).toBe(true);
  });
});
