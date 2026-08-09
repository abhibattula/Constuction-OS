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
 * Also mounted (compact, no poller) on the lead detail page's activity
 * summary once that page exists — src/app/(office)/leads/[id]/ is US3
 * scope (T058-T066), not yet built as of this task; this component is
 * written variant-ready for that integration rather than deferred entirely.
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
    return <p className="text-sm text-foreground/60">No activity yet.</p>;
  }

  return (
    <ul className="flex flex-col gap-2 text-sm">
      {visibleEvents.map((event) => {
        const badge = TYPE_BADGE[event.type] ?? DEFAULT_BADGE;
        const summary = metadataSummary(event.type, event.metadata);
        return (
          <li key={event.id} className="flex items-start justify-between gap-3 border-b border-muted pb-2 last:border-0 last:pb-0">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <span className={`rounded-default px-1.5 py-0.5 text-[10px] font-medium uppercase ${badge.className}`}>{badge.label}</span>
                <span className="font-medium">{EVENT_LABELS[event.type] ?? event.type}</span>
              </div>
              <span className="text-xs text-foreground/60">
                {formatActor(event.actor)}
                {summary ? ` · ${summary}` : ""}
              </span>
            </div>
            <span className="shrink-0 text-xs text-foreground/50">{formatRelativeTime(new Date(event.createdAt))}</span>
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

interface Badge {
  label: string;
  className: string;
}

const DEFAULT_BADGE: Badge = { label: "Event", className: "bg-muted text-foreground/70" };

const TYPE_BADGE: Record<string, Badge> = {
  sent: { label: "Sent", className: "bg-muted text-foreground/70" },
  viewed: { label: "Viewed", className: "bg-muted text-foreground/70" },
  option_selected: { label: "Option", className: "bg-accent/10 text-accent" },
  question_asked: { label: "Question", className: "bg-accent/10 text-accent" },
  otp_requested: { label: "OTP", className: "bg-muted text-foreground/70" },
  otp_verified: { label: "OTP", className: "bg-emerald-100 text-emerald-800" },
  signed: { label: "Signed", className: "bg-emerald-100 text-emerald-800" },
  sign_failed: { label: "Failed", className: "bg-red-100 text-red-800" },
  payment_started: { label: "Payment", className: "bg-muted text-foreground/70" },
  payment_succeeded: { label: "Paid", className: "bg-emerald-100 text-emerald-800" },
  payment_failed: { label: "Failed", className: "bg-red-100 text-red-800" },
  expired: { label: "Expired", className: "bg-amber-100 text-amber-900" },
  declined: { label: "Declined", className: "bg-red-100 text-red-800" },
  refresh_requested: { label: "Refresh", className: "bg-muted text-foreground/70" },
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
