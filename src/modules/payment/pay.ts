// SERVER-ONLY MODULE: reads/writes the database via `withoutTenant` and
// calls src/integrations/stripe.ts (which reads STRIPE_SECRET_KEY). Under
// plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import { and, desc, eq, inArray } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { payment, PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX, type PaymentStatus } from "@/db/schema/payment";
import { proposalEvent } from "@/db/schema/proposal";
import type { Session } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { cancelDepositPaymentIntent, createDepositPaymentIntent, retrieveDepositPaymentIntent } from "@/integrations/stripe";
import { writeAudit } from "@/modules/audit";
import { computeApplicationFeeCents } from "@/modules/payment/deposit";
import { ProposalDomainError, requireProposalWithEstimate } from "@/modules/proposal";
import { assertNotRateLimited, ShareActionError } from "@/modules/proposal/share-actions";
import { resolveShareTokenRow, type ShareState } from "@/modules/proposal/share";

/**
 * Deposit PaymentIntent domain logic (T051, group-L-brief.md binding
 * decision 2): `POST /api/share/{token}/pay`'s core + the read-only data
 * `src/app/share/[token]/pay/page.tsx` needs to render its honest states.
 * Same sanctioned-privileged-path pattern src/modules/proposal/share-
 * actions.ts documents (no session on the public share surface — the
 * unguessable `share_token` IS the capability).
 *
 * NATIVE-FALLBACK NOTE (unlike src/modules/contract/sign.ts): there is NO
 * local fallback here at all when Stripe is unconfigured or the connected
 * account isn't ready — money is never simulated (constitution). Every
 * "can't pay right now" branch below is an honest, visible state, never a
 * fake local success.
 */

export class PayDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "wrong_state"
      | "already_paid"
      | "stripe_not_configured"
      | "connect_not_ready"
      | "no_deposit_due"
      | "rate_limited"
      | "concurrent_attempt",
    readonly state?: ShareState,
  ) {
    super(message);
    this.name = "PayDomainError";
  }
}

// --- Read-only page data ------------------------------------------------------------

export type PayPageData =
  /** Token doesn't exist, or the proposal hasn't reached `signed` yet (active/expired/superseded/declined) — nothing to pay, ever or yet. */
  | { kind: "not_available" }
  | { kind: "paid"; companyName: string; amountCents: number }
  | { kind: "unavailable"; companyName: string; amountCents: number; reason: "stripe_not_configured" | "connect_not_ready" | "no_deposit_due" }
  | { kind: "processing"; companyName: string; amountCents: number }
  | { kind: "ready"; companyName: string; amountCents: number; lastAttemptFailed: boolean };

/** Read-only — safe to call on every render of the pay page (no mutation, no rate limit). */
export async function getPayPageData(token: string, db?: Database): Promise<PayPageData> {
  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);
    if (
      resolved.state === "not_found" ||
      resolved.state === "active" ||
      resolved.state === "expired" ||
      resolved.state === "superseded" ||
      resolved.state === "declined"
    ) {
      return { kind: "not_available" };
    }

    const [companyRow] = await tx
      .select({
        name: company.name,
        stripeAccountId: company.stripeAccountId,
        chargesEnabled: company.stripeChargesEnabled,
      })
      .from(company)
      .where(eq(company.id, resolved.row.companyId))
      .limit(1);
    const companyName = companyRow?.name ?? "";

    const [contractRow] = await tx
      .select({ id: contract.id, depositDueCents: contract.depositDueCents })
      .from(contract)
      .where(eq(contract.proposalId, resolved.row.id))
      .limit(1);
    const amountCents = contractRow?.depositDueCents ?? 0;

    if (resolved.state === "paid") {
      return { kind: "paid", companyName, amountCents };
    }

    // resolved.state === "signed" from here on.
    if (!hasIntegration("stripe")) {
      return { kind: "unavailable", companyName, amountCents, reason: "stripe_not_configured" };
    }
    if (!companyRow?.stripeAccountId || !companyRow.chargesEnabled) {
      return { kind: "unavailable", companyName, amountCents, reason: "connect_not_ready" };
    }
    if (!contractRow || amountCents <= 0) {
      return { kind: "unavailable", companyName, amountCents, reason: "no_deposit_due" };
    }

    const [latestPayment] = await tx
      .select({ status: payment.status })
      .from(payment)
      .where(eq(payment.contractId, contractRow.id))
      .orderBy(desc(payment.createdAt))
      .limit(1);

    if (latestPayment?.status === "processing") {
      return { kind: "processing", companyName, amountCents };
    }

    return { kind: "ready", companyName, amountCents, lastAttemptFailed: latestPayment?.status === "failed" };
  }, db);
}

// --- Create-or-resume the deposit PaymentIntent (POST /api/share/[token]/pay) -------

export interface DepositIntentResult {
  clientSecret: string;
  /** The connected account id — the client must `loadStripe(publishableKey, { stripeAccount: accountId })` (a direct charge's Elements instance is scoped to the connected account, not the platform account). */
  accountId: string;
  amountCents: number;
  paymentId: string;
}

const LIVE_PAYMENT_STATUSES = ["requires_payment", "processing"] as const;

/**
 * True when `error` is a Postgres unique-violation (SQLSTATE 23505) against
 * `PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX` specifically (code review fix round
 * 1, Finding 1) — the signature of a genuine concurrent `POST /pay` race:
 * two calls (two devices/tabs) both read "no live payment row yet" before
 * either commits, and the SECOND one to insert loses to the partial unique
 * index (src/db/schema/payment.ts). Same shape as src/modules/proposal/
 * index.ts's `isLiveProposalUniqueViolation` — checks both the raw driver
 * error shape and a possible `cause` wrapper, and requires an exact
 * constraint-name match whenever the driver exposes one so an unrelated
 * unique violation (e.g. `stripe_payment_intent`) is never mishandled as
 * this race.
 */
function isLivePaymentUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const direct = error as { code?: unknown; constraint?: unknown };
  const cause = error.cause instanceof Error ? (error.cause as { code?: unknown; constraint?: unknown }) : undefined;

  const isUniqueViolation = direct.code === "23505" || cause?.code === "23505";
  if (!isUniqueViolation) return false;

  const constraint = direct.constraint ?? cause?.constraint;
  if (typeof constraint === "string") {
    return constraint === PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX;
  }
  return true;
}

/**
 * Idempotent: an existing `requires_payment`/`processing` payment row that
 * already has a live Stripe PaymentIntent returns that intent's (re-fetched)
 * `client_secret` rather than creating a duplicate. A row that exists but
 * has NO intent yet (a previous attempt's Stripe call failed after the row
 * was inserted) is reused for the retry rather than piling up a second row.
 * Only once every existing row for this contract is terminal (`failed`/
 * `refunded`) — or there is no row at all — does this insert a fresh one,
 * which is exactly SC-008's "retry preserved" behavior.
 *
 * DB-ENFORCED, NOT JUST CHECK-THEN-ACT (code review fix round 1, Finding
 * 1 — corrects this docstring's previous, FALSE claim that the DB-row
 * check above "fully de-duplicates concurrent double-submits"; a bare
 * SELECT-then-INSERT under READ COMMITTED does NOT — two concurrent calls
 * can both read "no live row" before either commits and each insert a
 * separate row, each driving its own confirmable direct-charge Stripe
 * PaymentIntent to completion: a double deposit charge): the actual
 * guarantee comes from `payment_contract_id_live_unique`
 * (src/db/schema/payment.ts), a partial unique index enforced by Postgres
 * regardless of transaction interleaving. `createOrResumeDepositIntent`
 * (the exported wrapper below) catches the loser's unique-violation and
 * retries ONCE — the retry's own read now sees the winner's committed (and,
 * because Postgres blocks the loser's INSERT until the winner's whole
 * transaction finishes, by then fully Stripe-provisioned) row and resumes
 * it — mirroring src/modules/proposal/index.ts's `createProposal`
 * retry-once pattern for its own live-row unique index.
 *
 * Also cancels the previous FAILED attempt's Stripe PaymentIntent (best
 * effort) before creating a genuinely new one (Finding 4) — a `failed`
 * PaymentIntent stays confirmable at Stripe otherwise, so a stale browser
 * tab still showing the old Payment Element could confirm it even after a
 * fresh retry's new intent has already been confirmed.
 *
 * IDEMPOTENCY KEY: group-L-brief.md's binding decision says "use idempotency
 * key contract_id" — taken LITERALLY (reusing `contract_id` alone across
 * every attempt, forever) that would make Stripe return the SAME PaymentIntent
 * object on a same-day retry after a prior attempt's terminal failure
 * (Stripe honors idempotency keys for 24h), which breaks the very "retry
 * creates a NEW intent" guarantee this same task requires. Scoping the key
 * to `${contractId}_${paymentRow.id}` keeps `contract_id` as the traceable
 * prefix while giving each genuinely distinct ATTEMPT (a new payment row)
 * its own key.
 */
async function attemptCreateOrResumeDepositIntent(token: string, db: Database | undefined): Promise<DepositIntentResult> {
  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);
    if (resolved.state === "not_found") {
      throw new PayDomainError("This link is not available.", "not_found");
    }
    if (resolved.state === "paid") {
      throw new PayDomainError("The deposit has already been paid.", "already_paid", resolved.state);
    }
    if (resolved.state !== "signed") {
      throw new PayDomainError(
        `This proposal is not ready for payment yet (current state: ${resolved.state}).`,
        "wrong_state",
        resolved.state,
      );
    }
    const proposalRow = resolved.row;

    try {
      await assertNotRateLimited(tx, proposalRow.id);
    } catch (error) {
      if (error instanceof ShareActionError && error.code === "rate_limited") {
        throw new PayDomainError(error.message, "rate_limited");
      }
      throw error;
    }

    if (!hasIntegration("stripe")) {
      throw new PayDomainError("Payments are not configured for this contractor yet — pay them directly.", "stripe_not_configured");
    }

    const [companyRow] = await tx
      .select({ stripeAccountId: company.stripeAccountId, chargesEnabled: company.stripeChargesEnabled, applicationFeeBps: company.applicationFeeBps })
      .from(company)
      .where(eq(company.id, proposalRow.companyId))
      .limit(1);
    if (!companyRow?.stripeAccountId || !companyRow.chargesEnabled) {
      throw new PayDomainError("This contractor hasn't finished setting up payments yet — contact them directly.", "connect_not_ready");
    }

    const [contractRow] = await tx.select().from(contract).where(eq(contract.proposalId, proposalRow.id)).limit(1);
    if (!contractRow || contractRow.depositDueCents <= 0) {
      throw new PayDomainError("No deposit is due on this contract.", "no_deposit_due");
    }

    const [existing] = await tx
      .select()
      .from(payment)
      .where(and(eq(payment.contractId, contractRow.id), inArray(payment.status, LIVE_PAYMENT_STATUSES)))
      .orderBy(desc(payment.createdAt))
      .limit(1);

    if (existing?.stripePaymentIntent) {
      const remote = await retrieveDepositPaymentIntent(companyRow.stripeAccountId, existing.stripePaymentIntent);
      // Rate-limit fix (Finding 5): the idempotent-RESUME path previously
      // wrote nothing, so repeated `POST /pay` calls (pay-panel.tsx
      // auto-POSTs on every mount) never incremented the shared per-proposal
      // counter (src/modules/proposal/share-actions.ts's
      // `assertNotRateLimited`, which counts `proposal_event` rows) — this
      // endpoint was effectively unlimited. Logging `payment_started` again
      // here (flagged `resumed: true`) makes every call to this route count,
      // genuinely rate-limited like every other mutating share-surface
      // action.
      await tx.insert(proposalEvent).values({
        companyId: proposalRow.companyId,
        proposalId: proposalRow.id,
        type: "payment_started",
        actor: "homeowner",
        metadata: { paymentId: existing.id, resumed: true },
      });
      return { clientSecret: remote.clientSecret, accountId: companyRow.stripeAccountId, amountCents: existing.amountCents, paymentId: existing.id };
    }

    if (!existing) {
      // Genuinely new attempt (SC-008 retry): the contract's most recent
      // attempt, if any, is terminal (`failed`) — cancel ITS Stripe intent
      // before creating a new one (Finding 4, see this function's
      // docstring). Best-effort: logged, never blocks the retry.
      const [previousFailed] = await tx
        .select({ stripePaymentIntent: payment.stripePaymentIntent })
        .from(payment)
        .where(and(eq(payment.contractId, contractRow.id), eq(payment.status, "failed")))
        .orderBy(desc(payment.createdAt))
        .limit(1);
      if (previousFailed?.stripePaymentIntent) {
        try {
          await cancelDepositPaymentIntent(companyRow.stripeAccountId, previousFailed.stripePaymentIntent);
        } catch (error) {
          captureError(error, {
            stage: "payments-cancel-superseded-intent",
            contractId: contractRow.id,
            stripePaymentIntent: previousFailed.stripePaymentIntent,
          });
        }
      }
    }

    // Either no live row at all (handled the cancellation above), or a live
    // row with no intent yet (a previous attempt's Stripe call failed
    // before it could be set) — reuse that row for THIS attempt rather than
    // inserting a second one.
    const paymentRow =
      existing ??
      (
        await tx
          .insert(payment)
          .values({
            companyId: proposalRow.companyId,
            contractId: contractRow.id,
            kind: "deposit",
            // `method` is a required column but a single PaymentIntent
            // offers BOTH card and us_bank_account (Stripe's Payment
            // Element picks at confirm time) — "card" is a placeholder,
            // corrected once the actual method is known from the Stripe
            // webhook payload's own `payment_method_types`
                // (src/jobs/payments.ts).
            method: "card",
            amountCents: contractRow.depositDueCents,
            status: "requires_payment",
          })
          .returning()
      )[0]!;

    const applicationFeeCents = computeApplicationFeeCents({
      amountCents: contractRow.depositDueCents,
      applicationFeeBps: companyRow.applicationFeeBps,
    });

    const intent = await createDepositPaymentIntent({
      accountId: companyRow.stripeAccountId,
      amountCents: contractRow.depositDueCents,
      applicationFeeCents,
      idempotencyKey: `dep_${contractRow.id}_${paymentRow.id}`,
      metadata: { proposalId: proposalRow.id, contractId: contractRow.id, companyId: proposalRow.companyId, paymentId: paymentRow.id },
    });

    await tx.update(payment).set({ stripePaymentIntent: intent.id }).where(eq(payment.id, paymentRow.id));

    await tx.insert(proposalEvent).values({
      companyId: proposalRow.companyId,
      proposalId: proposalRow.id,
      type: "payment_started",
      actor: "homeowner",
      metadata: { paymentId: paymentRow.id },
    });

    // data-model.md: `payment` is one of the audit-relevant tables
    // ("estimates, estimate lines, proposals, contracts, signatures,
    // payments, ..."). Same "created" + later "transitioned" audit shape
    // src/modules/contract/sign.ts uses for `contract` — the terminal
    // succeeded/failed/refunded transitions are audited from
    // src/jobs/payments.ts, the module that actually applies them.
    await writeAudit(tx, {
      companyId: proposalRow.companyId,
      entityType: "payment",
      entityId: paymentRow.id,
      action: "created",
      newValue: { contractId: contractRow.id, amountCents: contractRow.depositDueCents, stripePaymentIntent: intent.id },
    });

    return { clientSecret: intent.clientSecret, accountId: companyRow.stripeAccountId, amountCents: contractRow.depositDueCents, paymentId: paymentRow.id };
  }, db);
}

/**
 * Public entry point (`POST /api/share/[token]/pay`'s core): wraps
 * `attemptCreateOrResumeDepositIntent` with the retry-once-on-unique-
 * violation handling `payment_contract_id_live_unique` needs (Finding 1).
 * A second collision on the retry itself would require a THIRD genuinely
 * concurrent call landing in the same narrow window — vanishingly unlikely
 * (same reasoning as `createProposal`'s own retry loop) — and surfaces as
 * `PayDomainError("concurrent_attempt")` rather than a raw database error.
 */
export async function createOrResumeDepositIntent(token: string, db?: Database): Promise<DepositIntentResult> {
  try {
    return await attemptCreateOrResumeDepositIntent(token, db);
  } catch (error) {
    if (!isLivePaymentUniqueViolation(error)) {
      throw error;
    }
    try {
      return await attemptCreateOrResumeDepositIntent(token, db);
    } catch (retryError) {
      if (isLivePaymentUniqueViolation(retryError)) {
        throw new PayDomainError("A payment attempt was created for this contract at the same moment — try again.", "concurrent_attempt");
      }
      throw retryError;
    }
  }
}

// --- Office-side read (session-scoped) --------------------------------------------------

export interface LatestPaymentStatus {
  status: PaymentStatus;
  failureCode: string | null;
  amountCents: number;
}

/**
 * Session-scoped counterpart to `getPayPageData` — the office proposal
 * page's own visibility into payment state (group-L-brief.md binding
 * decision 3: "processing (visible 'bank transfer processing' state on
 * share + OFFICE)"). `proposal_event` rows alone (payment_started/
 * succeeded/failed) never carry a distinct "processing" event — there is
 * no such row to render in the activity feed — so this reads the `payment`
 * table's own current status directly, access-scoped the SAME way every
 * other per-proposal office read is (`requireProposalWithEstimate`).
 * Returns `null` when the proposal is inaccessible, has no contract yet, or
 * the contract has no payment attempts yet (nothing to show).
 */
export async function getLatestPaymentStatusForProposal(session: Session, proposalId: string, db?: Database): Promise<LatestPaymentStatus | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      try {
        await requireProposalWithEstimate(tx, session, proposalId);
      } catch (err) {
        if (err instanceof ProposalDomainError) return null;
        throw err;
      }

      const [contractRow] = await tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)).limit(1);
      if (!contractRow) return null;

      const [paymentRow] = await tx
        .select({ status: payment.status, failureCode: payment.failureCode, amountCents: payment.amountCents })
        .from(payment)
        .where(eq(payment.contractId, contractRow.id))
        .orderBy(desc(payment.createdAt))
        .limit(1);
      return paymentRow ?? null;
    },
    db,
  );
}
