import { sql } from "drizzle-orm";
import { check, date, index, integer, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { COMPLIANCE_DOCUMENT_KINDS, COMPLIANCE_EXPIRY_THRESHOLD_DAYS } from "./compliance-kind";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

export {
  COMPLIANCE_DOCUMENT_KINDS,
  COMPLIANCE_EXPIRY_THRESHOLD_DAYS,
  DEFAULT_BID_REQUIRED_DOCUMENT_KINDS,
  complianceKindLabel,
  type BidRequiredDocumentKind,
  type ComplianceDocumentKind,
  type ComplianceExpiryThresholdDays,
} from "./compliance-kind";

/**
 * THE COMPLIANCE VAULT (T093/T094, migration 0056, data-model.md section 5).
 *
 * A general contractor will not accept a bid from a subcontractor who cannot
 * produce proof of insurance, a W-9, a licence and -- separately from the
 * certificate -- the additional-insured endorsement their subcontract
 * requires. Those documents expire, and the sub finds out at the worst
 * possible moment: after the bid is in, sometimes after the award. US4's
 * whole job is that there is one place holding the current versions, with
 * warning before anything lapses.
 *
 * TWO PROPERTIES THIS SCHEMA IS BUILT AROUND, both of which have a wrong
 * version that looks tidier:
 *
 *   1. SUPERSEDE, NEVER OVERWRITE. Replacing a lapsed certificate writes a
 *      NEW row and points the old one at it (`superseded_by`). The expired
 *      certificate is not stale data to be cleaned up: it is the record of
 *      what was true between its issue and expiry dates, and that is exactly
 *      the question a general contractor's audit asks after a claim -- "what
 *      cover was in force on the day of the loss?". An UPDATE in place
 *      answers it with today's policy and destroys the evidence.
 *
 *   2. THE ENDORSEMENT IS ITS OWN ROW, not a flag on the certificate. See
 *      ./compliance-kind.ts, which owns that argument along with the enum.
 *
 * `expires_on` IS NULLABLE, and the null means "does not expire" rather than
 * "unknown". A W-9 has no expiry; a licence and a certificate do. The expiry
 * sweep and the submission gate both read a null as in force, which is
 * correct for the W-9 and is the reason `label` and `issued_on` carry the
 * burden of saying which document this actually is.
 */

/**
 * data-model.md "compliance_document".
 *
 * `storage_key` IS CONSTRAINED TO THIS TENANT'S OWN PREFIX BY THE DATABASE,
 * not only by the domain layer. The shared R2 bucket has no row-level
 * security -- `${companyId}/${purpose}/${uuid}-name` is the only isolation
 * objects get (src/lib/storage-keys.ts) -- and compliance documents are the
 * worst possible thing to leak across tenants: a competitor's policy numbers,
 * limits, carrier and licence. `assertOwnedStorageKey` guards every write in
 * src/modules/compliance, and the CHECK below guards every writer that has
 * not been written yet.
 */
export const complianceDocument = tenantTable(
  "compliance_document",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: COMPLIANCE_DOCUMENT_KINDS }).notNull(),
    /** What this document IS, in the contractor's own words -- "General liability 2026-27", "TX roofing registration". Printed everywhere the kind alone would be ambiguous, because a company holds several certificates at once. */
    label: text("label").notNull(),
    /** The carrier, agency or authority that issued it. */
    issuer: text("issuer"),
    /** Policy number, licence number, EMR year -- whatever the issuer numbers it by. */
    reference: text("reference"),
    issuedOn: date("issued_on"),
    /**
     * The last day the document is in force. NULL means it does not expire.
     *
     * A document is IN FORCE ON its expiry date and lapses the day after --
     * a certificate reading "valid through 1 March" covers the 1st. Both the
     * submission gate and the expiry sweep read it that way, and both are
     * driven a day either side of the line.
     */
    expiresOn: date("expires_on"),
    /** The R2 object, under this company's own prefix. NULL when the contractor has recorded the fact but not yet attached the file -- the vault says so in pencil rather than refusing the record. */
    storageKey: text("storage_key"),
    notes: text("notes"),
    /**
     * The replacement, once one is filed. Set together with `superseded_at`
     * and never cleared.
     *
     * A REAL FOREIGN KEY, added in migration 0057. data-model.md section 5
     * calls this "(nullable self reference)" and 0056 shipped it as a bare
     * uuid with three CHECKs and an index around it -- so a dangling pointer
     * inserted cleanly, and the row it was written on then vanished from the
     * gate, the sweep and the vault (all three exclude `superseded_by is not
     * null`) while pointing at nothing. The failure mode is a WRONGFUL
     * REFUSAL: a designated kind reported missing because its only live
     * document was retired in favour of a document that does not exist. This
     * chain is more load-bearing than the storage key, whose rule the same
     * migration header argued belonged in the database because it "covers
     * every writer nobody has written yet".
     *
     * NO CASCADE, deliberately: `deleteComplianceDocument` already refuses
     * both ends of a chain, and the database refusing it too is the same
     * answer from the layer that cannot be bypassed.
     */
    supersededBy: uuid("superseded_by").references((): AnyPgColumn => complianceDocument.id),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUser.id),
  },
  (t) => [
    index("compliance_document_company_id_idx").on(t.companyId),
    /** The gate's query shape: one company's documents of the designated kinds. */
    index("compliance_document_company_kind_idx").on(t.companyId, t.kind),
    /** The expiry sweep's scan: everything with a date, soonest first, across tenants. */
    index("compliance_document_expires_on_idx").on(t.expiresOn),
    index("compliance_document_created_by_idx").on(t.createdBy),
    index("compliance_document_superseded_by_idx").on(t.supersededBy),
    // Derived from the enum rather than restated beside it, through
    // `sql.raw` for the reason given on the notice table's threshold CHECK.
    // Every kind is a compile-time literal of `[a-z_]+`.
    check("compliance_document_kind_check", sql`${t.kind} in (${sql.raw(COMPLIANCE_DOCUMENT_KINDS.map((kind) => `'${kind}'`).join(", "))})`),
    /**
     * A label of nothing but whitespace is not a label. `btrim(x)` strips
     * SPACES ONLY, so the 0056 form of this accepted a tab, and the domain's
     * `z.string().trim().min(1)` refused it -- a backstop quietly narrower
     * than the guard in front of it. Corrected in migration 0057 with the
     * whitespace set spelled out -- as a POSIX class rather than as an escape
     * string, so the migration file carries no control characters of its own
     * (src/db/migrations-encoding.test.ts).
     */
    check("compliance_document_label_check", sql`${t.label} !~ '^[[:space:]]*$'`),
    /** A document that expired before it was issued is a typo, and it would read as lapsed forever. */
    check(
      "compliance_document_dates_check",
      sql`${t.expiresOn} is null or ${t.issuedOn} is null or ${t.expiresOn} >= ${t.issuedOn}`,
    ),
    /** Superseded means both halves or neither: a replacement nobody can date is not a record of when it happened. */
    check(
      "compliance_document_superseded_check",
      sql`(${t.supersededBy} is null) = (${t.supersededAt} is null)`,
    ),
    /** A document cannot supersede itself -- that is an overwrite wearing the vocabulary of a supersession. */
    check("compliance_document_self_supersede_check", sql`${t.supersededBy} is null or ${t.supersededBy} <> ${t.id}`),
    /**
     * The R2 tenant prefix, enforced at the database. See this table's
     * docstring.
     *
     * THE PREFIX IS NOT THE WHOLE RULE, which is what migration 0057
     * corrected. `like <company>/document/%` accepted
     * `<company>/document/` (an empty object name) and
     * `<company>/document/../../<other company>/document/x` -- a key that
     * satisfies the prefix and resolves outside it. `assertOwnedStorageKey`
     * refuses both, so nothing reachable through the product could store
     * either; what was wrong is that this constraint claimed to cover the
     * writer nobody has written yet and did not. `_%` demands at least one
     * character after the prefix, and the four `not like` arms refuse a `..`
     * or `.` segment anywhere in the remainder.
     */
    check(
      "compliance_document_storage_key_check",
      sql`${t.storageKey} is null or (${t.storageKey} like ${t.companyId}::text || '/document/_%' and ${t.storageKey} not like '%/../%' and ${t.storageKey} not like '%/..' and ${t.storageKey} not like '%/./%' and ${t.storageKey} not like '%/.')`,
    ),
  ],
);
export type ComplianceDocument = typeof complianceDocument.$inferSelect;

/**
 * ONE NOTICE PER DOCUMENT PER THRESHOLD (T096, contracts/events.md:
 * "Idempotent per document per threshold -- a re-run must not re-notify").
 *
 * THE UNIQUE INDEX IS THE IDEMPOTENCE, not a flag the sweep remembers to
 * check. The alternative -- a "narrowest threshold already notified" column
 * on the document -- reads the same on a whiteboard and is not the same
 * thing: two cron deliveries that overlap (Inngest retries, a manual
 * re-trigger during an incident) both read the column, both find it unset and
 * both notify. `insert ... on conflict do nothing` against this index has
 * exactly one winner however many runs are in flight, and the sweep's own
 * dedupe becomes an optimisation rather than the guarantee.
 *
 * WHY IT CARRIES `expires_on`. A notice row is a record of a warning that was
 * sent, and the warning said a date. Keeping the date makes the row
 * self-describing in an audit trail, and it is what distinguishes "we warned
 * about the certificate expiring in March" from a bare (document, 30) pair
 * that means nothing once the certificate has been renewed. When a
 * contractor CORRECTS an expiry date, `src/modules/compliance` clears this
 * document's notices, because the thresholds are about a date that has
 * changed -- a superseded document keeps its notices, because that document's
 * expiry has not changed at all.
 */
export const complianceDocumentNotice = tenantTable(
  "compliance_document_notice",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    complianceDocumentId: uuid("compliance_document_id")
      .notNull()
      .references(() => complianceDocument.id),
    /** 60, 30 or 7 -- FR-032's thresholds, pinned by CHECK so a sweep that computed a fourth number is refused rather than recording a notice nobody can interpret. */
    thresholdDays: integer("threshold_days").notNull(),
    /** The expiry date this notice warned about. */
    expiresOn: date("expires_on").notNull(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("compliance_document_notice_company_id_idx").on(t.companyId),
    /** THE idempotence guarantee. Also the FK's supporting index, `compliance_document_id` leading. */
    uniqueIndex("compliance_document_notice_document_threshold_unique").on(t.complianceDocumentId, t.thresholdDays),
    check(
      "compliance_document_notice_threshold_check",
      // `sql.raw`, not an interpolated value: drizzle-kit renders an
      // interpolated value as a BIND PARAMETER, and a CHECK constraint
      // emitted as `threshold_days in ($1, $2, $3)` is not a constraint at
      // all. Every input here is a compile-time integer constant from
      // ./compliance-kind.ts.
      sql`${t.thresholdDays} in (${sql.raw(COMPLIANCE_EXPIRY_THRESHOLD_DAYS.join(", "))})`,
    ),
  ],
);
export type ComplianceDocumentNotice = typeof complianceDocumentNotice.$inferSelect;
