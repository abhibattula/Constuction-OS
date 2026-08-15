import { pgRole } from "drizzle-orm/pg-core";

/**
 * The non-privileged Postgres role every tenant-scoped query runs as.
 *
 * - Created in migration `0000_app-role.sql` (NOLOGIN, NOBYPASSRLS — and it
 *   never owns tables, so non-forced RLS still applies to it).
 * - Granted plain DML on application tables in `0002_app-role-grants.sql`;
 *   row-level security policies (see `tenant.ts`) are what enforce tenant
 *   isolation, not GRANTs.
 * - `src/db/tenancy.ts#withCompany` switches to this role with
 *   `SET LOCAL ROLE app_user` inside every tenant transaction, so tenant
 *   queries NEVER execute with table-owner privileges (table owners bypass
 *   non-forced RLS).
 *
 * Marked `.existing()` so drizzle-kit does not try to manage it — creation
 * lives in the hand-written migration above, which also grants membership to
 * the migration-running user so `SET ROLE app_user` works from the
 * application's connection.
 *
 * NOTE: the ROLE `app_user` and the TABLE `app_user` (see `user.ts`) share a
 * name but live in different Postgres namespaces; both names come verbatim
 * from the spec.
 */
export const appUserRole = pgRole("app_user").existing();
