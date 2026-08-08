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
  },
});
