import { and, eq, gte, isNotNull, isNull, lte } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import {
  complianceDocument,
  complianceDocumentNotice,
  complianceKindLabel,
  COMPLIANCE_EXPIRY_THRESHOLD_DAYS,
} from "@/db/schema/compliance";
import { appUser } from "@/db/schema/user";
import { captureError } from "@/lib/observability";
import { complianceDay } from "@/modules/bidding/compliance";
import { daysUntil } from "@/modules/compliance";
import { notify } from "@/modules/notifications";
import { inngest } from "./client";

/**
 * The compliance expiry cron (T096, contracts/events.md's
 * `compliance/document.expiring` row: "Cron, daily | Surfaces documents at
 * 60, 30 and 7 days. Idempotent per document per threshold -- a re-run must
 * not re-notify").
 *
 * WHAT MAKES THIS DIFFICULT IS THE SECOND SENTENCE, and the answer is not in
 * this file. A daily sweep that warns "your certificate expires in 58 days"
 * every morning for twenty-eight mornings is a sweep people mute, and once
 * muted it is worth nothing on the morning that matters. So each (document,
 * threshold) pair may produce exactly one warning ever -- and the guarantee
 * is a UNIQUE INDEX (`compliance_document_notice_document_threshold_unique`,
 * migration 0056), not a flag this function remembers to check. The
 * distinction is concurrency: two overlapping deliveries of the same cron
 * both read a flag, both find it unset and both notify, whereas
 * `insert ... on conflict do nothing` has exactly one winner however many
 * runs are in flight. The notice row is INSERTED FIRST and the notification
 * is sent behind it, so the loser of that race sends nothing.
 *
 * THE APPLICABLE THRESHOLD IS THE NARROWEST WINDOW A DOCUMENT HAS ENTERED,
 * which is why a missed run cannot produce a burst. A certificate 58 days out
 * is inside 60 and outside 30, so it warns at 60. If the cron is down for two
 * months and the same certificate is next seen at 5 days, the applicable
 * threshold is 7 and it warns ONCE, at 7 -- it does not fire 60, then 30,
 * then 7 in a single morning to catch up. The thresholds mark urgency, not a
 * schedule of announcements owed.
 *
 * ALREADY-LAPSED DOCUMENTS ARE OUT OF SCOPE HERE, deliberately. FR-032's
 * thresholds are "60, 30 and 7 days BEFORE expiry", and a document that has
 * already lapsed is not a warning any more -- it is the assembly warning on
 * every bid package (T098) and a refusal at `submitBid` (FR-032/FR-032a).
 * Repeating it as a daily notification would be the noise this whole design
 * is arranged to avoid, on the one fact the product already states loudly
 * everywhere it matters.
 *
 * `now` IS INJECTABLE and the sweep never reads the clock except through it,
 * for the same reason the submission gate takes `asOf`: a test has to place a
 * certificate exactly 60, 59, 30 and 7 days out and re-run the sweep, and
 * neither of those is possible against a real clock.
 *
 * A PRIVILEGED CROSS-TENANT SCAN (`withoutTenant`) followed by a per-row
 * `withCompany` write -- one of the sanctioned uses in src/db/tenancy.ts's
 * docstring, and the shape src/jobs/proposal-expiry.ts already uses, so RLS
 * still governs every mutation.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The widest threshold: nothing further out than this can be warned about, so nothing further out is scanned. */
const WIDEST_THRESHOLD_DAYS = Math.max(...COMPLIANCE_EXPIRY_THRESHOLD_DAYS);

/**
 * The narrowest threshold this document has entered, or null when it is
 * further out than the widest one.
 *
 * Derived from `COMPLIANCE_EXPIRY_THRESHOLD_DAYS` rather than from three
 * hand-written comparisons, so the two cannot disagree and so the database
 * CHECK that pins the same three numbers is guarding the same set.
 */
export function applicableThreshold(daysRemaining: number): number | null {
  let narrowest: number | null = null;
  for (const threshold of COMPLIANCE_EXPIRY_THRESHOLD_DAYS) {
    if (daysRemaining <= threshold && (narrowest === null || threshold < narrowest)) {
      narrowest = threshold;
    }
  }
  return narrowest;
}

export interface ComplianceExpiryNotice {
  complianceDocumentId: string;
  companyId: string;
  thresholdDays: number;
  expiresOn: string;
  daysRemaining: number;
  /** How many people were told. Zero is possible and is not an error: a company with no owner/office seat has nobody to tell. */
  notifiedUserCount: number;
}

export interface NotifyExpiringComplianceResult {
  /** One entry per (document, threshold) pair this run CLAIMED and warned about. */
  notices: ComplianceExpiryNotice[];
  /**
   * One entry per pair this run SAW and skipped because a previous (or
   * concurrent) run already owns it.
   *
   * REPORTED SEPARATELY, AND THAT IS NOT BOOKKEEPING. "Deduped" and "the
   * insert blew up and was swallowed" both leave `notices` empty, so a test
   * asserting only that a re-run is silent cannot tell the two apart -- and
   * deleting `onConflictDoNothing` would pass it. This list is what
   * distinguishes them: a run that skipped a pair says so, and a run that
   * crashed on one does not.
   */
  skipped: { complianceDocumentId: string; thresholdDays: number }[];
}

/**
 * Warn about documents entering a threshold, once each.
 *
 * Only LIVE documents are scanned: a superseded certificate's expiry is
 * history and warning about it would be telling a contractor to renew
 * something they already renewed.
 */
export async function runNotifyExpiringComplianceDocuments(
  db?: Database,
  now: () => Date = () => new Date(),
): Promise<NotifyExpiringComplianceResult> {
  const nowDate = now();
  const today = complianceDay(nowDate);
  const horizon = complianceDay(new Date(Date.parse(`${today}T00:00:00.000Z`) + WIDEST_THRESHOLD_DAYS * MS_PER_DAY));

  const rows = await withoutTenant(
    (tx) =>
      tx
        .select({
          id: complianceDocument.id,
          companyId: complianceDocument.companyId,
          kind: complianceDocument.kind,
          label: complianceDocument.label,
          expiresOn: complianceDocument.expiresOn,
        })
        .from(complianceDocument)
        .where(
          and(
            isNull(complianceDocument.supersededBy),
            isNotNull(complianceDocument.expiresOn),
            // In force today (a document is in force ON its expiry date) and
            // inside the widest warning window.
            gte(complianceDocument.expiresOn, today),
            lte(complianceDocument.expiresOn, horizon),
          ),
        ),
    db,
  );

  const notices: ComplianceExpiryNotice[] = [];
  const skipped: NotifyExpiringComplianceResult["skipped"] = [];
  for (const row of rows) {
    const expiresOn = row.expiresOn!;
    const daysRemaining = daysUntil(expiresOn, nowDate);
    const thresholdDays = applicableThreshold(daysRemaining);
    if (thresholdDays === null) continue;

    try {
      const notice = await withCompany(
        row.companyId,
        async (tx) => {
          // THE CLAIM. `do nothing` against the unique index means a previous
          // run -- or a concurrent one -- already owns this (document,
          // threshold) pair, and an empty return is the whole dedupe.
          const claimed = await tx
            .insert(complianceDocumentNotice)
            .values({
              companyId: row.companyId,
              complianceDocumentId: row.id,
              thresholdDays,
              expiresOn,
              notifiedAt: nowDate,
            })
            .onConflictDoNothing({
              target: [complianceDocumentNotice.complianceDocumentId, complianceDocumentNotice.thresholdDays],
            })
            .returning({ id: complianceDocumentNotice.id });
          if (claimed.length === 0) return "already-claimed" as const;

          // A lapsing certificate is a fact about the company, not about
          // whoever happened to upload the PDF -- and the person who uploaded
          // it may have left. Every owner/office seat is told, because they
          // are the only role that may file the renewal (FR-029g).
          const recipients = await tx
            .select({ id: appUser.id })
            .from(appUser)
            .where(and(eq(appUser.companyId, row.companyId), eq(appUser.role, "owner_office")));

          for (const recipient of recipients) {
            await notify(tx, {
              companyId: row.companyId,
              userId: recipient.id,
              kind: "compliance_document_expiring",
              title: `${complianceKindLabel(row.kind)} expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}`,
              body:
                `"${row.label}" expires on ${expiresOn}. A general contractor will not accept a bid without it, ` +
                "and a submission is refused once it lapses.",
              href: "/settings/compliance",
            });
          }

          return {
            complianceDocumentId: row.id,
            companyId: row.companyId,
            thresholdDays,
            expiresOn,
            daysRemaining,
            notifiedUserCount: recipients.length,
          } satisfies ComplianceExpiryNotice;
        },
        db,
      );
      if (notice === "already-claimed") {
        skipped.push({ complianceDocumentId: row.id, thresholdDays });
      } else {
        notices.push(notice);
      }
    } catch (error) {
      captureError(error, { complianceDocumentId: row.id, thresholdDays, stage: "compliance-document-expiring" });
    }
  }

  return { notices, skipped };
}

/**
 * Real event wiring (registered in src/app/api/inngest/route.ts). Daily,
 * 13:20 UTC -- twenty minutes behind the two proposal sweeps so the three
 * daily crons never contend, and late enough in the UTC day that a
 * contractor in the Americas gets the warning on the morning it is about.
 */
export const complianceDocumentExpiring = inngest.createFunction(
  { id: "compliance-document-expiring", triggers: [{ cron: "20 13 * * *" }] },
  async ({ logger }) => {
    const result = await runNotifyExpiringComplianceDocuments();
    logger.info("compliance-document-expiring: done", {
      noticeCount: result.notices.length,
      skippedCount: result.skipped.length,
    });
    return { noticeCount: result.notices.length, skippedCount: result.skipped.length };
  },
);
