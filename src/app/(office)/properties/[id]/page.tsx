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
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { createEstimateAction } from "./actions";

interface PropertyPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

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
    <div className="flex flex-col gap-6">
      <Masthead
        title={data.addressLine1}
        meta={
          <span className="flex flex-wrap items-center gap-x-3">
            <span>
              {data.city.toUpperCase()}, {data.state} {data.zip}
            </span>
            <span aria-hidden="true">·</span>
            <span>{data.geocodeStatus ?? "not geocoded"}</span>
          </span>
        }
        chips={<Chip>{data.customerName}</Chip>}
        lede={data.addressLine2 ? `${data.addressLine2}` : undefined}
      />

      {error && <ErrorNotice heading="Not started">{error}</ErrorNotice>}

      <TicketFrame
        title="Measurement reports"
        note={`${measurementReports.length}`}
        actions={
          <Link href={`/properties/${id}/measurement`} className="t-link text-sm">
            Manage measurements
          </Link>
        }
      >
        {measurementReports.length === 0 ? (
          <div className="p-4">
            <Blanks lines={2}>No measurements yet — quantities are what the whole estimate is priced from.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {measurementReports.map((report) => (
              <li key={report.id} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-4 py-2">
                <span className="t-data text-sm text-ink">
                  {report.provenance} · {report.status}
                  {report.squares != null ? ` — ${report.squares} sq` : ""}
                </span>
                <Chip tone={report.verifiedBy ? "ink" : "pencil"}>{report.verifiedBy ? "Verified" : "Unverified"}</Chip>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      <TicketFrame title="Estimates" note={`${estimates.length}`}>
        {estimates.length === 0 ? (
          <div className="p-4">
            <Blanks lines={2}>No estimates yet.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {estimates.map((est) => (
              <li key={est.id}>
                <Link
                  href={`/estimates/${est.id}`}
                  className="ruled-row flex flex-wrap items-center justify-between gap-3 px-4 py-2 hover:bg-ground-sunk"
                >
                  <span className="t-data text-sm text-ink">
                    {est.jobType} · revision {est.revision}
                  </span>
                  <Chip tone={est.status === "approved" ? "ink" : "pencil"}>{est.status}</Chip>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      <TicketBlock title="Start an estimate">
        <form action={createEstimateAction} className="flex flex-wrap items-end gap-4">
          <input type="hidden" name="propertyId" value={id} />
          <Field label="Job type" className="w-44">
            <select name="jobType" defaultValue="replacement" className="t-field" required>
              <option value="replacement">Replacement</option>
              <option value="repair">Repair</option>
            </select>
          </Field>
          <Field label="Link measurement (optional)" className="min-w-[16rem] flex-1">
            <select name="measurementReportId" defaultValue="" className="t-field">
              <option value="">None</option>
              {measurementReports.map((report) => (
                <option key={report.id} value={report.id}>
                  {report.provenance} · {report.status}
                  {report.squares != null ? ` (${report.squares} sq)` : ""}
                </option>
              ))}
            </select>
          </Field>
          <button type="submit" className="t-btn-stamp">
            Start estimate
          </button>
        </form>
      </TicketBlock>
    </div>
  );
}
