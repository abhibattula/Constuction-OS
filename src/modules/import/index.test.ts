/**
 * Import engine (T067), on real Postgres (pglite, zero env vars). Covers
 * the parse/mapping heuristics as pure functions, then the full batch
 * state machine (uploaded -> mapping -> review -> applied) against the
 * price-book applier, with `fetchText` injected so no real R2 call is ever
 * made (zero-env: the deterministic heuristic path is fully sufficient —
 * ANTHROPIC_API_KEY is never set here either).
 */
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { costComponentsForKind, priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  applyImportBatch,
  applyPriceBookImportBatch,
  confirmPriceBookMapping,
  createImportBatch,
  getImportBatch,
  getLastApplyAudit,
  ImportDomainError,
  matchHeaders,
  parseCsv,
  PRICE_BOOK_IMPORT_FIELDS,
  runPriceBookMapping,
  type ApplyRowFn,
  type ImportMappingRecord,
  type ImportTargetField,
} from "./index";

describe("parseCsv", () => {
  it("parses a simple header + rows", () => {
    const result = parseCsv("name,unit,cost\nShingle Bundle,bundle,35.00\nFelt Roll,roll,20\n");
    expect(result.headers).toEqual(["name", "unit", "cost"]);
    expect(result.rows).toEqual([
      ["Shingle Bundle", "bundle", "35.00"],
      ["Felt Roll", "roll", "20"],
    ]);
  });

  it("handles quoted fields with embedded commas and escaped quotes", () => {
    const result = parseCsv('name,note\n"Smith, John","says ""hi"""\n');
    expect(result.rows).toEqual([["Smith, John", 'says "hi"']]);
  });

  it("handles quoted fields with embedded newlines", () => {
    const result = parseCsv('name,note\n"Multi","line one\nline two"\n');
    expect(result.rows).toEqual([["Multi", "line one\nline two"]]);
  });

  it("handles CRLF line endings", () => {
    const result = parseCsv("a,b\r\n1,2\r\n3,4\r\n");
    expect(result.headers).toEqual(["a", "b"]);
    expect(result.rows).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("drops a trailing blank line rather than returning a spurious empty row", () => {
    const result = parseCsv("a,b\n1,2\n");
    expect(result.rows).toEqual([["1", "2"]]);
  });

  it("handles a file with no trailing newline", () => {
    const result = parseCsv("a,b\n1,2");
    expect(result.rows).toEqual([["1", "2"]]);
  });

  it("returns empty headers/rows for an empty string", () => {
    expect(parseCsv("")).toEqual({ headers: [], rows: [] });
  });

  it("returns headers with zero rows for a header-only file", () => {
    expect(parseCsv("a,b,c\n")).toEqual({ headers: ["a", "b", "c"], rows: [] });
  });

  it("trims header whitespace", () => {
    const result = parseCsv(" name , unit \nShingle,bundle\n");
    expect(result.headers).toEqual(["name", "unit"]);
  });
});

describe("matchHeaders", () => {
  it("matches headers to target fields via exact normalized match", () => {
    const result = matchHeaders(["Name", "Unit Cost ($)", "SKU"], PRICE_BOOK_IMPORT_FIELDS);
    expect(result.mapping.name).toBe("Name");
    expect(result.mapping.unitCost).toBe("Unit Cost ($)");
    expect(result.mapping.sku).toBe("SKU");
    expect(result.missingRequiredFields).toEqual(["unit"]);
  });

  it("matches via alias and fuzzy substring fallback", () => {
    const result = matchHeaders(["Item Name", "UOM", "Rate"], PRICE_BOOK_IMPORT_FIELDS);
    expect(result.mapping.name).toBe("Item Name");
    expect(result.mapping.unit).toBe("UOM");
    expect(result.mapping.unitCost).toBe("Rate");
  });

  it("never double-claims a header for two fields", () => {
    const fields: ImportTargetField[] = [
      { key: "a", label: "A", required: false, aliases: ["cost"] },
      { key: "b", label: "B", required: false, aliases: ["cost"] },
    ];
    const result = matchHeaders(["cost"], fields);
    const claimants = [result.mapping.a, result.mapping.b].filter((v) => v === "cost");
    expect(claimants).toHaveLength(1);
  });

  it("lists unmatched headers and missing required fields", () => {
    const result = matchHeaders(["Some Random Column"], PRICE_BOOK_IMPORT_FIELDS);
    expect(result.unmatchedHeaders).toEqual(["Some Random Column"]);
    expect(result.missingRequiredFields.sort()).toEqual(["name", "unit", "unitCost"].sort());
  });
});

let testDb: TestDb;
let session: Session;

async function fetchTextFor(csv: string): Promise<(fileUrl: string) => Promise<string>> {
  return async () => csv;
}

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Lima Roofing", slug: "lima-roofing-import" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@lima-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      return user!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
});

afterAll(async () => {
  await testDb.close();
});

describe("createImportBatch", () => {
  it("rejects a non-CSV content type with an honest message (XLSX out of scope)", async () => {
    await expect(
      createImportBatch(
        session,
        {
          type: "price_book",
          fileUrl: `${session.companyId}/import/file.csv`,
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
        testDb.db,
      ),
    ).rejects.toThrow(/only CSV import is supported/);
  });

  it("rejects a storage key outside the calling tenant's own import/ prefix (polish audit C2)", async () => {
    // A key lifted from ANOTHER tenant's export bundle (keys are published
    // there verbatim) must never be accepted — runMapping would read it
    // straight out of the shared bucket, outside RLS.
    await expect(
      createImportBatch(session, { type: "price_book", fileUrl: "00000000-0000-4000-8000-00000000beef/import/theirs.csv", contentType: "text/csv" }, testDb.db),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Same-tenant key but a non-import purpose is refused too.
    await expect(
      createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/document/contract.pdf`, contentType: "text/csv" }, testDb.db),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("creates a batch in 'uploaded' status", async () => {
    const { batchId } = await createImportBatch(
      session,
      { type: "price_book", fileUrl: `${session.companyId}/import/x.csv`, contentType: "text/csv" },
      testDb.db,
    );
    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("uploaded");
    expect(row?.type).toBe("price_book");
  });
});

describe("runMapping (uploaded -> mapping | failed)", () => {
  it("parses the CSV, proposes a heuristic mapping, and records row_count (fetchText injected)", async () => {
    const { batchId } = await createImportBatch(
      session,
      { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" },
      testDb.db,
    );

    const csv = "Name,Unit,Cost\nA,ea,1\nB,ea,2\n";
    const result = await runPriceBookMapping(session, batchId, testDb.db, async () => csv);
    expect(result.status).toBe("mapping");

    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("mapping");
    expect(row?.rowCount).toBe(2);
  });

  it("fails the batch with a readable message when the file can't be fetched (e.g. R2 not configured)", async () => {
    const { batchId } = await createImportBatch(
      session,
      { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" },
      testDb.db,
    );
    // Default fetchText (getObjectText) throws because R2 is not configured (zero env vars).
    await runPriceBookMapping(session, batchId, testDb.db);
    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/Could not read the uploaded file/);
  });

  it("fails with an honest message for a zip/xlsx-shaped payload sneaking past the content-type check", async () => {
    const { batchId } = await createImportBatch(
      session,
      { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" },
      testDb.db,
    );
    const { runMapping } = await import("./index");
    const result = await runMapping({
      session,
      batchId,
      targetFields: PRICE_BOOK_IMPORT_FIELDS,
      fetchText: await fetchTextFor("PKbinarycontent"),
      db: testDb.db,
    });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Excel/);
  });

  it("proposes a heuristic mapping from an injected fetchText", async () => {
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(
      session,
      { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" },
      testDb.db,
    );
    const csv = "Name,Kind,Unit,Unit Cost,SKU\nShingle Bundle,material,bundle,35.00,SH-1\n";
    const result = await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => csv, db: testDb.db });
    expect(result.status).toBe("mapping");

    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.rowCount).toBe(1);
    const mapping = row?.mapping as ImportMappingRecord;
    expect(mapping.fieldMapping.name).toBe("Name");
    expect(mapping.fieldMapping.unit).toBe("Unit");
    expect(mapping.source).toBe("heuristic"); // no AI configured (zero env)
  });

  it("code review fix round 1, IMPORTANT 3: is a no-op (never overwrites) when the batch has already moved past 'uploaded' — simulates a late/duplicate Inngest delivery arriving after a human already confirmed the mapping", async () => {
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const originalCsv = "Name,Unit,Cost\nOriginal Row,ea,1\n";
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => originalCsv, db: testDb.db });
    await confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost" }, testDb.db);

    const beforeRow = await getImportBatch(session, batchId, testDb.db);
    expect(beforeRow?.status).toBe("review");
    const humanConfirmedMapping = beforeRow?.mapping as ImportMappingRecord;
    expect(humanConfirmedMapping.source).toBe("human");

    // A late/duplicate delivery re-runs mapping against a DIFFERENT file
    // content (proving it never re-parsed/overwrote — if the guard were
    // missing, rowCount and mapping.fieldMapping would reflect THIS csv).
    const staleReplayCsv = "Name,Unit,Cost,SKU\nReplayed Row,ea,2,SKU-X\nSecond Row,ea,3,SKU-Y\n";
    const result = await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => staleReplayCsv, db: testDb.db });
    expect(result.status).toBe("skipped");

    const afterRow = await getImportBatch(session, batchId, testDb.db);
    expect(afterRow?.status).toBe("review"); // unchanged — never knocked back to "mapping"
    expect(afterRow?.rowCount).toBe(1); // unchanged — never re-parsed from the replay's 2 rows
    expect(afterRow?.mapping).toEqual(humanConfirmedMapping); // the human's confirmed mapping is untouched
  });

  it("is also a no-op against an already-'applied' batch", async () => {
    const { runMapping } = await import("./index");
    const csv = "Name,Unit,Cost\nApplied Row,ea,1\n";
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => csv, db: testDb.db });
    await confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost" }, testDb.db);
    await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, async () => csv);

    const result = await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => "Name\nOther\n", db: testDb.db });
    expect(result.status).toBe("skipped");

    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("applied");
  });
});

describe("confirmMapping (mapping -> review)", () => {
  it("refuses when a required field is left unmapped", async () => {
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => "Name\nShingle\n", db: testDb.db });

    await expect(confirmPriceBookMapping(session, batchId, { name: "Name" }, testDb.db)).rejects.toThrow(/Map every required field/);
  });

  it("refuses when the batch is not in 'mapping' status", async () => {
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    // Still "uploaded" — runMapping never ran.
    await expect(confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost" }, testDb.db)).rejects.toThrow(
      /must be in "mapping" status/,
    );
  });

  it("advances to 'review' with a valid mapping", async () => {
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runMapping({
      session,
      batchId,
      targetFields: PRICE_BOOK_IMPORT_FIELDS,
      fetchText: async () => "Name,Unit,Cost\nShingle,bundle,35\n",
      db: testDb.db,
    });
    await confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost" }, testDb.db);
    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("review");
  });
});

describe("applyPriceBookImportBatch (review -> applied) — US4-AS1: nothing applies unreviewed", () => {
  /** Builds a batch through uploaded->mapping->review with `csv`'s Name/Unit/Cost (and, if present, Kind) columns mapped. Returns the batch id AND an equivalent fetchText, since `applyPriceBookImportBatch` re-fetches+re-parses the same file at apply time (src/modules/import/index.ts's docstring). */
  async function makeReviewBatch(csv: string, includeKind = false): Promise<{ batchId: string; fetchText: () => Promise<string> }> {
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const fetchText = async () => csv;
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText, db: testDb.db });
    const mapping: Record<string, string | null> = { name: "Name", unit: "Unit", unitCost: "Cost" };
    if (includeKind) mapping.kind = "Kind";
    await confirmPriceBookMapping(session, batchId, mapping, testDb.db);
    return { batchId, fetchText };
  }

  it("refuses to apply a batch still in 'mapping' status (never applies unreviewed)", async () => {
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => "Name,Unit,Cost\nA,ea,1\n", db: testDb.db });

    const { applyImportBatch, applyPriceBookImportRow } = await import("./index");
    await expect(
      applyImportBatch({
        session,
        batchId,
        targetFields: PRICE_BOOK_IMPORT_FIELDS,
        applyRow: applyPriceBookImportRow,
        // Direct callers must construct their OWN per-run context (review
        // finding 13) — the cache can never ride a shared options constant.
        options: { duplicateStrategy: "skip" as const, duplicateCache: { map: null } },
        fetchText: async () => "Name,Unit,Cost\nA,ea,1\n",
        db: testDb.db,
      }),
    ).rejects.toThrow(/must be in "review" status/);
  });

  it("refuses for a non-owner_office session", async () => {
    const salesUserId = await withCompany(
      session.companyId,
      async (tx) => {
        const [u] = await tx
          .insert(appUser)
          .values({ companyId: session.companyId, email: "sales@lima-roofing.test", name: "Sales", role: "sales" })
          .returning({ id: appUser.id });
        return u!.id;
      },
      testDb.db,
    );
    const salesSession: Session = { userId: salesUserId, companyId: session.companyId, role: "sales" };

    const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nA,ea,1\n");
    await expect(
      applyPriceBookImportBatch(salesSession, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText),
    ).rejects.toThrow(/owner\/office/);
  });

  it("applies valid rows, creates price_book_item rows with origin 'imported' and baseline_labeled false", async () => {
    const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nTest Shingle XYZ,bundle,35.00\n");
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);
    expect(result.unmatchedCount).toBe(0);

    const [item] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(priceBookItem).where(and(eq(priceBookItem.name, "Test Shingle XYZ"), isNull(priceBookItem.deletedAt))),
      testDb.db,
    );
    expect(item?.origin).toBe("imported");
    expect(item?.baselineLabeled).toBe(false);
    expect(item?.unitCostCents).toBe(3500);
    expect(item?.kind).toBe("material"); // kind column wasn't mapped -> blank -> defaults to "material" (not a failure)

    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("applied");
  });

  it("marks unknown kind/unit rows unmatched instead of guessing", async () => {
    const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nBad Unit Item,parsecs,10\n");
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    expect(result.appliedCount).toBe(0);
    expect(result.unmatchedCount).toBe(1);
    expect(result.issues[0]?.reason).toMatch(/unrecognized unit/);

    const audit = await getLastApplyAudit(session, batchId, testDb.db);
    expect(audit?.unmatchedCount).toBe(1);
    expect(audit?.issues[0]?.reason).toMatch(/unrecognized unit/);
  });

  it("normalizes common unit/kind aliases (e.g. 'square feet' -> sqft, 'materials' -> material)", async () => {
    const { batchId, fetchText } = await makeReviewBatch("Name,Kind,Unit,Cost\nAlias Item,materials,square feet,12\n", true);
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);

    const [item] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Alias Item")),
      testDb.db,
    );
    expect(item?.kind).toBe("material");
    expect(item?.unit).toBe("sqft");
  });

  /**
   * The THIRD `price_book_item` writer (Group C review finding 6).
   * Migration 0037 backfilled `waste_applies` once and then nothing set it
   * — a column that is right once and wrong from then on. Absent or
   * unrecognised stays `false`, which is research.md D7's important default
   * and the safe direction: waste applied to an item that does not take it
   * silently inflates a quantity.
   */
  describe("waste_applies (feature 002)", () => {
    async function importOne(csv: string, wasteHeader: string | null): Promise<boolean | undefined> {
      const { runMapping } = await import("./index");
      const { batchId } = await createImportBatch(
        session,
        { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" },
        testDb.db,
      );
      const fetchText = async () => csv;
      await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText, db: testDb.db });
      const mapping: Record<string, string | null> = { name: "Name", unit: "Unit", unitCost: "Cost" };
      if (wasteHeader) mapping.wasteApplies = wasteHeader;
      await confirmPriceBookMapping(session, batchId, mapping, testDb.db);
      const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
      expect(result.appliedCount).toBe(1);

      const name = csv.split("\n")[1]!.split(",")[0]!;
      const [item] = await withCompany(
        session.companyId,
        (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, name)),
        testDb.db,
      );
      return item?.wasteApplies;
    }

    it("reads a mapped column, in the spellings a spreadsheet actually uses", async () => {
      expect(await importOne("Name,Unit,Cost,Waste\nWaste Yes Item,sq,10,yes\n", "Waste")).toBe(true);
      expect(await importOne("Name,Unit,Cost,Waste\nWaste True Item,sq,10,TRUE\n", "Waste")).toBe(true);
      expect(await importOne("Name,Unit,Cost,Waste\nWaste One Item,sq,10,1\n", "Waste")).toBe(true);
    });

    it("stays FALSE for a blank cell, an unrecognised word, and a file with no such column at all", async () => {
      expect(await importOne("Name,Unit,Cost,Waste\nWaste Blank Item,sq,10,\n", "Waste")).toBe(false);
      expect(await importOne("Name,Unit,Cost,Waste\nWaste Maybe Item,sq,10,maybe\n", "Waste")).toBe(false);
      expect(await importOne("Name,Unit,Cost\nWaste Absent Item,sq,10\n", null)).toBe(false);
    });
  });

  it("rejects a non-blank, unrecognized kind rather than silently defaulting it", async () => {
    const { batchId, fetchText } = await makeReviewBatch("Name,Kind,Unit,Cost\nBad Kind Item,spaceship,ea,5\n", true);
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    expect(result.unmatchedCount).toBe(1);
    expect(result.issues[0]?.reason).toMatch(/unrecognized kind/);
  });

  describe("parseDollarsToCents (code review fix round 1, IMPORTANT 5: strict string-based parser)", () => {
    /** RFC-4180-quotes any field containing a comma/quote — the cost values under test here (e.g. "1,234.56") are NOT safe to splice unescaped into a hand-built CSV row, since an unquoted comma is a field separator. */
    function csvField(value: string): string {
      return /[,"\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
    }

    async function applyOneCostRow(cost: string, itemName: string): Promise<Awaited<ReturnType<typeof applyPriceBookImportBatch>>> {
      const csv = `Name,Unit,Cost\n${csvField(itemName)},ea,${csvField(cost)}\n`;
      const { batchId, fetchText } = await makeReviewBatch(csv);
      return applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    }

    it("parses a plain amount", async () => {
      const result = await applyOneCostRow("35.00", "Cost Test Plain");
      expect(result.appliedCount).toBe(1);
      const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Cost Test Plain")), testDb.db);
      expect(item?.unitCostCents).toBe(3500);
    });

    it("parses a correctly comma-grouped thousands amount", async () => {
      const result = await applyOneCostRow("1,234.56", "Cost Test Thousands");
      expect(result.appliedCount).toBe(1);
      const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Cost Test Thousands")), testDb.db);
      expect(item?.unitCostCents).toBe(123456);
    });

    it("parses a leading $ amount", async () => {
      const result = await applyOneCostRow("$42.50", "Cost Test Dollar Sign");
      expect(result.appliedCount).toBe(1);
      const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Cost Test Dollar Sign")), testDb.db);
      expect(item?.unitCostCents).toBe(4250);
    });

    it("REJECTS a European decimal-comma amount ('12,34') instead of silently multiplying by 100x", async () => {
      const result = await applyOneCostRow("12,34", "Cost Test Euro");
      expect(result.appliedCount).toBe(0);
      expect(result.unmatchedCount).toBe(1);
      expect(result.issues[0]?.reason).toMatch(/invalid unit cost/);
    });

    it("REJECTS exponential notation ('1e3')", async () => {
      const result = await applyOneCostRow("1e3", "Cost Test Exponent");
      expect(result.unmatchedCount).toBe(1);
      expect(result.issues[0]?.reason).toMatch(/invalid unit cost/);
    });

    it("REJECTS hex notation ('0x10')", async () => {
      const result = await applyOneCostRow("0x10", "Cost Test Hex");
      expect(result.unmatchedCount).toBe(1);
      expect(result.issues[0]?.reason).toMatch(/invalid unit cost/);
    });

    it("REJECTS an incorrectly-grouped thousands separator ('1,23')", async () => {
      const result = await applyOneCostRow("1,23", "Cost Test Bad Grouping");
      expect(result.unmatchedCount).toBe(1);
    });

    it("REJECTS 3+ decimal places rather than rounding ambiguously ('1.005')", async () => {
      const result = await applyOneCostRow("1.005", "Cost Test Three Decimals");
      expect(result.unmatchedCount).toBe(1);
      expect(result.issues[0]?.reason).toMatch(/invalid unit cost/);
    });

    it("parses exactly 2 decimal places with exact integer arithmetic (no float rounding artifact)", async () => {
      const result = await applyOneCostRow("1.99", "Cost Test Two Decimals");
      expect(result.appliedCount).toBe(1);
      const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Cost Test Two Decimals")), testDb.db);
      expect(item?.unitCostCents).toBe(199);
    });

    it("REJECTS a negative amount", async () => {
      const result = await applyOneCostRow("-5.00", "Cost Test Negative");
      expect(result.unmatchedCount).toBe(1);
    });
  });

  describe("markup parsing (code review fix round 1, IMPORTANT 6)", () => {
    it("a non-blank, unparseable markup still APPLIES the row (name/unit/cost were fine) but records an issue rather than silently discarding it", async () => {
      const { runMapping } = await import("./index");
      const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
      const csv = "Name,Unit,Cost,Markup\nMarkup Test Item,ea,10,not-a-percent\n";
      await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => csv, db: testDb.db });
      await confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost", markup: "Markup" }, testDb.db);

      const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, async () => csv);
      expect(result.appliedCount).toBe(1); // applied, not skipped
      expect(result.unmatchedCount).toBe(0); // never counted as unmatched — it DID apply
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]?.applied).toBe(true);
      expect(result.issues[0]?.reason).toMatch(/unrecognized markup/);

      const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Markup Test Item")), testDb.db);
      expect(item).toBeDefined();
      expect(item?.defaultMarkupBps).toBeNull();

      const audit = await getLastApplyAudit(session, batchId, testDb.db);
      expect(audit?.appliedCount).toBe(1);
      expect(audit?.unmatchedCount).toBe(0);
    });

    it("a blank markup applies silently with no issue (absence is not a parse failure)", async () => {
      const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nNo Markup Item,ea,10\n");
      const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
      expect(result.appliedCount).toBe(1);
      expect(result.issues).toHaveLength(0);
    });

    it("a valid markup parses and applies with no issue", async () => {
      const { runMapping } = await import("./index");
      const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
      const csv = "Name,Unit,Cost,Markup\nGood Markup Item,ea,10,15\n";
      await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText: async () => csv, db: testDb.db });
      await confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost", markup: "Markup" }, testDb.db);
      const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, async () => csv);
      expect(result.appliedCount).toBe(1);
      expect(result.issues).toHaveLength(0);

      const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Good Markup Item")), testDb.db);
      expect(item?.defaultMarkupBps).toBe(1500);
    });
  });

  it("duplicate names default to 'skip'", async () => {
    const csv = "Name,Unit,Cost\nDup Shingle,ea,10\nDup Shingle,ea,20\n";
    const { batchId, fetchText } = await makeReviewBatch(csv);
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);
    expect(result.unmatchedCount).toBe(1);
    expect(result.issues[0]?.reason).toMatch(/duplicate/);
  });

  it("with duplicateStrategy 'update', updates the existing item in place and audits it", async () => {
    const first = await makeReviewBatch("Name,Unit,Cost\nUpdatable Item,ea,10\n");
    await applyPriceBookImportBatch(session, first.batchId, { duplicateStrategy: "skip" }, testDb.db, first.fetchText);

    const second = await makeReviewBatch("Name,Unit,Cost\nUpdatable Item,ea,15\n");
    const result = await applyPriceBookImportBatch(session, second.batchId, { duplicateStrategy: "update" }, testDb.db, second.fetchText);
    expect(result.appliedCount).toBe(1);
    expect(result.unmatchedCount).toBe(0);

    const items = await withCompany(
      session.companyId,
      (tx) => tx.select().from(priceBookItem).where(and(eq(priceBookItem.name, "Updatable Item"), isNull(priceBookItem.deletedAt))),
      testDb.db,
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.unitCostCents).toBe(1500);
  });

  /**
   * `docs/known-limitations.md` 5.7 / 7.17. An imported cost is the
   * contractor's OWN number, so an update-in-place over one of the 15
   * seeded rows has to retire the industry-baseline label with it —
   * otherwise the contractor's real price still trips the FR-008 block,
   * which is the exact friction US4 exists to remove.
   */
  async function seedLabeledBaselineItem(name: string): Promise<string> {
    return withCompany(
      session.companyId,
      async (tx) => {
        const [row] = await tx
          .insert(priceBookItem)
          .values({
            companyId: session.companyId,
            kind: "material",
            name,
            unit: "ea",
            unitCostCents: 1000,
            ...costComponentsForKind("material", 1000),
            origin: "baseline",
            baselineLabeled: true,
          })
          .returning({ id: priceBookItem.id });
        return row!.id;
      },
      testDb.db,
    );
  }

  it("an update-in-place over a labeled-baseline row clears baseline_labeled and audits the clear", async () => {
    const itemId = await seedLabeledBaselineItem("Seeded Ridge Cap");

    const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nSeeded Ridge Cap,ea,22.50\n");
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "update" }, testDb.db, fetchText);
    expect(result.appliedCount).toBe(1);

    const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.id, itemId)), testDb.db);
    expect(item?.unitCostCents).toBe(2250);
    expect(item?.baselineLabeled).toBe(false);
    // Provenance is how the row ENTERED the catalog and is not rewritten by
    // a later import (same ruling as `updatePriceBookItem`).
    expect(item?.origin).toBe("baseline");

    const updates = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityId, itemId), eq(auditLog.action, "updated"))),
      testDb.db,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]!.previousValue).toMatchObject({ baselineLabeled: true, unitCostCents: 1000 });
    expect(updates[0]!.newValue).toMatchObject({ baselineLabeled: false, unitCostCents: 2250, importUpdated: true });
  });

  it("CONTROL: the same file under 'skip' touches nothing — the row keeps its label", async () => {
    // Proves the assertion above is capable of failing: the clear is a
    // property of the update path, not of merely naming a baseline row in a
    // CSV.
    const itemId = await seedLabeledBaselineItem("Seeded Drip Edge");

    const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nSeeded Drip Edge,ea,22.50\n");
    const result = await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    expect(result.unmatchedCount).toBe(1);

    const [item] = await withCompany(session.companyId, (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.id, itemId)), testDb.db);
    expect(item?.baselineLabeled).toBe(true);
    expect(item?.unitCostCents).toBe(1000);
  });

  it("an update-in-place over a row that was never labeled writes no baselineLabeled field at all", async () => {
    // The audit trail names the flag only on the write that actually
    // cleared it — an ordinary re-import must not restate it as if it had
    // been touched.
    const first = await makeReviewBatch("Name,Unit,Cost\nPlain Reimport Item,ea,10\n");
    await applyPriceBookImportBatch(session, first.batchId, { duplicateStrategy: "skip" }, testDb.db, first.fetchText);

    const second = await makeReviewBatch("Name,Unit,Cost\nPlain Reimport Item,ea,12\n");
    await applyPriceBookImportBatch(session, second.batchId, { duplicateStrategy: "update" }, testDb.db, second.fetchText);

    const [item] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(priceBookItem).where(and(eq(priceBookItem.name, "Plain Reimport Item"), isNull(priceBookItem.deletedAt))),
      testDb.db,
    );
    const updates = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityId, item!.id), eq(auditLog.action, "updated"))),
      testDb.db,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]!.newValue).not.toHaveProperty("baselineLabeled");
  });

  it("rejects re-applying an already-applied batch (status is no longer 'review')", async () => {
    const { batchId, fetchText } = await makeReviewBatch("Name,Unit,Cost\nOnce Only,ea,1\n");
    await applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText);
    await expect(
      applyPriceBookImportBatch(session, batchId, { duplicateStrategy: "skip" }, testDb.db, fetchText),
    ).rejects.toThrow(/must be in "review" status/);
  });

  it("code review fix round 1, IMPORTANT 2: a mid-chunk failure reports the TRUE (committed-only) applied count — earlier rows in the SAME chunk that were mutated in-memory before the throw must not be counted, since the whole chunk's transaction rolled back with them", async () => {
    const csv = "Name,Unit,Cost\nRow One,ea,1\nRow Two BOOM,ea,2\nRow Three,ea,3\n";
    const { runMapping } = await import("./index");
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const fetchText = async () => csv;
    await runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText, db: testDb.db });
    await confirmPriceBookMapping(session, batchId, { name: "Name", unit: "Unit", unitCost: "Cost" }, testDb.db);

    // All 3 rows land in ONE chunk (well under IMPORT_APPLY_CHUNK_SIZE=500).
    // Row 0 "applies" (mutates the chunk-local counter) BEFORE row 1 throws
    // — with the bug, that row-0 increment would have leaked into the
    // outer appliedCount even though row 1's throw rolls back the WHOLE
    // chunk transaction, including row 0's own (never-committed) insert.
    const throwingApplyRow: ApplyRowFn<Record<string, never>> = async (_tx, _session, row) => {
      if (row.name?.includes("BOOM")) {
        throw new Error("simulated mid-chunk failure");
      }
      return { ok: true };
    };

    await expect(
      applyImportBatch({
        session,
        batchId,
        targetFields: PRICE_BOOK_IMPORT_FIELDS,
        applyRow: throwingApplyRow,
        options: {},
        fetchText,
        db: testDb.db,
      }),
    ).rejects.toThrow(/failed partway through \(after 0 row\(s\) applied\)/);

    const row = await getImportBatch(session, batchId, testDb.db);
    expect(row?.status).toBe("failed");
    // The bug would have reported 1 here (row 0's in-memory-only "applied"
    // count) even though row 0's insert was rolled back along with row 1's
    // throw — zero rows genuinely committed.
    expect(row?.unmatchedCount).toBe(0);

    const audit = await getLastApplyAudit(session, batchId, testDb.db);
    expect(audit?.appliedCount).toBe(0);

    // Belt-and-suspenders: row 0 ("Row One") was never actually persisted.
    const items = await withCompany(
      session.companyId,
      (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.name, "Row One")),
      testDb.db,
    );
    expect(items).toHaveLength(0);
  });
});

describe("ImportDomainError", () => {
  it("carries a stable machine-readable code", () => {
    const err = new ImportDomainError("x", "invalid_status");
    expect(err.code).toBe("invalid_status");
    expect(err.name).toBe("ImportDomainError");
  });
});
