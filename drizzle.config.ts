import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit config (CLI tooling only — never imported by app code, so it
 * reads process.env directly instead of src/lib/env.ts, which is
 * server-only and would throw under the drizzle-kit CLI).
 *
 * - `pnpm db:generate` diffs src/db/schema against the snapshots in
 *   src/db/migrations/meta and emits SQL migrations (no DB needed).
 * - Applying migrations goes through `pnpm db:migrate` (src/db/migrate.ts)
 *   against DATABASE_URL; tests apply the same folder to in-process pglite
 *   (src/test/db.ts).
 *
 * The `app_user` role is created by the hand-written migration
 * src/db/migrations/0000_app-role.sql and referenced as
 * `pgRole(...).existing()` in the schema, so drizzle-kit does not manage
 * roles here.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./src/db/migrations",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
  verbose: true,
  strict: true,
});
