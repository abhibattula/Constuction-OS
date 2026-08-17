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

/**
 * THE ONLY PITCH CONTROL ON THIS PAGE (review finding 5). `pitch_rise` is
 * derived from whichever of these is chosen — see `quantities-form.ts` for
 * why a second numeric control was removed rather than reconciled.
 *
 * Extended past 12/12 by the same fix: the removed control offered rises up
 * to 18, and a genuinely steep roof must stay enterable.
 */
const PITCH_OPTIONS = [
  "1/12",
  "2/12",
  "3/12",
  "4/12",
  "5/12",
  "6/12",
  "7/12",
  "8/12",
  "9/12",
  "10/12",
  "11/12",
  "12/12",
  "14/12",
  "16/12",
  "18/12",
];

const ACCESS_RATING_OPTIONS: readonly (readonly [number, string])[] = [
  [1, "1 — open, drive right up"],
  [2, "2 — easy, minor obstruction"],
  [3, "3 — tight, some hand-carry"],
  [4, "4 — difficult, long carry"],
  [5, "5 — no truck access at all"],
];

const DECKING_CONDITION_OPTIONS: readonly (readonly [string, string])[] = [
  ["good", "Good — sound throughout"],
  ["fair", "Fair — spot replacement likely"],
  ["poor", "Poor — expect broad replacement"],
];

/** One labelled numeric blank. Blank means "not measured" everywhere on this form. */
function Quantity({
  name,
  label,
  value,
  step = "0.1",
}: {
  name: string;
  label: string;
  value: number | null | undefined;
  step?: string;
}) {
  return (
    <Field label={label}>
      <input type="number" step={step} name={name} defaultValue={value ?? ""} className="t-field text-right" />
    </Field>
  );
}

/** A named band of the plate. Nested inside the caller's report-naming fieldset, so a screen reader hears "Report 2 quantities, Roof and pitch, Squares". */
function Group({ legend, children }: { legend: string; children: React.ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-3 border border-rule p-3">
      <legend className="t-label px-1">{legend}</legend>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">{children}</div>
    </fieldset>
  );
}

/**
 * Shared quantity inputs, pre-filled from `defaults` when editing an
 * existing report.
 *
 * These are the measurement plate: the quantities every estimate line is
 * priced from, typed into ruled blanks. Repeated instances are disambiguated
 * by the `<fieldset>`/`<legend>` each caller wraps them in (polish audit I15) —
 * without that, N reports produced N identical sets of labels and it was
 * genuinely easy to overwrite the wrong one.
 *
 * GROUPED, not listed (T026). Feature 002 takes this form from ten fields to
 * twenty-four, and twenty-four undifferentiated blanks is a form people fill
 * in wrongly and then stop filling in at all. The four bands below are the
 * order a roof is actually measured: the planes, then their edges, then what
 * sticks through them, then what the crew has to work around.
 *
 * EVERY NEW FIELD MAY BE LEFT BLANK, and blank is not zero. A blank
 * `layer_count` means nobody counted the layers, which is what lets the
 * estimate say a tear-off condition could not be evaluated instead of
 * quietly pricing one layer.
 */
function QuantityFields({ defaults }: { defaults?: MeasurementReportWithNames | null }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-ink-soft">
        Leave a field blank when it was not measured. Blank is not zero — a blank field tells the estimate that a
        condition could not be checked, instead of pricing the job as though the answer were none.
      </p>

      <Group legend="Roof and pitch">
        <Quantity name="totalAreaSqft" label="Total area (sqft)" value={defaults?.totalAreaSqft} step="0.01" />
        <Quantity name="squares" label="Squares" value={defaults?.squares} step="0.01" />
        {/*
          ONE control for the pitch, not two (review finding 5). The steep-slope
          charge keys off `pitch_rise`, which is derived from this selection on
          save — so correcting the pitch here is guaranteed to correct the number
          the money is computed from. A second, independently-posted rise select
          made those two able to disagree, and the disagreement was worth $500 on
          a walk-on roof.
        */}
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
        <Quantity name="steepSqft" label="Steep area (sqft)" value={defaults?.steepSqft} step="0.01" />
        <Quantity name="lowSlopeSqft" label="Low-slope area (sqft)" value={defaults?.lowSlopeSqft} step="0.01" />
      </Group>

      <Group legend="Edges and lines">
        <Quantity name="ridgeFt" label="Ridge (ft)" value={defaults?.ridgeFt} />
        <Quantity name="hipFt" label="Hip (ft)" value={defaults?.hipFt} />
        <Quantity name="valleyFt" label="Valley (ft)" value={defaults?.valleyFt} />
        <Quantity name="eaveFt" label="Eave (ft)" value={defaults?.eaveFt} />
        <Quantity name="rakeFt" label="Rake (ft)" value={defaults?.rakeFt} />
        <Quantity name="flashingFt" label="Flashing (ft)" value={defaults?.flashingFt} />
        <Quantity name="stepFlashingFt" label="Step flashing (ft)" value={defaults?.stepFlashingFt} />
        <Quantity name="gutterFt" label="Gutter (ft)" value={defaults?.gutterFt} />
        <Quantity name="downspoutFt" label="Downspout (ft)" value={defaults?.downspoutFt} />
      </Group>

      <Group legend="Penetrations">
        <Quantity name="penetrationsCount" label="Penetrations (count)" value={defaults?.penetrationsCount} step="1" />
        <Quantity name="skylightCount" label="Skylights (count)" value={defaults?.skylightCount} step="1" />
        <Quantity name="chimneyCount" label="Chimneys (count)" value={defaults?.chimneyCount} step="1" />
      </Group>

      <Group legend="Structure and access">
        <Quantity name="stories" label="Stories" value={defaults?.stories} step="1" />
        <Quantity name="layerCount" label="Existing layers" value={defaults?.layerCount} step="1" />
        <Field label="Decking condition">
          <select name="deckingCondition" defaultValue={defaults?.deckingCondition ?? ""} className="t-field">
            <option value="">Not assessed</option>
            {DECKING_CONDITION_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Quantity name="deckingSqft" label="Decking to replace (sqft)" value={defaults?.deckingSqft} step="0.01" />
        <Field label="Access rating">
          <select name="accessRating" defaultValue={defaults?.accessRating ?? ""} className="t-field">
            <option value="">Not rated</option>
            {ACCESS_RATING_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Quantity name="wasteSuggestedBps" label="Suggested waste (bps)" value={defaults?.wasteSuggestedBps ?? 0} step="1" />
      </Group>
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
