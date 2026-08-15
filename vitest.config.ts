import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // The real `server-only` package throws unconditionally outside
      // Next's `react-server` webpack condition. Alias it to an empty stub
      // so server-only modules (e.g. src/lib/env.ts) can `import
      // "server-only"` for real and still be unit-tested here.
      "server-only": fileURLToPath(new URL("./src/test/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    globals: false,
    // evals/runner.test.ts is a thin wrapper around the eval harness's
    // deterministic mode (T027, group-F-brief.md binding decision 4) —
    // included alongside src/**/*.test.ts so the golden set can't rot
    // silently between the (ANTHROPIC_API_KEY-gated) CI evals job's runs.
    include: ["src/**/*.test.{ts,tsx}", "evals/**/*.test.{ts,tsx}"],
    passWithNoTests: false,
    // Vitest's 5s/10s defaults are wrong for this suite and produce false
    // failures that teach people to ignore a red run. Two reasons, both
    // compile/boot cost rather than anything slow at runtime:
    //   1. Most DB tests boot their own pglite instance per worker.
    //   2. A cold worker transforms the module graph on first dynamic
    //      import — src/db/tenancy.test.ts's sealed-API check is three
    //      lines of assertion behind an `await import("./index")` and still
    //      takes ~4.5s solo, i.e. it fails the 5s default under any load.
    // Raised enough to absorb that, low enough that a genuine hang still
    // fails the run rather than stalling CI.
    testTimeout: 20_000,
    hookTimeout: 120_000,
  },
});
