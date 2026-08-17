/**
 * Migration runner CLI — applies src/db/migrations/* to DATABASE_URL.
 *
 *   pnpm db:migrate
 *
 * Used by the CI `migrations` job (secret-gated) and for local/production
 * databases. Tests apply the same migrations folder to in-process pglite
 * instead — see src/test/db.ts. Standalone script (run via tsx), so it reads
 * process.env directly rather than importing the server-only env module.
 */
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const migrationsFolder = fileURLToPath(new URL("./migrations", import.meta.url));

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("db:migrate: DATABASE_URL is not set — nothing to migrate against.");
  process.exit(1);
}

const client = postgres(databaseUrl, {
  max: 1,
  // Migrations must not run through a transaction-mode pooler; use the
  // direct (unpooled) connection string.
  prepare: false,
  // PRINTED, NOT DISCARDED (Group C review finding 3). This was
  // `onnotice: () => {}`, which threw away every message the server sent —
  // including a `RAISE NOTICE` that migration 0042 emitted specifically to
  // tell an operator which of their rows it had declined to fix. A
  // migration that reports nothing while leaving data unfixed looks
  // thorough and is not. Anything a migration deliberately says is worth an
  // operator seeing; the driver's own housekeeping notices are cheap noise
  // by comparison.
  //
  // This is defence in depth, not the contract: a `NOTICE` is still
  // ephemeral, so 0043 records what it skipped as `audit_log` rows instead.
  onnotice: (notice) => {
    console.warn(`db:migrate: ${notice.severity ?? "NOTICE"}: ${notice.message}`);
  },
});

try {
  await migrate(drizzle(client), { migrationsFolder });
  console.log("db:migrate: migrations applied.");
} finally {
  await client.end();
}
