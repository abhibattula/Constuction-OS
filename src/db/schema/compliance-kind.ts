/**
 * The compliance vault's vocabulary (data-model.md section 5, FR-030,
 * FR-031, FR-032, FR-032a) — the document kinds, the set a company requires
 * before a bid may be submitted, and the days-before-expiry a warning is
 * raised at.
 *
 * WHY IT LIVES IN ITS OWN MODULE, exactly as `./line-type.ts` does and for
 * exactly the same reason. Two schema modules need these names:
 * `compliance.ts` declares the table whose `kind` column they constrain, and
 * `company.ts` declares the column that DESIGNATES a subset of them. But
 * `compliance.ts` is a `tenantTable`, so it imports `./tenant`, and `tenant`
 * imports `company` — so putting the arrays in `compliance.ts` and reading
 * them from `company.ts` makes the three modules mutually recursive. A cycle
 * over `const` arrays happens to work under today's module order and is one
 * import away from a temporal-dead-zone crash at schema load. Restating the
 * seven literals in two files is how the two come to disagree about what an
 * `additional_insured_endorsement` is. A leaf module rules out both.
 *
 * THE ENDORSEMENT IS ITS OWN KIND, AND THAT IS THE POINT (FR-031,
 * research.md). A certificate of insurance does not itself confer
 * additional-insured status; an endorsement on the underlying policy does
 * (CG 20 10 for ongoing operations, CG 20 37 for completed operations), and
 * a general contractor's subcontract requires the endorsement by form
 * number. An ACORD 25 certificate that merely NAMES the GC in its
 * description box is the single most common reason a subcontractor is
 * bounced off a bidder list. Modelling the two as one field -- a boolean on
 * the certificate, say -- would let a contractor believe they are covered
 * when they are not, and would give this product no way to say the
 * endorsement itself is present, whose it is, or when it expires.
 */

/**
 * `compliance_document.kind`. Verbatim from data-model.md section 5.
 *
 * `other` is here because a general contractor's prequalification packet asks
 * for things nobody enumerated -- a drug-testing policy, an EMR letter, a
 * union agreement -- and a vault that cannot hold them sends the contractor
 * back to email. It is deliberately NOT in the default designated set,
 * because a kind whose meaning is "something else" makes a poor blocker: the
 * refusal can only say "No other document is on file", which names nothing
 * to go and get.
 *
 * A COMPANY MAY STILL DESIGNATE IT, and this sentence used to say it could
 * not. The settings page draws a checkbox for all seven kinds,
 * `setBidRequiredDocumentKinds` accepts all seven and
 * `company_bid_required_document_kinds_check` accepts all seven -- so a
 * contractor who ticks `other` gets exactly the weak refusal above. That is
 * a capability with a cost rather than a hole (a GC prequal packet really
 * does ask for things nobody enumerated), and the honest thing is to say so
 * here rather than to claim a restriction three layers of code do not
 * enforce. Recorded in docs/known-limitations.md 12.6.
 */
export const COMPLIANCE_DOCUMENT_KINDS = [
  "insurance_certificate",
  "additional_insured_endorsement",
  "w9",
  "license",
  "safety_rating",
  "bonding_capacity",
  "other",
] as const;
export type ComplianceDocumentKind = (typeof COMPLIANCE_DOCUMENT_KINDS)[number];

/**
 * FR-032a's default designation: the kinds that block a submission until a
 * company says otherwise. "Only designated kinds block a submission; the
 * designation is a company setting, because what a general contractor demands
 * varies by contractor and by market."
 *
 * This array IS the `company.bid_required_document_kinds` column default in
 * migration 0056 -- the two are held equal by a catalog-driven test rather
 * than by anyone remembering, because a column default that drifts from the
 * documented default is a silent change to what every new company must prove.
 *
 * `additional_insured_endorsement` is on this list SEPARATELY from the
 * certificate; see this module's docstring for why that is not pedantry.
 */
export const DEFAULT_BID_REQUIRED_DOCUMENT_KINDS = [
  "insurance_certificate",
  "additional_insured_endorsement",
  "w9",
  "license",
] as const;
export type BidRequiredDocumentKind = (typeof DEFAULT_BID_REQUIRED_DOCUMENT_KINDS)[number];

/**
 * FR-032: "System MUST warn of expiring compliance documents at 60, 30 and 7
 * days before expiry."
 *
 * Ordered widest first, which is the order the sweep evaluates them in: a
 * document 58 days out is inside the 60-day window and outside the 30-day
 * one, so the APPLICABLE threshold is the narrowest window it has entered,
 * and the first match walking this array from the narrow end is it. The array
 * is also mirrored by a CHECK on `compliance_document_notice.threshold_days`,
 * so a sweep that computed a fourth number is refused by the database rather
 * than quietly recording a notice nobody can interpret.
 */
export const COMPLIANCE_EXPIRY_THRESHOLD_DAYS = [60, 30, 7] as const;
export type ComplianceExpiryThresholdDays = (typeof COMPLIANCE_EXPIRY_THRESHOLD_DAYS)[number];

/**
 * Human wording for every kind. A domain refusal, and every surface, names
 * what is required rather than a raw enum (contracts/api.md section 2's error
 * contract).
 *
 * IT LIVES BESIDE THE ENUM because it is the same vocabulary: a kind added to
 * the array above without a sentence here would print as an underscored
 * identifier on a settings page and inside a refusal, which is the failure
 * this pairing exists to make obvious in one diff.
 */
const KIND_LABELS: Record<string, string> = {
  insurance_certificate: "certificate of insurance",
  additional_insured_endorsement: "additional-insured endorsement",
  w9: "tax identification (W-9)",
  license: "contractor licence",
  safety_rating: "safety rating",
  bonding_capacity: "bonding capacity letter",
  other: "other document",
};

/** `insurance_certificate` -> "certificate of insurance"; anything unrecognised falls back to the key with its underscores opened out. */
export function complianceKindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind.replace(/_/g, " ");
}
