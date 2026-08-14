import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { property } from "@/db/schema/property";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  listMeasurementReportsForPropertyWithNames,
  type MeasurementReportWithNames,
} from "@/modules/measurement";
import { presignMediaUrl } from "@/integrations/r2";
import { listPropertyPhotos } from "@/modules/measurement/photos";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, TicketBlock } from "@/app/_ui/ticket";
import { createMeasurementAction, updateQuantitiesAction, verifyMeasurementAction } from "./actions";
import { ConfirmSubmitButton } from "@/app/_ui/confirm-submit-button";
import { PhotoUploader } from "./photo-uploader";

interface MeasurementPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

const PITCH_OPTIONS = ["1/12", "2/12", "3/12", "4/12", "5/12", "6/12", "7/12", "8/12", "9/12", "10/12", "11/12", "12/12"];

/**
 * Shared numeric/select quantity inputs, pre-filled from `defaults` when
 * editing an existing report.
 *
 * These are the measurement plate: the quantities every estimate line is
 * priced from, typed into ruled blanks. Repeated instances are disambiguated
 * by the `<fieldset>`/`<legend>` each caller wraps them in (polish audit I15) —
 * without that, N reports produced N identical sets of labels and it was
 * genuinely easy to overwrite the wrong one.
 */
function QuantityFields({ defaults }: { defaults?: MeasurementReportWithNames | null }) {
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
      <Field label="Total area (sqft)">
        <input type="number" step="0.01" name="totalAreaSqft" defaultValue={defaults?.totalAreaSqft ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Squares">
        <input type="number" step="0.01" name="squares" defaultValue={defaults?.squares ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Predominant pitch">
        <select name="predominantPitch" defaultValue={defaults?.predominantPitch ?? ""} className="t-field">
          <option value="">Unknown</option>
          {PITCH_OPTIONS.map((pitch) => (
            <option key={pitch} value={pitch}>
              {pitch}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Ridge (ft)">
        <input type="number" step="0.1" name="ridgeFt" defaultValue={defaults?.ridgeFt ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Hip (ft)">
        <input type="number" step="0.1" name="hipFt" defaultValue={defaults?.hipFt ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Valley (ft)">
        <input type="number" step="0.1" name="valleyFt" defaultValue={defaults?.valleyFt ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Eave (ft)">
        <input type="number" step="0.1" name="eaveFt" defaultValue={defaults?.eaveFt ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Rake (ft)">
        <input type="number" step="0.1" name="rakeFt" defaultValue={defaults?.rakeFt ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Penetrations (count)">
        <input type="number" step="1" name="penetrationsCount" defaultValue={defaults?.penetrationsCount ?? ""} className="t-field text-right" />
      </Field>
      <Field label="Suggested waste (bps)">
        <input type="number" step="1" name="wasteSuggestedBps" defaultValue={defaults?.wasteSuggestedBps ?? 0} className="t-field text-right" />
      </Field>
    </div>
  );
}

export default async function MeasurementPage({ params, searchParams }: MeasurementPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: propertyId } = await params;
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  const propertyRow = await withCompany(session.companyId, async (tx) => {
    const [row] = await tx
      .select({ id: property.id, addressLine1: property.addressLine1 })
      .from(property)
      .where(eq(property.id, propertyId))
      .limit(1);
    return row ?? null;
  });
  if (!propertyRow) {
    notFound();
  }

  const [reports, photos] = await Promise.all([
    listMeasurementReportsForPropertyWithNames(session, propertyId),
    listPropertyPhotos(session, propertyId),
  ]);

  // Private bucket (fix round 1, review finding 1): photos render through
  // short-lived presigned GETs minted at render time, never a public URL.
  const photosWithSrc = await Promise.all(photos.map(async (photo) => ({ photo, src: await presignMediaUrl(session.companyId, photo.storageKey) })));

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        backHref={`/properties/${propertyId}`}
        backLabel={propertyRow.addressLine1}
        title="Measurement"
        meta={`${reports.length} report${reports.length === 1 ? "" : "s"}`}
        lede="These quantities are what every estimate line is priced from. A verified report is one a human has checked."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      <TicketBlock title="Property photos" note={`${photos.length}`}>
        <div className="flex flex-col gap-4">
          <p className="text-sm text-ink-soft">
            Reference photos for photo-assisted entry — quantities are still typed in by hand from these; nothing here is
            read by AI.
          </p>
          {photos.length === 0 ? (
            <Blanks lines={2}>No photos yet.</Blanks>
          ) : (
            <ul className="flex flex-wrap gap-3">
              {photosWithSrc.map(({ photo, src }, index) => (
                <li key={photo.id}>
                  {src ? (
                    // eslint-disable-next-line @next/next/no-img-element -- external R2 object, not a local/optimizable asset
                    <img
                      src={src}
                      alt={`Property photo ${index + 1}`}
                      className="h-32 w-32 border border-edge object-cover"
                    />
                  ) : (
                    <span className="t-data flex h-32 w-32 items-center justify-center break-all border border-dashed border-pencil p-1 text-center text-xs text-ink-soft">
                      {photo.storageKey}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <PhotoUploader propertyId={propertyId} />
        </div>
      </TicketBlock>

      <TicketBlock title="New measurement">
        <form action={createMeasurementAction} className="flex flex-col gap-5">
          <input type="hidden" name="propertyId" value={propertyId} />
          <fieldset className="flex flex-wrap gap-5 border border-rule p-3">
            <legend className="t-label px-1">Entry mode</legend>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input type="radio" name="mode" value="manual" defaultChecked className="h-4 w-4" /> Manual
            </label>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input type="radio" name="mode" value="photo" className="h-4 w-4" /> Photo-assisted
            </label>
          </fieldset>
          <fieldset className="flex flex-col gap-3 border border-rule p-3">
            <legend className="t-label px-1">Quantities</legend>
            <QuantityFields />
          </fieldset>
          <button type="submit" className="t-btn-stamp self-start">
            Save measurement
          </button>
        </form>
      </TicketBlock>

      <section aria-labelledby="existing-reports" className="flex flex-col gap-4">
        <h2 id="existing-reports" className="t-label border-b-[3px] border-double border-ink pb-2">
          Existing reports
        </h2>
        {reports.length === 0 ? (
          <Blanks lines={3}>No reports yet.</Blanks>
        ) : (
          <ul className="flex flex-col gap-4">
            {reports.map((report, index) => {
              // Polish audit I15: every repeated control on this page names the
              // report it acts on. Measurements feed quantity math straight into
              // estimate pricing, and clearing a verified report's verification
              // is a destructive, audited change — "Save changes" appearing N
              // times with no way to tell which report it belonged to was a real
              // way to overwrite the wrong one.
              const reportName = `Report ${index + 1} · ${report.provenance}`;
              return (
                <li key={report.id} className="border border-edge bg-ground-raised">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule bg-ground-sunk px-4 py-2">
                    <h3 className="t-label">
                      {reportName}
                      <span className="font-normal normal-case"> · entered by {report.enteredByName ?? "unknown"}</span>
                    </h3>
                    <Chip tone={report.verifiedByName ? "ink" : "pencil"}>
                      {report.verifiedByName ? `Verified by ${report.verifiedByName}` : "Not verified"}
                    </Chip>
                  </div>

                  <div className="flex flex-col gap-4 px-4 py-4">
                    <form action={updateQuantitiesAction} className="flex flex-col gap-4">
                      <input type="hidden" name="propertyId" value={propertyId} />
                      <input type="hidden" name="measurementReportId" value={report.id} />
                      <fieldset className="flex flex-col gap-3 border border-rule p-3">
                        <legend className="t-label px-1">{reportName} quantities</legend>
                        <QuantityFields defaults={report} />
                      </fieldset>
                      {report.verifiedByName ? (
                        <ConfirmSubmitButton
                          message="This report is verified — saving changes will clear its verification. Continue?"
                          className="t-btn-stamp self-start"
                          ariaLabel={`Save changes to ${reportName} (clears verification)`}
                        >
                          Save changes (clears verification)
                        </ConfirmSubmitButton>
                      ) : (
                        <button type="submit" className="t-btn-stamp self-start" aria-label={`Save changes to ${reportName}`}>
                          Save changes
                        </button>
                      )}
                    </form>

                    {!report.verifiedByName && (
                      <form action={verifyMeasurementAction}>
                        <input type="hidden" name="propertyId" value={propertyId} />
                        <input type="hidden" name="measurementReportId" value={report.id} />
                        <button type="submit" className="t-btn" aria-label={`Mark ${reportName} as verified`}>
                          Mark as verified
                        </button>
                      </form>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
