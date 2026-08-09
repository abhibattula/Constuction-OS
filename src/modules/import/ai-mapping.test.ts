/**
 * AI mapping refinement path (T067/T068, code review fix round 1,
 * IMPORTANT 7a): `runMapping`'s `hasIntegration("anthropic")` branch,
 * exercised end to end against the REAL `aiCall` gateway (constitution II)
 * with only the Anthropic SDK mocked — same pattern as
 * src/modules/ai/client.test.ts — so this proves a genuine `ai_event` row
 * (kind `import_mapping`) is written, the AI suggestion only fills the
 * GAP the deterministic heuristic left, and `confirmMapping` records the
 * correct `accepted`/`edited` disposition on that real row.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { messagesCreate, mockEnv } = vi.hoisted(() => ({
  messagesCreate: vi.fn(),
  mockEnv: { ANTHROPIC_API_KEY: undefined as string | undefined },
}));

// Mock the SDK entirely — no network (same as src/modules/ai/client.test.ts).
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function MockAnthropic(this: { messages: unknown }) {
    this.messages = { create: messagesCreate };
  }),
}));

vi.mock("@/lib/env", async () => {
  const actual = await vi.importActual<typeof import("@/lib/env")>("@/lib/env");
  return {
    ...actual,
    env: mockEnv,
    hasIntegration: (name: string, source: unknown = mockEnv) =>
      name === "anthropic" ? Boolean((source as typeof mockEnv).ANTHROPIC_API_KEY) : actual.hasIntegration(name as never, source as never),
  };
});

// Imported AFTER the mocks above are registered.
import { withCompany, withoutTenant } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  confirmPriceBookMapping,
  createImportBatch,
  getImportBatch,
  runPriceBookMapping,
  type ImportMappingRecord,
} from "./index";

let testDb: TestDb;
let session: Session;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Uniform Roofing", slug: "uniform-roofing-ai-mapping" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [u] = await tx.insert(appUser).values({ companyId, email: "owner@uniform-roofing.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return u!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.ANTHROPIC_API_KEY = "sk-test-key";
});

afterEach(() => {
  mockEnv.ANTHROPIC_API_KEY = undefined;
});

/**
 * Headers deliberately chosen so the deterministic heuristic maps `name`
 * (via the "description" alias) and `unitCost` (via the "price" alias) but
 * leaves the REQUIRED `unit` field unmapped — "Sizing" shares no exact or
 * fuzzy overlap with `unit`'s key/label/aliases ("unit", "uom", "unit of
 * measure"), so this is a genuine gap only the AI path can fill.
 */
const CSV_WITH_A_MAPPING_GAP = "Description,Price,Sizing\nGap Fill Item,25.00,bundle\n";

function mockAiTextResponse(json: unknown): void {
  messagesCreate.mockResolvedValueOnce({
    content: [{ type: "text", text: JSON.stringify(json) }],
    usage: { input_tokens: 42, output_tokens: 7 },
  });
}

describe("runMapping — AI gap-fill path", () => {
  it("calls aiCall kind 'import_mapping' ONLY when the heuristic left a required field unmapped, writes a real ai_event row, and merges the AI's suggestion into the gap WITHOUT overriding the heuristic's own matches", async () => {
    mockAiTextResponse({ mapping: { unit: "Sizing" } });

    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const result = await runPriceBookMapping(session, batchId, testDb.db, async () => CSV_WITH_A_MAPPING_GAP);
    expect(result.status).toBe("mapping");

    // The AI was actually called — proves the gap-fill branch, not the
    // zero-env heuristic-only fallback, ran.
    expect(messagesCreate).toHaveBeenCalledTimes(1);

    const row = await getImportBatch(session, batchId, testDb.db);
    const mapping = row?.mapping as ImportMappingRecord;
    expect(mapping.source).toBe("ai");
    expect(mapping.fieldMapping.name).toBe("Description"); // heuristic's own match, untouched
    expect(mapping.fieldMapping.unitCost).toBe("Price"); // heuristic's own match, untouched
    expect(mapping.fieldMapping.unit).toBe("Sizing"); // AI-filled gap
    expect(mapping.missingRequiredFields).toEqual([]);
    expect(mapping.aiEventId).toBeTruthy();

    // A genuine ai_event row, governed exactly like every other AI
    // pipeline (constitution II) — pending until a human reviews it.
    const [event] = await withCompany(session.companyId, (tx) => tx.select().from(aiEvent).where(eq(aiEvent.id, mapping.aiEventId!)), testDb.db);
    expect(event).toBeDefined();
    expect(event?.kind).toBe("import_mapping");
    expect(event?.disposition).toBe("pending");
    expect((event?.output as { mapping: Record<string, string | null> })?.mapping.unit).toBe("Sizing");
  });

  it("never lets the AI invent a header that doesn't exist in the file", async () => {
    mockAiTextResponse({ mapping: { unit: "A Header That Does Not Exist" } });

    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runPriceBookMapping(session, batchId, testDb.db, async () => CSV_WITH_A_MAPPING_GAP);

    const row = await getImportBatch(session, batchId, testDb.db);
    const mapping = row?.mapping as ImportMappingRecord;
    // The invented header is rejected — unit stays unmapped, still
    // reported as missing (never silently accepted).
    expect(mapping.fieldMapping.unit).toBeNull();
    expect(mapping.missingRequiredFields).toContain("unit");
  });

  it("is never called when the heuristic alone already maps every required field (deterministic path stays authoritative)", async () => {
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const fullyMatchedCsv = "Name,Unit,Cost\nFully Matched Item,ea,5\n";
    const result = await runPriceBookMapping(session, batchId, testDb.db, async () => fullyMatchedCsv);
    expect(result.status).toBe("mapping");
    expect(messagesCreate).not.toHaveBeenCalled();

    const row = await getImportBatch(session, batchId, testDb.db);
    expect((row?.mapping as ImportMappingRecord).source).toBe("heuristic");
  });

  it("falls back to the heuristic-only mapping (never fails the batch) when the AI call itself errors", async () => {
    messagesCreate.mockRejectedValueOnce(new Error("simulated Anthropic outage"));

    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    const result = await runPriceBookMapping(session, batchId, testDb.db, async () => CSV_WITH_A_MAPPING_GAP);

    expect(result.status).toBe("mapping"); // never "failed" — AI is never load-bearing
    const row = await getImportBatch(session, batchId, testDb.db);
    const mapping = row?.mapping as ImportMappingRecord;
    expect(mapping.source).toBe("heuristic");
    expect(mapping.missingRequiredFields).toContain("unit"); // the gap is still visibly unmapped, not silently guessed
  });
});

describe("confirmMapping — records the AI suggestion's disposition on the real ai_event row", () => {
  async function proposeAiMapping(): Promise<{ batchId: string; aiEventId: string }> {
    mockAiTextResponse({ mapping: { unit: "Sizing" } });
    const { batchId } = await createImportBatch(session, { type: "price_book", fileUrl: `${session.companyId}/import/file.csv`, contentType: "text/csv" }, testDb.db);
    await runPriceBookMapping(session, batchId, testDb.db, async () => CSV_WITH_A_MAPPING_GAP);
    const row = await getImportBatch(session, batchId, testDb.db);
    const mapping = row?.mapping as ImportMappingRecord;
    return { batchId, aiEventId: mapping.aiEventId! };
  }

  it("'accepted' when the human confirms the mapping VERBATIM as the AI proposed it", async () => {
    const { batchId, aiEventId } = await proposeAiMapping();

    await confirmPriceBookMapping(session, batchId, { name: "Description", kind: null, unit: "Sizing", unitCost: "Price", markup: null, sku: null }, testDb.db);

    const [event] = await withCompany(session.companyId, (tx) => tx.select({ disposition: aiEvent.disposition }).from(aiEvent).where(eq(aiEvent.id, aiEventId)), testDb.db);
    expect(event?.disposition).toBe("accepted");
  });

  it("'edited' when the human changes at least one field from what the AI proposed", async () => {
    const { batchId, aiEventId } = await proposeAiMapping();

    // Human overrides the AI-suggested "unit" mapping with a different
    // column than the AI proposed (still a valid choice — just not what
    // the AI said).
    const csvHeaders = CSV_WITH_A_MAPPING_GAP.split("\n")[0]!.split(",");
    expect(csvHeaders).toContain("Sizing");
    await confirmPriceBookMapping(
      session,
      batchId,
      { name: "Description", kind: null, unit: "Price", unitCost: "Sizing", markup: null, sku: null },
      testDb.db,
    );

    const [event] = await withCompany(session.companyId, (tx) => tx.select({ disposition: aiEvent.disposition }).from(aiEvent).where(eq(aiEvent.id, aiEventId)), testDb.db);
    expect(event?.disposition).toBe("edited");
  });
});
