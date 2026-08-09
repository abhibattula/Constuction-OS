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

  if (gaveUp) {
    return (
      <p className="text-xs text-foreground/60">
        Still working on it.{" "}
        <button type="button" onClick={() => router.refresh()} className="underline underline-offset-2 hover:no-underline">
          Check again
        </button>
        .
      </p>
    );
  }

  return <p className="text-xs text-foreground/60">Reading the file and proposing a column mapping…</p>;
}
