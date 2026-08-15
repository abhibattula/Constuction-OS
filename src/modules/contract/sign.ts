// SERVER-ONLY MODULE: reads/writes the database via `withCompany`/
// `withoutTenant`. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { createHash } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { contract, SIGNATURE_VERIFICATION_MODES, signatureRecord, type SignatureVerificationMode } from "@/db/schema/contract";
import { estimate } from "@/db/schema/estimate";
import { proposal, proposalEvent, proposalOption } from "@/db/schema/proposal";
import { env, hasIntegration } from "@/lib/env";
import { notifySalesOnProposalEvent, SALES_NOTIFICATION_KINDS } from "@/jobs/notify-sales";
import { writeAudit } from "@/modules/audit";
import { autoAdvanceLeadStage } from "@/modules/crm/leads";
import { notify } from "@/modules/notifications";
import { computeDepositCents } from "@/modules/payment/deposit";
import { assembleProposalDocument } from "@/modules/proposal/render";
import { assertNotRateLimited, ShareActionError } from "@/modules/proposal/share-actions";
import { resolveShareTokenRow, type ShareState, type ShareTokenRow } from "@/modules/proposal/share";
import { createEmbeddedSignatureRequest, getEmbeddedSignUrl } from "@/integrations/sign";
import { loadCustomerContact, verifySigningGrant, type SigningGrant } from "./otp";

/**
 * Contract creation + provider-agnostic signature finalization (T049).
 *
 * `startOrFinalizeSigning` is `POST /api/share/[token]/sign`'s domain logic:
 * creates the `contract` row (if absent) from the selected option + company
 * deposit settings, then either (a) initiates Dropbox Sign embedded signing
 * — config-gated, finalizes later via webhook (src/jobs/signing.ts) — or
 * (b) the NATIVE fallback, which can finalize SYNCHRONOUSLY in this same
 * call once the homeowner's typed name + ESIGN consent are supplied.
 *
 * `finalizeSignature` is the SHARED, provider-agnostic finalize step
 * (group-K-brief.md binding decision 2: "Native-fallback finalization goes
 * through the SAME finalize function, single code path") — the ONLY place
 * `signature_record` is ever inserted or `proposal.status` moves to
 * `signed`/`declined`. Both `startOrFinalizeSigning`'s native branch AND
 * src/jobs/signing.ts (the Dropbox Sign webhook consumer) call this same
 * function. It respects the 0018/0019 trigger guarantees by construction:
 * it never UPDATEs `contract` itself (only INSERTs `signature_record`,
 * whose `BEFORE INSERT` lock trigger — migration 0019 — automatically takes
 * the parent-contract lock), and reads `verification_mode`/`document_hash`
 * from the contract row's OWN `pending_verification_mode`/
 * `pending_document_hash` columns — never from a webhook body or any other
 * caller-supplied value (src/integrations/webhook-verify.ts's
 * `verifySignSignature` docstring: a webhook callback only authenticates
 * time+type, never state).
 */
export class SignDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "terminal"
      | "wrong_state"
      | "invalid_grant"
      | "consent_required"
      | "deposit_not_configured"
      | "proposal_superseded"
      | "rate_limited",
    readonly state?: ShareState,
  ) {
    super(message);
    this.name = "SignDomainError";
  }
}

/** Same "option selected, not yet finalized" eligibility window OTP uses (src/modules/contract/otp.ts's `requireOptionSelectedRow`) — a separate small function so this module's errors stay `SignDomainError`. */
function requireSigningEligibleRow(resolved: ShareTokenRow): typeof proposal.$inferSelect {
  if (resolved.state === "not_found") {
    throw new SignDomainError("This link is not available.", "not_found");
  }
  if (resolved.state !== "active") {
    throw new SignDomainError(
      `This proposal is not available for signing (current state: ${resolved.state}).`,
      "terminal",
      resolved.state,
    );
  }
  if (resolved.row.status !== "option_selected") {
    throw new SignDomainError("Select an option before signing.", "wrong_state");
  }
  return resolved.row;
}

/** The contact channel actually used to verify (otp_sms -> phone, otp_email -> email) when available; `stub` mode used no real channel, so falls back to whichever the customer has on file, phone first. */
function pickSignerContact(mode: SignatureVerificationMode, contact: { phone: string | null; email: string | null }): string {
  if (mode === "otp_sms" && contact.phone) return contact.phone;
  if (mode === "otp_email" && contact.email) return contact.email;
  return contact.phone ?? contact.email ?? "not on file";
}

// --- Ensure the contract row exists (idempotent) --------------------------------------

interface EnsureContractResult {
  proposalRow: typeof proposal.$inferSelect;
  contractRow: typeof contract.$inferSelect;
  grant: SigningGrant;
}

async function ensureContract(
  token: string,
  signingGrantCookie: string | null | undefined,
  db: Database | undefined,
): Promise<EnsureContractResult> {
  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);
    const proposalRow = requireSigningEligibleRow(resolved);

    // Fix round 2, Finding 4: this public route previously had NO rate
    // limit at all (group-K-brief.md binding constraint 5: "rate limits on
    // all new public routes"). Reuses the SAME shared, DB-count-based
    // limiter select-option/question/request-refresh already use (same
    // key: proposalId; same window/cap) — src/modules/proposal/
    // share-actions.ts's `assertNotRateLimited`.
    try {
      await assertNotRateLimited(tx, proposalRow.id);
    } catch (error) {
      if (error instanceof ShareActionError && error.code === "rate_limited") {
        throw new SignDomainError(error.message, "rate_limited");
      }
      throw error;
    }

    const grant = verifySigningGrant(signingGrantCookie, proposalRow.id);
    if (!grant) {
      throw new SignDomainError(
        "Your verification has expired or is invalid — please verify the code again before signing.",
        "invalid_grant",
      );
    }

    const [selectedOption] = await tx
      .select()
      .from(proposalOption)
      .where(and(eq(proposalOption.proposalId, proposalRow.id), eq(proposalOption.selected, true)))
      .limit(1);
    if (!selectedOption) {
      // Unreachable in the normal flow (status === "option_selected" implies
      // selectOption already set exactly one option selected) — defensive.
      throw new SignDomainError("No option has been selected for this proposal yet.", "wrong_state");
    }

    const [companyRow] = await tx
      .select({ depositType: company.depositType, depositValue: company.depositValue })
      .from(company)
      .where(eq(company.id, proposalRow.companyId))
      .limit(1);
    if (!companyRow?.depositType || companyRow.depositValue == null) {
      throw new SignDomainError(
        "This company has not configured a deposit amount yet — contact your contractor.",
        "deposit_not_configured",
      );
    }
    const depositDueCents = computeDepositCents({
      depositType: companyRow.depositType,
      depositValue: companyRow.depositValue,
      contractPriceCents: selectedOption.totalPriceCents,
    });

    const [existing] = await tx.select().from(contract).where(eq(contract.proposalId, proposalRow.id)).limit(1);
    if (existing) {
      // Polish audit C4: an existing contract row was previously returned
      // UNCHANGED, freezing tier/price/deposit/document-hash at
      // first-contract-creation — so a homeowner who re-picked a different
      // Good/Better/Best tier (selectOption now refuses once a contract
      // exists, but the pre-refusal race and pre-fix rows remain) would
      // sign a document bound to the OLD tier's price and be charged the
      // OLD deposit. The contract is still mutable pre-signature (migration
      // 0018 locks it only once a signature_record exists — the trigger is
      // the DB-level backstop if a signature landed concurrently), so on
      // mismatch: re-bind to the CURRENTLY selected option and audit the
      // previous values.
      if (existing.selectedOptionTier !== selectedOption.tier || existing.contractPriceCents !== selectedOption.totalPriceCents) {
        const document = await assembleProposalDocument(tx, proposalRow);
        const documentHash = createHash("sha256").update(JSON.stringify(document)).digest("hex");
        // Fix round 1, review finding 15: guarded on the pre-image the
        // mismatch decision was made from (rowcount-checked) — the one
        // write in the C4 fix that had reintroduced the unguarded shape
        // C5/I1 removed everywhere else. A concurrent re-bind losing this
        // race resolves cleanly rather than silently overwriting.
        const [updated] = await tx
          .update(contract)
          .set({
            selectedOptionTier: selectedOption.tier,
            contractPriceCents: selectedOption.totalPriceCents,
            depositDueCents,
            pendingDocumentHash: documentHash,
            pendingVerificationMode: grant.mode,
          })
          .where(
            and(
              eq(contract.id, existing.id),
              eq(contract.selectedOptionTier, existing.selectedOptionTier),
              eq(contract.contractPriceCents, existing.contractPriceCents),
            ),
          )
          .returning();
        if (!updated) {
          throw new SignDomainError(
            "This contract changed while re-binding the selected option — retry signing.",
            "wrong_state",
          );
        }

        await writeAudit(tx, {
          companyId: proposalRow.companyId,
          entityType: "contract",
          entityId: existing.id,
          action: "repriced",
          actor: "homeowner",
          previousValue: {
            selectedOptionTier: existing.selectedOptionTier,
            contractPriceCents: existing.contractPriceCents,
            depositDueCents: existing.depositDueCents,
            pendingDocumentHash: existing.pendingDocumentHash,
          },
          newValue: {
            selectedOptionTier: selectedOption.tier,
            contractPriceCents: selectedOption.totalPriceCents,
            depositDueCents,
            pendingDocumentHash: documentHash,
          },
        });

        return { proposalRow, contractRow: updated!, grant };
      }
      return { proposalRow, contractRow: existing, grant };
    }

    const document = await assembleProposalDocument(tx, proposalRow);
    const documentHash = createHash("sha256").update(JSON.stringify(document)).digest("hex");

    const [inserted] = await tx
      .insert(contract)
      .values({
        companyId: proposalRow.companyId,
        proposalId: proposalRow.id,
        selectedOptionTier: selectedOption.tier,
        contractPriceCents: selectedOption.totalPriceCents,
        depositDueCents,
        pendingVerificationMode: grant.mode,
        pendingDocumentHash: documentHash,
      })
      .returning();
    const contractRow = inserted!;

    await writeAudit(tx, {
      companyId: proposalRow.companyId,
      entityType: "contract",
      entityId: contractRow.id,
      action: "created",
      actor: "homeowner",
      newValue: {
        proposalId: proposalRow.id,
        selectedOptionTier: selectedOption.tier,
        contractPriceCents: selectedOption.totalPriceCents,
        depositDueCents,
      },
    });

    return { proposalRow, contractRow, grant };
  }, db);
}

// --- Start / finalize (POST /api/share/[token]/sign) ----------------------------------

export interface NativeCapture {
  signerName: string;
  consent: boolean;
}

export interface StartSigningInput {
  token: string;
  signingGrantCookie: string | null | undefined;
  /** Present only on the native-fallback finalize call (typed name + ESIGN consent checkbox). */
  nativeCapture?: NativeCapture;
}

export type StartSigningResult =
  | { provider: "embedded"; contractId: string; embedUrl: string; clientId: string }
  | { provider: "embedded"; contractId: string; awaitingCapture: true }
  | { provider: "native"; contractId: string; awaitingCapture: true }
  | { provider: "native"; contractId: string; signed: true };

/**
 * `document_url` is a prerequisite for the embedded path (Dropbox Sign
 * downloads the document FROM a public URL) — this codebase has no PDF
 * render-to-R2 pipeline yet (proposal documents are only ever rendered as
 * live HTML, src/modules/proposal/render.ts), so that column is never
 * populated by anything today. Gating on it here means a deploy that sets
 * DROPBOX_SIGN_* without also wiring that follow-on render step correctly
 * falls back to native signing instead of dead-ending the homeowner on a
 * broken embedded request.
 */
function embeddedPathAvailable(contractRow: typeof contract.$inferSelect): boolean {
  return hasIntegration("dropboxSign") && Boolean(contractRow.documentUrl);
}

export async function startOrFinalizeSigning(input: StartSigningInput, db?: Database): Promise<StartSigningResult> {
  const { proposalRow, contractRow, grant } = await ensureContract(input.token, input.signingGrantCookie, db);

  if (embeddedPathAvailable(contractRow)) {
    if (contractRow.signProviderRef) {
      return { provider: "embedded", contractId: contractRow.id, awaitingCapture: true };
    }
    const contact = await withCompany(proposalRow.companyId, (tx) => loadCustomerContact(tx, proposalRow), db);
    const created = await createEmbeddedSignatureRequest({
      documentUrl: contractRow.documentUrl!,
      title: `Proposal ${proposalRow.id.slice(0, 8)} — signature`,
      signerEmail: contact.email ?? "unknown@example.com",
      signerName: contact.name ?? "Homeowner",
      testMode: true,
    });
    const embed = await getEmbeddedSignUrl(created.signatureId);
    await withCompany(
      proposalRow.companyId,
      async (tx) => {
        await tx.update(contract).set({ signProviderRef: created.signatureRequestId }).where(eq(contract.id, contractRow.id));
        // Polish audit M10: a contract mutation on the legal path -- audited
        // with its pre-image like every other contract write.
        await writeAudit(tx, {
          companyId: proposalRow.companyId,
          entityType: "contract",
          entityId: contractRow.id,
          action: "sign_provider_ref_set",
          previousValue: { signProviderRef: contractRow.signProviderRef },
          newValue: { signProviderRef: created.signatureRequestId },
        });
      },
      db,
    );
    return {
      provider: "embedded",
      contractId: contractRow.id,
      embedUrl: embed.signUrl,
      clientId: env.DROPBOX_SIGN_CLIENT_ID as string,
    };
  }

  // Native fallback.
  if (!input.nativeCapture) {
    return { provider: "native", contractId: contractRow.id, awaitingCapture: true };
  }
  if (!input.nativeCapture.consent) {
    throw new SignDomainError("You must accept the consent checkbox to sign electronically (ESIGN).", "consent_required");
  }
  const signerName = input.nativeCapture.signerName.trim();
  if (!signerName) {
    throw new SignDomainError("A typed signature name is required.", "consent_required");
  }

  const contact = await withCompany(proposalRow.companyId, (tx) => loadCustomerContact(tx, proposalRow), db);
  const signerContact = pickSignerContact(grant.mode, contact);

  const outcome = await finalizeSignature(
    { outcome: "signed", contractId: contractRow.id, signerName, signerContact },
    db,
  );
  if (outcome.status === "conflict") {
    // Fix round 2, Finding 3: raced with a concurrent createProposal that
    // superseded this proposal version between contract-creation and this
    // finalize call. finalizeSignature already logged sign_failed + notified
    // — surface a proper domain error (409) rather than a raw 500.
    throw new SignDomainError(
      "This proposal version was superseded before signing could complete — request a fresh link.",
      "proposal_superseded",
    );
  }
  if (outcome.status !== "signed" && outcome.status !== "already_finalized") {
    throw new Error(`startOrFinalizeSigning: unexpected finalize outcome "${outcome.status}" for a fresh native signature`);
  }

  return { provider: "native", contractId: contractRow.id, signed: true };
}

// --- Finalize (shared, provider-agnostic) ----------------------------------------------

export type FinalizeSignatureInput =
  | { outcome: "signed"; contractId: string; signerName: string; signerContact: string; providerAuditRef?: string | null; signedAt?: Date }
  | { outcome: "declined"; contractId: string; declineReason?: string | null; providerAuditRef?: string | null };

export type FinalizeSignatureResult =
  | { status: "signed" }
  | { status: "declined" }
  | { status: "already_finalized" }
  | { status: "contract_not_found" }
  /**
   * Fix round 2, Finding 3 (mirror case): the proposal was superseded
   * (by a concurrent `createProposal` — src/modules/proposal/index.ts's
   * own guarded supersede UPDATE closes the other direction of this same
   * race) between this function's read and its guarded status-flip UPDATE.
   * NO signature_record was written and NO proposal status was flipped —
   * a `sign_failed` event was logged instead. Callers must not treat this
   * as a retryable failure; the live proposal is a different row now.
   */
  | { status: "conflict" };

/**
 * The ONE finalize code path (group-K-brief.md binding decision 2). Opens
 * its OWN transaction(s) (never assumes a caller-provided one — this is
 * called from both a live HTTP request, src/modules/contract/sign.ts's
 * native branch, and a background job, src/jobs/signing.ts, which starts
 * with no transaction at all). `companyId` is ALWAYS re-derived from the
 * contract row's own, already-persisted `company_id` — never accepted as a
 * parameter — so this function cannot be tricked into writing under the
 * wrong tenant. Idempotent: replays (a webhook retry, a duplicate finalize
 * call) resolve to `"already_finalized"` rather than a duplicate write or a
 * thrown constraint error, by checking `proposal.status` FIRST — cheaper
 * than relying on `signature_record`'s unique-per-contract constraint to
 * reject it, and correct for the `declined` outcome too (which writes no
 * `signature_record` at all).
 */
/** Shared write for the `"conflict"` outcome (fix round 2, Finding 3) — a `sign_failed` event + best-effort notify, same visible-failure shape `markSigningStuck` uses below, but scoped to an already-open transaction (this fires INSIDE `finalizeSignature`'s own `withCompany`, never as a separate call). */
async function recordSupersededConflict(
  tx: DatabaseTransaction,
  companyId: string,
  proposalId: string,
  estimateCreatedBy: string | undefined,
  reason: string,
): Promise<void> {
  await tx.insert(proposalEvent).values({
    companyId,
    proposalId,
    type: "sign_failed",
    actor: "system",
    metadata: { reason },
  });
  if (estimateCreatedBy) {
    await notify(tx, {
      companyId,
      userId: estimateCreatedBy,
      kind: "signing_needs_attention",
      title: "Signing could not be completed",
      body: reason,
      href: `/proposals/${proposalId}`,
    });
  }
}

export async function finalizeSignature(input: FinalizeSignatureInput, db?: Database): Promise<FinalizeSignatureResult> {
  const [contractRow] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.id, input.contractId)).limit(1), db);
  if (!contractRow) {
    return { status: "contract_not_found" };
  }
  const companyId = contractRow.companyId;

  return withCompany(
    companyId,
    async (tx) => {
      const [proposalRow] = await tx.select().from(proposal).where(eq(proposal.id, contractRow.proposalId)).limit(1);
      if (!proposalRow) {
        return { status: "contract_not_found" };
      }
      if (proposalRow.status === "signed" || proposalRow.status === "deposit_paid" || proposalRow.status === "declined") {
        return { status: "already_finalized" };
      }

      const [estimateRow] = await tx
        .select({ createdBy: estimate.createdBy })
        .from(estimate)
        .where(eq(estimate.id, proposalRow.estimateId))
        .limit(1);

      if (input.outcome === "signed") {
        const verificationMode = contractRow.pendingVerificationMode as SignatureVerificationMode | null;
        if (!verificationMode || !(SIGNATURE_VERIFICATION_MODES as readonly string[]).includes(verificationMode)) {
          throw new Error(`finalizeSignature: contract ${input.contractId} has no valid pending_verification_mode recorded`);
        }
        const documentHash = contractRow.pendingDocumentHash;
        if (!documentHash) {
          throw new Error(`finalizeSignature: contract ${input.contractId} has no pending_document_hash recorded`);
        }

        // Fix round 2, Finding 3 (mirror case): guard the status flip
        // BEFORE writing signature_record — never insert a signature bound
        // to a proposal version that a concurrent createProposal already
        // superseded out from under us. `ne(status, 'superseded')` is
        // re-evaluated by Postgres at UPDATE time (blocking on any
        // concurrent in-flight writer to this row first, same as the
        // mirrored guard in src/modules/proposal/index.ts), so this closes
        // the race in EITHER interleaving.
        const statusUpdate = await tx
          .update(proposal)
          .set({ status: "signed" })
          .where(and(eq(proposal.id, proposalRow.id), ne(proposal.status, "superseded")))
          .returning({ id: proposal.id });
        if (statusUpdate.length === 0) {
          await recordSupersededConflict(
            tx,
            companyId,
            proposalRow.id,
            estimateRow?.createdBy,
            "This proposal version was superseded before signing could be finalized.",
          );
          return { status: "conflict" };
        }

        await tx.insert(signatureRecord).values({
          companyId,
          contractId: input.contractId,
          signerName: input.signerName,
          signerContact: input.signerContact,
          signedAt: input.signedAt ?? new Date(),
          verificationMode,
          providerAuditRef: input.providerAuditRef ?? null,
          documentHash,
        });

        await tx.insert(proposalEvent).values({
          companyId,
          proposalId: proposalRow.id,
          type: "signed",
          actor: "homeowner",
          metadata: { verificationMode },
        });

        await writeAudit(tx, {
          companyId,
          entityType: "contract",
          entityId: input.contractId,
          action: "signed",
          actor: "homeowner",
          newValue: { verificationMode, signerName: input.signerName },
        });

        // Polish audit I4: the proposal's own status transition gets its
        // own audit row (previously audited only under entity_type
        // 'contract', so the proposal's timeline had a hole at the most
        // important moment of its life).
        await writeAudit(tx, {
          companyId,
          entityType: "proposal",
          entityId: proposalRow.id,
          action: "signed",
          actor: "homeowner",
          previousValue: { status: proposalRow.status },
          newValue: { status: "signed", contractId: input.contractId },
        });

        // T056: routes through the same consolidated, deduped
        // signed/deposit_paid/payment_failed notification point
        // src/jobs/payments.ts uses for the other two — see
        // src/jobs/notify-sales.ts's docstring for why this cross-layer
        // import (a module calling into src/jobs/) is intentional here.
        await notifySalesOnProposalEvent(tx, {
          companyId,
          proposalId: proposalRow.id,
          kind: SALES_NOTIFICATION_KINDS.signed,
          title: "Proposal signed",
          body: "The homeowner signed the proposal.",
        });

        // US3 auto-advance (data-model.md: "... signature ... -> won") —
        // "negotiation" is the last non-terminal stage before won/lost;
        // deposit -> "won" is src/jobs/payments.ts's own existing inline
        // transition. Forward-only, never touches a terminal lead.
        if (proposalRow.leadId) {
          await autoAdvanceLeadStage(tx, companyId, proposalRow.leadId, "negotiation");
        }

        return { status: "signed" };
      }

      // declined — same guard-before-write discipline as the signed branch above.
      const statusUpdate = await tx
        .update(proposal)
        .set({ status: "declined" })
        .where(and(eq(proposal.id, proposalRow.id), ne(proposal.status, "superseded")))
        .returning({ id: proposal.id });
      if (statusUpdate.length === 0) {
        await recordSupersededConflict(
          tx,
          companyId,
          proposalRow.id,
          estimateRow?.createdBy,
          "This proposal version was superseded before the decline could be recorded.",
        );
        return { status: "conflict" };
      }

      await tx.insert(proposalEvent).values({
        companyId,
        proposalId: proposalRow.id,
        type: "declined",
        actor: "homeowner",
        metadata: { declineReason: input.declineReason ?? null },
      });

      await writeAudit(tx, {
        companyId,
        entityType: "contract",
        entityId: input.contractId,
        action: "declined",
        actor: "homeowner",
        newValue: { declineReason: input.declineReason ?? null },
      });

      // Polish audit I4: the proposal's own declined transition, audited
      // under the proposal's id with its pre-image.
      await writeAudit(tx, {
        companyId,
        entityType: "proposal",
        entityId: proposalRow.id,
        action: "declined",
        actor: "homeowner",
        previousValue: { status: proposalRow.status },
        newValue: { status: "declined", declineReason: input.declineReason ?? null },
      });

      if (estimateRow?.createdBy) {
        await notify(tx, {
          companyId,
          userId: estimateRow.createdBy,
          kind: "proposal_declined",
          title: "Proposal declined",
          body: "The homeowner declined to sign the proposal.",
          href: `/proposals/${proposalRow.id}`,
        });
      }

      return { status: "declined" };
    },
    db,
  );
}

// --- Visible-failure state (called by src/jobs/signing.ts) ----------------------------

/**
 * events.md's failure-mode contract: "writes a user-visible failure state
 * ... and notifies the responsible user." Logs a `sign_failed`
 * `proposal_event` (the office proposal page's activity list renders this
 * as "Signing needs attention" — src/app/(office)/proposals/[id]/page.tsx's
 * `EVENT_LABELS`) and best-effort notifies the estimate's creator. Never
 * throws — callers (the signing job's `onFailure` handler) call this as a
 * last resort and must not have IT be the thing that fails.
 */
export async function markSigningStuck(contractId: string, reason: string, db?: Database): Promise<void> {
  const [contractRow] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.id, contractId)).limit(1), db);
  if (!contractRow) return;

  await withCompany(
    contractRow.companyId,
    async (tx) => {
      const [proposalRow] = await tx.select().from(proposal).where(eq(proposal.id, contractRow.proposalId)).limit(1);
      if (!proposalRow) return;
      // Don't overwrite an already-resolved proposal with a stale failure note.
      if (proposalRow.status === "signed" || proposalRow.status === "deposit_paid" || proposalRow.status === "declined") return;

      await tx.insert(proposalEvent).values({
        companyId: contractRow.companyId,
        proposalId: proposalRow.id,
        type: "sign_failed",
        actor: "system",
        metadata: { reason, contractId },
      });

      const [estimateRow] = await tx
        .select({ createdBy: estimate.createdBy })
        .from(estimate)
        .where(eq(estimate.id, proposalRow.estimateId))
        .limit(1);
      if (estimateRow?.createdBy) {
        await notify(tx, {
          companyId: contractRow.companyId,
          userId: estimateRow.createdBy,
          kind: "signing_needs_attention",
          title: "Signing needs attention",
          body: `A signature for this proposal could not be confirmed automatically (${reason}) — check the signing status.`,
          href: `/proposals/${proposalRow.id}`,
        });
      }
    },
    db,
  );
}
