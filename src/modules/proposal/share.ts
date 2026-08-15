// SERVER-ONLY MODULE: reads/writes the database via `withoutTenant`. Under
// plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import { and, eq, gte } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { company } from "@/db/schema/company";
import type { SignatureVerificationMode } from "@/db/schema/contract";
import { proposal, proposalEvent, type ProposalStatus } from "@/db/schema/proposal";
import { withoutTenant } from "@/db/tenancy";
import { writeAudit } from "@/modules/audit";
import { assembleProposalDocument, type ProposalDocument } from "./render";

/**
 * Share-token resolution (T040 — completes the T021 stub; T046 extends the
 * state ladder to the full data-model.md set). `share_token` is globally
 * unique (`proposal.share_token`'s unique constraint), so a single
 * `withoutTenant` lookup by token alone is sufficient to find the ONE
 * matching row across every tenant — this is the SANCTIONED privileged path
 * (src/db/tenancy.ts's `withoutTenant` docstring: "the public share page has
 * no session; the token IS the capability"). Every downstream read
 * (`assembleProposalDocument`) is then explicitly scoped by THAT row's own
 * `company_id` — never anything caller-supplied — so no other tenant's data
 * can ever be reached through this path, token guess or not (32 bytes of
 * crypto-random entropy makes guessing infeasible in the first place; this
 * is the defense-in-depth layer behind it). `src/modules/proposal/share-
 * actions.ts` (T047) follows the SAME sanctioned-privileged-path
 * justification for its mutations — see that module's docstring — reusing
 * `resolveShareTokenRow` below so every share-surface entry point (read or
 * write) shares one state-classification rule.
 *
 * Returns a discriminated `state`, not a bare `null`, so the share page can
 * render distinct messaging for every terminal shape a homeowner might hit:
 * "never existed"/"mistyped", "replaced by a newer version", "review window
 * closed", "declined" (T046 — closes the Group I deferred minor: a declined
 * proposal previously fell through to the generic "active" branch and
 * rendered as if still actionable), "signed" (awaiting payment), and "paid"
 * (deposit collected) — none of which leak anything about which is which
 * beyond what the copy itself says (no ids, no company identifiers, no
 * indication of WHICH tenant the token almost-matched).
 *
 * A `draft` proposal (never sent) resolves `not_found` — the share link is
 * only ever real once a human has explicitly approved-and-sent it (FR-016);
 * a draft's `share_token` exists in the row but is not yet a live capability.
 */
export type ResolvedShareToken =
  | {
      state: "active";
      document: ProposalDocument;
      /**
       * The company's `sign_verification_mode`, carried on the ENVELOPE and
       * deliberately NOT inside `document` — `ProposalDocument`'s exact shape
       * is what `contract.pending_document_hash` hashes
       * (src/modules/contract/sign.ts), so a field added there would change
       * the hash of every pending contract.
       *
       * The signing panel needs it BEFORE the homeowner presses anything:
       * until this landed, `sign-panel.tsx` promised every homeowner "We'll
       * text or email you a short code first" even on `stub` — the column
       * default for every company, where `requestOtp` sends nothing at all.
       * A page that only learns the mode from `requestOtp`'s response cannot
       * word that sentence honestly, so the mode is resolved here, server-side,
       * in the same transaction as the rest of the page's data.
       */
      signVerificationMode: SignatureVerificationMode;
    }
  | { state: "signed"; document: ProposalDocument }
  | { state: "paid"; document: ProposalDocument }
  | { state: "expired" }
  | { state: "superseded" }
  | { state: "declined" }
  | { state: "not_found" };

export type ShareState = ResolvedShareToken["state"];

export interface ResolveShareTokenOptions {
  /**
   * When true AND the resolved state is `"active"`, logs a `viewed`
   * `proposal_event` (deduped per calendar UTC day — see
   * `recordViewedEventOncePerDay`) as part of the SAME transaction as the
   * resolve, and — the first time this happens for a proposal — advances
   * `proposal.status` from `sent` to `viewed` (fix round 1, Finding 3).
   * Only the share page's own top-level render should ever pass `true`
   * (group-J-brief.md binding decision 4: "'viewed' proposal_event logged
   * server-side on active render") — `share-actions.ts`'s mutation routes
   * call `resolveShareTokenRow` directly (which never logs a view or
   * touches status this way) precisely so a select-option/question POST
   * never double-counts a page view it isn't.
   */
  recordView?: boolean;
}

/** The subset of `ResolvedShareToken`'s states that carry the raw row (every state except `not_found`). */
export type ShareTokenRow =
  | { state: "not_found" }
  | { state: Exclude<ShareState, "not_found">; row: typeof proposal.$inferSelect };

/**
 * Calendar-day dedupe for the `viewed` event (group-J-brief.md binding
 * decision 4: "deduped per day per token (not per session — no sessions
 * exist; dedupe key (proposal_id, type=viewed, date) via
 * insert-where-not-exists)"). `proposal_event` has no dedicated `date`
 * column (and, being append-only — migration 0015 — could not backfill one
 * without a schema change), so "the same calendar day" is computed here as
 * "since UTC midnight" over the append-only table's own `created_at`, and
 * the dedupe itself is a plain existence-check-then-insert INSIDE this
 * transaction — not a database-enforced unique constraint. That is a
 * deliberate, documented tradeoff: a `viewed` event is low-stakes analytics
 * (it powers the contractor's activity feed and SC-003 funnel timing, not a
 * money/legal invariant like `contract`/`signature_record`'s append-only
 * guarantees), so the narrow race window between two genuinely-concurrent
 * first-visits landing in the same instant (at most one extra `viewed` row
 * on the rare day that happens) is an acceptable cost for staying inside a
 * single transaction with no new migration.
 *
 * Code review fix round 1, Finding 3: whenever this actually inserts a
 * fresh `viewed` event (i.e. NOT a same-day dedupe no-op), it ALSO advances
 * `proposal.status` from `sent` to `viewed`, in the SAME transaction —
 * nothing else in the app ever performed this transition, which left the
 * office status chip stuck on `sent` forever and made the `|| row.status
 * === "viewed"` half of share-actions.ts's status-advance condition
 * permanently dead code. The UPDATE is guarded `WHERE status = 'sent'`, so
 * it is a no-op on every call after the very first (status is no longer
 * `sent` by then) and can NEVER regress a later status
 * (option_selected/signed/deposit_paid/declined) back toward `viewed`.
 * Returns the resulting status so the caller can keep an in-hand
 * `ProposalDocument`'s `status` field accurate without a second read.
 */
async function recordViewedEventOncePerDay(
  tx: DatabaseTransaction,
  proposalRow: typeof proposal.$inferSelect,
): Promise<ProposalStatus> {
  const utcDayStart = new Date();
  utcDayStart.setUTCHours(0, 0, 0, 0);

  const existing = await tx
    .select({ id: proposalEvent.id })
    .from(proposalEvent)
    .where(
      and(
        eq(proposalEvent.proposalId, proposalRow.id),
        eq(proposalEvent.type, "viewed"),
        gte(proposalEvent.createdAt, utcDayStart),
      ),
    )
    .limit(1);
  if (existing.length > 0) return proposalRow.status;

  await tx.insert(proposalEvent).values({
    companyId: proposalRow.companyId,
    proposalId: proposalRow.id,
    type: "viewed",
    actor: "homeowner",
  });

  const advanced = await tx
    .update(proposal)
    .set({ status: "viewed" })
    .where(and(eq(proposal.id, proposalRow.id), eq(proposal.status, "sent")))
    .returning({ id: proposal.id });
  if (advanced.length > 0) {
    // Polish audit I4: the sent -> viewed status transition writes an
    // audit row with its pre-image, like every other proposal transition.
    await writeAudit(tx, {
      companyId: proposalRow.companyId,
      entityType: "proposal",
      entityId: proposalRow.id,
      action: "viewed",
      actor: "homeowner",
      previousValue: { status: "sent" },
      newValue: { status: "viewed" },
    });
  }

  return proposalRow.status === "sent" ? "viewed" : proposalRow.status;
}

/**
 * State classification only (no document assembly, no side effects) — the
 * shared primitive both `resolveShareToken` (below) and
 * `share-actions.ts`'s mutations build on. Runs on an ALREADY-OPEN
 * transaction so a caller doing "resolve, then mutate" (share-actions.ts)
 * gets one atomic unit rather than a read/write race window.
 */
export async function resolveShareTokenRow(tx: DatabaseTransaction, token: string): Promise<ShareTokenRow> {
  if (!token) {
    return { state: "not_found" };
  }

  const [row] = await tx.select().from(proposal).where(eq(proposal.shareToken, token)).limit(1);
  if (!row) {
    return { state: "not_found" };
  }
  if (row.status === "draft") {
    return { state: "not_found" };
  }
  if (row.status === "superseded") {
    return { state: "superseded", row };
  }
  if (row.status === "declined") {
    return { state: "declined", row };
  }
  // signed/deposit_paid MUST resolve before the expiry check (fix round 2,
  // Finding 1): `expires_at` is set once at send time (approveAndSend) and
  // never cleared on signing, so a contract signed early still has an
  // `expires_at` in the past ~`proposal_expiry_days` after the ORIGINAL
  // send — a signed/paid contract's share link must keep rendering its
  // signed/paid state forever, never degrade to "expired" (which would
  // also incorrectly offer a "request a fresh link" action T055's version
  // guard then refuses, since a signed/deposit_paid live proposal can never
  // be superseded).
  if (row.status === "signed") {
    return { state: "signed", row };
  }
  if (row.status === "deposit_paid") {
    return { state: "paid", row };
  }
  if (row.status === "expired" || (row.expiresAt !== null && row.expiresAt.getTime() < Date.now())) {
    return { state: "expired", row };
  }
  // sent | viewed | option_selected — the interactive "active" bucket.
  return { state: "active", row };
}

/** `db` is injectable for tests (pglite) — defaults to the app database, same convention every other domain function in this codebase uses. */
export async function resolveShareToken(
  token: string,
  db?: Database,
  options: ResolveShareTokenOptions = {},
): Promise<ResolvedShareToken> {
  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);

    switch (resolved.state) {
      case "not_found":
      case "superseded":
      case "declined":
      case "expired":
        return { state: resolved.state };
      case "signed":
      case "paid": {
        const document = await assembleProposalDocument(tx, resolved.row);
        return { state: resolved.state, document };
      }
      case "active": {
        let row = resolved.row;
        if (options.recordView) {
          const statusAfter = await recordViewedEventOncePerDay(tx, row);
          // Keep the row (and therefore the assembled document's `status`
          // field) accurate for the transition that may have JUST happened
          // in this same transaction, without a redundant re-read.
          if (statusAfter !== row.status) {
            row = { ...row, status: statusAfter };
          }
        }
        const document = await assembleProposalDocument(tx, row);
        const [companyRow] = await tx
          .select({ signVerificationMode: company.signVerificationMode })
          .from(company)
          .where(eq(company.id, row.companyId))
          .limit(1);
        // Same fallback `requestOtp`/`verifyOtp` use for a missing company
        // row, so the panel's copy and the OTP path can never disagree about
        // which mode is in force.
        return { state: "active", document, signVerificationMode: companyRow?.signVerificationMode ?? "stub" };
      }
    }
  }, db);
}
