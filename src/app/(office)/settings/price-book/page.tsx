import { PRICE_BOOK_ITEM_KINDS, PRICE_BOOK_ITEM_UNITS, type priceBookItem } from "@/db/schema/pricebook";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import Link from "next/link";
import {
  listAssemblies,
  listAssemblyItemsWithPricingForAssemblies,
  listCrews,
  listPriceBookItems,
  listStaleDerivedLaborItems,
  loadedDailyCostCents,
  loadedHourlyCostCents,
} from "@/modules/pricebook";
import { money, percentFromBps } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import {
  createItemAction,
  deleteItemAction,
  recomputeLaborAction,
  setDerivedLaborAction,
  updateItemAction,
} from "./actions";

interface PriceBookPageProps {
  searchParams: Promise<{ error?: string; itemsPage?: string }>;
}

/** Items page size (polish audit I11 — the list was previously unbounded, one full inline edit form per row). */
const ITEMS_PAGE_SIZE = 100;

type Item = typeof priceBookItem.$inferSelect;
type Crew = Awaited<ReturnType<typeof listCrews>>[number];

function formatBps(bps: number | null): string {
  return bps === null ? "—" : percentFromBps(bps, 2);
}

function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** The five components, in the order a cost is read off a supply-house ticket. */
const COMPONENT_FIELDS = [
  { name: "materialDollars", label: "Material", key: "materialCostCents" },
  { name: "laborDollars", label: "Labor", key: "laborCostCents" },
  { name: "equipmentDollars", label: "Equipment", key: "equipmentCostCents" },
  { name: "subDollars", label: "Sub", key: "subCostCents" },
  { name: "otherDollars", label: "Other", key: "otherCostCents" },
] as const satisfies readonly { name: string; label: string; key: keyof Item }[];

/**
 * Price book settings (T036 binding decision 3, rebuilt by T045).
 * `requireRole` runs here too, not just in settings/layout.tsx —
 * belt-and-suspenders per the brief's explicit "keep server-side
 * requireRole('owner_office') on mutations" instruction; every mutation
 * action re-checks it independently as well.
 *
 * This is a pro surface, so the rules tighten to ledger pitch — the same
 * grammar as the guided sheets, two line-heights apart. An industry-baseline
 * row is PENCIL: it is a number nobody at this company has confirmed yet, and
 * the world already has a mark that means exactly that.
 *
 * WHAT T045 CHANGED, and why the total is no longer a blank you type into.
 * The five component costs are the inputs and `unit_cost_cents` is printed as
 * their sum. Before this the form posted a total and the domain re-derived
 * the split from `kind` on every Save — correct while nothing could author a
 * split, and destructive the moment this editor existed: an item whose $135 a
 * square is $75 labour and $60 material would have become $135 of one
 * component on a Save that only meant to move the price.
 */
export default async function PriceBookPage({ searchParams }: PriceBookPageProps) {
  // Wrapped like src/app/(office)/page.tsx (T020): settings/layout.tsx is
  // the real access-control boundary, but Next can independently attempt to
  // statically render this page during `next build` with zero env vars, so
  // an unauthenticated/forbidden throw here must resolve to a harmless
  // empty render rather than fail the build.
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { error, itemsPage } = await searchParams;
  const pageNumber = Math.max(1, Number.parseInt(itemsPage ?? "1", 10) || 1);

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Price book" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  // Polish audit I11: fetch limit+1 to detect a next page without a count
  // query, and load EVERY assembly's items in one transaction/one joined
  // query instead of one withCompany transaction per assembly (an N+1 that
  // cost ~5 round trips per assembly).
  const itemsPlusOne = await listPriceBookItems(session, undefined, { limit: ITEMS_PAGE_SIZE + 1, offset: (pageNumber - 1) * ITEMS_PAGE_SIZE });
  const hasNextItemsPage = itemsPlusOne.length > ITEMS_PAGE_SIZE;
  const items = itemsPlusOne.slice(0, ITEMS_PAGE_SIZE);
  const assemblies = await listAssemblies(session);
  const itemsByAssemblyId = await listAssemblyItemsWithPricingForAssemblies(session, assemblies.map((a) => a.id));
  const assembliesWithItems = assemblies.map((asm) => ({ assembly: asm, items: itemsByAssemblyId.get(asm.id) ?? [] }));
  const crews = await listCrews(session);
  const stale = await listStaleDerivedLaborItems(session);
  const staleItemIds = new Set(stale.map((row) => row.priceBookItemId));
  const crewNameById = new Map(crews.map((crew) => [crew.id, crew.name]));

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title="Price book"
        meta={`Page ${pageNumber}`}
        actions={
          <Link href="/settings/price-book/import" className="t-btn">
            Import from CSV
          </Link>
        }
        lede="Materials, labor, equipment, and disposal costs used to price estimate lines. A cost is entered as its parts — material, labor, equipment, sub, other — and the unit cost is their sum, because a condition adjusts a PART: a steep roof costs more labor and not one cent more shingle. Industry-baseline rows are starter numbers, not your real costs; any estimate still using a baseline-priced line requires review before it can go out as a proposal."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {stale.length > 0 && (
        <Notice tone="pencil" heading="Derived labor has fallen behind its crew" role="status">
          <div className="flex flex-col gap-3">
            <p>
              {stale.length} item{stale.length === 1 ? "" : "s"} carr{stale.length === 1 ? "ies" : "y"} a labor cost
              derived from a crew whose wage, size, burden or hours have moved since. Nothing has been repriced — that is
              an explicit act, and it is audited per item with the cost it replaced.
            </p>
            <ul className="ruled" data-density="ledger">
              {stale.map((row) => (
                <li key={row.priceBookItemId} className="flex flex-wrap items-baseline justify-between gap-3 py-1.5">
                  <span className="text-sm text-ink">
                    {row.name} <span className="t-data text-xs text-ink-soft">from {row.crewName}</span>
                  </span>
                  <span className="t-data text-sm text-ink-soft">{money(row.laborCostCents)} labor</span>
                </li>
              ))}
            </ul>
            <form action={recomputeLaborAction}>
              <button type="submit" className="t-btn">
                Recompute every stale item
              </button>
            </form>
          </div>
        </Notice>
      )}

      <TicketFrame title="Items" note={`${items.length} on this page`}>
        {items.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>No items yet — import a CSV or write the first line below.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {items.map((item) => (
              <li key={item.id} className="px-4 py-2">
                <ItemRow
                  item={item}
                  crews={crews}
                  crewName={item.crewId ? (crewNameById.get(item.crewId) ?? null) : null}
                  isStale={staleItemIds.has(item.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      {(pageNumber > 1 || hasNextItemsPage) && (
        <nav className="flex items-center gap-4 text-sm" aria-label="Price book item pages">
          {pageNumber > 1 && (
            <Link href={`/settings/price-book?itemsPage=${pageNumber - 1}`} className="t-link">
              Previous page
            </Link>
          )}
          <span className="t-data text-ink-soft">Page {pageNumber}</span>
          {hasNextItemsPage && (
            <Link href={`/settings/price-book?itemsPage=${pageNumber + 1}`} className="t-link">
              Next page
            </Link>
          )}
        </nav>
      )}

      <TicketBlock title="Write a new item">
        <form action={createItemAction} className="flex flex-wrap items-end gap-3">
          <Field label="Kind" className="w-36">
            <select name="kind" defaultValue="material" className="t-field" required>
              {PRICE_BOOK_ITEM_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Name" className="min-w-[14rem] flex-1">
            <input type="text" name="name" required className="t-field" />
          </Field>
          <Field label="Unit" className="w-28">
            <select name="unit" defaultValue="ea" className="t-field" required>
              {PRICE_BOOK_ITEM_UNITS.map((unit) => (
                <option key={unit} value={unit}>
                  {unit}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="Unit cost ($)"
            className="w-32"
            hintId="new-item-unit-cost-hint"
            hint="Lands in the component the kind names. Split it afterwards."
          >
            <input
              type="number"
              step="0.01"
              name="unitCostDollars"
              required
              aria-describedby="new-item-unit-cost-hint"
              className="t-field text-right"
            />
          </Field>
          <Field label="Markup (%)" className="w-28">
            <input type="number" step="0.01" name="defaultMarkupPercent" className="t-field text-right" />
          </Field>
          <Field label="SKU" className="w-36">
            <input type="text" name="sku" className="t-field" />
          </Field>
          <label className="flex h-9 items-center gap-2 text-sm text-ink">
            <input type="checkbox" name="wasteApplies" className="h-4 w-4" />
            Takes waste
          </label>
          <button type="submit" className="t-btn-stamp">
            Add item
          </button>
        </form>
      </TicketBlock>

      <TicketFrame title="Assemblies" note={`${assembliesWithItems.length}`}>
        <p className="border-b border-rule px-4 py-2 text-sm text-ink-soft">
          Bundles of items whose quantities are computed from a linked measurement. Formulas are read-only here.
        </p>
        {assembliesWithItems.length === 0 ? (
          <div className="p-4">
            <Blanks lines={2}>No assemblies yet.</Blanks>
          </div>
        ) : (
          <ul className="ruled">
            {assembliesWithItems.map(({ assembly: asm, items: asmItems }) => (
              <li key={asm.id} className="px-4 py-3">
                <p className="t-label">
                  {asm.name} <span className="font-normal normal-case text-ink-soft">({asm.jobType})</span>
                </p>
                <ul className="ruled mt-2" data-density="ledger">
                  {asmItems.map((asmItem) => (
                    <li key={asmItem.assemblyItemId} className="flex flex-wrap items-center justify-between gap-3 py-1.5 text-sm">
                      <span className="text-ink">{asmItem.priceBookItem.name}</span>
                      <code className="t-data border border-rule bg-ground-sunk px-2 py-0.5 text-xs text-ink">
                        {asmItem.quantityFormula}
                      </code>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>
    </div>
  );
}

/**
 * One catalog row: the summary line an owner scans, and the whole cost taken
 * apart underneath it.
 */
function ItemRow({
  item,
  crews,
  crewName,
  isStale,
}: {
  item: Item;
  crews: Crew[];
  crewName: string | null;
  isStale: boolean;
}) {
  const derived = item.laborCostSource === "derived";
  return (
    <details>
      <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={`text-sm font-medium ${item.baselineLabeled ? "pencil-mark" : "text-ink"}`}>{item.name}</span>
          <span className="t-data text-xs text-ink-soft">
            {item.kind} · {item.unit}
          </span>
          {item.baselineLabeled && <Chip tone="pencil">Industry baseline</Chip>}
          {derived && <Chip>Labor from {crewName ?? "a crew"}</Chip>}
          {/* The staleness indicator is a written chip, never colour alone —
              and it is a CHIP rather than a stamp because nothing has been
              committed: the number is still the old one until a human asks
              for the recompute. */}
          {isStale && <Chip tone="red">Labor out of date</Chip>}
          {!item.taxable && <Chip>Not taxed</Chip>}
          {item.wasteApplies && <Chip>Takes waste</Chip>}
        </span>
        <span className="t-data text-sm text-ink">
          {money(item.unitCostCents)} · markup {formatBps(item.defaultMarkupBps)}
        </span>
      </summary>

      <div className="mt-3 flex flex-col gap-4 border-t border-rule pt-3">
        <form action={updateItemAction} className="flex flex-col gap-3">
          <input type="hidden" name="priceBookItemId" value={item.id} />
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Name" className="min-w-[14rem] flex-1">
              <input
                type="text"
                name="name"
                defaultValue={item.name}
                required
                aria-label={`Name for ${item.name}`}
                className="t-field"
              />
            </Field>
            <Field label="Markup (%)" className="w-28">
              <input
                type="number"
                step="0.01"
                name="defaultMarkupPercent"
                defaultValue={item.defaultMarkupBps === null ? "" : (item.defaultMarkupBps / 100).toFixed(2)}
                aria-label={`Markup for ${item.name}`}
                className="t-field text-right"
              />
            </Field>
            <Field label="SKU" className="w-36">
              <input
                type="text"
                name="sku"
                defaultValue={item.sku ?? ""}
                aria-label={`SKU for ${item.name}`}
                className="t-field"
              />
            </Field>
          </div>

          <fieldset className="flex flex-col gap-2 border border-rule p-3">
            <legend className="t-label px-1 text-ink-soft">Cost components ($ per {item.unit})</legend>
            <div className="flex flex-wrap items-end gap-3">
              {COMPONENT_FIELDS.map((component) => (
                <Field key={component.name} label={component.label} className="w-28">
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    name={component.name}
                    defaultValue={dollars(item[component.key])}
                    aria-label={`${component.label} cost for ${item.name}`}
                    className="t-field text-right"
                  />
                </Field>
              ))}
              {/* THE TOTAL IS PRINTED, NOT TYPED. It is the sum by
                  construction — the database CHECK says so — and offering it
                  as a second blank is how the two come to disagree. */}
              <p className="flex flex-col gap-1">
                <span className="t-label text-ink-soft">Unit cost</span>
                <span className="t-data flex h-9 items-center text-sm text-ink">{money(item.unitCostCents)}</span>
              </p>
            </div>
            <p className="text-xs text-ink-soft">
              The unit cost is the sum of these five. Split a cost so a condition can adjust the part it actually
              drives — a steep roof costs more labor and not one cent more shingle.
            </p>
          </fieldset>

          <div className="flex flex-wrap items-end gap-4">
            <label className="flex h-9 items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                name="wasteApplies"
                defaultChecked={item.wasteApplies}
                aria-label={`Waste applies to ${item.name}`}
                className="h-4 w-4"
              />
              Takes waste
            </label>
            <Field
              label="Default waste (%)"
              className="w-32"
              hintId={`default-waste-hint-${item.id}`}
              hint="Blank falls through to the measurement's suggestion."
            >
              <input
                type="number"
                step="0.01"
                min="0"
                name="defaultWastePercent"
                defaultValue={item.defaultWasteBps === null ? "" : (item.defaultWasteBps / 100).toFixed(2)}
                aria-label={`Default waste for ${item.name}`}
                aria-describedby={`default-waste-hint-${item.id}`}
                className="t-field text-right"
              />
            </Field>
            <label className="flex h-9 items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                name="taxable"
                defaultChecked={item.taxable}
                aria-label={`${item.name} is taxable`}
                className="h-4 w-4"
              />
              Taxable
            </label>
            <button type="submit" className="t-btn" aria-label={`Save ${item.name}`}>
              Save
            </button>
          </div>
        </form>

        <LaborBasis item={item} crews={crews} crewName={crewName} isStale={isStale} />

        <form action={deleteItemAction}>
          <input type="hidden" name="priceBookItemId" value={item.id} />
          <button type="submit" className="t-btn-void" aria-label={`Delete ${item.name}`}>
            Delete item
          </button>
        </form>
      </div>
    </details>
  );
}

/**
 * Where an item's labour cost comes from (FR-002/FR-003/FR-004).
 *
 * The loaded cost of each crew is printed beside the choice, because "$28.00
 * an hour" is not what an hour costs and the burden is the number contractors
 * most reliably leave out of their own arithmetic.
 */
function LaborBasis({
  item,
  crews,
  crewName,
  isStale,
}: {
  item: Item;
  crews: Crew[];
  crewName: string | null;
  isStale: boolean;
}) {
  if (crews.length === 0) {
    return (
      <Notice tone="pencil" heading="No crews yet" role="status">
        Labor can be derived from a crew&apos;s loaded cost instead of typed.{" "}
        <Link href="/settings/crews" className="t-link">
          Add a crew
        </Link>{" "}
        to price labor from what it actually costs you.
      </Notice>
    );
  }

  return (
    <div className="flex flex-col gap-2 border border-rule p-3">
      <p className="t-label text-ink-soft">Labor basis</p>
      {item.laborCostSource === "derived" ? (
        <p className="text-sm text-ink">
          Derived from <span className="font-medium">{crewName ?? "a crew"}</span> —{" "}
          {item.laborBasis === "crew_production"
            ? `${item.productionRate ?? 0} ${item.unit} per crew-day`
            : `${item.crewHoursPerUnit ?? 0} crew-hours per ${item.unit}`}
          , currently {money(item.laborCostCents)}.
          {isStale && " The crew has changed since this was computed."}
        </p>
      ) : (
        <p className="text-sm text-ink-soft">
          Typed by hand — {money(item.laborCostCents)}. Point it at a crew to derive it from a loaded daily cost.
        </p>
      )}

      <form action={setDerivedLaborAction} className="flex flex-wrap items-end gap-3">
        <input type="hidden" name="priceBookItemId" value={item.id} />
        <Field label="Crew" className="min-w-[14rem] flex-1">
          <select
            name="crewId"
            defaultValue={item.crewId ?? ""}
            required
            aria-label={`Crew for ${item.name}`}
            className="t-field"
          >
            <option value="">Choose a crew&hellip;</option>
            {crews.map((crew) => (
              <option key={crew.id} value={crew.id}>
                {crew.name} — {money(loadedHourlyCostCents(crew))}/hr, {money(loadedDailyCostCents(crew))}/day
              </option>
            ))}
          </select>
        </Field>
        <Field label="Basis" className="w-44">
          <select
            name="basis"
            defaultValue={item.laborBasis === "crew_hours" ? "crew_hours" : "crew_production"}
            aria-label={`Labor basis for ${item.name}`}
            className="t-field"
          >
            <option value="crew_production">Units per crew-day</option>
            <option value="crew_hours">Crew-hours per unit</option>
          </select>
        </Field>
        <Field label={`${item.unit} per day`} className="w-32">
          <input
            type="number"
            step="0.001"
            min="0"
            name="productionRate"
            defaultValue={item.productionRate ?? ""}
            aria-label={`Daily production for ${item.name}`}
            className="t-field text-right"
          />
        </Field>
        <Field label={`Crew-hours per ${item.unit}`} className="w-36">
          <input
            type="number"
            step="0.0001"
            min="0"
            name="crewHoursPerUnit"
            defaultValue={item.crewHoursPerUnit ?? ""}
            aria-label={`Crew-hours per unit for ${item.name}`}
            className="t-field text-right"
          />
        </Field>
        <button type="submit" className="t-btn" aria-label={`Derive labor for ${item.name}`}>
          Derive labor
        </button>
      </form>

      {item.laborCostSource === "derived" && (
        <form action={recomputeLaborAction} className="flex">
          <input type="hidden" name="priceBookItemId" value={item.id} />
          <button type="submit" className="t-btn" aria-label={`Recompute labor for ${item.name}`}>
            Recompute from the crew now
          </button>
        </form>
      )}
    </div>
  );
}
