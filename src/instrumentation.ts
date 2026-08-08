/**
 * Next.js server-instrumentation entry point (stable in Next.js 15 — no
 * `experimental.instrumentationHook` flag needed). `register()` runs once
 * per server instance on boot, in both the Node.js and Edge runtimes; guard
 * to the Node.js runtime only since the Sentry/PostHog Node SDKs used by
 * src/lib/observability.ts aren't Edge-compatible.
 *
 * This is a belt-and-suspenders init, not the only one: `captureError()`
 * and `track()` in src/lib/observability.ts also lazily self-initialize on
 * first use (see `ensureInit()` there), so observability still works
 * correctly in contexts where this file never runs (standalone scripts,
 * background jobs). This hook exists so initialization also happens
 * deterministically at server startup rather than only on first call.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initObservability } = await import("./lib/observability");
    initObservability();
  }
}
