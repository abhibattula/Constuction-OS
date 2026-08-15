/**
 * POST /api/export route (T071): auth required (owner_office), 503 when R2
 * unconfigured, and ExportDomainError -> HTTP status mapping. `requireRole`
 * and `requestAndEnqueueExport` are mocked — this is about the route's own
 * control flow, not auth internals or the domain module (covered elsewhere:
 * src/lib/auth.test.ts, src/modules/export/index.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireRole, requestAndEnqueueExport, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { R2_CONFIGURED: false };
  return {
    requireRole: vi.fn(),
    requestAndEnqueueExport: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "r2" ? mockEnv.R2_CONFIGURED : false)),
  };
});

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return { ...actual, requireRole };
});
vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/jobs/export", () => ({ requestAndEnqueueExport }));

import { AuthError } from "@/lib/auth";
import { ExportDomainError } from "@/modules/export";
import { POST } from "./route";

const session = { userId: "u1", companyId: "22222222-2222-4222-8222-222222222222", role: "owner_office" as const };

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.R2_CONFIGURED = false;
  requireRole.mockResolvedValue(session);
  requestAndEnqueueExport.mockResolvedValue({ exportJobId: "export-1" });
});

describe("POST /api/export — auth", () => {
  it("responds 401 when unauthenticated", async () => {
    requireRole.mockRejectedValue(new AuthError("Authentication required.", "unauthenticated"));
    const res = await POST();
    expect(res.status).toBe(401);
    expect(requestAndEnqueueExport).not.toHaveBeenCalled();
  });

  it("responds 403 when a non-owner session is rejected by requireRole", async () => {
    requireRole.mockRejectedValue(new AuthError("Forbidden.", "forbidden"));
    const res = await POST();
    expect(res.status).toBe(403);
    expect(requestAndEnqueueExport).not.toHaveBeenCalled();
  });
});

describe("POST /api/export — 503 when R2 unconfigured", () => {
  it("responds 503 before enqueueing", async () => {
    mockEnv.R2_CONFIGURED = false;
    const res = await POST();
    expect(res.status).toBe(503);
    expect(requestAndEnqueueExport).not.toHaveBeenCalled();
  });
});

describe("POST /api/export — success", () => {
  beforeEach(() => {
    mockEnv.R2_CONFIGURED = true;
  });

  it("responds 202 with the exportJobId", async () => {
    const res = await POST();
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({ exportJobId: "export-1" });
  });
});

describe("POST /api/export — ExportDomainError mapping", () => {
  beforeEach(() => {
    mockEnv.R2_CONFIGURED = true;
  });

  it("maps rate_limited -> 429", async () => {
    requestAndEnqueueExport.mockRejectedValue(new ExportDomainError("too many", "rate_limited"));
    const res = await POST();
    expect(res.status).toBe(429);
  });

  it("maps forbidden -> 403", async () => {
    requestAndEnqueueExport.mockRejectedValue(new ExportDomainError("nope", "forbidden"));
    const res = await POST();
    expect(res.status).toBe(403);
  });
});
