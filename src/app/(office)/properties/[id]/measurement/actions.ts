"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getProvider } from "@/integrations/measurement-providers/manual";
import { AuthError, requireSession } from "@/lib/auth";
import { MEASUREMENT_DECKING_CONDITIONS } from "@/db/schema/measurement";
import { addPropertyPhoto } from "@/modules/measurement/photos";
import { updateMeasurementQuantities, verifyMeasurementReport, type MeasurementQuantities } from "@/modules/measurement";

/**
 * Server actions for the measurement entry route (T030). Every action
 * follows the brief's recipe: requireSession -> zod-parse -> domain call
 * (which itself is withCompany-scoped) -> revalidatePath. Failures redirect
 * back to the same page with `?error=` (a real HTTP redirect either way, so
 * this degrades correctly with client JS disabled — progressive
 * enhancement, not a client-side-only affordance).
 */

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
 * `pitch_rise` and `access_rating` are the two fields whose bounds are
 * CHECK-enforced in the database (0040). Bounding them HERE too is not
 * belt-and-braces: a constraint violation surfaces as a 500 with a
 * Postgres message, and this is a form a contractor fills in.
 */
const nullablePitchRise = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().int().min(0).max(36).nullable(),
);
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

const quantitiesFormSchema = z.object({
  totalAreaSqft: nullableFloat,
  squares: nullableFloat,
  predominantPitch: nullableString,
  ridgeFt: nullableFloat,
  hipFt: nullableFloat,
  valleyFt: nullableFloat,
  eaveFt: nullableFloat,
  rakeFt: nullableFloat,
  penetrationsCount: nullableInt,
  wasteSuggestedBps: optionalWasteBps,
  // --- Measurement detail (T026) ---------------------------------------
  pitchRise: nullablePitchRise,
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

function readQuantities(formData: FormData): MeasurementQuantities {
  // Read every declared field off the form by its own name — the field list
  // lives in ONE place (the schema) rather than being restated as a second
  // hand-maintained object literal that a new field can quietly fall off.
  const raw: Record<string, FormDataEntryValue | null> = {};
  for (const key of Object.keys(quantitiesFormSchema.shape)) {
    raw[key] = formData.get(key);
  }
  return quantitiesFormSchema.parse(raw);
}

async function requireSessionOrRedirectToSignIn() {
  try {
    return await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }
}

export async function createMeasurementAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const propertyId = String(formData.get("propertyId") ?? "");
  const mode = formData.get("mode") === "photo" ? "photo_assisted" : "manual";
  const path = `/properties/${propertyId}/measurement`;

  let quantities: MeasurementQuantities;
  try {
    quantities = readQuantities(formData);
  } catch {
    redirect(`${path}?error=${encodeURIComponent("Enter valid numbers for measurement quantities.")}`);
  }

  const provider = getProvider("manual");
  await provider.createReport(session, propertyId, { provenance: mode, quantities });

  revalidatePath(path);
  revalidatePath(`/properties/${propertyId}`);
  redirect(path);
}

export async function updateQuantitiesAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const propertyId = String(formData.get("propertyId") ?? "");
  const measurementReportId = String(formData.get("measurementReportId") ?? "");
  const path = `/properties/${propertyId}/measurement`;

  let quantities: MeasurementQuantities;
  try {
    quantities = readQuantities(formData);
  } catch {
    redirect(`${path}?error=${encodeURIComponent("Enter valid numbers for measurement quantities.")}`);
  }

  await updateMeasurementQuantities(session, { measurementReportId, quantities });

  revalidatePath(path);
  revalidatePath(`/properties/${propertyId}`);
  redirect(path);
}

export async function verifyMeasurementAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const propertyId = String(formData.get("propertyId") ?? "");
  const measurementReportId = String(formData.get("measurementReportId") ?? "");
  const path = `/properties/${propertyId}/measurement`;

  await verifyMeasurementReport(session, measurementReportId);

  revalidatePath(path);
  revalidatePath(`/properties/${propertyId}`);
  redirect(path);
}

/**
 * Persist a photo's storage key after the client has already uploaded the
 * bytes straight to R2 via the presigned URL from `/api/uploads` — this
 * action never sees file bytes, only the resulting key. Called directly
 * from the client uploader component (not a `<form action>` submission),
 * so it takes plain arguments rather than `FormData`.
 */
export async function addPhotoAction(propertyId: string, storageKey: string): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const parsed = z.object({ propertyId: z.string().uuid(), storageKey: z.string().min(1) }).parse({
    propertyId,
    storageKey,
  });

  await addPropertyPhoto(session, parsed);

  revalidatePath(`/properties/${propertyId}/measurement`);
}
