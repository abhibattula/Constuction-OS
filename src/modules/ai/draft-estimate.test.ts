/**
 * src/modules/ai/draft-estimate.ts (T037, group-H-brief.md binding
 * decision 6): "context -> aiCall -> validated lines". The Anthropic SDK is
 * mocked entirely (no network, zero env vars); the DB side runs against
 * real Postgres (pglite) via an injected `db` handle, proving the prompt
 * this module builds (system prompt, cache_control on the catalog block)
 * and its schema validation against the real `aiCall` gateway.
 */
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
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
