import Link from "next/link";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listProposals } from "@/modules/proposal";
import { Blanks, Chip, Masthead, TicketFrame } from "@/app/_ui/ticket";

/**
 * The tone says where a proposal stands in the world's own grammar: canary
 * while it is live on the homeowner's copy, ink once it is settled, red when
 * it needs a human, pencil while it is still a draft on the pad.
 */
const STATUS_TONE: Record<string, "ink" | "red" | "pencil" | "canary"> = {
  draft: "pencil",
  sent: "canary",
  viewed: "canary",
  option_selected: "canary",
  signed: "ink",
  deposit_paid: "ink",
  expired: "red",
  declined: "red",
};

/**
 * Proposal list (T041): company-scoped, sales sees only proposals on
 * estimates they created (FR-021, via `listProposals`'s `scopedToAssignments`
 * on the underlying estimate). Superseded proposals are hidden — this shows
 * each estimate's live proposal only.
 */
export default async function ProposalsPage() {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Proposals" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const proposals = await listProposals(session);

  return (
    <div className="flex flex-col gap-6">
      <Masthead title="Proposals" meta={`${proposals.length} live`} />

      {proposals.length === 0 ? (
        <Blanks lines={4}>No proposals yet — create one from an approved, ready estimate.</Blanks>
      ) : (
        <TicketFrame title="Live proposals" note={`${proposals.length} line${proposals.length === 1 ? "" : "s"}`}>
          <ul className="ruled" data-density="ledger">
            {proposals.map((p) => (
              <li key={p.id}>
                <Link
                  href={`/proposals/${p.id}`}
                  className="ruled-row flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2 hover:bg-ground-sunk"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm font-medium text-ink">
                      {p.propertyAddressLine1}, {p.propertyCity} {p.propertyState}
                    </span>
                    <span className="t-data text-xs text-ink-soft">v{p.version}</span>
                  </span>
                  <Chip tone={STATUS_TONE[p.status] ?? "ink"}>{p.status.replace("_", " ")}</Chip>
                </Link>
              </li>
            ))}
          </ul>
        </TicketFrame>
      )}
    </div>
  );
}
