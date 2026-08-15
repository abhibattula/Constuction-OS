import { sql } from "drizzle-orm";
import { index, check, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { proposal, PROPOSAL_OPTION_TIERS, type ProposalOptionTier } from "./proposal";
import { tenantTable } from "./tenant";

/**
 * data-model.md groups `contract` and `signature_record` in one section
 * ("### contract / signature_record (immutable once signed)") and
 * group-J-brief.md's file list (`src/db/schema/{proposal-events,contract,
 * payment}.ts`) has no separate file for `signature_record` — it lives here,
 * next to the table it is 1:1 with. `proposal_event` already exists in
 * `./proposal.ts` (Group I) and needed no new file (its CHECK list already
 * covers the full data-model.md vocabulary — see that file's docstring).
 */

export { PROPOSAL_OPTION_TIERS };
export type { ProposalOptionTier };

/**
 * data-model.md "contract": binds a signed proposal version + selected
 * option to a fixed price/deposit and (once signing lands, T049) a rendered
 * document. `proposal_id` is UNIQUE — "contract binds to the exact proposal
 * version + option; post-signature edits require a new proposal version
 * (never mutation)" (data-model.md), so a new contract for a re-versioned
 * proposal always targets the NEW proposal row's id, never updates this one.
 *
 * IMMUTABLE ONCE SIGNED (data-model.md; group-J-brief.md binding decision
 * 3): while no `signature_record` exists yet for this contract, ordinary
 * UPDATEs are allowed (e.g. `document_url`/`sign_provider_ref` filling in as
 * the e-sign flow progresses, T049). The MOMENT a `signature_record` row
 * exists for it, further UPDATEs are refused — enforced at the DATABASE
 * layer by a trigger (migration `0018_contract-immutable-after-signature.sql`,
 * same two-layer append-only pattern as `audit_log`/`proposal_event`, but
 * CONDITIONAL rather than unconditional): the trigger raises only when a
 * matching `signature_record` row is found, so pre-signature updates keep
 * working. DELETE is unconditionally revoked/blocked — a contract, signed or
 * not, is never deleted. See src/db/schema/contract.test.ts.
 *
 * LOCK-ORDERING CONTRACT (code review fix round 1, Finding 2 — binding for
 * Group K, which builds the real T049 signing flow on this schema): the
 * 0018 UPDATE-trigger's `EXISTS`-check alone has a READ COMMITTED race
 * against a concurrent, not-yet-committed `signature_record` INSERT for the
 * same contract (the FK's automatic `FOR KEY SHARE` lock does not conflict
 * with an ordinary contract UPDATE's `FOR NO KEY UPDATE`). Migration
 * `0019_signature-record-insert-lock.sql` closes this: every
 * `signature_record` INSERT takes an explicit `SELECT ... FOR UPDATE` on its
 * parent `contract` row FIRST, via a `BEFORE INSERT` trigger — this is
 * AUTOMATIC (no application code needs to take the lock itself). The one
 * thing every code path that signs a contract MUST still do: insert
 * `signature_record` and any accompanying `contract` UPDATE in the SAME
 * transaction — never split across two transactions, which would defeat the
 * lock's protection entirely. See migration 0019's own comment for the full
 * race analysis and why pglite can only prove part of it.
 */
export const contract = tenantTable(
  "contract",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    proposalId: uuid("proposal_id")
      .notNull()
      .unique()
      .references(() => proposal.id),
    selectedOptionTier: text("selected_option_tier", { enum: PROPOSAL_OPTION_TIERS }).notNull(),
    contractPriceCents: integer("contract_price_cents").notNull(),
    depositDueCents: integer("deposit_due_cents").notNull(),
    /** Rendered, version-bound document (R2 URL) — filled in once T049's document render completes. */
    documentUrl: text("document_url"),
    /** Dropbox Sign's own reference for the signature request (T049) — e.g. `signature_request_id`. */
    signProviderRef: text("sign_provider_ref"),
    /**
     * The verification mode the OTP grant this contract was created under
     * carried (T048/T049, group-K-brief.md binding decision 2) — set ONCE,
     * at sign-start (`POST /api/share/[token]/sign`, when this row is first
     * inserted), from the signed signing-grant cookie
     * (src/modules/contract/otp.ts), never from anything else. This is the
     * durable link between "which OTP mode did the homeowner actually pass"
     * and the eventual `signature_record.verification_mode` the finalize
     * function (src/modules/contract/sign.ts, src/jobs/signing.ts) writes —
     * webhook callback bodies are never trusted for this (see
     * src/integrations/webhook-verify.ts's `verifySignSignature` docstring),
     * so the finalize step reads it from HERE, not from the provider event.
     * Nullable because a contract exists briefly before signing starts in
     * some code paths are not expected, but the column stays nullable rather
     * than NOT NULL so a future non-OTP-gated signing path (should one ever
     * exist) is not blocked by a schema constraint it has no value for.
     */
    pendingVerificationMode: text("pending_verification_mode"),
    /**
     * The sha256 hash of the rendered proposal document, snapshotted at
     * sign-start (the same moment `pending_verification_mode` above is
     * set) — bridges the SAME async gap that column exists for: the
     * embedded Dropbox Sign path finalizes later, asynchronously, via
     * webhook (src/jobs/signing.ts), by which point the LIVE proposal
     * document could in principle have drifted (e.g. a re-selected
     * option) if read fresh at finalize time. Snapshotting it here instead
     * means `signature_record.document_hash` (data-model.md: "binds this
     * record to the EXACT document version that was signed") always
     * reflects what the homeowner actually saw when they started signing,
     * not whatever the proposal happens to look like when the webhook
     * lands. Copied verbatim into `signature_record.document_hash` at
     * finalize (src/modules/contract/sign.ts's `finalizeSignature`).
     */
    pendingDocumentHash: text("pending_document_hash"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("contract_company_id_idx").on(t.companyId),
    index("contract_proposal_id_idx").on(t.proposalId),
    check("contract_selected_option_tier_check", sql`${t.selectedOptionTier} in ('good', 'better', 'best')`),
    check(
      "contract_pending_verification_mode_check",
      sql`${t.pendingVerificationMode} is null or ${t.pendingVerificationMode} in ('stub', 'otp_sms', 'otp_email')`,
    ),
  ],
);

/** `signature_record.verification_mode` — data-model.md; mirrors `company.sign_verification_mode`. `stub` is recorded per FR-013a whenever it was actually used (audit-flagged, never silently indistinguishable from a real OTP verification). */
export const SIGNATURE_VERIFICATION_MODES = ["stub", "otp_sms", "otp_email"] as const;
export type SignatureVerificationMode = (typeof SIGNATURE_VERIFICATION_MODES)[number];

/**
 * data-model.md "signature_record": one row per signed contract (`contract_id`
 * UNIQUE — a contract is signed at most once; a re-sign after a homeowner
 * decline/expiry always happens on a NEW contract row for a re-versioned
 * proposal, never a second signature_record on this one). APPEND-ONLY at the
 * database layer (migration `0018_...`, same pattern as `audit_log`/
 * `proposal_event`: `REVOKE UPDATE, DELETE` + an unconditionally-raising
 * trigger) — a signature, once recorded, is never edited or removed.
 *
 * `document_hash` binds this record to the EXACT document version that was
 * signed (data-model.md), so a later dispute can prove which bytes the
 * homeowner actually saw and signed, independent of whatever
 * `contract.document_url` currently points at.
 */
export const signatureRecord = tenantTable(
  "signature_record",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contractId: uuid("contract_id")
      .notNull()
      .unique()
      .references(() => contract.id),
    signerName: text("signer_name").notNull(),
    signerContact: text("signer_contact").notNull(),
    signedAt: timestamp("signed_at", { withTimezone: true }).notNull(),
    verificationMode: text("verification_mode", { enum: SIGNATURE_VERIFICATION_MODES }).notNull(),
    /** Dropbox Sign's own audit-trail reference for this signature event (T049) — e.g. the event id from the `signature_request_signed` callback. */
    providerAuditRef: text("provider_audit_ref"),
    documentHash: text("document_hash").notNull(),
  },
  (t) => [
    index("signature_record_company_id_idx").on(t.companyId),
    index("signature_record_contract_id_idx").on(t.contractId),
    check(
      "signature_record_verification_mode_check",
      sql`${t.verificationMode} in ('stub', 'otp_sms', 'otp_email')`,
    ),
  ],
);
