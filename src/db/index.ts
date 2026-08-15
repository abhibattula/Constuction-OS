/**
 * Public database API.
 *
 * Tenant data is reachable ONLY through the two wrappers re-exported here:
 *
 *   - `withCompany(companyId, fn)` — tenant-scoped, RLS enforced as the
 *     non-privileged `app_user` role. The default for ALL application
 *     queries.
 *   - `withoutTenant(fn)` — the single explicit, greppable privileged path
 *     (system jobs, auth bootstrap, cross-tenant work). Audit its call
 *     sites with: grep -rn "withoutTenant" src/
 *
 * The raw client lives in src/db/client.ts, which is module-INTERNAL and
 * lint-guarded (no-restricted-imports in eslint.config.mjs) — so a
 * forgotten wrapper is an unresolvable import / lint failure, not a silent
 * cross-tenant leak. src/db/tenancy.test.ts pins this surface: this module
 * must never grow a raw-handle export.
 */
export { withCompany, withoutTenant } from "./tenancy";
export type { Database, DatabaseTransaction, DbSchema } from "./client";
