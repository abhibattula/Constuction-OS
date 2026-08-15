/**
 * SC-004 instrumentation (T065): latency computation (pure) + that both
 * branches emit the right named PostHog event with a computed latencyMs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { trackMock } = vi.hoisted(() => ({ trackMock: vi.fn() }));
vi.mock("@/lib/observability", () => ({ track: trackMock }));

import { computeAckLatencyMs, recordAckSent, recordFlaggedManual } from "./metrics";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("computeAckLatencyMs", () => {
  it("computes the millisecond difference", () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const completedAt = new Date("2026-01-01T00:01:30.000Z");
    expect(computeAckLatencyMs(createdAt, completedAt)).toBe(90_000);
  });
});

describe("recordAckSent", () => {
  it("tracks sc004_ack_sent with the computed latency, keyed by companyId", () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const completedAt = new Date("2026-01-01T00:00:45.000Z");
    recordAckSent({ companyId: "company-1", leadId: "lead-1", createdAt, completedAt });
    expect(trackMock).toHaveBeenCalledWith("sc004_ack_sent", { leadId: "lead-1", latencyMs: 45_000 }, "company-1");
  });

  it("defaults completedAt to now when omitted", () => {
    const createdAt = new Date(Date.now() - 1000);
    recordAckSent({ companyId: "company-1", leadId: "lead-1", createdAt });
    const call = trackMock.mock.calls[0]!;
    expect(call[0]).toBe("sc004_ack_sent");
    expect((call[1] as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(1000);
  });
});

describe("recordFlaggedManual", () => {
  it("tracks sc004_flagged_manual with the computed latency", () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const completedAt = new Date("2026-01-01T00:02:00.000Z");
    recordFlaggedManual({ companyId: "company-1", leadId: "lead-2", createdAt, completedAt });
    expect(trackMock).toHaveBeenCalledWith("sc004_flagged_manual", { leadId: "lead-2", latencyMs: 120_000 }, "company-1");
  });
});
