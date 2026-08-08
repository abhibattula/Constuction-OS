/**
 * Test database helper: real Postgres, in-process, zero env vars.
 *
 * Boots an @electric-sql/pglite instance (actual Postgres compiled to WASM
 * — not a mock) and applies the very same migration folder production uses
 * (src/db/migrations, via `pnpm db:migrate`). That includes creating the
 * non-privileged `app_user` role and all RLS policies, so tests exercise
 * the real isolation mechanism, not a simulation of it.
 *
 * pglite connects as the `postgres` superuser (the table owner here, like
 * the Neon owner in the default production topology). RLS therefore does
 * NOT apply to bare queries on `db` — exactly as documented in
 * src/db/tenancy.ts — and DOES apply inside `withCompany(...)`, which drops
 * to the `app_user` role via SET LOCAL ROLE.
 */
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";

const migrationsFolder = fileURLToPath(new URL("../db/migrations", import.meta.url));

export interface TestDb {
  db: PgliteDatabase<typeof schema>;
  client: PGlite;
  close: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  return { db, client, close: () => client.close() };
}
