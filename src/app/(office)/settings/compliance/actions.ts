"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { COMPLIANCE_DOCUMENT_KINDS } from "@/db/schema/compliance";
import { AuthError, requireRole } from "@/lib/auth";
import {
  ComplianceDomainError,
  deleteComplianceDocument,
  fileComplianceDocument,
  setBidRequiredDocumentKinds,
  supersedeComplianceDocument,
  updateComplianceDocument,
} from "@/modules/compliance";

const PATH = "/settings/compliance";

/**
 * Compliance vault actions (T097). Same discipline as every other settings
 * mutation: requireRole -> zod-parse -> domain call -> a real HTTP redirect,
 * so the page degrades correctly with client JS disabled.
 *
 * THE ROLE CHECK HERE IS DEFENCE IN DEPTH, NOT THE BOUNDARY. `settings/
 * layout.tsx` gates the route and `src/modules/compliance` refuses anyone but
 * owner/office on every write (FR-029g). This is the third lock, on the same
 * door, for the reason group G's brief gave: a server action is reachable by
 * POST whatever the page did.
 *
 * NOTHING HERE UPLOADS ANYTHING. The storage key comes from POST
 * /api/uploads, which mints it under this company's own prefix; the domain
 * layer re-checks that prefix and so does a CHECK constraint. A key typed by
 * hand into this form that does not belong to this company is refused by
 * name.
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

/** A form field that was left blank is ABSENT, not empty — `null` on a nullable column, never `""` against a non-empty CHECK. */
const optionalText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? null : value),
  z.string().trim().min(1).nullable(),
);

const documentFormSchema = z.object({
  kind: z.enum(COMPLIANCE_DOCUMENT_KINDS),
  label: z.string().trim().min(1),
  issuer: optionalText,
  reference: optionalText,
  issuedOn: optionalText,
  expiresOn: optionalText,
  storageKey: optionalText,
  notes: optionalText,
});

function parseDocumentForm(formData: FormData) {
  const parsed = documentFormSchema.safeParse({
    kind: formData.get("kind"),
    label: formData.get("label"),
    issuer: formData.get("issuer"),
    reference: formData.get("reference"),
    issuedOn: formData.get("issuedOn"),
    expiresOn: formData.get("expiresOn"),
    storageKey: formData.get("storageKey"),
    notes: formData.get("notes"),
  });
  if (!parsed.success) {
    fail("Choose a document kind and give it a name — everything else is optional.");
  }
  return parsed.data;
}

function failOnDomainError(error: unknown): never {
  if (error instanceof ComplianceDomainError) {
    fail(error.message);
  }
  throw error;
}

export async function fileComplianceDocumentAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const data = parseDocumentForm(formData);

  try {
    await fileComplianceDocument(session, data);
  } catch (error) {
    failOnDomainError(error);
  }

  revalidatePath(PATH);
  redirect(PATH);
}

/**
 * File a renewal against the document it replaces.
 *
 * THIS IS THE RENEWAL PATH AND `updateComplianceDocumentAction` IS NOT. The
 * form that posts here is drawn beside the document being replaced, so the
 * contractor is choosing "this is the new one" rather than "fix what I typed"
 * — and what was true last year survives either way.
 */
export async function supersedeComplianceDocumentAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const supersedes = z.string().uuid().safeParse(formData.get("supersedesId"));
  if (!supersedes.success) {
    fail("That document could not be identified, so nothing was replaced.");
  }
  const data = parseDocumentForm(formData);

  try {
    await supersedeComplianceDocument(session, { ...data, supersedesId: supersedes.data });
  } catch (error) {
    failOnDomainError(error);
  }

  revalidatePath(PATH);
  redirect(PATH);
}

export async function updateComplianceDocumentAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const id = z.string().uuid().safeParse(formData.get("complianceDocumentId"));
  if (!id.success) {
    fail("That document could not be identified, so nothing was changed.");
  }
  const data = parseDocumentForm(formData);

  try {
    await updateComplianceDocument(session, { ...data, complianceDocumentId: id.data });
  } catch (error) {
    failOnDomainError(error);
  }

  revalidatePath(PATH);
  redirect(PATH);
}

export async function deleteComplianceDocumentAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const id = z.string().uuid().safeParse(formData.get("complianceDocumentId"));
  if (!id.success) {
    fail("That document could not be identified, so nothing was removed.");
  }

  try {
    await deleteComplianceDocument(session, id.data);
  } catch (error) {
    failOnDomainError(error);
  }

  revalidatePath(PATH);
  redirect(PATH);
}

/**
 * Designate which kinds block a submission (FR-032a).
 *
 * AN EMPTY POST IS A REAL ANSWER. `formData.getAll` on a checkbox group with
 * nothing ticked returns `[]`, and that means "nothing about compliance stops
 * a submission here" rather than "the form failed to submit" — which is why
 * the column accepts an empty array and why this action does not treat one as
 * an error. See src/db/schema/company.ts's column docstring.
 */
export async function setBidRequiredDocumentKindsAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const parsed = z.array(z.enum(COMPLIANCE_DOCUMENT_KINDS)).safeParse(formData.getAll("requiredKinds"));
  if (!parsed.success) {
    fail("One of those document kinds is not something this product stores, so nothing was changed.");
  }

  try {
    await setBidRequiredDocumentKinds(session, parsed.data);
  } catch (error) {
    failOnDomainError(error);
  }

  revalidatePath(PATH);
  redirect(PATH);
}
