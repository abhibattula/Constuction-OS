// SERVER-ONLY MODULE: writes to the database via a caller-supplied
// transaction. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, eq } from "drizzle-orm";
import type { DatabaseTransaction } from "@/db";
import { customer } from "@/db/schema/customer";
import { smsOptOutRegistry, type SmsOptOutSource } from "@/db/schema/opt-out";
import { writeAudit } from "@/modules/audit";

/**
 * Durable phone-number opt-out registry (code review fix round 1, CRITICAL
 * 2). See src/db/schema/opt-out.ts's docstring for why `customer.sms_opt_
 * out` alone is not sufficient — this module is the SINGLE place that
 * reads/writes the registry; every other module (`crm/leads.ts`'s
 * `createLead`, `jobs/sms.ts`'s send gates and STOP handling) goes through
 * these two functions rather than querying `sms_opt_out_registry` directly.
 */

/** True when `phoneFingerprint` (bare normalized digits — `normalizePhoneDigits`'s output, NEVER the `phone:`-prefixed `dedupe_fingerprint` form) is registered opted-out for this company. */
export async function isPhoneOptedOut(tx: DatabaseTransaction, companyId: string, phoneFingerprint: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: smsOptOutRegistry.id })
    .from(smsOptOutRegistry)
    .where(and(eq(smsOptOutRegistry.companyId, companyId), eq(smsOptOutRegistry.phoneFingerprint, phoneFingerprint)))
    .limit(1);
  return Boolean(row);
}

/**
 * Records STOP (or a staff-recorded manual opt-out) durably — "STOP always
 * wins," structurally: upserts the registry row (survives across every
 * future customer record this phone number will ever touch, unlike a
 * per-customer-row flag) AND flips `sms_opt_out = true` on EVERY existing
 * customer row sharing this fingerprint in this company (not `limit(1)` —
 * `createLead`'s "never silent-merge" policy means multiple customer rows
 * can legitimately share one phone number). Each flipped row gets its own
 * audit entry. Idempotent (a repeat STOP for an already-registered number
 * updates `opted_out_at`/`source` and is a no-op on any customer row
 * already `sms_opt_out = true`).
 */
export async function recordPhoneOptOut(
  tx: DatabaseTransaction,
  companyId: string,
  phoneFingerprint: string,
  source: SmsOptOutSource,
): Promise<void> {
  await tx
    .insert(smsOptOutRegistry)
    .values({ companyId, phoneFingerprint, source })
    .onConflictDoUpdate({
      target: [smsOptOutRegistry.companyId, smsOptOutRegistry.phoneFingerprint],
      set: { optedOutAt: new Date(), source },
    });

  const dedupeFingerprint = `phone:${phoneFingerprint}`;
  const updated = await tx
    .update(customer)
    .set({ smsOptOut: true })
    .where(and(eq(customer.companyId, companyId), eq(customer.dedupeFingerprint, dedupeFingerprint), eq(customer.smsOptOut, false)))
    .returning({ id: customer.id });

  for (const row of updated) {
    await writeAudit(tx, {
      companyId,
      entityType: "customer",
      entityId: row.id,
      action: "sms_opted_out",
      newValue: { source, phoneFingerprint },
    });
  }
}
