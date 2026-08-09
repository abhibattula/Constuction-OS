import { PRICE_BOOK_ITEM_KINDS, PRICE_BOOK_ITEM_UNITS } from "@/db/schema/pricebook";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import Link from "next/link";
import {
  listAssemblies,
  listAssemblyItemsWithPricingForAssemblies,
  listPriceBookItems,
} from "@/modules/pricebook";
import { createItemAction, deleteItemAction, updateItemAction } from "./actions";

interface PriceBookPageProps {
  searchParams: Promise<{ error?: string; itemsPage?: string }>;
}

/** Items page size (polish audit I11 — the list was previously unbounded, one full inline edit form per row). */
const ITEMS_PAGE_SIZE = 100;

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const DANGER_BUTTON_CLASS =
  "self-start rounded-default border border-red-300 px-3 py-1.5 text-xs font-medium text-red-800 hover:bg-red-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

function formatBps(bps: number | null): string {
  return bps === null ? "—" : `${(bps / 100).toFixed(2)}%`;
}

/**
 * Price book settings (T036 binding decision 3). `requireRole` runs here
 * too, not just in settings/layout.tsx — belt-and-suspenders per the
 * brief's explicit "keep server-side requireRole('owner_office') on
 * mutations" instruction; every mutation action re-checks it independently
 * as well.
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
        <h1 className="text-2xl font-semibold">Price book</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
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
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Price book</h1>
          <a
            href="/settings/price-book/import"
            className="text-sm text-accent underline underline-offset-2 hover:no-underline"
          >
            Import from CSV
          </a>
        </div>
        <p className="max-w-2xl text-sm text-foreground/70">
          Materials, labor, equipment, and disposal costs used to price estimate lines.{" "}
          <strong>Industry baseline</strong> rows are Construction OS&apos;s starter numbers, not your real costs —
          replace them with your own pricing, and know that any estimate still using a baseline-priced line requires
          review before it can go out as a proposal.
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Items</h2>
        {items.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No items yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
            {items.map((item) => (
              <li key={item.id} className="p-3">
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-sm">
                    <span className="flex items-center gap-2">
                      <span className="font-medium">{item.name}</span>
                      <span className="text-foreground/60">
                        {item.kind} &middot; {item.unit}
                      </span>
                      {item.baselineLabeled && (
                        <span className="rounded-default bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">
                          Industry baseline
                        </span>
                      )}
                    </span>
                    <span className="text-foreground/70">
                      {formatCents(item.unitCostCents)} &middot; markup {formatBps(item.defaultMarkupBps)}
                    </span>
                  </summary>

                  <div className="mt-3 flex flex-col gap-3 border-t border-muted pt-3">
                    <form action={updateItemAction} className="flex flex-wrap items-end gap-3">
                      <input type="hidden" name="priceBookItemId" value={item.id} />
                      <label className={LABEL_CLASS}>
                        Name
                        <input type="text" name="name" defaultValue={item.name} required className={FIELD_CLASS} />
                      </label>
                      <label className={LABEL_CLASS}>
                        Unit cost ($)
                        <input
                          type="number"
                          step="0.01"
                          name="unitCostDollars"
                          defaultValue={(item.unitCostCents / 100).toFixed(2)}
                          required
                          className={FIELD_CLASS}
                        />
                      </label>
                      <label className={LABEL_CLASS}>
                        Markup (%)
                        <input
                          type="number"
                          step="0.01"
                          name="defaultMarkupPercent"
                          defaultValue={item.defaultMarkupBps === null ? "" : (item.defaultMarkupBps / 100).toFixed(2)}
                          className={FIELD_CLASS}
                        />
                      </label>
                      <label className={LABEL_CLASS}>
                        SKU
                        <input type="text" name="sku" defaultValue={item.sku ?? ""} className={FIELD_CLASS} />
                      </label>
                      <button type="submit" className={PRIMARY_BUTTON_CLASS}>
                        Save
                      </button>
                    </form>
                    <form action={deleteItemAction}>
                      <input type="hidden" name="priceBookItemId" value={item.id} />
                      <button type="submit" className={DANGER_BUTTON_CLASS}>
                        Delete item
                      </button>
                    </form>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}

        {(pageNumber > 1 || hasNextItemsPage) && (
          <nav className="flex items-center gap-3 text-sm" aria-label="Price book item pages">
            {pageNumber > 1 && (
              <Link href={`/settings/price-book?itemsPage=${pageNumber - 1}`} className="text-accent underline underline-offset-2 hover:no-underline">
                Previous page
              </Link>
            )}
            <span className="text-foreground/60">Page {pageNumber}</span>
            {hasNextItemsPage && (
              <Link href={`/settings/price-book?itemsPage=${pageNumber + 1}`} className="text-accent underline underline-offset-2 hover:no-underline">
                Next page
              </Link>
            )}
          </nav>
        )}

        <form action={createItemAction} className="flex flex-wrap items-end gap-3 rounded-default border border-muted p-4">
          <label className={LABEL_CLASS}>
            Kind
            <select name="kind" defaultValue="material" className={FIELD_CLASS} required>
              {PRICE_BOOK_ITEM_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>
          <label className={LABEL_CLASS}>
            Name
            <input type="text" name="name" required className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Unit
            <select name="unit" defaultValue="ea" className={FIELD_CLASS} required>
              {PRICE_BOOK_ITEM_UNITS.map((unit) => (
                <option key={unit} value={unit}>
                  {unit}
                </option>
              ))}
            </select>
          </label>
          <label className={LABEL_CLASS}>
            Unit cost ($)
            <input type="number" step="0.01" name="unitCostDollars" required className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Markup (%)
            <input type="number" step="0.01" name="defaultMarkupPercent" className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            SKU
            <input type="text" name="sku" className={FIELD_CLASS} />
          </label>
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Add item
          </button>
        </form>
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Assemblies</h2>
        <p className="text-sm text-foreground/70">
          Bundles of items whose quantities are computed from a linked measurement. Formulas are read-only here.
        </p>
        {assembliesWithItems.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No assemblies yet.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {assembliesWithItems.map(({ assembly: asm, items: asmItems }) => (
              <li key={asm.id} className="rounded-default border border-muted p-4">
                <p className="font-medium">
                  {asm.name} <span className="text-sm font-normal text-foreground/60">({asm.jobType})</span>
                </p>
                <ul className="mt-2 flex flex-col gap-1 text-sm">
                  {asmItems.map((asmItem) => (
                    <li key={asmItem.assemblyItemId} className="flex flex-wrap justify-between gap-2 text-foreground/80">
                      <span>{asmItem.priceBookItem.name}</span>
                      <code className="rounded-default bg-muted px-2 py-0.5 text-xs">{asmItem.quantityFormula}</code>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
