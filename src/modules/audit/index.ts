// SERVER-ONLY MODULE: writes to the database via a caller-supplied
// transaction. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import type { DatabaseTransaction } from "@/db";
import { auditLog } from "@/db/schema/audit";

/**
 * Fields accepted by `writeAudit`. `companyId` is required (not derived
 * from the transaction) because RLS's `WITH CHECK` only verifies the value
 * written matches the active tenant context — it does not supply one.
 */
export interface WriteAuditParams {
  companyId: string;
  entityType: string;
  entityId: string;
  action: string;
  /** Omit for system-initiated actions with no human actor. */
  actorUserId?: string | null;
  /**
   * Who acted (polish audit M8), in `proposal_event.actor`'s vocabulary:
   * `"homeowner" | "system" | "user:<id>"`. Usually omitted — it defaults
   * to `user:<actorUserId>` when one is given, else `"system"`. Pass
   * `"homeowner"` explicitly from the share-surface call sites (contract
   * signed/declined, payment created, ...), which have no `app_user` to
   * point at but are emphatically NOT system actions.
   */
  actor?: "homeowner" | "system" | `user:${string}`;
  previousValue?: unknown;
  newValue?: unknown;
}

/**
 * Append an `audit_log` row (constitution VII). Designed to be called
 * INSIDE the same transaction as the mutation it documents — pass the
 * `tx` handle `withCompany(companyId, async (tx) => { ...mutate...;
 * await writeAudit(tx, {...}); })` yields, so the audit row and the
 * mutation it describes commit or roll back together.
 *
 * The table is append-only at the database layer (see
 * src/db/schema/audit.ts): no application code, including this helper,
 * can update or delete a row once written.
 */
export async function writeAudit(tx: DatabaseTransaction, params: WriteAuditParams): Promise<void> {
  await tx.insert(auditLog).values({
    companyId: params.companyId,
    entityType: params.entityType,
    entityId: params.entityId,
    action: params.action,
    actorUserId: params.actorUserId ?? null,
    actor: params.actor ?? (params.actorUserId ? `user:${params.actorUserId}` : "system"),
    previousValue: params.previousValue ?? null,
    newValue: params.newValue ?? null,
  });
}
