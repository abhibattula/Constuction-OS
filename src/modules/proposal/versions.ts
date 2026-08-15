/**
 * Version guard (T055, group-K-brief.md binding decision 3): completes
 * data-model.md's "exactly one signable version per estimate at a time"
 * rule. The DB layer already guarantees the *count* invariant (migration
 * 0016's partial unique index, `proposal_estimate_id_live_unique` — at most
 * one non-superseded proposal per estimate); what was still missing is a
 * guard on *which* statuses `createProposal` (src/modules/proposal/index.ts)
 * is allowed to supersede.
 *
 * Before this task, `attemptCreateProposal` superseded ANY existing
 * non-superseded proposal for the estimate, regardless of its status — which
 * meant a `signed` or `deposit_paid` live proposal (a legally binding
 * contract, data-model.md: "contract binds to the exact proposal version +
 * option; post-signature edits require a new proposal version, never
 * mutation") could be silently superseded by a fresh `createProposal` call,
 * orphaning its share link and contract binding. That is now blocked:
 * creating a new proposal for an estimate whose live proposal is
 * `signed`/`deposit_paid` fails with `ProposalDomainError("already_
 * contracted")`.
 *
 * `expired`/`declined` live proposals remain freely supersedable — that IS
 * the "request a fresh link" path (T090's proposal/expiring.soon cron +
 * expired share page): a contractor re-versions the estimate's proposal and
 * the new one becomes live, exactly like superseding a stale `draft`/`sent`/
 * `viewed`/`option_selected` one.
 *
 * Pure, I/O-free functions — directly unit-testable, and reusable by any
 * future UI that needs to know up front whether "create a new version" is
 * even offered for a given estimate, without duplicating this rule.
 */
import type { ProposalStatus } from "@/db/schema/proposal";

/**
 * Statuses that represent an already-executed contract on this proposal —
 * once reached, the proposal must never be treated as supersedable by a
 * fresh `createProposal` call.
 */
export const CONTRACTED_PROPOSAL_STATUSES = ["signed", "deposit_paid"] as const satisfies readonly ProposalStatus[];

export function isContractedStatus(status: ProposalStatus): boolean {
  return (CONTRACTED_PROPOSAL_STATUSES as readonly ProposalStatus[]).includes(status);
}

/**
 * How a contracted status is NAMED in a sentence a human reads.
 *
 * `createProposal`'s refusal used to interpolate the column value straight
 * into its message, so a deposit-paid proposal produced "already has a
 * deposit_paid contract" — the raw enum, underscore and all, in front of the
 * user. The wording here matches the share flow's own: the homeowner's copy
 * stamps **Signed** and then **Paid**, and says "Deposit received."
 */
export function contractedStatusPhrase(status: ProposalStatus): string {
  return status === "deposit_paid" ? "a signed contract with its deposit paid" : "a signed contract";
}

export interface SupersedeCandidate {
  id: string;
  status: ProposalStatus;
}

/**
 * Finds the first non-superseded existing proposal (for the estimate about
 * to receive a new version) that is already `signed`/`deposit_paid` — the
 * one case `createProposal` must refuse to supersede. Returns `undefined`
 * when every existing live proposal is in a freely-supersedable status
 * (`draft`/`sent`/`viewed`/`option_selected`/`expired`/`declined`) —
 * `superseded` rows are never passed in to begin with (the caller already
 * filters `status <> 'superseded'` before calling this).
 */
export function findContractedProposal(existing: SupersedeCandidate[]): SupersedeCandidate | undefined {
  return existing.find((row) => isContractedStatus(row.status));
}
