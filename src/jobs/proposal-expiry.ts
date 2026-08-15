import { and, eq, gte, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { estimate } from "@/db/schema/estimate";
import { proposal, proposalEvent, type ProposalStatus } from "@/db/schema/proposal";
import { captureError } from "@/lib/observability";
import { writeAudit } from "@/modules/audit";
import { notify } from "@/modules/notifications";
import { inngest } from "./client";

/**
 * Proposal expiry cron (T090, contracts/events.md's `proposal/expiring.soon`
 * row: "cron (daily) | notify assigned user; optional homeowner nudge
 * (consent-gated)"). Two independent sweeps, each its own testable core
 * function (mirrors src/jobs/geocode.ts's `runGeocodeProperty` pattern) +
 * its own daily-cron Inngest wrapper — deliberately two functions rather
 * than one, so a failure/slowness in one sweep never blocks the other:
 *
 *   1. `runNotifyExpiringSoon` — a still-LIVE proposal (`sent`/`viewed`/
 *      `option_selected`) within 3 days of `expires_at` gets a one-time
 *      notification to its estimate's creator (dedupe:
 *      `proposal.expiring_soon_notified_at`).
 *   2. `runExpireProposals` — a still-live proposal whose `expires_at` has
 *      already passed is marked `status = 'expired'` + a `proposal_event`
 *      (already the vocabulary data-model.md's state machine defines; the
 *      homeowner-facing consequence — the share page's "expired" state +
 *      "request a fresh link" — is src/app/share/[token]/expired.tsx +
 *      POST /api/share/[token]/request-refresh).
 *
 * Both run as privileged, cross-tenant sweeps (`withoutTenant` for the scan
 * — one of the sanctioned uses per src/db/tenancy.ts's docstring: "system/
 * background jobs that genuinely span tenants" — then `withCompany` per row
 * for the actual write, so RLS still governs every mutation).
 */

const EXPIRING_SOON_WINDOW_DAYS = 3;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The "still live, not yet resolved, not yet expired" bucket both sweeps scan. */
const LIVE_UNEXPIRED_STATUSES = ["sent", "viewed", "option_selected"] as const satisfies readonly ProposalStatus[];

export interface NotifyExpiringSoonResult {
  notifiedProposalIds: string[];
}

/**
 * Sweep 1: notify once per proposal. `now` is injectable for tests. The
 * dedupe UPDATE (`expiring_soon_notified_at`) happens BEFORE the
 * best-effort notify call within the same per-row transaction, so a
 * notify failure never leaves the flag unset and the proposal re-notified
 * indefinitely — notify failures are captured and skipped, not retried by
 * this sweep (the next scheduled run naturally will not re-select this row
 * since the flag is already set; a permanently-undelivered notification is
 * an acceptable, visible-in-Sentry cost for a "heads up" nudge, unlike a
 * money/legal event).
 */
export async function runNotifyExpiringSoon(db?: Database, now: () => Date = () => new Date()): Promise<NotifyExpiringSoonResult> {
  const nowDate = now();
  const windowEnd = new Date(nowDate.getTime() + EXPIRING_SOON_WINDOW_DAYS * MS_PER_DAY);

  const rows = await withoutTenant(
    (tx) =>
      tx
        .select({ id: proposal.id, companyId: proposal.companyId, estimateId: proposal.estimateId, expiresAt: proposal.expiresAt })
        .from(proposal)
        .where(
          and(
            inArray(proposal.status, LIVE_UNEXPIRED_STATUSES),
            isNull(proposal.expiringSoonNotifiedAt),
            isNotNull(proposal.expiresAt),
            gte(proposal.expiresAt, nowDate),
            lte(proposal.expiresAt, windowEnd),
          ),
        ),
    db,
  );

  const notifiedProposalIds: string[] = [];
  for (const row of rows) {
    try {
      await withCompany(
        row.companyId,
        async (tx) => {
          await tx.update(proposal).set({ expiringSoonNotifiedAt: nowDate }).where(eq(proposal.id, row.id));

          const [estRow] = await tx.select({ createdBy: estimate.createdBy }).from(estimate).where(eq(estimate.id, row.estimateId)).limit(1);
          if (estRow?.createdBy) {
            await notify(tx, {
              companyId: row.companyId,
              userId: estRow.createdBy,
              kind: "proposal_expiring_soon",
              title: "Proposal expiring soon",
              body: `A sent proposal expires ${row.expiresAt ? new Date(row.expiresAt).toLocaleDateString() : "soon"} — follow up with the homeowner.`,
              href: `/proposals/${row.id}`,
            });
          }
        },
        db,
      );
      notifiedProposalIds.push(row.id);
    } catch (error) {
      captureError(error, { proposalId: row.id, stage: "proposal-expiring-soon-notify" });
    }
  }

  return { notifiedProposalIds };
}

export interface ExpireProposalsResult {
  expiredProposalIds: string[];
}

/**
 * Sweep 2: mark past-`expires_at` live proposals `expired` + log the event.
 * The UPDATE is guarded `WHERE status IN (...)` (not just `WHERE id = ...`)
 * so a proposal that moved OUT of the live bucket between the scan and this
 * write (e.g. the homeowner signed it in the interim) is never regressed
 * back to `expired` — same "can never move a later status backward"
 * discipline src/modules/proposal/share.ts's `recordViewedEventOncePerDay`
 * uses for its own guarded UPDATE.
 */
export async function runExpireProposals(db?: Database, now: () => Date = () => new Date()): Promise<ExpireProposalsResult> {
  const nowDate = now();

  const rows = await withoutTenant(
    (tx) =>
      tx
        .select({ id: proposal.id, companyId: proposal.companyId })
        .from(proposal)
        .where(and(inArray(proposal.status, LIVE_UNEXPIRED_STATUSES), isNotNull(proposal.expiresAt), lte(proposal.expiresAt, nowDate))),
    db,
  );

  const expiredProposalIds: string[] = [];
  for (const row of rows) {
    try {
      await withCompany(
        row.companyId,
        async (tx) => {
          // FOR UPDATE re-read so the audit row's previousValue is the
          // ACTUAL pre-image, not the (possibly stale) scan snapshot.
          const [current] = await tx
            .select({ status: proposal.status })
            .from(proposal)
            .where(eq(proposal.id, row.id))
            .limit(1)
            .for("update");
          const updated = await tx
            .update(proposal)
            .set({ status: "expired" })
            .where(and(eq(proposal.id, row.id), inArray(proposal.status, LIVE_UNEXPIRED_STATUSES)))
            .returning({ id: proposal.id });
          if (updated.length === 0) return; // raced out of the live bucket since the scan — leave it alone
          await tx.insert(proposalEvent).values({ companyId: row.companyId, proposalId: row.id, type: "expired", actor: "system" });
          // Polish audit I4: the expired transition writes an audit row
          // with its pre-image like every other proposal transition.
          await writeAudit(tx, {
            companyId: row.companyId,
            entityType: "proposal",
            entityId: row.id,
            action: "expired",
            previousValue: { status: current?.status ?? null },
            newValue: { status: "expired" },
          });
        },
        db,
      );
      expiredProposalIds.push(row.id);
    } catch (error) {
      captureError(error, { proposalId: row.id, stage: "proposal-expiry-sweep" });
    }
  }

  return { expiredProposalIds };
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). Daily, 13:00 UTC. */
export const proposalExpiringSoon = inngest.createFunction(
  { id: "proposal-expiring-soon", triggers: [{ cron: "0 13 * * *" }] },
  async ({ logger }) => {
    const result = await runNotifyExpiringSoon();
    logger.info("proposal-expiring-soon: done", result);
    return result;
  },
);

/** Real event wiring — a separate daily cron (offset 10 minutes after the notify sweep so they never contend for the same rows mid-run). */
export const proposalExpirySweep = inngest.createFunction(
  { id: "proposal-expiry-sweep", triggers: [{ cron: "10 13 * * *" }] },
  async ({ logger }) => {
    const result = await runExpireProposals();
    logger.info("proposal-expiry-sweep: done", result);
    return result;
  },
);
