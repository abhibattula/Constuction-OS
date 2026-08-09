// SERVER-ONLY MODULE: reads DROPBOX_SIGN_API_KEY/DROPBOX_SIGN_CLIENT_ID (secrets)
// via src/lib/env.ts. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { env, hasIntegration } from "@/lib/env";

/**
 * Dropbox Sign REST wrapper (T049, research.md D7): embedded signing for
 * the legal signature layer. REST via `fetch` (no SDK — same convention as
 * src/integrations/maps.ts / notifications' Resend call), since this app
 * has zero other Dropbox Sign coupling to justify a new dependency.
 *
 * Dropbox Sign kept the HelloSign API surface after the rebrand (the same
 * fact src/integrations/webhook-verify.ts's `verifySignSignature` docstring
 * cites for the callback-verification scheme) — `api.hellosign.com` is
 * still the real, documented base URL.
 *
 * This entire module is behind `hasIntegration("dropboxSign")` — every
 * export throws `SignUnavailableError` when unconfigured, mirroring
 * src/integrations/maps.ts's `GeocodeUnavailableError` pattern. Callers
 * (src/modules/contract/sign.ts) treat that as "use the native fallback
 * instead", never as a crash (zero-env rule: this path is exercised in
 * tests only via a mocked `fetch`, never a live account).
 */

const API_BASE = "https://api.hellosign.com/v3";
const TIMEOUT_MS = 10_000;

export class SignUnavailableError extends Error {
  constructor(message = "Dropbox Sign is not configured (DROPBOX_SIGN_API_KEY/DROPBOX_SIGN_CLIENT_ID absent).") {
    super(message);
    this.name = "SignUnavailableError";
  }
}

function authHeader(): string {
  return `Basic ${Buffer.from(`${env.DROPBOX_SIGN_API_KEY}:`).toString("base64")}`;
}

function assertConfigured(): void {
  if (!hasIntegration("dropboxSign")) {
    throw new SignUnavailableError();
  }
}

export interface CreateEmbeddedSignatureRequestInput {
  /** Publicly fetchable URL Dropbox Sign downloads the document from (the R2-hosted rendered proposal document). */
  documentUrl: string;
  title: string;
  signerEmail: string;
  signerName: string;
  /** Dropbox Sign's own `test_mode` flag — true whenever the company/account is in test mode (never charges/legally binds). */
  testMode: boolean;
}

export interface CreateEmbeddedSignatureRequestResult {
  signatureRequestId: string;
  signatureId: string;
}

/**
 * `POST /signature_request/create_embedded`: creates a single-signer
 * embedded signature request for the exact rendered document. The route
 * (src/app/api/share/[token]/sign/route.ts) stores `signatureRequestId` as
 * `contract.sign_provider_ref` and immediately follows up with
 * `getEmbeddedSignUrl(signatureId)` to hand the homeowner a working embed
 * URL.
 */
export async function createEmbeddedSignatureRequest(
  input: CreateEmbeddedSignatureRequestInput,
): Promise<CreateEmbeddedSignatureRequestResult> {
  assertConfigured();

  const body = new URLSearchParams();
  body.set("client_id", env.DROPBOX_SIGN_CLIENT_ID as string);
  body.set("title", input.title);
  body.set("subject", input.title);
  body.set("signers[0][email_address]", input.signerEmail);
  body.set("signers[0][name]", input.signerName);
  body.set("file_url[0]", input.documentUrl);
  body.set("test_mode", input.testMode ? "1" : "0");

  const response = await fetch(`${API_BASE}/signature_request/create_embedded`, {
    method: "POST",
    headers: { Authorization: authHeader(), "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`createEmbeddedSignatureRequest: Dropbox Sign responded ${response.status}`);
  }

  const payload = (await response.json()) as {
    signature_request?: { signature_request_id?: string; signatures?: Array<{ signature_id?: string }> };
  };
  const signatureRequestId = payload.signature_request?.signature_request_id;
  const signatureId = payload.signature_request?.signatures?.[0]?.signature_id;
  if (!signatureRequestId || !signatureId) {
    throw new Error("createEmbeddedSignatureRequest: malformed Dropbox Sign response (missing signature_request_id/signature_id)");
  }
  return { signatureRequestId, signatureId };
}

export interface EmbeddedSignUrl {
  signUrl: string;
  expiresAt: number;
}

/** `GET /embedded/sign_url/{signatureId}`: the embed URL the homeowner's browser loads into an iframe. */
export async function getEmbeddedSignUrl(signatureId: string): Promise<EmbeddedSignUrl> {
  assertConfigured();

  const response = await fetch(`${API_BASE}/embedded/sign_url/${encodeURIComponent(signatureId)}`, {
    headers: { Authorization: authHeader() },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`getEmbeddedSignUrl: Dropbox Sign responded ${response.status}`);
  }
  const payload = (await response.json()) as { embedded?: { sign_url?: string; expires_at?: number } };
  const signUrl = payload.embedded?.sign_url;
  const expiresAt = payload.embedded?.expires_at;
  if (!signUrl || typeof expiresAt !== "number") {
    throw new Error("getEmbeddedSignUrl: malformed Dropbox Sign response (missing embedded.sign_url/expires_at)");
  }
  return { signUrl, expiresAt };
}

export type SignatureRequestStatus = "pending" | "signed" | "declined";

export interface SignatureRequestSigner {
  name: string | null;
  email: string | null;
}

export interface SignatureRequestState {
  status: SignatureRequestStatus;
  signedAt: Date | null;
  declineReason: string | null;
  signer: SignatureRequestSigner | null;
}

/**
 * `GET /signature_request/{signatureRequestId}`: re-fetches the CURRENT
 * state of a signature request from the Dropbox Sign API. Per
 * src/integrations/webhook-verify.ts's `verifySignSignature` docstring,
 * T049's finalize logic must treat a webhook callback as a "go check"
 * trigger, never as the source of truth for what happened — this is that
 * check. `signer` is populated from Dropbox Sign's OWN record of who
 * actually signed (`signatures[0].signer_name`/`signer_email_address`),
 * not re-derived from this app's own customer record — that is genuinely
 * who Dropbox Sign witnessed sign, which is what `signature_record.
 * signer_name`/`signer_contact` are for.
 */
export async function getSignatureRequestState(signatureRequestId: string): Promise<SignatureRequestState> {
  assertConfigured();

  const response = await fetch(`${API_BASE}/signature_request/${encodeURIComponent(signatureRequestId)}`, {
    headers: { Authorization: authHeader() },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`getSignatureRequestState: Dropbox Sign responded ${response.status}`);
  }

  const payload = (await response.json()) as {
    signature_request?: {
      is_complete?: boolean;
      is_declined?: boolean;
      signatures?: Array<{
        signer_name?: string | null;
        signer_email_address?: string | null;
        signed_at?: number | null;
        decline_reason?: string | null;
        status_code?: string | null;
      }>;
    };
  };
  const sr = payload.signature_request;
  const firstSignature = sr?.signatures?.[0];
  const signer: SignatureRequestSigner | null = firstSignature
    ? { name: firstSignature.signer_name ?? null, email: firstSignature.signer_email_address ?? null }
    : null;

  if (sr?.is_declined) {
    return { status: "declined", signedAt: null, declineReason: firstSignature?.decline_reason ?? null, signer };
  }
  if (sr?.is_complete) {
    const signedAt = firstSignature?.signed_at != null ? new Date(firstSignature.signed_at * 1000) : null;
    return { status: "signed", signedAt, declineReason: null, signer };
  }
  return { status: "pending", signedAt: null, declineReason: null, signer };
}
