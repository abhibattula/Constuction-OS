import Link from "next/link";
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
import { createMeasurementAction, updateQuantitiesAction, verifyMeasurementAction } from "./actions";
import { ConfirmSubmitButton } from "./confirm-submit-button";
import { PhotoUploader } from "./photo-uploader";

interface MeasurementPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

const PITCH_OPTIONS = ["1/12", "2/12", "3/12", "4/12", "5/12", "6/12", "7/12", "8/12", "9/12", "10/12", "11/12", "12/12"];

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const SECONDARY_BUTTON_CLASS =
  "self-start rounded-default border border-muted px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

/** Shared numeric/select quantity inputs, pre-filled from `defaults` when editing an existing report. */
function QuantityFields({ defaults }: { defaults?: MeasurementReportWithNames | null }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <label className={LABEL_CLASS}>
        Total area (sqft)
        <input
          type="number"
          step="0.01"
          name="totalAreaSqft"
          defaultValue={defaults?.totalAreaSqft ?? ""}
          className={FIELD_CLASS}
        />
      </label>
      <label className={LABEL_CLASS}>
        Squares
        <input type="number" step="0.01" name="squares" defaultValue={defaults?.squares ?? ""} className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Predominant pitch
        <select name="predominantPitch" defaultValue={defaults?.predominantPitch ?? ""} className={FIELD_CLASS}>
          <option value="">Unknown</option>
          {PITCH_OPTIONS.map((pitch) => (
            <option key={pitch} value={pitch}>
              {pitch}
            </option>
          ))}
        </select>
      </label>
      <label className={LABEL_CLASS}>
        Ridge (ft)
        <input type="number" step="0.1" name="ridgeFt" defaultValue={defaults?.ridgeFt ?? ""} className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Hip (ft)
        <input type="number" step="0.1" name="hipFt" defaultValue={defaults?.hipFt ?? ""} className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Valley (ft)
        <input type="number" step="0.1" name="valleyFt" defaultValue={defaults?.valleyFt ?? ""} className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Eave (ft)
        <input type="number" step="0.1" name="eaveFt" defaultValue={defaults?.eaveFt ?? ""} className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Rake (ft)
        <input type="number" step="0.1" name="rakeFt" defaultValue={defaults?.rakeFt ?? ""} className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Penetrations (count)
        <input
          type="number"
          step="1"
          name="penetrationsCount"
          defaultValue={defaults?.penetrationsCount ?? ""}
          className={FIELD_CLASS}
        />
      </label>
      <label className={LABEL_CLASS}>
        Suggested waste (bps)
        <input
          type="number"
          step="1"
          name="wasteSuggestedBps"
          defaultValue={defaults?.wasteSuggestedBps ?? 0}
          className={FIELD_CLASS}
        />
      </label>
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
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <Link href={`/properties/${propertyId}`} className="text-sm text-accent underline underline-offset-2 hover:no-underline">
          &larr; {propertyRow.addressLine1}
        </Link>
        <h1 className="text-2xl font-semibold">Measurement</h1>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <section className="flex flex-col gap-3 rounded-default border border-muted p-4">
        <h2 className="text-lg font-medium">Property photos</h2>
        <p className="text-xs text-foreground/60">
          Reference photos for photo-assisted entry — quantities are still typed in by hand from these; nothing here is
          read by AI.
        </p>
        {photos.length === 0 ? (
          <p className="text-sm text-foreground/70">No photos yet.</p>
        ) : (
          <ul className="flex flex-wrap gap-3">
            {photosWithSrc.map(({ photo, src }) => (
              <li key={photo.id} className="w-32">
                {src ? (
                  // eslint-disable-next-line @next/next/no-img-element -- external R2 object, not a local/optimizable asset
                  <img
                    src={src}
                    alt=""
                    className="h-32 w-32 rounded-default border border-muted object-cover"
                  />
                ) : (
                  <span className="flex h-32 w-32 items-center justify-center break-all rounded-default border border-muted p-1 text-center text-[10px] text-foreground/60">
                    {photo.storageKey}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <PhotoUploader propertyId={propertyId} />
      </section>

      <section className="flex flex-col gap-3 rounded-default border border-muted p-4">
        <h2 className="text-lg font-medium">New measurement</h2>
        <form action={createMeasurementAction} className="flex flex-col gap-4">
          <input type="hidden" name="propertyId" value={propertyId} />
          <fieldset className="flex gap-4 text-sm">
            <legend className="mb-1 text-sm font-medium">Entry mode</legend>
            <label className="flex items-center gap-2">
              <input type="radio" name="mode" value="manual" defaultChecked /> Manual
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="mode" value="photo" /> Photo-assisted
            </label>
          </fieldset>
          <QuantityFields />
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Save measurement
          </button>
        </form>
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-lg font-medium">Existing reports</h2>
        {reports.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No reports yet.</p>
        ) : (
          reports.map((report) => (
            <div key={report.id} className="flex flex-col gap-3 rounded-default border border-muted p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-foreground/70">
                <span>
                  {report.provenance} &middot; {report.status} &middot; entered by {report.enteredByName ?? "unknown"}
                </span>
                <span>
                  {report.verifiedByName ? (
                    <span className="rounded-default bg-muted px-2 py-1 text-xs font-medium">
                      Verified by {report.verifiedByName}
                    </span>
                  ) : (
                    <span className="rounded-default border border-muted px-2 py-1 text-xs">Not verified</span>
                  )}
                </span>
              </div>

              <form action={updateQuantitiesAction} className="flex flex-col gap-4">
                <input type="hidden" name="propertyId" value={propertyId} />
                <input type="hidden" name="measurementReportId" value={report.id} />
                <QuantityFields defaults={report} />
                {report.verifiedByName ? (
                  <ConfirmSubmitButton
                    message="This report is verified — saving changes will clear its verification. Continue?"
                    className={PRIMARY_BUTTON_CLASS}
                  >
                    Save changes (clears verification)
                  </ConfirmSubmitButton>
                ) : (
                  <button type="submit" className={PRIMARY_BUTTON_CLASS}>
                    Save changes
                  </button>
                )}
              </form>

              {!report.verifiedByName && (
                <form action={verifyMeasurementAction}>
                  <input type="hidden" name="propertyId" value={propertyId} />
                  <input type="hidden" name="measurementReportId" value={report.id} />
                  <button type="submit" className={SECONDARY_BUTTON_CLASS}>
                    Mark as verified
                  </button>
                </form>
              )}
            </div>
          ))
        )}
      </section>
    </div>
  );
}
