import { sql } from "drizzle-orm";
import { boolean, check, integer, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { COMPLIANCE_DOCUMENT_KINDS, DEFAULT_BID_REQUIRED_DOCUMENT_KINDS } from "./compliance-kind";
import {
  ESTIMATE_OVERHEAD_METHODS,
  ESTIMATE_PRICING_MODES,
  ESTIMATE_PROFIT_METHODS,
  ESTIMATE_TAX_BASES,
} from "./pricing";
import { appUserRole } from "./roles";

/** `company.deposit_type` — flat cents amount or a percentage of contract price. */
export const COMPANY_DEPOSIT_TYPES = ["flat", "percent"] as const;
export type CompanyDepositType = (typeof COMPANY_DEPOSIT_TYPES)[number];

/** `company.assignment_rule` — how new leads are assigned to sales users. */
export const COMPANY_ASSIGNMENT_RULES = ["round_robin", "fixed"] as const;
export type CompanyAssignmentRule = (typeof COMPANY_ASSIGNMENT_RULES)[number];

/**
 * `company.sign_verification_mode` — mirrors `signature_record.
 * verification_mode`'s vocabulary (src/db/schema/contract.ts's
 * `SIGNATURE_VERIFICATION_MODES`), declared independently here rather than
 * imported from contract.ts to keep `company` (foundational, referenced by
 * nearly everything) from depending on a downstream domain table. Hardened
 * with an explicit enum + CHECK (group-K-brief.md, T048) — previously a
 * bare `text` column with no DB-level validation, even though
 * src/modules/contract/otp.ts's mode dispatch (`stub` vs `otp_sms` vs
 * `otp_email`) depends on it never holding any other value.
 */
export const COMPANY_SIGN_VERIFICATION_MODES = ["stub", "otp_sms", "otp_email"] as const;
export type CompanySignVerificationMode = (typeof COMPANY_SIGN_VERIFICATION_MODES)[number];

/**
 * The tenant root. Every tenant table references `company.id` via the
 * `company_id` column added by `tenantTable(...)` (see `tenant.ts`).
 *
 * `company` itself is not a tenant table (it has no `company_id`), but it
 * still carries an RLS policy so the non-privileged `app_user` role can only
 * see/write the single row matching the current tenant context
 * (`app.company_id`). Cross-company lookups (login-time `clerk_org_id`
 * mapping, provisioning, system jobs) run outside `withCompany(...)` as the
 * connection's own role and are therefore not subject to this policy.
 *
 * Settings columns (data-model.md "company: Settings"): all nullable except
 * where a spec default is given, so a freshly provisioned company (before
 * the owner visits Settings) has sane fallbacks applied in application code
 * rather than a required onboarding step. Money fields are integer cents
 * (`deposit_value`); rate fields are basis points (`tax_rate_bps`,
 * `default_markup_bps`) per the project-wide money convention.
 */
export const company = pgTable(
  "company",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    /**
     * Clerk organization backing this company (null until provisioned with
     * Clerk keys present — see scripts/provision-company.ts).
     */
    clerkOrgId: text("clerk_org_id").unique(),
    /**
     * "stub": signature OTP is always `0000`, flagged in the audit trail
     * (beta default). "live": real OTP delivery. Mirrors the
     * SIGN_VERIFICATION_MODE env default in src/lib/env.ts.
     */
    signVerificationMode: text("sign_verification_mode", { enum: COMPANY_SIGN_VERIFICATION_MODES })
      .notNull()
      .default("stub"),

    // --- Settings (T015) ---------------------------------------------------
    depositType: text("deposit_type", { enum: COMPANY_DEPOSIT_TYPES }),
    depositValue: integer("deposit_value"),
    taxRateBps: integer("tax_rate_bps"),
    defaultMarkupBps: integer("default_markup_bps"),
    proposalExpiryDays: integer("proposal_expiry_days").notNull().default(30),
    ackMessageTemplate: text("ack_message_template"),
    financingEnabled: boolean("financing_enabled").notNull().default(false),
    termsText: text("terms_text"),
    assignmentRule: text("assignment_rule", { enum: COMPANY_ASSIGNMENT_RULES }),
    logoUrl: text("logo_url"),
    brandColor: text("brand_color"),

    // --- Messaging (T059/T060/T061, data-model.md "Integration refs: twilio_number?") ---
    /**
     * Per-company Twilio sender number (E.164), set once by Settings >
     * Messaging (T061) — research.md D6 / docs/ops/10dlc.md: "one platform
     * campaign for the beta with per-company sender numbers."
     * `sendOutboundMessage` (src/jobs/sms.ts) refuses to send without this
     * set.
     *
     * Polish audit C1: `company_twilio_number_unique` (partial unique index
     * below) makes it PHYSICALLY impossible for a second tenant to claim
     * another tenant's sender number — inbound SMS is routed cross-tenant by
     * this column (src/jobs/sms.ts `handleInboundMessage`), so a duplicate
     * claim would thread another company's homeowner replies (and STOP
     * opt-outs) into the wrong tenant. The settings action additionally
     * validates E.164 shape and, when Twilio is configured, verifies the
     * number is actually provisioned on the platform account.
     */
    twilioNumber: text("twilio_number"),
    /**
     * TRUE quiet hours — the window during which NON-transactional sends
     * are BLOCKED — "HH:MM" 24h local-time strings (group-M-brief.md
     * binding decision 5). Default 21:00-08:00 (an overnight wrap, the
     * TCPA-conventional "don't text at night" window — src/jobs/sms.ts's
     * `isWithinQuietHours` handles the wrap).
     *
     * Code review fix round 1, IMPORTANT 5: this column previously stored
     * the ALLOWED-to-send window (inverted from what "quiet hours" means
     * everywhere else — TCPA/CTIA usage, this codebase's own docs/ops/
     * 10dlc.md, and the Settings > Messaging UI's own labels) — a company
     * naturally entering "21:00 to 08:00" meaning "don't text me then"
     * would have been silently interpreted as the OPPOSITE: "only send
     * between 9pm and 8am." Flipped storage + `isWithinQuietHours`'s sense
     * so the column name, the UI label, and the behavior all agree — the
     * safer fix for TCPA-adjacent behavior, since it holds even if a caller
     * never reads the corrected UI copy. See the migration for the
     * accompanying backfill of any row still holding the OLD literal
     * default (08:00/21:00 under the old, inverted meaning).
     *
     * KNOWN LIMITATION (documented, not silently assumed): this slice has
     * no per-company timezone column, so src/jobs/sms.ts interprets these
     * strings against UTC, not a real local timezone — acceptable for the
     * beta (quiet hours gate NON-transactional sends only; ack SMS, FR-003's
     * 2-minute SLA, is transactional/24-7 and never checks this). A future
     * slice should add `company.timezone` and interpret these properly.
     */
    quietHoursStart: text("quiet_hours_start").notNull().default("21:00"),
    quietHoursEnd: text("quiet_hours_end").notNull().default("08:00"),
    /**
     * `assignment_rule = 'fixed'`'s target user (group-M-brief.md binding
     * decision 3: "'fixed' = company default assignee column, add if
     * missing"). Deliberately a BARE uuid, no `.references()` FK — company
     * is a foundational table nearly everything else depends on, and adding
     * a forward reference to `app_user` here would create a real import
     * cycle (company -> user -> tenant -> company, since `tenantTable`
     * lives in tenant.ts which company.ts itself defines); the same
     * reasoning `COMPANY_SIGN_VERIFICATION_MODES`'s docstring above gives
     * for not importing contract.ts. Validity is an application-layer
     * concern (settings/messaging's action validates the selected user is a
     * `sales`/`owner_office` member of this company before saving).
     */
    defaultAssigneeUserId: uuid("default_assignee_user_id"),
    /**
     * Round-robin rotation cursor (group-M-brief.md binding decision 3:
     * "persist rotation cursor on company") — the last-assigned user's id.
     * `src/modules/crm/assignment.ts` picks the NEXT active sales user after
     * this one (ordered, wrapping) on every new lead. Bare uuid, same
     * no-FK reasoning as `defaultAssigneeUserId` above.
     */
    assignmentRotationCursor: uuid("assignment_rotation_cursor"),

    /**
     * T078 (SC-002): whether AI drafting is DEFAULT-ON for this company's
     * eligible estimates. Starts false; may only be enabled once the
     * company's latest acceptance rollup meets the >=80% SC-002 gate —
     * enforced in the DOMAIN layer (src/modules/ai/rollup.ts's
     * `setAiDraftingDefaultOn`), not just the settings UI. Manual "Draft
     * with AI" stays available regardless of this flag.
     */
    aiDraftingDefaultOn: boolean("ai_drafting_default_on").notNull().default(false),

    // --- Stripe Connect (T050, data-model.md "Integration refs: stripe_account_id?") ---
    /** Standard Connect account id (`acct_...`) — set once by `POST /settings/payments` (src/app/(office)/settings/payments/actions.ts) the first time an owner starts onboarding. Never cleared afterward (a company keeps the same connected account across re-onboarding attempts). */
    stripeAccountId: text("stripe_account_id"),
    /**
     * Cached mirror of the connected account's `charges_enabled`/
     * `details_submitted` flags (Stripe Account object) — refreshed by
     * `account.updated` webhook events (src/jobs/payments.ts's
     * `runAccountUpdated`) and by an explicit "refresh status" action on the
     * settings page (an Account retrieve call). `stripe_status_refreshed_at`
     * records when that cache was last known-fresh, so the settings UI can
     * show "as of ..." rather than implying it is always live. Direct-charge
     * PaymentIntents (src/modules/payment/pay.ts) require `charges_enabled`
     * before they will attempt to create one — never inferred from
     * `stripe_account_id` merely being present, since a Standard account
     * can exist long before Stripe finishes verifying it.
     */
    stripeChargesEnabled: boolean("stripe_charges_enabled").notNull().default(false),
    stripeDetailsSubmitted: boolean("stripe_details_submitted").notNull().default(false),
    stripeStatusRefreshedAt: timestamp("stripe_status_refreshed_at", { withTimezone: true }),
    /**
     * Basis points of every deposit PaymentIntent's amount the platform
     * retains as Stripe's direct-charge `application_fee_amount`
     * (data-model.md payment rules: "0 during founding cohort" — hence the
     * default). Fed straight into src/modules/payment/deposit.ts's
     * `computeApplicationFeeCents`.
     */
    applicationFeeBps: integer("application_fee_bps").notNull().default(0),

    // --- Estimate-level pricing defaults (feature 002, migration 0050) ------
    //
    // THESE SEED A NEW ESTIMATE AND NOTHING ELSE. Every one of them is
    // copied onto `estimate` at creation and read from there afterwards, the
    // pattern `tax_rate_bps` already uses — FR-021a's "existing estimates
    // MUST retain the pricing mode they were created under" is that
    // snapshot, not a rule anyone has to remember. A company that changes
    // its overhead rate today does not reprice a bid it submitted last week.
    //
    // Neutral-defaulted for FR-038b: a company that never visits the pricing
    // settings creates estimates that price exactly as they did before this
    // feature.
    pricingMode: text("pricing_mode", { enum: ESTIMATE_PRICING_MODES }).notNull().default("line_markup"),
    overheadMethod: text("overhead_method", { enum: ESTIMATE_OVERHEAD_METHODS }).notNull().default("none"),
    overheadRateCentsPerHour: integer("overhead_rate_cents_per_hour").notNull().default(0),
    overheadBps: integer("overhead_bps").notNull().default(0),
    profitMethod: text("profit_method", { enum: ESTIMATE_PROFIT_METHODS }).notNull().default("markup"),
    profitBps: integer("profit_bps").notNull().default(0),
    contingencyBps: integer("contingency_bps").notNull().default(0),
    taxBasis: text("tax_basis", { enum: ESTIMATE_TAX_BASES }).notNull().default("full_subtotal"),

    // --- Public bid opportunities (feature 002, migration 0053) -----------
    //
    // FR-033d: "System MUST let a company configure its SERVICE AREA as a set
    // of states and/or counties, and its TRADE CLASSIFICATION. Both are
    // required before opportunities can be matched; an unconfigured company
    // MUST be told what to configure rather than shown an empty list with no
    // explanation."
    //
    // NULL means NOT CONFIGURED, and that is a different state from "matches
    // nothing" - the opportunities view reads the difference and says which of
    // the two settings is missing. An EMPTY array is refused by CHECK for the
    // same reason `condition_modifier.applies_to_kinds` refuses one: a list
    // that shrank to nothing would silently change meaning, and neither "all
    // states" nor "no states" is what deleting the last entry meant.
    /** Two-letter USPS state codes, upper case. */
    serviceAreaStates: text("service_area_states").array(),
    /**
     * Counties as `ST:County Name` - the state prefix is not decoration.
     * "Washington County" exists in thirty states, and a county list without
     * one would either hide work a contractor could bid or show them work
     * across the country. Validated at the settings action, which names the
     * format in its refusal.
     */
    serviceAreaCounties: text("service_area_counties").array(),
    /** NAICS codes the company bids under. Roofing is 238160 (research.md D13). */
    tradeClassificationCodes: text("trade_classification_codes").array(),

    // --- The compliance vault (feature 002, migration 0056) ---------------
    //
    // FR-032a: "System MUST let a company designate which document kinds are
    // REQUIRED TO SUBMIT A BID, defaulting to insurance certificate,
    // additional-insured endorsement, tax identification and licence. Only
    // designated kinds block a submission; the designation is a company
    // setting, because what a general contractor demands varies by contractor
    // and by market."
    //
    // AN EMPTY ARRAY IS LEGAL HERE, and that is the opposite of the rule the
    // three columns above spent migration 0055 enforcing. Read that
    // difference as the meaning of the column rather than as an
    // inconsistency: for a service area, `{}` sits between "everywhere" and
    // "nowhere" with nothing to say which, so it is refused. Here `{}` has
    // exactly one reading -- this company designates NO document as blocking,
    // so nothing about compliance stops a submission -- and it is a reading a
    // contractor is entitled to choose. A residential roofer who bids the
    // occasional commercial job through a GC who asks for nothing is not
    // misconfigured.
    //
    // NOT NULL WITH A DEFAULT rather than nullable, for the same reason: there
    // is no third state. FR-032a names a default, so "not configured" and
    // "configured to the default" are the same fact, and a nullable column
    // would have put a fallback branch in the one function the submit gate
    // depends on.
    /** The document kinds that block a bid submission for this company (FR-032a). Empty means none do. */
    bidRequiredDocumentKinds: text("bid_required_document_kinds")
      .array()
      .notNull()
      .default([...DEFAULT_BID_REQUIRED_DOCUMENT_KINDS]),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    // Polish audit C1: one sender number belongs to at most ONE company —
    // see the `twilioNumber` column docstring. Partial (NULLs excluded) so
    // companies without SMS configured don't collide on NULL.
    uniqueIndex("company_twilio_number_unique").on(t.twilioNumber).where(sql`${t.twilioNumber} is not null`),
    pgPolicy("company_tenant_isolation", {
      as: "permissive",
      for: "all",
      to: appUserRole,
      // Same shape as the tenant-isolation predicate in tenant.ts (see there
      // for why nullif), but compared against this table's own id.
      using: sql`id = nullif(current_setting('app.company_id', true), '')::uuid`,
      withCheck: sql`id = nullif(current_setting('app.company_id', true), '')::uuid`,
    }),
    check("company_deposit_type_check", sql`${t.depositType} in ('flat', 'percent')`),
    check(
      "company_assignment_rule_check",
      sql`${t.assignmentRule} in ('round_robin', 'fixed')`,
    ),
    check(
      "company_sign_verification_mode_check",
      sql`${t.signVerificationMode} in ('stub', 'otp_sms', 'otp_email')`,
    ),
    // --- Estimate-level pricing defaults (migration 0050) -------------------
    // The same constraints `estimate` carries, on the row those columns are
    // copied FROM. A default that cannot be stored on an estimate must not be
    // storable as the thing that seeds one.
    check("company_pricing_mode_check", sql`${t.pricingMode} in ('line_markup', 'cost_plus')`),
    check(
      "company_overhead_method_check",
      sql`${t.overheadMethod} in ('none', 'per_labor_hour', 'percent_of_cost')`,
    ),
    check("company_profit_method_check", sql`${t.profitMethod} in ('markup', 'margin')`),
    check("company_tax_basis_check", sql`${t.taxBasis} in ('full_subtotal', 'material_only', 'none')`),
    check(
      "company_pricing_rates_check",
      sql`${t.overheadRateCentsPerHour} >= 0 and ${t.overheadBps} >= 0 and ${t.profitBps} >= 0 and ${t.contingencyBps} >= 0`,
    ),
    check("company_margin_bound_check", sql`${t.profitMethod} <> 'margin' or ${t.profitBps} < 10000`),
    // --- Public bid opportunities (migration 0053, corrected by 0055) ------
    // Null (not configured) or a genuinely non-empty list.
    //
    // `cardinality`, NOT `array_length(x, 1)`, and the difference is the whole
    // constraint. `array_length('{}', 1)` is NULL rather than 0, `NULL > 0` is
    // NULL, and a CHECK PASSES on NULL -- so the predicate these three shipped
    // with in 0053 accepted the empty array it was written to refuse. Found by
    // applying the migration folder to a real PostgreSQL server and driving the
    // constraint, which is a thing no test in this suite was doing.
    // `cardinality('{}')` is 0, and `0 > 0` is false.
    check(
      "company_service_area_states_check",
      sql`${t.serviceAreaStates} is null or cardinality(${t.serviceAreaStates}) > 0`,
    ),
    check(
      "company_service_area_counties_check",
      sql`${t.serviceAreaCounties} is null or cardinality(${t.serviceAreaCounties}) > 0`,
    ),
    check(
      "company_trade_classification_codes_check",
      sql`${t.tradeClassificationCodes} is null or cardinality(${t.tradeClassificationCodes}) > 0`,
    ),
    // --- The compliance vault (migration 0056) -----------------------------
    // Every designated kind must be a real document kind. NO cardinality
    // check: `{}` is a legal designation here and means "nothing blocks a
    // submission" -- see the column's own docstring for why that is not the
    // rule the three columns above follow.
    //
    // `<@` is containment, so it accepts `{}` (the empty set is contained in
    // everything) and refuses a typo'd kind, which is the pair of answers
    // this column needs. A kind nobody can spell would designate a
    // requirement no document could ever satisfy, and every submission would
    // refuse naming a document that cannot exist.
    //
    // `sql.raw`, not interpolated values: drizzle-kit renders an interpolated
    // value as a BIND PARAMETER, and `<@ array[$1, $2, ...]` in a checked-in
    // migration is a constraint that constrains nothing. Every kind is a
    // compile-time literal from ./compliance-kind.ts.
    check(
      "company_bid_required_document_kinds_check",
      sql`${t.bidRequiredDocumentKinds} <@ array[${sql.raw(
        COMPLIANCE_DOCUMENT_KINDS.map((kind) => `'${kind}'`).join(", "),
      )}]::text[]`,
    ),
  ],
).enableRLS();
