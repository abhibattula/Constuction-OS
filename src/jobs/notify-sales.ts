// SERVER-ONLY MODULE: writes to the database via a caller-supplied
// transaction. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, eq } from "drizzle-orm";
import type { DatabaseTransaction } from "@/db";
import { estimate } from "@/db/schema/estimate";
import { notification } from "@/db/schema/notification";
import { proposal } from "@/db/schema/proposal";
import { notify } from "@/modules/notifications";

/**
 * Consolidated sales-notification subscription point (T056, group-L-brief.md
 * binding decision 6): "on signed / deposit_paid / payment_failed events ->
 * notify the estimate creator ... dedupe per (proposal, kind) ... keep it
 * simple and tested." Called DIRECTLY, INSIDE the same transaction as the
 * state change it's about — from the two call sites that produce these
 * three moments: src/modules/contract/sign.ts's `finalizeSignature` (signed)
 * and src/jobs/payments.ts (deposit_paid, payment_failed) — same
 * `writeAudit(tx, params)` shape src/modules/audit already establishes,
 * rather than an extra Inngest hop through the (currently unwired)
 * `contract/signed` / `payment/succeeded` / `payment/failed` domain events
 * in src/jobs/events.ts: the brief sanctions either shape ("an Inngest
 * function on those domain events OR direct calls from the jobs"), and a
 * direct, same-transaction call means the notification commits or rolls
 * back atomically with the write it's about, exactly like `writeAudit`.
 *
 * Recipient: the estimate's creator — the SAME convention
 * src/modules/contract/sign.ts (`signing_needs_attention`) and
 * src/jobs/proposal-expiry.ts already use for every other proposal-scoped
 * notification, so a sales user sees a proposal's whole lifecycle from one
 * place regardless of which stage produced the notice.
 *
 * DEDUPE: `notification` has no dedicated `proposal_id` column (T024's
 * schema — see src/db/schema/notification.ts), but every notification this
 * function writes carries `href: /proposals/{proposalId}`, which combined
 * with `kind` is an equivalent (proposal, kind) key. "At most one
 * notification of a given kind per proposal, ever" is the right dedupe
 * granularity for `signed` (a contract is signed once) and `deposit_paid`
 * (paid once); `payment_failed` intentionally shares that same one-per-
 * proposal cap too (not one-per-attempt) — SC-008's retry-preserved flow
 * means a proposal can accumulate several failed payment attempts, and
 * paging the sales user again for every single one would be noisy, not
 * useful; the FIRST failure is the signal that matters.
 */

export const SALES_NOTIFICATION_KINDS = {
  signed: "proposal_signed",
  depositPaid: "deposit_paid",
  paymentFailed: "payment_failed",
  /**
   * Money-integrity anomaly, not a lifecycle moment: the amount Stripe
   * reported charging on a succeeded PaymentIntent disagrees with the amount
   * this app recorded (src/jobs/payments.ts). Constitution VII forbids
   * letting that pass silently, and Sentry + `audit_log` alone reach only
   * whoever is watching them — this puts it in front of the person who owns
   * the job. One per proposal, like the rest; the FIRST notice is the signal.
   */
  amountMismatch: "payment_amount_mismatch",
} as const;
export type SalesNotificationKind = (typeof SALES_NOTIFICATION_KINDS)[keyof typeof SALES_NOTIFICATION_KINDS];

export interface NotifySalesOnProposalEventParams {
  companyId: string;
  proposalId: string;
  kind: SalesNotificationKind;
  title: string;
  body: string;
}

/**
 * `tx` must already be scoped to `params.companyId` (an open `withCompany`
 * transaction) — same contract as `writeAudit`. Best-effort like every
 * other `notify` call site: silently no-ops (does not throw) when the
 * proposal or its estimate's creator can't be resolved (an
 * orphaned/malformed row, never expected in the normal flow) — relies on
 * `notify`'s own internal email-failure swallowing for the delivery-channel
 * half. Returns `true` when a fresh notification was actually written,
 * `false` on a dedupe no-op or an unresolvable recipient — tests can assert
 * dedupe behavior from the return value without a second query.
 */
export async function notifySalesOnProposalEvent(tx: DatabaseTransaction, params: NotifySalesOnProposalEventParams): Promise<boolean> {
  const [proposalRow] = await tx.select({ estimateId: proposal.estimateId }).from(proposal).where(eq(proposal.id, params.proposalId)).limit(1);
  if (!proposalRow) return false;

  const [estimateRow] = await tx.select({ createdBy: estimate.createdBy }).from(estimate).where(eq(estimate.id, proposalRow.estimateId)).limit(1);
  if (!estimateRow?.createdBy) return false;

  const href = `/proposals/${params.proposalId}`;
  const already = await tx
    .select({ id: notification.id })
    .from(notification)
    .where(and(eq(notification.userId, estimateRow.createdBy), eq(notification.kind, params.kind), eq(notification.href, href)))
    .limit(1);
  if (already.length > 0) return false;

  await notify(tx, {
    companyId: params.companyId,
    userId: estimateRow.createdBy,
    kind: params.kind,
    title: params.title,
    body: params.body,
    href,
  });
  return true;
}
