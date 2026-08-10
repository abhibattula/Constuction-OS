"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { ProposalStatus } from "@/db/schema/proposal";
import type { ProposalEventListItem } from "@/modules/proposal";

interface ActivityFeedProps {
  status: ProposalStatus;
  events: ProposalEventListItem[];
  /** "full" (office proposal page — polls while live, T053) or "compact" (lead detail page — last 3, no poller). Defaults to "full". */
  variant?: "full" | "compact";
}

/**
 * Contractor real-time status feed (T053, group-L-brief.md binding decision
 * 4): chronological `proposal_event` list with type badges, actor, relative
 * time, and a short metadata summary — plus the same poller SHAPE
 * src/app/(office)/estimates/[id]/review/draft-status-poller.tsx
 * establishes (a bounded `router.refresh()` timer), so a contractor
 * watching this page sees homeowner activity land without a manual reload.
 * Polling only runs for the "full" variant, and only while the proposal is
 * still in a state where more events could plausibly arrive (sent through
 * signed-awaiting-payment) — it stops on every terminal state
 * (deposit_paid/expired/declined/superseded), matching "stops on terminal."
 *
 * Polish audit I14: the list itself is the live region. `aria-live="polite"`
 * with `aria-relevant="additions"` means a homeowner's action landing in the
 * feed is announced when it arrives, and only the new line is announced —
 * previously the poller mutated this list in complete silence.
 *
 * VISUALLY it is the record copy: pink-tinted, ruled, actor and time typed in
 * the margin. Anything the HOMEOWNER did carries the canary tag, so a
 * contractor can see at a glance which lines came from the customer's side.
 */
export function ActivityFeed({ status, events, variant = "full" }: ActivityFeedProps) {
  const router = useRouter();
  const [pollCount, setPollCount] = useState(0);
  const shouldPoll = variant === "full" && ACTIVE_POLL_STATUSES.has(status) && pollCount < MAX_POLLS;

  useEffect(() => {
    if (!shouldPoll) return;
    const interval = setInterval(() => {
      setPollCount((n) => n + 1);
      router.refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [shouldPoll, router]);

  const visibleEvents = variant === "compact" ? events.slice(0, 3) : events;

  if (visibleEvents.length === 0) {
    return <p className="text-sm text-ink-soft">No activity yet.</p>;
  }

  return (
    <ul className="ruled" aria-live="polite" aria-relevant="additions">
      {visibleEvents.map((event) => {
        const tone = TYPE_TONE[event.type] ?? "ink";
        const summary = metadataSummary(event.type, event.metadata);
        return (
          <li key={event.id} className="flex items-start justify-between gap-3 py-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`t-chip ${TONE_CLASS[tone]}`}>{TYPE_BADGE[event.type] ?? "Event"}</span>
                <span className="text-sm font-medium text-ink">{EVENT_LABELS[event.type] ?? event.type}</span>
              </div>
              <span className="t-data text-xs text-ink-soft">
                {formatActor(event.actor)}
                {summary ? ` · ${summary}` : ""}
              </span>
            </div>
            <span className="t-data shrink-0 text-xs text-ink-soft">{formatRelativeTime(new Date(event.createdAt))}</span>
          </li>
        );
      })}
    </ul>
  );
}

const ACTIVE_POLL_STATUSES: ReadonlySet<ProposalStatus> = new Set(["sent", "viewed", "option_selected", "signed"]);
/** ~4 minutes of polling at the interval below — a bounded background refresh while someone genuinely has the tab open, not an indefinite timer. A manual reload always shows current state regardless. */
const MAX_POLLS = 60;
const POLL_INTERVAL_MS = 4000;

export const EVENT_LABELS: Record<string, string> = {
  sent: "Sent to homeowner",
  viewed: "Viewed",
  option_selected: "Selected an option",
  question_asked: "Asked a question",
  otp_requested: "Verification code requested",
  otp_verified: "Verification code confirmed",
  signed: "Signed",
  sign_failed: "Signing needs attention",
  payment_started: "Payment started",
  payment_succeeded: "Deposit paid",
  payment_failed: "Payment failed",
  expired: "Link expired",
  declined: "Declined",
  refresh_requested: "Homeowner requested a fresh link",
};

/**
 * The tone is the copy grammar, not decoration: canary means it happened on
 * the customer's copy, ink means it is settled, red means it needs a human,
 * pencil means it is still in flight.
 */
type Tone = "ink" | "red" | "pencil" | "canary";

const TONE_CLASS: Record<Tone, string> = {
  ink: "text-ink",
  red: "text-stamp-text",
  pencil: "text-pencil border-dashed",
  canary: "bg-canary text-[#23211C] border-edge",
};

const TYPE_TONE: Record<string, Tone> = {
  sent: "canary",
  viewed: "canary",
  option_selected: "canary",
  question_asked: "canary",
  refresh_requested: "canary",
  otp_requested: "pencil",
  payment_started: "pencil",
  otp_verified: "ink",
  signed: "ink",
  payment_succeeded: "ink",
  sign_failed: "red",
  payment_failed: "red",
  expired: "red",
  declined: "red",
};

const TYPE_BADGE: Record<string, string> = {
  sent: "Sent",
  viewed: "Viewed",
  option_selected: "Option",
  question_asked: "Question",
  otp_requested: "OTP",
  otp_verified: "OTP",
  signed: "Signed",
  sign_failed: "Failed",
  payment_started: "Payment",
  payment_succeeded: "Paid",
  payment_failed: "Failed",
  expired: "Expired",
  declined: "Declined",
  refresh_requested: "Refresh",
};

function formatActor(actor: string): string {
  if (actor === "homeowner") return "Homeowner";
  if (actor === "system") return "System";
  if (actor.startsWith("user:")) return "Team";
  return actor;
}

/** Short, human summary of an event's `metadata` JSON — deliberately narrow (only the fields worth surfacing inline), never a raw JSON dump. */
function metadataSummary(type: string, metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const m = metadata as Record<string, unknown>;
  switch (type) {
    case "option_selected":
      return typeof m.tier === "string" ? `Tier: ${m.tier}` : null;
    case "question_asked":
      return typeof m.preview === "string" ? `"${m.preview}"` : null;
    case "payment_failed":
      return typeof m.failureCode === "string" ? `Reason: ${m.failureCode}` : typeof m.reason === "string" ? m.reason : null;
    case "sign_failed":
      return typeof m.reason === "string" ? m.reason : null;
    case "otp_verified":
    case "otp_requested":
      return typeof m.mode === "string" ? `Mode: ${m.mode}` : typeof m.verificationMode === "string" ? `Mode: ${m.verificationMode}` : null;
    default:
      return null;
  }
}

function formatRelativeTime(date: Date): string {
  const diffSeconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (diffSeconds < 60) return "just now";
  const minutes = Math.round(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString();
}
