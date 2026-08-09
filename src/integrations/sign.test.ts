/**
 * Dropbox Sign REST wrapper (T049) — entirely mocked (`fetch` + `@/lib/env`),
 * no network, no live account: proves request shaping (Basic auth, form
 * encoding, URL paths), response parsing, the not-configured guard, and
 * malformed-response handling. Same style as src/integrations/maps.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, mockHasIntegration, fetchMock } = vi.hoisted(() => {
  const env: { DROPBOX_SIGN_API_KEY?: string; DROPBOX_SIGN_CLIENT_ID?: string } = {};
  const hasIntegration = vi.fn(
    (name: string) => name === "dropboxSign" && Boolean(env.DROPBOX_SIGN_API_KEY && env.DROPBOX_SIGN_CLIENT_ID),
  );
  return { mockEnv: env, mockHasIntegration: hasIntegration, fetchMock: vi.fn() };
});

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));
vi.stubGlobal("fetch", fetchMock);

import {
  createEmbeddedSignatureRequest,
  getEmbeddedSignUrl,
  getSignatureRequestState,
  SignUnavailableError,
} from "./sign";

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DROPBOX_SIGN_API_KEY = undefined;
  mockEnv.DROPBOX_SIGN_CLIENT_ID = undefined;
});

describe("unavailable path", () => {
  it("every export throws SignUnavailableError without calling fetch when unconfigured", async () => {
    await expect(
      createEmbeddedSignatureRequest({ documentUrl: "https://x.test/doc.pdf", title: "t", signerEmail: "a@b.com", signerName: "A", testMode: true }),
    ).rejects.toBeInstanceOf(SignUnavailableError);
    await expect(getEmbeddedSignUrl("sig_1")).rejects.toBeInstanceOf(SignUnavailableError);
    await expect(getSignatureRequestState("sr_1")).rejects.toBeInstanceOf(SignUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("createEmbeddedSignatureRequest", () => {
  beforeEach(() => {
    mockEnv.DROPBOX_SIGN_API_KEY = "test-api-key";
    mockEnv.DROPBOX_SIGN_CLIENT_ID = "test-client-id";
  });

  it("posts Basic-auth form-encoded fields and parses the response", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ signature_request: { signature_request_id: "sr_1", signatures: [{ signature_id: "sig_1" }] } }),
    });

    const result = await createEmbeddedSignatureRequest({
      documentUrl: "https://x.test/doc.pdf",
      title: "Proposal v1",
      signerEmail: "homeowner@example.com",
      signerName: "Homer Owner",
      testMode: true,
    });
    expect(result).toEqual({ signatureRequestId: "sr_1", signatureId: "sig_1" });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.hellosign.com/v3/signature_request/create_embedded");
    expect(init.headers).toMatchObject({ Authorization: `Basic ${Buffer.from("test-api-key:").toString("base64")}` });
    const body = new URLSearchParams(init.body as string);
    expect(body.get("client_id")).toBe("test-client-id");
    expect(body.get("signers[0][email_address]")).toBe("homeowner@example.com");
    expect(body.get("file_url[0]")).toBe("https://x.test/doc.pdf");
    expect(body.get("test_mode")).toBe("1");
  });

  it("throws on a non-OK HTTP response", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 422, json: async () => ({}) });
    await expect(
      createEmbeddedSignatureRequest({ documentUrl: "d", title: "t", signerEmail: "a@b.com", signerName: "A", testMode: true }),
    ).rejects.toThrow(/422/);
  });

  it("throws on a malformed (missing id) response", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ signature_request: {} }) });
    await expect(
      createEmbeddedSignatureRequest({ documentUrl: "d", title: "t", signerEmail: "a@b.com", signerName: "A", testMode: true }),
    ).rejects.toThrow(/malformed/);
  });
});

describe("getEmbeddedSignUrl", () => {
  beforeEach(() => {
    mockEnv.DROPBOX_SIGN_API_KEY = "test-api-key";
    mockEnv.DROPBOX_SIGN_CLIENT_ID = "test-client-id";
  });

  it("parses the embed url + expiry", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ embedded: { sign_url: "https://embed.test/x", expires_at: 12345 } }) });
    const result = await getEmbeddedSignUrl("sig_1");
    expect(result).toEqual({ signUrl: "https://embed.test/x", expiresAt: 12345 });
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.hellosign.com/v3/embedded/sign_url/sig_1");
  });

  it("throws on malformed response", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    await expect(getEmbeddedSignUrl("sig_1")).rejects.toThrow(/malformed/);
  });
});

describe("getSignatureRequestState", () => {
  beforeEach(() => {
    mockEnv.DROPBOX_SIGN_API_KEY = "test-api-key";
    mockEnv.DROPBOX_SIGN_CLIENT_ID = "test-client-id";
  });

  it("returns 'signed' with signer + signedAt when is_complete", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        signature_request: {
          is_complete: true,
          is_declined: false,
          signatures: [{ signer_name: "Homer Owner", signer_email_address: "homer@example.com", signed_at: 1_700_000_000 }],
        },
      }),
    });
    const result = await getSignatureRequestState("sr_1");
    expect(result.status).toBe("signed");
    expect(result.signer).toEqual({ name: "Homer Owner", email: "homer@example.com" });
    expect(result.signedAt).toEqual(new Date(1_700_000_000 * 1000));
  });

  it("returns 'declined' with the decline reason", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ signature_request: { is_complete: false, is_declined: true, signatures: [{ decline_reason: "Changed my mind" }] } }),
    });
    const result = await getSignatureRequestState("sr_1");
    expect(result).toMatchObject({ status: "declined", declineReason: "Changed my mind" });
  });

  it("returns 'pending' when neither complete nor declined", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ signature_request: { is_complete: false, is_declined: false, signatures: [] } }) });
    const result = await getSignatureRequestState("sr_1");
    expect(result.status).toBe("pending");
  });

  it("throws on a non-OK HTTP response", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    await expect(getSignatureRequestState("sr_missing")).rejects.toThrow(/404/);
  });
});
