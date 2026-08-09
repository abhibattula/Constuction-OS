// SERVER-ONLY MODULE: reads/writes the database via withCompany/
// withoutTenant. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, desc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { aiAcceptanceRollup, aiEvent } from "@/db/schema/ai";
import { company } from "@/db/schema/company";
import { estimateLine } from "@/db/schema/estimate";
import type { Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { writeAudit } from "@/modules/audit";

/**
 * AI disposition rollup + the SC-002 default-on gate (T078).
 *
 * The weekly `ai/disposition.rollup` cron (src/jobs/rollup.ts) calls
 * `runDispositionRollup`, which — per company — aggregates the trailing 90
 * days of drafting activity (`ai_event` kinds `estimate_draft`/
 * `line_suggest`) into an `ai_acceptance_rollup` row, so acceptance history
 * ACCRUES instead of being recomputed and forgotten.
 *
 * Two granularities, both kept because they answer different questions:
 *   - LINE-level (the SC-002 number): `estimate_line` rows linked to a
 *     window ai_event, counted by `review_state`. This is the per-line
 *     record dispositions.ts names authoritative — an `ai_event` row is
 *     per DRAFT RUN and its single `disposition` column is last-write-wins
 *     across the run's lines, so it cannot express "7 accepted, 3 edited".
 *     KNOWN LIMIT: a line hard-deleted from the builder no longer appears
 *     here (its rejection is still captured event-level via I6's
 *     recordDisposition call).
 *   - EVENT-level: dispositions/latency/token spend per ai_event — the
 *     model-ops view (how fast, how expensive, how many runs died pending).
 *
 * `acceptanceRate` = acceptedLines / dispositionedLines (accepted + edited
 * + rejected — never counts still-unreviewed lines in the denominator),
 * `null` until at least one line has been dispositioned.
 *
 * THE GATE (enforced HERE, in the domain layer — not just the settings
 * UI): `company.ai_drafting_default_on` may only be flipped ON when the
 * latest rollup's acceptance rate meets `AI_ACCEPTANCE_GATE` (SC-002's
 * "at least 80% of drafted lines survive human review unedited",
 * constitution's default-on launch gate). Disabling is always allowed.
 * Manual "Draft with AI" is unaffected either way.
 */

/** SC-002: >=80% of drafted lines survive human review unedited. */
export const AI_ACCEPTANCE_GATE = 0.8;

/**
 * Minimum dispositioned lines before the gate can be met (fix round 1,
 * review finding 14): SC-002 is a population claim, and without a floor a
 * single accepted line reported acceptanceRate = 1 and cleared it. Twenty
 * dispositioned lines is roughly two fully-reviewed drafted estimates
 * (~10 lines each — evals/golden's scenarios run 5-9 lines, real roofs
 * trend higher), and it is the smallest sample where one mis-scored line
 * moves the rate by <=5 percentage points, i.e. a single line can no
 * longer flip an 80% verdict on its own.
 */
export const AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES = 20;

/** Trailing window each rollup aggregates. */
export const ROLLUP_WINDOW_DAYS = 90;

const ROLLUP_KINDS = ["estimate_draft", "line_suggest"] as const;

export class AiRollupDomainError extends Error {
  constructor(
    message: string,
    readonly code: "forbidden" | "gate_not_met",
  ) {
    super(message);
    this.name = "AiRollupDomainError";
  }
}

export interface AiAcceptanceMetrics {
  /** Line-level (SC-002): estimate lines linked to a window draft event. */
  totalDraftedLines: number;
  acceptedLines: number;
  editedLines: number;
  rejectedLines: number;
  unreviewedLines: number;
  dispositionedLines: number;
  /** acceptedLines / dispositionedLines; null until anything is dispositioned. */
  acceptanceRate: number | null;
  /** Event-level: per draft-run counts + model ops. */
  eventCounts: { total: number; pending: number; accepted: number; edited: number; rejected: number };
  medianLatencyMs: number | null;
  tokenSpend: { inputTokens: number; outputTokens: number };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Aggregate the trailing window for ONE company, on an already-open tenant transaction. */
export async function computeAcceptanceMetricsInTx(tx: DatabaseTransaction, now: Date = new Date()): Promise<AiAcceptanceMetrics> {
  const windowStart = new Date(now.getTime() - ROLLUP_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const events = await tx
    .select({
      id: aiEvent.id,
      disposition: aiEvent.disposition,
      latencyMs: aiEvent.latencyMs,
      tokenUsage: aiEvent.tokenUsage,
    })
    .from(aiEvent)
    .where(and(inArray(aiEvent.kind, [...ROLLUP_KINDS]), gte(aiEvent.createdAt, windowStart)));

  const eventCounts = { total: events.length, pending: 0, accepted: 0, edited: 0, rejected: 0 };
  const latencies: number[] = [];
  const tokenSpend = { inputTokens: 0, outputTokens: 0 };
  for (const event of events) {
    eventCounts[event.disposition] += 1;
    if (event.latencyMs !== null) latencies.push(event.latencyMs);
    const usage = event.tokenUsage as { inputTokens?: unknown; outputTokens?: unknown } | null;
    if (usage && typeof usage.inputTokens === "number") tokenSpend.inputTokens += usage.inputTokens;
    if (usage && typeof usage.outputTokens === "number") tokenSpend.outputTokens += usage.outputTokens;
  }

  const lineCounts = { unreviewed: 0, accepted: 0, edited: 0, rejected: 0 };
  if (events.length > 0) {
    const lines = await tx
      .select({ reviewState: estimateLine.reviewState })
      .from(estimateLine)
      .where(
        and(
          isNotNull(estimateLine.aiEventId),
          inArray(
            estimateLine.aiEventId,
            events.map((e) => e.id),
          ),
        ),
      );
    for (const line of lines) {
      lineCounts[line.reviewState] += 1;
    }
  }

  const totalDraftedLines = lineCounts.unreviewed + lineCounts.accepted + lineCounts.edited + lineCounts.rejected;
  const dispositionedLines = lineCounts.accepted + lineCounts.edited + lineCounts.rejected;

  return {
    totalDraftedLines,
    acceptedLines: lineCounts.accepted,
    editedLines: lineCounts.edited,
    rejectedLines: lineCounts.rejected,
    unreviewedLines: lineCounts.unreviewed,
    dispositionedLines,
    acceptanceRate: dispositionedLines === 0 ? null : lineCounts.accepted / dispositionedLines,
    eventCounts,
    medianLatencyMs: median(latencies),
    tokenSpend,
  };
}

export interface RunDispositionRollupResult {
  computedCompanyIds: string[];
  failedCompanyIds: string[];
}

/**
 * The weekly cron's core (directly testable — no Inngest `step` wrapper,
 * same convention as every other job core in src/jobs). Scans companies
 * cross-tenant (`withoutTenant`, the sanctioned system-sweep category),
 * then computes + persists each company's rollup under its own
 * `withCompany` context so RLS governs every write. A failing company is
 * captured and skipped, never allowed to sink the whole sweep.
 */
export async function runDispositionRollup(db?: Database, now: Date = new Date()): Promise<RunDispositionRollupResult> {
  const companies = await withoutTenant((tx) => tx.select({ id: company.id }).from(company), db);
  const windowStart = new Date(now.getTime() - ROLLUP_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const computedCompanyIds: string[] = [];
  const failedCompanyIds: string[] = [];
  for (const row of companies) {
    try {
      await withCompany(
        row.id,
        async (tx) => {
          const metrics = await computeAcceptanceMetricsInTx(tx, now);
          await tx.insert(aiAcceptanceRollup).values({
            companyId: row.id,
            periodStart: windowStart,
            periodEnd: now,
            metrics,
            computedAt: now,
          });
        },
        db,
      );
      computedCompanyIds.push(row.id);
    } catch (error) {
      captureError(error, { companyId: row.id, stage: "ai-disposition-rollup" });
      failedCompanyIds.push(row.id);
    }
  }
  return { computedCompanyIds, failedCompanyIds };
}

export interface AiAcceptanceRollupRow {
  id: string;
  periodStart: Date;
  periodEnd: Date;
  computedAt: Date;
  metrics: AiAcceptanceMetrics;
}

export interface AiAcceptanceDashboard {
  latest: AiAcceptanceRollupRow | null;
  /** Newest-first history (latest included) for the trend list. */
  history: AiAcceptanceRollupRow[];
  aiDraftingDefaultOn: boolean;
  /** The SC-002 gate, evaluated against `latest` — false when no rollup or nothing dispositioned yet. */
  gateMet: boolean;
}

/** Everything /settings/ai renders in one call. */
export async function getAiAcceptanceDashboard(session: Session, db?: Database): Promise<AiAcceptanceDashboard> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const rows = await tx
        .select({
          id: aiAcceptanceRollup.id,
          periodStart: aiAcceptanceRollup.periodStart,
          periodEnd: aiAcceptanceRollup.periodEnd,
          computedAt: aiAcceptanceRollup.computedAt,
          metrics: aiAcceptanceRollup.metrics,
        })
        .from(aiAcceptanceRollup)
        .orderBy(desc(aiAcceptanceRollup.periodEnd))
        .limit(26); // ~half a year of weekly rollups
      const history = rows.map((r) => ({ ...r, metrics: r.metrics as AiAcceptanceMetrics }));
      const latest = history[0] ?? null;

      const [companyRow] = await tx.select({ aiDraftingDefaultOn: company.aiDraftingDefaultOn }).from(company).where(eq(company.id, session.companyId)).limit(1);

      return {
        latest,
        history,
        aiDraftingDefaultOn: companyRow?.aiDraftingDefaultOn ?? false,
        gateMet: isGateMet(latest?.metrics ?? null),
      };
    },
    db,
  );
}

/** True when metrics exist, the sample clears `AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES`, and the acceptance rate meets AI_ACCEPTANCE_GATE. */
export function isGateMet(metrics: AiAcceptanceMetrics | null): boolean {
  return (
    metrics !== null &&
    metrics.acceptanceRate !== null &&
    metrics.dispositionedLines >= AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES &&
    metrics.acceptanceRate >= AI_ACCEPTANCE_GATE
  );
}

/**
 * The company toggle (T078's binding decision, enforced in the DOMAIN
 * layer): default-on may only be ENABLED when the latest rollup meets the
 * SC-002 gate — no rollup yet / nothing dispositioned yet / rate below 80%
 * all refuse. Disabling is always allowed. owner_office only. Audited with
 * the pre-image + the gate evidence it was granted on.
 */
export async function setAiDraftingDefaultOn(session: Session, enabled: boolean, db?: Database): Promise<void> {
  if (session.role !== "owner_office") {
    throw new AiRollupDomainError("Only an owner/office user can change AI drafting defaults.", "forbidden");
  }

  await withCompany(
    session.companyId,
    async (tx) => {
      const [latest] = await tx
        .select({ id: aiAcceptanceRollup.id, metrics: aiAcceptanceRollup.metrics, periodEnd: aiAcceptanceRollup.periodEnd })
        .from(aiAcceptanceRollup)
        .orderBy(desc(aiAcceptanceRollup.periodEnd))
        .limit(1);
      const latestMetrics = (latest?.metrics as AiAcceptanceMetrics | undefined) ?? null;

      if (enabled && !isGateMet(latestMetrics)) {
        const rate = latestMetrics?.acceptanceRate;
        const sample = latestMetrics?.dispositionedLines ?? 0;
        throw new AiRollupDomainError(
          rate == null
            ? "AI drafting can't be default-on yet — there is no reviewed drafting history to evaluate the 80% acceptance gate (SC-002) against."
            : sample < AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES
              ? `AI drafting can't be default-on yet — only ${sample} drafted line(s) have been reviewed; the 80% gate (SC-002) needs at least ${AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES} reviewed lines before it is a meaningful population claim.`
              : `AI drafting can't be default-on yet — the current acceptance rate is ${(rate * 100).toFixed(1)}%, below the 80% gate (SC-002).`,
          "gate_not_met",
        );
      }

      const [existing] = await tx.select({ aiDraftingDefaultOn: company.aiDraftingDefaultOn }).from(company).where(eq(company.id, session.companyId)).limit(1);
      if (!existing || existing.aiDraftingDefaultOn === enabled) {
        return; // no-op — nothing to write or audit
      }

      await tx.update(company).set({ aiDraftingDefaultOn: enabled }).where(eq(company.id, session.companyId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "company",
        entityId: session.companyId,
        action: "ai_drafting_default_on_changed",
        actorUserId: session.userId,
        previousValue: { aiDraftingDefaultOn: existing.aiDraftingDefaultOn },
        newValue: {
          aiDraftingDefaultOn: enabled,
          gateEvidence: enabled ? { rollupId: latest!.id, acceptanceRate: latestMetrics!.acceptanceRate, periodEnd: latest!.periodEnd } : null,
        },
      });
    },
    db,
  );
}
