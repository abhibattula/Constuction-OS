// SERVER-ONLY MODULE: writes to the database via a caller-supplied
// transaction. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, eq, sql } from "drizzle-orm";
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
  // Polish audit M10: the ORIGINAL opted_out_at is the TCPA-relevant
  // timestamp — a repeat STOP must never overwrite it (updated_at's
  // auto-bump is the "last seen" signal). The registry row itself gets an
  // audit entry; xmax = 0 distinguishes a genuinely-new registration from
  // a conflict-update so replays audit as `re_confirmed`, not a second
  // `opted_out`.
  // Pre-image for the re-confirm case (fix round 1, review finding 7):
  // read the existing registry row before the upsert so the audit records
  // what the repeat STOP replaced (source may change; opted_out_at never
  // does — that is the TCPA-relevant original timestamp).
  const [existingRegistryRow] = await tx
    .select({ id: smsOptOutRegistry.id, source: smsOptOutRegistry.source, optedOutAt: smsOptOutRegistry.optedOutAt })
    .from(smsOptOutRegistry)
    .where(and(eq(smsOptOutRegistry.companyId, companyId), eq(smsOptOutRegistry.phoneFingerprint, phoneFingerprint)))
    .limit(1)
    .for("update");

  const [registryRow] = await tx
    .insert(smsOptOutRegistry)
    .values({ companyId, phoneFingerprint, source })
    .onConflictDoUpdate({
      target: [smsOptOutRegistry.companyId, smsOptOutRegistry.phoneFingerprint],
      set: { source },
    })
    .returning({ id: smsOptOutRegistry.id, optedOutAt: smsOptOutRegistry.optedOutAt, inserted: sql<boolean>`(xmax = 0)` });

  if (registryRow) {
    await writeAudit(tx, {
      companyId,
      entityType: "sms_opt_out_registry",
      entityId: registryRow.id,
      action: registryRow.inserted ? "opted_out" : "opt_out_re_confirmed",
      previousValue: existingRegistryRow ? { source: existingRegistryRow.source, optedOutAt: existingRegistryRow.optedOutAt } : undefined,
      newValue: { phoneFingerprint, source, optedOutAt: registryRow.optedOutAt },
    });
  }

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
      // The guarded UPDATE's own predicate (sms_opt_out = false) is the
      // pre-image (fix round 1, review finding 7 rule).
      previousValue: { smsOptOut: false },
      newValue: { smsOptOut: true, source, phoneFingerprint },
    });
  }
}
