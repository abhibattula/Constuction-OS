/**
 * Demo fixture seed (T022 — phase 1; extended by T028/T031 — Group F):
 * idempotent on `company.slug`. Creates a self-contained demo tenant —
 * company + settings, an owner + a sales user, two customers each with one
 * property, two leads (one with a short SMS conversation), a ~15-item
 * labeled-baseline price book with one "Standard Asphalt Replacement"
 * assembly wired with quantity formulas, and one `complete`/`manual`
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
 * and, for the same reason, imports src/modules/pricebook/formula.ts (a
 * pure module with no server-only dependency of its own) only for its
 * plain string constants, never src/modules/pricebook/index.ts or
 * src/modules/measurement/index.ts (both server-only, since they go
 * through withCompany).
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
import { measurementReport } from "./schema/measurement";
import { assembly, assemblyItem, priceBookItem } from "./schema/pricebook";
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

  // --- Baseline price book (T031): ~15 labeled-baseline items ----------------
  // `baseline_labeled: true` + `origin: "baseline"` (FR-008 — the UI must
  // show "industry baseline" and block proposal generation on any line
  // still sourced from one until a human reviews it). Formulas reference
  // the whitelisted measurement identifiers from
  // src/modules/pricebook/formula.ts (MEASUREMENT_FORMULA_KEYS).
  const BASELINE_PRICE_BOOK_ITEMS = [
    {
      kind: "material" as const,
      name: "Architectural Shingles (bundle)",
      unit: "bundle" as const,
      unitCostCents: 3500,
      defaultMarkupBps: 3500,
      quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)",
    },
    {
      kind: "material" as const,
      name: "Ridge Cap Shingles",
      unit: "lf" as const,
      unitCostCents: 250,
      defaultMarkupBps: 3000,
      quantityFormula: "ridge_ft + hip_ft",
    },
    {
      kind: "material" as const,
      name: "Synthetic Underlayment (roll)",
      unit: "roll" as const,
      unitCostCents: 8500,
      defaultMarkupBps: 3000,
      quantityFormula: "ceil(squares * (1 + waste_bps/10000) / 4)",
    },
    {
      kind: "material" as const,
      name: "Ice & Water Shield (roll)",
      unit: "roll" as const,
      unitCostCents: 9500,
      defaultMarkupBps: 3000,
      quantityFormula: "ceil((eave_ft + valley_ft) / 65)",
    },
    {
      kind: "material" as const,
      name: "Drip Edge",
      unit: "lf" as const,
      unitCostCents: 180,
      defaultMarkupBps: 3000,
      quantityFormula: "eave_ft + rake_ft",
    },
    {
      kind: "material" as const,
      name: "Starter Strip",
      unit: "lf" as const,
      unitCostCents: 150,
      defaultMarkupBps: 3000,
      quantityFormula: "eave_ft",
    },
    {
      kind: "material" as const,
      name: "Roofing Nails (box)",
      unit: "ea" as const,
      unitCostCents: 4500,
      defaultMarkupBps: 2500,
      quantityFormula: "ceil(squares / 15)",
    },
    {
      kind: "material" as const,
      name: "Pipe Boot",
      unit: "ea" as const,
      unitCostCents: 1800,
      defaultMarkupBps: 3000,
      quantityFormula: "penetrations_count",
    },
    {
      kind: "material" as const,
      name: "Ridge Vent",
      unit: "lf" as const,
      unitCostCents: 900,
      defaultMarkupBps: 3000,
      quantityFormula: "ridge_ft",
    },
    {
      kind: "labor" as const,
      name: "Tear-Off Labor",
      unit: "sq" as const,
      unitCostCents: 6000,
      defaultMarkupBps: 2000,
      quantityFormula: "squares",
    },
    {
      kind: "labor" as const,
      name: "Install Labor",
      unit: "sq" as const,
      unitCostCents: 7500,
      defaultMarkupBps: 2000,
      quantityFormula: "squares",
    },
    {
      kind: "labor" as const,
      name: "Steep-Slope Labor Adder",
      unit: "sq" as const,
      unitCostCents: 2500,
      defaultMarkupBps: 2000,
      quantityFormula: "squares",
    },
    {
      kind: "disposal" as const,
      name: "Tear-Off Disposal",
      unit: "sq" as const,
      unitCostCents: 4000,
      defaultMarkupBps: 1500,
      quantityFormula: "squares",
    },
    {
      kind: "other" as const,
      name: "Roofing Permit",
      unit: "ea" as const,
      unitCostCents: 15000,
      defaultMarkupBps: 0,
      quantityFormula: "1",
    },
    {
      kind: "other" as const,
      name: "Material Delivery",
      unit: "ea" as const,
      unitCostCents: 5000,
      defaultMarkupBps: 0,
      quantityFormula: "1",
    },
  ];

  const priceBookRows = await db
    .insert(priceBookItem)
    .values(
      BASELINE_PRICE_BOOK_ITEMS.map((item) => ({
        companyId,
        kind: item.kind,
        name: item.name,
        unit: item.unit,
        unitCostCents: item.unitCostCents,
        defaultMarkupBps: item.defaultMarkupBps,
        origin: "baseline" as const,
        baselineLabeled: true,
      })),
    )
    .returning({ id: priceBookItem.id, name: priceBookItem.name });

  const [standardAssembly] = await db
    .insert(assembly)
    .values({
      companyId,
      name: "Standard Asphalt Replacement",
      jobType: "replacement",
      description: "Baseline full tear-off + architectural shingle replacement assembly.",
    })
    .returning({ id: assembly.id });

  // Pair each returned row back to its formula by `name` (not array
  // position): `INSERT ... RETURNING` preserves input order for this exact
  // single-statement shape on Postgres in practice, but that isn't a
  // documented guarantee, and price-book seeding is money-critical data —
  // an explicit name lookup costs nothing and removes the assumption
  // entirely. Every seeded name is unique (BASELINE_PRICE_BOOK_ITEMS
  // above), so this is a safe 1:1 join.
  const priceBookRowIdByName = new Map(priceBookRows.map((row) => [row.name, row.id]));
  await db.insert(assemblyItem).values(
    BASELINE_PRICE_BOOK_ITEMS.map((item) => {
      const priceBookItemId = priceBookRowIdByName.get(item.name);
      if (!priceBookItemId) {
        throw new Error(`seedInto: no inserted price_book_item row found for baseline item "${item.name}"`);
      }
      return {
        companyId,
        assemblyId: standardAssembly!.id,
        priceBookItemId,
        quantityFormula: item.quantityFormula,
        note: null,
      };
    }),
  );

  // --- Measurement report (T028): one complete, manually-measured report -----
  // on property2 (Linda Nguyen — already at the "estimating" lead stage),
  // so there's a real formula-ready measurement to build a demo estimate
  // from via the Standard Asphalt Replacement assembly above.
  await db.insert(measurementReport).values({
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
