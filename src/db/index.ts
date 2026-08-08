// SERVER-ONLY MODULE: constructs the database client from DATABASE_URL (a
// secret) and must never be imported from client-bundled code. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub — see
// vitest.config.ts.
import "server-only";

import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "@/lib/env";
import * as schema from "./schema";

export type DbSchema = typeof schema;

/**
 * Driver-agnostic database handle. Production uses postgres-js (see
 * `getDb`); tests use the drizzle pglite driver (src/test/db.ts). Both
 * satisfy this type, so everything downstream (tenancy helpers, modules)
 * stays driver-independent.
 */
export type Database = PgDatabase<PgQueryResultHKT, DbSchema>;

/** Transaction handle passed to `withCompany`/`withoutTenant` callbacks. */
export type DatabaseTransaction = PgTransaction<
  PgQueryResultHKT,
  DbSchema,
  ExtractTablesWithRelations<DbSchema>
>;

let db: PostgresJsDatabase<DbSchema> | null = null;

/**
 * Lazily construct (and memoize) the postgres-js drizzle client.
 *
 * Lazy so the app can build and boot with ZERO env vars — the database
 * integration flags itself off when DATABASE_URL is absent
 * (`hasIntegration("database")`); calling `getDb()` in that state throws.
 * Callers on request paths should gate on `hasIntegration("database")`.
 */
export function getDb(): Database {
  if (!db) {
    if (!env.DATABASE_URL) {
      throw new Error(
        "getDb(): DATABASE_URL is not set. The database integration is disabled — " +
          'gate call sites with hasIntegration("database").',
      );
    }
    const client = postgres(env.DATABASE_URL, {
      // Neon's pooled connection string (PgBouncer, transaction mode) does
      // not support prepared statements.
      prepare: false,
    });
    db = drizzle(client, { schema });
  }
  return db;
}
