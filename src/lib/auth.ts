// SERVER-ONLY MODULE: session derivation touches Clerk secrets and the
// database. Under plain Vitest/Node the `server-only` specifier is aliased
// to an empty stub — see vitest.config.ts.
import "server-only";

import { createHash } from "node:crypto";
import { and, eq, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { company } from "@/db/schema/company";
import { appUser, type AppUserRole } from "@/db/schema/user";
import { withoutTenant } from "@/db/tenancy";
import { env as processEnv, hasIntegration, type Env } from "./env";

export type Role = AppUserRole;

/** The authenticated caller, resolved to app-level identifiers. */
export interface Session {
  /** `app_user.id` (or a deterministic synthetic id in dev/no-keys mode). */
  userId: string;
  /** `company.id` — feed this to `withCompany(...)` for every tenant query. */
  companyId: string;
  role: Role;
}

/** Thrown by the `require*` guards. `reason` maps naturally to 401 vs 403. */
export class AuthError extends Error {
  constructor(
    message: string,
    readonly reason: "unauthenticated" | "forbidden",
  ) {
    super(message);
    this.name = "AuthError";
  }
}

/**
 * Resolve the current session.
 *
 * - Clerk keys present (`hasIntegration("clerk")`): derive from Clerk's
 *   `auth()` — the active Clerk organization maps to `company.clerk_org_id`
 *   and the Clerk user to `app_user.clerk_id`. Role comes from the
 *   `app_user` mirror row (the app's source of truth), not from Clerk.
 * - Keys absent (dev/no-keys mode): a synthetic session from
 *   `DEV_COMPANY_ID`/`DEV_USER_EMAIL` (+ optional `DEV_USER_ROLE`,
 *   default "owner_office") if both are set, else null. NEVER in
 *   production — with NODE_ENV=production the no-keys path is always null
 *   (see the guard in `getDevSession`).
 *
 * `source` is injectable for tests; defaults to the process env singleton.
 */
export async function getSession(source: Env = processEnv): Promise<Session | null> {
  if (hasIntegration("clerk", source)) {
    return getClerkSession(source);
  }
  return getDevSession(source);
}

async function getClerkSession(source: Env): Promise<Session | null> {
  // Without a database there is nothing to map a Clerk org/user onto.
  if (!hasIntegration("database", source)) {
    return null;
  }
  // Lazy import: @clerk/nextjs must never be evaluated eagerly so the app
  // builds and boots with zero env vars (same pattern as src/middleware.ts).
  const { auth } = await import("@clerk/nextjs/server");
  const { userId: clerkUserId, orgId } = await auth();
  if (!clerkUserId || !orgId) {
    return null;
  }
  // Login-time bootstrap runs before a tenant context exists, so the
  // org->company mapping is one of the sanctioned withoutTenant uses
  // (see src/db/tenancy.ts).
  const rows = await withoutTenant((tx) =>
    tx
      .select({ userId: appUser.id, companyId: appUser.companyId, role: appUser.role })
      .from(appUser)
      .innerJoin(company, eq(company.id, appUser.companyId))
      .where(and(eq(company.clerkOrgId, orgId), eq(appUser.clerkId, clerkUserId)))
      .limit(1),
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return { userId: row.userId, companyId: row.companyId, role: row.role };
}

function getDevSession(source: Env): Session | null {
  // PRODUCTION GUARD: dev sessions exist only for local/no-keys work. A
  // production deploy that is missing Clerk keys but carrying
  // DEV_COMPANY_ID/DEV_USER_EMAIL must NOT hand every anonymous visitor an
  // owner_office session — in production this path always yields null
  // (fail closed; Clerk configuration is the only way to a session there).
  if (source.NODE_ENV === "production") {
    return null;
  }
  const companyId = source.DEV_COMPANY_ID;
  const email = source.DEV_USER_EMAIL;
  if (!companyId || !email) {
    return null;
  }
  return {
    userId: devUserId(email),
    companyId,
    role: source.DEV_USER_ROLE ?? "owner_office",
  };
}

/**
 * Deterministic UUID-shaped id for dev/no-keys sessions, derived from the
 * email so it is stable across requests/restarts. It intentionally does NOT
 * look up `app_user` (dev mode must work with zero env vars, including no
 * database).
 */
function devUserId(email: string): string {
  const h = createHash("sha256").update(`construction-os-dev-user:${email}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Like `getSession`, but throws `AuthError("unauthenticated")` on null. */
export async function requireSession(source: Env = processEnv): Promise<Session> {
  const session = await getSession(source);
  if (!session) {
    throw new AuthError("Authentication required.", "unauthenticated");
  }
  return session;
}

/**
 * Role guard: resolve the session and require an exact role match, e.g.
 * `await requireRole("owner_office")` before owner/office-only actions.
 * (Two roles exist and `owner_office` is the superset persona — a role
 * hierarchy can be layered on later if ever needed; guards for owner-only
 * surfaces should always be `requireRole("owner_office")`.)
 */
export async function requireRole(role: Role, source: Env = processEnv): Promise<Session> {
  const session = await requireSession(source);
  if (session.role !== role) {
    throw new AuthError(`Requires role "${role}" (session role is "${session.role}").`, "forbidden");
  }
  return session;
}

/**
 * Shape `scopedToAssignments` accepts: any drizzle table (or plain object)
 * exposing an `assigned_user_id` and/or `created_by` column. Leads/estimates
 * don't exist yet — when they land, they satisfy this structurally.
 */
export interface AssignmentScopedTable {
  assignedUserId?: AnyPgColumn;
  createdBy?: AnyPgColumn;
}

/**
 * Assignment-scoped visibility (FR-021), as a reusable where-clause
 * fragment:
 *
 * - `owner_office` -> `undefined` (no extra filter; drizzle's
 *   `.where(undefined)` and `and(undefined, ...)` both ignore it);
 * - `sales` -> rows assigned to the user (`assigned_user_id = userId`),
 *   OR-ed with `created_by = userId` when the table has that column.
 *
 * Compose it with other conditions:
 *
 *   db.select().from(lead).where(and(scopedToAssignments(session, lead), ...))
 *
 * inside `withCompany(session.companyId, ...)` — RLS scopes the tenant,
 * this scopes visibility within the tenant.
 *
 * Fails closed: a `sales` session against a table with neither column is a
 * programming error and throws rather than silently returning everything.
 */
export function scopedToAssignments(session: Session, table: AssignmentScopedTable): SQL | undefined {
  if (session.role === "owner_office") {
    return undefined;
  }
  const conditions: SQL[] = [];
  if (table.assignedUserId) {
    conditions.push(eq(table.assignedUserId, session.userId));
  }
  if (table.createdBy) {
    conditions.push(eq(table.createdBy, session.userId));
  }
  if (conditions.length === 0) {
    throw new Error(
      "scopedToAssignments: table has neither an assigned_user_id nor a created_by column — " +
        "refusing to return an unscoped filter for a sales session.",
    );
  }
  return conditions.length === 1 ? conditions[0] : or(...conditions);
}
