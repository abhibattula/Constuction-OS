"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireRole } from "@/lib/auth";
import { createCrew, PriceBookDomainError, updateCrew } from "@/modules/pricebook";

const PATH = "/settings/crews";

/**
 * Crew settings actions (T041). Same discipline as every other settings
 * mutation: requireSession/requireRole -> zod-parse -> domain call -> a real
 * HTTP redirect, so the page degrades correctly with client JS disabled.
 *
 * Nothing here reprices anything. A wage rise makes every item derived from
 * this crew STALE and says so on the price book; moving the money is a
 * separate, explicit, audited act (FR-004, research.md D2).
 */

async function requireOwnerOrRedirect() {
  try {
    return await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      redirect(error.reason === "unauthenticated" ? "/sign-in" : "/");
    }
    throw error;
  }
}

function fail(message: string): never {
  redirect(`${PATH}?error=${encodeURIComponent(message)}`);
}

const dollarsToCents = z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100));
const percentToBps = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? 0 : v),
  z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100)),
);

const crewFormSchema = z.object({
  name: z.string().trim().min(1),
  size: z.coerce.number().int().positive(),
  baseHourlyDollars: dollarsToCents,
  burdenPercent: percentToBps,
  hoursPerDay: z.coerce.number().finite().positive(),
});

export async function createCrewAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = crewFormSchema.safeParse({
    name: formData.get("name"),
    size: formData.get("size"),
    baseHourlyDollars: formData.get("baseHourlyDollars"),
    burdenPercent: formData.get("burdenPercent"),
    hoursPerDay: formData.get("hoursPerDay"),
  });
  if (!parsed.success) {
    fail("Enter a name, a crew size above zero, an hourly wage, a burden, and paid hours per day.");
  }

  try {
    await createCrew(session, {
      name: parsed.data.name,
      size: parsed.data.size,
      baseHourlyCents: parsed.data.baseHourlyDollars,
      burdenBps: parsed.data.burdenPercent,
      hoursPerDay: parsed.data.hoursPerDay,
      origin: "manual",
    });
  } catch (err) {
    if (err instanceof PriceBookDomainError) {
      fail(err.message);
    }
    throw err;
  }

  revalidatePath(PATH);
  redirect(PATH);
}

const updateCrewSchema = crewFormSchema.extend({ crewId: z.string().uuid() });

export async function updateCrewAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = updateCrewSchema.safeParse({
    crewId: formData.get("crewId"),
    name: formData.get("name"),
    size: formData.get("size"),
    baseHourlyDollars: formData.get("baseHourlyDollars"),
    burdenPercent: formData.get("burdenPercent"),
    hoursPerDay: formData.get("hoursPerDay"),
  });
  if (!parsed.success) {
    fail("Enter a name, a crew size above zero, an hourly wage, a burden, and paid hours per day.");
  }

  try {
    await updateCrew(session, {
      crewId: parsed.data.crewId,
      name: parsed.data.name,
      size: parsed.data.size,
      baseHourlyCents: parsed.data.baseHourlyDollars,
      burdenBps: parsed.data.burdenPercent,
      hoursPerDay: parsed.data.hoursPerDay,
    });
  } catch (err) {
    if (err instanceof PriceBookDomainError) {
      fail(err.message);
    }
    throw err;
  }

  revalidatePath(PATH);
  redirect(PATH);
}
