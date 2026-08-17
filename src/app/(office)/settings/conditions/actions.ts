"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { CONDITION_CATEGORIES, CONDITION_TARGETS } from "@/db/schema/conditions";
import { PRICE_BOOK_ITEM_KINDS } from "@/db/schema/pricebook";
import { AuthError, requireRole } from "@/lib/auth";
import {
  addBaselineConditionBands,
  createConditionModifier,
  deleteConditionModifier,
  PriceBookDomainError,
  updateConditionModifier,
} from "@/modules/pricebook";
import {
  CONDITION_COMPARE_OPS,
  CONDITION_FORM_KINDS,
  ConditionError,
  predicateFromForm,
} from "@/modules/pricebook/conditions";

const PATH = "/settings/conditions";

/**
 * Condition-band actions (T042, T042a).
 *
 * THE PREDICATE ARRIVES AS FORM FIELDS, never as JSON a human typed. The
 * page renders one clause — always / by hand only / a comparison / a band —
 * and this assembles it through `predicateFromForm`, whose refusals name the
 * field. `createConditionModifier`/`updateConditionModifier` then validate the
 * result again before it reaches the column, because a band whose condition
 * cannot be read is a row that is silently useless.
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

const optionalNumber = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce.number().finite().optional(),
);

/** The predicate half of both forms — the same five inputs either way. */
const predicateSchema = z.object({
  predicateKind: z.enum(CONDITION_FORM_KINDS),
  predicateVar: z.string().trim().optional(),
  predicateOp: z.enum(CONDITION_COMPARE_OPS).optional(),
  predicateValue: optionalNumber,
  predicateLower: optionalNumber,
  predicateUpper: optionalNumber,
});

function readPredicate(formData: FormData): z.infer<typeof predicateSchema> | null {
  const parsed = predicateSchema.safeParse({
    predicateKind: formData.get("predicateKind"),
    predicateVar: formData.get("predicateVar"),
    predicateOp: formData.get("predicateOp") || undefined,
    predicateValue: formData.get("predicateValue"),
    predicateLower: formData.get("predicateLower"),
    predicateUpper: formData.get("predicateUpper"),
  });
  return parsed.success ? parsed.data : null;
}

function buildPredicate(fields: z.infer<typeof predicateSchema>): unknown {
  try {
    return predicateFromForm({
      kind: fields.predicateKind,
      var: fields.predicateVar,
      op: fields.predicateOp,
      value: fields.predicateValue,
      lower: fields.predicateLower,
      upper: fields.predicateUpper,
    });
  } catch (err) {
    if (err instanceof ConditionError) {
      fail(err.message);
    }
    throw err;
  }
}

/** An `applies_to_kinds` of every kind is NULL, not a five-element array — the column's own spelling for "no restriction". */
function readAppliesToKinds(formData: FormData): string[] | null {
  const chosen = formData.getAll("appliesToKinds").map(String).filter((kind) => PRICE_BOOK_ITEM_KINDS.includes(kind as never));
  if (chosen.length === 0 || chosen.length === PRICE_BOOK_ITEM_KINDS.length) return null;
  return chosen;
}

const createSchema = z.object({
  code: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1),
  category: z.enum(CONDITION_CATEGORIES),
  target: z.enum(CONDITION_TARGETS),
  factorPercent: z.coerce.number().finite().gt(-100),
  applyOrder: z.coerce.number().int(),
});

export async function createConditionAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = createSchema.safeParse({
    code: formData.get("code"),
    name: formData.get("name"),
    category: formData.get("category"),
    target: formData.get("target"),
    factorPercent: formData.get("factorPercent"),
    applyOrder: formData.get("applyOrder"),
  });
  const predicateFields = readPredicate(formData);
  if (!parsed.success || !predicateFields) {
    fail("Enter a code, a name, and a percentage above -100.");
  }

  try {
    await createConditionModifier(session, {
      code: parsed.data.code,
      name: parsed.data.name,
      category: parsed.data.category,
      target: parsed.data.target,
      factorBps: Math.round(parsed.data.factorPercent * 100),
      applyOrder: parsed.data.applyOrder,
      condition: buildPredicate(predicateFields),
      appliesToKinds: readAppliesToKinds(formData),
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

const updateSchema = z.object({
  conditionModifierId: z.string().uuid(),
  name: z.string().trim().min(1),
  target: z.enum(CONDITION_TARGETS),
  factorPercent: z.coerce.number().finite().gt(-100),
  applyOrder: z.coerce.number().int(),
  active: z.preprocess((v) => v === "on" || v === "true", z.boolean()),
  /** True when the stored predicate is a shape the one-clause form cannot represent, so the form did not post one. */
  predicateReadOnly: z.preprocess((v) => v === "on" || v === "true", z.boolean()),
});

export async function updateConditionAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = updateSchema.safeParse({
    conditionModifierId: formData.get("conditionModifierId"),
    name: formData.get("name"),
    target: formData.get("target"),
    factorPercent: formData.get("factorPercent"),
    applyOrder: formData.get("applyOrder"),
    active: formData.get("active"),
    predicateReadOnly: formData.get("predicateReadOnly"),
  });
  if (!parsed.success) {
    fail("Enter a name and a percentage above -100.");
  }

  // A PREDICATE THE FORM CANNOT SHOW IS A PREDICATE THE FORM MUST NOT WRITE.
  // The one-clause editor covers every band the industry uses, and a nested
  // one that arrived another way is rendered read-only — so this save leaves
  // `condition` out of the patch entirely rather than flattening it to
  // whatever the (empty) inputs would have produced.
  const predicateFields = parsed.data.predicateReadOnly ? null : readPredicate(formData);
  if (!parsed.data.predicateReadOnly && !predicateFields) {
    fail("Choose what this condition looks at, and the numbers it compares against.");
  }

  try {
    await updateConditionModifier(session, {
      conditionModifierId: parsed.data.conditionModifierId,
      name: parsed.data.name,
      target: parsed.data.target,
      factorBps: Math.round(parsed.data.factorPercent * 100),
      applyOrder: parsed.data.applyOrder,
      active: parsed.data.active,
      appliesToKinds: readAppliesToKinds(formData),
      ...(predicateFields ? { condition: buildPredicate(predicateFields) } : {}),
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

const deleteSchema = z.object({ conditionModifierId: z.string().uuid() });

export async function deleteConditionAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = deleteSchema.safeParse({ conditionModifierId: formData.get("conditionModifierId") });
  if (!parsed.success) {
    fail("Could not retire that condition.");
  }

  try {
    await deleteConditionModifier(session, parsed.data.conditionModifierId);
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
 * T042a — "add the industry bands". Idempotent, audited per band, and
 * baseline-labelled, so FR-008/FR-010 block a proposal and a bid until a human
 * has made each factor theirs.
 */
export async function addIndustryBandsAction(): Promise<void> {
  const session = await requireOwnerOrRedirect();

  try {
    await addBaselineConditionBands(session);
  } catch (err) {
    if (err instanceof PriceBookDomainError) {
      fail(err.message);
    }
    throw err;
  }

  revalidatePath(PATH);
  redirect(PATH);
}
