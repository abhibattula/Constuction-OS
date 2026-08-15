/**
 * Hosted lead form intake (T058, contracts/api.md `POST
 * /api/forms/{companySlug}/leads`). Public route — src/middleware.ts's
 * PUBLIC_ROUTES lists `/api/forms(.*)` SEPARATELY from `/forms(.*)` (code
 * review fix round 1, CRITICAL 1: they are two unrelated path prefixes to
 * the route matcher — a previous version of this docstring incorrectly
 * claimed `/forms(.*)` alone covered this API route "since Next's App
 * Router nests both under one segment tree," which is false; every
 * anonymous submission 404'd on `auth.protect()` in any Clerk-configured
 * deploy until both prefixes were listed explicitly).
 * src/middleware.test.ts pins this. No session exists here; the company is
 * resolved from the slug under the SAME sanctioned "system context scoped
 * to the company resolved from the slug" pattern
 * src/modules/proposal/share.ts documents for the share-link surface
 * (`withoutTenant`, then every downstream write is explicitly re-scoped to
 * THAT row's own `company_id`).
 *
 * Honeypot: a hidden field bots fill and humans never see — filled in ==
 * pretend success (201) without creating anything, never a 422 that would
 * teach a bot which field to leave blank.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { eq } from "drizzle-orm";
import { captureError } from "@/lib/observability";
import { hasIntegration } from "@/lib/env";
import { computeDedupeFingerprint, isCheckablePhone, UNCHECKABLE_PHONE_MESSAGE } from "@/modules/crm/dedupe";
import { assertFormNotRateLimited, createLead, LeadDomainError } from "@/modules/crm/leads";
import { inngest } from "@/jobs/client";
import { DOMAIN_EVENTS } from "@/jobs/events";

const leadFormSchema = z.object({
  name: z.string().trim().min(1).max(200),
  // Refined, not just length-checked: `min(7)` counts characters, and a
  // seven-character five-digit value used to pass here and then bypass the
  // opt-out registry downstream (see `isCheckablePhone`). Refusing it at the
  // edge is what turns that into an honest 422 rather than a domain throw
  // this route would answer with "could not submit — try again".
  phone: z.string().trim().min(7).max(30).refine(isCheckablePhone, UNCHECKABLE_PHONE_MESSAGE),
  email: z.string().trim().email().optional().or(z.literal("")),
  address: z.object({
    line1: z.string().trim().min(1).max(200),
    line2: z.string().trim().max(200).optional().or(z.literal("")),
    city: z.string().trim().min(1).max(120),
    state: z.string().trim().min(1).max(60),
    zip: z.string().trim().min(1).max(20),
  }),
  jobType: z.string().trim().max(80).optional().or(z.literal("")),
  notes: z.string().trim().max(2000).optional().or(z.literal("")),
  smsConsent: z.boolean().default(false),
  /** Hidden bot-trap field — real visitors never fill it in. */
  honeypot: z.string().optional().or(z.literal("")),
});

/**
 * Polish audit M4: prefer the PLATFORM-guaranteed header
 * (`x-vercel-forwarded-for` — set by Vercel's edge, not forgeable by the
 * client) and otherwise take the LAST `x-forwarded-for` hop (appended by
 * the closest proxy) rather than the first (client-controlled) entry, so
 * an attacker rotating the header cannot mint fresh rate-limit keys per
 * request on a non-Vercel host.
 */
function clientIp(request: Request): string {
  const vercel = request.headers.get("x-vercel-forwarded-for");
  if (vercel) return vercel.split(",")[0]!.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map((h) => h.trim()).filter((h) => h.length > 0);
    if (hops.length > 0) return hops[hops.length - 1]!;
  }
  return request.headers.get("x-real-ip") ?? "unknown";
}

export async function POST(request: Request, context: { params: Promise<{ companySlug: string }> }): Promise<Response> {
  const { companySlug } = await context.params;

  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "not configured" }, { status: 503 });
  }

  const json = await request.json().catch(() => null);
  const parsed = leadFormSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid submission", issues: parsed.error.issues }, { status: 422 });
  }
  const input = parsed.data;

  // Bot trap: pretend success, do nothing.
  if (input.honeypot && input.honeypot.trim().length > 0) {
    return NextResponse.json({ ok: true }, { status: 201 });
  }

  const [companyRow] = await withoutTenant((tx) => tx.select({ id: company.id }).from(company).where(eq(company.slug, companySlug)).limit(1));
  if (!companyRow) {
    // Zero tenant leakage — indistinguishable from any other 404.
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const ip = clientIp(request);
  // Secondary limiter key (M4): the submitted contact's own fingerprint —
  // an IP-rotating attacker still cannot SMS-bomb one phone number with
  // per-lead ack texts.
  const fingerprint = computeDedupeFingerprint({ phone: input.phone, email: input.email || null });
  try {
    await assertFormNotRateLimited(companyRow.id, ip, { contactFingerprint: fingerprint });
  } catch (error) {
    if (error instanceof LeadDomainError && error.code === "rate_limited") {
      return NextResponse.json({ error: error.message }, { status: 429 });
    }
    throw error;
  }

  try {
    const notesParts = [input.jobType ? `Job type: ${input.jobType}` : null, input.notes || null].filter(
      (v): v is string => Boolean(v),
    );

    const result = await createLead(
      companyRow.id,
      {
        source: "web_form",
        customer: {
          primaryName: input.name,
          email: input.email || null,
          phone: input.phone,
          smsConsentBasis: input.smsConsent ? "web_form" : "none",
        },
        property: {
          addressLine1: input.address.line1,
          addressLine2: input.address.line2 || null,
          city: input.address.city,
          state: input.address.state,
          zip: input.address.zip,
        },
        notes: notesParts.length > 0 ? notesParts.join("\n") : null,
      },
      { clientIp: ip },
    );

    // Best-effort enqueue — the lead row is already durable; a failure here
    // is captured but never turned into a user-facing error (the homeowner
    // already sees "thanks, we'll be in touch" either way).
    try {
      await inngest.send({ name: DOMAIN_EVENTS.lead.created, data: { companyId: companyRow.id, leadId: result.leadId } });
    } catch (error) {
      captureError(error, { stage: "lead-created-enqueue", leadId: result.leadId, companyId: companyRow.id });
    }

    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) {
    captureError(error, { stage: "forms-leads-create", companySlug });
    return NextResponse.json({ error: "could not submit — try again" }, { status: 500 });
  }
}
