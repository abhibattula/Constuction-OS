"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * "Streaming" review UI (T038, group-H-brief.md binding decision 3):
 * `draft_status` is polled, not literally token-streamed — the pipeline's
 * structured output is validated server-side before it can be trusted
 * (constitution II), so there is nothing safe to stream token-by-token to
 * the browser. Instead, while the draft is `queued`/`drafting`, this
 * invisible client component calls `router.refresh()` on a ~2s timer,
 * which re-runs the (server-component) page and shows the latest
 * `draft_status` — a plain progressive-enhancement affordance: with JS
 * disabled the page just doesn't auto-refresh, a manual reload still shows
 * current status.
 */
export function DraftStatusPoller() {
  const router = useRouter();

  useEffect(() => {
    const interval = setInterval(() => {
      router.refresh();
    }, 2000);
    return () => clearInterval(interval);
  }, [router]);

  return null;
}
