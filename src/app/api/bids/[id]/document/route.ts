/**
 * GET /api/bids/[id]/document (T073) — the self-contained, print-ready bid
 * document as a downloadable HTML file (FR-029d), RECORDING a `bid_delivery`
 * row for every download: "what did we hand over, and when" has one answer,
 * and a download is recorded as fully as an email (contracts/api.md
 * section 3).
 *
 * THE ROLE GATE IS THE DOMAIN'S, ON THE METHOD (G1 concern 3's ruling,
 * carried on tasks.md T073): a download is open to the assembly roles —
 * owner/office AND estimator — because FR-029d exists so the subcontractor
 * can attach the package THEY assembled to their own reply, and
 * `recordBidDelivery` enforces exactly that. It also refuses a package
 * nobody submitted (a "delivery" of a document nobody approved to send) and
 * a document that differs from the one submitted — both surface here as 409
 * with the domain's own sentence, never a silent success.
 *
 * The recording happens BEFORE the bytes go out, in its own transaction: a
 * served-but-unrecorded download would be a delivery history that lies,
 * which is the FR-029e failure mode pointed the other way.
 */
import { NextResponse } from "next/server";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { BidDomainError, recordBidDelivery } from "@/modules/bidding";
import { bidDocumentHtml } from "@/modules/bidding/document-html";
import { renderBidDocument } from "@/modules/bidding/render";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.reason === "unauthenticated" ? 401 : 403 });
    }
    throw error;
  }

  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "the database is not configured" }, { status: 503 });
  }

  const { id: bidPackageId } = await context.params;

  try {
    const { document, documentHash } = await renderBidDocument(session, bidPackageId);
    // Refuses an unsubmitted package and a changed document, by name — and
    // records who took the copy (`sent_by`) when it goes through.
    await recordBidDelivery(session, { bidPackageId, method: "download", documentHash });

    return new Response(bidDocumentHtml(document), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="bid-${bidPackageId.replace(/-/g, "").slice(-8)}.html"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof BidDomainError) {
      const status =
        error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 409;
      return NextResponse.json({ error: error.message }, { status });
    }
    throw error;
  }
}
