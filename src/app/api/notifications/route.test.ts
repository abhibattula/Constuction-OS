/**
 * Notifications route (T024): auth required, 503 when the database isn't
 * configured, and the success shape. `requireSession` and
 * `listNotifications` are mocked — this is about the route's own control
 * flow, not auth internals or the notifications module itself (covered
 * elsewhere: src/lib/auth.test.ts, src/modules/notifications/index.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, listNotifications, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: false };
  return {
    requireSession: vi.fn(),
    listNotifications: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return { ...actual, requireSession };
});
vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/notifications", () => ({ listNotifications }));

import { AuthError } from "@/lib/auth";
import { GET } from "./route";

const session = { userId: "u1", companyId: "22222222-2222-4222-8222-222222222222", role: "owner_office" as const };

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DATABASE_CONFIGURED = true;
  requireSession.mockResolvedValue(session);
  listNotifications.mockResolvedValue([]);
});

describe("GET /api/notifications — auth", () => {
  it("responds 401 when unauthenticated", async () => {
    requireSession.mockRejectedValue(new AuthError("Authentication required.", "unauthenticated"));
    const res = await GET();
    expect(res.status).toBe(401);
    expect(listNotifications).not.toHaveBeenCalled();
  });
});

describe("GET /api/notifications — 503 when database unconfigured", () => {
  it("responds 503 without calling listNotifications", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await GET();
    expect(res.status).toBe(503);
    expect(listNotifications).not.toHaveBeenCalled();
  });
});

describe("GET /api/notifications — success", () => {
  it("returns the latest 20 notifications for the session's user", async () => {
    listNotifications.mockResolvedValue([{ id: "n1", title: "hi" }]);
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.notifications).toEqual([{ id: "n1", title: "hi" }]);
    expect(listNotifications).toHaveBeenCalledWith(session, 20);
  });
});
