"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { isAiDraftStale } from "@/modules/estimate/draft-staleness";

interface DraftStatusPollerProps {
  estimateId: string;
  /** ISO timestamp of the estimate's last update — the staleness clock (see src/modules/estimate/draft-staleness.ts). */
  updatedAt: string;
}

/**
 * "Streaming" review UI (T038, group-H-brief.md binding decision 3):
 * `draft_status` is polled, not literally token-streamed — the pipeline's
 * structured output is validated server-side before it can be trusted
 * (constitution II), so there is nothing safe to stream token-by-token to
 * the browser. While the draft is `queued`/`drafting`, this component calls
 * `router.refresh()` on a ~2s timer, which re-runs the (server-component)
 * page and shows the latest `draft_status` — a plain progressive-
 * enhancement affordance: with JS disabled the page just doesn't
 * auto-refresh, a manual reload still shows current status. This component
 * is only ever rendered by the page while `draft_status` is `queued`/
 * `drafting` in the first place — once a refresh reveals `ready`/`failed`,
 * the page stops rendering it at all, which unmounts it and clears the
 * interval; no separate "stop" signal is needed here.
 *
 * Finding 1c (group-H fix-round-1): a stuck draft must not poll forever
 * with no visible signal — once `updatedAt` is at least
 * `AI_DRAFT_STALE_THRESHOLD_MS` old (the same threshold `requestAiDraft`
 * uses to allow a re-request — see draft-staleness.ts), this GIVES UP:
 * stops auto-refreshing and shows a "taking too long" message with a
 * manual "check status" affordance instead of silently spinning.
 *
 * The live phase sentence lives in the page's persistent status region
 * (polish audit I14); this component owns only the give-up affordance, which
 * IS newly-mounted content and therefore keeps its own `role="alert"` — a
 * stuck draft is something the user must be told about, not a phase.
 */
export function DraftStatusPoller({ estimateId, updatedAt }: DraftStatusPollerProps) {
  const router = useRouter();
  const [tooSlow, setTooSlow] = useState(() => isAiDraftStale(updatedAt));

  useEffect(() => {
    if (tooSlow) return;
    const interval = setInterval(() => {
      if (isAiDraftStale(updatedAt)) {
        setTooSlow(true);
        return;
      }
      router.refresh();
    }, 2000);
    return () => clearInterval(interval);
  }, [router, updatedAt, tooSlow]);

  if (tooSlow) {
    return (
      <p role="alert" className="border border-stamp bg-stamp-wash px-3 py-2.5 text-sm text-ink">
        This is taking longer than expected.{" "}
        <button type="button" onClick={() => router.refresh()} className="t-link">
          Check status
        </button>
        , or go back to the{" "}
        <Link href={`/estimates/${estimateId}`} className="t-link">
          builder
        </Link>{" "}
        to request the draft again.
      </p>
    );
  }

  return null;
}
