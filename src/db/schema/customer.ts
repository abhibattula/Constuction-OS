import { sql } from "drizzle-orm";
import { boolean, check, index, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";

/** `customer.sms_consent_basis` — how SMS consent was obtained, or `none`. */
export const CUSTOMER_SMS_CONSENT_BASES = ["web_form", "verbal", "none"] as const;
export type CustomerSmsConsentBasis = (typeof CUSTOMER_SMS_CONSENT_BASES)[number];

/**
 * CRM spine root (data-model.md "CRM spine"). Soft-delete (`deleted_at`):
 * customers can be removed from active views without losing the audit
 * trail or breaking FKs from properties/leads that reference them.
 *
 * `dedupe_fingerprint` (normalized phone/email) feeds merge SUGGESTIONS
 * only (FR-017) — merges themselves are human-confirmed and logged, not
 * performed by this schema.
 */
export const customer = tenantTable(
  "customer",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    primaryName: text("primary_name").notNull(),
    secondaryName: text("secondary_name"),
    email: text("email"),
    phone: text("phone"),
    billingAddress: text("billing_address"),
    notes: text("notes"),
    smsOptOut: boolean("sms_opt_out").notNull().default(false),
    smsConsentBasis: text("sms_consent_basis", { enum: CUSTOMER_SMS_CONSENT_BASES }),
    dedupeFingerprint: text("dedupe_fingerprint"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("customer_company_dedupe_fingerprint_idx").on(t.companyId, t.dedupeFingerprint),
    check(
      "customer_sms_consent_basis_check",
      sql`${t.smsConsentBasis} in ('web_form', 'verbal', 'none')`,
    ),
  ],
);
