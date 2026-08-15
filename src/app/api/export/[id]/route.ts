/**
 * `GET /api/export/{id}` (contracts/api.md: "status + presigned bundle URL
 * when ready"). Owner role only, same as `POST /api/export`.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, requireRole } from "@/lib/auth";
import { getExportJob } from "@/modules/export";

interface RouteParams {
  params: Promise<{ id: string }>;
}

const idSchema = z.string().uuid();

export async function GET(_request: Request, { params }: RouteParams): Promise<Response> {
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.reason === "unauthenticated" ? 401 : 403 });
    }
    throw error;
  }

  const { id: rawId } = await params;
  const parsedId = idSchema.safeParse(rawId);
  if (!parsedId.success) {
    return NextResponse.json({ error: "export job not found" }, { status: 404 });
  }

  const job = await getExportJob(session, parsedId.data);
  if (!job) {
    return NextResponse.json({ error: "export job not found" }, { status: 404 });
  }

  return NextResponse.json({
    id: job.id,
    status: job.status,
    bundleUrl: job.bundleUrl,
    expiresAt: job.expiresAt,
    error: job.error,
  });
}
