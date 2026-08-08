"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireRole } from "@/lib/auth";
import {
  createPriceBookItem,
  softDeletePriceBookItem,
  updatePriceBookItem,
  PriceBookDomainError,
} from "@/modules/pricebook";
import { PRICE_BOOK_ITEM_KINDS, PRICE_BOOK_ITEM_UNITS } from "@/db/schema/pricebook";

const PATH = "/settings/price-book";

/** Dollars-string input -> integer cents. */
const dollarsToCents = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce.number().finite().min(0),
);
/** Percent-string input (e.g. "35" for 35%) -> integer basis points, or null when left blank. */
const percentToBps = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z.coerce.number().finite().min(0).nullable(),
);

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

const createItemSchema = z.object({
  kind: z.enum(PRICE_BOOK_ITEM_KINDS),
  name: z.string().trim().min(1),
  unit: z.enum(PRICE_BOOK_ITEM_UNITS),
  unitCostDollars: dollarsToCents,
  defaultMarkupPercent: percentToBps,
  sku: z.string().trim().optional(),
});

export async function createItemAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = createItemSchema.safeParse({
    kind: formData.get("kind"),
    name: formData.get("name"),
    unit: formData.get("unit"),
    unitCostDollars: formData.get("unitCostDollars"),
    defaultMarkupPercent: formData.get("defaultMarkupPercent"),
    sku: formData.get("sku"),
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Enter a valid name, unit cost, and markup.")}`);
  }

  await createPriceBookItem(session, {
    kind: parsed.data.kind,
    name: parsed.data.name,
    unit: parsed.data.unit,
    unitCostCents: Math.round(parsed.data.unitCostDollars * 100),
    defaultMarkupBps: parsed.data.defaultMarkupPercent === null ? null : Math.round(parsed.data.defaultMarkupPercent * 100),
    sku: parsed.data.sku && parsed.data.sku.length > 0 ? parsed.data.sku : null,
    origin: "manual",
  });

  revalidatePath(PATH);
  redirect(PATH);
}

const updateItemSchema = z.object({
  priceBookItemId: z.string().uuid(),
  name: z.string().trim().min(1),
  unitCostDollars: dollarsToCents,
  defaultMarkupPercent: percentToBps,
  sku: z.string().trim().optional(),
});

export async function updateItemAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = updateItemSchema.safeParse({
    priceBookItemId: formData.get("priceBookItemId"),
    name: formData.get("name"),
    unitCostDollars: formData.get("unitCostDollars"),
    defaultMarkupPercent: formData.get("defaultMarkupPercent"),
    sku: formData.get("sku"),
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Enter a valid name, unit cost, and markup.")}`);
  }

  try {
    await updatePriceBookItem(session, {
      priceBookItemId: parsed.data.priceBookItemId,
      name: parsed.data.name,
      unitCostCents: Math.round(parsed.data.unitCostDollars * 100),
      defaultMarkupBps:
        parsed.data.defaultMarkupPercent === null ? null : Math.round(parsed.data.defaultMarkupPercent * 100),
      sku: parsed.data.sku && parsed.data.sku.length > 0 ? parsed.data.sku : null,
    });
  } catch (err) {
    if (err instanceof PriceBookDomainError) {
      redirect(`${PATH}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }

  revalidatePath(PATH);
  redirect(PATH);
}

const deleteItemSchema = z.object({ priceBookItemId: z.string().uuid() });

export async function deleteItemAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = deleteItemSchema.safeParse({ priceBookItemId: formData.get("priceBookItemId") });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Could not delete that item.")}`);
  }

  await softDeletePriceBookItem(session, parsed.data.priceBookItemId);

  revalidatePath(PATH);
  redirect(PATH);
}
