// SERVER-ONLY MODULE (via src/db/index.ts): per-request tenancy context.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { sql } from "drizzle-orm";
import { getDb, type Database, type DatabaseTransaction } from "./client";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run `fn` inside a transaction scoped to a single tenant, with row-level
 * security ENFORCED. Two `SET LOCAL`s (both auto-revert at transaction end)
 * make that true:
 *
 *   1. `set_config('app.company_id', companyId, true)` — the tenant id the
 *      RLS policies compare against (see src/db/schema/tenant.ts). Passed as
 *      a bound parameter, never interpolated.
 *   2. `SET LOCAL ROLE app_user` — switches to the non-privileged role the
 *      policies target. Postgres table owners bypass non-forced RLS, so
 *      without this step a connection made as the DB owner would see every
 *      tenant's rows. With it, RLS applies no matter which user the
 *      connection was made as.
 *
 * TOPOLOGY (constitution posture — non-owner by default): tenant work is
 * ALWAYS non-owner. This helper drops to `app_user` unconditionally, and
 * the raw client (src/db/client.ts) is module-internal and lint-guarded,
 * so the public API (`@/db`) offers NO owner-privileged query path — a
 * forgotten wrapper is an import/lint error, not a silent cross-tenant
 * read. The connection's own role — owner or not — is exercised only by:
 *   - `withoutTenant` below: the single explicit, greppable privileged
 *     path (`grep -rn "withoutTenant" src/` audits every call site), and
 *   - the out-of-app migration/provisioning scripts (src/db/migrate.ts,
 *     scripts/provision-company.ts), which build their own clients and can
 *     be pointed at a separate privileged DATABASE_URL.
 * The app's own DATABASE_URL may therefore be a lesser, non-owner role;
 * everything tenant-scoped still works identically. `SET ROLE app_user`
 * requires membership in `app_user`; migration 0000_app-role.sql grants
 * that membership to the migration-running user, and it is a no-op when
 * the connection user IS app_user.
 *
 * All tenant reads/writes MUST go through this helper. The only sanctioned
 * exception is `withoutTenant` below.
 *
 * @param companyId - tenant UUID (validated; also bound, not interpolated)
 * @param fn - receives the scoped transaction handle
 * @param db - injectable for tests (pglite); defaults to the app database
 */
export async function withCompany<T>(
  companyId: string,
  fn: (tx: DatabaseTransaction) => Promise<T>,
  db: Database = getDb(),
): Promise<T> {
  if (!UUID_RE.test(companyId)) {
    throw new Error(`withCompany: companyId must be a UUID, got ${JSON.stringify(companyId)}`);
  }
  return db.transaction(async (tx) => {
    // Bound parameter — safe. `true` = is_local: reverts at transaction end.
    await tx.execute(sql`select set_config('app.company_id', ${companyId}, true)`);
    // Role names cannot be bound parameters; this is a constant, not input.
    await tx.execute(sql`set local role app_user`);
    return fn(tx);
  });
}

/**
 * ESCAPE HATCH — the ONE privileged path through the public database API.
 * Runs `fn` in a transaction WITHOUT tenant scoping, as the connection's
 * own role. When that role owns the tables (owner-URL topology), RLS does
 * not apply and the callback sees EVERY tenant's rows. Keep it greppable:
 * every call site is auditable via `grep -rn "withoutTenant" src/`.
 *
 * Sanctioned uses only:
 *   - system/background jobs that genuinely span tenants,
 *   - login-time mapping (Clerk org -> company, before a tenant context
 *     exists — see src/lib/auth.ts),
 *   - provisioning (scripts/provision-company.ts has its own client, but
 *     runs in the same system context conceptually).
 *
 * Never call this on a request path with user-controlled input. Under a
 * non-owner app connection this fails closed (RLS shows it nothing
 * tenant-scoped, since no tenant context is set) — cross-tenant jobs in
 * that topology must run out-of-app with a privileged DATABASE_URL.
 */
export async function withoutTenant<T>(
  fn: (tx: DatabaseTransaction) => Promise<T>,
  db: Database = getDb(),
): Promise<T> {
  return db.transaction(async (tx) => fn(tx));
}
