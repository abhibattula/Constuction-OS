import Link from "next/link";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listMeasurementReportsForProperty } from "@/modules/measurement";
import { listEstimatesForProperty } from "@/modules/estimate";
import { createEstimateAction } from "./actions";

interface PropertyPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

/**
 * Minimal property detail page (T030 prerequisite): address, geocode
 * status, link to measurement entry, and — since T036 requires "create an
 * estimate from a property" — the linked measurement reports and a form to
 * start an estimate, plus the property's existing estimates. Kept spartan
 * per group-G-brief.md binding decision 2.
 */
export default async function PropertyPage({ params, searchParams }: PropertyPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id } = await params;
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  const data = await withCompany(session.companyId, async (tx) => {
    const [propertyRow] = await tx
      .select({
        id: property.id,
        addressLine1: property.addressLine1,
        addressLine2: property.addressLine2,
        city: property.city,
        state: property.state,
        zip: property.zip,
        geocodeStatus: property.geocodeStatus,
        roofNotes: property.roofNotes,
        customerName: customer.primaryName,
        customerId: customer.id,
      })
      .from(property)
      .innerJoin(customer, eq(customer.id, property.customerId))
      .where(eq(property.id, id))
      .limit(1);
    return propertyRow ?? null;
  });

  if (!data) {
    notFound();
  }

  const [measurementReports, estimates] = await Promise.all([
    listMeasurementReportsForProperty(session, id),
    listEstimatesForProperty(session, id),
  ]);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">{data.addressLine1}</h1>
        <p className="text-sm text-foreground/70">
          {data.addressLine2 ? `${data.addressLine2}, ` : ""}
          {data.city}, {data.state} {data.zip}
        </p>
        <p className="text-sm text-foreground/70">Customer: {data.customerName}</p>
        <p className="text-xs text-foreground/60">
          Geocode: {data.geocodeStatus ?? "not geocoded"}
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-medium">Measurement reports</h2>
          <Link
            href={`/properties/${id}/measurement`}
            className="text-sm text-accent underline underline-offset-2 hover:no-underline"
          >
            Manage measurements
          </Link>
        </div>
        {measurementReports.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">
            No measurements yet.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
            {measurementReports.map((report) => (
              <li key={report.id} className="flex items-center justify-between gap-4 p-3 text-sm">
                <span>
                  {report.provenance} &middot; {report.status}
                  {report.squares != null ? ` — ${report.squares} sq` : ""}
                </span>
                <span className="text-xs text-foreground/60">
                  {report.verifiedBy ? "verified" : "unverified"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Estimates</h2>
        {estimates.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">
            No estimates yet.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
            {estimates.map((est) => (
              <li key={est.id}>
                <Link
                  href={`/estimates/${est.id}`}
                  className="flex items-center justify-between gap-4 p-3 text-sm hover:bg-muted"
                >
                  <span>
                    {est.jobType} &middot; revision {est.revision}
                  </span>
                  <span className="text-xs text-foreground/60">{est.status}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}

        <form action={createEstimateAction} className="flex flex-wrap items-end gap-3 rounded-default border border-muted p-4">
          <input type="hidden" name="propertyId" value={id} />
          <label className="flex flex-col gap-1 text-sm">
            Job type
            <select name="jobType" defaultValue="replacement" className={FIELD_CLASS} required>
              <option value="replacement">Replacement</option>
              <option value="repair">Repair</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Link measurement (optional)
            <select name="measurementReportId" defaultValue="" className={FIELD_CLASS}>
              <option value="">None</option>
              {measurementReports.map((report) => (
                <option key={report.id} value={report.id}>
                  {report.provenance} &middot; {report.status}
                  {report.squares != null ? ` (${report.squares} sq)` : ""}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className={BUTTON_CLASS}>
            Start estimate
          </button>
        </form>
      </section>
    </div>
  );
}
