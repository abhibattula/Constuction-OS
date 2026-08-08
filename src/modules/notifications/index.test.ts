/**
 * Notifications primitive (T024), on real Postgres (pglite, zero env vars):
 * `notify()` writes a row (both call shapes — session-driven and
 * tx-reusing), the row is isolated per tenant like any other tenant table
 * (RLS), and the Resend email fallback is exercised entirely mocked (fetch
 * + env), proving it's called only when configured, never fails the
 * notify() call on error, and is skipped outright when unconfigured.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, mockHasIntegration, fetchMock, captureError } = vi.hoisted(() => {
  const env = { RESEND_API_KEY: undefined as string | undefined };
  const hasIntegration = vi.fn((name: string) => name === "resend" && Boolean(env.RESEND_API_KEY));
  return { mockEnv: env, mockHasIntegration: hasIntegration, fetchMock: vi.fn(), captureError: vi.fn() };
});

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));
vi.mock("@/lib/observability", () => ({ captureError }));
vi.stubGlobal("fetch", fetchMock);

import { company } from "@/db/schema/company";
import { notification } from "@/db/schema/notification";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import { createTestDb, type TestDb } from "@/test/db";
import { listNotifications, notify } from "./index";

let testDb: TestDb;
let companyId: string;
let userId: string;

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Notify Roofing", slug: "notify-roofing" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  userId = await withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@notify-roofing.test", name: "Sales Rep", role: "sales" })
        .returning({ id: appUser.id });
      return row!.id;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.RESEND_API_KEY = undefined;
});

const session = () => ({ userId, companyId, role: "sales" as const });

describe("notify — session-driven (no open transaction)", () => {
  it("writes a notification row", async () => {
    const result = await notify(
      session(),
      { companyId, userId, kind: "lead_assigned", title: "New lead", body: "You were assigned a lead." },
      testDb.db,
    );
    expect(result.id).toBeTruthy();

    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ title: notification.title, kind: notification.kind }).from(notification).where(eq(notification.id, result.id)),
      testDb.db,
    );
    expect(rows).toEqual([{ title: "New lead", kind: "lead_assigned" }]);
  });

  it("throws when session.companyId does not match params.companyId", async () => {
    const mismatched = { userId, companyId: "11111111-1111-4111-8111-111111111111", role: "sales" as const };
    await expect(
      notify(mismatched, { companyId, userId, kind: "x", title: "t", body: "b" }, testDb.db),
    ).rejects.toThrow(/companyId/);
  });

  it("is isolated per tenant (RLS)", async () => {
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Other Roofing", slug: "other-notify-roofing" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const result = await notify(
      session(),
      { companyId, userId, kind: "lead_assigned", title: "Tenant check", body: "b" },
      testDb.db,
    );

    const seenByOther = await withCompany(
      otherCompanyId,
      (tx) => tx.select({ id: notification.id }).from(notification).where(eq(notification.id, result.id)),
      testDb.db,
    );
    expect(seenByOther).toEqual([]);
  });
});

describe("notify — reuses a caller-supplied transaction", () => {
  it("writes inside the caller's withCompany transaction", async () => {
    const notificationId = await withCompany(
      companyId,
      async (tx) => {
        const result = await notify(tx, { companyId, userId, kind: "lead_assigned", title: "Reused tx", body: "b" });
        return result.id;
      },
      testDb.db,
    );

    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ title: notification.title }).from(notification).where(eq(notification.id, notificationId)),
      testDb.db,
    );
    expect(rows).toEqual([{ title: "Reused tx" }]);
  });
});

describe("notify — Resend email fallback", () => {
  it("skips the email fallback when RESEND_API_KEY is absent", async () => {
    mockEnv.RESEND_API_KEY = undefined;
    await notify(session(), { companyId, userId, kind: "x", title: "t", body: "b" }, testDb.db);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends via Resend when configured and the user has an email", async () => {
    mockEnv.RESEND_API_KEY = "re_123";
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });

    await notify(
      session(),
      { companyId, userId, kind: "x", title: "Email me", body: "Body text", href: "https://x.test/lead/1" },
      testDb.db,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.resend.com/emails",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer re_123" }),
      }),
    );
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ to: "sales@notify-roofing.test", subject: "Email me" });
    expect(body.html).toContain("https://x.test/lead/1");
  });

  it("swallows an email send failure without failing notify, and captures it", async () => {
    mockEnv.RESEND_API_KEY = "re_123";
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    const result = await notify(session(), { companyId, userId, kind: "x", title: "t", body: "b" }, testDb.db);

    expect(result.id).toBeTruthy();
    expect(captureError).toHaveBeenCalled();
  });

  it("swallows a network-level rejection without failing notify", async () => {
    mockEnv.RESEND_API_KEY = "re_123";
    fetchMock.mockRejectedValue(new Error("network down"));

    const result = await notify(session(), { companyId, userId, kind: "x", title: "t", body: "b" }, testDb.db);

    expect(result.id).toBeTruthy();
    expect(captureError).toHaveBeenCalled();
  });
});

describe("listNotifications", () => {
  it("returns the latest N for the session's user, newest first", async () => {
    await notify(session(), { companyId, userId, kind: "a", title: "first", body: "b" }, testDb.db);
    await notify(session(), { companyId, userId, kind: "a", title: "second", body: "b" }, testDb.db);

    const rows = await listNotifications(session(), 20, testDb.db);
    const titles = rows.map((r) => r.title);
    expect(titles.indexOf("second")).toBeLessThan(titles.indexOf("first"));
  });

  it("respects the limit", async () => {
    const rows = await listNotifications(session(), 1, testDb.db);
    expect(rows).toHaveLength(1);
  });
});
