import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listExportJobs } from "@/modules/export";
import { requestExportAction } from "./actions";

interface PageProps {
  searchParams: Promise<{ error?: string }>;
}

const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

const STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  building: "Building…",
  ready: "Ready",
  failed: "Failed",
};

/**
 * Export your data (FR-018 — constitutional: free, complete, structured
 * export on demand, no fee gate; code review fix round 1, IMPORTANT 7c —
 * this page was missing, so the `export_ready` notification's link had
 * nowhere to land). Kept spartan: a request button (honoring the 1-
 * concurrent + 5/day limits enforced server-side by
 * `src/modules/export/index.ts`'s `createExportJob`) and a history list
 * with a download link once a bundle is ready.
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
        <h1 className="text-2xl font-semibold">Export your data</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const jobs = await listExportJobs(session);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Export your data</h1>
        <p className="max-w-2xl text-sm text-foreground/70">
          A complete, structured export of everything you&apos;ve entered — customers, properties, leads, estimates,
          proposals, contracts, payments, and more — as CSV and JSON. Free, on demand, no support ticket required.
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {!hasIntegration("r2") ? (
        <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">
          Export storage is not configured — data export is unavailable until it is.
        </p>
      ) : (
        <form action={requestExportAction}>
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Request export
          </button>
        </form>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Export history</h2>
        {jobs.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No exports yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
            {jobs.map((job) => (
              <li key={job.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <span className="text-foreground/80">{dateFormatter.format(job.createdAt)}</span>
                <span className="flex items-center gap-3">
                  <span className="text-foreground/70">{STATUS_LABELS[job.status] ?? job.status}</span>
                  {job.status === "ready" && job.bundleUrl && (
                    <a href={job.bundleUrl} className="text-accent underline underline-offset-2 hover:no-underline">
                      Download{job.expiresAt ? ` (expires ${dateFormatter.format(job.expiresAt)})` : ""}
                    </a>
                  )}
                  {job.status === "failed" && job.error && <span className="text-red-800">{job.error}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
