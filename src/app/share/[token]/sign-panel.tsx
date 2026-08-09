"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

interface SignPanelProps {
  token: string;
}

type Step = "start" | "otp" | "native-capture" | "embedded" | "done";

const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:opacity-50";
const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

interface JsonResponse {
  ok?: boolean;
  error?: string;
  mode?: string;
  deliveryUnavailable?: boolean;
  provider?: "embedded" | "native";
  embedUrl?: string;
  awaitingCapture?: boolean;
  signed?: boolean;
}

/**
 * OTP + sign flow (T048/T049): "Sign this proposal" -> request/verify OTP
 * (stub `0000` in beta, FR-013a) -> either an embedded Dropbox Sign iframe
 * (config-gated) or the NATIVE fallback (typed name + ESIGN consent
 * checkbox), which finalizes through the SAME provider-agnostic
 * src/modules/contract/sign.ts `finalizeSignature` function the webhook
 * path uses. Only rendered by the parent page (page.tsx) once
 * `document.status === "option_selected"` — per group-K-brief.md binding
 * decision 1, OTP/signing can't start before an option is picked.
 */
export function SignPanel({ token }: SignPanelProps) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("start");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [verified, setVerified] = useState(false);
  const [deliveryNote, setDeliveryNote] = useState<string | null>(null);
  const [signerName, setSignerName] = useState("");
  const [consent, setConsent] = useState(false);
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);

  async function postJson(path: string, body?: unknown): Promise<JsonResponse> {
    const response = await fetch(`/api/share/${encodeURIComponent(token)}${path}`, {
      method: "POST",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await response.json().catch(() => ({}))) as JsonResponse;
    if (!response.ok) {
      throw new Error(data.error ?? "Something went wrong — try again.");
    }
    return data;
  }

  async function handleStartSigning(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const result = await postJson("/otp/request");
      setDeliveryNote(
        result.deliveryUnavailable ? "We couldn't send the code automatically — contact your contractor for it." : null,
      );
      setStep("otp");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start signing — try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerify(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await postJson("/otp/verify", { code });
      setVerified(true);
      const result = await postJson("/sign");
      if (result.provider === "embedded" && result.embedUrl) {
        setEmbedUrl(result.embedUrl);
        setStep("embedded");
      } else {
        setStep("native-capture");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Incorrect code — try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSign(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await postJson("/sign", { signerName, consent });
      if (result.signed) {
        setStep("done");
        router.refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not complete signing — try again.");
    } finally {
      setBusy(false);
    }
  }

  if (step === "done") {
    return (
      <p role="status" className="rounded-default border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
        Signed — thank you!
      </p>
    );
  }

  return (
    <section className="flex flex-col gap-3 rounded-default border border-muted p-4">
      <h2 className="text-sm font-medium">Sign your proposal</h2>

      {step === "start" && (
        <button type="button" onClick={handleStartSigning} disabled={busy} className={PRIMARY_BUTTON_CLASS}>
          {busy ? "Starting…" : "Sign this proposal"}
        </button>
      )}

      {step === "otp" && !verified && (
        <form onSubmit={handleVerify} className="flex flex-col gap-2">
          {deliveryNote && <p className="text-xs text-foreground/60">{deliveryNote}</p>}
          <label className="flex flex-col gap-1 text-sm">
            Verification code
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              className={FIELD_CLASS}
            />
          </label>
          <button type="submit" disabled={busy || !code} className={PRIMARY_BUTTON_CLASS}>
            {busy ? "Verifying…" : "Verify"}
          </button>
        </form>
      )}

      {verified && (
        <p role="status" className="text-sm text-emerald-700">
          Verified
        </p>
      )}

      {step === "native-capture" && (
        <form onSubmit={handleSign} className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm">
            Type your full legal name
            <input
              type="text"
              value={signerName}
              onChange={(event) => setSignerName(event.target.value)}
              className={FIELD_CLASS}
            />
          </label>
          <label className="flex items-start gap-2 text-xs text-foreground/70">
            <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="mt-0.5" />
            I consent to sign this document electronically (ESIGN Act).
          </label>
          <button type="submit" disabled={busy || !signerName.trim() || !consent} className={PRIMARY_BUTTON_CLASS}>
            {busy ? "Signing…" : "Sign"}
          </button>
        </form>
      )}

      {step === "embedded" && embedUrl && (
        <iframe title="Sign your proposal" src={embedUrl} className="h-96 w-full rounded-default border border-muted" />
      )}

      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </section>
  );
}
