import type { DuplicateCandidate } from "@/modules/crm/dedupe";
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
 */
export function LeadMergePanel({ leadId, primaryCustomerId, primaryCustomerName, candidates }: LeadMergePanelProps) {
  if (candidates.length === 0) {
    return null;
  }

  return (
    <section className="flex flex-col gap-3 rounded-default border border-amber-300 bg-amber-50 p-4">
      <h2 className="text-sm font-medium text-amber-900">Possible duplicate customers</h2>
      <p className="text-xs text-amber-800">
        These records share this lead&apos;s phone number or email. Confirm a merge only if you&apos;re sure they&apos;re
        the same person — this cannot be undone.
      </p>
      <ul className="flex flex-col gap-2">
        {candidates.map((c) => (
          <li key={c.customerId} className="flex flex-wrap items-center justify-between gap-2 rounded-default border border-amber-200 bg-background p-2.5 text-sm">
            <span className="flex flex-col">
              <span className="font-medium">{c.primaryName}</span>
              <span className="text-xs text-foreground/60">
                {c.phone ?? "no phone"} &middot; {c.email ?? "no email"}
              </span>
            </span>
            <form action={mergeCustomerAction}>
              <input type="hidden" name="leadId" value={leadId} />
              <input type="hidden" name="primaryCustomerId" value={primaryCustomerId} />
              <input type="hidden" name="duplicateCustomerId" value={c.customerId} />
              <button
                type="submit"
                className="rounded-default border border-amber-400 bg-amber-100 px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
              >
                Merge into {primaryCustomerName}
              </button>
            </form>
          </li>
        ))}
      </ul>
    </section>
  );
}
