/**
 * src/modules/ai/draft-estimate.ts (T037, group-H-brief.md binding
 * decision 6): "context -> aiCall -> validated lines". The Anthropic SDK is
 * mocked entirely (no network, zero env vars); the DB side runs against
 * real Postgres (pglite) via an injected `db` handle, proving the prompt
 * this module builds (system prompt, cache_control on the catalog block)
 * and its schema validation against the real `aiCall` gateway.
 */
import { eq } from "drizzle-orm";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { aiEvent } from "@/db/schema/ai";
import { company } from "@/db/schema/company";
import { withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import type { Session } from "@/lib/auth";

const { messagesCreate, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { ANTHROPIC_API_KEY: undefined as string | undefined };
  const hasIntegration = vi.fn((name: string) => {
    if (name === "anthropic") return Boolean(env.ANTHROPIC_API_KEY);
    return false;
  });
  return { messagesCreate: vi.fn(), mockEnv: env, mockHasIntegration: hasIntegration };
});

vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function MockAnthropic(this: { messages: unknown }) {
    this.messages = { create: messagesCreate };
  }),
}));

vi.mock("@/lib/env", async () => {
  const actual = await vi.importActual<typeof import("@/lib/env")>("@/lib/env");
  return { ...actual, env: mockEnv, hasIntegration: mockHasIntegration };
});

// Import AFTER the mocks above are registered.
import { AiUnavailableError } from "./client";
import { draftEstimateLines, type DraftEstimateLinesParams } from "./draft-estimate";

let testDb: TestDb;
let companyId: string;

function sessionFor(overrides: Partial<Session> = {}): Session {
  return { userId: "10000000-0000-4000-8000-000000000001", companyId, role: "owner_office", ...overrides };
}

const BASE_PARAMS: Omit<DraftEstimateLinesParams, "session" | "db"> = {
  jobType: "replacement",
  measurement: { squares: 20, ridge_ft: 40, waste_suggested_bps: 750 },
  // T100: no cost field — the type no longer has one, and the prompt builder projects the four it does.
  catalog: [{ id: "pb-1", name: "Architectural Shingle Bundle", kind: "material", unit: "bundle" }],
  assemblies: [
    {
      id: "asm-1",
      name: "Standard Replacement",
      jobType: "replacement",
      items: [{ priceBookItemId: "pb-1", quantityFormula: "ceil(squares * 3)", note: null }],
    },
  ],
};

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Draft Estimate Test Co", slug: "draft-estimate-test-co" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.ANTHROPIC_API_KEY = undefined;
});

describe("draftEstimateLines", () => {
  it("throws AiUnavailableError when ANTHROPIC_API_KEY is absent, without calling the SDK", async () => {
    await expect(draftEstimateLines({ ...BASE_PARAMS, session: sessionFor(), db: testDb.db })).rejects.toBeInstanceOf(
      AiUnavailableError,
    );
    expect(messagesCreate).not.toHaveBeenCalled();
  });

  it("sends the catalog as a cached content block and the instruction as a second, uncached block", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [
        {
          type: "text",
          text: JSON.stringify({ lines: [{ price_book_item_id: "pb-1", base_quantity: 60, rationale: "20 sq x 3 bundles/sq", confidence: "high" }] }),
        },
      ],
      usage: { input_tokens: 100, output_tokens: 20 },
    });

    await draftEstimateLines({ ...BASE_PARAMS, session: sessionFor(), db: testDb.db });

    expect(messagesCreate).toHaveBeenCalledTimes(1);
    const call = messagesCreate.mock.calls[0]![0];
    expect(call.model).toBe("claude-opus-5");
    expect(call.system).toMatch(/expert roofing estimator/i);
    expect(call.messages).toHaveLength(1);
    const [block0, block1] = call.messages[0].content;
    expect(block0.cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.parse(block0.text)).toMatchObject({ priceBook: [{ id: "pb-1" }] });
    expect(block1.cache_control).toBeUndefined();
    expect(JSON.parse(block1.text)).toMatchObject({ jobType: "replacement" });
  });

  it("returns the ai_event id and schema-validated proposed lines", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            lines: [{ price_book_item_id: "pb-1", base_quantity: 60, rationale: "20 sq x 3 bundles/sq", confidence: "high" }],
          }),
        },
      ],
      usage: { input_tokens: 100, output_tokens: 20 },
    });

    const result = await draftEstimateLines({ ...BASE_PARAMS, session: sessionFor(), db: testDb.db });

    expect(result.aiEventId).toBeTruthy();
    // The schema fills the fields the model omitted with their documented
    // defaults, so the caller never has to ask whether `line_type` was absent
    // or deliberately "standard".
    expect(result.lines).toEqual([
      {
        price_book_item_id: "pb-1",
        base_quantity: 60,
        quantity_basis: "assumption",
        line_type: "standard",
        measurement_refs: [],
        rationale: "20 sq x 3 bundles/sq",
        confidence: "high",
      },
    ]);
    expect(result.modifierCodesSuggested).toEqual([]);
    expect(result.conditionsObserved).toEqual({});
  });

  /**
   * REVIEW J LOW 2 — `ai_event.input_refs` IS THE RECORD OF WHAT WE ASKED THE
   * AI, AND IT MUST BE WHAT WENT OVER.
   *
   * `aiCall` stores this module's `input` as `input_refs`. It used to be handed
   * the caller's own objects, and `buildEstimateDraftPrompt` WITHHOLDS any
   * assembly formula that applies waste itself — so on exactly the companies
   * where that difference is the 10.6% overcharge, the governance record named
   * a formula the model never saw.
   *
   * `estimate.test.ts` pins that the prompt builder RETURNS the projection;
   * only this pins that the gateway is handed it. Mutation showed the gap:
   * putting `params` back in `input`'s place left that file green at 19.
   */
  it("records what went over as `input_refs` — the withheld formula and the projected measurement", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            lines: [{ price_book_item_id: "pb-1", base_quantity: 60, rationale: "20 sq x 3 bundles/sq", confidence: "high" }],
          }),
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    const { aiEventId } = await draftEstimateLines({
      ...BASE_PARAMS,
      // The un-migrated company: its own formula multiplies waste in, so the
      // prompt withholds it. And a caller-supplied measurement carrying a
      // private R2 storage key, which the projection drops.
      assemblies: [
        {
          ...BASE_PARAMS.assemblies[0]!,
          items: [{ priceBookItemId: "pb-1", quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)", note: null }],
        },
      ],
      measurement: {
        squares: 20,
        report_document_url: "company-uuid/report/9f2c-EagleView.pdf",
      } as unknown as DraftEstimateLinesParams["measurement"],
      session: sessionFor(),
      db: testDb.db,
    });

    const [row] = await withoutTenant(
      (tx) => tx.select({ inputRefs: aiEvent.inputRefs }).from(aiEvent).where(eq(aiEvent.id, aiEventId)),
      testDb.db,
    );
    const refs = row!.inputRefs as {
      measurement: Record<string, unknown>;
      assemblies: { items: { quantityFormula: string | null }[] }[];
    };

    // The formula the model was NOT shown is null in the record too.
    expect(refs.assemblies[0]!.items[0]!.quantityFormula).toBeNull();
    // Non-vacuity: the record is a real record of a real call.
    expect(refs.measurement.squares).toBe(20);
    expect(refs.measurement).not.toHaveProperty("report_document_url");
  });

  it("rejects a response that fails the output schema (e.g. missing price_book_item_id)", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ lines: [{ base_quantity: 5, rationale: "x", confidence: "high" }] }) }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    await expect(draftEstimateLines({ ...BASE_PARAMS, session: sessionFor(), db: testDb.db })).rejects.toThrow();
  });

  it("never invents a price: the model's output has no price field to trust, by construction", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [
        {
          type: "text",
          // Even if the model tried to smuggle a price in, the output
          // schema only picks the declared fields off each line — a
          // `price`/`cost` key here is simply dropped by z.object's default
          // strip mode.
          text: JSON.stringify({
            lines: [{ price_book_item_id: "pb-1", base_quantity: 60, rationale: "x", confidence: "high", price: 999999 }],
          }),
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    });

    const result = await draftEstimateLines({ ...BASE_PARAMS, session: sessionFor(), db: testDb.db });
    expect(result.lines[0]).not.toHaveProperty("price");
  });
});
