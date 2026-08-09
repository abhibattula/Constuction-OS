import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { AI_ACCEPTANCE_GATE, AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES, getAiAcceptanceDashboard, type AiAcceptanceRollupRow } from "@/modules/ai/rollup";
import { setAiDraftingDefaultOnAction } from "./actions";

interface AiSettingsPageProps {
  searchParams: Promise<{ error?: string }>;
}

const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

/**
 * AI acceptance dashboard + default-on toggle (T078, SC-002). Deliberately
 * spartan — the design group re-skins this page; the domain rule (the
 * >=80% gate) lives in src/modules/ai/rollup.ts, not here.
 */
export default async function AiSettingsPage({ searchParams }: AiSettingsPageProps) {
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
        <h1 className="text-2xl font-semibold">AI drafting</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const dashboard = await getAiAcceptanceDashboard(session);
  const latestMetrics = dashboard.latest?.metrics ?? null;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">AI drafting</h1>
        <p className="text-sm text-foreground/70">
          Weekly acceptance rollups over the trailing 90 days of AI-drafted estimate lines, and the default-on switch
          they gate.
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-lg font-medium">Current acceptance (SC-002 gate)</h2>
        {dashboard.latest === null ? (
          <p className="text-sm text-foreground/70">
            No rollup has run yet — the weekly job computes the first one after your team starts reviewing AI-drafted
            lines.
          </p>
        ) : (
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-foreground/60">Acceptance rate (accepted ÷ dispositioned)</dt>
              <dd className="font-medium">{formatRate(latestMetrics?.acceptanceRate ?? null)}</dd>
            </div>
            <div>
              <dt className="text-foreground/60">
                Gate (≥ {AI_ACCEPTANCE_GATE * 100}%, min {AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES} reviewed lines)
              </dt>
              <dd className="font-medium">{dashboard.gateMet ? "Met" : "Not met"}</dd>
            </div>
            <div>
              <dt className="text-foreground/60">Drafted lines (90 days)</dt>
              <dd>{latestMetrics?.totalDraftedLines ?? 0}</dd>
            </div>
            <div>
              <dt className="text-foreground/60">Accepted / edited / rejected / unreviewed</dt>
              <dd>
                {latestMetrics?.acceptedLines ?? 0} / {latestMetrics?.editedLines ?? 0} / {latestMetrics?.rejectedLines ?? 0} /{" "}
                {latestMetrics?.unreviewedLines ?? 0}
              </dd>
            </div>
            <div>
              <dt className="text-foreground/60">Median draft latency</dt>
              <dd>{latestMetrics?.medianLatencyMs == null ? "—" : `${latestMetrics.medianLatencyMs} ms`}</dd>
            </div>
            <div>
              <dt className="text-foreground/60">Token spend (in / out)</dt>
              <dd>
                {latestMetrics?.tokenSpend.inputTokens ?? 0} / {latestMetrics?.tokenSpend.outputTokens ?? 0}
              </dd>
            </div>
            <div>
              <dt className="text-foreground/60">Computed</dt>
              <dd>{dateFormatter.format(dashboard.latest.computedAt)}</dd>
            </div>
          </dl>
        )}
      </section>

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-lg font-medium">Default-on drafting</h2>
        <p className="text-sm text-foreground/70">
          When enabled, eligible new estimates start with an AI draft by default. Enabling requires the acceptance gate
          above to be met — the rule is enforced server-side, not just here. Manual &ldquo;Draft with AI&rdquo; is always
          available regardless.
        </p>
        <form action={setAiDraftingDefaultOnAction} className="flex flex-col items-start gap-3">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="aiDraftingDefaultOn" defaultChecked={dashboard.aiDraftingDefaultOn} disabled={!dashboard.gateMet && !dashboard.aiDraftingDefaultOn} />
            AI drafting default-on
          </label>
          {!dashboard.gateMet && !dashboard.aiDraftingDefaultOn && (
            <p className="text-xs text-foreground/70">
              Locked until the ≥ {AI_ACCEPTANCE_GATE * 100}% acceptance gate is met (the server refuses it either way).
            </p>
          )}
          <button
            type="submit"
            className="rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
          >
            Save
          </button>
        </form>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">Trend</h2>
        {dashboard.history.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No rollups yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted text-sm">
            {dashboard.history.map((row: AiAcceptanceRollupRow) => (
              <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                <span className="text-foreground/70">
                  {dateFormatter.format(row.periodStart)} – {dateFormatter.format(row.periodEnd)}
                </span>
                <span>
                  {formatRate(row.metrics.acceptanceRate)} · {row.metrics.totalDraftedLines} lines ·{" "}
                  {row.metrics.dispositionedLines} dispositioned
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
