"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import { BidDomainError, createBidPackage } from "@/modules/bidding";

/**
 * Server actions for the bid packages list (T070). Same shape as every other
 * office action file: requireSession -> zod-parse -> domain call ->
 * revalidatePath -> redirect, with a `BidDomainError` turned into a real
 * `?error=` redirect so the page degrades correctly with client JS disabled.
 */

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

const createSchema = z.object({
  generalContractorName: z.string().trim().min(1),
  projectName: z.string().trim().min(1),
  /**
   * From a `datetime-local` input, e.g. "2026-09-15T14:00" — no timezone on
   * the wire, so it parses in the SERVER's zone. FR-032 names a company
   * timezone setting for compliance thresholds; until a company timezone
   * exists (group I), this is the honest available reading, and the page
   * prints the stored instant back with its zone so nothing is hidden.
   */
  dueAt: z
    .string()
    .trim()
    .min(1)
    .transform((value) => new Date(value))
    .refine((value) => !Number.isNaN(value.getTime()), "Enter a valid due date and time."),
});

export async function createBidPackageAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();

  const parsed = createSchema.safeParse({
    generalContractorName: formData.get("generalContractorName"),
    projectName: formData.get("projectName"),
    dueAt: formData.get("dueAt"),
  });
  if (!parsed.success) {
    redirect(`/bids?error=${encodeURIComponent("Enter the general contractor, the project, and the date and time bids are due.")}`);
  }

  let created;
  try {
    created = await createBidPackage(session, parsed.data);
  } catch (err) {
    if (err instanceof BidDomainError) {
      redirect(`/bids?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }

  revalidatePath("/bids");
  redirect(`/bids/${created.bidPackageId}`);
}
