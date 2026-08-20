import { sql } from "drizzle-orm";
import { check, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";

/**
 * Application roles. `owner_office` = owner/office admin; `sales` = sales rep;
 * `estimator` = the person who prices work and assembles bid packages
 * (FR-029f).
 *
 * WHAT `estimator` IS FOR, precisely (data-model.md section 8's capability
 * table): create and price estimates across the company, and assemble a bid
 * package. NOT submit a bid (FR-029g — a submission binds the company to a
 * number in front of a general contractor, and that is the owner's signature
 * whoever typed the estimate), NOT touch compliance documents beyond reading
 * them, NOT the price book, crews or condition bands.
 *
 * ADDING IT MUST NOT WIDEN `sales` (FR-029h). Nothing here does: every
 * existing guard is either `requireRole("owner_office")` — an exact match, so
 * a third role changes none of its answers — or `scopedToAssignments`/
 * `isAccessible`, whose `sales` branch is untouched. That is asserted from
 * the code rather than claimed here, in src/lib/auth.roles.test.ts.
 */
export const APP_USER_ROLES = ["owner_office", "sales", "estimator"] as const;
export type AppUserRole = (typeof APP_USER_ROLES)[number];

/**
 * Mirror of authenticated users, one row per user per company.
 *
 * Named `app_user` because `user` is a reserved word in Postgres. (It shares
 * its name with the `app_user` ROLE — different Postgres namespaces; both
 * names come verbatim from the spec.)
 *
 * This is a tenant table: `tenantTable(...)` gives it `company_id` +
 * timestamps, enables RLS, and attaches the standard tenant-isolation
 * policy.
 *
 * `clerk_id` is null until the user accepts their Clerk invitation (or
 * forever, in no-keys dev mode). `email` is unique per company so
 * provisioning (scripts/provision-company.ts) stays idempotent.
 */
export const appUser = tenantTable(
  "app_user",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clerkId: text("clerk_id").unique(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    role: text("role", { enum: APP_USER_ROLES }).notNull(),
    phone: text("phone"),
  },
  (t) => [
    uniqueIndex("app_user_company_email_unique").on(t.companyId, t.email),
    check("app_user_role_check", sql`${t.role} in ('owner_office', 'sales', 'estimator')`),
  ],
);
