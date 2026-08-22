import { sql } from "drizzle-orm";
import { bigint, boolean, check, date, index, integer, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { estimate } from "./estimate";
import { lead } from "./lead";
import { opportunity } from "./opportunity";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/**
 * Commercial bidding (data-model.md section 4) — the four tables that turn a
 * priced estimate into a document a general contractor will accept and a
 * subcontractor is bound by.
 *
 * A BID IS NOT A PROPOSAL, AND THE SCHEMA IS WHERE THAT STOPS BEING A
 * SENTENCE (FR-029a). `proposal` carries `share_token`, `approved_by`,
 * `payment_schedule` and a `signature_record` child; nothing here carries any
 * of them, and nothing here ever should. A GC does not click a link and
 * e-sign; they take the number into a bid tab against three competitors. The
 * structural test in src/modules/bidding/no-proposal-affordance.test.ts
 * derives the tables of this surface FROM THE CATALOG (bid_package plus every
 * table with a foreign key to it) rather than from a list, so a fifth table
 * added later is covered the day it exists.
 *
 * WHAT ARRIVED LATER, AND WHAT IS STILL NOT HERE:
 *
 *   - `bid_package.opportunity_id` LANDED in migration 0053 with the
 *     `opportunity` table itself (group H, T083). It waited because a uuid
 *     column pointing at a table that does not exist is not a reference, it
 *     is a hope; the column and its foreign key were declared together, in
 *     the migration that could declare both.
 *   - The company setting designating which compliance document kinds block a
 *     submission (FR-032a) is still outstanding. That is migration 0054's,
 *     alongside `compliance_document` itself; until then the submit gate
 *     reads the default set from code and REFUSES rather than passing a check
 *     it cannot actually perform. See src/modules/bidding/compliance.ts.
 */

/**
 * `bid_package.status` — data-model.md's state machine, in full:
 *
 *   invited -> bidding | no_bid ; bidding -> priced ;
 *   priced  -> submitted | missed ; submitted -> awarded | lost | no_decision
 *
 * `missed` is entered when `due_at` passes with nothing submitted. It is a
 * DIFFERENT fact from `no_bid` (FR-028): one is a deadline the company let go
 * by, the other is a decision it made, and a pipeline that conflates them
 * cannot tell a contractor which of the two they have a problem with.
 *
 * The three outcome values are statuses AND the `outcome` column's values.
 * That duplication is deliberate (data-model.md names both) and is held
 * consistent by a CHECK rather than by convention: `outcome` is null exactly
 * while the status is not one of the three, and equals the status otherwise.
 */
export const BID_PACKAGE_STATUSES = [
  "invited",
  "bidding",
  "priced",
  "submitted",
  "missed",
  "no_bid",
  "awarded",
  "lost",
  "no_decision",
] as const;
export type BidPackageStatus = (typeof BID_PACKAGE_STATUSES)[number];

/** The three terminal outcomes a submitted package can reach (FR-029b). */
export const BID_OUTCOMES = ["awarded", "lost", "no_decision"] as const;
export type BidOutcome = (typeof BID_OUTCOMES)[number];

/**
 * `scope_statement.kind` — the four collections a bid's scope statement is
 * made of (data-model.md). Rows, not free text, so each is individually
 * reorderable and each prints as its own list on the document.
 *
 * These four are not interchangeable prose. An EXCLUSION is what the sub is
 * not doing, and is the single most-read paragraph of any subcontractor bid;
 * a CLARIFICATION is a reading of an ambiguous drawing; an ASSUMPTION is a
 * fact the price depends on that nobody has confirmed. Merging them would
 * lose exactly the distinction a GC levelling three bids is looking for.
 */
export const SCOPE_STATEMENT_KINDS = ["inclusion", "exclusion", "clarification", "assumption"] as const;
export type ScopeStatementKind = (typeof SCOPE_STATEMENT_KINDS)[number];

/** `bid_delivery.method` — how the document reached the GC. A download is recorded as fully as an email is, so "what did we send them, and when" has one answer (FR-029d/FR-029e). */
export const BID_DELIVERY_METHODS = ["download", "email"] as const;
export type BidDeliveryMethod = (typeof BID_DELIVERY_METHODS)[number];

/** `bid_delivery.delivery_status` — `recorded` (a download happened), `sent` (an email left), `failed` (it did not, and FR-029e says the sub must be told). */
export const BID_DELIVERY_STATUSES = ["recorded", "sent", "failed"] as const;
export type BidDeliveryStatus = (typeof BID_DELIVERY_STATUSES)[number];

/**
 * data-model.md "bid_package". The record of one invitation to bid, from the
 * invitation through to what the general contractor decided.
 *
 * `due_at` IS NOT NULLABLE, and is `timestamptz` rather than `date`. FR-028
 * says the system MUST record the due date AND TIME; a commercial bid is due
 * at 2pm, and a package whose deadline the product does not know is a package
 * the FR-028 sweep cannot mark `missed` — that automation exists precisely so
 * that nobody has to notice.
 *
 * `subcontract_value_cents` is `bigint`, the only money column in this schema
 * that is not `integer`. Every other cents column on this product measures
 * one residential roof and cannot approach int4's ceiling; a commercial
 * subcontract can. 2147483647 cents is $21,474,836.47, an ordinary number on
 * a large commercial project, and a figure TRANSCRIBED FROM A SIGNED
 * SUBCONTRACT that silently overflows is the worst kind of money defect.
 */
export const bidPackage = tenantTable(
  "bid_package",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null until an approved estimate is attached (`attachEstimate`) — the moment the package becomes `priced`. */
    estimateId: uuid("estimate_id").references(() => estimate.id),
    leadId: uuid("lead_id").references(() => lead.id),
    /**
     * The public solicitation this package was created from (T083,
     * data-model.md). Null for a package recorded by hand or created from a
     * lead. Set by `recordOpportunityDecision`'s `pursue` branch, which
     * carries `official_url` and `due_at` across with it.
     */
    opportunityId: uuid("opportunity_id").references(() => opportunity.id),
    generalContractorName: text("general_contractor_name").notNull(),
    projectName: text("project_name").notNull(),
    /** FR-034's link back to the public posting, carried across when a package is created from an accepted opportunity. */
    officialUrl: text("official_url"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: BID_PACKAGE_STATUSES }).notNull().default("invited"),
    /** Required by CHECK when `status = 'no_bid'` — a declined invitation with no reason teaches the company nothing next quarter. */
    bidNoBidReason: text("bid_no_bid_reason"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    submittedBy: uuid("submitted_by").references(() => appUser.id),
    outcome: text("outcome", { enum: BID_OUTCOMES }),
    outcomeRecordedAt: timestamp("outcome_recorded_at", { withTimezone: true }),
    /** FR-029b: the value of the subcontract the GC sent back. RECORDED, never generated — this product does not draft a subcontract. */
    subcontractValueCents: bigint("subcontract_value_cents", { mode: "number" }),
    subcontractExecutedOn: date("subcontract_executed_on"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUser.id),
  },
  (t) => [
    index("bid_package_company_id_idx").on(t.companyId),
    /** The FR-028 deadline sweep's query shape: one company's packages, soonest deadline first. */
    index("bid_package_company_due_idx").on(t.companyId, t.dueAt),
    index("bid_package_estimate_id_idx").on(t.estimateId),
    index("bid_package_lead_id_idx").on(t.leadId),
    index("bid_package_opportunity_id_idx").on(t.opportunityId),
    index("bid_package_submitted_by_idx").on(t.submittedBy),
    index("bid_package_created_by_idx").on(t.createdBy),
    check(
      "bid_package_status_check",
      sql`${t.status} in ('invited', 'bidding', 'priced', 'submitted', 'missed', 'no_bid', 'awarded', 'lost', 'no_decision')`,
    ),
    check("bid_package_gc_name_check", sql`length(btrim(${t.generalContractorName})) > 0`),
    check("bid_package_project_name_check", sql`length(btrim(${t.projectName})) > 0`),
    check(
      "bid_package_no_bid_reason_check",
      sql`${t.status} <> 'no_bid' or (${t.bidNoBidReason} is not null and length(btrim(${t.bidNoBidReason})) > 0)`,
    ),
    /**
     * A submitted package HAS a submission, and an unsubmitted one has none.
     * Both directions, because FR-029 makes the submission record permanent:
     * a `submitted` row with a null `submitted_at` is a bid nobody can prove
     * was sent, and a `submitted_at` on an `invited` row is a bid the product
     * claims to have sent and never did.
     */
    check(
      "bid_package_submission_check",
      sql`(${t.status} in ('submitted', 'awarded', 'lost', 'no_decision')) = (${t.submittedAt} is not null)`,
    ),
    check("bid_package_submitted_by_check", sql`(${t.submittedAt} is not null) = (${t.submittedBy} is not null)`),
    /** `outcome` and `status` are two names for one fact; this is what keeps them from ever disagreeing. */
    check(
      "bid_package_outcome_check",
      sql`case when ${t.status} in ('awarded', 'lost', 'no_decision')
            then ${t.outcome} = ${t.status} and ${t.outcomeRecordedAt} is not null
            else ${t.outcome} is null and ${t.outcomeRecordedAt} is null end`,
    ),
    /** A subcontract exists only where a bid was won. Nothing else may carry one, whatever writes it. */
    check(
      "bid_package_subcontract_check",
      sql`(${t.subcontractValueCents} is null and ${t.subcontractExecutedOn} is null) or ${t.status} = 'awarded'`,
    ),
    check(
      "bid_package_subcontract_value_check",
      sql`${t.subcontractValueCents} is null or ${t.subcontractValueCents} >= 0`,
    ),
  ],
);
export type BidPackage = typeof bidPackage.$inferSelect;

/**
 * data-model.md "scope_statement" — inclusions, exclusions, clarifications
 * and assumptions as ORDERED ROWS.
 *
 * `position` has no positivity CHECK, deliberately. Reordering a collection
 * under `scope_statement_package_kind_position_unique` has to park the rows
 * out of the way before it can assign their new numbers (the same shape
 * `assembly_item_assembly_position_unique` forces, migration 0044), and it
 * parks them at negative positions inside the transaction. A CHECK forbidding
 * that would make nothing safer; it would only make the reorder impossible
 * and push ordering back into a guard somebody has to remember.
 *
 * The unique index itself is the point: a writer that appends without
 * consulting the rows already there fails on its second row, whoever wrote it
 * and whenever they added it. A test catches the writers it was told about.
 *
 * A STATEMENT BELONGS TO ONE PACKAGE, FOR EVER, and that is a decision rather
 * than an oversight. `bid_package_id` is `NOT NULL` and there is no library
 * table, so a subcontractor's standard exclusions are copied onto each package
 * rather than shared by it. The alternative — one row several packages point
 * at — collides with FR-029: editing that row would rewrite what every
 * submitted bid holding it says was sent. data-model.md said "reused across
 * packages" and has been corrected to say copy (G1 review, M9); the template
 * library and its copy-on-add action are tasks.md T071a.
 */
export const scopeStatement = tenantTable(
  "scope_statement",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bidPackageId: uuid("bid_package_id")
      .notNull()
      .references(() => bidPackage.id),
    kind: text("kind", { enum: SCOPE_STATEMENT_KINDS }).notNull(),
    position: integer("position").notNull(),
    body: text("body").notNull(),
  },
  (t) => [
    index("scope_statement_company_id_idx").on(t.companyId),
    index("scope_statement_bid_package_id_idx").on(t.bidPackageId),
    uniqueIndex("scope_statement_package_kind_position_unique").on(t.bidPackageId, t.kind, t.position),
    check("scope_statement_kind_check", sql`${t.kind} in ('inclusion', 'exclusion', 'clarification', 'assumption')`),
    check("scope_statement_body_check", sql`length(btrim(${t.body})) > 0`),
  ],
);
export type ScopeStatement = typeof scopeStatement.$inferSelect;

/**
 * data-model.md "bid_addendum" — what the GC changed after the invitation
 * went out, and whether this company has said it has read it.
 *
 * `number` IS TEXT, not an integer. General contractors number addenda "1",
 * "2", "2A", "3R"; a schema that can hold only an integer cannot record the
 * addendum a sub was actually sent, which means the sub cannot acknowledge
 * it, which means either the submission is blocked forever or the
 * acknowledgement printed on the bid names the wrong document. Uniqueness per
 * package is what the number has to give (FR-025), and text gives that.
 *
 * `recorded_after_submission` is FR-028a's whole point, as a column rather
 * than a derivation. A GC issuing an addendum after bids are in is the NORMAL
 * case, not an error: the submission stands, this row records that a late
 * change arrived, and the sub decides whether to submit a revised bid.
 * Deriving it from `received_at > submitted_at` would silently change its
 * answer for every historical row the day someone re-times a submission.
 */
export const bidAddendum = tenantTable(
  "bid_addendum",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bidPackageId: uuid("bid_package_id")
      .notNull()
      .references(() => bidPackage.id),
    number: text("number").notNull(),
    /** The date the GC put on it. Nullable: plenty of addenda arrive as an email with no date on the document itself. */
    issuedOn: date("issued_on"),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    summary: text("summary").notNull(),
    /** Tenant-prefixed storage key for the addendum document itself. Nullable — the record of the change is what gates submission, not the PDF. */
    documentStorageKey: text("document_storage_key"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    acknowledgedBy: uuid("acknowledged_by").references(() => appUser.id),
    /**
     * FR-026, and it is a LIVE flag rather than a historical note. Set when the
     * addendum arrived after the estimate had already been priced — the number
     * on the bid predates the change, so somebody has to decide whether it
     * still holds — and CLEARED by `attachEstimate` when a new approved
     * estimate lands, because that is the moment the re-pricing happened.
     *
     * The docstring used to describe the column in the other sense ("arrived
     * after pricing", a fact that never stops being true) while FR-026 asked
     * for the first, and nothing anywhere cleared it: an estimator who took the
     * addendum, re-priced and re-attached still had a package that said it
     * needed re-pricing, for ever (G1 review, M1). The historical fact lives in
     * the `bid_addendum/recorded` and `bid_addendum/reprice_cleared` audit
     * rows, which is where a fact that was true once belongs.
     */
    requiresReprice: boolean("requires_reprice").notNull().default(false),
    /** FR-028a: set when the addendum arrived after the bid was submitted. Records; never invalidates. */
    recordedAfterSubmission: boolean("recorded_after_submission").notNull().default(false),
  },
  (t) => [
    index("bid_addendum_company_id_idx").on(t.companyId),
    index("bid_addendum_bid_package_id_idx").on(t.bidPackageId),
    index("bid_addendum_acknowledged_by_idx").on(t.acknowledgedBy),
    uniqueIndex("bid_addendum_package_number_unique").on(t.bidPackageId, t.number),
    check("bid_addendum_number_check", sql`length(btrim(${t.number})) > 0`),
    check("bid_addendum_summary_check", sql`length(btrim(${t.summary})) > 0`),
    /** An acknowledgement is a person saying they have read it. Both halves, or neither. */
    check("bid_addendum_acknowledged_check", sql`(${t.acknowledgedAt} is not null) = (${t.acknowledgedBy} is not null)`),
  ],
);
export type BidAddendum = typeof bidAddendum.$inferSelect;

/**
 * data-model.md "bid_delivery" — APPEND-ONLY (enforced by trigger in
 * migration 0051, the same two-layer REVOKE-plus-trigger shape
 * `audit_log`/`proposal_event`/`job_actuals` already use).
 *
 * A row is an ATTEMPT, not a mutable state. An email that leaves and later
 * bounces is two rows, not one row edited: FR-029e says a bid believed sent
 * and never received is indistinguishable from a missed deadline, and the
 * only record that can tell those two apart afterwards is one that still
 * holds what was believed at the time.
 *
 * `document_hash` is what makes FR-029's permanent record mean something: it
 * pins WHICH document went, so "we sent them the revised bid" is checkable
 * rather than asserted.
 */
export const bidDelivery = tenantTable(
  "bid_delivery",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bidPackageId: uuid("bid_package_id")
      .notNull()
      .references(() => bidPackage.id),
    method: text("method", { enum: BID_DELIVERY_METHODS }).notNull(),
    /** Required by CHECK for `email`, meaningless for `download`. */
    recipient: text("recipient"),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow().notNull(),
    documentHash: text("document_hash").notNull(),
    deliveryStatus: text("delivery_status", { enum: BID_DELIVERY_STATUSES }).notNull(),
    failureReason: text("failure_reason"),
    /** Null for a system-initiated retry; set for anything a person did. */
    sentBy: uuid("sent_by").references(() => appUser.id),
    /**
     * The email provider's own message identifier (migration 0052, T074).
     * Append-only plus at-least-once delivery of provider outcomes means a
     * replayed outcome would append a SECOND row for the SAME message and the
     * history would double-count; this is what there is to dedupe against,
     * and `bid_delivery_package_provider_ref_unique` is the dedupe. Null
     * wherever there is no provider message: every download, every
     * human-recorded email, and a provider call that failed before it was
     * assigned an id.
     */
    providerRef: text("provider_ref"),
  },
  (t) => [
    index("bid_delivery_company_id_idx").on(t.companyId),
    index("bid_delivery_bid_package_id_idx").on(t.bidPackageId),
    index("bid_delivery_sent_by_idx").on(t.sentBy),
    uniqueIndex("bid_delivery_package_provider_ref_unique")
      .on(t.bidPackageId, t.providerRef)
      .where(sql`${t.providerRef} is not null`),
    check("bid_delivery_method_check", sql`${t.method} in ('download', 'email')`),
    check("bid_delivery_status_check", sql`${t.deliveryStatus} in ('recorded', 'sent', 'failed')`),
    check(
      "bid_delivery_recipient_check",
      sql`${t.method} <> 'email' or (${t.recipient} is not null and length(btrim(${t.recipient})) > 0)`,
    ),
    /** A failure names its reason, and nothing else carries one — an unexplained `failed` row is the state FR-029e exists to prevent. */
    check("bid_delivery_failure_reason_check", sql`(${t.deliveryStatus} = 'failed') = (${t.failureReason} is not null)`),
    check("bid_delivery_document_hash_check", sql`length(btrim(${t.documentHash})) > 0`),
  ],
);
export type BidDelivery = typeof bidDelivery.$inferSelect;
