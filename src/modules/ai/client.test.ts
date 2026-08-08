/**
 * AI gateway (T016, constitution II). The Anthropic SDK is mocked entirely
 * (no network); the DB side runs against real Postgres (pglite, zero env
 * vars) via an injected `db` handle, so "event-first ordering" is proven
 * against the actual ai_event row, not a spy.
 */
import { eq } from "drizzle-orm";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { aiEvent } from "@/db/schema/ai";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import type { Session } from "@/lib/auth";

const { messagesCreate, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { ANTHROPIC_API_KEY: undefined as string | undefined };
  const hasIntegration = vi.fn((name: string) => {
    if (name === "anthropic") return Boolean(env.ANTHROPIC_API_KEY);
    return false;
  });
  return {
    messagesCreate: vi.fn(),
    mockEnv: env,
    mockHasIntegration: hasIntegration,
  };
});

// Mock the SDK entirely — no network. `Anthropic` is a default export
// (class); mock its constructor to return an object exposing the same
// `messages.create` shape client.ts calls.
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
    hasIntegration: mockHasIntegration,
  };
});

// Import AFTER the mocks above are registered.
import { AiUnavailableError, aiCall } from "./client";
import { recordDisposition } from "./events";

let testDb: TestDb;
let companyId: string;

function sessionFor(overrides: Partial<Session> = {}): Session {
  return { userId: "10000000-0000-4000-8000-000000000001", companyId, role: "owner_office", ...overrides };
}

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "India Roofing", slug: "india-roofing" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.ANTHROPIC_API_KEY = undefined;
});

const outputSchema = z.object({ summary: z.string() });

describe("aiCall — session guard", () => {
  it("refuses a null session", async () => {
    await expect(
      aiCall({
        session: null as unknown as Session,
        kind: "message_draft",
        input: { x: 1 },
        schema: outputSchema,
        db: testDb.db,
      }),
    ).rejects.toThrow(/session/i);
  });

  it("refuses a session missing a role", async () => {
    await expect(
      aiCall({
        session: { userId: "u1", companyId, role: undefined as unknown as Session["role"] },
        kind: "message_draft",
        input: { x: 1 },
        schema: outputSchema,
        db: testDb.db,
      }),
    ).rejects.toThrow(/session/i);
  });

  it("does not call the SDK for a rejected session", async () => {
    await expect(
      aiCall({
        session: {} as Session,
        kind: "message_draft",
        input: {},
        schema: outputSchema,
        db: testDb.db,
      }),
    ).rejects.toThrow();
    expect(messagesCreate).not.toHaveBeenCalled();
  });
});

describe("aiCall — unavailable path", () => {
  it("throws AiUnavailableError when ANTHROPIC_API_KEY is absent", async () => {
    mockEnv.ANTHROPIC_API_KEY = undefined;
    await expect(
      aiCall({
        session: sessionFor(),
        kind: "message_draft",
        input: { x: 1 },
        schema: outputSchema,
        db: testDb.db,
      }),
    ).rejects.toBeInstanceOf(AiUnavailableError);
    expect(messagesCreate).not.toHaveBeenCalled();
  });

  it("writes no ai_event row for the unavailable path", async () => {
    mockEnv.ANTHROPIC_API_KEY = undefined;
    const session = sessionFor();
    await expect(
      aiCall({ session, kind: "message_draft", input: { x: 1 }, schema: outputSchema, db: testDb.db }),
    ).rejects.toBeInstanceOf(AiUnavailableError);

    const rows = await withCompany(companyId, (tx) => tx.select().from(aiEvent), testDb.db);
    expect(rows).toEqual([]);
  });
});

describe("aiCall — event-first ordering, output validation, and disposition", () => {
  it("writes the ai_event row (pending) before the SDK is called, then fills it in", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    let sawPendingRowAtCallTime: unknown;

    messagesCreate.mockImplementation(async () => {
      // Read back the row through the SAME injected db, proving it exists
      // and is `pending` BEFORE the (mocked) model call resolves.
      const rows = await withCompany(companyId, (tx) => tx.select().from(aiEvent), testDb.db);
      sawPendingRowAtCallTime = rows.find((r) => r.disposition === "pending" && r.output === null);
      return {
        content: [{ type: "text", text: JSON.stringify({ summary: "roof needs full replacement" }) }],
        usage: { input_tokens: 42, output_tokens: 7 },
      };
    });

    const session = sessionFor();
    const result = await aiCall({
      session,
      kind: "estimate_draft",
      input: { propertyId: "p1" },
      schema: outputSchema,
      model: "claude-opus-5",
      db: testDb.db,
    });

    expect(sawPendingRowAtCallTime).toBeDefined();
    expect(result.output).toEqual({ summary: "roof needs full replacement" });
    expect(messagesCreate).toHaveBeenCalledTimes(1);
    expect(messagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-opus-5" }),
    );

    const [row] = await withCompany(
      companyId,
      (tx) => tx.select().from(aiEvent).where(eq(aiEvent.id, result.aiEventId)),
      testDb.db,
    );
    expect(row).toMatchObject({
      kind: "estimate_draft",
      model: "claude-opus-5",
      disposition: "pending",
      output: { summary: "roof needs full replacement" },
      tokenUsage: { inputTokens: 42, outputTokens: 7 },
    });
    expect(row?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("defaults to claude-sonnet-5 when no model is given", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ summary: "ok" }) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    await aiCall({
      session: sessionFor(),
      kind: "message_draft",
      input: {},
      schema: outputSchema,
      db: testDb.db,
    });

    expect(messagesCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-sonnet-5" }));
  });

  it("rejects output that fails the zod schema and leaves the row pending", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ notSummary: 1 }) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    await expect(
      aiCall({
        session: sessionFor(),
        kind: "message_draft",
        input: {},
        schema: outputSchema,
        db: testDb.db,
      }),
    ).rejects.toThrow();

    const rows = await withCompany(
      companyId,
      (tx) => tx.select().from(aiEvent).where(eq(aiEvent.kind, "message_draft")),
      testDb.db,
    );
    const pendingRow = rows.find((r) => r.output === null);
    expect(pendingRow).toBeDefined();
    expect(pendingRow?.disposition).toBe("pending");
  });

  it("contentBlocks (prompt caching): builds a text-block array, cache_control only on blocks that opt in", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ summary: "cached" }) }],
      usage: { input_tokens: 5, output_tokens: 3 },
    });

    await aiCall({
      session: sessionFor(),
      kind: "estimate_draft",
      input: { catalog: ["a"] },
      schema: outputSchema,
      model: "claude-opus-5",
      contentBlocks: [
        { text: "big stable catalog block", cacheControl: true },
        { text: "small per-request instruction block" },
      ],
      db: testDb.db,
    });

    expect(messagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "big stable catalog block", cache_control: { type: "ephemeral" } },
              { type: "text", text: "small per-request instruction block" },
            ],
          },
        ],
      }),
    );
  });

  it("without contentBlocks, falls back to a single JSON-stringified string (backward compatible)", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ summary: "plain" }) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    await aiCall({
      session: sessionFor(),
      kind: "message_draft",
      input: { x: 1 },
      schema: outputSchema,
      db: testDb.db,
    });

    expect(messagesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: "user", content: JSON.stringify({ x: 1 }) }] }),
    );
  });

  it("recordDisposition updates disposition and dispositionBy", async () => {
    mockEnv.ANTHROPIC_API_KEY = "sk-ant-test";
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ summary: "line item" }) }],
      usage: { input_tokens: 3, output_tokens: 2 },
    });

    const userId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(appUser)
          .values({ companyId, email: "reviewer@india-roofing.test", name: "Reviewer", role: "owner_office" })
          .returning({ id: appUser.id });
        return row!.id;
      },
      testDb.db,
    );
    const session = sessionFor({ userId });
    const { aiEventId } = await aiCall({
      session,
      kind: "line_suggest",
      input: {},
      schema: outputSchema,
      db: testDb.db,
    });

    await recordDisposition(session, aiEventId, "accepted", testDb.db);

    const [row] = await withCompany(
      companyId,
      (tx) => tx.select().from(aiEvent).where(eq(aiEvent.id, aiEventId)),
      testDb.db,
    );
    expect(row).toMatchObject({ disposition: "accepted", dispositionBy: session.userId });
  });
});
