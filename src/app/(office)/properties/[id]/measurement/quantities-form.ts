/**
 * The measurement entry form's field list and its parser.
 *
 * SPLIT OUT OF `actions.ts` DELIBERATELY. A `"use server"` module may only
 * export async functions, so nothing in one can be asserted about by a
 * test — and the single most important fact about this form is now a
 * NEGATIVE one: it does not offer a second control for the roof pitch.
 * That is a claim a test has to be able to make, so the schema lives here.
 *
 * ONE FACT, ONE INPUT (review finding 5). The form briefly carried both a
 * "Predominant pitch" select (`predominantPitch`, the text column feature
 * 001 has always had) and a "Pitch rise" select (`pitchRise`, the numeric
 * column migration 0040 added). Two controls, identical option text, one
 * physical quantity, nothing reconciling them — and `buildFormulaValues`
 * gives the numeric column priority. An estimator returning from a site
 * visit and correcting the pitch to 4/12 would have re-posted a backfilled
 * rise of 10 alongside it and billed $500 of steep-slope labor on a
 * walk-on roof: the bug T029 exists to kill, re-entered through a door
 * T026 opened.
 *
 * So `pitchRise` is ABSENT from the schema below and from the form. The
 * rise is derived from the pitch selection by `quantityColumns` in
 * src/modules/measurement/index.ts, which is where every writer passes
 * through — the UI is not trusted to be the only caller that gets this
 * right, and a caller that supplies both a pitch string and a
 * contradicting rise is refused there rather than silently believed.
 */
import { z } from "zod";
import { MEASUREMENT_DECKING_CONDITIONS } from "@/db/schema/measurement";
import type { MeasurementQuantities } from "@/modules/measurement";

const nullableFloat = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().finite().nullable(),
);
const nullableInt = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().int().nullable(),
);
const nullableString = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.string().nullable(),
);
const optionalWasteBps = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce.number().int().min(0).max(10_000).optional(),
);

/**
 * `access_rating` is bounded HERE as well as by its database CHECK (0040).
 * That is not belt-and-braces: a constraint violation surfaces as a 500
 * carrying a Postgres message, and this is a form a contractor fills in.
 */
const nullableAccessRating = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().int().min(1).max(5).nullable(),
);
const nullableDeckingCondition = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.enum(MEASUREMENT_DECKING_CONDITIONS).nullable(),
);
const nullablePositiveInt = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().int().min(1).nullable(),
);
const nullableNonNegativeInt = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().int().min(0).nullable(),
);
const nullableNonNegativeFloat = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().finite().min(0).nullable(),
);

export const quantitiesFormSchema = z.object({
  totalAreaSqft: nullableFloat,
  squares: nullableFloat,
  /** The ONLY pitch control. `pitch_rise` is derived from it — see this module's docstring. */
  predominantPitch: nullableString,
  ridgeFt: nullableFloat,
  hipFt: nullableFloat,
  valleyFt: nullableFloat,
  eaveFt: nullableFloat,
  rakeFt: nullableFloat,
  penetrationsCount: nullableInt,
  wasteSuggestedBps: optionalWasteBps,
  // --- Measurement detail (T026) ---------------------------------------
  stories: nullablePositiveInt,
  layerCount: nullableNonNegativeInt,
  deckingCondition: nullableDeckingCondition,
  deckingSqft: nullableNonNegativeFloat,
  steepSqft: nullableNonNegativeFloat,
  lowSlopeSqft: nullableNonNegativeFloat,
  accessRating: nullableAccessRating,
  flashingFt: nullableNonNegativeFloat,
  stepFlashingFt: nullableNonNegativeFloat,
  gutterFt: nullableNonNegativeFloat,
  downspoutFt: nullableNonNegativeFloat,
  skylightCount: nullableNonNegativeInt,
  chimneyCount: nullableNonNegativeInt,
});

/** Every field name the form posts, in declaration order. The page renders exactly these. */
export const QUANTITY_FORM_FIELDS = Object.keys(quantitiesFormSchema.shape) as (keyof MeasurementQuantities)[];

export function readQuantities(formData: FormData): MeasurementQuantities {
  // Read every declared field off the form by its own name — the field list
  // lives in ONE place (the schema) rather than being restated as a second
  // hand-maintained object literal that a new field can quietly fall off.
  const raw: Record<string, FormDataEntryValue | null> = {};
  for (const key of QUANTITY_FORM_FIELDS) {
    raw[key] = formData.get(key);
  }
  return quantitiesFormSchema.parse(raw);
}
