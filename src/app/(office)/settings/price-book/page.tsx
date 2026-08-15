import { PRICE_BOOK_ITEM_KINDS, PRICE_BOOK_ITEM_UNITS } from "@/db/schema/pricebook";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import Link from "next/link";
import {
  listAssemblies,
  listAssemblyItemsWithPricingForAssemblies,
  listPriceBookItems,
} from "@/modules/pricebook";
import { money, percentFromBps } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { createItemAction, deleteItemAction, updateItemAction } from "./actions";

interface PriceBookPageProps {
  searchParams: Promise<{ error?: string; itemsPage?: string }>;
}

/** Items page size (polish audit I11 — the list was previously unbounded, one full inline edit form per row). */
const ITEMS_PAGE_SIZE = 100;

function formatBps(bps: number | null): string {
  return bps === null ? "—" : percentFromBps(bps, 2);
}

/**
 * Price book settings (T036 binding decision 3). `requireRole` runs here
 * too, not just in settings/layout.tsx — belt-and-suspenders per the
 * brief's explicit "keep server-side requireRole('owner_office') on
 * mutations" instruction; every mutation action re-checks it independently
 * as well.
 *
 * This is a pro surface, so the rules tighten to ledger pitch — the same
 * grammar as the guided sheets, two line-heights apart. An industry-baseline
 * row is PENCIL: it is a number nobody at this company has confirmed yet, and
 * the world already has a mark that means exactly that.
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
        lede="Materials, labor, equipment, and disposal costs used to price estimate lines. Industry-baseline rows are starter numbers, not your real costs — replace them with your own pricing, and know that any estimate still using a baseline-priced line requires review before it can go out as a proposal."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      <TicketFrame title="Items" note={`${items.length} on this page`}>
        {items.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>No items yet — import a CSV or write the first line below.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {items.map((item) => (
              <li key={item.id} className="px-4 py-2">
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className={`text-sm font-medium ${item.baselineLabeled ? "pencil-mark" : "text-ink"}`}>
                        {item.name}
                      </span>
                      <span className="t-data text-xs text-ink-soft">
                        {item.kind} · {item.unit}
                      </span>
                      {item.baselineLabeled && <Chip tone="pencil">Industry baseline</Chip>}
                    </span>
                    <span className="t-data text-sm text-ink">
                      {money(item.unitCostCents)} · markup {formatBps(item.defaultMarkupBps)}
                    </span>
                  </summary>

                  <div className="mt-3 flex flex-col gap-4 border-t border-rule pt-3">
                    <form action={updateItemAction} className="flex flex-wrap items-end gap-3">
                      <input type="hidden" name="priceBookItemId" value={item.id} />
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
                      <Field label="Unit cost ($)" className="w-32">
                        <input
                          type="number"
                          step="0.01"
                          name="unitCostDollars"
                          defaultValue={(item.unitCostCents / 100).toFixed(2)}
                          required
                          aria-label={`Unit cost for ${item.name}`}
                          className="t-field text-right"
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
                      <button type="submit" className="t-btn" aria-label={`Save ${item.name}`}>
                        Save
                      </button>
                    </form>
                    <form action={deleteItemAction}>
                      <input type="hidden" name="priceBookItemId" value={item.id} />
                      <button type="submit" className="t-btn-void" aria-label={`Delete ${item.name}`}>
                        Delete item
                      </button>
                    </form>
                  </div>
                </details>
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
          <Field label="Unit cost ($)" className="w-32">
            <input type="number" step="0.01" name="unitCostDollars" required className="t-field text-right" />
          </Field>
          <Field label="Markup (%)" className="w-28">
            <input type="number" step="0.01" name="defaultMarkupPercent" className="t-field text-right" />
          </Field>
          <Field label="SKU" className="w-36">
            <input type="text" name="sku" className="t-field" />
          </Field>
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
