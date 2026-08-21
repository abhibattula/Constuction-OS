/**
 * G2 review, M2 — the registration net. Deleting either of T076's two
 * registrations from this route survived the entire suite (review mutations
 * RV01/RV02, 231/231 green), and the failure it leaves behind is silent by
 * construction: the action enqueues, the event has no consumer, the attempt
 * row sits at "believed sent" forever, and FR-028's "marked missed
 * automatically, without waiting for a person to notice" never runs for
 * anyone. The report's own T076 paragraph is the evidence a net is needed —
 * its first attempt at this exact edit failed SILENTLY and was caught by a
 * hand re-grep before commit, and a hand re-grep is not a net.
 *
 * DERIVED, NOT LISTED, in the idiom this codebase already uses everywhere
 * (rls-coverage, the FR-029a walk, the export coverage invariant): the
 * expected set is every Inngest function EXPORTED anywhere under
 * `src/jobs/**` — found by a recursive glob, so the NEXT job someone writes
 * and forgets to register is caught too, not just the two this finding was
 * about — and the registered set is what the route ACTUALLY passes to
 * `serve()`, captured through the mock and compared by object identity, not
 * by name. (`src/jobs/notify-sales.ts` is deliberately not here: it exports
 * plain direct-call functions, not `inngest.createFunction` values, per
 * group L's binding decision 6 — which is exactly why the derivation keys on
 * what a value IS rather than on a list of files.)
 */
import { isInngestFunction } from "inngest";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const served: unknown[] = [];
  return {
    served,
    serve: vi.fn((options: unknown) => {
      served.push(options);
      return { GET: () => {}, POST: () => {}, PUT: () => {} };
    }),
  };
});

vi.mock("inngest/next", () => ({ serve: h.serve }));

await import("./route");
const { inngest } = await import("@/jobs/client");

/**
 * Vite's glob, declared the way src/modules/bidding/no-proposal-affordance
 * .test.ts declares it (vite's client types are not resolvable here); the
 * call site must stay syntactically `import.meta.glob(...)` for the
 * transform to rewrite it.
 */
declare global {
  interface ImportMeta {
    glob(pattern: string): Record<string, () => Promise<Record<string, unknown>>>;
  }
}

/** Every module under src/jobs, RECURSIVELY — a job moved into a subdirectory tomorrow is still inspected tomorrow. */
const JOB_NAMESPACES = import.meta.glob("../../../jobs/**/*.ts");

interface ExportedJob {
  file: string;
  name: string;
  fn: unknown;
}

async function exportedJobs(): Promise<ExportedJob[]> {
  const jobs: ExportedJob[] = [];
  for (const [key, load] of Object.entries(JOB_NAMESPACES)) {
    // Filtered BEFORE the loader runs — importing a test file here would
    // register its tests inside this one.
    if (/\.test\.tsx?$/.test(key)) continue;
    const namespace = await load();
    for (const [name, value] of Object.entries(namespace)) {
      if (isInngestFunction(value)) jobs.push({ file: key.replace(/^(\.\.\/)+/, "src/"), name, fn: value });
    }
  }
  return jobs;
}

describe("the Inngest route serves every job the jobs directory exports", () => {
  it("registers each exported Inngest function exactly once, and nothing else — by identity, derived from src/jobs/**", async () => {
    expect(h.serve).toHaveBeenCalledTimes(1);
    const options = h.served[0] as { client: unknown; functions: unknown[] };

    // The route serves through THE shared client, not a second instance.
    expect(options.client).toBe(inngest);

    const expected = await exportedJobs();

    // Non-vacuity, both ways: the derivation found the two jobs this
    // finding was about (a glob that silently stopped matching would be a
    // second net blind in the same place — the L2 lesson), and the route
    // registered a non-empty list.
    const names = expected.map((job) => job.name);
    expect(names).toContain("bidPackageDeliver");
    expect(names).toContain("bidPackageDeadlinePassed");
    expect(options.functions.length).toBeGreaterThan(0);

    const registered = new Set(options.functions);
    const missing = expected.filter((job) => !registered.has(job.fn)).map((job) => `${job.file}:${job.name}`);
    expect(
      missing,
      "every Inngest function exported under src/jobs/** must be registered in src/app/api/inngest/route.ts — an unregistered job is an event with no consumer, and it fails silently",
    ).toEqual([]);

    // ...and the reverse: nothing is served that the jobs directory does
    // not export (a stale or duplicate registration is a lie about what
    // runs), and nothing is served twice.
    expect(options.functions).toHaveLength(expected.length);
    expect(registered.size).toBe(options.functions.length);
  });
});
