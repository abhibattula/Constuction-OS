/**
 * FR-018 (constitutional): free, complete, structured export — no fee gate.
 * `POST /api/export` (contracts/api.md: "enqueues export_job ... Owner role
 * only. No fee gate.") — `requestAndEnqueueExport`
 * (src/jobs/export.ts) creates the `export_job` row (rate-limited: 1
 * concurrent + 5/day, src/modules/export/index.ts's `createExportJob`) and
 * enqueues `export/requested`; the bundle itself is built asynchronously
 * (`src/jobs/export.ts`'s `exportBuild` Inngest function). Zero-env: 503s
 * honestly without R2 configured — there is nowhere to put the bundle.
 *
 * IDEMPOTENCY (contracts/api.md: "idempotency key prevents double-enqueue"):
 * implemented as the "1 concurrent export per company" rule rather than a
 * client-supplied `Idempotency-Key` header — a double-click/retry while an
 * export is already `queued`/`building` is rejected 429, not double-
 * enqueued, which is the property the contract is actually protecting
 * (this endpoint takes no body to key an idempotency token off of, and a
 * fresh request after the PREVIOUS export finished is a legitimate new
 * export, not a duplicate — a bare idempotency key without a natural
 * request body would be indistinguishable from the rate limit already
 * enforcing this).
 */
import { NextResponse } from "next/server";
import { requestAndEnqueueExport } from "@/jobs/export";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { ExportDomainError } from "@/modules/export";

export async function POST(): Promise<Response> {
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.reason === "unauthenticated" ? 401 : 403 });
    }
    throw error;
  }

  if (!hasIntegration("r2")) {
    return NextResponse.json({ error: "export storage is not configured" }, { status: 503 });
  }

  try {
    const { exportJobId } = await requestAndEnqueueExport(session);
    return NextResponse.json({ exportJobId }, { status: 202 });
  } catch (error) {
    if (error instanceof ExportDomainError) {
      const status = error.code === "rate_limited" ? 429 : error.code === "forbidden" ? 403 : 404;
      return NextResponse.json({ error: error.message }, { status });
    }
    throw error;
  }
}
