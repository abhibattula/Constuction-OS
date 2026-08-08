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
    include: ["src/**/*.test.{ts,tsx}"],
    passWithNoTests: false,
  },
});
