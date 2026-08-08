/**
 * AI draft staleness threshold (group-H fix-round-1, Finding 1). Pure —
 * zero env vars, no DB — backs both requestAiDraft's stale-requeue guard
 * (estimate/index.test.ts) and the review page's poller "taking too long"
 * message (draft-status-poller.tsx, not directly testable — this repo has
 * no React component test harness — so this pure module IS the tested
 * surface for that logic).
 */
import { describe, expect, it } from "vitest";
import { AI_DRAFT_STALE_THRESHOLD_MS, isAiDraftStale } from "./draft-staleness";

describe("isAiDraftStale", () => {
  it("is false for a very recent update", () => {
    const now = new Date("2026-08-08T12:00:00.000Z");
    const updatedAt = new Date(now.getTime() - 60_000); // 1 minute ago
    expect(isAiDraftStale(updatedAt, now)).toBe(false);
  });

  it("is false just under the threshold", () => {
    const now = new Date("2026-08-08T12:00:00.000Z");
    const updatedAt = new Date(now.getTime() - (AI_DRAFT_STALE_THRESHOLD_MS - 1));
    expect(isAiDraftStale(updatedAt, now)).toBe(false);
  });

  it("is true exactly at the threshold and beyond", () => {
    const now = new Date("2026-08-08T12:00:00.000Z");
    expect(isAiDraftStale(new Date(now.getTime() - AI_DRAFT_STALE_THRESHOLD_MS), now)).toBe(true);
    expect(isAiDraftStale(new Date(now.getTime() - AI_DRAFT_STALE_THRESHOLD_MS - 1), now)).toBe(true);
  });

  it("accepts ISO string inputs (the shape a server component passes a client component)", () => {
    const now = "2026-08-08T12:00:00.000Z";
    const staleUpdatedAt = "2026-08-08T11:00:00.000Z"; // an hour before `now`
    expect(isAiDraftStale(staleUpdatedAt, now)).toBe(true);
    const freshUpdatedAt = "2026-08-08T11:59:30.000Z"; // 30s before `now`
    expect(isAiDraftStale(freshUpdatedAt, now)).toBe(false);
  });

  it("defaults `now` to the real current time when omitted", () => {
    expect(isAiDraftStale(new Date())).toBe(false);
    expect(isAiDraftStale(new Date(Date.now() - AI_DRAFT_STALE_THRESHOLD_MS - 60_000))).toBe(true);
  });
});
