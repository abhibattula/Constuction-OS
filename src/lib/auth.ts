// SERVER-ONLY MODULE: session derivation touches Clerk secrets and the
// database. Under plain Vitest/Node the `server-only` specifier is aliased
// to an empty stub — see vitest.config.ts.
import "server-only";

import { createHash } from "node:crypto";
import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Database } from "@/db";
import { company } from "@/db/schema/company";
import { appUser, type AppUserRole } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { writeAudit } from "@/modules/audit";
import { env as processEnv, hasIntegration, type Env } from "./env";
import { captureError } from "./observability";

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
 *   `app_user` mirror row (the app's source of truth), not from Clerk. On
 *   the FIRST request after an invitation `clerk_id` is still null, so the
 *   lookup misses and `bindClerkIdentity` fills it in — see its docstring
 *   for why that happens here rather than in a webhook, and for the four
 *   guards that make it safe.
 * - Keys absent (dev/no-keys mode): a synthetic session from
 *   `DEV_COMPANY_ID`/`DEV_USER_EMAIL` (+ optional `DEV_USER_ROLE`,
 *   default "owner_office") if both are set, else null. NEVER in
 *   production — with NODE_ENV=production the no-keys path is always null
 *   (see the guard in `getDevSession`).
 *
 * `source` is injectable for tests; defaults to the process env singleton.
 */
export async function getSession(source: Env = processEnv, db?: Database): Promise<Session | null> {
  if (hasIntegration("clerk", source)) {
    return getClerkSession(source);
  }
  return getDevSession(source, db);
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
  if (row) {
    return { userId: row.userId, companyId: row.companyId, role: row.role };
  }

  // FIRST AUTHENTICATED REQUEST AFTER AN INVITATION (docs/known-limitations
  // 7.2): `clerk_id` has never been written for this person, so the lookup
  // above cannot match. Bind it now — see `bindClerkIdentity`.
  return bindClerkIdentity({
    clerkUserId,
    clerkOrgId: orgId,
    loadVerifiedEmails: () => loadClerkVerifiedEmails(clerkUserId),
  });
}

/**
 * The Clerk user's VERIFIED email addresses, read from Clerk's BACKEND API
 * with the secret key.
 *
 * NEVER from the session token's claims: those are shaped by what the
 * client presents, carry no verification status, and are exactly the
 * "client-supplied claim" that would turn `bindClerkIdentity` into an
 * account-takeover primitive. An unverified address is dropped here, so a
 * stranger who merely TYPES a contractor's email during signup has nothing
 * to match with.
 *
 * Failure returns an empty list (no emails -> no bind -> no session)
 * rather than throwing: an outage at Clerk's API must degrade to "not
 * signed in", never to a 500 on the sign-in path.
 */
async function loadClerkVerifiedEmails(clerkUserId: string): Promise<string[]> {
  try {
    const { clerkClient } = await import("@clerk/nextjs/server");
    const client = await clerkClient();
    const user = await client.users.getUser(clerkUserId);
    return verifiedEmailsOf(user);
  } catch (error) {
    captureError(error, { stage: "clerk-verified-emails", clerkUserId });
    return [];
  }
}

/** The shape `verifiedEmailsOf` needs from Clerk's `User` — structurally satisfied by it. */
export interface ClerkEmailAddressLike {
  emailAddress: string;
  verification: { status: string | null } | null;
}

/**
 * Keep ONLY addresses Clerk reports as `verified`. Split out from the API
 * call above so the one line that decides whether an address may claim a
 * tenant seat is directly testable with zero environment variables — an
 * unverified/pending/failed/absent verification is what an impostor would
 * have, and it must never survive this filter.
 */
export function verifiedEmailsOf(user: {
  emailAddresses: readonly ClerkEmailAddressLike[];
}): string[] {
  return user.emailAddresses
    .filter((address) => address.verification?.status === "verified")
    .map((address) => address.emailAddress);
}

export interface BindClerkIdentityInput {
  /** Clerk's `userId` for the authenticated caller. */
  clerkUserId: string;
  /** Clerk's ACTIVE organization id for that caller — the tenant selector. */
  clerkOrgId: string;
  /**
   * Loads the addresses Clerk itself reports as verified. A thunk, not an
   * array, so the (billable, network) backend call is only made once a
   * company for `clerkOrgId` has actually been found — a Clerk org with no
   * `company` row must not hammer Clerk's API on every request.
   */
  loadVerifiedEmails: () => Promise<readonly string[]>;
}

/** Lowercased, trimmed, de-duplicated, empties dropped. */
function normalizeEmails(emails: readonly string[]): string[] {
  return [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0))];
}

/**
 * Bind a Clerk identity to its pre-provisioned `app_user` mirror row, and
 * return the session that binding creates. Idempotent, and a no-op that
 * returns `null` in every case it cannot prove is safe.
 *
 * WHY THIS EXISTS. Onboarding is invite-only:
 * `scripts/provision-company.ts` creates the company, the Clerk
 * organization, the owner's `app_user` row with `clerk_id = null`, and the
 * Clerk `org:admin` invitation. NOTHING then filled `clerk_id` in, and
 * `getClerkSession` matches on it — so the very first thing a paying
 * customer does (accept the invitation, land in the app) resolved to no
 * session, with no recovery path inside the product. That was
 * docs/known-limitations.md 7.2.
 *
 * WHY BIND ON FIRST REQUEST RATHER THAN IN A CLERK WEBHOOK. A webhook
 * (`organizationMembership.created`) would work, but it fails in the same
 * shape as the bug: a delivery that is dropped, mis-signed, or merely late
 * leaves a locked-out customer and nothing in the product retries it,
 * while Clerk redirects the user into the app the instant they accept.
 * Binding here is synchronous with the request that needs it, is retried
 * by every subsequent request until it succeeds, and adds no new public
 * route, no new secret (`CLERK_WEBHOOK_SECRET`) and no new signature
 * verification path — all of which would ship having never run
 * (known-limitations 8.6). It also covers invited `sales` users, not just
 * the provisioned owner.
 *
 * THE FOUR THINGS THAT MAKE IT SAFE TO GRANT A HUMAN ACCESS TO A TENANT:
 *
 *   1. The TENANT is chosen by Clerk's active organization, never by the
 *      email. `orgId` is only ever set for an organization Clerk itself
 *      confirms the user belongs to, so the vendor's invitation is the
 *      authorization; the email only picks WHICH pre-provisioned seat
 *      inside that already-authorized company.
 *   2. Only a Clerk-VERIFIED email matches (see `loadClerkVerifiedEmails`)
 *      — never a claim the client supplied.
 *   3. The write is a guarded UPDATE with `clerk_id IS NULL` in its own
 *      predicate plus a rowcount check on the result. A second person
 *      holding the same verified address finds the row already claimed and
 *      gets `null`; nothing here can re-point a bound row. (This codebase
 *      has had four bugs from unguarded writes — the guard is the
 *      mechanism, not the pre-read.)
 *   4. It is AUDITED (`app_user/clerk_identity_bound`) in the same
 *      transaction as the UPDATE, with the pre-image, because it grants a
 *      human access to a tenant.
 *
 * Exported so src/lib/auth.bind.test.ts can drive it against real
 * Postgres (pglite) with zero environment variables — Clerk's own API is
 * represented by the `loadVerifiedEmails` thunk, which is the only part
 * that needs an account.
 */
export async function bindClerkIdentity(
  input: BindClerkIdentityInput,
  db?: Database,
): Promise<Session | null> {
  if (!input.clerkUserId || !input.clerkOrgId) {
    return null;
  }

  // Guard 1: the tenant comes from Clerk's membership, not from any email.
  const [companyRow] = await withoutTenant(
    (tx) =>
      tx
        .select({ id: company.id })
        .from(company)
        .where(eq(company.clerkOrgId, input.clerkOrgId))
        .limit(1),
    db,
  );
  if (!companyRow) {
    return null;
  }

  // Guard 2: Clerk-verified addresses only.
  const emails = normalizeEmails(await input.loadVerifiedEmails());
  if (emails.length === 0) {
    return null;
  }

  try {
    return await withCompany(
      companyRow.id,
      async (tx) => {
        // Already bound — a concurrent request won the race, or this was
        // called without the `getClerkSession` lookup in front of it. That
        // row IS the session; do not write anything.
        const [bound] = await tx
          .select({ id: appUser.id, role: appUser.role })
          .from(appUser)
          .where(and(eq(appUser.companyId, companyRow.id), eq(appUser.clerkId, input.clerkUserId)))
          .limit(1);
        if (bound) {
          return { userId: bound.id, companyId: companyRow.id, role: bound.role };
        }

        // One company's seats are a handful of rows (invite-only beta), so
        // the case-insensitive match happens here rather than as a
        // dialect-specific `lower(...) = any(...)` predicate. RLS already
        // scopes this SELECT to the company.
        const seats = await tx
          .select({ id: appUser.id, email: appUser.email, role: appUser.role })
          .from(appUser)
          .where(eq(appUser.companyId, companyRow.id));
        const candidates = seats.filter((seat) => emails.includes(seat.email.trim().toLowerCase()));
        if (candidates.length !== 1) {
          // 0 -> this person has no pre-provisioned seat in this company;
          //      the founder provisions one, nothing is bound by guessing.
          // 2+ -> two seats whose emails differ only by case. Refuse rather
          //      than pick one — there is no safe way to guess which
          //      identity a tenant seat belongs to.
          return null;
        }
        const candidate = candidates[0]!;

        // Guard 3: the guarded UPDATE + rowcount check is what actually
        // decides. `clerk_id IS NULL` is in the predicate, so a row already
        // claimed by ANOTHER Clerk identity matches zero rows here even
        // though the SELECT above saw it.
        const claimed = await tx
          .update(appUser)
          .set({ clerkId: input.clerkUserId })
          .where(
            and(
              eq(appUser.id, candidate.id),
              eq(appUser.companyId, companyRow.id),
              isNull(appUser.clerkId),
            ),
          )
          .returning({ id: appUser.id, role: appUser.role });
        if (claimed.length !== 1) {
          return null;
        }

        // Guard 4: this grants a human access to a tenant — it is audited
        // in the same transaction that grants it.
        await writeAudit(tx, {
          companyId: companyRow.id,
          entityType: "app_user",
          entityId: candidate.id,
          action: "clerk_identity_bound",
          actor: "system",
          previousValue: { clerkId: null, email: candidate.email, role: candidate.role },
          newValue: {
            clerkId: input.clerkUserId,
            clerkOrgId: input.clerkOrgId,
            matchedEmail: candidate.email,
          },
        });

        return { userId: claimed[0]!.id, companyId: companyRow.id, role: claimed[0]!.role };
      },
      db,
    );
  } catch (error) {
    // `app_user.clerk_id` is globally UNIQUE: one Clerk identity maps to one
    // seat, product-wide. A user who is a member of two Clerk organizations
    // and already bound in the first would violate that index here. That —
    // and any other database failure on this path — degrades to "not signed
    // in" plus a Sentry event, never a 500 on the sign-in path.
    captureError(error, {
      stage: "clerk-identity-bind",
      clerkOrgId: input.clerkOrgId,
      companyId: companyRow.id,
    });
    return null;
  }
}

async function getDevSession(source: Env, db?: Database): Promise<Session | null> {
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
  const role = source.DEV_USER_ROLE ?? "owner_office";

  // ZERO-ENV MODE: no database, so no write is reachable and no foreign key
  // can be violated. Keep the deterministic synthetic id — this is the path
  // that lets the app boot and the whole suite run with no variables at all.
  if (!hasIntegration("database", source)) {
    return { userId: devUserId(email), companyId, role };
  }

  // A DATABASE IS CONFIGURED, so writes are reachable — and
  // `audit_log.actor_user_id` is a foreign key to `app_user.id`. A synthetic
  // id matching no row does not fail here; it fails later, on the first
  // audited mutation (create a proposal, approve an estimate, record a
  // payment), as a 500 whose foreign-key violation names none of this.
  // Resolve the real seat instead. Case-insensitive because this is an
  // address a human typed into `.env.local`.
  const rows = await withoutTenant(
    (tx) =>
      tx
        .select({ id: appUser.id })
        .from(appUser)
        .where(and(eq(appUser.companyId, companyId), sql`lower(${appUser.email}) = lower(${email})`))
        .limit(2),
    db,
  );

  // console rather than captureError: this is a local-dev misconfiguration
  // and captureError is a no-op without Sentry, so it would be silent in the
  // one environment where a developer needs to read it.
  if (rows.length === 0) {
    console.error(
      `[dev session] No app_user with email "${email}" in company ${companyId}. ` +
        "Refusing the session: every audited write would fail on audit_log's " +
        "foreign key. Fix DEV_USER_EMAIL / DEV_COMPANY_ID in .env.local — " +
        '`pnpm db:seed` creates "owner@demo.local" and prints the company UUID.',
    );
    return null;
  }
  if (rows.length > 1) {
    console.error(
      `[dev session] "${email}" matches more than one app_user in company ${companyId} ` +
        "(addresses differing only by case). Refusing rather than guessing which seat you meant.",
    );
    return null;
  }

  return { userId: rows[0]!.id, companyId, role };
}

/**
 * Deterministic UUID-shaped id for dev/no-keys sessions, derived from the
 * email so it is stable across requests/restarts.
 *
 * Used ONLY when no database is configured, where dev mode must still work
 * (zero env vars is load-bearing) and no write is reachable. With a database
 * present, `getDevSession` resolves the real `app_user` row instead: this id
 * matches no row, and `audit_log.actor_user_id` is a foreign key to
 * `app_user.id`, so it would fail every audited mutation.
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
 * (`owner_office` is the superset persona — a role hierarchy can be layered
 * on later if ever needed; guards for owner-only surfaces should always be
 * `requireRole("owner_office")`.)
 *
 * THE EXACT MATCH IS WHY FR-029h HOLDS FOR FREE. Adding `estimator` to
 * `APP_USER_ROLES` cannot change the answer this function gives any existing
 * session: `session.role !== role` compares two values and knows nothing
 * about how many exist. Every owner-only surface in the product
 * (settings/*, price book, crews, conditions, export, import apply, the AI
 * rollup) is guarded this way, so the new role arrives with none of them and
 * `sales` keeps exactly what it had. Enumerated from the code, guard by
 * guard, in src/lib/auth.roles.test.ts.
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
 * Which roles see the whole company's work rather than only their own
 * (data-model.md section 8's capability table).
 *
 * `owner_office` always has. `estimator` joins it because an estimator's job
 * IS the company's pricing: they price the estimate a rep started, which an
 * assignment-scoped role cannot see at all. That is the table's explicit
 * contrast — estimator is a tick where `sales` reads "assigned only".
 *
 * `sales` is NOT here and its behaviour is unchanged in both directions
 * (FR-029h). A new member of this set widens only itself.
 *
 * ONE CONSEQUENCE, RECORDED RATHER THAN LEFT TO BE DISCOVERED: proposal
 * access in this codebase is DEFINED as access to the underlying estimate
 * (`requireProposalWithEstimate` -> `isAccessible`), so an estimator can also
 * open and approve/send a residential proposal for any estimate. The spec
 * restricts an estimator from exactly two things (FR-029g: submitting a bid,
 * and writing compliance documents) and is silent on the residential path.
 * This code does what the capability table says and does not invent a third
 * restriction; the consequence is written down here so it is a decision
 * rather than an accident.
 */
export function seesWholeCompany(role: Role): boolean {
  return role === "owner_office" || role === "estimator";
}

/**
 * Assignment-scoped visibility (FR-021), as a reusable where-clause
 * fragment:
 *
 * - `owner_office`/`estimator` -> `undefined` (no extra filter; drizzle's
 *   `.where(undefined)` and `and(undefined, ...)` both ignore it) — see
 *   `seesWholeCompany`;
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
  if (seesWholeCompany(session.role)) {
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
