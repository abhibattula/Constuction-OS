import type { ReactNode } from "react";
import { Masthead, Notice, TicketBlock } from "@/app/_ui/ticket";

/**
 * The shell behind `/privacy-policy` and `/terms`.
 *
 * Both are linked from the SMS consent disclosure on every hosted lead form
 * (`src/lib/consent-copy.ts`), and until now neither route existed: a
 * homeowner who clicked either during consent capture got a Page Not Found. A
 * consent disclosure pointing at a dead link is worse for a carrier review
 * than one pointing at a placeholder, and worse for the homeowner, who was
 * being asked to agree to something and then shown nothing.
 *
 * So these pages exist, and they say exactly what they are. They do NOT
 * pretend to be a policy. Nothing here is drafted as if a lawyer wrote it,
 * because none did; the operating company has to put its own in place, and the
 * page says so in the first line rather than in a footnote. The corresponding
 * launch gate stays open — this makes the link resolve, it does not make the
 * policy real.
 *
 * `_legal` is an underscore-prefixed folder, so Next never routes it: this is
 * a shared component, not a page.
 *
 * VISUALLY it is the back of the ticket — the same stock, the same rules, and
 * a pencil notice where the printed terms have not been filled in yet. Pencil
 * is this world's word for "a blank still waiting on somebody," which is
 * precisely what this is.
 */
export function PolicyPlaceholder({
  title,
  documentName,
  children,
}: {
  title: string;
  /** How the missing document is named in the sentence that says it is missing. */
  documentName: string;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-ground-sunk px-3 py-6 text-ink sm:px-6 sm:py-10">
      <main className="mx-auto flex w-full max-w-xl flex-col gap-6 border border-edge bg-ground-raised px-5 py-6 sm:px-7 sm:py-8">
        <Masthead title={title} meta="NOT YET WRITTEN" />

        <Notice tone="pencil" heading="This page is a placeholder" role="status">
          There is no {documentName} here yet. The company that sent you the form or the proposal
          you were reading has to write its own and put it at this address before it starts using
          this software with the public. If you were sent here from a consent checkbox and you want
          to know what happens to your details before you agree to anything, ask that company
          directly — and take the absence of this page as a fair reason to ask.
        </Notice>

        <TicketBlock title="What this software does with a phone number" tone="stock">
          <div className="flex flex-col gap-3 text-sm text-ink-soft">{children}</div>
        </TicketBlock>

        <p className="t-data text-xs text-ink-soft">
          Operator: this page ships deliberately empty of legal text. Replace it with your own
          before launch — see <span className="text-ink">docs/ops/10dlc.md</span>.
        </p>
      </main>
    </div>
  );
}
