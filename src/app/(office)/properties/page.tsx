import Link from "next/link";
import { asc, eq } from "drizzle-orm";
import { withCompany } from "@/db";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { Blanks, Chip, Masthead, TicketFrame } from "@/app/_ui/ticket";

/**
 * Properties list (T030 prerequisite): company-scoped, spartan. Every
 * property belongs to a customer (data-model.md: "one customer <-> many
 * properties"), so this is a simple property/customer join, newest-address
 * first is not meaningful here — ordered by address for predictable
 * scanning instead.
 *
 * `requireSession()` is wrapped exactly like src/app/(office)/page.tsx
 * (T020): the (office) layout is the real auth boundary, but Next can
 * independently attempt to statically render this page during `next build`
 * with zero env vars, so an unauthenticated throw here must resolve to a
 * harmless empty render rather than fail the build.
 */
export default async function PropertiesPage() {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const rows = hasIntegration("database")
    ? await withCompany(session.companyId, (tx) =>
        tx
          .select({
            id: property.id,
            addressLine1: property.addressLine1,
            city: property.city,
            state: property.state,
            zip: property.zip,
            geocodeStatus: property.geocodeStatus,
            customerName: customer.primaryName,
          })
          .from(property)
          .innerJoin(customer, eq(customer.id, property.customerId))
          .orderBy(asc(property.addressLine1)),
      )
    : [];

  return (
    <div className="flex flex-col gap-6">
      <Masthead title="Properties" meta={`${rows.length} on file`} />

      {rows.length === 0 ? (
        <Blanks lines={4}>No properties yet. They arrive with a lead, or you can add one from a lead.</Blanks>
      ) : (
        <TicketFrame title="All properties" note={`${rows.length} line${rows.length === 1 ? "" : "s"}`}>
          <ul className="ruled" data-density="ledger">
            {rows.map((row) => (
              <li key={row.id}>
                <Link
                  href={`/properties/${row.id}`}
                  className="ruled-row flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2 hover:bg-ground-sunk"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm font-medium text-ink">{row.addressLine1}</span>
                    <span className="t-data text-xs text-ink-soft">
                      {row.city}, {row.state} {row.zip} · {row.customerName}
                    </span>
                  </span>
                  <Chip tone={row.geocodeStatus ? "ink" : "pencil"}>{row.geocodeStatus ?? "not geocoded"}</Chip>
                </Link>
              </li>
            ))}
          </ul>
        </TicketFrame>
      )}
    </div>
  );
}
