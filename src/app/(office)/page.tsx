import { eq } from "drizzle-orm";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";

/**
 * Dashboard placeholder (T020): welcome + the company name from the
 * session, plus an empty state — the real "what needs attention" surface
 * (overdue leads, stuck proposals, failed payments, ...) arrives in a later
 * slice once those domains exist. `requireSession()` here is redundant with
 * the (office) layout's own guard, but keeps this page self-contained and
 * independently correct — EXCEPT the layout and page are separate Server
 * Components that Next can render/prerender independently, so an
 * unauthenticated throw here must not propagate uncaught: it must not race
 * ahead of the layout's own `redirect("/sign-in")` and fail the build (seen
 * during `next build`'s static generation with zero env vars). The layout
 * is the actual auth boundary; this catch just makes the page a no-op
 * (`null`) when there's no session, trusting the layout to redirect.
 */
export default async function DashboardPage() {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const companyName = hasIntegration("database")
    ? await withCompany(session.companyId, async (tx) => {
        const [row] = await tx
          .select({ name: company.name })
          .from(company)
          .where(eq(company.id, session.companyId))
          .limit(1);
        return row?.name ?? null;
      })
    : null;

  return (
    <div className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Welcome{companyName ? `, ${companyName}` : ""}</h1>
      </header>
      <section
        aria-label="What needs attention"
        className="rounded-default border border-muted p-6 text-sm text-foreground/70"
      >
        <p>What needs attention arrives in a later slice.</p>
      </section>
    </div>
  );
}
