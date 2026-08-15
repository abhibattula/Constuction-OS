import { sql } from "drizzle-orm";
import { check, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";

/** `sms_opt_out_registry.source` — STOP (carrier-mandated keyword, automated) vs a staff-recorded manual opt-out. */
export const SMS_OPT_OUT_SOURCES = ["stop", "manual"] as const;
export type SmsOptOutSource = (typeof SMS_OPT_OUT_SOURCES)[number];

/**
 * Durable, phone-number-keyed opt-out registry (code review fix round 1,
 * CRITICAL 2 — group-M-brief.md's "STOP always wins" was previously
 * per-CUSTOMER-ROW only: `customer.sms_opt_out` lives on a row that is
 * NEVER reused across intakes (createLead always inserts a fresh customer,
 * per FR-017's "dedupe-suggest, never silent-merge") and is DROPPED by a
 * merge that doesn't happen to pick the opted-out row as primary. A STOP
 * therefore did not reliably survive a second lead from the SAME phone
 * number, or a merge — violating the constitutional "STOP always wins."
 *
 * This table is the independent, durable source of truth for "is THIS
 * phone number opted out for THIS company," keyed on the same normalized
 * digits `src/modules/crm/dedupe.ts`'s `normalizePhoneDigits` produces —
 * NOT on any customer row's id, so it survives every future customer
 * record this number will ever touch. `src/modules/crm/optout.ts`'s
 * `recordPhoneOptOut`/`isPhoneOptedOut` are the only readers/writers;
 * every outbound-send gate (src/jobs/sms.ts's `queueOutboundMessageTx`)
 * and `createLead` (src/modules/crm/leads.ts) consult it directly, in
 * addition to (never instead of) the per-customer `sms_opt_out` mirror
 * column, which stays for cheap/simple per-row display.
 */
export const smsOptOutRegistry = tenantTable(
  "sms_opt_out_registry",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Bare normalized digits (`normalizePhoneDigits`'s output) — never the `phone:`-prefixed `dedupe_fingerprint` form, since this table is phone-only by definition. */
    phoneFingerprint: text("phone_fingerprint").notNull(),
    optedOutAt: timestamp("opted_out_at", { withTimezone: true }).notNull().defaultNow(),
    source: text("source", { enum: SMS_OPT_OUT_SOURCES }).notNull(),
  },
  (t) => [
    uniqueIndex("sms_opt_out_registry_company_fingerprint_unique").on(t.companyId, t.phoneFingerprint),
    check("sms_opt_out_registry_source_check", sql`${t.source} in ('stop', 'manual')`),
  ],
);
