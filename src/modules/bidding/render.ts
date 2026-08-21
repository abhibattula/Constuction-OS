// SERVER-ONLY MODULE: reads the database via a caller-supplied transaction
// or withCompany. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { createHash } from "node:crypto";
import { and, asc, eq, isNotNull, ne } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import {
  bidAddendum,
  scopeStatement,
  type BidPackage,
  type ScopeStatementKind,
} from "@/db/schema/bidding";
import { company } from "@/db/schema/company";
import { estimate, estimateLine, type EstimateLineType } from "@/db/schema/estimate";
import type { Session } from "@/lib/auth";
import { quantityToMilliBigInt, roundHalfUpDiv } from "@/lib/money";
import { computeEstimateTotals, lineAmountsFromRow, pricingContextFromEstimate } from "@/modules/estimate/totals";
import { assertCanAssemble, BidDomainError, requireBidPackage } from "./index";

/**
 * The bid package document (T069) — the thing a general contractor actually
 * levels against three competitors.
 *
 * THE ORDER IS NORMATIVE (contracts/api.md section 3): letterhead; project
 * and GC identification; base bid; priced alternates as adds/deducts;
 * unit-price schedule (rate, unit, and the statement that it bills at
 * actual); allowances with caps; scope statement; addenda acknowledged by
 * number; validity period; signature block for the subcontractor. The
 * `BidDocument` object's OWN KEY ORDER is that order, `render.test.ts`
 * asserts it, and both renderers (the print view and the download) iterate
 * the sections in it.
 *
 * ONE ADDITION THE CONTRACT DOES NOT NAME, recorded rather than slipped in:
 * `optionalItems`, between the alternates and the unit-price schedule.
 * FR-015 requires every line type included according to its type, and an
 * `optional` line is priced work the GC may elect — omitting it would drop
 * money an estimator deliberately entered, the exact "the money vanished
 * from the screen" defect group F closed on the estimate ledger. The
 * contract's named sections keep their relative order exactly.
 *
 * MONEY COMES FROM THE ONE ENGINE. Lines go through `lineAmountsFromRow`,
 * the estimate's pricing context through `pricingContextFromEstimate`, and
 * every printed figure is `computeEstimateTotals`'s own allocation
 * (`linePriceCents`) — never a re-derivation. Under `cost_plus`, each
 * out-of-base group carries its own overhead and profit (the out-of-base
 * ruling in contracts/api.md section 1), so an alternate on this document is
 * never bare cost.
 *
 * THE DOCUMENT IS CONTENT, NOT STATE. It carries nothing volatile — no
 * status, no timestamps of its own assembly — so `bidDocumentHash` is stable
 * across re-renders of the same content. That is what lets `submitBid` pin
 * the hash at submission and lets every later delivery prove it is sending
 * THE SAME document (the L5 guard): a post-submission change to the content
 * (a late addendum acknowledged, FR-028a) changes the hash, and the
 * re-delivery refusal that follows is the designed direction — it is the
 * refusal that will send people to the revised-bid path when T069a builds it.
 *
 * FR-029a HOLDS HERE STRUCTURALLY: no share token, no e-signature request,
 * no payment affordance — the signature block is the SUBCONTRACTOR's own
 * ink-on-paper block (a name and two ruled blanks), not a request to anyone.
 * ./no-proposal-affordance.test.ts inspects this file's exports like every
 * other file in the directory.
 */

export interface BidDocumentLine {
  description: string;
  quantity: number;
  unit: string;
  /** The line's allocated price in the document — null for a `note`, which carries no money at all. */
  priceCents: number | null;
  lineType: EstimateLineType;
}

export interface BidDocumentAlternate {
  description: string;
  quantity: number;
  unit: string;
  priceCents: number;
  /**
   * FR-024: "priced alternates identified as adds or deducts." Derived from
   * the sign of the priced amount. With every cost component non-negative
   * today an alternate always prices as an add; the deduct arm exists so the
   * document says the right thing the day a negative-cost line becomes
   * representable, rather than mislabelling it.
   */
  direction: "add" | "deduct";
}

export interface BidDocumentUnitPrice {
  description: string;
  unit: string;
  /**
   * The per-unit rate the schedule quotes: the line's allocated price over
   * its assumed quantity, rounded half-up to the cent. Null when the assumed
   * quantity is zero — a rate nobody can compute is printed as a blank, not
   * as $0.00.
   */
  rateCents: number | null;
  /** The estimator's assumed quantity — informational, since the work bills at actual. */
  assumedQuantity: number;
  /** The schedule's arithmetic at the assumed quantity. REPORTED, NEVER ADDED to any total (FR-016). */
  extendedCents: number;
}

export interface BidDocumentAllowance {
  description: string;
  /** The allowance's cap: the amount carried in the base bid for it. */
  capCents: number;
}

export interface BidDocument {
  /** 1. Letterhead. */
  letterhead: {
    companyName: string;
  };
  /** 2. Project and general-contractor identification. */
  identification: {
    projectName: string;
    generalContractorName: string;
    officialUrl: string | null;
    /** ISO instant — FR-028's date AND time. */
    dueAt: string;
  };
  /** 3. The base bid: standard work, allowances (also restated with caps below) and notes, with the priced total. */
  baseBid: {
    lines: BidDocumentLine[];
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
  };
  /** 4. Priced alternates, as adds/deducts (FR-016: priced, and part of no total). */
  alternates: BidDocumentAlternate[];
  /** 4a. Optional items — priced work the GC may elect. See the module docstring for why this section exists. */
  optionalItems: BidDocumentLine[];
  /** 5. The unit-price schedule: rate, unit, and the statement that it bills at actual. */
  unitPriceSchedule: {
    lines: BidDocumentUnitPrice[];
    /** The section 3 statement, verbatim on the document. */
    billsAtActual: string;
  };
  /** 6. Allowances with caps. */
  allowances: BidDocumentAllowance[];
  /** 7. The scope statement: each collection in its stored order. */
  scope: {
    inclusions: string[];
    exclusions: string[];
    clarifications: string[];
    assumptions: string[];
  };
  /** 8. Addenda acknowledged, by the number the GC put on them. Unacknowledged addenda are NOT here — the submit gate refuses while any exist. */
  addendaAcknowledged: { number: string; issuedOn: string | null }[];
  /**
   * 9. Validity period. No configured validity exists anywhere in this
   * product yet — there is no column and no setting — and printing an
   * invented number of days on a binding document would be making up a
   * contract term, which this product does not do. Rendered as a blank to be
   * filled in ink; a contractor who states validity today writes it as a
   * scope clarification.
   */
  validity: {
    statedDays: number | null;
  };
  /** 10. The signature block for the SUBCONTRACTOR — their own name and two ruled blanks. Not a request to anyone (FR-029a). */
  execution: {
    subcontractorName: string;
  };
}

/** The statement contracts/api.md section 3 requires the schedule to carry. */
export const UNIT_PRICE_BILLS_AT_ACTUAL =
  "Unit-price work is billed at the actual quantity measured in the field, at the rate quoted; the extended amounts shown assume the estimated quantities and are not part of the base bid.";

const SCOPE_KEY: Record<ScopeStatementKind, keyof BidDocument["scope"]> = {
  inclusion: "inclusions",
  exclusion: "exclusions",
  clarification: "clarifications",
  assumption: "assumptions",
};

/**
 * Assemble the document for an already-loaded package row. No access control
 * of its own (the same division `assembleProposalDocument` uses) — callers
 * prove they may see the row first.
 */
export async function assembleBidDocumentInTx(tx: DatabaseTransaction, pkg: BidPackage): Promise<BidDocument> {
  if (!pkg.estimateId) {
    throw new BidDomainError(
      `Bid package ${pkg.id} has no estimate attached — there is no priced scope to put on a bid document. Attach an approved estimate first.`,
      "not_ready",
    );
  }

  const [companyRow] = await tx
    .select({ name: company.name })
    .from(company)
    .where(eq(company.id, pkg.companyId))
    .limit(1);
  const [estimateRow] = await tx.select().from(estimate).where(eq(estimate.id, pkg.estimateId)).limit(1);
  if (!estimateRow) {
    throw new BidDomainError(`Estimate ${pkg.estimateId} not found`, "not_found");
  }

  // Rejected lines are deleted lines: excluded here exactly as every totals
  // path excludes them, so the document cannot disagree with the ledger.
  const lines = await tx
    .select()
    .from(estimateLine)
    .where(and(eq(estimateLine.estimateId, pkg.estimateId), ne(estimateLine.reviewState, "rejected")))
    .orderBy(asc(estimateLine.position));

  const totals = computeEstimateTotals(
    lines.map(lineAmountsFromRow),
    estimateRow.taxRateBps,
    pricingContextFromEstimate(estimateRow),
  );

  const baseLines: BidDocumentLine[] = [];
  const alternates: BidDocumentAlternate[] = [];
  const optionalItems: BidDocumentLine[] = [];
  const unitPrices: BidDocumentUnitPrice[] = [];
  const allowances: BidDocumentAllowance[] = [];
  for (const [index, line] of lines.entries()) {
    const priceCents = totals.linePriceCents[index]!;
    switch (line.lineType) {
      case "standard":
      case "allowance":
        baseLines.push({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          priceCents,
          lineType: line.lineType,
        });
        if (line.lineType === "allowance") {
          allowances.push({ description: line.description, capCents: priceCents });
        }
        break;
      case "note":
        baseLines.push({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          priceCents: null,
          lineType: line.lineType,
        });
        break;
      case "alternate":
        alternates.push({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          priceCents,
          direction: priceCents < 0 ? "deduct" : "add",
        });
        break;
      case "optional":
        optionalItems.push({
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          priceCents,
          lineType: line.lineType,
        });
        break;
      case "unit_price":
        unitPrices.push({
          description: line.description,
          unit: line.unit,
          rateCents:
            line.quantity > 0
              ? Number(roundHalfUpDiv(BigInt(priceCents) * 1000n, quantityToMilliBigInt(line.quantity)))
              : null,
          assumedQuantity: line.quantity,
          extendedCents: priceCents,
        });
        break;
    }
  }

  const scopeRows = await tx
    .select()
    .from(scopeStatement)
    .where(eq(scopeStatement.bidPackageId, pkg.id))
    .orderBy(asc(scopeStatement.kind), asc(scopeStatement.position));
  const scope: BidDocument["scope"] = { inclusions: [], exclusions: [], clarifications: [], assumptions: [] };
  for (const row of scopeRows) scope[SCOPE_KEY[row.kind]].push(row.body);

  const acknowledged = await tx
    .select({ number: bidAddendum.number, issuedOn: bidAddendum.issuedOn })
    .from(bidAddendum)
    .where(and(eq(bidAddendum.bidPackageId, pkg.id), isNotNull(bidAddendum.acknowledgedAt)))
    .orderBy(asc(bidAddendum.issuedOn), asc(bidAddendum.receivedAt), asc(bidAddendum.number), asc(bidAddendum.id));

  // Constructed in the contract's order, because the object's key order IS
  // the document's section order and both renderers iterate it.
  return {
    letterhead: {
      companyName: companyRow?.name ?? "",
    },
    identification: {
      projectName: pkg.projectName,
      generalContractorName: pkg.generalContractorName,
      officialUrl: pkg.officialUrl,
      dueAt: pkg.dueAt.toISOString(),
    },
    baseBid: {
      lines: baseLines,
      subtotalCents: totals.subtotalCents,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents,
    },
    alternates,
    optionalItems,
    unitPriceSchedule: {
      lines: unitPrices,
      billsAtActual: UNIT_PRICE_BILLS_AT_ACTUAL,
    },
    allowances,
    scope,
    addendaAcknowledged: acknowledged.map((row) => ({ number: row.number, issuedOn: row.issuedOn })),
    validity: {
      statedDays: null,
    },
    execution: {
      subcontractorName: companyRow?.name ?? "",
    },
  };
}

/**
 * sha256 over the document's canonical JSON, prefixed with the algorithm the
 * way `contract` hashes the proposal document. Assembly is deterministic
 * (ordered queries, fixed key order), so the same content always produces
 * the same hash — which is the property `bid_delivery.document_hash` exists
 * to pin (FR-029: WHICH document went is checkable, not asserted).
 */
export function bidDocumentHash(document: BidDocument): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(document)).digest("hex")}`;
}

export interface RenderedBidDocument {
  document: BidDocument;
  documentHash: string;
}

/** The session-gated render: assembly roles only, like every other bid read. */
export async function renderBidDocument(
  session: Session,
  bidPackageId: string,
  db?: Database,
): Promise<RenderedBidDocument> {
  assertCanAssemble(session, "renderBidDocument");
  return withCompany(
    session.companyId,
    async (tx) => {
      const pkg = await requireBidPackage(tx, bidPackageId);
      const document = await assembleBidDocumentInTx(tx, pkg);
      return { document, documentHash: bidDocumentHash(document) };
    },
    db,
  );
}
