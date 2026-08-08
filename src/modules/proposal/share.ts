// SERVER-ONLY MODULE: reads the database via `withoutTenant`. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { proposal } from "@/db/schema/proposal";
import { withoutTenant } from "@/db/tenancy";
import { assembleProposalDocument, type ProposalDocument } from "./render";

/**
 * Share-token resolution (T040 — completes the T021 stub). `share_token` is
 * globally unique (`proposal.share_token`'s unique constraint), so a single
 * `withoutTenant` lookup by token alone is sufficient to find the ONE
 * matching row across every tenant — this is the SANCTIONED privileged path
 * (src/db/tenancy.ts's `withoutTenant` docstring: "the public share page has
 * no session; the token IS the capability"). Every downstream read
 * (`assembleProposalDocument`) is then explicitly scoped by THAT row's own
 * `company_id` — never anything caller-supplied — so no other tenant's data
 * can ever be reached through this path, token guess or not (32 bytes of
 * crypto-random entropy makes guessing infeasible in the first place; this
 * is the defense-in-depth layer behind it).
 *
 * Returns a discriminated `state`, not a bare `null`, so the share page can
 * render distinct messaging for "never existed"/"mistyped" vs "this
 * proposal was replaced by a newer version" vs "this link has expired" —
 * three states that are quite different experiences for a homeowner, even
 * though NONE of them leak anything about which is which beyond what the
 * copy itself says (no ids, no company identifiers, no indication of
 * WHICH tenant the token almost-matched).
 *
 * A `draft` proposal (never sent) resolves `not_found` — the share link is
 * only ever real once a human has explicitly approved-and-sent it (FR-016);
 * a draft's `share_token` exists in the row but is not yet a live capability.
 */
export type ResolvedShareToken =
  | { state: "active"; document: ProposalDocument }
  | { state: "expired" }
  | { state: "superseded" }
  | { state: "not_found" };

/** `db` is injectable for tests (pglite) — defaults to the app database, same convention every other domain function in this codebase uses. */
export async function resolveShareToken(token: string, db?: Database): Promise<ResolvedShareToken> {
  if (!token) {
    return { state: "not_found" };
  }

  return withoutTenant(async (tx) => {
    const [row] = await tx.select().from(proposal).where(eq(proposal.shareToken, token)).limit(1);
    if (!row) {
      return { state: "not_found" };
    }
    if (row.status === "draft") {
      return { state: "not_found" };
    }
    if (row.status === "superseded") {
      return { state: "superseded" };
    }
    if (row.status === "expired" || (row.expiresAt !== null && row.expiresAt.getTime() < Date.now())) {
      return { state: "expired" };
    }

    const document = await assembleProposalDocument(tx, row);
    return { state: "active", document };
  }, db);
}
