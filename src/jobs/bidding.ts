import { eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { bidDelivery, bidPackage } from "@/db/schema/bidding";
import { hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { markOverdueBidPackagesMissed, recordSystemBidDeliveryOutcome } from "@/modules/bidding";
import { bidDocumentHtml } from "@/modules/bidding/document-html";
import { assembleBidDocumentInTx, bidDocumentHash, type BidDocument } from "@/modules/bidding/render";
import { notify, sendEmail, type SendEmailParams } from "@/modules/notifications";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

/**
 * The two bidding jobs (T074/T075, contracts/events.md).
 *
 * 1. `bid/package.deliver` — the email delivery, THREE-PHASE around the
 *    provider call (the discipline src/jobs/sms.ts set, and tasks.md's
 *    standing rule: no external HTTP inside a database transaction):
 *
 *      Phase 1 (one transaction) READS and writes nothing: the attempt row
 *      a person already wrote (`submitBid` / the owner's re-send), the
 *      package, and the assembled document — `bid_delivery` is append-only,
 *      so the durable "we are about to attempt this" record EXISTS before
 *      this job is ever enqueued, which is what lets phase 1 be a pure read.
 *
 *      Phase 2, OUTSIDE any transaction, calls the provider.
 *
 *      Phase 3 (a fresh transaction) appends the OUTCOME as a new row via
 *      `recordSystemBidDeliveryOutcome`: `sent` with the provider's message
 *      id, or `failed` with the reason — never an edit of the attempt row,
 *      so "believed sent" and "what the provider actually did" stay
 *      distinguishable (FR-029e). A replayed outcome carrying an
 *      already-recorded provider id dedupes on migration 0052's partial
 *      unique index and is reported `duplicate`.
 *
 *    FAILURE IS SURFACED, NOT SWALLOWED (FR-029e): the `failed` row lands in
 *    the delivery history T071 renders, AND the person who sent the email is
 *    notified — a bid believed sent and never received is indistinguishable
 *    from a missed deadline, and a Sentry event is not a surface a
 *    subcontractor reads. There is no automatic re-send: the route back is a
 *    human re-send from the detail page, deliberately, because the failure
 *    needs a person's eyes before the company's number goes out again.
 *
 *    ONE HONEST WINDOW, disclosed rather than hidden: if the process dies
 *    between phase 2 and phase 3, a retry re-sends the email and the GC
 *    receives it twice — two `sent` rows, each true. The reverse trade
 *    (record `sent` before the provider call) would let a recorded success
 *    stand over an email that never left, which is the worse lie on a
 *    deadline document.
 *
 * 2. `bid/package.deadline-passed` — the FR-028 sweep, hourly: a package
 *    still unsubmitted past `due_at` is marked `missed` without waiting for
 *    a person to notice. Cross-tenant scan via `withoutTenant` (a sanctioned
 *    use, like proposal-expiry's), then the guarded per-company write in
 *    `markOverdueBidPackagesMissed`. A package whose deadline was moved by
 *    T075's reopen between scan and write is not swept — and what protects
 *    it is the write side's own candidates SELECT, which carries
 *    `due_at <= now` and re-evaluates it under `FOR UPDATE` as it takes
 *    each row lock, so the reopened package is simply never a candidate.
 *    (An earlier version of this sentence credited the `due_at <= now` in
 *    the UPDATE's predicate; behind the held lock that clause cannot fire —
 *    it is kept as defence in depth. G2 review, L5.)
 */

// --- email delivery ---------------------------------------------------------------

export interface BidPackageDeliverData {
  companyId: string;
  bidPackageId: string;
  /** The attempt row the human wrote — `submitBid`'s or the re-send's. */
  bidDeliveryId: string;
}

export type BidPackageDeliverResult =
  | { status: "sent"; bidDeliveryId: string; providerRef: string | null }
  | { status: "failed"; reason: string }
  | { status: "duplicate" }
  | { status: "skipped"; reason: string };

export interface BidPackageDeliverDeps {
  /** Injectable provider call, so tests drive both outcomes without the network. Defaults to Resend via `sendEmail`. */
  send?: (params: SendEmailParams) => Promise<{ providerId: string | null }>;
  now?: Date;
}

interface DeliveryAttempt {
  recipient: string;
  documentHash: string;
  sentBy: string | null;
  projectName: string;
  document: BidDocument;
  assembledHash: string;
}

/** Best-effort notification to the person whose email did not go — never lets a notify failure mask the already-recorded outcome. */
async function notifyDeliveryFailed(
  companyId: string,
  data: BidPackageDeliverData,
  attempt: Pick<DeliveryAttempt, "recipient" | "sentBy" | "projectName">,
  reason: string,
  db?: Database,
): Promise<void> {
  if (!attempt.sentBy) return;
  try {
    await withCompany(
      companyId,
      (tx) =>
        notify(tx, {
          companyId,
          userId: attempt.sentBy!,
          kind: "bid_delivery_failed",
          title: "Bid email not delivered",
          body: `The bid for "${attempt.projectName}" did not reach ${attempt.recipient}: ${reason}`,
          href: `/bids/${data.bidPackageId}`,
        }),
      db,
    );
  } catch (error) {
    captureError(error, { stage: "bid-delivery-failed-notify", bidPackageId: data.bidPackageId });
  }
}

/** Record the failed outcome AND surface it to the sender — the two halves FR-029e requires. */
async function recordFailure(
  data: BidPackageDeliverData,
  attempt: Pick<DeliveryAttempt, "recipient" | "documentHash" | "sentBy" | "projectName">,
  reason: string,
  db?: Database,
  now?: Date,
): Promise<BidPackageDeliverResult> {
  await recordSystemBidDeliveryOutcome(
    data.companyId,
    {
      bidPackageId: data.bidPackageId,
      recipient: attempt.recipient,
      documentHash: attempt.documentHash,
      deliveryStatus: "failed",
      failureReason: reason,
    },
    db,
    now ? { now } : {},
  );
  await notifyDeliveryFailed(data.companyId, data, attempt, reason, db);
  return { status: "failed", reason };
}

/**
 * Core dispatch (mirrors src/jobs/{payments,signing,sms}.ts: no Inngest
 * `step` wrapper, so a plain unit test can drive it directly).
 */
export async function runBidPackageDeliver(
  data: BidPackageDeliverData,
  db?: Database,
  deps: BidPackageDeliverDeps = {},
): Promise<BidPackageDeliverResult> {
  // --- Phase 1: read everything, write nothing ---------------------------
  const attempt = await withCompany(
    data.companyId,
    async (tx): Promise<DeliveryAttempt | { skipped: string }> => {
      const [row] = await tx.select().from(bidDelivery).where(eq(bidDelivery.id, data.bidDeliveryId)).limit(1);
      if (!row) return { skipped: `bid_delivery ${data.bidDeliveryId} not found` };
      if (row.bidPackageId !== data.bidPackageId) {
        return { skipped: `bid_delivery ${data.bidDeliveryId} belongs to a different package` };
      }
      if (row.method !== "email") return { skipped: "only an email attempt is delivered by this job" };
      if (row.deliveryStatus === "failed") return { skipped: "the attempt row is already failed" };
      if (!row.recipient) return { skipped: "the attempt row names no recipient" };

      const [pkg] = await tx.select().from(bidPackage).where(eq(bidPackage.id, data.bidPackageId)).limit(1);
      if (!pkg) return { skipped: `bid package ${data.bidPackageId} not found` };

      const document = await assembleBidDocumentInTx(tx, pkg);
      return {
        recipient: row.recipient,
        documentHash: row.documentHash,
        sentBy: row.sentBy,
        projectName: pkg.projectName,
        document,
        assembledHash: bidDocumentHash(document),
      };
    },
    db,
  );
  if ("skipped" in attempt) return { status: "skipped", reason: attempt.skipped };

  // The document must still BE the document the attempt row recorded. A
  // post-submission change (a late addendum acknowledged, FR-028a) moves the
  // hash, and sending the new content under the old record would put an
  // unreviewed document in front of the GC — the exact substitution the L5
  // guard exists to refuse.
  if (attempt.assembledHash !== attempt.documentHash) {
    return recordFailure(
      data,
      attempt,
      `the bid document has changed since this delivery was recorded (${attempt.documentHash} -> ${attempt.assembledHash}) — re-send it deliberately from the bid page`,
      db,
      deps.now,
    );
  }

  // --- Phase 2: the provider call, outside any transaction ---------------
  const send = deps.send ?? sendEmail;
  if (!deps.send && !hasIntegration("resend")) {
    return recordFailure(data, attempt, "email is not configured for this environment (RESEND_API_KEY is unset)", db, deps.now);
  }

  let providerId: string | null;
  try {
    ({ providerId } = await send({
      to: attempt.recipient,
      subject: `Bid — ${attempt.projectName}`,
      html: bidDocumentHtml(attempt.document),
    }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown email provider error";
    captureError(error, { stage: "bid-package-deliver", bidPackageId: data.bidPackageId });
    return recordFailure(data, attempt, reason, db, deps.now);
  }

  // --- Phase 3: append the outcome in a fresh transaction ----------------
  const outcome = await recordSystemBidDeliveryOutcome(
    data.companyId,
    {
      bidPackageId: data.bidPackageId,
      recipient: attempt.recipient,
      documentHash: attempt.documentHash,
      deliveryStatus: "sent",
      providerRef: providerId,
    },
    db,
    deps.now ? { now: deps.now } : {},
  );
  if (outcome.status === "duplicate") return { status: "duplicate" };
  return { status: "sent", bidDeliveryId: outcome.bidDeliveryId, providerRef: providerId };
}

/**
 * Best-effort enqueue for the actions layer: the attempt row is already
 * durable, so a failed enqueue must never surface as a failed submission —
 * it is captured, and the delivery history shows a believed-sent attempt
 * with no provider outcome, which is exactly the honest state.
 */
export async function enqueueBidPackageDeliver(data: BidPackageDeliverData): Promise<void> {
  try {
    await inngest.send({ name: DOMAIN_EVENTS.bid.packageDeliver, data });
  } catch (error) {
    captureError(error, { stage: "bid-package-deliver-enqueue", ...data });
  }
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). `retries: 4` covers infrastructure faults only — a provider refusal is RECORDED, not retried (see the module docstring). */
export const bidPackageDeliver = inngest.createFunction(
  { id: "bid-package-deliver", triggers: [{ event: DOMAIN_EVENTS.bid.packageDeliver }], retries: 4 },
  async ({ event, logger }) => {
    const result = await runBidPackageDeliver(event.data as BidPackageDeliverData);
    logger.info("bid-package-deliver: done", { ...event.data, ...result });
    return result;
  },
);

// --- deadline sweep ---------------------------------------------------------------

export interface BidDeadlineSweepResult {
  sweptBidPackageIds: string[];
}

/** The statuses FR-028 calls "still unsubmitted" — the sweep's own candidates, restated here only for the scan; the write re-checks them per row. */
const SWEEPABLE: readonly ("invited" | "bidding" | "priced")[] = ["invited", "bidding", "priced"];

/**
 * Cross-tenant scan, per-company guarded write. The scan is only a routing
 * step — every actual UPDATE happens inside `withCompany` under RLS, with
 * the status AND `due_at <= now` in the UPDATE's own predicate.
 */
export async function runBidDeadlineSweep(
  db?: Database,
  now: () => Date = () => new Date(),
): Promise<BidDeadlineSweepResult> {
  const nowDate = now();
  const rows = await withoutTenant(
    (tx) =>
      tx
        .select({ companyId: bidPackage.companyId })
        .from(bidPackage)
        .where(sql`${inArray(bidPackage.status, [...SWEEPABLE])} and ${bidPackage.dueAt} <= ${nowDate}`),
    db,
  );

  const sweptBidPackageIds: string[] = [];
  for (const companyId of new Set(rows.map((row) => row.companyId))) {
    try {
      sweptBidPackageIds.push(...(await markOverdueBidPackagesMissed(companyId, nowDate, db)));
    } catch (error) {
      captureError(error, { stage: "bid-deadline-sweep", companyId });
    }
  }
  return { sweptBidPackageIds };
}

/** Real event wiring — hourly, per contracts/events.md: a commercial bid is due at 2pm, and a daily sweep would call it missed a day late. */
export const bidPackageDeadlinePassed = inngest.createFunction(
  { id: "bid-package-deadline-passed", triggers: [{ cron: "0 * * * *" }] },
  async ({ logger }) => {
    const result = await runBidDeadlineSweep();
    logger.info("bid-package-deadline-passed: done", result);
    return result;
  },
);
