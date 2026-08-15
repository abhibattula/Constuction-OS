import { sql } from "drizzle-orm";
import { check, index, integer, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { contract } from "./contract";
import { tenantTable } from "./tenant";

/** `payment.kind` — a single value today (data-model.md only names `deposit`); kept as an enum, not a bare column, so a future `final`/`change_order` kind is an additive CHECK edit, not a schema rewrite. */
export const PAYMENT_KINDS = ["deposit"] as const;
export type PaymentKind = (typeof PAYMENT_KINDS)[number];

/** `payment.method` — data-model.md: card settles synchronously; ACH (`us_bank_account`) settles asynchronously over days (see `PAYMENT_STATUSES`'s `processing`). */
export const PAYMENT_METHODS = ["card", "ach"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * `payment.status` — data-model.md: "distinct visible states signed-unpaid
 * vs payment-processing vs signed-paid"; ACH's multi-day settlement makes
 * `processing` a first-class, homeowner/contractor-visible state (not just
 * an internal Stripe intermediate), and a delayed ACH failure lands in
 * `failed` with the retry path preserved (SC-008) rather than a dead end.
 */
export const PAYMENT_STATUSES = ["requires_payment", "processing", "succeeded", "failed", "refunded"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** Name of the partial unique index below — referenced by src/modules/payment/pay.ts's `isLivePaymentUniqueViolation` to recognize this specific race (never a coincidental, unrelated unique violation) and by src/modules/payment/pay.test.ts's DB-level duplicate-insert/concurrency tests. */
export const PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX = "payment_contract_id_live_unique";

/**
 * data-model.md "payment": one row per deposit attempt on a signed contract.
 * NOT unique on `contract_id` OVERALL — data-model.md's retry rule ("failed
 * payments keep a retry path", SC-008) means a contract can accumulate more
 * than one payment row over its LIFETIME (e.g. a failed card attempt
 * followed by a successful retry); `stripe_payment_intent` is the
 * per-ATTEMPT identity (unique when present — Stripe never reuses a
 * PaymentIntent id, and a payment row created before the Stripe call exists
 * is legitimately null here for a moment). A normal mutable tenant table (no
 * append-only trigger): `status` legitimately transitions in place as
 * Stripe webhook events land (src/jobs/payments.ts, T052) — the audit trail
 * for those transitions is `audit_log`, not immutability of this row.
 *
 * DB-ENFORCED "at most one LIVE attempt per contract" invariant (code
 * review fix round 1, Finding 1): the partial unique index below closes a
 * real race a check-then-insert alone cannot — two concurrent
 * `POST /pay` calls (two devices/tabs) could otherwise both read "no live
 * payment row yet" before either commits, each insert one, and each drive
 * its own confirmable direct-charge Stripe PaymentIntent to completion —
 * a double deposit charge. The index makes that impossible at the database
 * layer: at most one row per `contract_id` may have
 * `status IN ('requires_payment', 'processing')` at any time. The losing
 * concurrent insert gets a unique-violation Postgres error, which
 * src/modules/payment/pay.ts's `createOrResumeDepositIntent` catches and
 * retries once — the retry's own read now sees the winner's committed
 * (by then fully Stripe-provisioned, since Postgres blocks the loser's
 * INSERT until the winner's transaction finishes) row and resumes it
 * instead of colliding with it, mirroring src/modules/proposal/index.ts's
 * `createProposal` retry-once pattern for `proposal_estimate_id_live_unique`.
 *
 * Money authority: `amount_cents` is computed server-side by
 * src/modules/payment/deposit.ts's `computeDepositCents` — never
 * client-supplied, same rule every other money column in this codebase
 * follows.
 */
export const payment = tenantTable(
  "payment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contractId: uuid("contract_id")
      .notNull()
      .references(() => contract.id),
    kind: text("kind", { enum: PAYMENT_KINDS }).notNull(),
    method: text("method", { enum: PAYMENT_METHODS }).notNull(),
    amountCents: integer("amount_cents").notNull(),
    status: text("status", { enum: PAYMENT_STATUSES }).notNull().default("requires_payment"),
    stripePaymentIntent: text("stripe_payment_intent").unique(),
    receiptUrl: text("receipt_url"),
    failureCode: text("failure_code"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("payment_company_id_idx").on(t.companyId),
    index("payment_contract_status_idx").on(t.contractId, t.status),
    check("payment_kind_check", sql`${t.kind} in ('deposit')`),
    check("payment_method_check", sql`${t.method} in ('card', 'ach')`),
    check(
      "payment_status_check",
      sql`${t.status} in ('requires_payment', 'processing', 'succeeded', 'failed', 'refunded')`,
    ),
    // Partial unique index: at most one LIVE (requires_payment/processing)
    // payment row per contract, enforced by Postgres regardless of
    // transaction interleaving (see the docstring above).
    uniqueIndex(PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX)
      .on(t.contractId)
      .where(sql`${t.status} in ('requires_payment', 'processing')`),
  ],
);
