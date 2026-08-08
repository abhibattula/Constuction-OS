// SERVER-ONLY MODULE: reads INNGEST_EVENT_KEY (a secret) via src/lib/env.ts.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { Inngest } from "inngest";
import { env } from "@/lib/env";

/**
 * The single Inngest client for the app (id `"construction-os"`, per the
 * brief). Every background function (src/jobs/*.ts), the serve route
 * (src/app/api/inngest/route.ts), and every producer (webhook routes,
 * server actions, future Inngest functions) sends/serves through this
 * instance.
 *
 * `eventKey`/`signingKey` are left undefined with zero env vars — the SDK
 * reads `INNGEST_EVENT_KEY`/`INNGEST_SIGNING_KEY` from the environment
 * itself when omitted, but this app never reads `process.env` directly
 * outside src/lib/env.ts, so the values are threaded through explicitly.
 * Both are unnecessary against the local Inngest Dev Server, which neither
 * requires a key to accept events nor verifies request signatures.
 */
export const inngest = new Inngest({
  id: "construction-os",
  eventKey: env.INNGEST_EVENT_KEY,
  signingKey: env.INNGEST_SIGNING_KEY,
});
