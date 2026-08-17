"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireRole } from "@/lib/auth";
import {
  createPriceBookItem,
  recomputeDerivedLabor,
  setDerivedLabor,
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
/** A dollar field that is allowed to be blank and means zero — the four components an estimator leaves empty. */
const dollarsToCentsOrZero = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? 0 : v),
  z.coerce.number().finite().min(0),
);
/** An unchecked checkbox posts nothing at all, which is the `false` this reads. */
const checkbox = z.preprocess((v) => v === "on" || v === "true", z.boolean());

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

const createItemSchema = z.object({
  kind: z.enum(PRICE_BOOK_ITEM_KINDS),
  name: z.string().trim().min(1),
  unit: z.enum(PRICE_BOOK_ITEM_UNITS),
  unitCostDollars: dollarsToCents,
  defaultMarkupPercent: percentToBps,
  sku: z.string().trim().optional(),
  wasteApplies: checkbox,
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
    wasteApplies: formData.get("wasteApplies"),
  });
  if (!parsed.success) {
    fail("Enter a valid name, unit cost, and markup.");
  }

  await createPriceBookItem(session, {
    kind: parsed.data.kind,
    name: parsed.data.name,
    unit: parsed.data.unit,
    unitCostCents: Math.round(parsed.data.unitCostDollars * 100),
    defaultMarkupBps: parsed.data.defaultMarkupPercent === null ? null : Math.round(parsed.data.defaultMarkupPercent * 100),
    sku: parsed.data.sku && parsed.data.sku.length > 0 ? parsed.data.sku : null,
    origin: "manual",
    wasteApplies: parsed.data.wasteApplies,
  });

  revalidatePath(PATH);
  redirect(PATH);
}

/**
 * THE COMPONENT EDITOR'S OWN SHAPE (T045). The form posts five component
 * dollar fields and NO total: `unit_cost_cents` is their sum, computed in the
 * domain layer, and the page prints it rather than offering it as a blank.
 *
 * That is what stops the two from disagreeing. Before this the form posted a
 * total, `updatePriceBookItem` re-derived the split from `kind`, and a
 * hand-entered split would have been silently overwritten on every Save.
 */
const updateItemSchema = z.object({
  priceBookItemId: z.string().uuid(),
  name: z.string().trim().min(1),
  materialDollars: dollarsToCentsOrZero,
  laborDollars: dollarsToCentsOrZero,
  equipmentDollars: dollarsToCentsOrZero,
  subDollars: dollarsToCentsOrZero,
  otherDollars: dollarsToCentsOrZero,
  defaultMarkupPercent: percentToBps,
  sku: z.string().trim().optional(),
  wasteApplies: checkbox,
  defaultWastePercent: percentToBps,
  taxable: checkbox,
});

export async function updateItemAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = updateItemSchema.safeParse({
    priceBookItemId: formData.get("priceBookItemId"),
    name: formData.get("name"),
    materialDollars: formData.get("materialDollars"),
    laborDollars: formData.get("laborDollars"),
    equipmentDollars: formData.get("equipmentDollars"),
    subDollars: formData.get("subDollars"),
    otherDollars: formData.get("otherDollars"),
    defaultMarkupPercent: formData.get("defaultMarkupPercent"),
    sku: formData.get("sku"),
    wasteApplies: formData.get("wasteApplies"),
    defaultWastePercent: formData.get("defaultWastePercent"),
    taxable: formData.get("taxable"),
  });
  if (!parsed.success) {
    fail("Enter a valid name, component costs, markup, and waste factor.");
  }

  const cents = (dollars: number): number => Math.round(dollars * 100);

  try {
    await updatePriceBookItem(session, {
      priceBookItemId: parsed.data.priceBookItemId,
      name: parsed.data.name,
      components: {
        materialCostCents: cents(parsed.data.materialDollars),
        laborCostCents: cents(parsed.data.laborDollars),
        equipmentCostCents: cents(parsed.data.equipmentDollars),
        subCostCents: cents(parsed.data.subDollars),
        otherCostCents: cents(parsed.data.otherDollars),
      },
      defaultMarkupBps:
        parsed.data.defaultMarkupPercent === null ? null : Math.round(parsed.data.defaultMarkupPercent * 100),
      sku: parsed.data.sku && parsed.data.sku.length > 0 ? parsed.data.sku : null,
      wasteApplies: parsed.data.wasteApplies,
      defaultWasteBps:
        parsed.data.defaultWastePercent === null ? null : Math.round(parsed.data.defaultWastePercent * 100),
      taxable: parsed.data.taxable,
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

const deleteItemSchema = z.object({ priceBookItemId: z.string().uuid() });

export async function deleteItemAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = deleteItemSchema.safeParse({ priceBookItemId: formData.get("priceBookItemId") });
  if (!parsed.success) {
    fail("Could not delete that item.");
  }

  await softDeletePriceBookItem(session, parsed.data.priceBookItemId);

  revalidatePath(PATH);
  redirect(PATH);
}

/**
 * Point an item's labour component at a crew (FR-002). The unit cost moves
 * with it, because the components are CHECK-enforced to sum — an item whose
 * labour now comes from a real crew genuinely costs something different from
 * one whose labour was a number somebody typed.
 */
const setLaborSchema = z.object({
  priceBookItemId: z.string().uuid(),
  crewId: z.string().uuid(),
  basis: z.enum(["crew_production", "crew_hours"]),
  productionRate: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().finite().positive().optional(),
  ),
  crewHoursPerUnit: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().finite().positive().optional(),
  ),
});

export async function setDerivedLaborAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = setLaborSchema.safeParse({
    priceBookItemId: formData.get("priceBookItemId"),
    crewId: formData.get("crewId"),
    basis: formData.get("basis"),
    productionRate: formData.get("productionRate"),
    crewHoursPerUnit: formData.get("crewHoursPerUnit"),
  });
  if (!parsed.success) {
    fail("Choose a crew, a basis, and a positive rate for that basis.");
  }

  try {
    await setDerivedLabor(session, {
      priceBookItemId: parsed.data.priceBookItemId,
      crewId: parsed.data.crewId,
      basis: parsed.data.basis,
      productionRate: parsed.data.productionRate,
      crewHoursPerUnit: parsed.data.crewHoursPerUnit,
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

/**
 * The EXPLICIT, AUDITED recompute (FR-004). Never implicit, never on a page
 * load, never on a crew edit — somebody with the authority to move the
 * company's costs asks for it, by name.
 */
const recomputeSchema = z.object({ priceBookItemId: z.string().uuid().optional() });

export async function recomputeLaborAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const raw = formData.get("priceBookItemId");
  const parsed = recomputeSchema.safeParse({
    priceBookItemId: typeof raw === "string" && raw.length > 0 ? raw : undefined,
  });
  if (!parsed.success) {
    fail("Could not recompute that item.");
  }

  try {
    await recomputeDerivedLabor(
      session,
      parsed.data.priceBookItemId ? { priceBookItemIds: [parsed.data.priceBookItemId] } : {},
    );
  } catch (err) {
    if (err instanceof PriceBookDomainError) {
      fail(err.message);
    }
    throw err;
  }

  revalidatePath(PATH);
  redirect(PATH);
}
