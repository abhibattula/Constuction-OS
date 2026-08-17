import Link from "next/link";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listCrews, listStaleDerivedLaborItems, loadedDailyCostCents, loadedHourlyCostCents } from "@/modules/pricebook";
import { money, percentFromBps } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Entry, Field, Masthead, Notice, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { createCrewAction, updateCrewAction } from "./actions";

interface CrewsPageProps {
  searchParams: Promise<{ error?: string }>;
}

/**
 * Crews (T041) — what an hour of work actually costs.
 *
 * A CREW IS THREE NUMBERS AND NOT A ROSTER (research.md D3). Roofing crews
 * change composition daily; a per-person model demands data no contractor
 * maintains and is wrong the day after it is entered. Size, wage and burden
 * reproduce the loaded daily cost exactly, which is the number the price book
 * divides by a daily production rate.
 *
 * BURDEN IS WHY THIS PAGE EXISTS. A wage is not what an hour costs: payroll
 * taxes, unemployment, workers' compensation and general liability sit on top,
 * and in roofing that uplift is not the 20-35% a generic construction template
 * assumes — workers' comp alone commonly runs $15-50 per $100 of payroll
 * against roughly $0.50 for office staff. So the loaded figures are printed
 * beside the inputs, in the same grammar as a counter tape: the wage typed in,
 * the real cost totted up.
 *
 * NOTHING HERE REPRICES ANYTHING (FR-004). A wage rise makes every catalog
 * item derived from this crew stale and says so; moving the money is a
 * separate act on the price book, audited per item with the cost it replaced.
 */
export default async function CrewsPage({ searchParams }: CrewsPageProps) {
  // Wrapped like every other settings page: settings/layout.tsx is the real
  // access-control boundary, but `next build` can attempt a static render
  // with zero env vars, so a forbidden throw here must resolve to an empty
  // render rather than fail the build.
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
        <Masthead title="Crews" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const crews = await listCrews(session);
  const stale = await listStaleDerivedLaborItems(session);
  const staleCountByCrewId = new Map<string, number>();
  for (const row of stale) {
    staleCountByCrewId.set(row.crewId, (staleCountByCrewId.get(row.crewId) ?? 0) + 1);
  }

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        title="Crews"
        meta={`${crews.length} on the book`}
        lede="A crew is an average burdened cost and a size, not a roster. Its loaded daily cost is what the price book divides by a daily production rate to get a labor cost per square — so the burden here, not the wage, is what makes that number honest."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {crews.length === 0 && (
        <Notice tone="pencil" heading="No crews yet" role="status">
          Until a crew exists, every labor cost in your price book is a number somebody typed. Add one below and the
          price book can derive labor from what an hour of that crew actually costs you.
        </Notice>
      )}

      <TicketFrame title="On the book" note={crews.length > 0 ? `${crews.length}` : undefined}>
        {crews.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>No crews yet — write the first one below.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {crews.map((crew) => {
              const staleCount = staleCountByCrewId.get(crew.id) ?? 0;
              return (
                <li key={crew.id} className="px-4 py-2">
                  <details>
                    <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className={`text-sm font-medium ${crew.baselineLabeled ? "pencil-mark" : "text-ink"}`}>
                          {crew.name}
                        </span>
                        <span className="t-data text-xs text-ink-soft">
                          {crew.size} people · {crew.hoursPerDay} hr/day
                        </span>
                        {crew.baselineLabeled && <Chip tone="pencil">Industry baseline</Chip>}
                        {staleCount > 0 && (
                          <Chip tone="red">
                            {staleCount} item{staleCount === 1 ? "" : "s"} out of date
                          </Chip>
                        )}
                      </span>
                      <span className="t-data text-sm text-ink">
                        {money(loadedHourlyCostCents(crew))}/hr · {money(loadedDailyCostCents(crew))}/day
                      </span>
                    </summary>

                    <div className="mt-3 flex flex-col gap-4 border-t border-rule pt-3">
                      {/* The arithmetic, printed, so a contractor can
                          reproduce it on a calculator. `loadedHourlyCostCents`
                          rounds to whole cents before the daily multiply for
                          exactly this reason: a number nobody can reproduce is
                          a number nobody trusts. */}
                      <dl className="ruled">
                        <Entry term="Base wage">{money(crew.baseHourlyCents)} per person, per hour</Entry>
                        <Entry term="Burden">{percentFromBps(crew.burdenBps, 2)} over the base wage</Entry>
                        <Entry term="Loaded hourly">
                          {money(loadedHourlyCostCents(crew))} — {crew.size} x {money(crew.baseHourlyCents)} x (1 +{" "}
                          {percentFromBps(crew.burdenBps, 2)})
                        </Entry>
                        <Entry term="Loaded daily">
                          {money(loadedDailyCostCents(crew))} — {crew.hoursPerDay} hr x{" "}
                          {money(loadedHourlyCostCents(crew))}
                        </Entry>
                      </dl>

                      {staleCount > 0 && (
                        <Notice tone="pencil" heading="Derived costs have fallen behind" role="status">
                          {staleCount} price book item{staleCount === 1 ? "" : "s"} carr
                          {staleCount === 1 ? "ies" : "y"} a labor cost derived from this crew as it used to be. Nothing
                          has been repriced — that is a deliberate act, taken{" "}
                          <Link href="/settings/price-book" className="t-link">
                            on the price book
                          </Link>
                          , where it is audited per item with the cost it replaced.
                        </Notice>
                      )}

                      <form action={updateCrewAction} className="flex flex-wrap items-end gap-3">
                        <input type="hidden" name="crewId" value={crew.id} />
                        <Field label="Name" className="min-w-[12rem] flex-1">
                          <input
                            type="text"
                            name="name"
                            defaultValue={crew.name}
                            required
                            aria-label={`Name for ${crew.name}`}
                            className="t-field"
                          />
                        </Field>
                        <Field label="People" className="w-24">
                          <input
                            type="number"
                            step="1"
                            min="1"
                            name="size"
                            defaultValue={crew.size}
                            required
                            aria-label={`Crew size for ${crew.name}`}
                            className="t-field text-right"
                          />
                        </Field>
                        <Field label="Wage ($/hr)" className="w-32">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            name="baseHourlyDollars"
                            defaultValue={(crew.baseHourlyCents / 100).toFixed(2)}
                            required
                            aria-label={`Base hourly wage for ${crew.name}`}
                            className="t-field text-right"
                          />
                        </Field>
                        <Field
                          label="Burden (%)"
                          className="w-32"
                          hintId={`burden-hint-${crew.id}`}
                          hint="Payroll tax, workers' comp and general liability, over the wage."
                        >
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            name="burdenPercent"
                            defaultValue={(crew.burdenBps / 100).toFixed(2)}
                            aria-label={`Burden for ${crew.name}`}
                            aria-describedby={`burden-hint-${crew.id}`}
                            className="t-field text-right"
                          />
                        </Field>
                        <Field label="Hours/day" className="w-28">
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            name="hoursPerDay"
                            defaultValue={crew.hoursPerDay}
                            required
                            aria-label={`Paid hours per day for ${crew.name}`}
                            className="t-field text-right"
                          />
                        </Field>
                        <button type="submit" className="t-btn" aria-label={`Save ${crew.name}`}>
                          Save
                        </button>
                      </form>
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </TicketFrame>

      <TicketBlock title="Write a new crew">
        <form action={createCrewAction} className="flex flex-wrap items-end gap-3">
          <Field label="Name" className="min-w-[12rem] flex-1">
            <input type="text" name="name" required className="t-field" />
          </Field>
          <Field label="People" className="w-24">
            <input type="number" step="1" min="1" name="size" defaultValue={4} required className="t-field text-right" />
          </Field>
          <Field label="Wage ($/hr)" className="w-32">
            <input type="number" step="0.01" min="0" name="baseHourlyDollars" required className="t-field text-right" />
          </Field>
          <Field
            label="Burden (%)"
            className="w-32"
            hintId="new-crew-burden-hint"
            hint="Payroll tax, workers' comp and general liability. In roofing this is routinely 40%+ — a wage alone understates it badly."
          >
            <input
              type="number"
              step="0.01"
              min="0"
              name="burdenPercent"
              defaultValue="45"
              aria-describedby="new-crew-burden-hint"
              className="t-field text-right"
            />
          </Field>
          <Field label="Hours/day" className="w-28">
            <input type="number" step="0.01" min="0.01" name="hoursPerDay" defaultValue={8} required className="t-field text-right" />
          </Field>
          <button type="submit" className="t-btn-stamp">
            Add crew
          </button>
        </form>
      </TicketBlock>
    </div>
  );
}
