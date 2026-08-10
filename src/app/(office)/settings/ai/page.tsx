import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { AI_ACCEPTANCE_GATE, AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES, getAiAcceptanceDashboard, type AiAcceptanceRollupRow } from "@/modules/ai/rollup";
import { dateFormatter } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Entry, Masthead, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { setAiDraftingDefaultOnAction } from "./actions";

interface AiSettingsPageProps {
  searchParams: Promise<{ error?: string }>;
}

function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

/**
 * AI acceptance dashboard + default-on toggle (T078, SC-002).
 *
 * This is the ticket's own audit of how much of the pencil survived being
 * inked, so it is printed on the record copy: the rollup history is pink, and
 * the gate reads as a stamp — met or not met, no gradient, no gauge.
 * The domain rule (the >=80% gate) lives in src/modules/ai/rollup.ts.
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
        <Masthead title="AI drafting" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const dashboard = await getAiAcceptanceDashboard(session);
  const latestMetrics = dashboard.latest?.metrics ?? null;

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        title="AI drafting"
        lede="Weekly acceptance rollups over the trailing 90 days of AI-drafted estimate lines, and the default-on switch they gate."
        chips={dashboard.latest === null ? null : <Stamp tone={dashboard.gateMet ? "ink" : "red"}>{dashboard.gateMet ? "Gate met" : "Gate not met"}</Stamp>}
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      <TicketBlock title="Current acceptance (SC-002 gate)">
        {dashboard.latest === null ? (
          <Blanks lines={2}>
            No rollup has run yet — the weekly job computes the first one after your team starts reviewing AI-drafted
            lines.
          </Blanks>
        ) : (
          <dl className="ruled">
            <Entry term="Acceptance rate (accepted ÷ dispositioned)">{formatRate(latestMetrics?.acceptanceRate ?? null)}</Entry>
            <Entry term={`Gate (≥ ${AI_ACCEPTANCE_GATE * 100}%, min ${AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES} reviewed lines)`}>
              <Chip tone={dashboard.gateMet ? "ink" : "red"}>{dashboard.gateMet ? "Met" : "Not met"}</Chip>
            </Entry>
            <Entry term="Drafted lines (90 days)">{latestMetrics?.totalDraftedLines ?? 0}</Entry>
            <Entry term="Accepted / edited / rejected / unreviewed">
              {latestMetrics?.acceptedLines ?? 0} / {latestMetrics?.editedLines ?? 0} / {latestMetrics?.rejectedLines ?? 0} /{" "}
              {latestMetrics?.unreviewedLines ?? 0}
            </Entry>
            <Entry term="Median draft latency">
              {latestMetrics?.medianLatencyMs == null ? "—" : `${latestMetrics.medianLatencyMs} ms`}
            </Entry>
            <Entry term="Token spend (in / out)">
              {latestMetrics?.tokenSpend.inputTokens ?? 0} / {latestMetrics?.tokenSpend.outputTokens ?? 0}
            </Entry>
            <Entry term="Computed">{dateFormatter.format(dashboard.latest.computedAt)}</Entry>
          </dl>
        )}
      </TicketBlock>

      <TicketBlock title="Default-on drafting">
        <div className="flex flex-col gap-4">
          <p className="max-w-[68ch] text-sm text-ink-soft">
            When enabled, eligible new estimates start with an AI draft by default. Enabling requires the acceptance gate
            above to be met — the rule is enforced server-side, not just here. Manual &ldquo;Draft with AI&rdquo; is
            always available regardless.
          </p>
          <form action={setAiDraftingDefaultOnAction} className="flex flex-col items-start gap-3">
            <label className="flex items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                name="aiDraftingDefaultOn"
                defaultChecked={dashboard.aiDraftingDefaultOn}
                disabled={!dashboard.gateMet && !dashboard.aiDraftingDefaultOn}
                aria-describedby={!dashboard.gateMet && !dashboard.aiDraftingDefaultOn ? "default-on-locked" : undefined}
                className="h-4 w-4"
              />
              AI drafting default-on
            </label>
            {!dashboard.gateMet && !dashboard.aiDraftingDefaultOn && (
              <p id="default-on-locked" className="text-sm text-ink-soft">
                Locked until the ≥ {AI_ACCEPTANCE_GATE * 100}% acceptance gate is met (the server refuses it either way).
              </p>
            )}
            <button type="submit" className="t-btn-stamp">
              Save
            </button>
          </form>
        </div>
      </TicketBlock>

      <TicketFrame title="Trend" tone="pink" note="Record copy">
        {dashboard.history.length === 0 ? (
          <div className="p-4">
            <Blanks lines={2}>No rollups yet.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {dashboard.history.map((row: AiAcceptanceRollupRow) => (
              <li key={row.id} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-4 py-2">
                <span className="t-data text-sm text-ink-soft">
                  {dateFormatter.format(row.periodStart)} – {dateFormatter.format(row.periodEnd)}
                </span>
                <span className="t-data text-sm text-ink">
                  {formatRate(row.metrics.acceptanceRate)} · {row.metrics.totalDraftedLines} lines ·{" "}
                  {row.metrics.dispositionedLines} dispositioned
                </span>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>
    </div>
  );
}
