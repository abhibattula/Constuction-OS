"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requestAndEnqueueExport } from "@/jobs/export";
import { AuthError, requireRole } from "@/lib/auth";
import { ExportDomainError } from "@/modules/export";

/**
 * Server action for the export request page (T071/T072, code review fix
 * round 1, IMPORTANT 7c). Owner-only (belt-and-suspenders —
 * settings/layout.tsx is the real access-control boundary, same
 * "keep server-side requireRole on mutations" instruction every other
 * settings action in this codebase follows).
 */

const PATH = "/settings/export";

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

export async function requestExportAction(): Promise<void> {
  const session = await requireOwnerOrRedirect();

  try {
    await requestAndEnqueueExport(session);
  } catch (error) {
    if (error instanceof ExportDomainError) {
      redirect(`${PATH}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  revalidatePath(PATH);
  redirect(PATH);
}
