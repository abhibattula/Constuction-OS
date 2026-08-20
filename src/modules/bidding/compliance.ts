// SERVER-ONLY MODULE: reads the database via a caller-supplied transaction.
// Under plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import type { DatabaseTransaction } from "@/db";

/**
 * THE COMPLIANCE SEAM (T067, FR-032/FR-032a) — a bid submission has to answer
 * "is this company's insurance still in force?", and the table that would
 * answer it does not exist yet.
 *
 * `compliance_document` and the company setting that designates which of its
 * kinds block a submission are migration 0053's, in group I (tasks.md T093).
 * This module is the shape of the question, so that the moment those land the
 * gate is one function body away, and so that until they land the submit path
 * REFUSES rather than passing a check it cannot perform.
 *
 * WHY REFUSING IS THE RIGHT DEFAULT, and not merely the cautious one. The
 * alternative — return "nothing expired" while there is nothing to look at —
 * writes a `submitted` row asserting a check happened. A subcontractor whose
 * certificate lapsed in March would be told the product had verified it. A GC
 * who discovers an expired COI after award does not void the bid; they hold
 * the sub to the price and to the requirement, and the sub buys the coverage
 * at whatever it costs that week. That is the money this gate protects, and a
 * silent pass is the one outcome worse than a refusal a person can read.
 */

/**
 * FR-032a's default designation: the kinds that block a submission until a
 * company says otherwise. "Only designated kinds block a submission; the
 * designation is a company setting, because what a general contractor demands
 * varies by contractor and by market."
 *
 * `additional_insured_endorsement` is on this list SEPARATELY from the
 * certificate, and that is the point of data-model.md keeping them as two
 * kinds: a certificate of insurance does not itself confer additional-insured
 * status, an endorsement on the underlying policy does, and a GC's
 * subcontract requires the endorsement. Treating them as one field would let
 * a contractor submit believing they are covered when they are not.
 */
export const DEFAULT_BID_REQUIRED_DOCUMENT_KINDS = [
  "insurance_certificate",
  "additional_insured_endorsement",
  "w9",
  "license",
] as const;
export type BidRequiredDocumentKind = (typeof DEFAULT_BID_REQUIRED_DOCUMENT_KINDS)[number];

/** Human wording for a refusal. A domain refusal names what is required, never a raw enum (contracts/api.md section 2's error contract). */
const KIND_LABELS: Record<string, string> = {
  insurance_certificate: "certificate of insurance",
  additional_insured_endorsement: "additional-insured endorsement",
  w9: "tax identification (W-9)",
  license: "contractor licence",
  safety_rating: "safety rating",
  bonding_capacity: "bonding capacity letter",
};

/** `insurance_certificate` -> "certificate of insurance"; anything unrecognised falls back to the key with its underscores opened out. */
export function complianceKindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind.replace(/_/g, " ");
}

/** One designated-required document kind that is expired, and when it expired. */
export interface ExpiredComplianceDocument {
  kind: string;
  label: string;
  /** ISO date, as stored on `compliance_document.expires_on`. */
  expiresOn: string;
}

export interface ComplianceVerdict {
  /**
   * Was there a document store to consult AT ALL? False until group I ships
   * `compliance_document`. Distinct from "consulted it and found nothing
   * wrong", which is `available: true` with two empty lists — the whole
   * reason this is a tri-state rather than a boolean.
   */
  available: boolean;
  /** Designated-required kinds whose document has expired (FR-032). */
  expired: ExpiredComplianceDocument[];
  /** Designated-required kinds with no document on file at all — "required to submit a bid" (FR-032a) means it has to exist, not merely to be unexpired. */
  missing: string[];
}

/**
 * The seam itself. Group I replaces the default below with a reader over
 * `compliance_document`; the submit gate never changes.
 *
 * `asOf` is passed rather than read from the clock so expiry is evaluated
 * against the same instant the submission is stamped with, and so a test can
 * put a certificate a day either side of the line without sleeping.
 */
export type ComplianceGate = (
  tx: DatabaseTransaction,
  companyId: string,
  requiredKinds: readonly string[],
  asOf: Date,
) => Promise<ComplianceVerdict>;

/**
 * The shipped default until migration 0053: THERE IS NO STORE, and this says
 * so rather than reporting a clean bill of health.
 *
 * `submitBid` turns `available: false` plus a non-empty designated set into a
 * refusal naming the kinds it could not verify. A company that has designated
 * NO required kinds has nothing to verify and is unaffected — which is also
 * how the tests in this group exercise the rest of the gate.
 */
export const noComplianceStoreYet: ComplianceGate = async () => ({
  available: false,
  expired: [],
  missing: [],
});

/**
 * Which document kinds block a submission for this company (FR-032a).
 *
 * Reads the code default today. Migration 0053 adds the company column and
 * this function reads it instead — one body, one call site, and the submit
 * gate does not learn a new shape on that day.
 *
 * The `tx`/`companyId` parameters are unused NOW and present deliberately:
 * a signature that already takes what the real implementation needs is what
 * makes "replace the body" true rather than "replace the body and every
 * caller".
 */
export async function requiredDocumentKindsFor(
  _tx: DatabaseTransaction,
  _companyId: string,
): Promise<readonly string[]> {
  return DEFAULT_BID_REQUIRED_DOCUMENT_KINDS;
}
