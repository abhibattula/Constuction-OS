/**
 * Uploads route (T019): auth required, 503 when R2 unconfigured, zod
 * validation rejections (content-type allowlist, size cap, purpose enum),
 * and the returned storage key shape (company-prefixed). `requireSession`
 * and `presignUpload` are mocked — this is about the route's own control
 * flow and validation, not auth internals or the AWS SDK (covered
 * elsewhere: src/lib/auth.test.ts, src/integrations/r2.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, presignUpload, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { R2_CONFIGURED: false };
  return {
    requireSession: vi.fn(),
    presignUpload: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "r2" ? mockEnv.R2_CONFIGURED : false)),
  };
});

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return { ...actual, requireSession };
});
vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/integrations/r2", () => ({ presignUpload }));

import { AuthError } from "@/lib/auth";
import { POST } from "./route";

const URL = "https://x.test/api/uploads";
const session = { userId: "u1", companyId: "22222222-2222-4222-8222-222222222222", role: "owner_office" as const };

function req(body: unknown): Request {
  return new Request(URL, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.R2_CONFIGURED = false;
  requireSession.mockResolvedValue(session);
  presignUpload.mockResolvedValue("https://presigned.example/upload");
});

describe("POST /api/uploads — auth", () => {
  it("responds 401 when unauthenticated", async () => {
    requireSession.mockRejectedValue(new AuthError("Authentication required.", "unauthenticated"));
    const res = await POST(req({ filename: "a.jpg", contentType: "image/jpeg", sizeBytes: 10, purpose: "photo" }));
    expect(res.status).toBe(401);
    expect(presignUpload).not.toHaveBeenCalled();
  });
});

describe("POST /api/uploads — 503 when R2 unconfigured", () => {
  it("responds 503 before validating the body", async () => {
    mockEnv.R2_CONFIGURED = false;
    const res = await POST(req({ filename: "a.jpg", contentType: "image/jpeg", sizeBytes: 10, purpose: "photo" }));
    expect(res.status).toBe(503);
    expect(presignUpload).not.toHaveBeenCalled();
  });
});

describe("POST /api/uploads — validation", () => {
  beforeEach(() => {
    mockEnv.R2_CONFIGURED = true;
  });

  it("rejects an unlisted content type", async () => {
    const res = await POST(
      req({ filename: "a.exe", contentType: "application/x-msdownload", sizeBytes: 10, purpose: "photo" }),
    );
    expect(res.status).toBe(422);
    expect(presignUpload).not.toHaveBeenCalled();
  });

  it("accepts every documented content type", async () => {
    const types = [
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/heic",
      "text/csv",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/pdf",
    ];
    for (const contentType of types) {
      const res = await POST(req({ filename: "f", contentType, sizeBytes: 10, purpose: "document" }));
      expect(res.status).toBe(200);
    }
  });

  it("rejects a size over the 25MB cap", async () => {
    const res = await POST(
      req({ filename: "a.jpg", contentType: "image/jpeg", sizeBytes: 25 * 1024 * 1024 + 1, purpose: "photo" }),
    );
    expect(res.status).toBe(422);
    expect(presignUpload).not.toHaveBeenCalled();
  });

  it("accepts exactly the 25MB cap", async () => {
    const res = await POST(
      req({ filename: "a.jpg", contentType: "image/jpeg", sizeBytes: 25 * 1024 * 1024, purpose: "photo" }),
    );
    expect(res.status).toBe(200);
  });

  it("rejects a size over the PER-PURPOSE cap even when under 25MB (polish audit I9: a logo does not need 25MB)", async () => {
    const res = await POST(
      req({ filename: "logo.png", contentType: "image/png", sizeBytes: 3 * 1024 * 1024, purpose: "logo" }),
    );
    expect(res.status).toBe(422);
    expect(presignUpload).not.toHaveBeenCalled();
  });

  it("rejects a purpose outside photo|import|logo|document", async () => {
    const res = await POST(
      req({ filename: "a.jpg", contentType: "image/jpeg", sizeBytes: 10, purpose: "avatar" }),
    );
    expect(res.status).toBe(422);
  });

  it("rejects a missing filename", async () => {
    const res = await POST(req({ contentType: "image/jpeg", sizeBytes: 10, purpose: "photo" }));
    expect(res.status).toBe(422);
  });

  it("rejects a non-JSON body", async () => {
    const res = await POST(new Request(URL, { method: "POST", body: "not json" }));
    expect(res.status).toBe(422);
  });
});

describe("POST /api/uploads — success shape", () => {
  beforeEach(() => {
    mockEnv.R2_CONFIGURED = true;
  });

  it("returns uploadUrl + a storageKey prefixed with companyId/purpose", async () => {
    const res = await POST(
      req({ filename: "roof photo.jpg", contentType: "image/jpeg", sizeBytes: 1000, purpose: "photo" }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.uploadUrl).toBe("https://presigned.example/upload");
    expect(body.storageKey).toMatch(
      new RegExp(`^${session.companyId}/photo/[0-9a-f-]{36}-roof_photo\\.jpg$`),
    );
  });

  it("passes the exact contentType AND the validated sizeBytes through to presignUpload (polish audit I9: the size is signed, not just checked)", async () => {
    await POST(req({ filename: "f.png", contentType: "image/png", sizeBytes: 10, purpose: "logo" }));
    expect(presignUpload).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "image/png", sizeBytes: 10 }),
    );
  });
});
