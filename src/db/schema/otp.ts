import { sql } from "drizzle-orm";
import { check, index, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { proposal } from "./proposal";
import { tenantTable } from "./tenant";

/**
 * `otp_challenge.mode` — the two REAL delivery modes (group-K-brief.md
 * binding decision 1). `stub` deliberately has NO row here: stub mode never
 * generates/hashes/stores a code at all (it accepts exactly the literal
 * `"0000"` — see src/modules/contract/otp.ts) so there is nothing to persist
 * for it; only a real challenge (SMS/email) needs a hashed code, an
 * expiry, and an attempt counter.
 */
export const OTP_CHALLENGE_MODES = ["otp_sms", "otp_email"] as const;
export type OtpChallengeMode = (typeof OTP_CHALLENGE_MODES)[number];

/** 10-minute expiry, 5-attempt cap (group-K-brief.md binding decision 1, verbatim). */
export const OTP_CHALLENGE_TTL_MINUTES = 10;
export const OTP_CHALLENGE_MAX_ATTEMPTS = 5;

/**
 * data-model.md has no row for this (added by group-K-brief.md binding
 * decision 1, since FR-013a's real-mode OTP provision needs somewhere to
 * hold a hashed, expiring, attempt-capped code): one row per OTP
 * request/verify cycle for a proposal's signing step. `code_hash` is a
 * KEYED digest of the plaintext 6-digit code, stored as
 * `<scheme>:<hex>` (currently `hmac-sha256-v1:` — HMAC-SHA256 under
 * `APP_SECRET`). It is keyed rather than a bare hash because 6 digits is a
 * 10^6 keyspace: an unkeyed digest is enumerable offline by anyone who can
 * read this column, which would hand them a live signing code. The
 * plaintext itself is NEVER stored, only ever held in memory long enough to
 * send it and hash it (src/modules/contract/otp.ts, which also documents
 * how a pre-scheme unkeyed row is retired). `consumed_at` is set the moment a code is
 * successfully verified (or superseded by a fresh request), so a consumed
 * or expired row is never usable again even if its `attempts` count hasn't
 * hit the cap. A tenant table (not append-only) — normal mutable rows;
 * `otp_requested`/`otp_verified` `proposal_event` rows are the durable,
 * append-only trail of what actually happened (FR-013a's audit-flag
 * requirement), not this table.
 */
export const otpChallenge = tenantTable(
  "otp_challenge",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => proposal.id),
    codeHash: text("code_hash").notNull(),
    mode: text("mode", { enum: OTP_CHALLENGE_MODES }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("otp_challenge_company_id_idx").on(t.companyId),
    index("otp_challenge_proposal_id_idx").on(t.proposalId),
    check("otp_challenge_mode_check", sql`${t.mode} in ('otp_sms', 'otp_email')`),
  ],
);
