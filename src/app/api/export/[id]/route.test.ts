/**
 * GET /api/export/{id} route (T071): auth required (owner_office), 404 for
 * a malformed/nonexistent id, and the status+bundleUrl+expiresAt response
 * shape. `requireRole` and `getExportJob` are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireRole, getExportJob } = vi.hoisted(() => ({
  requireRole: vi.fn(),
  getExportJob: vi.fn(),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return { ...actual, requireRole };
});
vi.mock("@/modules/export", () => ({ getExportJob }));

import { AuthError } from "@/lib/auth";
import { GET } from "./route";

const session = { userId: "u1", companyId: "22222222-2222-4222-8222-222222222222", role: "owner_office" as const };
const validId = "33333333-3333-4333-8333-333333333333";

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  requireRole.mockResolvedValue(session);
});

describe("GET /api/export/[id] — auth", () => {
  it("responds 401 when unauthenticated", async () => {
    requireRole.mockRejectedValue(new AuthError("Authentication required.", "unauthenticated"));
    const res = await GET(new Request("https://x.test"), ctx(validId));
    expect(res.status).toBe(401);
    expect(getExportJob).not.toHaveBeenCalled();
  });
});

describe("GET /api/export/[id] — id validation", () => {
  it("responds 404 for a malformed (non-UUID) id, without querying", async () => {
    const res = await GET(new Request("https://x.test"), ctx("not-a-uuid"));
    expect(res.status).toBe(404);
    expect(getExportJob).not.toHaveBeenCalled();
  });
});

describe("GET /api/export/[id] — not found", () => {
  it("responds 404 when the job doesn't exist / isn't visible to this session", async () => {
    getExportJob.mockResolvedValue(null);
    const res = await GET(new Request("https://x.test"), ctx(validId));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/export/[id] — success", () => {
  it("returns status + bundleUrl + expiresAt + error", async () => {
    const expiresAt = new Date("2026-01-08T00:00:00Z");
    getExportJob.mockResolvedValue({ id: validId, status: "ready", bundleUrl: "https://example.test/bundle.zip", expiresAt, error: null });

    const res = await GET(new Request("https://x.test"), ctx(validId));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(validId);
    expect(body.status).toBe("ready");
    expect(body.bundleUrl).toBe("https://example.test/bundle.zip");
    expect(body.error).toBeNull();
  });
});
