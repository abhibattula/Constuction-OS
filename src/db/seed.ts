/**
 * Demo fixture seed (T022 — phase 1; extended by T028/T031 — Group F):
 * idempotent on `company.slug`. Creates a self-contained demo tenant —
 * company + settings, an owner + a sales user, two customers each with one
 * property, two leads (one with a short SMS conversation), the shared
 * labeled-baseline price book + "Standard Asphalt Replacement" assembly
 * (src/modules/pricebook/baseline.ts — the SAME definition
 * scripts/provision-company.ts applies to every real company, so the demo
 * tenant and a real tenant can never drift apart), and one `complete`/`manual`
 * measurement report — so a fresh environment has something real to click
 * through, and a real (formula-bearing) assembly to build a demo estimate
 * from.
 *
 * Like src/db/migrate.ts and scripts/provision-company.ts, this is a
 * standalone script (run via `pnpm db:seed` / tsx) that must NOT import
 * anything gated behind `import "server-only"` — src/db/client.ts,
 * src/db/tenancy.ts, and src/lib/env.ts all throw unconditionally when
 * imported outside Next's server bundle (the real `server-only` package's
 * `index.js` throws; only Next's webpack "react-server" condition maps it
 * to a no-op). So this file builds its own single-connection postgres-js
 * client for the CLI path and reads `process.env.DATABASE_URL` directly —
 * and, for the same reason, it never imports src/modules/pricebook/index.ts
 * or src/modules/measurement/index.ts (both server-only, since they go
 * through withCompany). The one module import here,
 * src/modules/pricebook/baseline.ts, is deliberately pure for exactly this
 * reason: data plus plain queries, with `Database` imported type-only.
 *
 * `seedInto(db)` is exported separately, taking any Database-shaped handle
 * via a TYPE-ONLY import of `Database` (erased at compile time, so
 * importing this file never triggers src/db/client.ts's runtime code) —
 * that's what lets a vitest test seed an in-process pglite instance the
 * exact same way this CLI seeds a real database, and it's why `seedInto`
 * issues plain queries directly on `db` rather than going through
 * `withCompany`/`withoutTenant`. It runs as the connection's own
 * (system/provisioning) role, unscoped by tenant — the same sanctioned
 * system-context category as scripts/provision-company.ts.
 */
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Database } from "./client";
import * as schema from "./schema";
import { company } from "./schema/company";
import { conversation, message } from "./schema/messaging";
import { customer } from "./schema/customer";
import { estimate, estimateLine, unclassifiedLineCost } from "./schema/estimate";
import { lead } from "./schema/lead";
import { measurementReport } from "./schema/measurement";
import { property } from "./schema/property";
import { proposal, proposalOption } from "./schema/proposal";
import { appUser } from "./schema/user";
import { applyBaselineCatalog } from "../modules/pricebook/baseline";

const DEMO_SLUG = "demo-roofing";

/**
 * Shared by `company.terms_text` and the seeded proposal's `terms_snapshot`
 * below — a real `createProposal` call always copies the company's CURRENT
 * `terms_text` into `terms_snapshot` at creation time (src/modules/proposal),
 * so this raw-insert fixture uses the identical string for both rather than
 * two independently-drifting copies (code review fix round 1, deferred
 * minor: seed terms_snapshot mismatch vs terms_text — fixed as a trivial
 * one-line correction while already in this file for Finding 2/3).
 */
const DEMO_TERMS_TEXT =
  "This is placeholder demo terms text for the Demo Roofing Co. sandbox company. " +
  "Replace with your own attorney-approved contract terms before sending any real proposal.";

export interface SeedResult {
  companyId: string;
  /** False when the demo company already existed — nothing else was inserted. */
  created: boolean;
}

/**
 * Seed the demo-roofing fixtures into `db`. Idempotent on `company.slug`: a
 * second call against a database that already has the demo company returns
 * immediately (`created: false`) without inserting anything else — running
 * this twice yields identical row counts.
 */
export async function seedInto(db: Database): Promise<SeedResult> {
  const existing = await db.select({ id: company.id }).from(company).where(eq(company.slug, DEMO_SLUG)).limit(1);
  if (existing[0]) {
    return { companyId: existing[0].id, created: false };
  }

  const [companyRow] = await db
    .insert(company)
    .values({
      name: "Demo Roofing Co.",
      slug: DEMO_SLUG,
      signVerificationMode: "stub",
      depositType: "percent",
      depositValue: 1000, // basis points -> 10.00% (company.deposit_value convention when deposit_type = "percent")
      taxRateBps: 825, // 8.25%
      defaultMarkupBps: 3500, // 35.00%
      ackMessageTemplate: "Thanks for reaching out to {{company_name}}! We'll be in touch shortly.",
      assignmentRule: "round_robin",
      // Set (T088/T042 UPL guardrail): a demo company with empty terms_text
      // could never create/send a proposal — the seeded estimate/proposal
      // fixture below (group-I-brief.md binding decision 7) needs this to
      // exist from the start, same as any real onboarded company would
      // configure in Settings > Company before their first proposal.
      termsText: DEMO_TERMS_TEXT,
    })
    .returning({ id: company.id });
  const companyId = companyRow!.id;

  await db.insert(appUser).values({ companyId, email: "owner@demo.local", name: "Dana Owner", role: "owner_office" });
  const [sales] = await db
    .insert(appUser)
    .values({ companyId, email: "sales@demo.local", name: "Sam Sales", role: "sales" })
    .returning({ id: appUser.id });

  // --- Customer 1 / Property 1 / Lead 1 (new, manual, unassigned) ----------
  const [customer1] = await db
    .insert(customer)
    .values({
      companyId,
      primaryName: "Robert Carter",
      email: "robert.carter@example.com",
      phone: "+15125550142",
      billingAddress: "4821 Maple Ridge Dr, Austin, TX 78745",
      smsConsentBasis: "verbal",
      smsOptOut: false,
    })
    .returning({ id: customer.id });
  const [property1] = await db
    .insert(property)
    .values({
      companyId,
      customerId: customer1!.id,
      addressLine1: "4821 Maple Ridge Dr",
      city: "Austin",
      state: "TX",
      zip: "78745",
      lat: 30.2222,
      lng: -97.7757,
      geocodeStatus: "manual_pin",
    })
    .returning({ id: property.id });
  await db.insert(lead).values({
    companyId,
    customerId: customer1!.id,
    propertyId: property1!.id,
    source: "manual",
    stage: "new",
  });

  // --- Customer 2 / Property 2 / Lead 2 (estimating, web_form, assigned, SMS thread) ---
  const [customer2] = await db
    .insert(customer)
    .values({
      companyId,
      primaryName: "Linda Nguyen",
      email: "linda.nguyen@example.com",
      phone: "+17045550198",
      billingAddress: "118 Birchwood Ln, Charlotte, NC 28210",
      smsConsentBasis: "web_form",
      smsOptOut: false,
    })
    .returning({ id: customer.id });
  const [property2] = await db
    .insert(property)
    .values({
      companyId,
      customerId: customer2!.id,
      addressLine1: "118 Birchwood Ln",
      city: "Charlotte",
      state: "NC",
      zip: "28210",
      lat: 35.1495,
      lng: -80.8712,
      geocodeStatus: "manual_pin",
    })
    .returning({ id: property.id });
  const [lead2] = await db
    .insert(lead)
    .values({
      companyId,
      customerId: customer2!.id,
      propertyId: property2!.id,
      assignedUserId: sales!.id,
      source: "web_form",
      stage: "estimating",
    })
    .returning({ id: lead.id });

  const [conv] = await db.insert(conversation).values({ companyId, leadId: lead2!.id }).returning({ id: conversation.id });
  await db.insert(message).values([
    {
      companyId,
      conversationId: conv!.id,
      direction: "in",
      channel: "sms",
      body: "Hi, I filled out the form for a roof estimate on my Birchwood Ln house.",
      status: "received",
      consentBasis: "web_form",
    },
    {
      companyId,
      conversationId: conv!.id,
      direction: "out",
      channel: "sms",
      body: "Thanks for reaching out to Demo Roofing Co.! We'll be in touch shortly.",
      status: "sent",
    },
    {
      companyId,
      conversationId: conv!.id,
      direction: "in",
      channel: "sms",
      body: "Great, mornings work best for me this week.",
      status: "received",
      consentBasis: "web_form",
    },
  ]);

  // --- Baseline price book + starter assembly (T031) --------------------------
  // Delegated to src/modules/pricebook/baseline.ts, which is the SINGLE
  // definition of the labeled-baseline catalog and the "Standard Asphalt
  // Replacement" assembly. scripts/provision-company.ts applies the exact
  // same source to every real company, so the demo tenant can never drift
  // away from what a paying customer actually gets — the drift that used to
  // mean no real tenant had an assembly formula at all, and therefore that
  // src/jobs/estimate-draft.ts's confidence cap held every AI line at
  // `medium` forever. Every row it writes is `origin: "baseline"` +
  // `baseline_labeled: true` (constitution VI / FR-008).
  const baseline = await applyBaselineCatalog(db, companyId);
  if (!baseline.applied) {
    throw new Error("seedInto: baseline catalog was not applied to a freshly-created demo company");
  }

  // --- Measurement report (T028): one complete, manually-measured report -----
  // on property2 (Linda Nguyen — already at the "estimating" lead stage),
  // so there's a real formula-ready measurement to build a demo estimate
  // from via the Standard Asphalt Replacement assembly above.
  const [measurementReportRow] = await db
    .insert(measurementReport)
    .values({
      companyId,
      propertyId: property2!.id,
      provenance: "manual",
      status: "complete",
      totalAreaSqft: 2200,
      squares: 22,
      predominantPitch: "6/12",
      ridgeFt: 45,
      hipFt: 12,
      valleyFt: 8,
      eaveFt: 140,
      rakeFt: 50,
      penetrationsCount: 4,
      wasteSuggestedBps: 1000,
      enteredBy: sales!.id,
      verifiedBy: sales!.id,
    })
    .returning({ id: measurementReport.id });

  // --- Approved estimate + draft proposal (T040/T042, group-I-brief.md
  // binding decision 7): "one approved estimate + one draft proposal on the
  // demo company (so the share page and builder have live fixtures)." This
  // is a RAW insert, not a call through src/modules/estimate or
  // src/modules/proposal (both server-only, forbidden here — see this
  // file's docstring) — so the money math below is hand-computed with
  // exact-integer inputs (no fractional-cent rounding to replicate) rather
  // than calling src/modules/estimate/totals.ts. `review_state: "accepted"`
  // and `source: "manual"` on every line keep this fixture clear of the
  // FR-008 gate (no unreviewed/baseline lines) so it demonstrates a
  // send-ready proposal, matching what an estimator would actually reach in
  // the real flow. On property2/lead2 (Linda Nguyen — already "estimating,"
  // and the same property the measurement report above belongs to), NOT
  // property1 — an estimate's `property_id` must match its linked
  // measurement report's.
  const [estimateRow] = await db
    .insert(estimate)
    .values({
      companyId,
      propertyId: property2!.id,
      leadId: lead2!.id,
      createdBy: sales!.id,
      jobType: "replacement",
      measurementReportId: measurementReportRow!.id,
      revision: 1,
      status: "approved",
      taxRateBps: 825,
    })
    .returning({ id: estimate.id });
  const estimateId = estimateRow!.id;

  const SEED_ESTIMATE_LINES = [
    { description: "Architectural Shingles (bundle)", quantity: 70, unit: "bundle", unitCostCents: 3500, markupBps: 3500 }, // cost 245000, price 330750
    { description: "Tear-Off Labor", quantity: 22, unit: "sq", unitCostCents: 6000, markupBps: 2000 }, // cost 132000, price 158400
    { description: "Install Labor", quantity: 22, unit: "sq", unitCostCents: 7500, markupBps: 2000 }, // cost 165000, price 198000
    { description: "Ridge Cap Shingles", quantity: 57, unit: "lf", unitCostCents: 250, markupBps: 3000 }, // cost 14250, price 18525
  ] as const;
  // subtotal 705675; tax 8.25% -> round(705675 * 825 / 10000) = 58218; total 763893.
  const SEED_SUBTOTAL_CENTS = 705_675;
  const SEED_TAX_CENTS = 58_218;
  const SEED_TOTAL_CENTS = SEED_SUBTOTAL_CENTS + SEED_TAX_CENTS;

  const estimateLineRows = await db
    .insert(estimateLine)
    .values(
      SEED_ESTIMATE_LINES.map((line, i) => ({
        companyId,
        estimateId,
        position: i + 1,
        description: line.description,
        quantity: line.quantity,
        baseQuantity: line.quantity,
        unit: line.unit,
        unitCostCents: line.unitCostCents,
        // These are `source: "manual"` lines — a total was typed and nobody
        // said what part of it was material or labour — so they are
        // attributed to `other` and FLAGGED (FR-038d), exactly as `addLine`
        // would write them. Leaving five zeros here would give every fresh
        // developer database four rows that violate the component sum and
        // falsely claim to be classified, which is what the enforce
        // migration would then abort on.
        ...unclassifiedLineCost(line.unitCostCents),
        markupBps: line.markupBps,
        source: "manual" as const,
        reviewState: "accepted" as const,
        updatedBy: sales!.id,
      })),
    )
    .returning({ id: estimateLine.id });
  const estimateLineIds = estimateLineRows.map((row) => row.id);

  // `generateShareToken`'s exact shape (src/modules/proposal/index.ts: 32
  // crypto-random bytes, base64url) duplicated here rather than imported —
  // that module is server-only (see this file's docstring).
  const shareToken = randomBytes(32).toString("base64url");
  const [proposalRow] = await db
    .insert(proposal)
    .values({
      companyId,
      estimateId,
      leadId: lead2!.id,
      version: 1,
      status: "draft",
      shareToken,
      termsSnapshot: DEMO_TERMS_TEXT,
      paymentSchedule: [
        { label: "Deposit", percentBps: 3000 },
        { label: "Due on completion", percentBps: 7000 },
      ],
    })
    .returning({ id: proposal.id });

  await db.insert(proposalOption).values({
    companyId,
    proposalId: proposalRow!.id,
    tier: "good",
    title: "Good",
    description: "Standard architectural shingle replacement.",
    includedLineIds: estimateLineIds,
    upgradeLineIds: [],
    totalPriceCents: SEED_TOTAL_CENTS,
  });

  return { companyId, created: true };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("db:seed: DATABASE_URL is not set — nothing to seed.");
    return;
  }
  const client = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const db = drizzle(client, { schema });
    const result = await seedInto(db);
    console.log(
      result.created
        ? `db:seed: created demo company "${DEMO_SLUG}" (${result.companyId})`
        : `db:seed: demo company "${DEMO_SLUG}" already exists (${result.companyId}) — skipping`,
    );
  } finally {
    await client.end();
  }
}

// Only run when executed directly (`pnpm db:seed` / `tsx src/db/seed.ts`),
// never when imported (e.g. by the vitest test that exercises `seedInto`
// against pglite).
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1] as string).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
