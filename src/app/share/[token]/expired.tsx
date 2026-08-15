"use client";

import { useState } from "react";
import { Announce, Outcome } from "@/app/_ui/live";
import { Stamp } from "@/app/_ui/ticket";
import { explainShareFailure, ShareFailureBody, type ShareApiError, type ShareFailure } from "./failure";

interface ExpiredViewProps {
  token: string;
}

const ATTEMPT = {
  couldNot: "request a fresh link",
  retry: "Try again in a moment, or contact your contractor directly.",
} as const;

/**
 * Expired share-link view (T090): the terminal `expired` state, now with a
 * working "Request a fresh link" affordance — POSTs to
 * `/api/share/[token]/request-refresh`, which logs a `refresh_requested`
 * event and notifies whoever can act on it (src/modules/proposal/
 * share-actions.ts's `requestRefresh`). Fulfillment is NOT automatic: the
 * contractor still has to create and send a new proposal version — this
 * button only starts that conversation.
 *
 * Polish audit I14: the outcome is written into a live region that is present
 * from first render and takes focus, rather than replacing the button (and the
 * element holding focus) with a freshly-mounted status paragraph.
 */
export function ExpiredView({ token }: ExpiredViewProps) {
  const [status, setStatus] = useState<"idle" | "submitting" | "sent">("idle");
  const [failure, setFailure] = useState<ShareFailure | null>(null);

  async function handleClick(): Promise<void> {
    setStatus("submitting");
    setFailure(null);
    try {
      const response = await fetch(`/api/share/${encodeURIComponent(token)}/request-refresh`, { method: "POST" });
      if (!response.ok) {
        // Explained rather than echoed (review P-14) — this button's own
        // refusals are rate limits and dead tokens, and a homeowner who has
        // already hit an expired link should not then be handed a domain
        // sentence with a state name in brackets.
        const body: ShareApiError = await response.json().catch(() => ({}));
        setStatus("idle");
        setFailure(explainShareFailure(body, ATTEMPT));
        return;
      }
      setStatus("sent");
    } catch {
      setStatus("idle");
      setFailure(explainShareFailure({}, ATTEMPT));
    }
  }

  return (
    <main className="border border-edge bg-ground-raised">
      <div className="ticket-head flex items-center justify-between gap-3 px-4 py-3">
        <span className="t-label text-ink-soft">Roofing proposal</span>
        <Stamp tone="red">Expired</Stamp>
      </div>

      <div className="flex flex-col gap-4 px-4 py-6">
        <h1 className="t-display text-2xl">This link has expired</h1>
        <p className="text-sm text-ink-soft">
          This proposal&apos;s review window has closed. Request a fresh link and your contractor will send an updated
          one.
        </p>

        <Announce>
          {status === "sent" ? (
            <Outcome className="border border-ink bg-ground-sunk px-3 py-2.5 text-sm text-ink">
              Sent — your contractor has been notified and will follow up with a new link.
            </Outcome>
          ) : null}
        </Announce>

        {status !== "sent" && (
          <button type="button" onClick={handleClick} disabled={status === "submitting"} className="t-btn-stamp t-tap w-full">
            {status === "submitting" ? "Requesting…" : "Request a fresh link"}
          </button>
        )}

        {failure && (
          <div role="alert" className="border border-stamp bg-stamp-wash">
            <ShareFailureBody failure={failure} />
          </div>
        )}
      </div>
    </main>
  );
}
