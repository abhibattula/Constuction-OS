// SERVER-ONLY MODULE: writes to the database via a caller-supplied
// transaction. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, asc, eq } from "drizzle-orm";
import type { DatabaseTransaction } from "@/db";
import { company } from "@/db/schema/company";
import { lead } from "@/db/schema/lead";
import { appUser } from "@/db/schema/user";
import { writeAudit } from "@/modules/audit";

/**
 * Lead assignment (T059, group-M-brief.md binding decision 3): "round_robin
 * over active sales users per company — persist rotation cursor on
 * company; 'fixed' = company default assignee column." Called from
 * src/jobs/lead-created.ts's step 3, on an already-open `withCompany`
 * transaction (never opens its own — this is a pipeline STEP, not an
 * independent entry point).
 */

interface AssignmentCompanyRow {
  assignmentRule: (typeof company.$inferSelect)["assignmentRule"];
  defaultAssigneeUserId: string | null;
  assignmentRotationCursor: string | null;
}

/**
 * Resolves + persists the next assignee for `leadId` per `companyRow`'s
 * configured rule, updates `lead.assigned_user_id`, and audits the
 * assignment. Returns the assigned user id, or `null` when nothing could be
 * assigned (rule unconfigured, "fixed" with no default set, or
 * "round_robin" with zero active sales users) — an unassigned lead is a
 * normal, visible outcome (it shows up unassigned on the pipeline board for
 * a human to claim), never a thrown error.
 *
 * "Active sales users": every `app_user` row with `role = 'sales'` for this
 * company — `app_user` has no soft-delete column (T013's schema), so there
 * is no further activity filter to apply.
 */
export async function assignLead(tx: DatabaseTransaction, companyId: string, leadId: string, companyRow: AssignmentCompanyRow): Promise<string | null> {
  let nextUserId: string | null = null;

  if (companyRow.assignmentRule === "fixed") {
    nextUserId = companyRow.defaultAssigneeUserId;
  } else if (companyRow.assignmentRule === "round_robin") {
    const salesUsers = await tx
      .select({ id: appUser.id })
      .from(appUser)
      .where(and(eq(appUser.companyId, companyId), eq(appUser.role, "sales")))
      .orderBy(asc(appUser.createdAt), asc(appUser.id));

    if (salesUsers.length > 0) {
      const cursorIndex = companyRow.assignmentRotationCursor
        ? salesUsers.findIndex((u) => u.id === companyRow.assignmentRotationCursor)
        : -1;
      const next = salesUsers[(cursorIndex + 1) % salesUsers.length]!;
      nextUserId = next.id;
      await tx.update(company).set({ assignmentRotationCursor: next.id }).where(eq(company.id, companyId));
    }
  }
  // assignmentRule unset (null): no company rule configured yet — leave
  // unassigned rather than guessing; the office manually assigns via the
  // pipeline board (T062).

  if (nextUserId) {
    await tx.update(lead).set({ assignedUserId: nextUserId }).where(eq(lead.id, leadId));
    await writeAudit(tx, {
      companyId,
      entityType: "lead",
      entityId: leadId,
      action: "assigned",
      newValue: { assignedUserId: nextUserId, rule: companyRow.assignmentRule },
    });
  }

  return nextUserId;
}
