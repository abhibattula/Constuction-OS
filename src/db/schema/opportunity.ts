import { sql } from "drizzle-orm";
import { boolean, check, date, index, jsonb, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bidPackage } from "./bidding";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/**
 * Public bid opportunities (data-model.md section 6) — the work-finding
 * channel, and the part of this feature with the hardest legal edges.
 *
 * THE REGISTRY IS THE ENFORCEMENT POINT, NOT A CONVENTION (FR-037).
 * `opportunity_source` is the "explicit, recorded list of approved sources,
 * where each entry states the basis on which access is permitted". Retrieval
 * ITERATES this table; there is no ad-hoc fetch path anywhere in the module,
 * and `access_basis` is `NOT NULL` with a non-empty CHECK because a source
 * whose permission nobody wrote down is a source nobody checked. Adding a row
 * is a deliberate act, and it is only half of what a source needs: the other
 * half is an adapter registered in code under the same key, whose pinned
 * origin the row's `base_url` must match (src/integrations/opportunity-sources).
 * Neither lock opens the other.
 *
 * NO PRIVATE BID NETWORK IS INGESTED, IN ANY FORM (research.md D14). No
 * crawler, no headless browser, and nothing here ever holds a contractor's
 * credentials — `opportunity_source` has no secret column and must never grow
 * one. The major private networks prohibit automated collection in
 * near-identical terms; hiQ v. LinkedIn settled the computer-crime question
 * and LinkedIn still won on breach of contract. The practical risk is worse
 * than the legal one: logging in as a customer to pull their bid board gets
 * THEIR account banned.
 *
 * RETRIEVAL IS ON DEMAND AND NOTHING IS EVER DELETED (FR-033/FR-033a/FR-036).
 * A refresh happens in the request that serves the opportunities view; there
 * is no cron. An opportunity absent from its source on a later pass is marked
 * withdrawn, never removed, so the bid/no-bid decision recorded against it
 * survives the solicitation closing.
 */

/** `opportunity_decision.decision` — the two halves of a bid/no-bid call (FR-035). */
export const OPPORTUNITY_DECISIONS = ["pursue", "no_bid"] as const;
export type OpportunityDecision = (typeof OPPORTUNITY_DECISIONS)[number];

/**
 * data-model.md "opportunity_source" — the FR-037 approved-source registry,
 * with the access basis carried AS DATA rather than as a comment somebody
 * wrote once.
 *
 * `access_basis` is free text on purpose: "published daily bulk extract, no
 * key required, publisher directs high-volume consumers here" is the kind of
 * sentence that has to survive being read by a lawyer two years from now, and
 * an enum would have flattened it into a word. What is NOT free is whether it
 * is present.
 *
 * `base_url` must be `https://`. It is the only URL the retrieval path will
 * ever fetch, and the adapter registered under `key` additionally pins the
 * origin it is allowed to carry — a company that edited this column to point
 * the federal adapter at some other host would be ingesting from a source
 * absent from the approved list, which is exactly what FR-037 forbids.
 *
 * TENANT-SCOPED, deliberately. data-model.md's closing paragraph says every
 * new table carries `company_id` under RLS, and the consequence is right: the
 * approved list is per company, so enabling a source is a decision a company
 * makes and a record it keeps, rather than a global switch one tenant flips
 * for everyone.
 */
export const opportunitySource = tenantTable(
  "opportunity_source",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Stable identifier the code-side adapter registry is keyed by. A row whose key has no adapter is unreachable, and reported as such. */
    key: text("key").notNull(),
    /** What the source is called on the surfaces, so FR-038's "name the source" has something to print. */
    name: text("name").notNull(),
    /** WHY access is permitted: public API, published bulk extract, open-data portal. Required. */
    accessBasis: text("access_basis").notNull(),
    baseUrl: text("base_url").notNull(),
    enabled: boolean("enabled").notNull().default(true),

    // --- Per-source retrieval state (migration 0054) -----------------------
    //
    // FR-033b says the view must show when the list was last retrieved, "so a
    // contractor is never misled about how current it is", and the obvious
    // reading -- `max(opportunity.retrieved_at)` -- lies in exactly the case
    // that matters. A refresh that ran and matched nothing leaves no row to
    // carry a timestamp, so the surface would say "never retrieved" about a
    // list it had just refreshed, and a contractor would refresh again.
    //
    // The same three columns are what make T082's per-source failure DURABLE
    // rather than something only the request that failed could see: the next
    // page load still says which source is down and since when, instead of
    // quietly showing a shorter list.
    /** When a refresh last TRIED this source, whatever came of it. */
    lastAttemptedAt: timestamp("last_attempted_at", { withTimezone: true }),
    /** When a refresh last read this source successfully. What the view prints as "last retrieved". */
    lastSucceededAt: timestamp("last_succeeded_at", { withTimezone: true }),
    /** Why the last attempt failed, or null when it did not. Cleared on the next success -- it describes the LAST attempt, not the history. */
    lastError: text("last_error"),
  },
  (t) => [
    index("opportunity_source_company_id_idx").on(t.companyId),
    uniqueIndex("opportunity_source_company_key_unique").on(t.companyId, t.key),
    check("opportunity_source_key_check", sql`length(btrim(${t.key})) > 0`),
    check("opportunity_source_name_check", sql`length(btrim(${t.name})) > 0`),
    /** FR-037's "each entry states the basis on which access is permitted", as a constraint rather than a hope. */
    check("opportunity_source_access_basis_check", sql`length(btrim(${t.accessBasis})) > 0`),
    check("opportunity_source_base_url_check", sql`${t.baseUrl} like 'https://%'`),
    /** A recorded failure belongs to an attempt, and a success is an attempt too. */
    check(
      "opportunity_source_attempt_check",
      sql`(${t.lastError} is null or ${t.lastAttemptedAt} is not null)
          and (${t.lastSucceededAt} is null or ${t.lastAttemptedAt} is not null)`,
    ),
  ],
);
export type OpportunitySource = typeof opportunitySource.$inferSelect;

/**
 * data-model.md "opportunity" — one public solicitation, as retrieved.
 *
 * `official_url` IS NOT NULLABLE AND MUST BE `https://` (FR-034, SC-007:
 * "100% of presented opportunities carry a working link to their official
 * public source"). A test can assert that of the rows it happens to create;
 * this asserts it of every row anything will ever write, including a future
 * adapter nobody has written yet. A record of a public solicitation that
 * cannot be traced back to the public solicitation is a rumour, and it is
 * the one thing a contractor must be able to check before they spend a week
 * pricing it.
 *
 * `place_of_performance` is the human-readable string the source published;
 * `place_of_performance_state` and `place_of_performance_county` are the
 * NORMALISED forms the service-area matcher reads. Two columns rather than
 * one because matching a configured service area against free text means
 * guessing, and a guess here silently hides work a contractor could have bid
 * or shows them work six states away. The county form is `ST:County` (see
 * `company.service_area_counties`) because "Washington County" exists in
 * thirty states.
 *
 * `withdrawn_at` and `withdrawn_observed_at` are two different facts, which
 * is why FR-036 names them separately: the first is when the product recorded
 * the withdrawal, the second is the retrieval pass whose result implied it.
 * They are close together in wall-clock time and they are not the same claim,
 * and it is the SECOND one the surface shows, because "we looked at 09:14 and
 * it was gone" is what a contractor needs to judge.
 */
export const opportunity = tenantTable(
  "opportunity",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The `opportunity_source.key` this came from. A plain text column and
     * NOT a foreign key, deliberately: FR-033a retains opportunities and
     * their decisions indefinitely, and a company that removes a source from
     * its approved list must not thereby be blocked from removing it, nor
     * lose the bidding history it already recorded. The registry governs what
     * can be FETCHED; it does not own what was already retrieved.
     */
    sourceKey: text("source_key").notNull(),
    /** The source's own identifier for this solicitation. Unique per source per company — the upsert key. */
    externalId: text("external_id").notNull(),
    title: text("title").notNull(),
    /** The issuing agency. Required: it is the party the bid goes to, and it stands in the general contractor's place when a pursue decision creates a package. */
    agency: text("agency").notNull(),
    naicsCode: text("naics_code"),
    /** As published, for reading. */
    placeOfPerformance: text("place_of_performance"),
    /** Normalised for matching: two-letter USPS state code, upper case. */
    placeOfPerformanceState: text("place_of_performance_state"),
    /** Normalised for matching: `ST:County Name`. */
    placeOfPerformanceCounty: text("place_of_performance_county"),
    postedOn: date("posted_on"),
    /**
     * The response deadline, where the source published one. NULLABLE, and
     * that nullability is load-bearing rather than lax: plenty of notices
     * (sources sought, presolicitations) carry no deadline at all, and
     * `bid_package.due_at` is NOT NULL, so a pursue decision on one of these
     * is refused by name rather than filled in with a guessed date.
     */
    dueAt: timestamp("due_at", { withTimezone: true }),
    /** FR-034. Required, and https. */
    officialUrl: text("official_url").notNull(),
    /** Exactly what the source published, kept so a later parser change can be checked against what actually arrived. */
    rawPayload: jsonb("raw_payload"),
    /** FR-033b: when this row was last seen at its source. What the view prints. */
    retrievedAt: timestamp("retrieved_at", { withTimezone: true }).defaultNow().notNull(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawnObservedAt: timestamp("withdrawn_observed_at", { withTimezone: true }),
  },
  (t) => [
    index("opportunity_company_id_idx").on(t.companyId),
    /** The refresh pass's query shape: one company's rows for one source. */
    index("opportunity_company_source_idx").on(t.companyId, t.sourceKey),
    uniqueIndex("opportunity_company_source_external_unique").on(t.companyId, t.sourceKey, t.externalId),
    check("opportunity_source_key_present_check", sql`length(btrim(${t.sourceKey})) > 0`),
    check("opportunity_external_id_check", sql`length(btrim(${t.externalId})) > 0`),
    check("opportunity_title_check", sql`length(btrim(${t.title})) > 0`),
    check("opportunity_agency_check", sql`length(btrim(${t.agency})) > 0`),
    /** SC-007, at the database. Nothing can store an opportunity that does not link back to its public source. */
    check("opportunity_official_url_check", sql`${t.officialUrl} like 'https://%'`),
    /** FR-036: withdrawn means both halves, or neither — a withdrawal nobody can date is not a record of when it was observed. */
    check(
      "opportunity_withdrawn_check",
      sql`(${t.withdrawnAt} is null) = (${t.withdrawnObservedAt} is null)`,
    ),
  ],
);
export type Opportunity = typeof opportunity.$inferSelect;

/**
 * data-model.md "opportunity_decision" — the bid/no-bid call, retained
 * indefinitely including after the solicitation closes (FR-033a, FR-035).
 *
 * ONE DECISION PER OPPORTUNITY, enforced by a unique index rather than by a
 * guard somebody has to remember. A decision is a commitment of the company's
 * attention, `pursue` creates a bid package, and a second `pursue` would
 * create a second package against the same solicitation — the same shape of
 * defect a replayed transition causes in the bidding module, and the same
 * answer: refuse it, naming what was already decided and when.
 *
 * `reason` is required for `no_bid` (FR-035 "with a reason") and optional for
 * `pursue`, because the reason a company DID bid something is the bid.
 */
export const opportunityDecision = tenantTable(
  "opportunity_decision",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    opportunityId: uuid("opportunity_id")
      .notNull()
      .references(() => opportunity.id),
    decision: text("decision", { enum: OPPORTUNITY_DECISIONS }).notNull(),
    reason: text("reason"),
    decidedBy: uuid("decided_by")
      .notNull()
      .references(() => appUser.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }).defaultNow().notNull(),
    /** Set when a `pursue` decision created the package. Null on `no_bid`, by CHECK. */
    bidPackageId: uuid("bid_package_id").references(() => bidPackage.id),
  },
  (t) => [
    index("opportunity_decision_company_id_idx").on(t.companyId),
    uniqueIndex("opportunity_decision_opportunity_unique").on(t.opportunityId),
    index("opportunity_decision_decided_by_idx").on(t.decidedBy),
    index("opportunity_decision_bid_package_id_idx").on(t.bidPackageId),
    check("opportunity_decision_check", sql`${t.decision} in ('pursue', 'no_bid')`),
    check(
      "opportunity_decision_reason_check",
      sql`${t.decision} <> 'no_bid' or (${t.reason} is not null and length(btrim(${t.reason})) > 0)`,
    ),
    /** A package comes from a pursue decision and from nothing else. */
    check(
      "opportunity_decision_package_check",
      sql`${t.bidPackageId} is null or ${t.decision} = 'pursue'`,
    ),
  ],
);
export type OpportunityDecisionRow = typeof opportunityDecision.$inferSelect;
