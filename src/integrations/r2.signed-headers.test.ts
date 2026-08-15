/**
 * Presigned-PUT signed-header proof (fix round 1, review finding 3) —
 * deliberately uses the REAL @aws-sdk presigner (no network: SigV4
 * presigning is pure local crypto over fake credentials), unlike
 * r2.test.ts which mocks the SDK. The review demonstrated that asserting
 * on what is handed to PutObjectCommand proves nothing: the presigner
 * emitted `X-Amz-SignedHeaders=content-length;host`, so Content-Type was
 * entirely unconstrained and the uploads route's content-type allowlist
 * was advisory. This file asserts on the EMITTED URL, the layer that
 * actually binds the PUT.
 */
import { describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    R2_ACCOUNT_ID: "acct-signed-headers",
    R2_ACCESS_KEY_ID: "fake-access-key",
    R2_SECRET_ACCESS_KEY: "fake-secret-key",
    R2_BUCKET_NAME: "signed-headers-bucket",
  },
}));
vi.mock("@/lib/env", () => ({
  env: mockEnv,
  hasIntegration: (name: string) => name === "r2",
}));

import { presignUpload } from "./r2";

describe("presignUpload — real presigner output", () => {
  it("signs content-type AND content-length into X-Amz-SignedHeaders", async () => {
    const url = await presignUpload({
      key: "company-1/photo/abc.jpg",
      contentType: "image/jpeg",
      sizeBytes: 1234,
    });

    const signedHeaders = new URL(url).searchParams.get("X-Amz-SignedHeaders");
    expect(signedHeaders).not.toBeNull();
    const parts = signedHeaders!.split(";");
    expect(parts).toContain("content-type");
    expect(parts).toContain("content-length");
    expect(parts).toContain("host");
  });
});
