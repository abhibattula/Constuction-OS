/**
 * AI draft staleness threshold (group-H fix-round-1, Finding 1: stuck-queued
 * is unrecoverable in-product). How long a draft may sit `queued`/`drafting`
 * before it's treated as stuck rather than genuinely in progress — past
 * this, `requestAiDraft` (src/modules/estimate/index.ts) allows a
 * re-request instead of rejecting with `draft_in_progress`, and the review
 * page's poller (src/app/(office)/estimates/[id]/review/draft-status-poller.tsx)
 * gives up auto-refreshing and shows a "taking too long" message.
 *
 * PURE, framework-agnostic module — no `import "server-only"`, no DB. The
 * poller is a "use client" component; a client component can never import
 * anything `server-only`-gated, so this constant/logic lives here rather
 * than inline in estimate/index.ts (which IS server-only), and both sides
 * import this ONE shared module instead of duplicating the threshold.
 */
export const AI_DRAFT_STALE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

/**
 * True once `updatedAt` is at least `AI_DRAFT_STALE_THRESHOLD_MS` in the
 * past, relative to `now` (defaults to the real current time; overridable
 * for tests). Accepts `Date` or an ISO string (the client poller only has
 * an ISO string — server components serialize `Date` across the boundary).
 */
export function isAiDraftStale(updatedAt: Date | string, now: Date | string = new Date()): boolean {
  const updatedAtMs = typeof updatedAt === "string" ? new Date(updatedAt).getTime() : updatedAt.getTime();
  const nowMs = typeof now === "string" ? new Date(now).getTime() : now.getTime();
  return nowMs - updatedAtMs >= AI_DRAFT_STALE_THRESHOLD_MS;
}
