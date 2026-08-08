// SERVER-ONLY MODULE (via src/db/index.ts): per-request tenancy context.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { sql } from "drizzle-orm";
import { getDb, type Database, type DatabaseTransaction } from "./index";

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
 * PRODUCTION NOTE: the application must connect as a role that is NOT the
 * table owner for RLS to bite outside this helper too. Either connect
 * directly as a non-owner role, or (default topology) connect as the owner
 * and rely on this helper — which drops owner privileges for every
 * tenant-scoped statement. `SET ROLE app_user` requires membership in
 * `app_user`; migration 0000_app-role.sql grants that membership to the
 * migration-running user.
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
 * ESCAPE HATCH — runs `fn` in a transaction WITHOUT tenant scoping, as the
 * connection's own role. When that role owns the tables (the default
 * topology: owner connection + migrations run as owner), RLS does not apply
 * and the callback sees EVERY tenant's rows.
 *
 * Sanctioned uses only:
 *   - system/background jobs that genuinely span tenants,
 *   - login-time mapping (Clerk org -> company, before a tenant context
 *     exists — see src/lib/auth.ts),
 *   - provisioning (scripts/provision-company.ts).
 *
 * Never call this on a request path with user-controlled input. If the
 * connection role is non-owner and non-privileged, this sees nothing
 * tenant-scoped at all (fail closed) — cross-tenant jobs then need a
 * privileged DATABASE_URL.
 */
export async function withoutTenant<T>(
  fn: (tx: DatabaseTransaction) => Promise<T>,
  db: Database = getDb(),
): Promise<T> {
  return db.transaction(async (tx) => fn(tx));
}
