import { sql, type BuildExtraConfigColumns } from "drizzle-orm";
import {
  pgPolicy,
  pgTable,
  timestamp,
  uuid,
  type PgColumnBuilderBase,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import { company } from "./company";
import { appUserRole } from "./roles";

/**
 * MULTI-TENANCY PATTERN (constitution VII — binding for EVERY future tenant
 * table). Define tenant tables with `tenantTable(...)` below and they get,
 * automatically:
 *
 *   1. `company_id uuid not null references company(id)` plus
 *      `created_at`/`updated_at` timestamps;
 *   2. `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`;
 *   3. a `<table>_tenant_isolation` policy FOR ALL commands TO the
 *      non-privileged `app_user` role:
 *
 *        USING      (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
 *        WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
 *
 * `current_setting('app.company_id', true)` returns NULL when the setting
 * was never touched in the session, and `company_id = NULL` is never true —
 * so a session with no tenant context sees and writes NOTHING (fail
 * closed). The `nullif(..., '')` wrapper (a deliberate, documented addition
 * to the spec's verbatim expression) covers Postgres's other "unset" shape:
 * once a transaction-local `set_config(..., true)` has reverted, the custom
 * GUC reads back as '' rather than NULL, and a bare ''::uuid cast would
 * make every later unscoped query ERROR instead of returning zero rows —
 * same fail-closed outcome, but noisier. The setting is established
 * per-transaction by `src/db/tenancy.ts#withCompany`, which also switches
 * to the `app_user` role so the policy actually applies.
 *
 * WHY RLS ONLY BITES AS `app_user`: Postgres table owners (and superusers)
 * bypass non-forced RLS. Production must therefore never run tenant queries
 * as the table owner: either connect as a non-owner role directly, or rely
 * on `withCompany`'s `SET LOCAL ROLE app_user`, which drops owner privileges
 * for the duration of the transaction either way. The `app_user` role is
 * created NOLOGIN/NOBYPASSRLS in migration 0000 and owns nothing.
 */

/**
 * The canonical tenant-isolation predicate (spec pattern + the nullif
 * unset-GUC guard documented above).
 */
export const tenantIsolationExpr = sql`company_id = nullif(current_setting('app.company_id', true), '')::uuid`;

/**
 * Columns every tenant table carries. A function (not a shared object) so
 * each table gets fresh column builders.
 */
export function tenantColumns() {
  return {
    companyId: uuid("company_id")
      .notNull()
      .references(() => company.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  };
}

type TenantColumns = ReturnType<typeof tenantColumns>;

/**
 * Define a tenant table: `pgTable` plus the binding multi-tenancy pattern
 * documented above (tenant columns, RLS enabled, isolation policy).
 *
 * @example
 *   export const lead = tenantTable("lead", {
 *     id: uuid("id").primaryKey().defaultRandom(),
 *     ...
 *   });
 */
export function tenantTable<TName extends string, TColumns extends Record<string, PgColumnBuilderBase>>(
  name: TName,
  columns: TColumns,
  extraConfig?: (
    self: BuildExtraConfigColumns<TName, TColumns & TenantColumns, "pg">,
  ) => PgTableExtraConfigValue[],
) {
  return pgTable(
    name,
    { ...tenantColumns(), ...columns },
    (self) => [
      ...(extraConfig ? extraConfig(self) : []),
      pgPolicy(`${name}_tenant_isolation`, {
        as: "permissive",
        for: "all",
        to: appUserRole,
        using: tenantIsolationExpr,
        withCheck: tenantIsolationExpr,
      }),
    ],
  ).enableRLS();
}
