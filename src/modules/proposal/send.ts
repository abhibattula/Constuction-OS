// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import type { Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { autoAdvanceLeadStage } from "@/modules/crm/leads";
import { notify } from "@/modules/notifications";
import { trackFunnelEvent } from "@/lib/observability";
import { ProposalDomainError, requireProposalWithEstimate } from "./index";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ApproveAndSendResult {
  shareUrl: string;
}

/**
 * FR-016's constitutional human gate (group-I-brief.md binding decision 2):
 * "NO proposal reaches a homeowner without an explicit human approve action
 * recording approved_by." This is the ONLY code path in the entire product
 * that ever sets `proposal.approved_by`/`sent_at`/`status='sent'` — there is
 * no auto-send anywhere (no job, no webhook, no default). Access follows
 * `requireProposalWithEstimate` (owner_office, or the estimate's creator —
 * "requireRole owner_office OR creator").
 *
 * Guards, in order:
 *   1. must still be `draft` (`already_sent` otherwise — approving twice, or
 *      approving a superseded/expired proposal, is refused);
 *   2. `terms_snapshot` must be non-empty (defense in depth: `createProposal`
 *      already refuses to exist without one, but this re-checks at the
 *      point that actually matters — the moment before a homeowner could see
 *      it — the UPL guardrail's real enforcement point per the brief).
 *
 * On success: `approved_by`/`sent_at`/`status='sent'`/`expires_at = now +
 * company.proposal_expiry_days` all in ONE update, a `proposal_event('sent')`
 * row in the SAME transaction, the `sc001_proposal_approved` funnel event,
 * and a best-effort notification to the estimate's creator. Returns the
 * share URL (`/share/<token>`) for the UI's confirmation + copy button.
 */
export async function approveAndSend(session: Session, proposalId: string, db?: Database): Promise<ApproveAndSendResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const { proposal: proposalRow, estimate: estRow } = await requireProposalWithEstimate(tx, session, proposalId);

      if (proposalRow.status !== "draft") {
        throw new ProposalDomainError(
          `Proposal ${proposalId} is already ${proposalRow.status} — it cannot be sent again.`,
          "already_sent",
        );
      }
      if (!proposalRow.termsSnapshot?.trim()) {
        // Should be unreachable (createProposal never persists an empty
        // snapshot) — defense in depth at the actual send boundary.
        throw new ProposalDomainError(
          "This proposal has no contract terms recorded and cannot be sent (UPL guardrail).",
          "terms_not_configured",
        );
      }

      const [companyRow] = await tx
        .select({ proposalExpiryDays: company.proposalExpiryDays })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      const expiryDays = companyRow?.proposalExpiryDays ?? 30;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + expiryDays * MS_PER_DAY);

      // Polish audit C5 fix 2: the status check above is a plain read — a
      // concurrent send (double-click, second tab) could commit between it
      // and this write. The guarded UPDATE (rowcount-checked) makes the
      // draft->sent transition itself the arbiter, same
      // guarded-UPDATE-plus-rowcount discipline as every payment/signature
      // transition; it also serialises against updateProposalOptions'
      // own guarded proposal UPDATE, so a Save can never interleave with
      // an Approve on the same proposal row.
      const updated = await tx
        .update(proposal)
        .set({ approvedBy: session.userId, sentAt: now, status: "sent", expiresAt })
        .where(and(eq(proposal.id, proposalId), eq(proposal.status, "draft")))
        .returning({ id: proposal.id });
      if (updated.length === 0) {
        const [current] = await tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)).limit(1);
        throw new ProposalDomainError(
          `Proposal ${proposalId} is already ${current?.status ?? "resolved"} — it cannot be sent again.`,
          "already_sent",
        );
      }

      await tx.insert(proposalEvent).values({
        companyId: session.companyId,
        proposalId,
        type: "sent",
        actor: `user:${session.userId}`,
        metadata: { expiresAt: expiresAt.toISOString() },
      });

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "proposal",
        entityId: proposalId,
        action: "sent",
        actorUserId: session.userId,
        previousValue: { status: proposalRow.status },
        newValue: { status: "sent", approvedBy: session.userId, expiresAt },
      });

      // US3 auto-advance (data-model.md: "auto-advances where the system
      // knows: proposal send, signature, deposit -> won") — forward-only,
      // never touches a terminal (won/lost) lead. `leadId` can be null for a
      // proposal not linked to a lead (defensive; the normal create path
      // always copies it — see src/modules/proposal/index.ts).
      if (proposalRow.leadId) {
        await autoAdvanceLeadStage(tx, session.companyId, proposalRow.leadId, "proposal_sent");
      }

      trackFunnelEvent("sc001_address_to_proposal", "finish", { proposalId, estimateId: estRow.id }, session.userId);

      await notify(tx, {
        companyId: session.companyId,
        userId: estRow.createdBy,
        kind: "proposal_sent",
        title: "Proposal sent",
        body: `A proposal was approved and sent to the homeowner — share link expires in ${expiryDays} day${expiryDays === 1 ? "" : "s"}.`,
        href: `/proposals/${proposalId}`,
      });

      return { shareUrl: `/share/${proposalRow.shareToken}` };
    },
    db,
  );
}
