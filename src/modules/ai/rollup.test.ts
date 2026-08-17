/**
 * AI disposition rollup + the SC-002 default-on gate (T078), on real
 * Postgres (pglite, zero env vars): metric aggregation (line-level counts,
 * acceptance rate, median latency, token spend), rollup persistence per
 * company via `runDispositionRollup`, and — the binding rule — that
 * `setAiDraftingDefaultOn` enforces the >=80% gate in the DOMAIN layer.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aiAcceptanceRollup, aiEvent } from "@/db/schema/ai";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine, type EstimateLineReviewState } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  AI_ACCEPTANCE_GATE,
  AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES,
  AiRollupDomainError,
  computeAcceptanceMetricsInTx,
  getAiAcceptanceDashboard,
  isGateMet,
  runDispositionRollup,
  setAiDraftingDefaultOn,
  type AiAcceptanceMetrics,
} from "./rollup";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

interface Fixture {
  companyId: string;
  session: Session;
  estimateId: string;
}

async function makeCompanyFixture(slugSuffix: string): Promise<Fixture> {
  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Rollup Co", slug: `rollup-co-${slugSuffix}` }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  return withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: `owner@rollup-${slugSuffix}.test`, name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Rollup Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Rollup Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, status: "draft", taxRateBps: 0 }).returning({ id: estimate.id });
      return { companyId, session: { userId: owner!.id, companyId, role: "owner_office" as const }, estimateId: est!.id };
    },
    testDb.db,
  );
}

/** One draft-run ai_event + its lines in the given review states. */
async function seedDraftRun(
  fixture: Fixture,
  reviewStates: EstimateLineReviewState[],
  options: { latencyMs?: number; tokenUsage?: { inputTokens: number; outputTokens: number }; createdAt?: Date } = {},
): Promise<string> {
  return withCompany(
    fixture.companyId,
    async (tx) => {
      const [event] = await tx
        .insert(aiEvent)
        .values({
          companyId: fixture.companyId,
          kind: "estimate_draft",
          model: "claude-opus-5",
          inputHash: `hash-${Math.random().toString(36).slice(2)}`,
          disposition: "pending",
          latencyMs: options.latencyMs ?? null,
          tokenUsage: options.tokenUsage ?? null,
          ...(options.createdAt ? { createdAt: options.createdAt } : {}),
        })
        .returning({ id: aiEvent.id });
      let position = 1;
      for (const reviewState of reviewStates) {
        await tx.insert(estimateLine).values({
          companyId: fixture.companyId,
          estimateId: fixture.estimateId,
          position: position++,
          description: `AI line ${position}`,
          quantity: 1,
          baseQuantity: 1,
          unit: "ea",
          unitCostCents: 1000,
          otherCostCents: 1000,
          costUnclassified: true,
          markupBps: 0,
          source: "ai_inference",
          reviewState,
          aiEventId: event!.id,
          updatedBy: fixture.session.userId,
        });
      }
      return event!.id;
    },
    testDb.db,
  );
}

describe("computeAcceptanceMetricsInTx", () => {
  it("aggregates line counts, acceptance rate, median latency, and token spend over the window", async () => {
    const fixture = await makeCompanyFixture("metrics");
    await seedDraftRun(fixture, ["accepted", "accepted", "edited"], { latencyMs: 1000, tokenUsage: { inputTokens: 100, outputTokens: 40 } });
    await seedDraftRun(fixture, ["rejected", "unreviewed"], { latencyMs: 3000, tokenUsage: { inputTokens: 60, outputTokens: 20 } });

    const metrics = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    expect(metrics).toMatchObject({
      totalDraftedLines: 5,
      acceptedLines: 2,
      editedLines: 1,
      rejectedLines: 1,
      unreviewedLines: 1,
      dispositionedLines: 4,
      medianLatencyMs: 2000,
      tokenSpend: { inputTokens: 160, outputTokens: 60 },
    });
    expect(metrics.acceptanceRate).toBeCloseTo(0.5);
    expect(metrics.eventCounts.total).toBe(2);
  });

  it("events outside the 90-day window are excluded", async () => {
    const fixture = await makeCompanyFixture("window");
    await seedDraftRun(fixture, ["accepted"], { createdAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000) });
    const metrics = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    expect(metrics.totalDraftedLines).toBe(0);
    expect(metrics.acceptanceRate).toBeNull();
  });
});

describe("gate visibility of builder-surface rejections (fix round 1, review finding 2)", () => {
  it("counts a builder-form edit (updateLine, no explicit reviewState) and a builder delete (deleteLine) against the acceptance rate — driven through the REAL domain functions, not seeded review states", async () => {
    const { updateLine, deleteLine } = await import("@/modules/estimate");
    const { acceptLine } = await import("@/modules/estimate/dispositions");
    const fixture = await makeCompanyFixture("builder-drive");
    // One draft run of 10 unreviewed AI lines — the reviewer's repro shape.
    await seedDraftRun(fixture, Array.from({ length: 10 }, () => "unreviewed" as const));
    const lineRows = await withCompany(
      fixture.companyId,
      (tx) => tx.select({ id: estimateLine.id }).from(estimateLine).where(eq(estimateLine.estimateId, fixture.estimateId)),
      testDb.db,
    );
    expect(lineRows).toHaveLength(10);

    // 1 accepted via the review screen; 6 silently rewritten from the
    // builder form (updateLineAction sends NO reviewState); 3 deleted from
    // the builder.
    await acceptLine(fixture.session, { estimateLineId: lineRows[0]!.id }, testDb.db);
    for (const row of lineRows.slice(1, 7)) {
      await updateLine(fixture.session, { estimateLineId: row.id, patch: { unitCostCents: 1234 } }, testDb.db);
    }
    for (const row of lineRows.slice(7, 10)) {
      await deleteLine(fixture.session, { estimateLineId: row.id }, testDb.db);
    }

    const metrics = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    // Old code: edited lines stayed `unreviewed` and deleted lines vanished
    // from the table entirely, so this reported dispositioned=1,
    // acceptanceRate=1 and cleared the SC-002 gate at a real 10% acceptance.
    expect(metrics).toMatchObject({
      totalDraftedLines: 10,
      acceptedLines: 1,
      editedLines: 6,
      rejectedLines: 3,
      unreviewedLines: 0,
      dispositionedLines: 10,
    });
    expect(metrics.acceptanceRate).toBeCloseTo(0.1);
    expect(isGateMet(metrics)).toBe(false);
  });
});

describe("gate visibility of a rewrite AFTER acceptance (fix round 2, review N1 ruling)", () => {
  it("an accepted AI line rewritten from the builder becomes `edited` and the acceptance rate falls", async () => {
    const { updateLine } = await import("@/modules/estimate");
    const { acceptLine } = await import("@/modules/estimate/dispositions");
    const fixture = await makeCompanyFixture("accept-then-rewrite");
    await seedDraftRun(fixture, Array.from({ length: 20 }, () => "unreviewed" as const));
    const lineRows = await withCompany(
      fixture.companyId,
      (tx) => tx.select({ id: estimateLine.id }).from(estimateLine).where(eq(estimateLine.estimateId, fixture.estimateId)),
      testDb.db,
    );

    // Every line accepted on the review screen: a clean 100%.
    for (const row of lineRows) {
      await acceptLine(fixture.session, { estimateLineId: row.id }, testDb.db);
    }
    const accepted = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    expect(accepted.acceptanceRate).toBe(1);
    expect(isGateMet(accepted)).toBe(true);

    // Then four of them are rewritten from the BUILDER form (no explicit
    // reviewState). SC-002 asks whether AI lines survive review UNEDITED —
    // a line a human rewrote did not, whenever the rewrite happened, so
    // leaving these `accepted` would inflate the rate exactly the way
    // review finding 2's `unreviewed` case did.
    for (const row of lineRows.slice(0, 4)) {
      await updateLine(fixture.session, { estimateLineId: row.id, patch: { unitCostCents: 4321 } }, testDb.db);
    }

    const rewritten = await withCompany(
      fixture.companyId,
      (tx) => tx.select({ reviewState: estimateLine.reviewState }).from(estimateLine).where(eq(estimateLine.id, lineRows[0]!.id)),
      testDb.db,
    );
    expect(rewritten[0]?.reviewState).toBe("edited");

    const after = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    expect(after).toMatchObject({ totalDraftedLines: 20, acceptedLines: 16, editedLines: 4, dispositionedLines: 20 });
    expect(after.acceptanceRate).toBeCloseTo(0.8);
    expect(after.acceptanceRate!).toBeLessThan(accepted.acceptanceRate!);
  });
});

describe("a no-op Save cannot drive the gate down (fix round 3, review N7)", () => {
  it("re-Saving every accepted line with IDENTICAL values leaves the acceptance rate at 1.0", async () => {
    const { updateLine } = await import("@/modules/estimate");
    const { acceptLine } = await import("@/modules/estimate/dispositions");
    const fixture = await makeCompanyFixture("noop-save");
    await seedDraftRun(fixture, Array.from({ length: 20 }, () => "unreviewed" as const));
    const lineRows = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, fixture.estimateId)),
      testDb.db,
    );

    for (const row of lineRows) {
      await acceptLine(fixture.session, { estimateLineId: row.id }, testDb.db);
    }
    const accepted = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    expect(accepted.acceptanceRate).toBe(1);
    expect(isGateMet(accepted)).toBe(true);

    // Open each line in the builder and press Save without typing anything.
    // The form posts all five fields every time, so before N7's fix this
    // demoted all 20 to `edited` and took the rate to 0.0 — a gate that a
    // person could fail by doing nothing.
    for (const row of lineRows) {
      await updateLine(
        fixture.session,
        {
          estimateLineId: row.id,
          patch: {
            description: row.description,
            quantity: row.quantity,
            unit: row.unit,
            unitCostCents: row.unitCostCents,
            markupBps: row.markupBps,
          },
        },
        testDb.db,
      );
    }

    const after = await withCompany(fixture.companyId, (tx) => computeAcceptanceMetricsInTx(tx), testDb.db);
    expect(after).toMatchObject({ totalDraftedLines: 20, acceptedLines: 20, editedLines: 0, dispositionedLines: 20 });
    expect(after.acceptanceRate).toBe(1);
    expect(isGateMet(after)).toBe(true);
  });
});

describe("runDispositionRollup", () => {
  it("persists one rollup row per company so history accrues", async () => {
    const fixture = await makeCompanyFixture("persist");
    await seedDraftRun(fixture, ["accepted", "accepted", "accepted", "accepted", "edited"]);

    const first = await runDispositionRollup(testDb.db);
    expect(first.computedCompanyIds).toContain(fixture.companyId);
    expect(first.failedCompanyIds).toEqual([]);
    await runDispositionRollup(testDb.db);

    const rows = await withCompany(fixture.companyId, (tx) => tx.select().from(aiAcceptanceRollup), testDb.db);
    expect(rows.length).toBe(2); // two runs -> two history rows
    const metrics = rows[0]!.metrics as AiAcceptanceMetrics;
    expect(metrics.acceptanceRate).toBeCloseTo(0.8);
  });
});

describe("setAiDraftingDefaultOn — the SC-002 gate, enforced in the domain layer", () => {
  it("refuses to enable with no rollup history at all", async () => {
    const fixture = await makeCompanyFixture("no-history");
    await expect(setAiDraftingDefaultOn(fixture.session, true, testDb.db)).rejects.toMatchObject({ code: "gate_not_met" });
  });

  it("refuses to enable when the latest rollup is below the 80% gate", async () => {
    const fixture = await makeCompanyFixture("below-gate");
    await seedDraftRun(fixture, ["accepted", "edited", "edited"]); // 33%
    await runDispositionRollup(testDb.db);
    await expect(setAiDraftingDefaultOn(fixture.session, true, testDb.db)).rejects.toMatchObject({ code: "gate_not_met" });

    const [row] = await withoutTenant((tx) => tx.select({ flag: company.aiDraftingDefaultOn }).from(company).where(eq(company.id, fixture.companyId)), testDb.db);
    expect(row?.flag).toBe(false);
  });

  it("refuses to enable on a 100%-accepted but UNDER-SAMPLED rollup (fix round 1, review finding 14: one accepted line must not clear a population claim)", async () => {
    const fixture = await makeCompanyFixture("under-sample");
    await seedDraftRun(fixture, ["accepted"]); // rate 1.0, sample 1
    await runDispositionRollup(testDb.db);
    await expect(setAiDraftingDefaultOn(fixture.session, true, testDb.db)).rejects.toMatchObject({ code: "gate_not_met" });
    await expect(setAiDraftingDefaultOn(fixture.session, true, testDb.db)).rejects.toThrow(/at least 20 reviewed lines/);
  });

  it("enables at/above the gate, audits with gate evidence, and always allows disabling", async () => {
    const fixture = await makeCompanyFixture("at-gate");
    // Exactly 80% on exactly the minimum sample: 16 accepted / 4 edited.
    await seedDraftRun(fixture, [
      ...Array.from({ length: 16 }, () => "accepted" as const),
      ...Array.from({ length: 4 }, () => "edited" as const),
    ]);
    await runDispositionRollup(testDb.db);

    await setAiDraftingDefaultOn(fixture.session, true, testDb.db);
    let [row] = await withoutTenant((tx) => tx.select({ flag: company.aiDraftingDefaultOn }).from(company).where(eq(company.id, fixture.companyId)), testDb.db);
    expect(row?.flag).toBe(true);

    const audits = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.action, "ai_drafting_default_on_changed")),
      testDb.db,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.previousValue).toMatchObject({ aiDraftingDefaultOn: false });
    expect((audits[0]!.newValue as { gateEvidence: { acceptanceRate: number } }).gateEvidence.acceptanceRate).toBeCloseTo(0.8);

    // Disabling never consults the gate — even if a later rollup dropped below it.
    await seedDraftRun(fixture, ["edited", "edited", "edited"]);
    await runDispositionRollup(testDb.db);
    await setAiDraftingDefaultOn(fixture.session, false, testDb.db);
    [row] = await withoutTenant((tx) => tx.select({ flag: company.aiDraftingDefaultOn }).from(company).where(eq(company.id, fixture.companyId)), testDb.db);
    expect(row?.flag).toBe(false);
  });

  it("refuses non-owner sessions outright", async () => {
    const fixture = await makeCompanyFixture("role");
    const salesSession: Session = { ...fixture.session, role: "sales" };
    await expect(setAiDraftingDefaultOn(salesSession, true, testDb.db)).rejects.toMatchObject({ code: "forbidden" });
    await expect(setAiDraftingDefaultOn(salesSession, true, testDb.db)).rejects.toBeInstanceOf(AiRollupDomainError);
  });
});

describe("ai_acceptance_rollup is append-only (fix round 1, review finding 14 / migration 0036)", () => {
  it("rejects UPDATE and DELETE at both the GRANT layer (app_user) and the trigger layer (owner role)", async () => {
    const fixture = await makeCompanyFixture("append-only");
    await seedDraftRun(fixture, ["accepted"]);
    await runDispositionRollup(testDb.db);

    const { sql } = await import("drizzle-orm");
    const errorChain = (error: unknown): string => {
      const parts: string[] = [];
      let current: unknown = error;
      while (current instanceof Error) {
        parts.push(current.message);
        current = current.cause;
      }
      return parts.join(" | ");
    };
    const expectRejection = async (run: () => Promise<unknown>, pattern: RegExp) => {
      let thrown: unknown;
      try {
        await run();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(errorChain(thrown)).toMatch(pattern);
    };
    await expectRejection(() => withCompany(fixture.companyId, (tx) => tx.execute(sql`update ai_acceptance_rollup set metrics = '{}'::jsonb`), testDb.db), /permission denied/i);
    await expectRejection(() => withCompany(fixture.companyId, (tx) => tx.execute(sql`delete from ai_acceptance_rollup`), testDb.db), /permission denied/i);
    await expectRejection(() => withoutTenant((tx) => tx.execute(sql`update ai_acceptance_rollup set metrics = '{}'::jsonb`), testDb.db), /append-only/i);
    await expectRejection(() => withoutTenant((tx) => tx.execute(sql`delete from ai_acceptance_rollup`), testDb.db), /append-only/i);
  });
});

describe("getAiAcceptanceDashboard / isGateMet", () => {
  it("reports latest + history newest-first and evaluates the gate", async () => {
    const fixture = await makeCompanyFixture("dashboard");
    await seedDraftRun(fixture, Array.from({ length: AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES }, () => "accepted" as const));
    await runDispositionRollup(testDb.db);

    const dashboard = await getAiAcceptanceDashboard(fixture.session, testDb.db);
    expect(dashboard.latest).not.toBeNull();
    expect(dashboard.gateMet).toBe(true);
    expect(dashboard.aiDraftingDefaultOn).toBe(false);
    expect(dashboard.history.length).toBeGreaterThanOrEqual(1);
  });

  it("isGateMet is false for null metrics, null rate, sub-gate rates, and under-sampled rollups", () => {
    const sample = AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES;
    expect(isGateMet(null)).toBe(false);
    expect(isGateMet({ acceptanceRate: null, dispositionedLines: 0 } as AiAcceptanceMetrics)).toBe(false);
    expect(isGateMet({ acceptanceRate: AI_ACCEPTANCE_GATE - 0.01, dispositionedLines: sample } as AiAcceptanceMetrics)).toBe(false);
    expect(isGateMet({ acceptanceRate: 1, dispositionedLines: sample - 1 } as AiAcceptanceMetrics)).toBe(false); // finding 14
    expect(isGateMet({ acceptanceRate: AI_ACCEPTANCE_GATE, dispositionedLines: sample } as AiAcceptanceMetrics)).toBe(true);
  });
});
