/**
 * Presigned R2 upload grants (contracts/api.md: "POST /api/uploads —
 * presigned R2 upload grants (photos, import files, logos); validates
 * content-type/size; returns storage key"). Authenticated (any role —
 * both `owner_office` and `sales` capture photos/import files); protected
 * automatically by Clerk middleware when configured (this route is not in
 * src/middleware.ts's PUBLIC_ROUTES) and by `requireSession()` here for
 * the no-keys dev-mode path.
 *
 * ENFORCEMENT, not just validation (fix round 1, review finding 3): both
 * the content type AND the declared size are SIGNED into the presigned PUT
 * (src/integrations/r2.ts forces them into signableHeaders — merely
 * setting them on PutObjectCommand did NOT sign Content-Type, so this
 * route's allowlist used to be advisory). R2 rejects any upload whose
 * Content-Type or body length differs from what was validated here.
 */
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { presignUpload } from "@/integrations/r2";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";

const ALLOWED_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/pdf",
] as const;

const MAX_SIZE_BYTES = 25 * 1024 * 1024;

const UPLOAD_PURPOSES = ["photo", "import", "logo", "document"] as const;
type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

/**
 * Per-purpose size caps (polish audit I9): a logo does not need 25 MB.
 * The declared size is ENFORCED, not just validated — it is signed into
 * the presigned PUT as Content-Length (src/integrations/r2.ts), so the
 * actual upload must match it byte-for-byte.
 */
const MAX_SIZE_BYTES_BY_PURPOSE: Record<UploadPurpose, number> = {
  photo: MAX_SIZE_BYTES,
  document: MAX_SIZE_BYTES,
  import: 10 * 1024 * 1024,
  logo: 2 * 1024 * 1024,
};

const uploadRequestSchema = z
  .object({
    filename: z.string().min(1).max(255),
    contentType: z.enum(ALLOWED_CONTENT_TYPES),
    sizeBytes: z.number().int().positive().max(MAX_SIZE_BYTES),
    purpose: z.enum(UPLOAD_PURPOSES),
  })
  .refine((data) => data.sizeBytes <= MAX_SIZE_BYTES_BY_PURPOSE[data.purpose], {
    message: "file is too large for this upload purpose",
    path: ["sizeBytes"],
  });

/** Keep the key readable but strip anything that could break a URL/path (traversal, spaces, unicode tricks). */
function sanitizeFilename(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export async function POST(request: Request): Promise<Response> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.reason === "unauthenticated" ? 401 : 403 },
      );
    }
    throw error;
  }

  if (!hasIntegration("r2")) {
    return NextResponse.json({ error: "media storage is not configured" }, { status: 503 });
  }

  const json = await request.json().catch(() => null);
  const parsed = uploadRequestSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid upload request", issues: parsed.error.issues },
      { status: 422 },
    );
  }

  const { filename, contentType, purpose, sizeBytes } = parsed.data;
  // company-prefixed (contracts/api.md) + purpose + a random id, so
  // concurrent uploads never collide and every object is traceable back to
  // its tenant by key alone.
  const storageKey = `${session.companyId}/${purpose}/${randomUUID()}-${sanitizeFilename(filename)}`;

  const uploadUrl = await presignUpload({ key: storageKey, contentType, sizeBytes });

  return NextResponse.json({ uploadUrl, storageKey }, { status: 200 });
}
