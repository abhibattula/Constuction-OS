/**
 * R2 integration (T019). The AWS SDK is mocked entirely — no network, no
 * real bucket — so this proves buildClient()/presignUpload() wiring
 * (endpoint shape, bucket/key/content-type passthrough, the
 * not-configured guard) without needing live R2 credentials.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { s3ClientCtor, putObjectCtor, getObjectCtor, s3Send, getSignedUrl, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = {
    R2_ACCOUNT_ID: undefined as string | undefined,
    R2_ACCESS_KEY_ID: undefined as string | undefined,
    R2_SECRET_ACCESS_KEY: undefined as string | undefined,
    R2_BUCKET_NAME: undefined as string | undefined,
  };
  const hasIntegration = vi.fn((name: string) => {
    if (name === "r2") {
      return Boolean(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_NAME);
    }
    return false;
  });
  return {
    s3ClientCtor: vi.fn(),
    putObjectCtor: vi.fn(),
    getObjectCtor: vi.fn(),
    s3Send: vi.fn(),
    getSignedUrl: vi.fn(),
    mockEnv: env,
    mockHasIntegration: hasIntegration,
  };
});

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: vi.fn().mockImplementation(function MockS3Client(this: unknown, config: unknown) {
    s3ClientCtor(config);
    Object.assign(this as object, { send: s3Send });
  }),
  PutObjectCommand: vi.fn().mockImplementation(function MockPutObjectCommand(this: unknown, input: unknown) {
    putObjectCtor(input);
    Object.assign(this as object, { input });
  }),
  GetObjectCommand: vi.fn().mockImplementation(function MockGetObjectCommand(this: unknown, input: unknown) {
    getObjectCtor(input);
    Object.assign(this as object, { input });
  }),
}));

vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl }));

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));

import { getObjectText, presignDownload, presignUpload, uploadObject } from "./r2";

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.R2_ACCOUNT_ID = undefined;
  mockEnv.R2_ACCESS_KEY_ID = undefined;
  mockEnv.R2_SECRET_ACCESS_KEY = undefined;
  mockEnv.R2_BUCKET_NAME = undefined;
  getSignedUrl.mockResolvedValue("https://presigned.example/upload");
});

describe("presignUpload", () => {
  it("throws when R2 is not configured (zero env vars)", async () => {
    await expect(presignUpload({ key: "k", contentType: "image/jpeg", sizeBytes: 1024 })).rejects.toThrow(
      /R2 is not configured/,
    );
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it("builds an R2-shaped endpoint from R2_ACCOUNT_ID", async () => {
    mockEnv.R2_ACCOUNT_ID = "acct123";
    mockEnv.R2_ACCESS_KEY_ID = "key";
    mockEnv.R2_SECRET_ACCESS_KEY = "secret";
    mockEnv.R2_BUCKET_NAME = "bucket";

    await presignUpload({ key: "company-1/photo/abc.jpg", contentType: "image/jpeg", sizeBytes: 1024 });

    expect(s3ClientCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        region: "auto",
        endpoint: "https://acct123.r2.cloudflarestorage.com",
        credentials: { accessKeyId: "key", secretAccessKey: "secret" },
      }),
    );
  });

  it("passes bucket/key/content-type through to PutObjectCommand", async () => {
    mockEnv.R2_ACCOUNT_ID = "acct123";
    mockEnv.R2_ACCESS_KEY_ID = "key";
    mockEnv.R2_SECRET_ACCESS_KEY = "secret";
    mockEnv.R2_BUCKET_NAME = "my-bucket";

    await presignUpload({ key: "company-1/photo/abc.jpg", contentType: "image/png", sizeBytes: 2048 });

    expect(putObjectCtor).toHaveBeenCalledWith({
      Bucket: "my-bucket",
      Key: "company-1/photo/abc.jpg",
      ContentType: "image/png",
      // Polish audit I9: the declared size is SIGNED into the PUT — an
      // upload of any other size is rejected by R2 itself.
      ContentLength: 2048,
    });
  });

  it("returns the presigned URL and defaults the expiry to 15 minutes", async () => {
    mockEnv.R2_ACCOUNT_ID = "acct123";
    mockEnv.R2_ACCESS_KEY_ID = "key";
    mockEnv.R2_SECRET_ACCESS_KEY = "secret";
    mockEnv.R2_BUCKET_NAME = "bucket";

    const url = await presignUpload({ key: "k", contentType: "image/jpeg", sizeBytes: 1024 });
    expect(url).toBe("https://presigned.example/upload");
    expect(getSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expiresIn: 15 * 60, signableHeaders: new Set(["content-type", "content-length", "host"]) }),
    );
  });

  it("honors a custom expiresInSeconds", async () => {
    mockEnv.R2_ACCOUNT_ID = "acct123";
    mockEnv.R2_ACCESS_KEY_ID = "key";
    mockEnv.R2_SECRET_ACCESS_KEY = "secret";
    mockEnv.R2_BUCKET_NAME = "bucket";

    await presignUpload({ key: "k", contentType: "image/jpeg", sizeBytes: 1024, expiresInSeconds: 60 });
    expect(getSignedUrl).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ expiresIn: 60 }));
  });
});

function configureR2(): void {
  mockEnv.R2_ACCOUNT_ID = "acct123";
  mockEnv.R2_ACCESS_KEY_ID = "key";
  mockEnv.R2_SECRET_ACCESS_KEY = "secret";
  mockEnv.R2_BUCKET_NAME = "my-bucket";
}

describe("getObjectText", () => {
  it("throws when R2 is not configured (zero env vars)", async () => {
    await expect(getObjectText("company-1/import/batch.csv", "company-1")).rejects.toThrow(/R2 is not configured/);
  });

  it("refuses a key outside the calling tenant's prefix BEFORE touching R2 (polish audit C2)", async () => {
    configureR2();
    await expect(getObjectText("company-OTHER/import/batch.csv", "company-1")).rejects.toThrow(/does not belong/);
    expect(s3Send).not.toHaveBeenCalled();
  });

  it("reads the object body back as UTF-8 text via GetObjectCommand", async () => {
    configureR2();
    s3Send.mockResolvedValueOnce({ Body: { transformToString: vi.fn().mockResolvedValue("name,cost\nShingle,12.50\n") } });

    const text = await getObjectText("company-1/import/batch.csv", "company-1");

    expect(getObjectCtor).toHaveBeenCalledWith({ Bucket: "my-bucket", Key: "company-1/import/batch.csv" });
    expect(text).toBe("name,cost\nShingle,12.50\n");
  });

  it("throws a clear error when the object has no body", async () => {
    configureR2();
    s3Send.mockResolvedValueOnce({ Body: undefined });
    await expect(getObjectText("company-1/import/missing.csv", "company-1")).rejects.toThrow(/no body/);
  });
});

describe("uploadObject", () => {
  it("throws when R2 is not configured (zero env vars)", async () => {
    await expect(uploadObject({ key: "company-1/export/x.zip", body: Buffer.from("x"), contentType: "application/zip", companyId: "company-1" })).rejects.toThrow(
      /R2 is not configured/,
    );
  });

  it("refuses a key outside the calling tenant's prefix (polish audit C2)", async () => {
    configureR2();
    await expect(
      uploadObject({ key: "company-OTHER/export/x.zip", body: Buffer.from("x"), contentType: "application/zip", companyId: "company-1" }),
    ).rejects.toThrow(/does not belong/);
    expect(s3Send).not.toHaveBeenCalled();
  });

  it("PUTs the buffer directly (no presigning) via PutObjectCommand", async () => {
    configureR2();
    s3Send.mockResolvedValueOnce({});

    await uploadObject({ key: "company-1/export/bundle.zip", body: Buffer.from("zip-bytes"), contentType: "application/zip", companyId: "company-1" });

    expect(putObjectCtor).toHaveBeenCalledWith({
      Bucket: "my-bucket",
      Key: "company-1/export/bundle.zip",
      Body: Buffer.from("zip-bytes"),
      ContentType: "application/zip",
    });
    expect(s3Send).toHaveBeenCalledTimes(1);
  });
});

describe("presignDownload", () => {
  it("throws when R2 is not configured (zero env vars)", async () => {
    await expect(presignDownload({ key: "company-1/export/bundle.zip", companyId: "company-1" })).rejects.toThrow(/R2 is not configured/);
  });

  it("refuses a key outside the calling tenant's prefix (polish audit C2)", async () => {
    configureR2();
    await expect(presignDownload({ key: "company-OTHER/export/bundle.zip", companyId: "company-1" })).rejects.toThrow(/does not belong/);
    expect(getSignedUrl).not.toHaveBeenCalled();
  });

  it("defaults the expiry to 7 days", async () => {
    configureR2();
    const url = await presignDownload({ key: "company-1/export/bundle.zip", companyId: "company-1" });
    expect(url).toBe("https://presigned.example/upload");
    expect(getObjectCtor).toHaveBeenCalledWith({ Bucket: "my-bucket", Key: "company-1/export/bundle.zip" });
    expect(getSignedUrl).toHaveBeenCalledWith(expect.anything(), expect.anything(), { expiresIn: 7 * 24 * 60 * 60 });
  });

  it("honors a custom expiresInSeconds", async () => {
    configureR2();
    await presignDownload({ key: "company-1/export/bundle.zip", expiresInSeconds: 120, companyId: "company-1" });
    expect(getSignedUrl).toHaveBeenCalledWith(expect.anything(), expect.anything(), { expiresIn: 120 });
  });
});
