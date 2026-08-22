// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import {
  bidAddendum,
  bidDelivery,
  bidPackage,
  scopeStatement,
  BID_DELIVERY_METHODS,
  BID_DELIVERY_STATUSES,
  BID_OUTCOMES,
  SCOPE_STATEMENT_KINDS,
  type BidDeliveryMethod,
  type BidDeliveryStatus,
  type BidOutcome,
  type BidPackage,
  type BidPackageStatus,
  type ScopeStatement,
  type ScopeStatementKind,
} from "@/db/schema/bidding";
import { estimate } from "@/db/schema/estimate";
import { appUser } from "@/db/schema/user";
import { auditLog } from "@/db/schema/audit";
import type { Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { isChanged } from "@/lib/patch";
import { writeAudit } from "@/modules/audit";
import { requireEstimate } from "@/modules/estimate";
import { getProposalReadinessInTx } from "@/modules/estimate/dispositions";
import {
  complianceDocumentGate,
  complianceKindLabel,
  requiredDocumentKindsFor,
  type ComplianceGate,
} from "./compliance";

/**
 * Commercial bidding domain (T064-T067b). Everything before this group made a
 * NUMBER; this makes a DOCUMENT a general contractor will accept and a
 * subcontractor is bound by, and the difference is what most of this file is
 * about.
 *
 * TWO DISCIPLINES, BOTH INHERITED RATHER THAN INVENTED HERE:
 *
 *   1. GUARDED TRANSITIONS WITH ROWCOUNT CHECKS (the shape
 *      src/modules/proposal/send.ts and src/modules/payment/* already use).
 *      Every status change puts the EXPECTED status in the UPDATE's own
 *      predicate and checks the returned rowcount. The plain status read
 *      before it is a fast path for a friendly error, never the arbiter:
 *      under READ COMMITTED a concurrent transition can commit between the
 *      read and the write, and a double-clicked "Submit" that re-applies
 *      itself would write a second `bid_delivery` row claiming a second
 *      submission. A replayed transition is REFUSED, naming what already
 *      happened and when.
 *
 *   2. THE SUBMIT GATE IS THE STRONGER GATE, NOT THE WEAKER ONE (FR-010).
 *      `getProposalReadinessInTx` blocks a homeowner proposal while a
 *      baseline-labelled price or condition is still in the number.
 *      `submitBid` calls THAT SAME FUNCTION and adds two more grounds of its
 *      own (unacknowledged addenda, designated-required compliance
 *      documents), because a bid binds the subcontractor the moment a GC
 *      relies on it. A homeowner can decline a proposal; a GC carries the
 *      number into a bid tab and holds the sub to it.
 *
 * A BID IS NOT A PROPOSAL (FR-029a). Nothing in this module mints a share
 * token, requests a signature or takes a payment, and the structural test in
 * ./no-proposal-affordance.test.ts derives its subjects from this module's
 * exports and from the Postgres catalog rather than from a list, so a surface
 * nobody mentions is covered on the day it exists.
 */
export class BidDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      /** An action this session's role may not take. The message always names the role required (contracts/api.md section 2's error contract, FR-029g). */
      | "forbidden"
      /** The package is not in a status this action can act on — including a replayed transition. */
      | "wrong_status"
      | "estimate_not_approved"
      | "duplicate_addendum_number"
      | "already_acknowledged"
      | "invalid_input"
      /** The submission gate refused; `blockers` says why, one entry per reason. */
      | "not_ready"
      | "position_conflict",
    readonly blockers?: BidSubmissionBlocker[],
  ) {
    super(message);
    this.name = "BidDomainError";
  }
}

// --- roles ------------------------------------------------------------------------

/**
 * Who may assemble a bid package: owner/office and estimator (FR-029f,
 * data-model.md section 8). `sales` may not — a bid package is not a
 * homeowner deal, and the capability table marks it with a cross rather than
 * with "assigned only".
 */
export const BID_ASSEMBLY_ROLES = ["owner_office", "estimator"] as const;

/** Exported for ./render.ts, which gates the document read the same way every other bid read is gated. */
export function assertCanAssemble(session: Session, action: string): void {
  if (!(BID_ASSEMBLY_ROLES as readonly string[]).includes(session.role)) {
    throw new BidDomainError(
      `${action}: assembling a bid package requires the owner/office or estimator role (this session is "${session.role}").`,
      "forbidden",
    );
  }
}

/**
 * Who may SUBMIT: owner/office, and nobody else (FR-029g, contracts/api.md
 * section 3 — the one row of that table whose role column is bolded).
 *
 * An estimator prices the job and assembles the document; the act of putting
 * a number in front of a general contractor is the owner's, because that
 * number binds the company. The refusal names the role required rather than
 * returning a bare 403, so the estimator knows who to ask rather than
 * guessing what they did wrong.
 */
function assertCanSubmit(session: Session, action: string): void {
  if (session.role !== "owner_office") {
    throw new BidDomainError(
      `${action}: submitting a bid requires the owner/office role (this session is "${session.role}") — an estimator can price and assemble the package, but a submitted bid binds the company to its number.`,
      "forbidden",
    );
  }
}

// --- access -----------------------------------------------------------------------

export interface RequireBidPackageOptions {
  /** Take a `FOR UPDATE` row lock. Every mutation path passes true, so the package row serialises this transaction against a concurrent transition on the same package. */
  forUpdate?: boolean;
}

/**
 * The single access gate every per-id bid package lookup routes through
 * (mirrors `requireEstimate`/`requireProposalWithEstimate`).
 *
 * There is no per-user scope here on purpose: a bid package belongs to the
 * company, not to whoever opened it, and both roles that may touch one see
 * the whole company's work anyway (`seesWholeCompany` in src/lib/auth.ts).
 * RLS is what scopes it to the tenant.
 */
export async function requireBidPackage(
  tx: DatabaseTransaction,
  bidPackageId: string,
  options: RequireBidPackageOptions = {},
): Promise<BidPackage> {
  const query = tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)).limit(1);
  const [row] = options.forUpdate ? await query.for("update") : await query;
  if (!row) {
    throw new BidDomainError(`Bid package ${bidPackageId} not found`, "not_found");
  }
  return row;
}

/**
 * EVERY STATUS TRANSITION IN THIS MODULE GOES THROUGH HERE, and this is the
 * arbiter — not the plain status read in front of it.
 *
 * The read is a fast path for a friendly error. Under READ COMMITTED a
 * concurrent transition can commit between that read and this write, so the
 * expected status lives in the UPDATE's own predicate and the rowcount decides
 * (the discipline src/modules/proposal/send.ts and src/modules/payment/* set).
 *
 * EXPORTED FOR DIRECT TESTING OF THE ROWCOUNT GUARD — the same reason
 * src/modules/estimate/dispositions.ts exports `setLineReviewState`, and it is
 * not tidiness. With one connection a test cannot produce the race this guard
 * exists for, so a test that goes through the public function is always caught
 * by the read and can never fail on the predicate. Mutation testing found
 * exactly that: deleting `status` from `submitBid`'s WHERE clause survived a
 * green suite (G1 report, M5). Driving this function directly with a status it
 * does not expect is what makes the guard testable at all.
 *
 * BEING EXPORTED MAKES IT A SECOND DOOR, and the door is watched rather than
 * locked: it takes an arbitrary patch, so a caller outside this module could
 * write `status: "submitted"` past the role check, the readiness sweep, the
 * delivery row and the audit row (G1 review, M2 — proved with probe P1). The
 * walker in ./lifecycle.test.ts therefore enumerates every non-test mention of
 * this function in `src/` and fails when one appears anywhere but here, which
 * is the same shape, and the same reasoning, as the single-writer invariant
 * beside it (the one that counts raw updates of this table — and which counts
 * a literal string, so this sentence deliberately does not spell it).
 *
 * `guard` is an EXTRA predicate ANDed into the UPDATE's own WHERE clause, for
 * a transition whose precondition is not only a status — the deadline sweep
 * passes `due_at <= now` so a package submitted between the SELECT and this
 * write is not swept (G1 review, L1).
 */
export async function transitionBidPackageInTx(
  tx: DatabaseTransaction,
  bidPackageId: string,
  from: readonly BidPackageStatus[],
  patch: Partial<typeof bidPackage.$inferInsert>,
  guard?: SQL,
): Promise<boolean> {
  const updated = await tx
    .update(bidPackage)
    .set(patch)
    .where(and(eq(bidPackage.id, bidPackageId), inArray(bidPackage.status, [...from]), guard))
    .returning({ id: bidPackage.id });
  return updated.length === 1;
}

/** Statuses in which an estimate is attached and priced — what FR-026's `requires_reprice` and the addenda rules key off. */
const PRICED_OR_LATER: readonly BidPackageStatus[] = [
  "priced",
  "submitted",
  "missed",
  "awarded",
  "lost",
  "no_decision",
];

/** Statuses that mean a bid has gone to the general contractor and its content is now a permanent record (FR-029). */
const SUBMITTED_OR_LATER: readonly BidPackageStatus[] = ["submitted", "awarded", "lost", "no_decision"];

/**
 * THE ONE VALIDATOR FOR THE TWO SUBCONTRACT COLUMNS, because there are two
 * writers of them and they used to disagree about what is valid.
 *
 * `recordSubcontract` refused `"02/11/2026"` by name, with a test.
 * `recordOutcome` writes the SAME two columns (contracts/api.md section 3:
 * "`awarded` may carry subcontract value and execution date") and validated
 * neither, so Postgres parsed the string under its MDY `DateStyle` and stored
 * **2026-02-11**: a contractor outside the US who typed 2 November got 11
 * February on a legal record, silently (G1 review, H1, probe P3b). A
 * fractional value came back as a raw driver error rather than the domain
 * refusal contracts/api.md section 2 requires.
 *
 * Two implementations that agree today are two implementations that will
 * disagree eventually. One function, both callers.
 */
function assertSubcontractFields(
  action: string,
  valueCents: number | null | undefined,
  executedOn: string | null | undefined,
): void {
  if (valueCents != null && (!Number.isSafeInteger(valueCents) || valueCents < 0)) {
    throw new BidDomainError(
      `${action}: a subcontract value must be a whole, non-negative number of cents (received ${valueCents}).`,
      "invalid_input",
    );
  }
  if (executedOn != null && !/^\d{4}-\d{2}-\d{2}$/.test(executedOn)) {
    throw new BidDomainError(
      `${action}: a subcontract execution date must be an ISO date (YYYY-MM-DD); received "${executedOn}".`,
      "invalid_input",
    );
  }
}

/**
 * THE ONE VALIDATOR FOR A `bid_delivery` ROW, for the same reason: `submitBid`
 * and `recordBidDelivery` take the SAME parameter type and wrote the same
 * columns, and only the first checked anything (G1 review, L4). A bad method,
 * an unknown delivery status, an emailed delivery with nobody to email or an
 * absent hash reached Postgres as a raw CHECK violation — or, for the hash, as
 * a `TypeError` out of `.trim()` — rather than as a refusal a person can read.
 */
function assertDeliveryInput(action: string, params: SubmitBidParams): void {
  if (!BID_DELIVERY_METHODS.includes(params.method)) {
    throw new BidDomainError(`${action}: unknown delivery method "${params.method}".`, "invalid_input");
  }
  if (!params.documentHash?.trim()) {
    throw new BidDomainError(
      `${action}: a delivery records the hash of the document that went, so what was sent can be checked later rather than asserted (FR-029).`,
      "invalid_input",
    );
  }
  if (params.deliveryStatus != null && !BID_DELIVERY_STATUSES.includes(params.deliveryStatus)) {
    throw new BidDomainError(`${action}: unknown delivery status "${params.deliveryStatus}".`, "invalid_input");
  }
  // `bid_delivery_recipient_check` says the same thing at the database. Saying
  // it here too is what turns "23514" into "who was it emailed to?".
  if (params.method === "email" && !params.recipient?.trim()) {
    throw new BidDomainError(
      `${action}: an emailed bid records who it went to — FR-029e's record of "what was sent, to whom, and when" has no answer without it.`,
      "invalid_input",
    );
  }
}

// --- create and lifecycle ---------------------------------------------------------

const createBidPackageSchema = z.object({
  generalContractorName: z.string().trim().min(1, "A bid package needs the general contractor's name."),
  projectName: z.string().trim().min(1, "A bid package needs the project's name."),
  /** FR-028: the date AND time. A commercial bid is due at 2pm, and a deadline the product does not know is one the sweep cannot act on. */
  dueAt: z.date(),
  leadId: z.string().uuid().nullish(),
  officialUrl: z.string().trim().min(1).nullish(),
  /**
   * The public solicitation this package came from (group H, T090). Set only
   * by `recordOpportunityDecision`'s `pursue` branch, which carries
   * `official_url` and `due_at` across with it — which is what contracts/api.md
   * section 3's "from an accepted opportunity" means in full.
   */
  opportunityId: z.string().uuid().nullish(),
});
export type CreateBidPackageParams = z.input<typeof createBidPackageSchema>;

/**
 * `createBidPackage` (contracts/api.md section 3) — from scratch, from a
 * lead, or from an accepted public opportunity carrying its `official_url`
 * and `due_at`.
 *
 * Starts at `invited`: the invitation is recorded and no decision has been
 * made. No estimate is attached here — `attachEstimate` requires an APPROVED
 * one, and a package exists long before there is a number on it.
 */
export async function createBidPackage(
  session: Session,
  params: CreateBidPackageParams,
  db?: Database,
): Promise<{ bidPackageId: string }> {
  return withCompany(session.companyId, (tx) => createBidPackageInTx(tx, session, params), db);
}

/**
 * The same creation, inside a transaction the caller already holds.
 *
 * EXPORTED FOR ONE CALLER, AND FOR A REASON THE ALTERNATIVES MAKE PLAIN.
 * `recordOpportunityDecision` writes an `opportunity_decision` row AND the
 * package that decision produced (T090, FR-035), and those two facts have to
 * commit together: a package with no decision behind it is an invitation
 * nobody can explain, and a `pursue` decision whose `bid_package_id` points at
 * nothing is a promise the surface cannot keep. Calling the public
 * `createBidPackage` from inside that transaction would open a savepoint and
 * re-establish tenancy the enclosing transaction already has; writing a second
 * insert in the opportunity module would be the second package writer this
 * module exists to prevent, and the brief says so in as many words.
 *
 * BEING EXPORTED MAKES IT A DOOR, and the door is watched rather than locked,
 * the same answer the guarded transition helper above got: the walker in
 * src/modules/opportunity/refresh.test.ts enumerates every non-test mention of
 * this name in `src/` and fails when one appears outside this module and the
 * opportunity module. It is a narrower door than that one — everything it
 * writes is an `invited` package with an audit row, and it takes no status —
 * but "narrower" is not "safe", and a guard nobody wrote is how this feature
 * has been found out before. (Spelling the other helper's name here would have
 * been counted by ITS walker, which is why this sentence does not.)
 */
export async function createBidPackageInTx(
  tx: DatabaseTransaction,
  session: Session,
  params: CreateBidPackageParams,
): Promise<{ bidPackageId: string }> {
  assertCanAssemble(session, "createBidPackage");
  const parsed = createBidPackageSchema.parse(params);

  const [row] = await tx
    .insert(bidPackage)
    .values({
      companyId: session.companyId,
      generalContractorName: parsed.generalContractorName,
      projectName: parsed.projectName,
      dueAt: parsed.dueAt,
      leadId: parsed.leadId ?? null,
      opportunityId: parsed.opportunityId ?? null,
      officialUrl: parsed.officialUrl ?? null,
      status: "invited",
      createdBy: session.userId,
    })
    .returning({ id: bidPackage.id });

  await writeAudit(tx, {
    companyId: session.companyId,
    entityType: "bid_package",
    entityId: row!.id,
    action: "created",
    actorUserId: session.userId,
    newValue: {
      generalContractorName: parsed.generalContractorName,
      projectName: parsed.projectName,
      dueAt: parsed.dueAt.toISOString(),
      status: "invited",
      // Carried onto the audit row because "where did this package come from"
      // is the question a public-work bid gets asked, and the answer must not
      // depend on the opportunity row still being readable.
      opportunityId: parsed.opportunityId ?? null,
      officialUrl: parsed.officialUrl ?? null,
    },
  });

  return { bidPackageId: row!.id };
}

/**
 * `invited` -> `bidding`: the positive half of the bid/no-bid decision
 * (FR-027 requires that decision to be a tracked state, not an implication of
 * something else happening later).
 *
 * contracts/api.md's table names `recordBidNoBid` and not this, because the
 * table lists the surfaces with a control on them and "we are bidding this"
 * is what opening the pricing screen means. The state still has to exist, and
 * a transition nothing can perform is not a state.
 */
export async function beginBidding(
  session: Session,
  params: { bidPackageId: string },
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "beginBidding");
  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      const moved = await transitionBidPackageInTx(tx, params.bidPackageId, ["invited"], { status: "bidding" });
      if (!moved) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${pkg.status} — only an invited package can be moved to bidding.`,
          "wrong_status",
        );
      }
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "bidding_started",
        actorUserId: session.userId,
        previousValue: { status: pkg.status },
        newValue: { status: "bidding" },
      });
    },
    db,
  );
}

const recordBidNoBidSchema = z.object({
  bidPackageId: z.string().uuid(),
  reason: z.string().trim().min(1, "A no-bid decision needs a reason — it is what the company reads back next quarter."),
});
export type RecordBidNoBidParams = z.input<typeof recordBidNoBidSchema>;

/**
 * `recordBidNoBid` (contracts/api.md section 3) — reason required, terminal.
 *
 * REACHABLE FROM `invited`, `bidding` AND `priced`, which is wider than the
 * arrow list in data-model.md (`invited -> bidding | no_bid`) and is FR-028's
 * requirement rather than a liberty: "System MUST record the bid due date and
 * time, and MUST distinguish a missed deadline from a declined opportunity."
 * A company that starts pricing, finds the job is wrong for them and walks
 * away has DECLINED. If the decision were only available before pricing
 * began, every late decline would sit in `bidding` until the deadline swept
 * it to `missed`, and the two facts FR-028 requires be distinguishable would
 * be the same row.
 *
 * Not reachable once submitted: a bid in a GC's hands is not un-bid.
 */
export async function recordBidNoBid(
  session: Session,
  params: RecordBidNoBidParams,
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "recordBidNoBid");
  const parsed = recordBidNoBidSchema.parse(params);

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, parsed.bidPackageId, { forUpdate: true });
      const moved = await transitionBidPackageInTx(tx, parsed.bidPackageId, ["invited", "bidding", "priced"], {
        status: "no_bid",
        bidNoBidReason: parsed.reason,
      });
      if (!moved) {
        throw new BidDomainError(
          `Bid package ${parsed.bidPackageId} is ${pkg.status} — a no-bid decision can only be recorded before the bid is submitted.`,
          "wrong_status",
        );
      }
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: parsed.bidPackageId,
        action: "no_bid_recorded",
        actorUserId: session.userId,
        previousValue: { status: pkg.status, bidNoBidReason: pkg.bidNoBidReason },
        newValue: { status: "no_bid", bidNoBidReason: parsed.reason },
      });
    },
    db,
  );
}

/**
 * `attachEstimate` (contracts/api.md section 3): "Estimate must be approved."
 *
 * Attaching the approved estimate IS what makes a package `priced` — there is
 * no separate "mark priced" step, because there is no moment between the two
 * that means anything. Re-attaching a newer approved revision after an
 * addendum is the same call, from `priced`.
 *
 * Not permitted once submitted: FR-029 makes what was submitted a permanent
 * record, and swapping the estimate underneath a submitted bid would rewrite
 * what the GC was told.
 */
export async function attachEstimate(
  session: Session,
  params: { bidPackageId: string; estimateId: string },
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "attachEstimate");

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      if (!(["bidding", "priced"] as readonly BidPackageStatus[]).includes(pkg.status)) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${pkg.status} — an estimate can only be attached while the package is being bid.`,
          "wrong_status",
        );
      }

      // `requireEstimate` applies the estimate module's own access gate, so a
      // bid package can never be used to reach an estimate its session could
      // not open directly.
      const estimateRow = await requireEstimate(tx, session, params.estimateId);
      if (estimateRow.status !== "approved") {
        throw new BidDomainError(
          `Estimate ${params.estimateId} is ${estimateRow.status} — a bid package can only carry an approved estimate.`,
          "estimate_not_approved",
        );
      }

      // Nothing changed: same estimate, already priced. No UPDATE, no audit
      // row (src/lib/patch.ts — an audit row whose previous value equals its
      // new value is noise in a trail that exists to show what changed).
      if (!isChanged(pkg.estimateId, params.estimateId) && pkg.status === "priced") {
        return;
      }

      const moved = await transitionBidPackageInTx(tx, params.bidPackageId, ["bidding", "priced"], {
        estimateId: params.estimateId,
        status: "priced",
      });
      if (!moved) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is no longer being bid — an estimate can only be attached while it is.`,
          "wrong_status",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "estimate_attached",
        actorUserId: session.userId,
        previousValue: { estimateId: pkg.estimateId, status: pkg.status },
        newValue: { estimateId: params.estimateId, status: "priced" },
      });

      // FR-026'S FLAG IS CLEARED HERE, BECAUSE THIS IS THE RE-PRICING.
      // `recordAddendum` was the only writer of `requires_reprice` and nothing
      // cleared it, so an estimator who did exactly the right thing — took the
      // addendum, re-priced, attached the new approved revision — still had a
      // package that said it needed re-pricing, for ever (G1 review, M1,
      // probe P4). FR-026's words are "flag a bid package as requiring
      // re-pricing"; a flag that cannot come down is not a flag.
      //
      // Every row still true predates this attachment: the package row is held
      // `FOR UPDATE` for the whole transaction, so no addendum can arrive
      // between the clear and the commit, and one recorded afterwards is
      // flagged again by `recordAddendum` because the package is `priced`.
      // The historical fact — that this addendum arrived after the previous
      // pricing — survives in the audit rows below, which is where a fact that
      // was true once and is not true now belongs.
      const repriced = await tx
        .update(bidAddendum)
        .set({ requiresReprice: false })
        .where(and(eq(bidAddendum.bidPackageId, params.bidPackageId), eq(bidAddendum.requiresReprice, true)))
        .returning({ id: bidAddendum.id, number: bidAddendum.number });
      for (const addendum of repriced) {
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "bid_addendum",
          entityId: addendum.id,
          action: "reprice_cleared",
          actorUserId: session.userId,
          previousValue: { requiresReprice: true },
          newValue: {
            requiresReprice: false,
            number: addendum.number,
            estimateId: params.estimateId,
            bidPackageId: params.bidPackageId,
          },
        });
      }
    },
    db,
  );
}

/**
 * FR-028's automatic `missed`: "A package still unsubmitted once its due time
 * passes MUST be marked missed automatically, without waiting for a person to
 * notice."
 *
 * NO SESSION, because there is no person: the sweep job (T075) runs this and
 * the audit row is attributed to `system`. STILL UNSUBMITTED means any of
 * `invited`/`bidding`/`priced` — data-model.md's arrow list names only
 * `priced -> missed`, but an invitation nobody ever priced is just as missed,
 * and FR-028's own words are "still unsubmitted", not "priced".
 *
 * THE REOPEN RACE, and which clause closes it: a reopen sets a NEW `due_at`
 * without changing the status this pass selects on, so a package moved
 * between scan and write must not be swept (G1 review, L1). What closes the
 * window is the candidates SELECT below — it carries `due_at <= now` itself
 * and takes each row's lock with `FOR UPDATE`, re-evaluating that predicate
 * against the newest row version as it locks; and once the lock is held,
 * nothing concurrent can move `due_at` before the UPDATE runs. The
 * `due_at <= now` handed to the UPDATE's own predicate (the guard argument
 * below) RESTATES the same condition as defence in depth: behind the held
 * lock it is unreachable on every interleaving the G2 review could
 * construct (L5 — an earlier version of this paragraph credited the UPDATE
 * guard with the protection the SELECT provides). Both layers state the
 * predicate; the SELECT is the one doing the work. Keep both.
 *
 * Terminal statuses (`no_bid`, an outcome) are untouched: a declined
 * invitation is not a missed deadline, which is the distinction FR-028 exists
 * to preserve.
 */
export async function markOverdueBidPackagesMissed(
  companyId: string,
  now: Date = new Date(),
  db?: Database,
): Promise<string[]> {
  return withCompany(
    companyId,
    async (tx) => {
      // Read the pre-image first, under a row lock. `RETURNING` gives back
      // the NEW row, so an UPDATE alone could not tell the audit trail which
      // of the three statuses this package was actually in when the deadline
      // passed — and "priced but never sent" and "never even opened" are
      // different problems for the contractor reading it back.
      const candidates = await tx
        .select({ id: bidPackage.id, status: bidPackage.status, dueAt: bidPackage.dueAt })
        .from(bidPackage)
        .where(and(inArray(bidPackage.status, ["invited", "bidding", "priced"]), sql`${bidPackage.dueAt} <= ${now}`))
        .for("update");

      const swept: string[] = [];
      for (const candidate of candidates) {
        const moved = await transitionBidPackageInTx(
          tx,
          candidate.id,
          [candidate.status],
          { status: "missed" },
          sql`${bidPackage.dueAt} <= ${now}`,
        );
        if (!moved) continue;
        swept.push(candidate.id);
        await writeAudit(tx, {
          companyId,
          entityType: "bid_package",
          entityId: candidate.id,
          action: "missed",
          actor: "system",
          previousValue: { status: candidate.status },
          newValue: { status: "missed", dueAt: candidate.dueAt.toISOString(), sweptAt: now.toISOString() },
        });
      }
      return swept;
    },
    db,
  );
}

export interface ReopenMissedBidPackageParams {
  bidPackageId: string;
  /** The new deadline THE GC NAMED. Required — `due_at` is NOT NULL, and a reopen that leaves the old date in place is re-taken by the very next sweep pass. */
  dueAt: Date;
  reason: string;
}

/**
 * T075's reopen — general contractors extend bid dates, and a swept package
 * had no way back (G1 review, concern 4's ruling, all four halves):
 *
 *   1. OWNER/OFFICE ONLY, because it reverses an automatic decision about a
 *      commitment — the same reasoning that makes submission owner-only.
 *   2. `due_at` MOVES IN THE SAME UPDATE as the status. Without that, the
 *      sweep's next pass re-takes the package and the audit trail fills with
 *      missed/reopened churn. A new date not after `now` is refused for the
 *      same reason: it would be swept again before anyone touched it.
 *   3. THE PACKAGE RETURNS TO THE STATUS IT WAS SWEPT FROM, read back from
 *      the sweep's own audit row — the sweep writes `previousValue.status`
 *      precisely so this is recoverable. Returning an `invited` package to
 *      `priced` would claim a pricing that never happened. No sweep audit
 *      row means the pre-image is unknowable, and the reopen REFUSES rather
 *      than guessing.
 *   4. `status = 'missed'` is in the UPDATE's own predicate (the guarded
 *      transition), because a reopen genuinely races the sweep the moment
 *      both exist.
 */
export async function reopenMissedBidPackage(
  session: Session,
  params: ReopenMissedBidPackageParams,
  db?: Database,
  options: { now?: Date } = {},
): Promise<{ restoredStatus: BidPackageStatus }> {
  assertCanSubmit(session, "reopenMissedBidPackage");
  const now = options.now ?? new Date();
  const reason = params.reason?.trim();
  if (!reason) {
    throw new BidDomainError(
      "reopenMissedBidPackage: reopening a missed package needs a reason — it reverses an automatic decision, and the trail must say why.",
      "invalid_input",
    );
  }
  if (!(params.dueAt instanceof Date) || Number.isNaN(params.dueAt.getTime()) || params.dueAt <= now) {
    throw new BidDomainError(
      "reopenMissedBidPackage: the new deadline must be a date after now — what actually happened is that the general contractor named a new date, and a date already past would be swept back to missed on the next pass.",
      "invalid_input",
    );
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      if (pkg.status !== "missed") {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${pkg.status} — only a package the deadline sweep marked missed can be reopened.`,
          "wrong_status",
        );
      }

      // The status this package was swept FROM. The sweep's audit row is the
      // one record that holds it.
      const [sweptRow] = await tx
        .select({ previousValue: auditLog.previousValue })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityType, "bid_package"),
            eq(auditLog.entityId, params.bidPackageId),
            eq(auditLog.action, "missed"),
          ),
        )
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(1);
      const sweptFrom = (sweptRow?.previousValue as { status?: string } | null)?.status;
      const restorable: readonly BidPackageStatus[] = ["invited", "bidding", "priced"];
      if (!sweptFrom || !(restorable as readonly string[]).includes(sweptFrom)) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} has no sweep record naming the status it was missed from — reopening would have to guess between invited, bidding and priced, and a guessed status claims work that may never have happened.`,
          "invalid_input",
        );
      }
      const restoredStatus = sweptFrom as BidPackageStatus;

      const moved = await transitionBidPackageInTx(tx, params.bidPackageId, ["missed"], {
        status: restoredStatus,
        dueAt: params.dueAt,
      });
      if (!moved) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is no longer missed — nothing to reopen.`,
          "wrong_status",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "reopened",
        actorUserId: session.userId,
        previousValue: { status: "missed", dueAt: pkg.dueAt.toISOString() },
        newValue: { status: restoredStatus, dueAt: params.dueAt.toISOString(), reason },
      });

      return { restoredStatus };
    },
    db,
  );
}

// --- scope statements (T065) ------------------------------------------------------

const scopeBodySchema = z.string().trim().min(1, "A scope statement cannot be empty.");

/** Scope is part of what was submitted (FR-029), so it stops being editable when the bid does. */
function assertScopeEditable(pkg: BidPackage): void {
  if (SUBMITTED_OR_LATER.includes(pkg.status)) {
    throw new BidDomainError(
      `Bid package ${pkg.id} was submitted on ${pkg.submittedAt?.toISOString()} — its scope statement is part of the permanent record of what the general contractor was sent and cannot be edited.`,
      "wrong_status",
    );
  }
  if (pkg.status === "no_bid") {
    throw new BidDomainError(
      `Bid package ${pkg.id} was declined — there is no bid to write a scope statement for.`,
      "wrong_status",
    );
  }
}

/**
 * True when `error` is a unique violation (SQLSTATE 23505) against `index`
 * specifically — the same driver-shape check
 * src/modules/proposal/index.ts uses, and for the same reason: pglite exposes
 * the code on the error, postgres-js sometimes wraps it in `cause`, and only
 * one of the two is present at a time.
 *
 * When the driver names the constraint it must match exactly, so an unrelated
 * unique violation is never mishandled as this one.
 */
function isUniqueViolation(error: unknown, index: string): boolean {
  if (!(error instanceof Error)) return false;
  const direct = error as { code?: unknown; constraint?: unknown };
  const cause = error.cause instanceof Error ? (error.cause as { code?: unknown; constraint?: unknown }) : undefined;
  if (direct.code !== "23505" && cause?.code !== "23505") return false;
  const constraint = direct.constraint ?? cause?.constraint;
  if (typeof constraint === "string") return constraint === index;
  return true;
}

/**
 * Append one statement to the end of its collection.
 *
 * `position` is `max(position) + 1` WITHIN (package, kind), and
 * `scope_statement_package_kind_position_unique` is what makes that a
 * guarantee rather than a hope: two concurrent appends both read the same max
 * and the second one's INSERT fails on the index. That is the failure this
 * design wants — a silent duplicate position renders two statements in an
 * order that changes between page loads, on a document whose exclusions are
 * the most-read paragraph a GC will look at.
 */
export async function addScopeStatement(
  session: Session,
  params: { bidPackageId: string; kind: ScopeStatementKind; body: string },
  db?: Database,
): Promise<{ scopeStatementId: string; position: number }> {
  assertCanAssemble(session, "addScopeStatement");
  const body = scopeBodySchema.parse(params.body);
  if (!SCOPE_STATEMENT_KINDS.includes(params.kind)) {
    throw new BidDomainError(`Unknown scope statement kind "${params.kind}".`, "invalid_input");
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      assertScopeEditable(pkg);

      const [maxRow] = await tx
        .select({ maxPosition: sql<number | null>`max(${scopeStatement.position})` })
        .from(scopeStatement)
        .where(
          and(eq(scopeStatement.bidPackageId, params.bidPackageId), eq(scopeStatement.kind, params.kind)),
        );
      const position = (maxRow?.maxPosition ?? 0) + 1;

      let inserted;
      try {
        [inserted] = await tx
          .insert(scopeStatement)
          .values({
            companyId: session.companyId,
            bidPackageId: params.bidPackageId,
            kind: params.kind,
            position,
            body,
          })
          .returning({ id: scopeStatement.id });
      } catch (error) {
        if (isUniqueViolation(error, "scope_statement_package_kind_position_unique")) {
          throw new BidDomainError(
            `Another ${params.kind} was added to bid package ${params.bidPackageId} at the same moment — try again.`,
            "position_conflict",
          );
        }
        throw error;
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "scope_statement",
        entityId: inserted!.id,
        action: "created",
        actorUserId: session.userId,
        newValue: { bidPackageId: params.bidPackageId, kind: params.kind, position, body },
      });

      return { scopeStatementId: inserted!.id, position };
    },
    db,
  );
}

async function requireScopeStatement(
  tx: DatabaseTransaction,
  scopeStatementId: string,
): Promise<{ statement: ScopeStatement; pkg: BidPackage }> {
  const [row] = await tx
    .select({ statement: scopeStatement, pkg: bidPackage })
    .from(scopeStatement)
    .innerJoin(bidPackage, eq(bidPackage.id, scopeStatement.bidPackageId))
    .where(eq(scopeStatement.id, scopeStatementId))
    .limit(1);
  if (!row) {
    throw new BidDomainError(`Scope statement ${scopeStatementId} not found`, "not_found");
  }
  return row;
}

/** Edit one statement's text. A save that changes nothing writes nothing — no UPDATE, no audit row (src/lib/patch.ts). */
export async function updateScopeStatement(
  session: Session,
  params: { scopeStatementId: string; body: string },
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "updateScopeStatement");
  const body = scopeBodySchema.parse(params.body);

  return withCompany(
    session.companyId,
    async (tx) => {
      const { statement, pkg } = await requireScopeStatement(tx, params.scopeStatementId);
      assertScopeEditable(pkg);
      if (!isChanged(statement.body, body)) {
        return;
      }
      const updated = await tx
        .update(scopeStatement)
        .set({ body })
        .where(eq(scopeStatement.id, params.scopeStatementId))
        .returning({ id: scopeStatement.id });
      if (updated.length === 0) {
        throw new BidDomainError(`Scope statement ${params.scopeStatementId} not found`, "not_found");
      }
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "scope_statement",
        entityId: params.scopeStatementId,
        action: "updated",
        actorUserId: session.userId,
        previousValue: { body: statement.body },
        newValue: { body },
      });
    },
    db,
  );
}

/**
 * Remove one statement.
 *
 * The gap it leaves in `position` is deliberate and harmless: 1, 2, 4 order
 * exactly as 1, 2, 3 do, and renumbering the survivors would mean rewriting
 * rows nobody touched (migration 0044 records the same reasoning for
 * `assembly_item`). Density was never the invariant; ORDER is.
 */
export async function removeScopeStatement(
  session: Session,
  params: { scopeStatementId: string },
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "removeScopeStatement");
  return withCompany(
    session.companyId,
    async (tx) => {
      const { statement, pkg } = await requireScopeStatement(tx, params.scopeStatementId);
      assertScopeEditable(pkg);
      const deleted = await tx
        .delete(scopeStatement)
        .where(eq(scopeStatement.id, params.scopeStatementId))
        .returning({ id: scopeStatement.id });
      if (deleted.length === 0) {
        throw new BidDomainError(`Scope statement ${params.scopeStatementId} not found`, "not_found");
      }
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "scope_statement",
        entityId: params.scopeStatementId,
        action: "deleted",
        actorUserId: session.userId,
        previousValue: { kind: statement.kind, position: statement.position, body: statement.body },
      });
    },
    db,
  );
}

/**
 * Reorder one collection, PARK-THEN-ASSIGN.
 *
 * `scope_statement_package_kind_position_unique` is a plain unique index, so
 * a straight renumber collides with itself the moment two rows swap: setting
 * row A to position 2 while row B still holds 2 is a unique violation, and it
 * happens on the FIRST statement of the loop, not the last. The transaction
 * therefore parks every affected row at a negative position first — a range
 * the index shares with nothing — and only then assigns 1..n. Both halves are
 * rowcount-checked.
 *
 * (The alternative, a deferrable unique CONSTRAINT, would let a naive
 * renumber work. It is not what this codebase uses: `assembly_item` set the
 * pattern with a plain unique index precisely because an index catches a
 * writer nobody told it about, and one ordering mechanism is better than two.)
 *
 * `orderedIds` must be EXACTLY the collection, and the refusal says which ids
 * are missing or unexpected. A partial reorder is not a smaller reorder; it
 * is one that leaves the rows it omits sitting on positions the assignment is
 * about to claim.
 */
export async function reorderScopeStatements(
  session: Session,
  params: { bidPackageId: string; kind: ScopeStatementKind; orderedIds: string[] },
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "reorderScopeStatements");

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      assertScopeEditable(pkg);

      const current = await tx
        .select({ id: scopeStatement.id, position: scopeStatement.position })
        .from(scopeStatement)
        .where(
          and(eq(scopeStatement.bidPackageId, params.bidPackageId), eq(scopeStatement.kind, params.kind)),
        )
        .orderBy(asc(scopeStatement.position));

      const currentIds = new Set(current.map((row) => row.id));
      const requested = new Set(params.orderedIds);
      if (requested.size !== params.orderedIds.length) {
        throw new BidDomainError(
          `reorderScopeStatements: the same scope statement appears twice in the requested order.`,
          "invalid_input",
        );
      }
      const missing = [...currentIds].filter((id) => !requested.has(id));
      const unexpected = params.orderedIds.filter((id) => !currentIds.has(id));
      if (missing.length > 0 || unexpected.length > 0) {
        throw new BidDomainError(
          `reorderScopeStatements: the requested order must list every ${params.kind} on bid package ${params.bidPackageId} exactly once` +
            (missing.length > 0 ? `; missing ${missing.join(", ")}` : "") +
            (unexpected.length > 0 ? `; not part of this collection: ${unexpected.join(", ")}` : ""),
          "invalid_input",
        );
      }

      // Park. Negative positions exist nowhere else, so nothing collides
      // with them, and the CHECK that would have forbidden them was
      // deliberately not written (src/db/schema/bidding.ts).
      for (const [index, id] of params.orderedIds.entries()) {
        const parked = await tx
          .update(scopeStatement)
          .set({ position: -(index + 1) })
          .where(and(eq(scopeStatement.id, id), eq(scopeStatement.bidPackageId, params.bidPackageId)))
          .returning({ id: scopeStatement.id });
        if (parked.length === 0) {
          throw new BidDomainError(`Scope statement ${id} not found`, "not_found");
        }
      }
      // Assign.
      for (const [index, id] of params.orderedIds.entries()) {
        const assigned = await tx
          .update(scopeStatement)
          .set({ position: index + 1 })
          .where(and(eq(scopeStatement.id, id), eq(scopeStatement.bidPackageId, params.bidPackageId)))
          .returning({ id: scopeStatement.id });
        if (assigned.length === 0) {
          throw new BidDomainError(`Scope statement ${id} not found`, "not_found");
        }
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "scope_reordered",
        actorUserId: session.userId,
        previousValue: { kind: params.kind, order: current.map((row) => row.id) },
        newValue: { kind: params.kind, order: params.orderedIds },
      });
    },
    db,
  );
}

/** The four collections of one package, each in its stored order — the shape the bid document renderer (T069) prints. */
export async function listScopeStatements(
  session: Session,
  bidPackageId: string,
  db?: Database,
): Promise<Record<ScopeStatementKind, ScopeStatement[]>> {
  assertCanAssemble(session, "listScopeStatements");
  return withCompany(
    session.companyId,
    async (tx) => {
      await requireBidPackage(tx, bidPackageId);
      const rows = await tx
        .select()
        .from(scopeStatement)
        .where(eq(scopeStatement.bidPackageId, bidPackageId))
        .orderBy(asc(scopeStatement.kind), asc(scopeStatement.position));
      const grouped = Object.fromEntries(SCOPE_STATEMENT_KINDS.map((kind) => [kind, [] as ScopeStatement[]])) as Record<
        ScopeStatementKind,
        ScopeStatement[]
      >;
      for (const row of rows) grouped[row.kind].push(row);
      return grouped;
    },
    db,
  );
}

// --- addenda (T066) ---------------------------------------------------------------

const recordAddendumSchema = z.object({
  bidPackageId: z.string().uuid(),
  number: z.string().trim().min(1, "An addendum needs the number the general contractor put on it."),
  summary: z.string().trim().min(1, "An addendum needs a summary of what changed."),
  issuedOn: z.string().trim().min(1).nullish(),
  documentStorageKey: z.string().trim().min(1).nullish(),
  receivedAt: z.date().optional(),
});
export type RecordAddendumParams = z.input<typeof recordAddendumSchema>;

/**
 * `recordAddendum` (contracts/api.md section 3, FR-025/FR-026/FR-028a).
 *
 * THREE THINGS HAPPEN HERE, and the third is the one people get wrong:
 *
 *   1. The number is unique per package. `bid_addendum_package_number_unique`
 *      enforces it; this catches the violation and names the number, because
 *      "Addendum 3 is already recorded" is actionable and a 23505 is not.
 *   2. `requires_reprice` is set when the package is already `priced` or
 *      beyond (FR-026) — the number on the bid predates the change, and
 *      somebody has to decide whether it still holds.
 *   3. AN ADDENDUM RECORDED AFTER SUBMISSION DOES NOT INVALIDATE THE
 *      SUBMISSION (FR-028a). A general contractor issuing a late addendum is
 *      the normal case, not an error. The row is recorded, flagged
 *      `recorded_after_submission`, and the package's status is left exactly
 *      where it was — the sub decides whether to submit a revised bid, and
 *      nothing here decides it for them.
 */
export async function recordAddendum(
  session: Session,
  params: RecordAddendumParams,
  db?: Database,
): Promise<{ addendumId: string; requiresReprice: boolean; recordedAfterSubmission: boolean }> {
  assertCanAssemble(session, "recordAddendum");
  const parsed = recordAddendumSchema.parse(params);

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, parsed.bidPackageId, { forUpdate: true });
      if (pkg.status === "no_bid") {
        throw new BidDomainError(
          `Bid package ${parsed.bidPackageId} was declined — an addendum to a bid nobody is submitting changes nothing.`,
          "wrong_status",
        );
      }

      const requiresReprice = PRICED_OR_LATER.includes(pkg.status);
      const recordedAfterSubmission = pkg.submittedAt !== null;

      let inserted;
      try {
        [inserted] = await tx
          .insert(bidAddendum)
          .values({
            companyId: session.companyId,
            bidPackageId: parsed.bidPackageId,
            number: parsed.number,
            summary: parsed.summary,
            issuedOn: parsed.issuedOn ?? null,
            documentStorageKey: parsed.documentStorageKey ?? null,
            ...(parsed.receivedAt ? { receivedAt: parsed.receivedAt } : {}),
            requiresReprice,
            recordedAfterSubmission,
          })
          .returning({ id: bidAddendum.id });
      } catch (error) {
        if (isUniqueViolation(error, "bid_addendum_package_number_unique")) {
          throw new BidDomainError(
            `Addendum ${parsed.number} is already recorded against bid package ${parsed.bidPackageId}.`,
            "duplicate_addendum_number",
          );
        }
        throw error;
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_addendum",
        entityId: inserted!.id,
        action: "recorded",
        actorUserId: session.userId,
        newValue: {
          bidPackageId: parsed.bidPackageId,
          number: parsed.number,
          summary: parsed.summary,
          requiresReprice,
          recordedAfterSubmission,
          packageStatus: pkg.status,
        },
      });

      return { addendumId: inserted!.id, requiresReprice, recordedAfterSubmission };
    },
    db,
  );
}

/**
 * `acknowledgeAddendum` — a person saying they have read what changed.
 *
 * `acknowledged_at IS NULL` is in the UPDATE's own predicate, so a second
 * acknowledgement is REFUSED rather than silently re-stamped with a new time
 * and a new name. The record of who took responsibility for reading an
 * addendum is not something a double-click may overwrite.
 */
export async function acknowledgeAddendum(
  session: Session,
  params: { addendumId: string },
  db?: Database,
): Promise<void> {
  assertCanAssemble(session, "acknowledgeAddendum");

  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select({ addendum: bidAddendum })
        .from(bidAddendum)
        .where(eq(bidAddendum.id, params.addendumId))
        .limit(1);
      if (!row) {
        throw new BidDomainError(`Addendum ${params.addendumId} not found`, "not_found");
      }

      const now = new Date();
      const updated = await tx
        .update(bidAddendum)
        .set({ acknowledgedAt: now, acknowledgedBy: session.userId })
        .where(and(eq(bidAddendum.id, params.addendumId), isNull(bidAddendum.acknowledgedAt)))
        .returning({ id: bidAddendum.id });
      if (updated.length === 0) {
        throw new BidDomainError(
          `Addendum ${row.addendum.number} was already acknowledged on ${row.addendum.acknowledgedAt?.toISOString() ?? "an earlier date"}.`,
          "already_acknowledged",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_addendum",
        entityId: params.addendumId,
        action: "acknowledged",
        actorUserId: session.userId,
        previousValue: { acknowledgedAt: null, acknowledgedBy: null },
        newValue: { acknowledgedAt: now.toISOString(), acknowledgedBy: session.userId },
      });
    },
    db,
  );
}

/** Every addendum on a package, oldest first — the order the bid document acknowledges them in. */
export async function listAddenda(session: Session, bidPackageId: string, db?: Database) {
  assertCanAssemble(session, "listAddenda");
  return withCompany(
    session.companyId,
    async (tx) => {
      await requireBidPackage(tx, bidPackageId);
      return tx
        .select()
        .from(bidAddendum)
        .where(eq(bidAddendum.bidPackageId, bidPackageId))
        .orderBy(asc(bidAddendum.issuedOn), asc(bidAddendum.receivedAt), asc(bidAddendum.number), asc(bidAddendum.id));
    },
    db,
  );
}

// --- the submission gate (T067) ---------------------------------------------------

/**
 * Why a bid may not be submitted. The first three are the FR-010 gate,
 * REUSED from `getProposalReadinessInTx` rather than re-derived, so the bid
 * path can never drift into being the weaker one; the last three are this
 * gate's own.
 */
export type BidSubmissionBlockerReason =
  /** No estimate is attached, so there is no number to submit. */
  | "no_estimate"
  | "estimate_not_approved"
  /** FR-025/SC-006: an addendum this company has not said it has read. */
  | "unacknowledged_addendum"
  /** FR-008: a line still priced from industry-baseline catalog data. */
  | "baseline"
  /** FR-010: a line carrying an industry-baseline CONDITION band. */
  | "baseline_modifier"
  /** An AI-drafted line no human has reviewed. */
  | "unreviewed"
  /** FR-032: a designated-required compliance document has expired. */
  | "compliance_expired"
  /** FR-032a: a designated-required compliance document is not on file. */
  | "compliance_missing"
  /** The compliance document store could not be read — see ./compliance.ts on why an unreadable store refuses rather than passes. */
  | "compliance_unverifiable";

export interface BidSubmissionBlocker {
  reason: BidSubmissionBlockerReason;
  /** What is wrong, by name: an addendum number, an estimate line id, a document kind. */
  subject: string;
  /** A sentence a person can act on. Concatenated into the refusal. */
  detail: string;
}

export interface BidSubmissionReadiness {
  ready: boolean;
  blockers: BidSubmissionBlocker[];
}

/**
 * EVERY REASON AT ONCE, never the first one found.
 *
 * A submission gate that short-circuits sends an estimator round the loop:
 * fix the addendum, resubmit, learn about the baseline line, fix that,
 * resubmit, learn about the certificate. Against a 2pm deadline that is not a
 * usability complaint, it is the mechanism by which a bid is late. So this
 * collects everything and the refusal names all of it.
 */
export async function getBidSubmissionReadinessInTx(
  tx: DatabaseTransaction,
  session: Session,
  bidPackageId: string,
  options: { complianceGate?: ComplianceGate; asOf?: Date } = {},
): Promise<BidSubmissionReadiness> {
  const gate = options.complianceGate ?? complianceDocumentGate;
  const asOf = options.asOf ?? new Date();
  const pkg = await requireBidPackage(tx, bidPackageId);
  const blockers: BidSubmissionBlocker[] = [];

  // --- the estimate, and FR-010's gate over it ---
  if (!pkg.estimateId) {
    blockers.push({
      reason: "no_estimate",
      subject: bidPackageId,
      detail: "No approved estimate is attached to this bid package, so there is no priced scope to submit.",
    });
  } else {
    const [estimateRow] = await tx
      .select({ id: estimate.id, status: estimate.status })
      .from(estimate)
      .where(eq(estimate.id, pkg.estimateId))
      .limit(1);
    if (!estimateRow || estimateRow.status !== "approved") {
      blockers.push({
        reason: "estimate_not_approved",
        subject: pkg.estimateId,
        detail: `The attached estimate is ${estimateRow?.status ?? "missing"} — a bid can only carry an approved estimate.`,
      });
    } else {
      // THE SAME FUNCTION THE PROPOSAL PATH CALLS (FR-010). Not a
      // reimplementation of it, not a subset of it: a bid binds the
      // subcontractor the moment a GC relies on it, so it must not be the
      // weaker gate, and the cheapest way to guarantee "not weaker" is
      // "identical, plus more".
      const readiness = await getProposalReadinessInTx(tx, session, pkg.estimateId);
      for (const blocker of readiness.blockers) {
        blockers.push({
          reason: blocker.reason === "rejected_pending" ? "unreviewed" : blocker.reason,
          subject: blocker.lineId,
          detail:
            blocker.reason === "baseline"
              ? `Estimate line ${blocker.lineId} is still priced from industry-baseline catalog data — a bid submitted on it commits this company to somebody else's number (FR-010).`
              : blocker.reason === "baseline_modifier"
                ? `Estimate line ${blocker.lineId} carries an industry-baseline condition band — the factor that moved this price is not this company's own (FR-010).`
                : `Estimate line ${blocker.lineId} is an AI draft nobody has reviewed.`,
        });
      }
    }
  }

  // --- FR-025/SC-006: unacknowledged addenda ---
  const unacknowledged = await tx
    .select({ id: bidAddendum.id, number: bidAddendum.number, summary: bidAddendum.summary })
    .from(bidAddendum)
    .where(and(eq(bidAddendum.bidPackageId, bidPackageId), isNull(bidAddendum.acknowledgedAt)))
    .orderBy(asc(bidAddendum.number));
  for (const addendum of unacknowledged) {
    blockers.push({
      reason: "unacknowledged_addendum",
      subject: addendum.number,
      detail: `Addendum ${addendum.number} has not been acknowledged (${addendum.summary}).`,
    });
  }

  // --- FR-032/FR-032a: designated-required compliance documents ---
  //
  // WRAPPED, THE WAY THE ASSEMBLY SIDE IS (getBidAssemblyComplianceWarnings-
  // InTx). `complianceDocumentGate` turns its own unreadable store into
  // `available: false`, but the DESIGNATION is read outside it — and an
  // unreadable `company.bid_required_document_kinds` used to leave this
  // function throwing a raw driver error with no `blockers` at all, so the
  // estimator got a Postgres message where the assembly surface would have
  // named it. The direction was always safe (the transaction aborts and
  // nothing is written); what was missing is the second half of the promise,
  // NAMING WHAT COULD NOT BE VERIFIED. Both halves refuse by name now.
  try {
    const requiredKinds = await requiredDocumentKindsFor(tx, pkg.companyId);
    if (requiredKinds.length > 0) {
      const verdict = await gate(tx, pkg.companyId, requiredKinds, asOf);
      if (!verdict.available) {
        blockers.push({
          reason: "compliance_unverifiable",
          subject: requiredKinds.join(", "),
          detail:
            `This company requires ${requiredKinds.map(complianceKindLabel).join(", ")} to submit a bid, and the compliance document store could not be read to check them. ` +
            "Refusing rather than recording a submission that claims a check nobody performed.",
        });
      } else {
        for (const document of verdict.expired) {
          blockers.push({
            reason: "compliance_expired",
            subject: document.kind,
            // The KIND in human words, then the contractor's own name for the
            // document when there is one — a company holds several
            // certificates at once, so "your certificate of insurance expired"
            // is not enough to act on. The raw enum is deliberately not printed
            // (contracts/api.md section 2's error contract); it is on the
            // blocker's `subject` for anything reading the structure.
            detail:
              `The ${document.label}${document.documentLabel ? ` "${document.documentLabel}"` : ""} expired on ` +
              `${document.expiresOn} and is required to submit a bid.`,
          });
        }
        for (const kind of verdict.missing) {
          blockers.push({
            reason: "compliance_missing",
            subject: kind,
            detail: `No ${complianceKindLabel(kind)} is on file, and it is required to submit a bid.`,
          });
        }
      }
    }
  } catch (error) {
    captureError(error, { companyId: pkg.companyId, stage: "bid-submission-compliance" });
    blockers.push({
      reason: "compliance_unverifiable",
      subject: "compliance",
      detail:
        "This company's compliance documents could not be read, so nothing here says whether they are in force. " +
        "Refusing rather than recording a submission that claims a check nobody performed.",
    });
  }

  return { ready: blockers.length === 0, blockers };
}

/** `getBidSubmissionReadinessInTx`, opening its own tenant transaction — what the bid detail page shows before anyone presses Submit. */
export async function getBidSubmissionReadiness(
  session: Session,
  bidPackageId: string,
  options: { complianceGate?: ComplianceGate; asOf?: Date } = {},
  db?: Database,
): Promise<BidSubmissionReadiness> {
  assertCanAssemble(session, "getBidSubmissionReadiness");
  return withCompany(
    session.companyId,
    (tx) => getBidSubmissionReadinessInTx(tx, session, bidPackageId, options),
    db,
  );
}

export interface SubmitBidParams {
  bidPackageId: string;
  /** How the document reached the general contractor. A download is recorded as fully as an email (FR-029d/FR-029e). */
  method: BidDeliveryMethod;
  /** Required for `email`, enforced by CHECK as well as here. */
  recipient?: string | null;
  /** Hash of the exact document that went, so FR-029's permanent record pins WHICH document rather than asserting one. */
  documentHash: string;
  deliveryStatus?: BidDeliveryStatus;
  failureReason?: string | null;
}

export interface SubmitBidOptions {
  /**
   * THE COMPLIANCE SEAM. Defaults to `complianceDocumentGate`, the real
   * reader over `compliance_document` (migration 0056) — so every caller in
   * `src/app` gets a real verdict without passing anything, which is the
   * shape group G1 built the seam for.
   *
   * The parameter remains so a test can place a certificate exactly where it
   * wants one without a database round trip. It is watched: no non-test
   * caller outside this module may pass one (./submit-gate.test.ts), because
   * a permissive gate injected here records a `submitted` row asserting a
   * check nobody performed.
   */
  complianceGate?: ComplianceGate;
  /** The instant the submission is stamped with, and the instant expiry is evaluated against. Injectable so a certificate can be placed a day either side of the line. */
  now?: Date;
}

export interface SubmitBidResult {
  submittedAt: Date;
  bidDeliveryId: string;
}

/**
 * `submitBid` (contracts/api.md section 3) — OWNER/OFFICE ONLY, and the
 * strongest gate in this feature.
 *
 * ORDER MATTERS AND IS DELIBERATE. The role check runs FIRST, outside the
 * transaction: an estimator who may not submit does not get told which of the
 * company's compliance documents have lapsed as a consolation prize. Then,
 * inside ONE transaction holding the package row lock: the status check, the
 * full blocker sweep, the guarded UPDATE, the `bid_delivery` row and the
 * audit row. The readiness sweep runs in the SAME transaction as the write it
 * guards (the shape `createProposal` uses for its FR-008 gate), so an
 * addendum recorded a millisecond after the check cannot slip past it.
 *
 * WHAT IT REFUSES ON, all named in one message:
 *   - any unacknowledged addendum, by number (FR-025, SC-006);
 *   - any baseline-labelled price or condition on the attached estimate
 *     (FR-010) — the identical check the proposal path makes;
 *   - any designated-required compliance document that has expired or is
 *     missing (FR-032/FR-032a), read from `compliance_document` by
 *     `complianceDocumentGate`, and — if that store cannot be read at all —
 *     the fact that the check could not be performed.
 */
export async function submitBid(
  session: Session,
  params: SubmitBidParams,
  db?: Database,
  options: SubmitBidOptions = {},
): Promise<SubmitBidResult> {
  assertCanSubmit(session, "submitBid");
  assertDeliveryInput("submitBid", params);
  const now = options.now ?? new Date();

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      if (pkg.status !== "priced") {
        throw new BidDomainError(
          pkg.submittedAt
            ? `Bid package ${params.bidPackageId} was already submitted on ${pkg.submittedAt.toISOString()} — it cannot be submitted again.`
            : `Bid package ${params.bidPackageId} is ${pkg.status} — only a priced package can be submitted.`,
          "wrong_status",
        );
      }

      const readiness = await getBidSubmissionReadinessInTx(tx, session, params.bidPackageId, {
        complianceGate: options.complianceGate,
        asOf: now,
      });
      if (!readiness.ready) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} cannot be submitted:\n` +
            readiness.blockers.map((blocker) => `  - ${blocker.detail}`).join("\n"),
          "not_ready",
          readiness.blockers,
        );
      }

      const moved = await transitionBidPackageInTx(tx, params.bidPackageId, ["priced"], {
        status: "submitted",
        submittedAt: now,
        submittedBy: session.userId,
      });
      if (!moved) {
        const [current] = await tx
          .select({ status: bidPackage.status })
          .from(bidPackage)
          .where(eq(bidPackage.id, params.bidPackageId))
          .limit(1);
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${current?.status ?? "resolved"} — it cannot be submitted again.`,
          "wrong_status",
        );
      }

      const [delivery] = await tx
        .insert(bidDelivery)
        .values({
          companyId: session.companyId,
          bidPackageId: params.bidPackageId,
          method: params.method,
          recipient: params.recipient ?? null,
          sentAt: now,
          documentHash: params.documentHash.trim(),
          deliveryStatus: params.deliveryStatus ?? (params.method === "email" ? "sent" : "recorded"),
          failureReason: params.failureReason ?? null,
          sentBy: session.userId,
        })
        .returning({ id: bidDelivery.id });

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "submitted",
        actorUserId: session.userId,
        previousValue: { status: pkg.status },
        newValue: {
          status: "submitted",
          submittedAt: now.toISOString(),
          submittedBy: session.userId,
          method: params.method,
          documentHash: params.documentHash.trim(),
        },
      });

      return { submittedAt: now, bidDeliveryId: delivery!.id };
    },
    db,
  );
}

/**
 * A RE-DELIVERY IS THE SAME DOCUMENT, OR IT IS NOT A RE-DELIVERY.
 * `document_hash` exists so that "which document went" is checkable rather
 * than asserted; accepting a different hash would let a second, unreviewed
 * document go out under the submitted bid's record with nothing linking the
 * two (G1 review, L5). There is no revised-bid path yet (FR-028a's third
 * clause, tasks.md T069a), so a differing hash today is either a bug or a
 * silent substitution — and when the revision path arrives, THIS is the
 * refusal that sends it there.
 *
 * ONE FUNCTION FOR BOTH WRITERS of a further `bid_delivery` row (the
 * human-initiated re-delivery and the email job's system outcome), for the
 * reason this module already states twice: two implementations that agree
 * today are two implementations that will disagree eventually.
 */
async function assertSameSubmittedDocumentInTx(
  tx: DatabaseTransaction,
  bidPackageId: string,
  documentHash: string,
): Promise<void> {
  const [first] = await tx
    .select({ documentHash: bidDelivery.documentHash })
    .from(bidDelivery)
    .where(eq(bidDelivery.bidPackageId, bidPackageId))
    .orderBy(asc(bidDelivery.sentAt), asc(bidDelivery.id))
    .limit(1);
  if (first && first.documentHash !== documentHash) {
    throw new BidDomainError(
      `Bid package ${bidPackageId} was submitted as document ${first.documentHash} and this delivery claims ${documentHash} — a re-delivery sends the document that was submitted, not a different one.`,
      "invalid_input",
    );
  }
}

/**
 * A FURTHER delivery of an already-submitted bid: a re-download for the
 * sub's own file, a second email because the first bounced (FR-029d/FR-029e).
 *
 * Append-only at the database (migration 0051's trigger): a delivery that
 * later fails is a NEW row, never an edit of the one that said it left. A
 * record that can be rewritten cannot tell "believed sent" from "actually
 * received", which is the exact pair FR-029e says must stay distinguishable.
 *
 * THE ROLE DEPENDS ON THE METHOD, because the two methods are different acts
 * (G1 review, concern 3's ruling). A `download` hands the subcontractor the
 * document THEY assembled, so they can attach it to their own reply or upload
 * it to the general contractor's portal — FR-029d exists for exactly that,
 * the number is already in the GC's hands, and `document_hash` pins that it is
 * the same document (a differing one is refused below). Refusing the estimator
 * the document they built is refusing them their job with no offsetting risk.
 *
 * An `email` is different in kind, because `recipient` is a free-text
 * parameter: it is a fresh disclosure of the company's pricing to a party the
 * owner did not choose. That is the same class of decision as submitting, and
 * FR-029g's reasoning — the act that puts the company's number in front of
 * someone — covers it exactly. So: `download` to the assembly roles, `email`
 * to owner/office. FR-029g restricts an estimator from two things and is
 * silent here, so this is a decision recorded rather than one inherited.
 */
export async function recordBidDelivery(
  session: Session,
  params: SubmitBidParams,
  db?: Database,
  options: { now?: Date } = {},
): Promise<{ bidDeliveryId: string }> {
  // Input first, because the METHOD decides which role gate applies and an
  // unrecognised method has no gate to route to. It validates the caller's own
  // parameters and discloses nothing about the company.
  assertDeliveryInput("recordBidDelivery", params);
  if (params.method === "email") {
    assertCanSubmit(session, "recordBidDelivery");
  } else {
    assertCanAssemble(session, "recordBidDelivery");
  }
  const now = options.now ?? new Date();

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId);
      if (!SUBMITTED_OR_LATER.includes(pkg.status)) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${pkg.status} — a delivery records the bid going to the general contractor, and this one has not been submitted.`,
          "wrong_status",
        );
      }

      const documentHash = params.documentHash.trim();
      await assertSameSubmittedDocumentInTx(tx, params.bidPackageId, documentHash);

      const [delivery] = await tx
        .insert(bidDelivery)
        .values({
          companyId: session.companyId,
          bidPackageId: params.bidPackageId,
          method: params.method,
          recipient: params.recipient ?? null,
          sentAt: now,
          documentHash,
          deliveryStatus: params.deliveryStatus ?? (params.method === "email" ? "sent" : "recorded"),
          failureReason: params.failureReason ?? null,
          sentBy: session.userId,
        })
        .returning({ id: bidDelivery.id });

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_delivery",
        entityId: delivery!.id,
        action: "recorded",
        actorUserId: session.userId,
        newValue: {
          bidPackageId: params.bidPackageId,
          method: params.method,
          recipient: params.recipient ?? null,
          deliveryStatus: params.deliveryStatus ?? (params.method === "email" ? "sent" : "recorded"),
        },
      });

      return { bidDeliveryId: delivery!.id };
    },
    db,
  );
}

export interface SystemBidDeliveryOutcomeParams {
  bidPackageId: string;
  /** Who the provider was asked to deliver to — copied off the attempt row the job is reporting on. */
  recipient: string;
  documentHash: string;
  /** What actually happened at the provider: it accepted the message, or it did not. */
  deliveryStatus: "sent" | "failed";
  failureReason?: string | null;
  /** The provider's own message id. `bid_delivery_package_provider_ref_unique` dedupes a replayed outcome on it. */
  providerRef?: string | null;
}

export type SystemBidDeliveryOutcomeResult =
  | { status: "recorded"; bidDeliveryId: string }
  | { status: "duplicate" };

/**
 * THE EMAIL JOB'S WRITER (T074) — the provider's outcome, recorded by the
 * system rather than by a person, which is why it takes a `companyId` and no
 * session: there is no role to check because no person acted, and the audit
 * row says `system` for the same reason the deadline sweep's does.
 *
 * `bid_delivery` is append-only, so an outcome is a NEW row beside the
 * attempt row the human wrote, never an edit of it: the attempt row keeps
 * saying what was believed when the email was sent, and this row says what
 * the provider actually did — the exact pair FR-029e requires to stay
 * distinguishable. A replayed outcome carrying a `providerRef` this package
 * has already recorded is answered `duplicate` and writes nothing, which is
 * what migration 0052's partial unique index exists for.
 */
export async function recordSystemBidDeliveryOutcome(
  companyId: string,
  params: SystemBidDeliveryOutcomeParams,
  db?: Database,
  options: { now?: Date } = {},
): Promise<SystemBidDeliveryOutcomeResult> {
  const now = options.now ?? new Date();
  assertDeliveryInput("recordSystemBidDeliveryOutcome", {
    bidPackageId: params.bidPackageId,
    method: "email",
    recipient: params.recipient,
    documentHash: params.documentHash,
    deliveryStatus: params.deliveryStatus,
    failureReason: params.failureReason,
  });
  if (!(["sent", "failed"] as const).includes(params.deliveryStatus)) {
    throw new BidDomainError(
      `recordSystemBidDeliveryOutcome: a provider outcome is "sent" or "failed" (received "${params.deliveryStatus}").`,
      "invalid_input",
    );
  }
  // `bid_delivery_failure_reason_check` says the same at the database; saying
  // it here turns "23514" into a sentence.
  if ((params.deliveryStatus === "failed") !== (params.failureReason != null && params.failureReason.trim() !== "")) {
    throw new BidDomainError(
      "recordSystemBidDeliveryOutcome: a failed outcome names its reason, and a successful one carries none — an unexplained failure is the state FR-029e exists to prevent.",
      "invalid_input",
    );
  }

  return withCompany(
    companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId);
      if (!SUBMITTED_OR_LATER.includes(pkg.status)) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${pkg.status} — a delivery outcome reports on a bid that went to the general contractor, and this one has not been submitted.`,
          "wrong_status",
        );
      }
      const documentHash = params.documentHash.trim();
      await assertSameSubmittedDocumentInTx(tx, params.bidPackageId, documentHash);

      let delivery;
      try {
        [delivery] = await tx
          .insert(bidDelivery)
          .values({
            companyId,
            bidPackageId: params.bidPackageId,
            method: "email",
            recipient: params.recipient,
            sentAt: now,
            documentHash,
            deliveryStatus: params.deliveryStatus,
            failureReason: params.deliveryStatus === "failed" ? params.failureReason!.trim() : null,
            sentBy: null,
            providerRef: params.providerRef ?? null,
          })
          .returning({ id: bidDelivery.id });
      } catch (error) {
        if (isUniqueViolation(error, "bid_delivery_package_provider_ref_unique")) {
          return { status: "duplicate" as const };
        }
        throw error;
      }

      await writeAudit(tx, {
        companyId,
        entityType: "bid_delivery",
        entityId: delivery!.id,
        action: "recorded",
        actor: "system",
        newValue: {
          bidPackageId: params.bidPackageId,
          method: "email",
          recipient: params.recipient,
          deliveryStatus: params.deliveryStatus,
          failureReason: params.deliveryStatus === "failed" ? params.failureReason!.trim() : null,
          providerRef: params.providerRef ?? null,
        },
      });

      return { status: "recorded" as const, bidDeliveryId: delivery!.id };
    },
    db,
  );
}

// --- outcome and subcontract (T067b) ----------------------------------------------

export interface RecordOutcomeParams {
  bidPackageId: string;
  outcome: BidOutcome;
  /** Only meaningful for `awarded`; the CHECK on `bid_package` refuses it anywhere else whoever writes it. */
  subcontractValueCents?: number | null;
  /** ISO date (`YYYY-MM-DD`) from the executed subcontract. */
  subcontractExecutedOn?: string | null;
}

/**
 * `recordOutcome` (contracts/api.md section 3) — `awarded` | `lost` |
 * `no_decision`, owner/office, from `submitted` only.
 *
 * The outcome is written to BOTH `status` and `outcome`, which data-model.md
 * names separately; `bid_package_outcome_check` is what keeps the two from
 * ever disagreeing, so nothing here has to be careful about it.
 */
export async function recordOutcome(
  session: Session,
  params: RecordOutcomeParams,
  db?: Database,
  options: { now?: Date } = {},
): Promise<void> {
  assertCanSubmit(session, "recordOutcome");
  if (!BID_OUTCOMES.includes(params.outcome)) {
    throw new BidDomainError(`Unknown bid outcome "${params.outcome}".`, "invalid_input");
  }
  if (
    params.outcome !== "awarded" &&
    (params.subcontractValueCents != null || params.subcontractExecutedOn != null)
  ) {
    throw new BidDomainError(
      `A subcontract can only be recorded against an awarded bid, and this one is being recorded as ${params.outcome}.`,
      "invalid_input",
    );
  }
  // The same validator `recordSubcontract` uses, on the same two columns.
  assertSubcontractFields("recordOutcome", params.subcontractValueCents, params.subcontractExecutedOn);
  const now = options.now ?? new Date();

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      const moved = await transitionBidPackageInTx(tx, params.bidPackageId, ["submitted"], {
        status: params.outcome,
        outcome: params.outcome,
        outcomeRecordedAt: now,
        ...(params.subcontractValueCents != null ? { subcontractValueCents: params.subcontractValueCents } : {}),
        ...(params.subcontractExecutedOn != null ? { subcontractExecutedOn: params.subcontractExecutedOn } : {}),
      });
      if (!moved) {
        throw new BidDomainError(
          pkg.outcome
            ? `Bid package ${params.bidPackageId} was already recorded as ${pkg.outcome} on ${pkg.outcomeRecordedAt?.toISOString()}.`
            : `Bid package ${params.bidPackageId} is ${pkg.status} — an outcome can only be recorded against a submitted bid.`,
          "wrong_status",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "outcome_recorded",
        actorUserId: session.userId,
        previousValue: { status: pkg.status, outcome: pkg.outcome },
        newValue: {
          status: params.outcome,
          outcome: params.outcome,
          outcomeRecordedAt: now.toISOString(),
          subcontractValueCents: params.subcontractValueCents ?? null,
          subcontractExecutedOn: params.subcontractExecutedOn ?? null,
        },
      });
    },
    db,
  );
}

export interface RecordSubcontractParams {
  bidPackageId: string;
  /** Cents, from the document the general contractor sent. `bigint` on the column: a commercial subcontract passes int4's $21.4m ceiling. */
  valueCents: number;
  /** ISO date (`YYYY-MM-DD`) the subcontract was executed. */
  executedOn: string;
}

/**
 * `recordSubcontract` (T067b, FR-029b) — RECORDED, AND NEVER GENERATED.
 *
 * The general contractor writes the subcontract. This product transcribes its
 * value and its execution date against the bid that won, and does not draft,
 * template, redline or send one: constitution V puts contract documents with
 * the commodities, and the legal guardrails put drafting one squarely in
 * unauthorized practice of law. What lives here is a number and a date a
 * human read off a signed document.
 *
 * Only against an `awarded` package, enforced by the UPDATE's own predicate
 * as well as by `bid_package_subcontract_check`. A save that changes neither
 * field writes nothing (src/lib/patch.ts).
 */
export async function recordSubcontract(
  session: Session,
  params: RecordSubcontractParams,
  db?: Database,
): Promise<void> {
  assertCanSubmit(session, "recordSubcontract");
  if (params.valueCents == null || params.executedOn == null) {
    throw new BidDomainError(
      "recordSubcontract: a subcontract is recorded as a value AND an execution date, both read off the document the general contractor sent.",
      "invalid_input",
    );
  }
  assertSubcontractFields("recordSubcontract", params.valueCents, params.executedOn);

  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, params.bidPackageId, { forUpdate: true });
      if (pkg.status !== "awarded") {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is ${pkg.status} — a subcontract is recorded against a bid that was awarded.`,
          "wrong_status",
        );
      }
      const valueChanged = isChanged(pkg.subcontractValueCents, params.valueCents);
      const dateChanged = isChanged(pkg.subcontractExecutedOn, params.executedOn);
      if (!valueChanged && !dateChanged) {
        return;
      }

      const moved = await transitionBidPackageInTx(tx, params.bidPackageId, ["awarded"], {
        subcontractValueCents: params.valueCents,
        subcontractExecutedOn: params.executedOn,
      });
      if (!moved) {
        throw new BidDomainError(
          `Bid package ${params.bidPackageId} is no longer awarded — a subcontract is recorded against a bid that was.`,
          "wrong_status",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "bid_package",
        entityId: params.bidPackageId,
        action: "subcontract_recorded",
        actorUserId: session.userId,
        previousValue: {
          subcontractValueCents: pkg.subcontractValueCents,
          subcontractExecutedOn: pkg.subcontractExecutedOn,
        },
        newValue: { subcontractValueCents: params.valueCents, subcontractExecutedOn: params.executedOn },
      });
    },
    db,
  );
}

// --- reads ------------------------------------------------------------------------

/**
 * ASSEMBLY WARNS; SUBMISSION REFUSES (T098, FR-032, US4 acceptance scenario
 * 2: "Given an expired compliance document, When the sub assembles a bid
 * package, Then the package warns that a required document has lapsed").
 *
 * THE ASYMMETRY IS THE FEATURE, not an inconsistency to be tidied away. The
 * same facts reach the estimator twice: here, on the page where the package
 * is being put together and there is still a week to call the agent; and
 * again at `submitBid`, where they stop it. A product that only refused would
 * tell a subcontractor about a lapsed certificate at 1:58pm on the day of a
 * 2pm deadline, which is the same as not telling them. A product that only
 * warned would let the bid go out anyway.
 *
 * The reasons are deliberately the same vocabulary as
 * `BidSubmissionBlockerReason`'s three compliance arms, because they are the
 * same three facts. What differs is the sentence: a warning says what to do
 * about it, a refusal says what it is stopping.
 */
export type BidAssemblyWarningReason = Extract<
  BidSubmissionBlockerReason,
  "compliance_expired" | "compliance_missing" | "compliance_unverifiable"
>;

export interface BidAssemblyWarning {
  reason: BidAssemblyWarningReason;
  /** The document kind, or the designated set when the store could not be read. */
  subject: string;
  /** A sentence naming what has lapsed and what to do about it. */
  detail: string;
}

export interface BidPackageDetail {
  package: BidPackage;
  estimate: typeof estimate.$inferSelect | null;
  scope: Record<ScopeStatementKind, ScopeStatement[]>;
  addenda: (typeof bidAddendum.$inferSelect)[];
  deliveries: (typeof bidDelivery.$inferSelect)[];
  submittedByName: string | null;
  /** FR-032's assembly-time half. Empty when every designated-required document is on file and in force — and empty for a company that has designated none. */
  complianceWarnings: BidAssemblyWarning[];
}

/**
 * The compliance facts, worded as warnings (T098).
 *
 * NEVER THROWS. Assembly is a read of a page; a compliance store that cannot
 * be read must not blank the bid package a contractor is trying to finish.
 * The failure surfaces as a warning that says the check could not be made —
 * which is the same tri-state the submit gate refuses on, carried to a
 * surface where refusing would be the wrong response.
 */
export async function getBidAssemblyComplianceWarningsInTx(
  tx: DatabaseTransaction,
  companyId: string,
  options: { complianceGate?: ComplianceGate; asOf?: Date } = {},
): Promise<BidAssemblyWarning[]> {
  const gate = options.complianceGate ?? complianceDocumentGate;
  const asOf = options.asOf ?? new Date();
  try {
    const requiredKinds = await requiredDocumentKindsFor(tx, companyId);
    if (requiredKinds.length === 0) return [];

    const verdict = await gate(tx, companyId, requiredKinds, asOf);
    if (!verdict.available) {
      return [
        {
          reason: "compliance_unverifiable",
          subject: requiredKinds.join(", "),
          detail:
            `This company requires ${requiredKinds.map(complianceKindLabel).join(", ")} to submit a bid, and the compliance ` +
            "document store could not be read to check them. Submission will refuse until it can.",
        },
      ];
    }

    const warnings: BidAssemblyWarning[] = [];
    for (const document of verdict.expired) {
      warnings.push({
        reason: "compliance_expired",
        subject: document.kind,
        detail:
          `The ${document.label}${document.documentLabel ? ` "${document.documentLabel}"` : ""} lapsed on ` +
          `${document.expiresOn}. File the renewal in Settings -> Compliance before this bid is submitted.`,
      });
    }
    for (const kind of verdict.missing) {
      warnings.push({
        reason: "compliance_missing",
        subject: kind,
        detail: `No ${complianceKindLabel(kind)} is on file, and this company requires one to submit a bid. File it in Settings -> Compliance.`,
      });
    }
    return warnings;
  } catch (error) {
    captureError(error, { companyId, stage: "bid-assembly-compliance-warnings" });
    return [
      {
        reason: "compliance_unverifiable",
        subject: "compliance",
        detail:
          "This company's compliance documents could not be read, so nothing here says whether they are in force. " +
          "Submission will refuse until they can be checked.",
      },
    ];
  }
}

/** Everything the bid detail page (T071) and the document renderer (T069) need, in one tenant transaction so it is a consistent snapshot. */
export async function getBidPackageDetail(
  session: Session,
  bidPackageId: string,
  db?: Database,
  options: { complianceGate?: ComplianceGate; asOf?: Date } = {},
): Promise<BidPackageDetail> {
  assertCanAssemble(session, "getBidPackageDetail");
  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, bidPackageId);
      const [estimateRow] = pkg.estimateId
        ? await tx.select().from(estimate).where(eq(estimate.id, pkg.estimateId)).limit(1)
        : [];
      const scopeRows = await tx
        .select()
        .from(scopeStatement)
        .where(eq(scopeStatement.bidPackageId, bidPackageId))
        .orderBy(asc(scopeStatement.kind), asc(scopeStatement.position));
      const scope = Object.fromEntries(SCOPE_STATEMENT_KINDS.map((kind) => [kind, [] as ScopeStatement[]])) as Record<
        ScopeStatementKind,
        ScopeStatement[]
      >;
      for (const row of scopeRows) scope[row.kind].push(row);

      const addenda = await tx
        .select()
        .from(bidAddendum)
        .where(eq(bidAddendum.bidPackageId, bidPackageId))
        .orderBy(asc(bidAddendum.issuedOn), asc(bidAddendum.receivedAt), asc(bidAddendum.number), asc(bidAddendum.id));
      const deliveries = await tx
        .select()
        .from(bidDelivery)
        .where(eq(bidDelivery.bidPackageId, bidPackageId))
        // `sent_at` is caller-supplied (`submitBid` passes `options.now`), so
        // two attempts can share an instant and "the latest delivery" would be
        // whatever the heap returned. T074's job and T071's history both read
        // back the newest row (G1 review, L3).
        .orderBy(desc(bidDelivery.sentAt), desc(bidDelivery.id));

      let submittedByName: string | null = null;
      if (pkg.submittedBy) {
        const [user] = await tx
          .select({ name: appUser.name })
          .from(appUser)
          .where(eq(appUser.id, pkg.submittedBy))
          .limit(1);
        submittedByName = user?.name ?? null;
      }

      const complianceWarnings = await getBidAssemblyComplianceWarningsInTx(tx, pkg.companyId, options);

      return { package: pkg, estimate: estimateRow ?? null, scope, addenda, deliveries, submittedByName, complianceWarnings };
    },
    db,
  );
}

/** The company's bid packages, soonest deadline first — the list page's query (T070). */
export async function listBidPackages(session: Session, db?: Database): Promise<BidPackage[]> {
  assertCanAssemble(session, "listBidPackages");
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(bidPackage).orderBy(asc(bidPackage.dueAt), asc(bidPackage.id)),
    db,
  );
}

export {
  DEFAULT_BID_REQUIRED_DOCUMENT_KINDS,
  complianceDay,
  complianceDocumentGate,
  complianceKindLabel,
  requiredDocumentKindsFor,
  type ComplianceGate,
  type ComplianceVerdict,
  type ExpiredComplianceDocument,
} from "./compliance";
export { BID_DELIVERY_METHODS, BID_DELIVERY_STATUSES, BID_OUTCOMES, SCOPE_STATEMENT_KINDS };
