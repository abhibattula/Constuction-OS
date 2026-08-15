"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { SignatureVerificationMode } from "@/db/schema/contract";
import { Announce, FieldError, Outcome, useFocusOnError } from "@/app/_ui/live";
import { Stamp } from "@/app/_ui/ticket";
import {
  explainShareFailure,
  ShareFailureBody,
  shareFailureSentence,
  type ShareApiError,
  type ShareAttempt,
  type ShareFailure,
} from "./failure";

interface SignPanelProps {
  token: string;
  /** The company's resolved `sign_verification_mode` (src/modules/proposal/share.ts) — decides what this panel may promise. */
  verificationMode: SignatureVerificationMode;
}

/**
 * What the homeowner is told, before they press anything, about where the
 * identity code is coming from.
 *
 * This used to be one unconditional sentence — "We'll text or email you a
 * short code first" — rendered in EVERY mode including `stub`, which is the
 * column default for every company and sends nothing whatsoever
 * (`requestOtp` returns `{mode: "stub"}` without a delivery attempt). A
 * homeowner on the legally binding signing step was told a message was on its
 * way that the product had no intention of sending, and then waited for it.
 *
 * docs/manual/proposals-and-signing.md §10 is the honest description and this
 * is worded to match it: on `stub` the contractor holds the code and has to
 * read it out; on a real mode exactly one channel is named, because exactly
 * one is used.
 *
 * Exported so it can be asserted directly, mode by mode.
 */
export function identityStepLede(mode: SignatureVerificationMode): string {
  if (mode === "otp_sms") {
    return "We'll text you a short code first, so we know it's you signing.";
  }
  if (mode === "otp_email") {
    return "We'll email you a short code first, so we know it's you signing.";
  }
  return "Nothing gets sent to you at this step — your contractor has the short code for this proposal. Ask them for it, then type it in so we know it's you signing.";
}

type Step = "start" | "otp" | "native-capture" | "embedded" | "done";

interface JsonResponse extends ShareApiError {
  ok?: boolean;
  mode?: string;
  deliveryUnavailable?: boolean;
  provider?: "embedded" | "native";
  embedUrl?: string;
  awaitingCapture?: boolean;
  signed?: boolean;
}

/** A refused share request, carrying the envelope so the caller decides how to word it. */
class ShareRequestError extends Error {
  constructor(readonly payload: ShareApiError) {
    super(payload.error ?? "share request failed");
    this.name = "ShareRequestError";
  }
}

const START_ATTEMPT: ShareAttempt = {
  couldNot: "start signing",
  retry: "Try again in a moment. If it keeps happening, contact your contractor.",
};
const VERIFY_ATTEMPT: ShareAttempt = {
  couldNot: "check that code",
  retry: "Re-type the code and try again.",
};
const SIGN_ATTEMPT: ShareAttempt = {
  couldNot: "complete signing",
  retry: "Try again in a moment. Nothing was signed.",
};

/**
 * OTP + sign flow (T048/T049): "Sign this proposal" -> request/verify OTP
 * (stub `0000` in beta, FR-013a) -> either an embedded Dropbox Sign iframe
 * (config-gated) or the NATIVE fallback (typed name + ESIGN consent
 * checkbox), which finalizes through the SAME provider-agnostic
 * src/modules/contract/sign.ts `finalizeSignature` function the webhook
 * path uses. Only rendered by the parent page (page.tsx) once
 * `document.status === "option_selected"` — per group-K-brief.md binding
 * decision 1, OTP/signing can't start before an option is picked.
 *
 * Polish audit I13/I14, both fixed here because this is the e-signature step
 * of a money-bearing contract:
 *   - a wrong code now marks the input `aria-invalid`, links the message to it
 *     through `aria-describedby`, renders it beside the field rather than in
 *     the panel footer, and returns focus to the field that failed;
 *   - the "Signed" confirmation is written into a live region that was already
 *     mounted, and takes focus, so the homeowner is never left unable to tell
 *     whether the irreversible thing happened.
 *
 * VISUALLY it is the signature block at the foot of a contract: a ruled blank
 * with an X in the margin, and the name typed onto the line in Courier.
 */
export function SignPanel({ token, verificationMode }: SignPanelProps) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("start");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ShareFailure | null>(null);
  const [code, setCode] = useState("");
  const [verified, setVerified] = useState(false);
  const [deliveryNote, setDeliveryNote] = useState<string | null>(null);
  const [signerName, setSignerName] = useState("");
  const [consent, setConsent] = useState(false);
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);

  const codeRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const codeErrorId = useId();
  const nameErrorId = useId();

  // The failures that belong to a field are worded beside it; the rest go to
  // the panel alert at the foot. Either way the domain sentence itself never
  // reaches the homeowner (review P-14) — `sign.ts` and `otp.ts` both emit
  // "(current state: <state>)" on their terminal refusals.
  const codeError = step === "otp" && !verified ? failure : null;
  const signError = step === "native-capture" ? failure : null;
  useFocusOnError(codeRef, codeError && shareFailureSentence(codeError));
  useFocusOnError(nameRef, signError && shareFailureSentence(signError));

  async function postJson(path: string, body?: unknown): Promise<JsonResponse> {
    const response = await fetch(`/api/share/${encodeURIComponent(token)}${path}`, {
      method: "POST",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await response.json().catch(() => ({}))) as JsonResponse;
    if (!response.ok) {
      throw new ShareRequestError(data);
    }
    return data;
  }

  function recordFailure(err: unknown, attempt: ShareAttempt): void {
    setFailure(explainShareFailure(err instanceof ShareRequestError ? err.payload : {}, attempt));
  }

  async function handleStartSigning(): Promise<void> {
    setBusy(true);
    setFailure(null);
    try {
      const result = await postJson("/otp/request");
      // The code is stored as a SHA-256 hash and nothing else
      // (src/modules/contract/otp.ts), so there is no one on earth who can
      // read it back — the old copy sent the homeowner to their contractor to
      // ask for a value the contractor cannot see either.
      setDeliveryNote(
        result.deliveryUnavailable
          ? "We couldn't send your code. Nobody can look it up for you — not even your contractor — so ask them to check the phone number and email they have on file for you, then reload this page and start again."
          : null,
      );
      setStep("otp");
    } catch (err) {
      recordFailure(err, START_ATTEMPT);
    } finally {
      setBusy(false);
    }
  }

  async function handleVerify(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setFailure(null);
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
      recordFailure(err, VERIFY_ATTEMPT);
    } finally {
      setBusy(false);
    }
  }

  async function handleSign(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setFailure(null);
    try {
      const result = await postJson("/sign", { signerName, consent });
      if (result.signed) {
        setStep("done");
        router.refresh();
      }
    } catch (err) {
      recordFailure(err, SIGN_ATTEMPT);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="share-sign" className="border-2 border-ink bg-canary-wash">
      <h2 id="share-sign" className="t-label border-b-2 border-ink bg-canary px-4 py-2 text-band-ink">
        Sign your proposal
      </h2>

      <div className="flex flex-col gap-3 px-4 py-4">
        {/* Mounted from first render: whatever happens next is written in here,
            never mounted alongside its own content. */}
        <Announce>
          {step === "done" ? (
            <Outcome className="flex flex-col items-start gap-3 border border-ink bg-ground-raised px-3 py-3">
              <Stamp size="lg">Signed</Stamp>
              <p className="text-sm text-ink">Signed — thank you! Your contractor has been notified.</p>
            </Outcome>
          ) : verified ? (
            <p className="t-data text-xs text-ink-soft">Verified — identity confirmed.</p>
          ) : null}
        </Announce>

        {step === "start" && (
          <>
            <p className="text-sm text-ink-soft">{identityStepLede(verificationMode)}</p>
            <button type="button" onClick={handleStartSigning} disabled={busy} className="t-btn-stamp t-tap w-full">
              {busy ? "Starting…" : "Sign this proposal"}
            </button>
          </>
        )}

        {step === "otp" && !verified && (
          <form onSubmit={handleVerify} className="flex flex-col gap-3">
            {deliveryNote && <p className="text-sm text-ink-soft">{deliveryNote}</p>}
            <label className="flex flex-col gap-1">
              <span className="t-label text-ink-soft">Verification code</span>
              <input
                ref={codeRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                aria-invalid={codeError ? true : undefined}
                aria-describedby={codeError ? codeErrorId : undefined}
                className="t-field t-tap max-w-[12rem] text-lg tracking-[0.3em]"
              />
            </label>
            {codeError && <FieldError id={codeErrorId}>{shareFailureSentence(codeError)}</FieldError>}
            <button type="submit" disabled={busy || !code} className="t-btn-stamp t-tap w-full">
              {busy ? "Verifying…" : "Verify"}
            </button>
          </form>
        )}

        {step === "native-capture" && (
          <form onSubmit={handleSign} className="flex flex-col gap-4">
            {/* The signature line itself: an X in the margin and a ruled blank
                the name is typed onto. */}
            <label className="flex flex-col gap-1">
              <span className="t-label text-ink-soft">Type your full legal name</span>
              <span className="flex items-end gap-2">
                <span aria-hidden="true" className="t-display pb-1 text-2xl text-stamp-text">
                  X
                </span>
                <input
                  ref={nameRef}
                  type="text"
                  value={signerName}
                  onChange={(event) => setSignerName(event.target.value)}
                  autoComplete="name"
                  aria-invalid={signError ? true : undefined}
                  aria-describedby={signError ? nameErrorId : undefined}
                  className="t-field t-tap border-x-0 border-t-0 border-b-2 border-ink bg-transparent text-lg"
                />
              </span>
            </label>
            {signError && <FieldError id={nameErrorId}>{shareFailureSentence(signError)}</FieldError>}

            {/* `p-3` mirrors the lead form's consent row. Without it the label
                is the height of its own two wrapped lines — 40px at 360px and
                ~24px once the sentence fits on one line at `sm:` — under this
                product's own 44px floor, on the row that records ESIGN
                consent (review P-13). */}
            <label className="flex items-start gap-2 p-3 text-sm text-ink">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
                className="mt-1 h-5 w-5 shrink-0"
              />
              <span>I consent to sign this document electronically (ESIGN Act).</span>
            </label>

            <button type="submit" disabled={busy || !signerName.trim() || !consent} className="t-btn-stamp t-tap w-full">
              {busy ? "Signing…" : "Sign"}
            </button>
          </form>
        )}

        {step === "embedded" && embedUrl && (
          <iframe title="Sign your proposal" src={embedUrl} className="h-96 w-full border border-edge" />
        )}

        {/* Failures that belong to no single field (starting the flow, the
            embedded provider) still get an alert with the problem named. */}
        {failure && !codeError && !signError && (
          <div role="alert" className="border border-stamp bg-stamp-wash">
            <ShareFailureBody failure={failure} />
          </div>
        )}
      </div>
    </section>
  );
}
