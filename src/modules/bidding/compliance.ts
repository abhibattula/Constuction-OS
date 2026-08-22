// SERVER-ONLY MODULE: reads the database via a caller-supplied transaction.
// Under plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import { and, eq, inArray, isNull } from "drizzle-orm";
import type { DatabaseTransaction } from "@/db";
import { company } from "@/db/schema/company";
import { complianceDocument } from "@/db/schema/compliance";
import {
  COMPLIANCE_DOCUMENT_KINDS,
  complianceKindLabel,
  DEFAULT_BID_REQUIRED_DOCUMENT_KINDS,
  type ComplianceDocumentKind,
} from "@/db/schema/compliance-kind";
import { captureError } from "@/lib/observability";

/**
 * THE COMPLIANCE SEAM (T067/T093, FR-032/FR-032a) — a bid submission has to
 * answer "is this company's insurance still in force?", and until migration
 * 0056 the table that would answer it did not exist.
 *
 * IT EXISTS NOW. `compliance_document` and `company.
 * bid_required_document_kinds` are migration 0056's (tasks.md T093), the
 * reader below is the gate, and it is the DEFAULT — `submitBid` and
 * `getBidSubmissionReadiness` consult a real store on every company that has
 * designated anything, without a caller passing anything. The seam's shape is
 * unchanged, which was the point of building it before the table: group I
 * replaced one function body and one default, and no call site moved.
 *
 * WHY THE TRI-STATE SURVIVED THE TABLE LANDING. `available: false` was the
 * shipped default's whole reason to exist ("there is no store to consult"),
 * and the obvious tidy-up now is to delete it. It is not dead: a store that
 * THROWS lands there. The alternative — return "nothing expired" while the
 * query that would have found something failed — writes a `submitted` row
 * asserting a check that did not happen. A subcontractor whose certificate
 * lapsed in March would be told the product had verified it. A general
 * contractor who discovers an expired COI after award does not void the bid;
 * they hold the sub to the price and to the requirement, and the sub buys the
 * cover at whatever it costs that week. That is the money this gate protects,
 * and a silent pass is the one outcome worse than a refusal a person can
 * read.
 *
 * `asOf` IS PASSED, NEVER READ FROM THE CLOCK, and nothing in this file
 * constructs a `Date` from nothing — the two below are arithmetic on an
 * instant the caller supplied. Expiry is evaluated against the same instant
 * the submission is stamped with, so the record cannot disagree with the
 * check that allowed it, and a test can put a certificate a day either side
 * of the line without sleeping. Held two ways in ./compliance-gate.test.ts:
 * structurally, over this file and over the three functions in ./index.ts
 * that carry `asOf` here; and behaviourally, against certificates in 2019 and
 * 2099 that no reading of a real clock can get right.
 *
 * NOT EVALUATED IN THE COMPANY'S TIMEZONE, WHICH FR-032 DOES ASK FOR. There
 * is no `company.timezone` column in this product — src/db/schema/company.ts's
 * quiet-hours docstring records the same gap for SMS. What this file does
 * instead is judge the day ten hours behind UTC, so that the residual error
 * falls on the side of the contractor holding valid cover rather than against
 * them; the whole argument is on `COMPLIANCE_DAY_OFFSET_HOURS` below, and the
 * gap is recorded in docs/known-limitations.md 12.1 rather than silently
 * rounded off.
 */

/**
 * Re-exported rather than redeclared: the kinds, the FR-032a default set and
 * the human wording for each kind all live in `src/db/schema/compliance-kind`,
 * beside the column they constrain. This module's public surface is unchanged,
 * so no call site moved when they did -- and a settings page can read the
 * wording without importing the whole bidding module to get it.
 */
export {
  DEFAULT_BID_REQUIRED_DOCUMENT_KINDS,
  complianceKindLabel,
  type BidRequiredDocumentKind,
} from "@/db/schema/compliance-kind";

/** One designated-required document kind that is expired, and when it expired. */
export interface ExpiredComplianceDocument {
  kind: string;
  /** The KIND in human words — "certificate of insurance". What a refusal prints. */
  label: string;
  /**
   * The contractor's own name for the lapsed document ("General liability
   * 2026-27"), when there is one. A company holds several certificates at
   * once and "your certificate of insurance expired" is not enough to act on;
   * this is what says WHICH.
   */
  documentLabel?: string;
  /** ISO date, as stored on `compliance_document.expires_on`. */
  expiresOn: string;
}

export interface ComplianceVerdict {
  /**
   * Was the document store readable AT ALL? Distinct from "consulted it and
   * found nothing wrong", which is `available: true` with two empty lists —
   * the whole reason this is a tri-state rather than a boolean. False means
   * the read failed, and the submit gate refuses on it (see this module's
   * docstring for why that is the right direction).
   */
  available: boolean;
  /** Designated-required kinds whose document has expired (FR-032). */
  expired: ExpiredComplianceDocument[];
  /** Designated-required kinds with no document on file at all — "required to submit a bid" (FR-032a) means it has to exist, not merely to be unexpired. */
  missing: string[];
}

/**
 * The seam itself: `complianceDocumentGate` is the shipped implementation and
 * the parameter exists so a test can put a certificate exactly where it wants
 * one without a database round trip.
 *
 * `asOf` is passed rather than read from the clock — see the module
 * docstring.
 */
export type ComplianceGate = (
  tx: DatabaseTransaction,
  companyId: string,
  requiredKinds: readonly string[],
  asOf: Date,
) => Promise<ComplianceVerdict>;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * HOW FAR BEHIND UTC THIS PRODUCT'S CALENDAR DAY RUNS, until
 * `company.timezone` exists. Ten hours: Hawaii, the last place in the United
 * States where it is still yesterday.
 *
 * THE ERROR THIS EXISTS TO REMOVE. FR-032 says expiry is "evaluated against
 * the company's configured timezone" and there is no such column anywhere in
 * this product. Judging in plain UTC put the whole error on the contractor's
 * side of the line, every time rather than occasionally: a Denver
 * subcontractor (UTC-6) pressing Submit at 18:10 on the day their certificate
 * expires is at 00:10 UTC the following day, so a UTC gate reports the
 * certificate lapsed and REFUSES A SUBMISSION MADE WITH COVER IN HAND — on a
 * bid that is very likely due that evening. Every state in the market is west
 * of UTC, so there is no company for whom the error runs the other way.
 *
 * Ten hours is the smallest offset for which that cannot happen to any US
 * company: a document is in force here until it has lapsed in every US
 * timezone. The cost is the other direction, bounded and much smaller — an
 * east-coast contractor can submit against a certificate that lapsed locally
 * up to fourteen hours earlier, on a document they were warned about at 60,
 * 30 and 7 days. Between a wrongful refusal on deadline evening and fourteen
 * hours of grace on a document already warned about three times, this is the
 * error worth having.
 *
 * IT IS A STAND-IN AND IT IS NOT THE ANSWER. The answer is
 * `company.timezone`, which closes this and `company.quiet_hours_start`/`_end`
 * together — one column, and this constant deleted. Recorded in
 * docs/known-limitations.md 12.1.
 */
export const COMPLIANCE_DAY_OFFSET_HOURS = 10;

/**
 * The calendar day of an instant, as `YYYY-MM-DD` — the form
 * `compliance_document.expires_on` is stored and compared in.
 *
 * ONE FUNCTION, EVERY READER. The gate, the settings page's document list,
 * its requirement summary and the expiry sweep all ask what day it is
 * through this and nothing else, which is what makes the offset above a
 * single decision rather than four.
 *
 * Derived from the instant it is GIVEN. `new Date(ms)` here is arithmetic on
 * the caller's own instant, not a clock read — nothing in this file
 * constructs a `Date` from nothing, which is what makes the whole gate
 * testable a day either side of a boundary and is asserted structurally in
 * ./compliance-gate.test.ts.
 */
export function complianceDay(asOf: Date): string {
  return new Date(asOf.getTime() - COMPLIANCE_DAY_OFFSET_HOURS * MS_PER_HOUR).toISOString().slice(0, 10);
}

/**
 * N calendar days after a `YYYY-MM-DD`, as `YYYY-MM-DD`.
 *
 * HERE RATHER THAN AT THE CALLER because the sweep's scan horizon used to be
 * `complianceDay(midnight(today) + 60 days)`, and the moment `complianceDay`
 * stopped being plain UTC that expression started returning 59. Date
 * arithmetic on a day string is not the same operation as reading a day off
 * an instant, and keeping them in one file is what stops the second from
 * being written with the first.
 */
export function addComplianceDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * A document is IN FORCE ON its expiry date and lapses the day after.
 *
 * A certificate that reads "valid through 1 March" covers the 1st, and a sub
 * refused on the morning of the 1st would be refused with cover in hand. ISO
 * dates compare correctly as strings, so this is `expires_on < today` and not
 * a date-arithmetic exercise; a null expiry (a W-9) never lapses.
 *
 * EXPORTED, AND THE ONLY COPY. The submit gate, the settings page's document
 * list and its requirement summary all have to answer "is this in force?", and
 * the first draft of this group answered it three times with three
 * hand-written comparisons. Three copies of an off-by-one is how a page says a
 * certificate is current on the morning a submission refuses it.
 */
export function complianceHasLapsed(expiresOn: string | null, onDay: string): boolean {
  return expiresOn !== null && expiresOn < onDay;
}

/**
 * THE READER (T093/T095) — the real gate over `compliance_document`.
 *
 * A kind is SATISFIED when the company holds at least one live document of
 * that kind that has not lapsed at `asOf`. Live means not superseded: a
 * replaced certificate is history and must not answer for the current one,
 * which is the entire reason supersession exists rather than an UPDATE.
 *
 * MULTIPLE LIVE DOCUMENTS OF ONE KIND ARE NORMAL AND ANY ONE OF THEM
 * SATISFIES IT. A contractor holds general liability, auto and umbrella
 * certificates all at once, and all three are `insurance_certificate`. What
 * the requirement asks is "is there a certificate", not "is every certificate
 * current"; the expiry sweep is what tells them about the auto policy lapsing
 * while the GL one runs to next year.
 *
 * When every document of a kind HAS lapsed, the one reported is the one that
 * lapsed LAST — the most recent cover they had, which is the date a general
 * contractor will ask about and the date the renewal is measured from.
 *
 * A FAILED READ RETURNS `available: false` RATHER THAN THROWING, and both
 * refuse. Returning the tri-state's third arm gets the caller a refusal a
 * person can act on ("could not be checked") instead of a raw driver error
 * surfacing through a server action; and if the failure was a SQL error
 * inside the submission's own transaction, that transaction is already
 * aborted and the write that follows cannot land either. There is no path
 * here that reports a clean bill of health it did not verify.
 */
export const complianceDocumentGate: ComplianceGate = async (tx, companyId, requiredKinds, asOf) => {
  if (requiredKinds.length === 0) {
    return { available: true, expired: [], missing: [] };
  }

  // Narrowed to kinds the table can actually hold. A designated kind outside
  // the enum cannot match a row, so dropping it from the query changes
  // nothing except the type: the loop below still walks `requiredKinds` and
  // reports it MISSING, which is the safe answer for a requirement no
  // document could ever satisfy. (`company_bid_required_document_kinds_check`
  // makes it unreachable from the product; this keeps the reader honest if it
  // is ever called with something else.)
  const storableKinds = requiredKinds.filter((kind): kind is ComplianceDocumentKind =>
    (COMPLIANCE_DOCUMENT_KINDS as readonly string[]).includes(kind),
  );

  let rows: { kind: string; label: string; expiresOn: string | null }[];
  try {
    rows =
      storableKinds.length === 0
        ? []
        : await tx
            .select({
              kind: complianceDocument.kind,
              label: complianceDocument.label,
              expiresOn: complianceDocument.expiresOn,
            })
            .from(complianceDocument)
            .where(
              and(
                eq(complianceDocument.companyId, companyId),
                inArray(complianceDocument.kind, storableKinds),
                isNull(complianceDocument.supersededBy),
              ),
            );
  } catch (error) {
    captureError(error, { companyId, stage: "compliance-gate" });
    return { available: false, expired: [], missing: [] };
  }

  const onDay = complianceDay(asOf);
  const expired: ExpiredComplianceDocument[] = [];
  const missing: string[] = [];

  for (const kind of requiredKinds) {
    const ofKind = rows.filter((row) => row.kind === kind);
    if (ofKind.length === 0) {
      missing.push(kind);
      continue;
    }
    if (ofKind.some((row) => !complianceHasLapsed(row.expiresOn, onDay))) {
      continue;
    }
    // Every one of them has lapsed. Report the latest expiry.
    const latest = ofKind.reduce((best, row) => ((row.expiresOn ?? "") > (best.expiresOn ?? "") ? row : best));
    expired.push({
      kind,
      label: complianceKindLabel(kind),
      documentLabel: latest.label,
      expiresOn: latest.expiresOn!,
    });
  }

  return { available: true, expired, missing };
};

/**
 * Which document kinds block a submission for this company (FR-032a).
 *
 * ONE BODY, ONE CALL SITE, and as of migration 0056 it reads the company
 * column rather than a code default — the seam's promise kept. A company that
 * has designated NONE has nothing to verify and submits freely; that is
 * FR-032a's own words ("only designated kinds block a submission") and not an
 * oversight to be tightened into a mandatory list.
 *
 * A company row that cannot be read falls back to FR-032a's DEFAULT rather
 * than to the empty set, which is the safe direction: the gate then finds
 * those kinds missing and refuses, instead of letting an unreadable settings
 * row wave a submission through.
 */
export async function requiredDocumentKindsFor(
  tx: DatabaseTransaction,
  companyId: string,
): Promise<readonly string[]> {
  const [row] = await tx
    .select({ kinds: company.bidRequiredDocumentKinds })
    .from(company)
    .where(eq(company.id, companyId))
    .limit(1);
  return row?.kinds ?? DEFAULT_BID_REQUIRED_DOCUMENT_KINDS;
}
