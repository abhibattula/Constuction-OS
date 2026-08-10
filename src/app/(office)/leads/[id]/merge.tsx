import type { DuplicateCandidate } from "@/modules/crm/dedupe";
import { TicketBlock } from "@/app/_ui/ticket";
import { mergeCustomerAction } from "./actions";

interface LeadMergePanelProps {
  leadId: string;
  primaryCustomerId: string;
  primaryCustomerName: string;
  candidates: DuplicateCandidate[];
}

/**
 * Dedupe merge panel (T064): shows probable-duplicate customers (a LIVE
 * fingerprint-match query, src/modules/crm/dedupe.ts's
 * `suggestDuplicatesForCustomer` — never a stale stored suggestion) and a
 * human-confirm button per candidate. Merge direction is fixed for
 * simplicity: the CURRENT lead's customer is always the surviving
 * ("primary") record — the candidate is folded into it. This mirrors
 * `lead.dedupe_suspected`'s badge on the pipeline board (T062): that flag
 * is what points a human here in the first place.
 *
 * Merging cannot be undone, so this is a red-stamped block: the world reserves
 * that for things that stop or destroy something on the money path.
 */
export function LeadMergePanel({ leadId, primaryCustomerId, primaryCustomerName, candidates }: LeadMergePanelProps) {
  if (candidates.length === 0) {
    return null;
  }

  return (
    <TicketBlock title="Possible duplicate customers" tone="stamp">
      <div className="flex flex-col gap-3">
        <p className="text-sm text-ink">
          These records share this lead&apos;s phone number or email. Confirm a merge only if you&apos;re sure
          they&apos;re the same person — this cannot be undone.
        </p>
        <ul className="ruled border-t border-stamp">
          {candidates.map((c) => (
            <li key={c.customerId} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <span className="flex min-w-0 flex-col">
                <span className="text-sm font-medium text-ink">{c.primaryName}</span>
                <span className="t-data text-xs text-ink-soft">
                  {c.phone ?? "no phone"} · {c.email ?? "no email"}
                </span>
              </span>
              <form action={mergeCustomerAction}>
                <input type="hidden" name="leadId" value={leadId} />
                <input type="hidden" name="primaryCustomerId" value={primaryCustomerId} />
                <input type="hidden" name="duplicateCustomerId" value={c.customerId} />
                <button type="submit" className="t-btn" aria-label={`Merge ${c.primaryName} into ${primaryCustomerName}`}>
                  Merge into {primaryCustomerName}
                </button>
              </form>
            </li>
          ))}
        </ul>
      </div>
    </TicketBlock>
  );
}
