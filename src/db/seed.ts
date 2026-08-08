/**
 * Demo fixture seed (T022 — phase 1): idempotent on `company.slug`. Creates
 * a self-contained demo tenant — company + settings, an owner + a sales
 * user, two customers each with one property, two leads (one with a short
 * SMS conversation) — so a fresh environment has something real to click
 * through before price-book/measurement fixtures (T031/T028) extend this
 * file. Do NOT seed price-book or measurement fixtures here.
 *
 * Like src/db/migrate.ts and scripts/provision-company.ts, this is a
 * standalone script (run via `pnpm db:seed` / tsx) that must NOT import
 * anything gated behind `import "server-only"` — src/db/client.ts,
 * src/db/tenancy.ts, and src/lib/env.ts all throw unconditionally when
 * imported outside Next's server bundle (the real `server-only` package's
 * `index.js` throws; only Next's webpack "react-server" condition maps it
 * to a no-op). So this file builds its own single-connection postgres-js
 * client for the CLI path and reads `process.env.DATABASE_URL` directly.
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
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Database } from "./client";
import * as schema from "./schema";
import { company } from "./schema/company";
import { conversation, message } from "./schema/messaging";
import { customer } from "./schema/customer";
import { lead } from "./schema/lead";
import { property } from "./schema/property";
import { appUser } from "./schema/user";

const DEMO_SLUG = "demo-roofing";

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
