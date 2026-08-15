import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { lead } from "@/db/schema/lead";
import { payment, type PaymentMethod } from "@/db/schema/payment";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { webhookEvent } from "@/db/schema/webhook-events";
import { captureError, trackFunnelEvent } from "@/lib/observability";
import { retrieveCharge } from "@/integrations/stripe";
import { writeAudit } from "@/modules/audit";
import { updateConnectStatusFromAccountEvent } from "@/modules/payment/connect";
import { notifySalesOnProposalEvent, SALES_NOTIFICATION_KINDS } from "./notify-sales";
import { inngest } from "./client";
import { WEBHOOK_EVENTS } from "./events";

/**
 * Stripe webhook processing (T052) — consumes `webhook/stripe.received`
 * (enqueued by src/app/api/webhooks/stripe/route.ts after signature
 * verification + durable intake). UNLIKE src/jobs/signing.ts's Dropbox Sign
 * consumer, this job trusts the ALREADY-VERIFIED webhook payload's own
 * `data.object` fields directly rather than re-fetching current state from
 * the Stripe API for every event: a Stripe Event is a genuine point-in-time
 * snapshot the platform account's own secret key produced (the signature
 * proves both authenticity AND timing — see src/integrations/
 * webhook-verify.ts's `verifyStripeSignature`), unlike Dropbox Sign's
 * hash-only "go check" scheme. The one exception is the receipt URL (see
 * `retrieveCharge` below) — Stripe's PaymentIntent event payload only
 * carries a bare charge ID (`latest_charge`), not the hosted receipt page
 * URL, so that ONE field needs a follow-up API call.
 *
 * Every transition below is GUARDED (never regresses `succeeded`/
 * `refunded`) and IDEMPOTENT ON REPLAY (group-L-brief.md binding decision
 * 3: "idempotent on event replay (payment_intent id + status check)") —
 * each handler re-reads the payment row's CURRENT status inside its own
 * `withCompany` transaction and only applies the UPDATE when the current
 * status is still in the expected "previous" set, exactly the same
 * check-then-guarded-UPDATE discipline src/modules/contract/sign.ts's
 * `finalizeSignature` uses for `proposal.status`.
 */

// --- Stripe event payload parsing (pure) -------------------------------------------------

interface ResolvedStripeEvent {
  type: string;
  object: Record<string, unknown>;
}

/** Extracts `{type, data.object}` from an already-durably-persisted `webhook_events.payload` — returns `null` for anything not shaped like a Stripe Event (never expected for a signature-verified Stripe payload, but defensive). */
function extractStripeEvent(payload: unknown): ResolvedStripeEvent | null {
  const candidate = payload as { type?: unknown; data?: { object?: unknown } };
  if (typeof candidate.type !== "string") return null;
  const object = candidate.data?.object;
  if (typeof object !== "object" || object === null) return null;
  return { type: candidate.type, object: object as Record<string, unknown> };
}

function stringField(object: Record<string, unknown>, key: string): string | null {
  const value = object[key];
  return typeof value === "string" ? value : null;
}

/**
 * Stripe money fields are integer minor units (cents). Returns `null` for
 * anything else — a missing, non-numeric, or fractional value is "Stripe did
 * not tell us an amount", which is NOT the same as "the amount is zero" and
 * must never be compared as though it were.
 */
function integerField(object: Record<string, unknown>, key: string): number | null {
  const value = object[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/**
 * A single PaymentIntent offers BOTH `card` and `us_bank_account`
 * (src/modules/payment/pay.ts creates it with both `payment_method_types`).
 * Reads the event payload's own `payment_method_types` array — matching
 * this codebase's established contract-test fixture convention
 * (src/integrations/stripe.contract.test.ts, T084: a card event carries
 * `["card"]`, an ACH event carries `["us_bank_account"]` — i.e. narrowed to
 * the method actually attempted by the time a definitive succeeded/
 * processing/failed event fires). `method` is a display/audit field, not
 * money-authoritative (the `status` transition is) — an occasional
 * misclassification here is a cosmetic gap, never a money-correctness one.
 * Defaults to `card` (the common case) when the field is absent/empty,
 * never throws.
 */
function derivePaymentMethod(object: Record<string, unknown>): PaymentMethod {
  const types = object.payment_method_types;
  if (Array.isArray(types) && types.includes("us_bank_account")) return "ach";
  return "card";
}

// --- Result type ---------------------------------------------------------------------

export type RunPaymentsWebhookResult =
  | { status: "succeeded" }
  | { status: "processing" }
  | { status: "failed" }
  | { status: "refunded" }
  | { status: "refund_unmatched" }
  | { status: "account_updated" }
  | { status: "already_processed" }
  | { status: "skipped-not-actionable" };

// --- Shared lookups --------------------------------------------------------------------

/** Finds the `payment` row this PaymentIntent event is about. `null` when this app never created that intent (a stale/foreign fixture) or the DB write that set `stripe_payment_intent` hasn't committed yet (safe to let Inngest's own retries catch — the same "not found yet, not an error" shape src/jobs/signing.ts's `resolveContractForSignEvent` uses). */
async function findPaymentByIntentId(paymentIntentId: string, db?: Database): Promise<typeof payment.$inferSelect | null> {
  const [row] = await withoutTenant((tx) => tx.select().from(payment).where(eq(payment.stripePaymentIntent, paymentIntentId)).limit(1), db);
  return row ?? null;
}

interface ProposalLink {
  proposalId: string;
  leadId: string | null;
}

/** `payment.contract_id` -> `contract.proposal_id` -> the proposal row's own id/lead_id, all re-scoped to the payment's own `company_id` (never anything caller-supplied). */
async function loadProposalLinkForContract(tx: DatabaseTransaction, contractId: string): Promise<ProposalLink | null> {
  const [contractRow] = await tx.select({ proposalId: contract.proposalId }).from(contract).where(eq(contract.id, contractId)).limit(1);
  if (!contractRow) return null;
  const [proposalRow] = await tx.select({ id: proposal.id, leadId: proposal.leadId }).from(proposal).where(eq(proposal.id, contractRow.proposalId)).limit(1);
  if (!proposalRow) return null;
  return { proposalId: proposalRow.id, leadId: proposalRow.leadId };
}

// --- payment_intent.succeeded ----------------------------------------------------------

/**
 * Fetch the hosted receipt page URL for a charge — the ONE field Stripe's
 * PaymentIntent event payload does not carry (see this file's docstring).
 *
 * THREE-PHASE SPLIT (the rule at docs/architecture.md's "Never call an
 * external API inside an open transaction", and the same discipline
 * src/modules/payment/pay.ts and src/jobs/sms.ts already document). This
 * ran INSIDE `handlePaymentIntentSucceeded`'s open `withCompany`
 * transaction, before the guarded UPDATE: a Stripe incident degrading
 * `GET /v1/charges/:id` to the 10 s client timeout would have every
 * `payment_intent.succeeded` delivery — including Inngest's retries of the
 * same events — hold a pooled Neon connection and an open tenant
 * transaction for ten seconds while fetching a link. The deposit still
 * recorded; the app stopped answering for every other tenant.
 *
 * Now it is phase 2: the account-id read is its own short transaction,
 * Stripe is called with NOTHING open, and the guarded UPDATE opens a fresh
 * transaction with `receiptUrl` already in hand. Nothing in the guard
 * depends on the fetch, so a failure here (or a missing/unconfigured
 * account) yields `null` and the payment is still recorded as succeeded —
 * the receipt URL is a convenience, not the money-critical fact.
 */
async function fetchReceiptUrlOutsideTransaction(
  companyId: string,
  paymentId: string,
  latestChargeId: string | null,
  db?: Database,
): Promise<string | null> {
  if (!latestChargeId) return null;

  const [companyRow] = await withCompany(
    companyId,
    (tx) => tx.select({ stripeAccountId: company.stripeAccountId }).from(company).where(eq(company.id, companyId)).limit(1),
    db,
  );
  if (!companyRow?.stripeAccountId) return null;

  try {
    const charge = await retrieveCharge(companyRow.stripeAccountId, latestChargeId);
    return charge.receiptUrl;
  } catch (error) {
    captureError(error, { stage: "payments-fetch-receipt", paymentId });
    return null;
  }
}

async function handlePaymentIntentSucceeded(object: Record<string, unknown>, db?: Database): Promise<RunPaymentsWebhookResult> {
  const paymentIntentId = stringField(object, "id");
  if (!paymentIntentId) return { status: "skipped-not-actionable" };
  const paymentRow = await findPaymentByIntentId(paymentIntentId, db);
  if (!paymentRow) return { status: "skipped-not-actionable" };

  const method = derivePaymentMethod(object);
  const latestChargeId = stringField(object, "latest_charge");
  const chargedAmountCents = integerField(object, "amount");

  // Phase 2 — the Stripe round trip, with no transaction open.
  const receiptUrl = await fetchReceiptUrlOutsideTransaction(paymentRow.companyId, paymentRow.id, latestChargeId, db);

  // Phase 3 — record the outcome in a fresh transaction.
  return withCompany(
    paymentRow.companyId,
    async (tx) => {
      // DB-level guard (never trust the pre-read `paymentRow.status` alone —
      // this transaction's UPDATE must be the thing that decides, in case
      // another concurrent delivery raced ahead of it): only ever transitions
      // INTO succeeded from a non-terminal status.
      const updated = await tx
        .update(payment)
        .set({ status: "succeeded", method, receiptUrl, failureCode: null })
        .where(and(eq(payment.id, paymentRow.id), notInArray(payment.status, ["succeeded", "refunded"])))
        .returning({ id: payment.id });
      if (updated.length === 0) {
        return { status: "already_processed" };
      }

      await writeAudit(tx, {
        companyId: paymentRow.companyId,
        entityType: "payment",
        entityId: paymentRow.id,
        action: "succeeded",
        previousValue: { status: paymentRow.status },
        newValue: { status: "succeeded", method, receiptUrl },
      });

      const link = await loadProposalLinkForContract(tx, paymentRow.contractId);

      // MONEY INTEGRITY. Everything else in this handler is about the
      // payment's STATUS; nothing here ever looked at what Stripe actually
      // CHARGED. `object.amount` is the authoritative figure from the
      // platform's own signature-verified event; `payment.amount_cents` is
      // what this app recorded when it created the intent (from
      // `contract.deposit_due_cents`). If those ever disagree — a mutated
      // intent, a partial capture, a currency/units bug, an intent this app
      // created against a since-changed contract — the old code carried on as
      // if nothing had happened and marked the deposit settled at OUR figure.
      // Constitution VII names silent failure on money data a release
      // blocker, so it is recorded instead.
      //
      // Deliberately NOT reconciled: rewriting `amount_cents` to match Stripe
      // would destroy the evidence that they ever differed, and deciding
      // which figure is correct is a human's call, not this job's. Also
      // deliberately NOT thrown: throwing discards a genuine succeeded event
      // and would grind through Inngest's retries into
      // `markPaymentProcessingStuck`, mislabelling a payment that actually
      // succeeded as stuck. The succeeded transition stands (the money DID
      // arrive) and the anomaly is raised on the three channels a human
      // watches — Sentry, a durable `audit_log` row carrying BOTH figures,
      // and the same sales notification every other money-path anomaly uses.
      if (chargedAmountCents !== null && chargedAmountCents !== paymentRow.amountCents) {
        const reason =
          `Stripe charged ${chargedAmountCents} cents on ${paymentIntentId}, but this app recorded ` +
          `${paymentRow.amountCents} cents for payment ${paymentRow.id}. The payment is marked succeeded — ` +
          `reconcile the difference in Stripe before treating the deposit as settled.`;
        captureError(new Error(reason), {
          stage: "payments-amount-mismatch",
          paymentId: paymentRow.id,
          paymentIntentId,
          recordedAmountCents: paymentRow.amountCents,
          chargedAmountCents,
        });
        await writeAudit(tx, {
          companyId: paymentRow.companyId,
          entityType: "payment",
          entityId: paymentRow.id,
          action: "amount_mismatch",
          previousValue: { amountCents: paymentRow.amountCents },
          newValue: { chargedAmountCents, paymentIntentId, note: reason },
        });
        if (link) {
          await notifySalesOnProposalEvent(tx, {
            companyId: paymentRow.companyId,
            proposalId: link.proposalId,
            kind: SALES_NOTIFICATION_KINDS.amountMismatch,
            title: "Payment amount does not match",
            body: reason,
          });
        }
      }

      if (!link) {
        return { status: "succeeded" };
      }

      // Guarded the same way: only advances a `signed` proposal — never
      // regresses any other status. src/modules/payment/pay.ts refuses to
      // even start a PaymentIntent unless the proposal is `signed`, so this
      // finds that state in the normal flow; defensive otherwise.
      const proposalAdvanced = await tx
        .update(proposal)
        .set({ status: "deposit_paid" })
        .where(and(eq(proposal.id, link.proposalId), eq(proposal.status, "signed")))
        .returning({ id: proposal.id });
      if (proposalAdvanced.length > 0) {
        // Polish audit I4: every proposal status transition writes an
        // audit row under the PROPOSAL's own id with the pre-image.
        await writeAudit(tx, {
          companyId: paymentRow.companyId,
          entityType: "proposal",
          entityId: link.proposalId,
          action: "deposit_paid",
          previousValue: { status: "signed" },
          newValue: { status: "deposit_paid", paymentId: paymentRow.id },
        });
      }

      await tx.insert(proposalEvent).values({
        companyId: paymentRow.companyId,
        proposalId: link.proposalId,
        type: "payment_succeeded",
        actor: "system",
        metadata: { paymentId: paymentRow.id, amountCents: paymentRow.amountCents, method },
      });

      if (link.leadId) {
        // T089's wiring proof caught this: RETURNING yields the row's NEW
        // values, so the old `.returning({ previousStage: lead.stage })`
        // always read back "won" — the `previousStage !== "won"` audit
        // condition was permanently false and the deposit->won transition
        // was never audited (with a wrong pre-image had it fired). Read the
        // ACTUAL pre-image first (FOR UPDATE, so it can't move under us),
        // then transition + audit.
        const [currentLead] = await tx.select({ stage: lead.stage }).from(lead).where(eq(lead.id, link.leadId)).limit(1).for("update");
        if (currentLead && currentLead.stage !== "won") {
          await tx.update(lead).set({ stage: "won" }).where(eq(lead.id, link.leadId));
          await writeAudit(tx, {
            companyId: paymentRow.companyId,
            entityType: "lead",
            entityId: link.leadId,
            action: "stage_auto_advanced",
            previousValue: { stage: currentLead.stage },
            newValue: { stage: "won" },
          });
        }
      }

      await notifySalesOnProposalEvent(tx, {
        companyId: paymentRow.companyId,
        proposalId: link.proposalId,
        kind: SALES_NOTIFICATION_KINDS.depositPaid,
        title: "Deposit paid",
        body: "The homeowner's deposit payment succeeded.",
      });

      trackFunnelEvent("sc003_homeowner_completion", "finish", { proposalId: link.proposalId }, link.proposalId);

      return { status: "succeeded" };
    },
    db,
  );
}

// --- payment_intent.processing (ACH multi-day settlement) ------------------------------

async function handlePaymentIntentProcessing(object: Record<string, unknown>, db?: Database): Promise<RunPaymentsWebhookResult> {
  const paymentIntentId = stringField(object, "id");
  if (!paymentIntentId) return { status: "skipped-not-actionable" };
  const paymentRow = await findPaymentByIntentId(paymentIntentId, db);
  if (!paymentRow) return { status: "skipped-not-actionable" };

  const method = derivePaymentMethod(object);

  return withCompany(
    paymentRow.companyId,
    async (tx) => {
      // DB-level guard: only a fresh `requires_payment` row moves to
      // `processing` — a replayed/duplicate processing event, or a row
      // already resolved further (succeeded/failed/refunded) by a
      // concurrent delivery, is left untouched.
      const updated = await tx
        .update(payment)
        .set({ status: "processing", method })
        .where(and(eq(payment.id, paymentRow.id), eq(payment.status, "requires_payment")))
        .returning({ id: payment.id });
      if (updated.length === 0) return { status: "already_processed" };

      // Polish audit I3: this was the ONE payment transition with no audit
      // row — and ACH deposits sit in `processing` for days, exactly the
      // window a dispute asks "when did the transfer start?" (constitution
      // VII names payments explicitly).
      await writeAudit(tx, {
        companyId: paymentRow.companyId,
        entityType: "payment",
        entityId: paymentRow.id,
        action: "processing",
        previousValue: { status: paymentRow.status },
        newValue: { status: "processing", method },
      });
      return { status: "processing" };
    },
    db,
  );
}

// --- payment_intent.payment_failed (incl. ACH delayed failure) -------------------------

/** `processing` -> `failed` is exactly the ACH delayed-failure case (group-L-brief.md binding decision 3); `requires_payment` -> `failed` is a same-day card decline. Both restore the retry path (SC-008) simply by NOT being a live row anymore — src/modules/payment/pay.ts's `LIVE_PAYMENT_STATUSES` only counts `requires_payment`/`processing` as "already have a live attempt," so the very next `POST /pay` call inserts a fresh row. */
const FAILABLE_FROM_STATUSES = ["requires_payment", "processing"] as const;

async function handlePaymentIntentPaymentFailed(object: Record<string, unknown>, db?: Database): Promise<RunPaymentsWebhookResult> {
  const paymentIntentId = stringField(object, "id");
  if (!paymentIntentId) return { status: "skipped-not-actionable" };
  const paymentRow = await findPaymentByIntentId(paymentIntentId, db);
  if (!paymentRow) return { status: "skipped-not-actionable" };

  const method = derivePaymentMethod(object);
  const lastPaymentError = object.last_payment_error as { code?: unknown; message?: unknown } | undefined;
  const failureCode = typeof lastPaymentError?.code === "string" ? lastPaymentError.code : "unknown_failure";

  return withCompany(
    paymentRow.companyId,
    async (tx) => {
      // DB-level guard: only `requires_payment`/`processing` fail — never
      // regresses an already-succeeded/refunded/failed row.
      const updated = await tx
        .update(payment)
        .set({ status: "failed", failureCode, method })
        .where(and(eq(payment.id, paymentRow.id), inArray(payment.status, FAILABLE_FROM_STATUSES)))
        .returning({ id: payment.id });
      if (updated.length === 0) return { status: "already_processed" };

      await writeAudit(tx, {
        companyId: paymentRow.companyId,
        entityType: "payment",
        entityId: paymentRow.id,
        action: "failed",
        previousValue: { status: paymentRow.status },
        newValue: { status: "failed", failureCode },
      });

      const link = await loadProposalLinkForContract(tx, paymentRow.contractId);
      if (link) {
        await tx.insert(proposalEvent).values({
          companyId: paymentRow.companyId,
          proposalId: link.proposalId,
          type: "payment_failed",
          actor: "system",
          metadata: { paymentId: paymentRow.id, failureCode },
        });

        await notifySalesOnProposalEvent(tx, {
          companyId: paymentRow.companyId,
          proposalId: link.proposalId,
          kind: SALES_NOTIFICATION_KINDS.paymentFailed,
          title: "Payment failed",
          body: `The homeowner's deposit payment failed (${failureCode}) — the retry path is still open.`,
        });

        // sc008 funnel: only the START leg is ours to emit — "no retry
        // within 7 days" is computed analytics-side, in PostHog itself,
        // by whether a later sc003/payment_succeeded-shaped event follows
        // within the funnel window (src/lib/observability.ts's
        // `FUNNEL_EVENTS` docstring).
        trackFunnelEvent("sc008_payment_dead_end", "start", { proposalId: link.proposalId, failureCode }, link.proposalId);
      }

      return { status: "failed" };
    },
    db,
  );
}

// --- charge.refunded ---------------------------------------------------------------------

/**
 * Stripe does NOT guarantee webhook delivery order (its own docs are
 * explicit about this) — a `charge.refunded` event CAN arrive before the
 * `payment_intent.succeeded` event for the underlying charge, however
 * unlikely in practice for a manually-issued refund (code review fix round
 * 1, Finding 2 — corrects this function's previous, FALSE claim that
 * Stripe "guarantees the succeeded event exists before any refund event
 * can"). The guarded UPDATE below still only ever transitions FROM
 * `succeeded` (never regresses any other status), but when it finds the row
 * NOT already `succeeded`, this now distinguishes a genuine idempotent
 * replay (already `refunded` — silent no-op, correct) from a real
 * out-of-order/unmatched delivery (any OTHER status) — the latter is never
 * silently dropped: it's reported to Sentry and written as a durable,
 * inspectable `audit_log` row (`action: "refund_unmatched"`) so a human can
 * reconcile it, without guessing at or mutating `payment.status` from a
 * refund event alone.
 */
async function handleChargeRefunded(object: Record<string, unknown>, db?: Database): Promise<RunPaymentsWebhookResult> {
  const paymentIntentId = stringField(object, "payment_intent");
  if (!paymentIntentId) return { status: "skipped-not-actionable" };
  const paymentRow = await findPaymentByIntentId(paymentIntentId, db);
  if (!paymentRow) return { status: "skipped-not-actionable" };

  return withCompany(
    paymentRow.companyId,
    async (tx) => {
      const updated = await tx
        .update(payment)
        .set({ status: "refunded" })
        .where(and(eq(payment.id, paymentRow.id), eq(payment.status, "succeeded")))
        .returning({ id: payment.id });
      if (updated.length > 0) {
        await writeAudit(tx, {
          companyId: paymentRow.companyId,
          entityType: "payment",
          entityId: paymentRow.id,
          action: "refunded",
          previousValue: { status: "succeeded" },
          newValue: { status: "refunded" },
        });
        return { status: "refunded" };
      }

      const [current] = await tx.select({ status: payment.status }).from(payment).where(eq(payment.id, paymentRow.id)).limit(1);
      if (current?.status === "refunded") {
        return { status: "already_processed" };
      }

      const reason = `charge.refunded arrived for payment ${paymentRow.id} while its status was "${current?.status ?? "unknown"}", not "succeeded" — Stripe does not guarantee webhook delivery order.`;
      captureError(new Error(reason), { stage: "payments-refund-unmatched", paymentId: paymentRow.id, currentStatus: current?.status ?? null });
      await writeAudit(tx, {
        companyId: paymentRow.companyId,
        entityType: "payment",
        entityId: paymentRow.id,
        action: "refund_unmatched",
        previousValue: { status: current?.status ?? null },
        newValue: { note: reason },
      });
      return { status: "refund_unmatched" };
    },
    db,
  );
}

// --- account.updated (Stripe Connect status cache — T050) -------------------------------

async function handleAccountUpdated(object: Record<string, unknown>, db?: Database): Promise<RunPaymentsWebhookResult> {
  const accountId = stringField(object, "id");
  if (!accountId) return { status: "skipped-not-actionable" };

  const chargesEnabled = Boolean(object.charges_enabled);
  const detailsSubmitted = Boolean(object.details_submitted);

  const result = await updateConnectStatusFromAccountEvent(accountId, { chargesEnabled, detailsSubmitted }, db);
  return result ? { status: "account_updated" } : { status: "skipped-not-actionable" };
}

// --- Entry point + Inngest wiring -------------------------------------------------------

export interface PaymentsWebhookReceivedData {
  webhookEventId: string;
}

/** Core dispatch (mirrors src/jobs/signing.ts's `runSigningFinalize`: no Inngest `step` wrapper, so a plain unit test can drive it directly with `@/integrations/stripe` mocked). */
export async function runPaymentsWebhook(data: PaymentsWebhookReceivedData, db?: Database): Promise<RunPaymentsWebhookResult> {
  const [eventRow] = await withoutTenant((tx) => tx.select().from(webhookEvent).where(eq(webhookEvent.id, data.webhookEventId)).limit(1), db);
  if (!eventRow) return { status: "skipped-not-actionable" };

  const resolved = extractStripeEvent(eventRow.payload);
  if (!resolved) return { status: "skipped-not-actionable" };

  switch (resolved.type) {
    case "payment_intent.succeeded":
      return handlePaymentIntentSucceeded(resolved.object, db);
    case "payment_intent.processing":
      return handlePaymentIntentProcessing(resolved.object, db);
    case "payment_intent.payment_failed":
      return handlePaymentIntentPaymentFailed(resolved.object, db);
    case "charge.refunded":
      return handleChargeRefunded(resolved.object, db);
    case "account.updated":
      return handleAccountUpdated(resolved.object, db);
    default:
      return { status: "skipped-not-actionable" };
  }
}

/**
 * events.md's failure-mode contract: "any step exhausting retries writes a
 * user-visible failure state on the owning record (`payment.failure_code`,
 * ...) and notifies the responsible user." Called from `paymentsWebhook`'s
 * `onFailure` once Inngest's own retries (this app's OWN processing
 * failing repeatedly — a DB blip, a bug — not a Stripe-reported payment
 * failure, which the handlers above already record directly) are
 * exhausted. Re-resolves which `payment` row the event was about (only
 * possible for PaymentIntent-shaped events, which carry the intent id as
 * `data.object.id` — `charge.refunded`'s id is a charge id, not a
 * payment_intent id, and `account.updated` has no payment row at all; both
 * are rarer, non-money-authority paths and are left to Inngest's retries +
 * Sentry alone, same tradeoff `resolveContractForSignEvent`'s "let the
 * retry catch it" reasoning documents). Never throws.
 */
export async function markPaymentProcessingStuck(webhookEventId: string, db?: Database): Promise<void> {
  try {
    const [eventRow] = await withoutTenant((tx) => tx.select().from(webhookEvent).where(eq(webhookEvent.id, webhookEventId)).limit(1), db);
    if (!eventRow) return;
    const resolved = extractStripeEvent(eventRow.payload);
    if (!resolved) return;

    const paymentIntentId = stringField(resolved.object, "id");
    if (!paymentIntentId) return;
    const paymentRow = await findPaymentByIntentId(paymentIntentId, db);
    if (!paymentRow) return;

    const reason = "This payment's webhook could not be processed after repeated attempts — check its status in Stripe.";

    await withCompany(
      paymentRow.companyId,
      async (tx) => {
        if (paymentRow.status === "succeeded" || paymentRow.status === "refunded") return; // already resolved — don't clobber

        await tx.update(payment).set({ failureCode: reason }).where(eq(payment.id, paymentRow.id));

        // Polish audit I3: overwriting failure_code on a live money row
        // from a job-failure path must record what it replaced.
        await writeAudit(tx, {
          companyId: paymentRow.companyId,
          entityType: "payment",
          entityId: paymentRow.id,
          action: "processing_stuck",
          previousValue: { failureCode: paymentRow.failureCode },
          newValue: { failureCode: reason },
        });

        const link = await loadProposalLinkForContract(tx, paymentRow.contractId);
        if (link) {
          await tx.insert(proposalEvent).values({
            companyId: paymentRow.companyId,
            proposalId: link.proposalId,
            type: "payment_failed",
            actor: "system",
            metadata: { paymentId: paymentRow.id, reason },
          });

          await notifySalesOnProposalEvent(tx, {
            companyId: paymentRow.companyId,
            proposalId: link.proposalId,
            kind: SALES_NOTIFICATION_KINDS.paymentFailed,
            title: "Payment status needs attention",
            body: reason,
          });
        }
      },
      db,
    );
  } catch (error) {
    captureError(error, { webhookEventId, stage: "payments-webhook-mark-stuck-after-retries" });
  }
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). `retries: 4`, same as `signingFinalize` — transient failures (a DB blip) get room to resolve before the visible-failure marker lands. */
export const paymentsWebhook = inngest.createFunction(
  {
    id: "payments-webhook",
    triggers: [{ event: WEBHOOK_EVENTS.stripeReceived }],
    retries: 4,
    onFailure: async ({ event }) => {
      const original = event.data.event.data as PaymentsWebhookReceivedData;
      await markPaymentProcessingStuck(original.webhookEventId);
    },
  },
  async ({ event, logger }) => {
    const result = await runPaymentsWebhook(event.data as PaymentsWebhookReceivedData);
    logger.info("payments-webhook: done", { ...event.data, ...result });
    return result;
  },
);
