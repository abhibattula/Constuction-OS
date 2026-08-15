// SERVER-ONLY MODULE: reads/writes the database via `withoutTenant`. Under
// plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import { and, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withoutTenant } from "@/db/tenancy";
import { contract } from "@/db/schema/contract";
import { estimate } from "@/db/schema/estimate";
import { lead } from "@/db/schema/lead";
import { conversation, message } from "@/db/schema/messaging";
import { proposal, proposalEvent, proposalOption, PROPOSAL_OPTION_TIERS, type ProposalOptionTier } from "@/db/schema/proposal";
import { writeAudit } from "@/modules/audit";
import { notify } from "@/modules/notifications";
import { resolveShareTokenRow, type ShareState, type ShareTokenRow } from "./share";

/**
 * Homeowner share-page mutations (T047): option selection and the question
 * form. Both run on the SAME sanctioned-privileged-path pattern
 * `share.ts`'s `resolveShareToken` documents — there is no session on the
 * public share surface, ever, for any operation; the unguessable
 * `share_token` IS the capability, and every write below is explicitly
 * re-scoped by the resolved row's OWN `company_id` (never anything
 * caller-supplied), the same defense-in-depth discipline `render.ts`'s
 * `assembleProposalDocument` uses for reads. Read-then-mutate happens
 * INSIDE one `withoutTenant` transaction (via `resolveShareTokenRow`) so
 * there is no race between "is this proposal still active" and the write
 * that follows it.
 *
 * Auth model (group-J-brief.md binding decision 4): token-capability only —
 * no additional auth. Both mutations are refused with a distinct error code
 * (mapped to a distinct 4xx by the route handlers) for every terminal state
 * (expired/superseded/declined/signed/paid) — viewing is always allowed
 * (that's `share.ts`'s job), but no mutation is, once a proposal has left
 * the interactive `active` bucket.
 */
export class ShareActionError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "terminal" | "invalid_option" | "invalid_message" | "rate_limited" | "signing_started",
    /** Present only for `code: "terminal"` — which terminal state refused the mutation. */
    readonly state?: ShareState,
  ) {
    super(message);
    this.name = "ShareActionError";
  }
}

/**
 * Rate limit (group-J-brief.md binding decision 4: "simple in-memory or
 * DB-count-based per token per hour — document choice"). Chosen: DB-COUNT-
 * BASED, not in-memory. Counts this proposal's own mutating `proposal_event`
 * rows in the trailing hour — reuses data these very mutations already
 * write (no new table/column needed) and, unlike a per-process in-memory
 * counter, stays correct across multiple concurrent server instances (a
 * real concern once this deploys to serverless/Vercel) since every instance
 * reads the same durable store. The cost is one extra indexed SELECT per
 * mutation attempt, which is negligible next to the transaction it already
 * runs inside.
 *
 * SHARED across every mutating public-share-surface entry point (fix round
 * 2, Finding 4: previously select-option/question/request-refresh called
 * this, but POST /api/share/[token]/sign — group-K-brief.md's own binding
 * constraint 5, "rate limits on all new public routes" — did not).
 * Exported so src/modules/contract/sign.ts's `ensureContract` can apply the
 * SAME per-proposal-per-hour cap, same key (`proposalId`), same window,
 * before doing any work.
 */
const RATE_LIMIT_MAX_PER_HOUR = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

export async function assertNotRateLimited(tx: DatabaseTransaction, proposalId: string): Promise<void> {
  const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_MS);
  const rows = await tx
    .select({ id: proposalEvent.id })
    .from(proposalEvent)
    .where(
      and(
        eq(proposalEvent.proposalId, proposalId),
        // "refresh_requested" (T090), the signing-flow events (T048/T049),
        // and the payment-flow events (T051, code review fix round 1,
        // Finding 5 — "payment_started" is logged on BOTH a fresh
        // PaymentIntent creation AND the idempotent-resume path, so
        // `POST /pay` genuinely increments this counter on every call, not
        // just the first) share this ONE counter rather than each getting
        // their own — one per-proposal-per-hour cap across every mutating
        // share-surface action is simplest and sufficient at this volume.
        inArray(proposalEvent.type, [
          "option_selected",
          "question_asked",
          "refresh_requested",
          "otp_requested",
          "otp_verified",
          "signed",
          "declined",
          "sign_failed",
          "payment_started",
        ]),
        gte(proposalEvent.createdAt, windowStart),
      ),
    )
    // Bounded (final review c3): the question is only "are there at least
    // RATE_LIMIT_MAX_PER_HOUR of these", so materializing every event in the
    // window was work with no answer in it. At or above the cap the select
    // returns exactly RATE_LIMIT_MAX_PER_HOUR rows and the `>=` below still
    // holds; below it, fewer, and it still holds. Same verdict, bounded
    // cost, on an UNAUTHENTICATED path where the caller chooses the volume.
    .limit(RATE_LIMIT_MAX_PER_HOUR);
  if (rows.length >= RATE_LIMIT_MAX_PER_HOUR) {
    throw new ShareActionError("Too many requests on this link — try again later.", "rate_limited");
  }
}

/** Shared "is this token still in the interactive bucket" gate — every mutation calls this first. */
function requireActiveRow(resolved: ShareTokenRow): typeof proposal.$inferSelect {
  if (resolved.state === "not_found") {
    throw new ShareActionError("This link is not available.", "not_found");
  }
  if (resolved.state !== "active") {
    throw new ShareActionError(
      `This proposal no longer accepts changes (current state: ${resolved.state}).`,
      "terminal",
      resolved.state,
    );
  }
  return resolved.row;
}

// --- Option selection ---------------------------------------------------------------

const selectOptionInputSchema = z.object({ tier: z.enum(PROPOSAL_OPTION_TIERS) });
export type SelectOptionInput = z.input<typeof selectOptionInputSchema>;

export interface SelectOptionResult {
  proposalId: string;
  selectedTier: ProposalOptionTier;
}

/**
 * `POST /api/share/[token]/select-option` (T046/T047): validates the tier
 * against the LIVE proposal's own options (never trusts the client beyond
 * "pick one of these"), then sets `proposal_option.selected` under the
 * single-selected invariant — deselect every option for this proposal, then
 * select the target, both in this transaction, so there is never a moment
 * with zero or two selected options visible to a concurrent reader. Logs an
 * `option_selected` `proposal_event` and, the first time a homeowner picks
 * an option, advances `proposal.status` to `option_selected` (re-picking a
 * different tier afterward is a no-op on `status`, still logged as its own
 * event for the activity feed). The advance condition is `status !==
 * "option_selected"` rather than an enumerated `"sent" || "viewed"` allowlist
 * (fix round 1, Finding 3 repair): `requireActiveRow` above already
 * guarantees `row.status` is one of exactly `sent|viewed|option_selected`
 * here (share.ts's "active" bucket), so "not already option_selected" is the
 * same set with one less place that has to be kept in sync with that bucket.
 */
export async function selectOption(token: string, input: SelectOptionInput, db?: Database): Promise<SelectOptionResult> {
  const { tier } = selectOptionInputSchema.parse(input);

  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);
    const row = requireActiveRow(resolved);
    await assertNotRateLimited(tx, row.id);

    // Polish audit C4: once signing has started (a `contract` row exists —
    // created by POST /sign with tier/price/deposit/document-hash bound to
    // the tier selected at that moment), a re-pick would let the live
    // options drift from the contract the homeowner is about to sign.
    // ensureContract also self-heals a mismatch (the race window between
    // this check and contract creation), but the primary rule is simply:
    // no tier changes after signing begins.
    const [existingContract] = await tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, row.id)).limit(1);
    if (existingContract) {
      throw new ShareActionError(
        "Signing has already started for this proposal — the selected option can no longer be changed.",
        "signing_started",
      );
    }

    const options = await tx
      .select({ id: proposalOption.id, tier: proposalOption.tier })
      .from(proposalOption)
      .where(eq(proposalOption.proposalId, row.id));
    const target = options.find((o) => o.tier === tier);
    if (!target) {
      throw new ShareActionError(`This proposal has no "${tier}" option.`, "invalid_option");
    }

    await tx.update(proposalOption).set({ selected: false }).where(eq(proposalOption.proposalId, row.id));
    await tx.update(proposalOption).set({ selected: true }).where(eq(proposalOption.id, target.id));

    if (row.status !== "option_selected") {
      // Fix round 1, review finding 9: the same guarded-UPDATE-plus-
      // rowcount discipline as every other proposal transition (C5) — a
      // FOR UPDATE re-read for an honest pre-image, then a
      // status-predicated write, so a raced transition (e.g. the expiry
      // sweep) can never be stomped back to option_selected.
      const [locked] = await tx
        .select({ status: proposal.status })
        .from(proposal)
        .where(eq(proposal.id, row.id))
        .limit(1)
        .for("update");
      if (locked && locked.status !== "option_selected") {
        if (locked.status !== "sent" && locked.status !== "viewed") {
          throw new ShareActionError(
            `This proposal no longer accepts changes (current state: ${locked.status}).`,
            "terminal",
          );
        }
        const advanced = await tx
          .update(proposal)
          .set({ status: "option_selected" })
          .where(and(eq(proposal.id, row.id), inArray(proposal.status, ["sent", "viewed"])))
          .returning({ id: proposal.id });
        if (advanced.length > 0) {
          // Polish audit I4: status transitions carry an audit row with
          // the pre-image under the proposal's own id.
          await writeAudit(tx, {
            companyId: row.companyId,
            entityType: "proposal",
            entityId: row.id,
            action: "option_selected",
            actor: "homeowner",
            previousValue: { status: locked.status },
            newValue: { status: "option_selected", tier },
          });
        }
      }
    }

    await tx.insert(proposalEvent).values({
      companyId: row.companyId,
      proposalId: row.id,
      type: "option_selected",
      actor: "homeowner",
      metadata: { tier },
    });

    return { proposalId: row.id, selectedTier: tier };
  }, db);
}

// --- Homeowner question ---------------------------------------------------------------

/**
 * `message.channel` was deliberately left CHECK-less in data-model.md
 * (src/db/schema/messaging.ts's docstring: "a capability flag expected to
 * grow, not a closed state machine"). `"portal"` is the value this task
 * adds: an inbound message the homeowner typed directly on the share page,
 * distinct from `"sms"` (Twilio, US3) and any future channel.
 */
export const MESSAGE_CHANNEL_PORTAL = "portal";

const askQuestionInputSchema = z.object({ message: z.string().trim().min(1).max(2000) });
export type AskQuestionInput = z.input<typeof askQuestionInputSchema>;

export interface AskQuestionResult {
  proposalId: string;
}

/**
 * `POST /api/share/[token]/question` (T046/T047): threads the homeowner's
 * message into the proposal's LEAD conversation as an inbound `"portal"`
 * message (creating the conversation if this lead has none yet — a
 * homeowner can ask a question before any SMS thread exists), logs a
 * `question_asked` `proposal_event`, and best-effort notifies the lead's
 * assigned user (skipped, not failed, when the lead is unassigned — the
 * message itself is still durably threaded either way).
 */
export async function askQuestion(token: string, input: AskQuestionInput, db?: Database): Promise<AskQuestionResult> {
  const { message: body } = askQuestionInputSchema.parse(input);

  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);
    const row = requireActiveRow(resolved);
    await assertNotRateLimited(tx, row.id);

    if (!row.leadId) {
      // Unreachable in the normal create path (src/modules/proposal/index.ts
      // always copies the estimate's lead_id onto the proposal), but a
      // proposal genuinely without a lead has nowhere to thread a question.
      throw new ShareActionError("This proposal is not linked to a lead conversation.", "invalid_message");
    }

    let conversationId: string;
    const [existingConversation] = await tx
      .select({ id: conversation.id })
      .from(conversation)
      .where(eq(conversation.leadId, row.leadId))
      .limit(1);
    if (existingConversation) {
      conversationId = existingConversation.id;
    } else {
      const [created] = await tx
        .insert(conversation)
        .values({ companyId: row.companyId, leadId: row.leadId })
        .returning({ id: conversation.id });
      conversationId = created!.id;
    }

    await tx.insert(message).values({
      companyId: row.companyId,
      conversationId,
      direction: "in",
      channel: MESSAGE_CHANNEL_PORTAL,
      body,
      status: "received",
    });

    await tx.insert(proposalEvent).values({
      companyId: row.companyId,
      proposalId: row.id,
      type: "question_asked",
      actor: "homeowner",
      metadata: { preview: body.slice(0, 140) },
    });

    const [leadRow] = await tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, row.leadId)).limit(1);
    if (leadRow?.assignedUserId) {
      await notify(tx, {
        companyId: row.companyId,
        userId: leadRow.assignedUserId,
        kind: "homeowner_question",
        title: "Homeowner asked a question",
        body,
        href: `/proposals/${row.id}`,
      });
    }

    return { proposalId: row.id };
  }, db);
}

// --- Request a fresh link (expired proposals only) ------------------------------------

export interface RequestRefreshResult {
  proposalId: string;
}

/**
 * `POST /api/share/[token]/request-refresh` (T090, group-K-brief.md
 * binding decision 4): the ONE mutation on this surface that is only ever
 * valid on a TERMINAL state (`expired`) — every other mutation here
 * (`selectOption`/`askQuestion`) requires the `active` bucket via
 * `requireActiveRow`, so this function has its own gate rather than reusing
 * that one. Logs a `refresh_requested` `proposal_event` (the CHECK
 * constraint was extended via migration for this — src/db/schema/
 * proposal.ts's `PROPOSAL_EVENT_TYPES` docstring: "prefer extending the
 * CHECK ... to stay honest" over overloading `question_asked`'s shape) and
 * best-effort notifies whoever can act on it: the lead's assigned user if
 * one exists, falling back to the estimate's creator otherwise (unlike
 * `askQuestion`, which stays silent for an unassigned lead — a refresh
 * request needs SOMEONE notified to actually issue a fresh proposal
 * version, so this always tries a fallback recipient).
 *
 * Fulfillment is NOT automatic (group-K-brief.md: "no auto-issue") — a
 * human contractor creates a new proposal version through the existing
 * `createProposal` flow (T055's version guard: an `expired` live proposal
 * is freely supersedable, exactly for this path) and re-sends it.
 */
export async function requestRefresh(token: string, db?: Database): Promise<RequestRefreshResult> {
  return withoutTenant(async (tx) => {
    const resolved = await resolveShareTokenRow(tx, token);
    if (resolved.state === "not_found") {
      throw new ShareActionError("This link is not available.", "not_found");
    }
    if (resolved.state !== "expired") {
      throw new ShareActionError(
        `A fresh link can only be requested for an expired proposal (current state: ${resolved.state}).`,
        "terminal",
        resolved.state,
      );
    }
    const row = resolved.row;
    await assertNotRateLimited(tx, row.id);

    await tx.insert(proposalEvent).values({
      companyId: row.companyId,
      proposalId: row.id,
      type: "refresh_requested",
      actor: "homeowner",
      metadata: {},
    });

    const [leadRow] = row.leadId
      ? await tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, row.leadId)).limit(1)
      : [undefined];
    const [estRow] = await tx.select({ createdBy: estimate.createdBy }).from(estimate).where(eq(estimate.id, row.estimateId)).limit(1);
    const notifyUserId = leadRow?.assignedUserId ?? estRow?.createdBy;
    if (notifyUserId) {
      await notify(tx, {
        companyId: row.companyId,
        userId: notifyUserId,
        kind: "proposal_refresh_requested",
        title: "Homeowner requested a fresh link",
        body: "Their proposal link expired — create and send a new proposal version.",
        href: `/proposals/${row.id}`,
      });
    }

    return { proposalId: row.id };
  }, db);
}
