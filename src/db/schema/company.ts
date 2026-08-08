import { sql } from "drizzle-orm";
import { pgPolicy, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { appUserRole } from "./roles";

/**
 * The tenant root. Every tenant table references `company.id` via the
 * `company_id` column added by `tenantTable(...)` (see `tenant.ts`).
 *
 * `company` itself is not a tenant table (it has no `company_id`), but it
 * still carries an RLS policy so the non-privileged `app_user` role can only
 * see/write the single row matching the current tenant context
 * (`app.company_id`). Cross-company lookups (login-time `clerk_org_id`
 * mapping, provisioning, system jobs) run outside `withCompany(...)` as the
 * connection's own role and are therefore not subject to this policy.
 *
 * Settings columns arrive with later tasks — keep this minimal for now.
 */
export const company = pgTable(
  "company",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    /**
     * Clerk organization backing this company (null until provisioned with
     * Clerk keys present — see scripts/provision-company.ts).
     */
    clerkOrgId: text("clerk_org_id").unique(),
    /**
     * "stub": signature OTP is always `0000`, flagged in the audit trail
     * (beta default). "live": real OTP delivery. Mirrors the
     * SIGN_VERIFICATION_MODE env default in src/lib/env.ts.
     */
    signVerificationMode: text("sign_verification_mode").notNull().default("stub"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  () => [
    pgPolicy("company_tenant_isolation", {
      as: "permissive",
      for: "all",
      to: appUserRole,
      // Same shape as the tenant-isolation predicate in tenant.ts (see there
      // for why nullif), but compared against this table's own id.
      using: sql`id = nullif(current_setting('app.company_id', true), '')::uuid`,
      withCheck: sql`id = nullif(current_setting('app.company_id', true), '')::uuid`,
    }),
  ],
).enableRLS();
