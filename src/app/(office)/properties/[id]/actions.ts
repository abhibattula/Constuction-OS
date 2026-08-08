"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import { createEstimate } from "@/modules/estimate";

const createEstimateSchema = z.object({
  propertyId: z.string().uuid(),
  jobType: z.enum(["replacement", "repair"]),
  measurementReportId: z.string().uuid().optional(),
});

/**
 * "Start an estimate for this property" (T036 binding decision 4). A plain
 * form action (progressive enhancement): on success it redirects straight
 * into the new estimate's builder; on failure it redirects back to the
 * property page with `?error=` for the page to render — this works
 * identically with or without client JS, since both are real HTTP
 * redirects, not a client-side state update.
 */
export async function createEstimateAction(formData: FormData): Promise<void> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const propertyId = String(formData.get("propertyId") ?? "");
  const rawMeasurementReportId = String(formData.get("measurementReportId") ?? "");
  const parsed = createEstimateSchema.safeParse({
    propertyId,
    jobType: formData.get("jobType"),
    measurementReportId: rawMeasurementReportId === "" ? undefined : rawMeasurementReportId,
  });

  if (!parsed.success) {
    redirect(`/properties/${propertyId}?error=${encodeURIComponent("Choose a valid job type to start an estimate.")}`);
  }

  const { id } = await createEstimate(session, {
    propertyId: parsed.data.propertyId,
    jobType: parsed.data.jobType,
    measurementReportId: parsed.data.measurementReportId ?? null,
  });

  redirect(`/estimates/${id}`);
}
