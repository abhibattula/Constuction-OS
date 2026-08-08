import Link from "next/link";
import { asc, eq } from "drizzle-orm";
import { withCompany } from "@/db";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";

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
      <header>
        <h1 className="text-2xl font-semibold">Properties</h1>
      </header>

      {rows.length === 0 ? (
        <p className="rounded-default border border-muted p-6 text-sm text-foreground/70">
          No properties yet.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
          {rows.map((row) => (
            <li key={row.id}>
              <Link
                href={`/properties/${row.id}`}
                className="flex items-center justify-between gap-4 p-4 text-sm hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-[-2px]"
              >
                <span className="flex flex-col">
                  <span className="font-medium">{row.addressLine1}</span>
                  <span className="text-foreground/70">
                    {row.city}, {row.state} {row.zip} &middot; {row.customerName}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-foreground/60">
                  {row.geocodeStatus ?? "not geocoded"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
