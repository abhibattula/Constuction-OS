// SERVER-ONLY MODULE: reads/writes the database via `withoutTenant`. Under
// plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import { and, eq, gte } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { withoutTenant } from "@/db/tenancy";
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
  | { state: "active"; document: ProposalDocument }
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
   * resolve. Only the share page's own top-level render should ever pass
   * `true` (group-J-brief.md binding decision 4: "'viewed' proposal_event
   * logged server-side on active render") — `share-actions.ts`'s mutation
   * routes call `resolveShareTokenRow` directly (which never logs a view)
   * precisely so a select-option/question POST never double-counts a page
   * view it isn't.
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
 */
async function recordViewedEventOncePerDay(
  tx: DatabaseTransaction,
  proposalRow: typeof proposal.$inferSelect,
): Promise<void> {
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
  if (existing.length > 0) return;

  await tx.insert(proposalEvent).values({
    companyId: proposalRow.companyId,
    proposalId: proposalRow.id,
    type: "viewed",
    actor: "homeowner",
  });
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
  if (row.status === "expired" || (row.expiresAt !== null && row.expiresAt.getTime() < Date.now())) {
    return { state: "expired", row };
  }
  if (row.status === "signed") {
    return { state: "signed", row };
  }
  if (row.status === "deposit_paid") {
    return { state: "paid", row };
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
        const document = await assembleProposalDocument(tx, resolved.row);
        if (options.recordView) {
          await recordViewedEventOncePerDay(tx, resolved.row);
        }
        return { state: "active", document };
      }
    }
  }, db);
}
