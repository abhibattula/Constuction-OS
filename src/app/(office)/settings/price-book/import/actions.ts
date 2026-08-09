"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { requestAndEnqueueImportMapping } from "@/jobs/import";
import { AuthError, requireRole } from "@/lib/auth";
import {
  applyPriceBookImportBatch,
  confirmPriceBookMapping,
  createImportBatch,
  ImportDomainError,
  PRICE_BOOK_IMPORT_FIELDS,
} from "@/modules/import";

/**
 * Server actions for the price-book import flow (T068). Every mutating
 * action re-checks `requireRole("owner_office")` independently (belt-and-
 * suspenders — settings/layout.tsx is the real access-control boundary, but
 * group-G-brief.md's "keep server-side requireRole on mutations" instruction
 * applies here too, and `applyPriceBookImportBatch` itself ALSO checks —
 * defense in depth for the one action binding decision 3 calls out by name:
 * "a human 'apply' action (owner_office)").
 */

const PATH = "/settings/price-book/import";

function batchPath(batchId?: string, error?: string): string {
  const params = new URLSearchParams();
  if (batchId) params.set("batchId", batchId);
  if (error) params.set("error", error);
  const qs = params.toString();
  return qs ? `${PATH}?${qs}` : PATH;
}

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

const createBatchSchema = z.object({ storageKey: z.string().min(1) });

export type CreateBatchActionResult = { batchId: string } | { error: string };

/**
 * Called directly from the client uploader (not a `<form action>` submit —
 * mirrors src/app/(office)/properties/[id]/measurement/actions.ts's
 * `addPhotoAction`): the file is already sitting in R2 under `storageKey`
 * by the time this runs. Creates the `import_batch` row (CSV-only content
 * type — this uploader never offers XLSX) and enqueues the parse/mapping
 * job; returns the new batch id for the client to navigate to.
 */
export async function createPriceBookImportBatchAction(storageKey: string): Promise<CreateBatchActionResult> {
  const session = await requireOwnerOrRedirect();
  const parsed = createBatchSchema.safeParse({ storageKey });
  if (!parsed.success) {
    return { error: "Invalid upload." };
  }

  let batchId: string;
  try {
    const result = await createImportBatch(session, { type: "price_book", fileUrl: parsed.data.storageKey, contentType: "text/csv" });
    batchId = result.batchId;
  } catch (error) {
    if (error instanceof ImportDomainError) {
      return { error: error.message };
    }
    throw error;
  }

  await requestAndEnqueueImportMapping(session, batchId);
  return { batchId };
}

const confirmMappingSchema = z.object({ batchId: z.string().uuid() });

export async function confirmMappingAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const parsed = confirmMappingSchema.safeParse({ batchId: formData.get("batchId") });
  if (!parsed.success) {
    redirect(batchPath(undefined, "Invalid batch."));
  }
  const { batchId } = parsed.data;

  const finalMapping: Record<string, string | null> = {};
  for (const field of PRICE_BOOK_IMPORT_FIELDS) {
    const value = formData.get(`mapping.${field.key}`);
    finalMapping[field.key] = typeof value === "string" && value.length > 0 ? value : null;
  }

  try {
    await confirmPriceBookMapping(session, batchId, finalMapping);
  } catch (error) {
    if (error instanceof ImportDomainError) {
      redirect(batchPath(batchId, error.message));
    }
    throw error;
  }

  redirect(batchPath(batchId));
}

const applySchema = z.object({ batchId: z.string().uuid(), duplicateStrategy: z.enum(["skip", "update"]) });

export async function applyImportAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const parsed = applySchema.safeParse({
    batchId: formData.get("batchId"),
    duplicateStrategy: formData.get("duplicateStrategy") === "update" ? "update" : "skip",
  });
  if (!parsed.success) {
    redirect(batchPath(undefined, "Invalid batch."));
  }
  const { batchId, duplicateStrategy } = parsed.data;

  try {
    await applyPriceBookImportBatch(session, batchId, { duplicateStrategy });
  } catch (error) {
    if (error instanceof ImportDomainError) {
      redirect(batchPath(batchId, error.message));
    }
    throw error;
  }

  redirect(batchPath(batchId));
}
