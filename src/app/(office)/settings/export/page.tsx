import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listExportJobs } from "@/modules/export";
import { dateTimeFormatter } from "@/app/_ui/format";
import { IconDownload } from "@/app/_ui/icons";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Masthead, Notice, TicketFrame } from "@/app/_ui/ticket";
import { requestExportAction } from "./actions";

interface PageProps {
  searchParams: Promise<{ error?: string }>;
}

const STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  building: "Building…",
  ready: "Ready",
  failed: "Failed",
};

const STATUS_TONE: Record<string, "ink" | "red" | "pencil"> = {
  queued: "pencil",
  building: "pencil",
  ready: "ink",
  failed: "red",
};

/**
 * Export your data (FR-018 — constitutional: free, complete, structured
 * export on demand, no fee gate; code review fix round 1, IMPORTANT 7c —
 * this page was missing, so the `export_ready` notification's link had
 * nowhere to land). Kept spartan: a request button (honoring the 1-
 * concurrent + 5/day limits enforced server-side by
 * `src/modules/export/index.ts`'s `createExportJob`) and a history list
 * with a download link once a bundle is ready.
 *
 * Printed on PINK throughout: this is the record copy, the sheet a contractor
 * takes with them. Making that visually plain is the point — trust is
 * structural, and free export is one of the things the product is sold on.
 */
export default async function ExportPage({ searchParams }: PageProps) {
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Export your data" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const jobs = await listExportJobs(session);

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Masthead
        title="Export your data"
        lede="A complete, structured export of everything you've entered — customers, properties, leads, estimates, proposals, contracts, payments, and more — as CSV and JSON. Free, on demand, no support ticket required."
      />

      {error && <ErrorNotice heading="Not requested">{error}</ErrorNotice>}

      {!hasIntegration("r2") ? (
        <Notice tone="pencil" heading="Storage not wired up" role="status">
          Export storage is not configured — data export is unavailable until it is.
        </Notice>
      ) : (
        <form action={requestExportAction}>
          <button type="submit" className="t-btn-stamp">
            Request export
          </button>
        </form>
      )}

      <TicketFrame title="Export history" tone="pink" note="Record copy">
        {jobs.length === 0 ? (
          <div className="p-4">
            <Blanks lines={2}>No exports yet.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {jobs.map((job) => (
              <li key={job.id} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-4 py-2">
                <span className="t-data text-sm text-ink">{dateTimeFormatter.format(job.createdAt)}</span>
                <span className="flex flex-wrap items-center gap-3">
                  <Chip tone={STATUS_TONE[job.status] ?? "ink"}>{STATUS_LABELS[job.status] ?? job.status}</Chip>
                  {job.status === "ready" && job.bundleUrl && (
                    <a href={job.bundleUrl} className="t-btn">
                      <IconDownload className="h-3.5 w-3.5" />
                      Download{job.expiresAt ? ` (expires ${dateTimeFormatter.format(job.expiresAt)})` : ""}
                    </a>
                  )}
                  {job.status === "failed" && job.error && (
                    <span className="t-data text-xs text-stamp-text">{job.error}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>
    </div>
  );
}
