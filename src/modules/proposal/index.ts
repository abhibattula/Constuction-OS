// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, ne, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { estimate, estimateLine, type EstimateLineType } from "@/db/schema/estimate";
import {
  proposal,
  proposalEvent,
  proposalOption,
  PROPOSAL_OPTION_TIERS,
  type ProposalEventType,
  type ProposalOptionTier,
  type ProposalStatus,
} from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { isAccessible, requireEstimate } from "@/modules/estimate";
import { getProposalReadinessInTx, type ProposalBlocker } from "@/modules/estimate/dispositions";
import {
  computeEstimateTotals,
  lineAmountsFromRow,
  LINE_TYPE_GROUP,
  pricingContextFromEstimate,
  type LineTypeGroup,
} from "@/modules/estimate/totals";
import { scopedToAssignments, type Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { CONTRACTED_PROPOSAL_STATUSES, contractedStatusPhrase, findContractedProposal } from "./versions";

/**
 * Proposal domain module (T042, group-I-brief.md binding decision 2):
 * `createProposal` (FR-008 + UPL gate), `updateProposalOptions` (the
 * builder's "Save" action, still-draft only), and the read/access helpers
 * `render.ts`/`send.ts`/the builder & list pages consume. `approveAndSend`
 * (the FR-016 human gate) lives in `send.ts`; document assembly lives in
 * `render.ts` — both import `requireProposalWithEstimate`/
 * `ProposalDomainError` from here so every entry point shares the SAME
 * access rule this module enforces.
 */
export class ProposalDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "estimate_not_approved"
      | "not_ready"
      | "terms_not_configured"
      | "invalid_options"
      | "invalid_payment_schedule"
      | "not_draft"
      | "already_sent"
      | "concurrent_creation"
      | "already_contracted",
    readonly blockers?: ProposalBlocker[],
  ) {
    super(message);
    this.name = "ProposalDomainError";
  }
}

/** 32 bytes of crypto-random entropy, base64url-encoded (data-model.md: "share_token (unguessable, unique)") — the public share page's ONLY access control (no session exists there; see share.ts). */
export function generateShareToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Name of the partial unique index (src/db/schema/proposal.ts) that makes "at most one live proposal per estimate" a DATABASE guarantee, not just application-level supersede logic. */
const LIVE_PROPOSAL_UNIQUE_INDEX = "proposal_estimate_id_live_unique";

/**
 * True when `error` is a Postgres unique-violation (SQLSTATE 23505) against
 * `LIVE_PROPOSAL_UNIQUE_INDEX` specifically — the signature of a genuine
 * concurrent `createProposal` race (code review fix round 1, Finding 2):
 * two transactions both read "no existing live proposal for this estimate"
 * before either committed, and the SECOND one to insert loses to the
 * partial unique index. Checks both the raw driver error shape (pglite:
 * `error.code`) and a possible `cause` wrapper (postgres-js/drizzle
 * sometimes wraps the driver error) — whichever the running driver uses.
 * When a `constraint` name IS exposed, it must match exactly, so an
 * unrelated unique violation (e.g. the astronomically unlikely
 * `share_token` collision) is never mishandled as this race.
 */
function isLiveProposalUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const direct = error as { code?: unknown; constraint?: unknown };
  const cause = error.cause instanceof Error ? (error.cause as { code?: unknown; constraint?: unknown }) : undefined;

  const isUniqueViolation = direct.code === "23505" || cause?.code === "23505";
  if (!isUniqueViolation) return false;

  const constraint = direct.constraint ?? cause?.constraint;
  if (typeof constraint === "string") {
    return constraint === LIVE_PROPOSAL_UNIQUE_INDEX;
  }
  // Constraint name not exposed by this driver — fall back to the
  // SQLSTATE-only signal (still specific: 23505 is unique-violation, not a
  // generic error class).
  return true;
}

// --- Access -----------------------------------------------------------------------

export interface ProposalWithEstimate {
  proposal: typeof proposal.$inferSelect;
  estimate: typeof estimate.$inferSelect;
}

/**
 * The single access gate every per-id proposal lookup routes through
 * (mirrors src/modules/estimate/index.ts's `requireEstimate`): a proposal is
 * visible/actionable exactly when its underlying ESTIMATE is
 * (`isAccessible` — owner_office sees all; sales sees only estimates they
 * created). A sales user supplying another user's proposal id gets the same
 * "not found" a genuinely missing id would — deliberately indistinguishable.
 */
export async function requireProposalWithEstimate(
  tx: DatabaseTransaction,
  session: Session,
  proposalId: string,
): Promise<ProposalWithEstimate> {
  const [row] = await tx
    .select({ proposal, estimate })
    .from(proposal)
    .innerJoin(estimate, eq(estimate.id, proposal.estimateId))
    .where(eq(proposal.id, proposalId))
    .limit(1);
  if (!row || !isAccessible(session, row.estimate)) {
    throw new ProposalDomainError(`Proposal ${proposalId} not found`, "not_found");
  }
  return row;
}

// --- Option input validation --------------------------------------------------------

const proposalOptionInputSchema = z.object({
  tier: z.enum(PROPOSAL_OPTION_TIERS),
  title: z.string().trim().min(1),
  description: z.string().trim().nullish(),
  includedLineIds: z.array(z.string().uuid()).min(1, "each option needs at least one line"),
  upgradeLineIds: z.array(z.string().uuid()).default([]),
});
export type ProposalOptionInput = z.input<typeof proposalOptionInputSchema>;

/** Payment schedule row (builder UI's "label + percent-or-amount" editor). Exactly one of `percentBps`/`amountCents` per row — never both, never neither. */
const paymentScheduleRowSchema = z
  .object({
    label: z.string().trim().min(1),
    percentBps: z.number().int().min(1).max(10_000).optional(),
    amountCents: z.number().int().min(1).optional(),
  })
  .refine((row) => (row.percentBps != null) !== (row.amountCents != null), {
    message: "each payment schedule row needs exactly one of percentBps or amountCents",
  });
export type PaymentScheduleRow = z.infer<typeof paymentScheduleRowSchema>;

export interface CreateProposalParams {
  options: ProposalOptionInput[];
  paymentSchedule: PaymentScheduleRow[];
}

/**
 * WHAT A PROPOSAL TIER MAY CONTAIN: THE BASE BID, AND NOTHING ELSE.
 *
 * A tier is ONE fixed price on a document a homeowner signs, and its total is
 * `computeEstimateTotals(...).totalCents` over the lines it contains — which
 * after the line-type partition is the BASE group's subtotal plus its tax
 * (contracts/api.md §1 steps 12-21). The other four line types are priced,
 * deliberately, into totals of their own that are "REPORTED, NEVER ADDED":
 * `Σ linePriceCents` reconciles WITHIN each group and never across them
 * (§1's out-of-base ruling, 2026-08-17).
 *
 * So an option built over an `alternate` carried that line into
 * `included_line_ids` — onto the signed document's scope list, where
 * `render.ts` prints it with no price of its own — and charged NOTHING for
 * it. One tier, two lines, $1,000 + $500 in the builder's matrix and $1,000
 * on the contract. That is the state this refusal exists to make impossible:
 * every line a tier contains is one the tier's own pricing charges for, or
 * it is refused, by name.
 *
 * WHAT THIS REFUSAL DOES NOT ESTABLISH, said here because the sentence that
 * used to stand in its place claimed it and the code never honoured it. It
 * said "a tier's total is the sum of the PRICES of the lines it contains".
 * That is true under `line_markup`, where a line's price is its own
 * `customerPriceCents` and a subset sum is a subset sum. It is FALSE under
 * `cost_plus` for a tier holding a proper subset of the base bid — which is
 * what Good/Better/Best is — because overhead is not proportional to line
 * cost: `per_labor_hour` charges a group's OWN hours (totals.ts step 15), so
 * a tier taking half the scope does not take half the overhead. On this
 * project's own cost-plus fixture a Good tier over one line charges
 * $4,691.04 while the whole estimate's allocation prices that line at
 * $4,123.58. Both figures are right; they answer different questions.
 *
 * A LINE HAS NO SINGLE PRICE UNDER `cost_plus`. Its share of a bid depends
 * on which lines the bid contains, and a line can be in all three tiers at
 * once — so there is no "price of this line" to print in the builder's
 * matrix, and `getProposalBuilderData` does not print one (see
 * `ProposalBuilderData.lineFigure`, which prints the line's COST there
 * instead and says so on the page). `priceOptions` stays the pricing
 * authority: a tier is a bid for its own scope and carries the overhead the
 * labour in it actually earns.
 *
 * REFUSED RATHER THAN PRICED, deliberately. Pricing them would mean adding
 * across groups, which the ruling forbids in the same sentence that says why
 * — a unit price bills at actual against the GC's own measured quantity, so
 * its extended figure "is not money anyone owes" and cannot be part of a
 * fixed price. And the residential document already has the idiom for an add
 * a customer may take: another TIER, or an upgrade line. `alternate`,
 * `optional` and `unit_price` are the commercial bid form's presentation of
 * the same idea (FR-016, T069), and a `note` is a sentence. None of the four
 * belongs in a homeowner's signable price.
 *
 * UPGRADE LINES TOO, for one rule rather than two. An upgrade prints on the
 * share page under "Available upgrades" with no price anywhere, so an
 * `optional` line offered there would be a second unpriced offer of the same
 * unpriced thing, told apart by nothing.
 */
const OPTION_REFUSAL_BY_GROUP: Record<Exclude<LineTypeGroup, "base">, string> = {
  alternate: "an alternate — an add or a deduct the customer may take, priced outside the base bid",
  optional: "an optional item — offered, not sold, and priced outside the base bid",
  unit_price: "a unit-price line — a rate that bills at actual against measured quantity, not a fixed amount",
  unpriced: "a note — a sentence on the bid, carrying no cost, no price and no tax",
};

/**
 * Whether a proposal tier may contain a line of this type — the base bid
 * (`standard`, `allowance`) and nothing else, per the docstring above.
 * Exported because the "Create proposal" button seeds its starter option from
 * the estimate's own lines and must seed the same set the builder offers.
 */
export function eligibleForProposalOption(lineType: EstimateLineType): boolean {
  return LINE_TYPE_GROUP[lineType] === "base";
}

/** The refusal a line earns for being in a proposal option, or `null` if it belongs in one. */
function optionLineRefusal(line: { position: number; description: string; lineType: EstimateLineType }): string | null {
  const group = LINE_TYPE_GROUP[line.lineType];
  if (group === "base") return null;
  return (
    `Line ${line.position} "${line.description}" is ${OPTION_REFUSAL_BY_GROUP[group]}, so it cannot be part of a ` +
    `proposal option: a tier is one fixed price, and its total is the sum of the lines it contains. Leave it off ` +
    `the proposal, or change its type to standard.`
  );
}

/**
 * The one lookup-and-check every option line id goes through: it belongs to
 * this estimate (never a cross-estimate/cross-tenant id, never a rejected
 * one) and its type is one a tier may contain. Both refusals name what is
 * wrong, per §2's error contract.
 *
 * ONE FUNCTION because `validateOptionLines` and `priceOptions`' independent
 * re-check must not be able to drift apart — the re-check used to cover only
 * `includedLineIds` and to reach for `lineById.get(id)!`, which turned a
 * foreign id into a `TypeError` rather than the named refusal its docstring
 * promised (review L-3). Two call sites, one rule.
 */
function requireOptionLine(
  lineId: string,
  lineById: Map<string, typeof estimateLine.$inferSelect>,
): typeof estimateLine.$inferSelect {
  const line = lineById.get(lineId);
  if (!line) {
    throw new ProposalDomainError(
      `Line ${lineId} does not belong to this estimate (or is rejected) and cannot be part of a proposal option.`,
      "invalid_options",
    );
  }
  const refusal = optionLineRefusal(line);
  if (refusal) {
    throw new ProposalDomainError(refusal, "invalid_options");
  }
  return line;
}

/**
 * Validates a parsed, non-empty option list: unique tiers (from
 * `PROPOSAL_OPTION_TIERS`), every referenced line id belongs to `lineById`
 * (the estimate's own non-rejected lines) — never a cross-estimate/
 * cross-tenant id — and every referenced line is one a tier may contain (see
 * `optionLineRefusal` above). Throws `ProposalDomainError("invalid_options")`
 * on any violation.
 */
function validateOptionLines(
  options: z.infer<typeof proposalOptionInputSchema>[],
  lineById: Map<string, typeof estimateLine.$inferSelect>,
): void {
  if (options.length === 0) {
    throw new ProposalDomainError("At least one option (Good/Better/Best) is required.", "invalid_options");
  }
  const seenTiers = new Set<ProposalOptionTier>();
  for (const option of options) {
    if (seenTiers.has(option.tier)) {
      throw new ProposalDomainError(`Tier "${option.tier}" is used by more than one option.`, "invalid_options");
    }
    seenTiers.add(option.tier);
    for (const lineId of [...option.includedLineIds, ...option.upgradeLineIds]) {
      requireOptionLine(lineId, lineById);
    }
  }
}

/**
 * Payment schedule total rule (group-I-brief.md: "must total 100% / contract
 * total — validated"). A schedule is either ALL percent rows (summing to
 * exactly 10000 bps = 100%, the common case — a fixed split works regardless
 * of which tier the homeowner eventually picks) or ALL amount rows (summing
 * to exactly `referenceTotalCents` — deliberately the FIRST priced option's
 * total, conventionally "Good"/the base tier, since dollar amounts can't
 * simultaneously match every tier's different price); mixing the two forms
 * in one schedule is rejected as ambiguous.
 */
function validatePaymentSchedule(
  rows: PaymentScheduleRow[],
  referenceTotalCents: number,
): PaymentScheduleRow[] {
  if (rows.length === 0) {
    throw new ProposalDomainError("A payment schedule needs at least one row.", "invalid_payment_schedule");
  }
  const allPercent = rows.every((r) => r.percentBps != null);
  const allAmount = rows.every((r) => r.amountCents != null);
  if (!allPercent && !allAmount) {
    throw new ProposalDomainError(
      "A payment schedule must use either percentages or dollar amounts for every row, not a mix.",
      "invalid_payment_schedule",
    );
  }
  if (allPercent) {
    const total = rows.reduce((sum, r) => sum + (r.percentBps ?? 0), 0);
    if (total !== 10_000) {
      throw new ProposalDomainError(
        `Payment schedule percentages must total 100% (got ${(total / 100).toFixed(2)}%).`,
        "invalid_payment_schedule",
      );
    }
  } else {
    const total = rows.reduce((sum, r) => sum + (r.amountCents ?? 0), 0);
    if (total !== referenceTotalCents) {
      throw new ProposalDomainError(
        `Payment schedule amounts must total the contract price (got ${total} of ${referenceTotalCents} cents).`,
        "invalid_payment_schedule",
      );
    }
  }
  return rows;
}

interface PricedOption extends z.infer<typeof proposalOptionInputSchema> {
  totalPriceCents: number;
}

/**
 * Server-side pricing authority (never client-supplied): each option's
 * `total_price_cents` is the totals engine run over ONLY its
 * `included_line_ids` (+ the estimate's own pricing settings) — upgrade lines
 * are optional add-ons, not part of the tier's base price.
 *
 * IT RE-CHECKS EVERY LINE ID ITSELF, through `requireOptionLine`, rather
 * than trusting that `validateOptionLines` ran first. `totalCents` is the
 * BASE group's subtotal plus its tax, so handing this function a line from
 * any other group returns a price that silently excludes it — the one
 * outcome this file must make impossible. Both of today's callers validate
 * first and these throws are unreachable from them; a third one that forgets
 * gets an error naming the line instead of a homeowner getting a contract
 * that under-charges by it.
 *
 * BOTH ID ARRAYS, not just the priced one (review L-3). `upgradeLineIds` is
 * never in `totalCents` — an upgrade is an offer, not part of the tier's
 * price — but it IS on the signed document, and a re-check narrower than the
 * check it stands in for is a re-check with a hole in it.
 *
 * AND THE TIER IS PRICED FOR ITS OWN SCOPE. `computeEstimateTotals` runs
 * over the option's own lines, so a tier that takes half the job carries the
 * contingency, overhead and profit that half earns — under `per_labor_hour`
 * overhead that is emphatically not half the estimate's. This is the number
 * the homeowner signs and it is the right one; what it is NOT is the sum of
 * any per-line price computed over the whole estimate, which is why the
 * builder's matrix does not print one (`ProposalBuilderData.lineFigure`).
 */
function priceOptions(
  options: z.infer<typeof proposalOptionInputSchema>[],
  lineById: Map<string, typeof estimateLine.$inferSelect>,
  estimateRow: typeof estimate.$inferSelect,
): PricedOption[] {
  return options.map((option) => {
    for (const id of option.upgradeLineIds) {
      requireOptionLine(id, lineById);
    }
    const lineAmounts = option.includedLineIds.map((id) => {
      const line = requireOptionLine(id, lineById);
      // Through totals.ts's ONE row -> amounts conversion, so an option's
      // price cannot be computed on a different basis from the estimate it
      // is drawn from. Dropping the row's components here is how a proposal
      // option would come to tax a line the estimate treats as non-taxable
      // once FR-022 makes that flag settable — in real money, on a document
      // a homeowner signs. The row's `line_type` rides the same conversion:
      // an option built over a `note` or an `alternate` must not charge for
      // it, and the tier's price must not include it.
      return lineAmountsFromRow(line);
    });
    // The estimate's OWN overhead, profit, contingency, tax basis and pricing
    // mode (`pricingContextFromEstimate`), never defaults. An option is a
    // slice of this estimate, and pricing it under a different mode from the
    // estimate is the divergence `call-site-agreement.test.ts` exists for.
    const totals = computeEstimateTotals(
      lineAmounts,
      estimateRow.taxRateBps,
      pricingContextFromEstimate(estimateRow),
    );
    return { ...option, totalPriceCents: totals.totalCents };
  });
}

async function loadEligibleLines(
  tx: DatabaseTransaction,
  estimateId: string,
): Promise<Map<string, typeof estimateLine.$inferSelect>> {
  const rows = await tx
    .select()
    .from(estimateLine)
    .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")));
  return new Map(rows.map((row) => [row.id, row]));
}

export interface CreateProposalResult {
  id: string;
  shareToken: string;
}

/**
 * One attempt at creating the proposal, in its own fresh transaction.
 * Split out from `createProposal` (below) so a losing concurrent attempt —
 * caught by the partial unique index `proposal_estimate_id_live_unique`,
 * code review fix round 1 Finding 2 — can be retried in a BRAND NEW
 * transaction (the failed one is unusable; Postgres aborts a transaction
 * on any statement error) rather than needing a nested-transaction
 * mechanism this codebase doesn't otherwise use.
 */
async function attemptCreateProposal(
  session: Session,
  estimateId: string,
  parsedOptions: z.infer<typeof proposalOptionInputSchema>[],
  parsedPaymentSchedule: PaymentScheduleRow[],
  db: Database | undefined,
): Promise<CreateProposalResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, estimateId);

      if (estRow.status !== "approved") {
        throw new ProposalDomainError(
          `Estimate ${estimateId} must be approved before a proposal can be created (current status: ${estRow.status}).`,
          "estimate_not_approved",
        );
      }

      const readiness = await getProposalReadinessInTx(tx, session, estimateId);
      if (!readiness.ready) {
        throw new ProposalDomainError(
          `This estimate has ${readiness.blockers.length} line(s) that need review before a proposal can be created (FR-008).`,
          "not_ready",
          readiness.blockers,
        );
      }

      const [companyRow] = await tx
        .select({ termsText: company.termsText })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      const termsText = companyRow?.termsText?.trim();
      if (!termsText) {
        throw new ProposalDomainError(
          "This company has not configured its contract terms yet — add attorney-approved terms in Settings > Company before creating a proposal (UPL guardrail).",
          "terms_not_configured",
        );
      }

      const lineById = await loadEligibleLines(tx, estimateId);
      validateOptionLines(parsedOptions, lineById);
      const pricedOptions = priceOptions(parsedOptions, lineById, estRow);
      const paymentSchedule = validatePaymentSchedule(parsedPaymentSchedule, pricedOptions[0]!.totalPriceCents);

      // Exactly one signable/live version per estimate: supersede every
      // existing non-superseded proposal for this estimate BEFORE inserting
      // the new one. Order matters now that `proposal_estimate_id_live_
      // unique` (a partial unique index on estimate_id WHERE status <>
      // 'superseded') exists: inserting the new `draft` row first, then
      // superseding the old one, would momentarily have TWO live rows for
      // the same estimate_id and violate the index even in this intended,
      // non-racing case.
      //
      // The new row's id is generated CLIENT-SIDE (`randomUUID()`,
      // overriding the column's `defaultRandom()`) so `superseded_by` can
      // target it — but `superseded_by` also carries a real FK to
      // `proposal.id`, which the new row doesn't exist to satisfy YET. So
      // this is two passes over `existing`, not one: first drop every old
      // row's status to 'superseded' (satisfies the partial index, leaves
      // `superseded_by` untouched/null), THEN insert the new row, THEN a
      // second pass fills in `superseded_by` now that the FK target exists.
      const existing = await tx
        .select({ id: proposal.id, version: proposal.version, status: proposal.status })
        .from(proposal)
        .where(and(eq(proposal.estimateId, estimateId), ne(proposal.status, "superseded")));

      // T055 version guard (group-K-brief.md binding decision 3): a
      // signed/deposit_paid live proposal is a legally binding contract —
      // it must NEVER be silently superseded. expired/declined live
      // proposals remain freely supersedable (the "request a fresh link"
      // path, T090). See src/modules/proposal/versions.ts.
      const contracted = findContractedProposal(existing);
      if (contracted) {
        throw new ProposalDomainError(
          `Estimate ${estimateId} already has ${contractedStatusPhrase(contracted.status)} (proposal ${contracted.id}) — a new proposal version cannot be created until that contract is resolved.`,
          "already_contracted",
        );
      }

      const nextVersion = existing.reduce((max, row) => Math.max(max, row.version), 0) + 1;
      const newProposalId = randomUUID();

      // Fix round 2, Finding 3: the `findContractedProposal` check above
      // reads a SNAPSHOT — under READ COMMITTED, a concurrent
      // `finalizeSignature` could commit `status = 'signed'` on one of
      // these rows in the window between that SELECT and this UPDATE. A
      // blind `UPDATE ... SET status = 'superseded' WHERE id = ...` would
      // not notice and would stomp a just-signed contract back to
      // `superseded`. The `notInArray(...)` guard closes that: if the row's
      // CURRENT status (re-evaluated by Postgres at UPDATE time, blocking
      // on any concurrent in-flight writer to that row first) is now
      // signed/deposit_paid, this UPDATE matches zero rows instead of
      // silently overwriting it — `.returning()`'s length is the rowcount
      // check. On a miss, re-read the row's actual current status for an
      // honest error and refuse the WHOLE attempt (throwing here rolls
      // back any earlier supersede in this same loop too — never partially
      // supersede).
      for (const old of existing) {
        // Fix round 1, review finding 8: FOR UPDATE re-read immediately
        // before the guarded UPDATE (proposal-expiry.ts's pattern) so the
        // audit pre-image is the value the write actually replaced — the
        // `existing` snapshot was taken before any lock, and a concurrent
        // sent -> viewed commit would otherwise record the wrong prior
        // status on the voiding of a legal document.
        const [lockedOld] = await tx
          .select({ status: proposal.status })
          .from(proposal)
          .where(eq(proposal.id, old.id))
          .limit(1)
          .for("update");
        const updated = await tx
          .update(proposal)
          .set({ status: "superseded" })
          .where(and(eq(proposal.id, old.id), notInArray(proposal.status, [...CONTRACTED_PROPOSAL_STATUSES])))
          .returning({ id: proposal.id });
        if (updated.length > 0) {
          // Polish audit I4 (highest priority): one audit row per
          // superseded proposal, under ITS OWN id, with the pre-image --
          // previously `audit_log WHERE entity_id = <superseded id>` said
          // nothing about a possibly-already-sent document being voided.
          await writeAudit(tx, {
            companyId: session.companyId,
            entityType: "proposal",
            entityId: old.id,
            action: "superseded",
            actorUserId: session.userId,
            previousValue: { status: lockedOld?.status ?? old.status },
            newValue: { status: "superseded", supersededBy: newProposalId },
          });
        }
        if (updated.length === 0) {
          const [current] = await tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, old.id)).limit(1);
          throw new ProposalDomainError(
            `Estimate ${estimateId} already has a ${current?.status ?? "resolved"} contract (proposal ${old.id}) — a new proposal version cannot be created until that contract is resolved.`,
            "already_contracted",
          );
        }
      }

      const shareToken = generateShareToken();
      const [row] = await tx
        .insert(proposal)
        .values({
          id: newProposalId,
          companyId: session.companyId,
          estimateId,
          leadId: estRow.leadId,
          version: nextVersion,
          status: "draft",
          shareToken,
          termsSnapshot: termsText,
          paymentSchedule,
        })
        .returning({ id: proposal.id });
      if (!row) {
        throw new Error("createProposal: insert returned no row");
      }

      for (const old of existing) {
        await tx.update(proposal).set({ supersededBy: row.id }).where(eq(proposal.id, old.id));
      }

      await tx.insert(proposalOption).values(
        pricedOptions.map((option) => ({
          companyId: session.companyId,
          proposalId: row.id,
          tier: option.tier,
          title: option.title,
          description: option.description ?? null,
          includedLineIds: option.includedLineIds,
          upgradeLineIds: option.upgradeLineIds,
          totalPriceCents: option.totalPriceCents,
        })),
      );

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "proposal",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: { estimateId, version: nextVersion, optionCount: pricedOptions.length },
        previousValue: existing.length > 0 ? { supersedes: existing.map((e) => e.id) } : undefined,
      });

      return { id: row.id, shareToken };
    },
    db,
  );
}

/**
 * Create a draft proposal from an approved, ready estimate (T042, binding
 * decision 2). Guards, in order:
 *   1. estimate must be `approved` (`estimate_not_approved` otherwise);
 *   2. `getProposalReadinessInTx` (FR-008) must report `ready` — checked
 *      atomically in THIS transaction, not as a separate pre-check;
 *   3. `company.terms_text` must be configured (non-empty after trim) — the
 *      UPL guardrail (T088): "proposals cannot be sent without them," and a
 *      proposal that could never legally be sent should never be creatable
 *      either. `terms_snapshot` is copied from it HERE, immutably.
 * Every referenced line must belong to this estimate's own non-rejected
 * lines; every option's price is computed server-side. Creating a new
 * proposal for an estimate that already has a live (non-superseded) one
 * supersedes it in the SAME transaction (data-model.md: "exactly one
 * signable version per estimate at a time") — and the database's own
 * partial unique index (`proposal_estimate_id_live_unique`) makes that
 * invariant hold even under concurrent `createProposal` calls for the SAME
 * estimate (code review fix round 1, Finding 2): the loser of that race is
 * retried ONCE, in a fresh transaction, where its own "read existing ->
 * supersede -> insert" now sees the winner's row and supersedes it instead
 * of colliding with it. A second collision (vanishingly unlikely — it would
 * require a THIRD concurrent attempt to land in the same narrow window)
 * surfaces as `ProposalDomainError("concurrent_creation")` rather than a
 * raw database error.
 */
export async function createProposal(
  session: Session,
  estimateId: string,
  params: CreateProposalParams,
  db?: Database,
): Promise<CreateProposalResult> {
  const parsedOptions = params.options.map((o) => proposalOptionInputSchema.parse(o));
  const parsedPaymentSchedule = params.paymentSchedule.map((r) => paymentScheduleRowSchema.parse(r));

  try {
    return await attemptCreateProposal(session, estimateId, parsedOptions, parsedPaymentSchedule, db);
  } catch (error) {
    if (!isLiveProposalUniqueViolation(error)) {
      throw error;
    }
    try {
      return await attemptCreateProposal(session, estimateId, parsedOptions, parsedPaymentSchedule, db);
    } catch (retryError) {
      if (isLiveProposalUniqueViolation(retryError)) {
        throw new ProposalDomainError(
          `Another proposal was created for estimate ${estimateId} at the same moment — try again.`,
          "concurrent_creation",
        );
      }
      throw retryError;
    }
  }
}

export interface UpdateProposalOptionsParams {
  options: ProposalOptionInput[];
  paymentSchedule: PaymentScheduleRow[];
}

/**
 * The builder's "Save" action (T041): replace a still-`draft` proposal's
 * options + payment schedule. Never touches `share_token`/`version` — this
 * is editing, not re-versioning (re-versioning only happens by creating a
 * NEW proposal via `createProposal`, which supersedes this one). Locked once
 * `status` leaves `draft` (`not_draft` otherwise) — same "approved/sent
 * proposals don't change under the homeowner" invariant `assertEditable`
 * gives estimates.
 */
export async function updateProposalOptions(
  session: Session,
  proposalId: string,
  params: UpdateProposalOptionsParams,
  db?: Database,
): Promise<void> {
  const parsedOptions = params.options.map((o) => proposalOptionInputSchema.parse(o));
  const parsedPaymentSchedule = params.paymentSchedule.map((r) => paymentScheduleRowSchema.parse(r));

  return withCompany(
    session.companyId,
    async (tx) => {
      const { proposal: proposalRow, estimate: estRow } = await requireProposalWithEstimate(tx, session, proposalId);
      if (proposalRow.status !== "draft") {
        throw new ProposalDomainError(
          `Proposal ${proposalId} is ${proposalRow.status} — only a draft proposal can be edited.`,
          "not_draft",
        );
      }

      const lineById = await loadEligibleLines(tx, estRow.id);
      validateOptionLines(parsedOptions, lineById);
      const pricedOptions = priceOptions(parsedOptions, lineById, estRow);
      const paymentSchedule = validatePaymentSchedule(parsedPaymentSchedule, pricedOptions[0]!.totalPriceCents);

      // Polish audit C5(a): make the draft check THE WRITE ITSELF, and make
      // it FIRST. The plain status read above (`requireProposalWithEstimate`)
      // is only a fast-path for a friendly error — under READ COMMITTED a
      // concurrent `approveAndSend` could commit `sent` between that read
      // and these writes, and the option delete/insert below touches a
      // different row family, so nothing else would serialise the two.
      // This guarded UPDATE (rowcount-checked) takes the `proposal` row
      // lock before any option row is touched: a Save racing an Approve now
      // either lands wholly before it (fine — still draft) or fails cleanly
      // with `not_draft`, never rewrites prices on a proposal already
      // delivered to a homeowner (constitution II / FR-016).
      //
      // Fix round 1, review finding 8: the paymentSchedule pre-image is
      // read HERE, under FOR UPDATE, immediately before the guarded write
      // replaces it — `proposalRow.paymentSchedule` was read before any
      // lock, so two concurrent Saves could audit a stale schedule.
      const [lockedRow] = await tx
        .select({ paymentSchedule: proposal.paymentSchedule })
        .from(proposal)
        .where(eq(proposal.id, proposalId))
        .limit(1)
        .for("update");
      const previousPaymentSchedule = lockedRow?.paymentSchedule ?? proposalRow.paymentSchedule;
      const guarded = await tx
        .update(proposal)
        .set({ paymentSchedule })
        .where(and(eq(proposal.id, proposalId), eq(proposal.status, "draft")))
        .returning({ id: proposal.id });
      if (guarded.length === 0) {
        throw new ProposalDomainError(
          `Proposal ${proposalId} is no longer a draft — only a draft proposal can be edited.`,
          "not_draft",
        );
      }

      // Polish audit C5(b): capture the outgoing option rows BEFORE the
      // delete — `proposal_option` has no version history, and these are
      // the figures a contract is later priced from, so the audit row must
      // carry the previous tier prices, not just an optionCount.
      const previousOptions = await tx.select().from(proposalOption).where(eq(proposalOption.proposalId, proposalId));

      await tx.delete(proposalOption).where(eq(proposalOption.proposalId, proposalId));
      await tx.insert(proposalOption).values(
        pricedOptions.map((option) => ({
          companyId: session.companyId,
          proposalId,
          tier: option.tier,
          title: option.title,
          description: option.description ?? null,
          includedLineIds: option.includedLineIds,
          upgradeLineIds: option.upgradeLineIds,
          totalPriceCents: option.totalPriceCents,
        })),
      );

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "proposal",
        entityId: proposalId,
        action: "options_updated",
        actorUserId: session.userId,
        previousValue: {
          options: previousOptions.map((o) => ({
            tier: o.tier,
            title: o.title,
            totalPriceCents: o.totalPriceCents,
            includedLineIds: o.includedLineIds,
            upgradeLineIds: o.upgradeLineIds,
          })),
          paymentSchedule: previousPaymentSchedule,
        },
        newValue: {
          options: pricedOptions.map((o) => ({
            tier: o.tier,
            title: o.title,
            totalPriceCents: o.totalPriceCents,
            includedLineIds: o.includedLineIds,
            upgradeLineIds: o.upgradeLineIds,
          })),
          paymentSchedule,
        },
      });
    },
    db,
  );
}

// --- Reads --------------------------------------------------------------------------

export interface ProposalOptionRow {
  id: string;
  tier: ProposalOptionTier;
  title: string;
  description: string | null;
  includedLineIds: string[];
  upgradeLineIds: string[];
  totalPriceCents: number;
  selected: boolean;
  /**
   * Line ids this STORED row still holds that a tier may not contain (review
   * L-2). Always empty for a row written since the refusal landed — both
   * writers go through `validateOptionLines`. It is not empty for a row
   * written BEFORE it, and such a row is the trap this field exists to end:
   * the matrix draws no checkbox for the line, so the tier appears to hold
   * one fewer line than it does, while `render.ts` still lists it in the
   * signed document's scope and `total_price_cents` still charges nothing
   * for it. Detected on the READ rather than repaired on the read, because
   * repairing it silently would change a stored price under a homeowner; the
   * builder names it and the next Save drops it.
   */
  ineligibleLineIds: string[];
}

const TIER_ORDER: Record<ProposalOptionTier, number> = { good: 0, better: 1, best: 2 };

/**
 * Which question the money beside a line in the builder's matrix answers.
 *
 * `"price"` — the line's own price, which under `line_markup` is exactly
 * `customerPriceCents`. It COMPOSES: the lines a tier contains sum to that
 * tier's subtotal, and the tier's total is that plus its own tax, for ANY
 * subset. That identity is what `call-site-agreement.test.ts` and
 * `proposal/index.test.ts` pin.
 *
 * `"cost"` — the line's own cost, because under `cost_plus` a line has NO
 * single price. The margin is recovered at the estimate: contingency,
 * overhead and profit are computed over a bid's own lines, and
 * `per_labor_hour` overhead follows that bid's own labour hours, so the same
 * line is worth different money in Good than in Better and can be in both at
 * once. There is no figure to print that would add up to a tier — so the
 * matrix prints the one figure that is the same whichever tier holds it, and
 * the page says which it is. The tier's price stays where it is computed, on
 * the tier (`priceOptions`).
 */
export type ProposalLineFigure = "price" | "cost";

export interface ProposalBuilderLine {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  /**
   * The money the builder's matrix prints beside this line, in whichever of
   * the two senses `ProposalBuilderData.lineFigure` names — and in both
   * senses it is a figure that COMPOSES, so a column of them can be added up
   * without lying about what the sum is.
   *
   * It was `allocatedPriceCents`, the line's share of the WHOLE estimate's
   * subtotal, printed under a "Price" heading beside three tier columns. On
   * a cost-plus estimate that is a price for a bid the homeowner is not being
   * offered: the Good tier's own price for the one line it contained was
   * $4,691.04 against the $4,123.58 printed next to it. Renamed rather than
   * re-documented because the old name is only true in one of the two modes.
   */
  figureCents: number;
  lineType: EstimateLineType;
  /**
   * Whether a tier may contain this line — `LINE_TYPE_GROUP[lineType] ===
   * "base"`, decided HERE rather than in the page, so the matrix cannot offer
   * a checkbox the domain will refuse. The line still appears in this list
   * with its own figure: it is on the estimate, it is priced on the bid form,
   * and a builder that silently dropped it would be answering "where did my
   * line go?" with nothing.
   */
  eligibleForOption: boolean;
}

export interface ProposalBuilderData {
  proposal: typeof proposal.$inferSelect;
  estimate: typeof estimate.$inferSelect;
  options: ProposalOptionRow[];
  /** The estimate's non-rejected lines, in position order. The ones the builder's line x tier matrix may assign from are the `eligibleForOption` ones; the rest are drawn with their figure and no checkbox, so what is on the estimate and what may go in a tier are both visible. */
  lines: ProposalBuilderLine[];
  /** What `ProposalBuilderLine.figureCents` means, for every line at once — the matrix's money column header and the sentence under it. Decided by the estimate's pricing mode; see `ProposalLineFigure`. */
  lineFigure: ProposalLineFigure;
}

/** Everything the builder UI (T041) renders in one call: the proposal, its parent estimate, its eligible lines, and its options sorted good/better/best. Returns `null` (never throws) for a nonexistent id OR one this session can't see — same indistinguishable shape `getWithLines` uses. */
export async function getProposalBuilderData(
  session: Session,
  proposalId: string,
  db?: Database,
): Promise<ProposalBuilderData | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      let row: ProposalWithEstimate;
      try {
        row = await requireProposalWithEstimate(tx, session, proposalId);
      } catch (err) {
        if (err instanceof ProposalDomainError) return null;
        throw err;
      }
      const lineById = await loadEligibleLines(tx, row.estimate.id);
      const ordered = [...lineById.values()].sort((a, b) => a.position - b.position);
      const amounts = ordered.map(lineAmountsFromRow);
      // THROUGH THE TOTALS ENGINE, not through each line's own markup — and
      // only where the answer means something per line.
      //
      // Under `line_markup` a line's allocated price IS its own
      // `customerPriceCents` (totals.ts's first arm of `priceGroup`), so it
      // is the same number in every tier that can hold it and a tier's
      // subtotal is the exact sum over its lines. Under `cost_plus` it is a
      // share of the WHOLE estimate's subtotal, and a tier is priced over its
      // own lines with its own overhead — so that share is not this line's
      // price in any tier being offered, and printing it under a "Price"
      // heading beside three tier columns invites exactly the addition it
      // fails. There the matrix prints the line's COST, which is the same
      // whichever tier holds it. Either way the line-type treatment comes for
      // free: a `note` carries no money at all in `lineAmountsFromRow`, and
      // an `alternate` shows its own group's figure rather than a slice of
      // the base bid.
      const lineFigure: ProposalLineFigure = row.estimate.pricingMode === "cost_plus" ? "cost" : "price";
      const priced = computeEstimateTotals(
        amounts,
        row.estimate.taxRateBps,
        pricingContextFromEstimate(row.estimate),
      );
      const lines: ProposalBuilderLine[] = ordered.map((line, index) => ({
        id: line.id,
        description: line.description,
        quantity: line.quantity,
        unit: line.unit,
        figureCents: lineFigure === "cost" ? amounts[index]!.costCents : priced.linePriceCents[index]!,
        lineType: line.lineType,
        eligibleForOption: optionLineRefusal(line) === null,
      }));
      const ineligibleIds = new Set(lines.filter((line) => !line.eligibleForOption).map((line) => line.id));

      const optionRows = await tx.select().from(proposalOption).where(eq(proposalOption.proposalId, proposalId));
      const options: ProposalOptionRow[] = optionRows
        .slice()
        .sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier])
        .map((o) => ({
          id: o.id,
          tier: o.tier,
          title: o.title,
          description: o.description,
          includedLineIds: o.includedLineIds,
          upgradeLineIds: o.upgradeLineIds,
          totalPriceCents: o.totalPriceCents,
          selected: o.selected,
          ineligibleLineIds: [...o.includedLineIds, ...o.upgradeLineIds].filter((id) => ineligibleIds.has(id)),
        }));
      return { proposal: row.proposal, estimate: row.estimate, options, lines, lineFigure };
    },
    db,
  );
}

export interface ProposalListItem {
  id: string;
  status: ProposalStatus;
  version: number;
  estimateId: string;
  propertyAddressLine1: string;
  propertyCity: string;
  propertyState: string;
  updatedAt: Date;
}

/** Company-scoped proposal list (FR-021: sales sees only proposals on estimates they created — via the estimate's `created_by`, same scope rule as `listEstimates`; owner sees all). Superseded proposals are hidden — the list shows only the live version of each estimate's proposal history. */
export async function listProposals(session: Session, db?: Database): Promise<ProposalListItem[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          id: proposal.id,
          status: proposal.status,
          version: proposal.version,
          estimateId: proposal.estimateId,
          propertyAddressLine1: property.addressLine1,
          propertyCity: property.city,
          propertyState: property.state,
          updatedAt: proposal.updatedAt,
        })
        .from(proposal)
        .innerJoin(estimate, eq(estimate.id, proposal.estimateId))
        .innerJoin(property, eq(property.id, estimate.propertyId))
        .where(and(ne(proposal.status, "superseded"), scopedToAssignments(session, estimate)))
        .orderBy(desc(proposal.updatedAt)),
    db,
  );
}

export interface ProposalEventListItem {
  id: string;
  type: ProposalEventType;
  actor: string;
  metadata: unknown;
  createdAt: Date;
}

/**
 * Minimal contractor-facing activity list (group-J-brief.md binding
 * decision 4: "Update contractor real-time visibility minimally: proposal
 * page shows event list — full activity feed styling is T053"). Newest
 * first; access follows `requireProposalWithEstimate`'s same visibility
 * rule as every other per-id proposal read (owner_office sees all, sales
 * sees only proposals on estimates they created) — returns `[]` rather than
 * throwing for a nonexistent/inaccessible id, same "quietly nothing" shape
 * `getProposalBuilderData` uses.
 */
export async function listProposalEvents(
  session: Session,
  proposalId: string,
  db?: Database,
): Promise<ProposalEventListItem[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      try {
        await requireProposalWithEstimate(tx, session, proposalId);
      } catch (err) {
        if (err instanceof ProposalDomainError) return [];
        throw err;
      }
      // Polish audit M1: newest-100 cap — the activity feed re-fetches
      // this every 4 seconds (ActivityFeed's poller), so an old, chatty
      // proposal must not re-transfer its entire unbounded history ~60
      // times per page visit. A "load older" affordance is deliberately
      // deferred to the design group's feed pass.
      return tx
        .select({
          id: proposalEvent.id,
          type: proposalEvent.type,
          actor: proposalEvent.actor,
          metadata: proposalEvent.metadata,
          createdAt: proposalEvent.createdAt,
        })
        .from(proposalEvent)
        .where(eq(proposalEvent.proposalId, proposalId))
        .orderBy(desc(proposalEvent.createdAt))
        .limit(100);
    },
    db,
  );
}

export { PROPOSAL_OPTION_TIERS };
export type { ProposalOptionTier, ProposalStatus };
