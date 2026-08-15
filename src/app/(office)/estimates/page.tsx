import Link from "next/link";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listEstimates } from "@/modules/estimate";
import { dateTimeFormatter } from "@/app/_ui/format";
import { IconNext } from "@/app/_ui/icons";
import { Blanks, Chip, Masthead, TicketFrame } from "@/app/_ui/ticket";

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
      <Masthead
        title="Estimates"
        meta={`${estimates.length} on the pad`}
        actions={
          <Link href="/properties" className="t-btn inline-flex items-center gap-2">
            Start one from a property
            <IconNext className="h-3.5 w-3.5" />
          </Link>
        }
      />

      {estimates.length === 0 ? (
        <Blanks lines={4}>No estimates yet. Every estimate starts from a property.</Blanks>
      ) : (
        <TicketFrame title="All estimates" note={`${estimates.length} line${estimates.length === 1 ? "" : "s"}`}>
          <ul className="ruled" data-density="ledger">
            {estimates.map((est) => (
              <li key={est.id}>
                <Link
                  href={`/estimates/${est.id}`}
                  className="ruled-row flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2 hover:bg-ground-sunk"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm font-medium text-ink">
                      {est.propertyAddressLine1}, {est.propertyCity} {est.propertyState}
                    </span>
                    <span className="t-data text-xs text-ink-soft">
                      {est.jobType} · rev {est.revision}
                    </span>
                  </span>
                  <span className="flex items-center gap-3">
                    <Chip tone={est.status === "approved" ? "ink" : "pencil"}>{est.status}</Chip>
                    <span className="t-data text-xs text-ink-soft">{dateTimeFormatter.format(est.updatedAt)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </TicketFrame>
      )}
    </div>
  );
}
