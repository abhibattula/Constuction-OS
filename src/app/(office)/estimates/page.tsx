import Link from "next/link";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listEstimates } from "@/modules/estimate";

const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/**
 * Estimates list (T036): company-scoped (FR-021 — sales sees only their
 * own via `listEstimates`'s `scopedToAssignments`, owner sees all), shows
 * property, status, revision, updated. Estimates are always started FROM a
 * property (data-model.md), so there's no standalone "new estimate" action
 * here — just a pointer to Properties.
 */
export default async function EstimatesPage() {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const estimates = hasIntegration("database") ? await listEstimates(session) : [];

  return (
    <div className="flex flex-col gap-6">
      <header className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold">Estimates</h1>
        <Link
          href="/properties"
          className="text-sm text-accent underline underline-offset-2 hover:no-underline"
        >
          Start one from a property &rarr;
        </Link>
      </header>

      {estimates.length === 0 ? (
        <p className="rounded-default border border-muted p-6 text-sm text-foreground/70">No estimates yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
          {estimates.map((est) => (
            <li key={est.id}>
              <Link
                href={`/estimates/${est.id}`}
                className="flex flex-wrap items-center justify-between gap-2 p-4 text-sm hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-[-2px]"
              >
                <span className="flex flex-col">
                  <span className="font-medium">
                    {est.propertyAddressLine1}, {est.propertyCity} {est.propertyState}
                  </span>
                  <span className="text-foreground/60">
                    {est.jobType} &middot; revision {est.revision}
                  </span>
                </span>
                <span className="flex flex-col items-end text-xs text-foreground/60">
                  <span className="rounded-default bg-muted px-2 py-0.5 font-medium capitalize">{est.status}</span>
                  <span>{dateFormatter.format(est.updatedAt)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
