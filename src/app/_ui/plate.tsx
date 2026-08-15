import type { CSSProperties } from "react";
import { Chip } from "./ticket";

/**
 * THE MEASUREMENT PLATE.
 *
 * The card's signature moment has two halves: the plate clips in, and the
 * quantities type themselves into the ruled blanks. This is both. The property
 * photo is clipped onto the ticket under real registration marks — the printer's
 * corner crops, which is what "clipped in" means on a counter ticket — and every
 * quantity the estimate is priced from lands on its own ruled line beside it,
 * typed in Courier hard against the right margin.
 *
 * WHAT IS DELIBERATELY NOT HERE: measurement lines drawn over the roof. The
 * product stores lengths, not geometry — `measurement_report.facets` carries no
 * coordinates in this slice — so an outline traced over a homeowner's real roof
 * would be invented measurement data on the surface an estimate is priced from.
 * The plate shows the photo it was taken from and the numbers a human entered or
 * verified, and nothing it does not actually know.
 */

export interface PlateQuantities {
  totalAreaSqft: number | null;
  squares: number | null;
  predominantPitch: string | null;
  ridgeFt: number | null;
  hipFt: number | null;
  valleyFt: number | null;
  eaveFt: number | null;
  rakeFt: number | null;
  penetrationsCount: number | null;
}

/** The aerial-report edge classes, in the order a roofer reads them off a plate. */
const EDGE_CLASSES: { key: keyof PlateQuantities; label: string; unit: string }[] = [
  { key: "squares", label: "Squares", unit: "sq" },
  { key: "totalAreaSqft", label: "Total area", unit: "sqft" },
  { key: "ridgeFt", label: "Ridge", unit: "ft" },
  { key: "hipFt", label: "Hip", unit: "ft" },
  { key: "valleyFt", label: "Valley", unit: "ft" },
  { key: "eaveFt", label: "Eave", unit: "ft" },
  { key: "rakeFt", label: "Rake", unit: "ft" },
  { key: "penetrationsCount", label: "Penetrations", unit: "" },
];

/** Registration marks: the four corner crops that say this plate was clipped onto the sheet. */
function CornerMarks() {
  return (
    <>
      <span aria-hidden="true" className="pointer-events-none absolute -left-1 -top-1 h-3 w-3 border-l-2 border-t-2 border-ink" />
      <span aria-hidden="true" className="pointer-events-none absolute -right-1 -top-1 h-3 w-3 border-r-2 border-t-2 border-ink" />
      <span aria-hidden="true" className="pointer-events-none absolute -bottom-1 -left-1 h-3 w-3 border-b-2 border-l-2 border-ink" />
      <span aria-hidden="true" className="pointer-events-none absolute -bottom-1 -right-1 h-3 w-3 border-b-2 border-r-2 border-ink" />
    </>
  );
}

export function MeasurementPlate({
  photoSrc,
  quantities,
  provenance,
  verified,
  /** While the draft is still coming off the roll, the blanks that have no value yet stay visibly unfilled. */
  printing = false,
}: {
  photoSrc: string | null;
  quantities: PlateQuantities;
  provenance: string;
  verified: boolean;
  printing?: boolean;
}) {
  return (
    <section aria-labelledby="measurement-plate" className="border border-edge bg-ground-raised">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule bg-ground-sunk px-4 py-2">
        <h2 id="measurement-plate" className="t-label">
          Measurement plate
        </h2>
        <span className="flex flex-wrap items-center gap-2">
          <span className="t-data text-xs text-ink-soft">{provenance}</span>
          <Chip tone={verified ? "ink" : "pencil"}>{verified ? "Verified" : "Unverified"}</Chip>
        </span>
      </div>

      <div className="grid gap-5 p-4 sm:grid-cols-[14rem_minmax(0,1fr)]">
        <div className="flex flex-col self-start">
          {/* The marks wrap the plate ITSELF. Corner crops that do not touch the
              thing they crop are decoration, which is the one thing this world
              cannot afford — so they live on a box sized to the photo, never on
              a grid cell that stretches to the quantity list beside it. */}
          <div className="relative h-40 w-full sm:h-44">
            <CornerMarks />
            {photoSrc ? (
              // eslint-disable-next-line @next/next/no-img-element -- external R2 object, not a local/optimizable asset
              <img
                src={photoSrc}
                alt="The property photo this measurement was taken from"
                className="h-full w-full border border-edge object-cover"
              />
            ) : (
              <div className="ruled-blank flex h-full w-full items-end border border-dashed border-pencil p-2">
                <span className="t-label text-pencil">No photo clipped in</span>
              </div>
            )}
          </div>
          <p className="t-data mt-2 text-xs text-ink-soft">{predominant(quantities.predominantPitch)}</p>
          {/* Said out loud, because this is the surface an estimate is priced
              from: the plate is a reference photo, not a scaled drawing. */}
          <p className="t-data text-xs text-pencil">Photo — not to scale</p>
        </div>

        <dl className="ruled">
          {EDGE_CLASSES.map((edge, index) => {
            const value = quantities[edge.key];
            return (
              <div
                key={edge.key}
                className="feeds-in flex items-baseline justify-between gap-4 py-1.5"
                style={{ "--feed-index": index } as CSSProperties}
              >
                <dt className="t-label text-ink-soft">{edge.label}</dt>
                <dd className="t-data text-sm">
                  {value == null ? (
                    <span className="unfilled">{printing ? "…" : "not measured"}</span>
                  ) : (
                    <span className="text-ink">
                      {value}
                      {edge.unit ? ` ${edge.unit}` : ""}
                    </span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
    </section>
  );
}

function predominant(pitch: string | null): string {
  return pitch ? `Predominant pitch ${pitch}` : "Predominant pitch not recorded";
}
