"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

const MAX_POLLS = 30;
const POLL_INTERVAL_MS = 3_000;

/**
 * While a batch sits `uploaded` (the parse/mapping background job hasn't
 * run yet), poll for the status flip to `mapping`/`failed` — same pattern
 * as src/app/share/[token]/pay/payment-status-poller.tsx. The parent page
 * only renders this while status is `uploaded`; once a refresh reveals
 * `mapping` (or `failed`) it naturally stops being rendered.
 *
 * Polish audit I14: the phase text lives in a live region that is mounted
 * from first render and then rewritten, so the flip is announced rather than
 * silently swapping the page under a screen-reader user.
 */
export function BatchStatusPoller() {
  const router = useRouter();
  const [pollCount, setPollCount] = useState(0);
  const gaveUp = pollCount >= MAX_POLLS;

  useEffect(() => {
    if (gaveUp) return;
    const interval = setInterval(() => {
      setPollCount((n) => n + 1);
      router.refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [router, gaveUp]);

  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden="true" className={`relative h-1 overflow-hidden bg-ground-sunk ${gaveUp ? "" : "advancing"}`} />
      <div role="status" aria-live="polite" aria-atomic="true">
        {gaveUp ? (
          <p className="text-sm text-ink-soft">
            Still working on it.{" "}
            <button type="button" onClick={() => router.refresh()} className="t-link">
              Check again
            </button>
            .
          </p>
        ) : (
          <p className="text-sm text-ink-soft">Reading the file and proposing a column mapping…</p>
        )}
      </div>
    </div>
  );
}
