"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

/** Give up after this many refreshes (~5 minutes at the 10s interval below) — an ACH transfer can legitimately take days, so this is purely "stop hammering the server while this tab is left open," not a staleness signal (unlike src/app/(office)/estimates/[id]/review/draft-status-poller.tsx's AI-draft timeout, which DOES mean something is stuck). */
const MAX_POLLS = 30;
const POLL_INTERVAL_MS = 10_000;

/**
 * Poller pattern (T051/T052, reusing the shape of
 * src/app/(office)/estimates/[id]/review/draft-status-poller.tsx): while a
 * payment is `processing` (ACH) or was just submitted, this component calls
 * `router.refresh()` on a timer so the page picks up the webhook-driven
 * state flip (succeeded/failed/still-processing) without a manual reload.
 * The PARENT page only ever renders this while `getPayPageData` still
 * reports `processing` — once a refresh reveals `paid`/`ready` (retry) it
 * naturally stops rendering, unmounting this and clearing the interval.
 *
 * The phase sentence itself lives in the parent page's persistent live region
 * (polish audit I14), so this component owns only the "we stopped checking"
 * affordance — a printer that has stopped advancing the roll.
 */
export function PaymentStatusPoller() {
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

  if (gaveUp) {
    return (
      <p className="border border-pencil border-dashed px-3 py-2.5 text-sm text-ink-soft">
        Still processing.{" "}
        <button type="button" onClick={() => router.refresh()} className="t-link">
          Check again
        </button>
        .
      </p>
    );
  }

  return (
    <p aria-hidden="true" className="relative h-1 overflow-hidden bg-ground-sunk advancing" />
  );
}
