/**
 * Founder-side company provisioning CLI (invite-only beta — companies are
 * created by us, not by self-serve signup).
 *
 *   pnpm provision --name "Acme Roofing" --slug acme-roofing --owner-email owner@acme.com
 *
 * What it does:
 *   1. Creates the `company` row (idempotent on slug — re-running reuses
 *      the existing company).
 *   2. Creates the owner's `app_user` mirror row with role `owner_office`
 *      (idempotent on (company_id, email)).
 *   3. Applies the industry-baseline starter catalog + the "Standard
 *      Asphalt Replacement" assembly (src/modules/pricebook/baseline.ts —
 *      the SAME definition src/db/seed.ts gives the demo tenant), skipped
 *      when the company already has a price book or an assembly.
 *   4. When CLERK_SECRET_KEY is present: creates the matching Clerk
 *      organization (once — skipped when `clerk_org_id` is already stored)
 *      and sends the owner an `org:admin` invitation. Without the key,
 *      provisioning is local-only and Clerk linking can be re-run later.
 *
 * The owner's `app_user.clerk_id` is left null and is bound by the app on
 * that user's first authenticated request (`bindClerkIdentity`,
 * src/lib/auth.ts) — see step 2's comment.
 *
 * WHY STEP 3 IS NOT OPTIONAL. Before it existed, a real company was
 * provisioned with no price book and no assemblies, and `createAssembly` /
 * `addAssemblyItem` (src/modules/pricebook/index.ts) have no caller anywhere
 * in `src/app` — so no real tenant could ever have an assembly formula.
 * src/jobs/estimate-draft.ts caps an AI-drafted line at `medium` confidence
 * whenever no matching formula exists to check its quantity against, which
 * meant NO line for ANY paying customer could ever be `high` and the "Ink
 * every high-confidence line" bulk action was permanently unreachable
 * outside the `demo-roofing` fixture. The catalog is written
 * `origin: "baseline"` + `baseline_labeled: true`, so constitution VI holds
 * and every line priced from it still blocks a proposal until a human
 * replaces the number with the company's own (FR-008).
 *
 * Standalone script (run via tsx), so it reads process.env directly instead
 * of the server-only env module, and builds its own single-connection
 * client. Provisioning runs as the connection's own (owner) role — the
 * sanctioned system-context exception documented in src/db/tenancy.ts.
 * Every import here must therefore stay clear of `import "server-only"`;
 * src/modules/pricebook/baseline.ts is deliberately pure for that reason.
 */
import { parseArgs } from "node:util";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema";
import { company } from "../src/db/schema/company";
import { appUser } from "../src/db/schema/user";
import { applyBaselineCatalog } from "../src/modules/pricebook/baseline";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const USAGE =
  'usage: pnpm provision --name "Acme Roofing" --slug acme-roofing --owner-email owner@acme.com';

function fail(message: string): never {
  console.error(`provision-company: ${message}`);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    name: { type: "string" },
    slug: { type: "string" },
    "owner-email": { type: "string" },
  },
});

const name = values.name?.trim();
const slug = values.slug?.trim().toLowerCase();
const ownerEmail = values["owner-email"]?.trim().toLowerCase();

if (!name || !slug || !ownerEmail) fail(USAGE);
if (!SLUG_RE.test(slug)) {
  fail(`invalid slug ${JSON.stringify(slug)} — lowercase letters, digits, inner hyphens only`);
}
if (!ownerEmail.includes("@")) fail(`invalid owner email ${JSON.stringify(ownerEmail)}`);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail("DATABASE_URL is not set — provisioning writes to the database");

const client = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
// `{ schema }` (not a bare `drizzle(client)`) so this handle satisfies the
// shared `Database` type src/modules/pricebook/baseline.ts takes.
const db = drizzle(client, { schema });

// Polish audit C3: seed `sign_verification_mode` from SIGN_VERIFICATION_MODE
// when set (same vocabulary as the column — stub / otp_sms / otp_email), so
// a production provisioning run can land companies on a REAL verification
// mode instead of the stub default. Unset -> the column default ("stub")
// applies; an unknown value is a hard failure, never silently ignored.
const SIGN_VERIFICATION_MODES = ["stub", "otp_sms", "otp_email"] as const;
type SignVerificationMode = (typeof SIGN_VERIFICATION_MODES)[number];
const signVerificationModeRaw = process.env.SIGN_VERIFICATION_MODE?.trim();
if (signVerificationModeRaw && !(SIGN_VERIFICATION_MODES as readonly string[]).includes(signVerificationModeRaw)) {
  fail(`invalid SIGN_VERIFICATION_MODE ${JSON.stringify(signVerificationModeRaw)} — expected one of ${SIGN_VERIFICATION_MODES.join(", ")}`);
}
const signVerificationMode = (signVerificationModeRaw as SignVerificationMode | undefined) ?? undefined;

try {
  // 1. Company — idempotent on slug.
  let companyRow = (await db.select().from(company).where(eq(company.slug, slug)).limit(1))[0];
  if (companyRow) {
    console.log(`company "${slug}" already exists (${companyRow.id}) — reusing`);
    if (signVerificationMode && companyRow.signVerificationMode !== signVerificationMode) {
      await db.update(company).set({ signVerificationMode }).where(eq(company.id, companyRow.id));
      console.log(`updated sign_verification_mode ${companyRow.signVerificationMode} -> ${signVerificationMode}`);
    }
  } else {
    companyRow = (await db.insert(company).values({ name, slug, ...(signVerificationMode ? { signVerificationMode } : {}) }).returning())[0];
    if (!companyRow) fail("company insert returned no row");
    console.log(`created company "${slug}" (${companyRow.id}) with sign_verification_mode ${companyRow.signVerificationMode}`);
  }

  // 2. Owner mirror row — idempotent on (company_id, email).
  let ownerRow = (
    await db
      .insert(appUser)
      .values({
        companyId: companyRow.id,
        email: ownerEmail,
        // Placeholder display name until the user accepts the invite.
        // `clerk_id` stays null here ON PURPOSE: `bindClerkIdentity`
        // (src/lib/auth.ts) fills it in on the invited user's first
        // authenticated request, matching this row by the email Clerk has
        // verified, inside the Clerk organization created below. Provisioning
        // has no Clerk user id to write — the account does not exist yet.
        name: ownerEmail.split("@")[0] ?? ownerEmail,
        role: "owner_office",
      })
      .onConflictDoNothing({ target: [appUser.companyId, appUser.email] })
      .returning()
  )[0];
  if (ownerRow) {
    console.log(`created owner app_user ${ownerEmail} (${ownerRow.id}) with role owner_office`);
  } else {
    ownerRow = (
      await db
        .select()
        .from(appUser)
        .where(and(eq(appUser.companyId, companyRow.id), eq(appUser.email, ownerEmail)))
        .limit(1)
    )[0];
    if (!ownerRow) fail("owner app_user neither inserted nor found — check the database");
    console.log(`owner app_user ${ownerEmail} already exists (${ownerRow.id}, role ${ownerRow.role}) — reusing`);
  }

  // 3. Industry-baseline starter catalog + assembly (see this file's
  //    docstring). Idempotent: skipped whenever the company already has a
  //    price book or an assembly, so a re-provision never duplicates it and
  //    never interleaves baseline rows with a catalog the contractor has
  //    already imported or edited.
  const baseline = await applyBaselineCatalog(db, companyRow.id);
  if (baseline.applied) {
    console.log(
      `seeded ${baseline.priceBookItemCount} industry-baseline price book items ` +
        `(origin=baseline, baseline_labeled=true) and the "Standard Asphalt Replacement" assembly (${baseline.assemblyId})`,
    );
    console.log(
      "  NOTE: these are INDUSTRY BASELINE prices, not this company's own. " +
        "Every estimate line priced from one blocks proposal generation until a human replaces it (FR-008).",
    );
  } else {
    console.log("price book / assemblies already present — skipping the industry-baseline starter catalog");
  }

  // 4. Clerk organization + invitation (optional — graceful degradation).
  let linkedOrgId = companyRow.clerkOrgId;
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) {
    console.log(
      "CLERK_SECRET_KEY not set — skipping Clerk organization/invitation (local-only provisioning; re-run with the key to link Clerk).",
    );
  } else {
    const { createClerkClient } = await import("@clerk/backend");
    const clerk = createClerkClient({ secretKey });
    if (linkedOrgId) {
      console.log(`Clerk organization already linked (${linkedOrgId}) — skipping creation`);
    } else {
      const org = await clerk.organizations.createOrganization({ name, slug });
      linkedOrgId = org.id;
      await db.update(company).set({ clerkOrgId: linkedOrgId }).where(eq(company.id, companyRow.id));
      console.log(`created Clerk organization ${linkedOrgId} and stored company.clerk_org_id`);
    }
    try {
      await clerk.organizations.createOrganizationInvitation({
        organizationId: linkedOrgId,
        emailAddress: ownerEmail,
        role: "org:admin",
      });
      console.log(`invited ${ownerEmail} to Clerk organization ${linkedOrgId} as org:admin`);
    } catch (error) {
      // Re-runs commonly hit "already invited"/"already a member" — that is
      // fine for an idempotent CLI; surface anything else loudly.
      console.warn(
        `Clerk invitation for ${ownerEmail} not created (already invited or already a member?): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  console.log(
    `done: company=${companyRow.id} slug=${slug} owner=${ownerRow.id} clerk_org=${linkedOrgId ?? "(not linked)"}`,
  );
} finally {
  await client.end();
}
