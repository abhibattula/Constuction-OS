// Test-only stub for the `server-only` package.
//
// The real `server-only` package's default export condition throws
// unconditionally (it only resolves to a safe no-op under Next.js's
// `react-server` webpack resolution condition), so it can't be imported
// directly under plain Vitest/Node. vitest.config.ts aliases the
// `server-only` specifier to this empty module so that server-only source
// files (e.g. src/lib/env.ts) can `import "server-only"` for real,
// build-time, tooling-level enforcement in Next while still being
// unit-testable here.
export {};
