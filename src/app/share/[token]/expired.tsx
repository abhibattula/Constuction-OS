"use client";

import { useState } from "react";

interface ExpiredViewProps {
  token: string;
}

/**
 * Expired share-link view (T090): the terminal `expired` state, now with a
 * working "Request a fresh link" affordance — POSTs to
 * `/api/share/[token]/request-refresh`, which logs a `refresh_requested`
 * event and notifies whoever can act on it (src/modules/proposal/
 * share-actions.ts's `requestRefresh`). Fulfillment is NOT automatic: the
 * contractor still has to create and send a new proposal version — this
 * button only starts that conversation.
 */
export function ExpiredView({ token }: ExpiredViewProps) {
  const [status, setStatus] = useState<"idle" | "submitting" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function handleClick(): Promise<void> {
    setStatus("submitting");
    setError(null);
    try {
      const response = await fetch(`/api/share/${encodeURIComponent(token)}/request-refresh`, { method: "POST" });
      if (!response.ok) {
        const body: { error?: string } = await response.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not request a fresh link — try again.");
      }
      setStatus("sent");
    } catch (err) {
      setStatus("idle");
      setError(err instanceof Error ? err.message : "Could not request a fresh link — try again.");
    }
  }

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
      <h1 className="text-lg font-semibold">This link has expired</h1>
      <p className="text-sm text-foreground/70">
        This proposal&apos;s review window has closed. Request a fresh link and your contractor will send an updated one.
      </p>
      {status === "sent" ? (
        <p role="status" className="rounded-default border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
          Sent — your contractor has been notified and will follow up with a new link.
        </p>
      ) : (
        <button
          type="button"
          onClick={handleClick}
          disabled={status === "submitting"}
          className="rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:opacity-50"
        >
          {status === "submitting" ? "Requesting…" : "Request a fresh link"}
        </button>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </main>
  );
}
