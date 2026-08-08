import Link from "next/link";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listProposals } from "@/modules/proposal";

const STATUS_LABEL_CLASS: Record<string, string> = {
  draft: "bg-muted text-foreground/70",
  sent: "bg-accent/10 text-accent",
  viewed: "bg-accent/10 text-accent",
  option_selected: "bg-accent/10 text-accent",
  signed: "bg-emerald-100 text-emerald-800",
  deposit_paid: "bg-emerald-100 text-emerald-800",
  expired: "bg-amber-100 text-amber-900",
  declined: "bg-red-100 text-red-800",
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
        <h1 className="text-2xl font-semibold">Proposals</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const proposals = await listProposals(session);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Proposals</h1>
      {proposals.length === 0 ? (
        <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">
          No proposals yet — create one from an approved, ready estimate.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
          {proposals.map((p) => (
            <li key={p.id}>
              <Link href={`/proposals/${p.id}`} className="flex items-center justify-between gap-3 p-4 text-sm hover:bg-muted">
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">
                    {p.propertyAddressLine1}, {p.propertyCity} {p.propertyState}
                  </span>
                  <span className="text-xs text-foreground/60">v{p.version}</span>
                </span>
                <span className={`rounded-default px-2 py-0.5 text-xs font-medium capitalize ${STATUS_LABEL_CLASS[p.status] ?? "bg-muted text-foreground/70"}`}>
                  {p.status.replace("_", " ")}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
