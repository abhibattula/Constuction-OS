import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";
import eslintConfigPrettier from "eslint-config-prettier";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  eslintConfigPrettier,
  {
    // src/db/client.ts is INTERNAL: the raw handle it returns runs as the
    // connection's own role and bypasses tenant scoping (RLS) whenever that
    // role owns the tables. All tenant data access must go through
    // withCompany/withoutTenant from @/db. This rule makes a forgotten
    // wrapper a lint failure instead of a silent cross-tenant leak.
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/db/client", "@/db/client"],
              message:
                "INTERNAL: the raw DB client bypasses tenant scoping (RLS). " +
                "Use withCompany/withoutTenant from @/db instead.",
            },
          ],
        },
      ],
    },
  },
  {
    // The db module itself (and its tests) legitimately wires the client.
    files: ["src/db/**"],
    rules: {
      "no-restricted-imports": "off",
    },
  },
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "out/**",
      "build/**",
      "dist/**",
      "coverage/**",
      "next-env.d.ts",
    ],
  },
];

export default eslintConfig;
