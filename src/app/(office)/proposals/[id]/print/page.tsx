import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { presignMediaUrl } from "@/integrations/r2";
import { renderProposalDocument, type ProposalDocument } from "@/modules/proposal/render";
import { money } from "@/app/_ui/format";

interface PrintPageProps {
  params: Promise<{ id: string }>;
}

/**
 * Proposal print view (T042 binding decision 2: "an HTML print view route
 * ... PDF generation is NOT in scope this slice — print stylesheet
 * suffices"). Office-authenticated (unlike the homeowner share page), so it
 * reuses `renderProposalDocument`'s access-checked path rather than a
 * token. `print:` utility classes hide chrome the browser's own "Print" /
 * "Save as PDF" affordance doesn't need — no PDF library involved.
 *
 * Polish audit I18: the print view had the same missing-`<h1>` defect as the
 * share page — the first heading in DOM order was an option `<h2>`, so the
 * document had no top-level title at all. It is now a real heading naming
 * whose proposal this is, with the logo inside it as decoration.
 *
 * This is the ticket's natural output: `@media print` in globals.css swaps the
 * palette to true black on white, which is what a counter ticket is anyway.
 */
export default async function ProposalPrintPage({ params }: PrintPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: proposalId } = await params;

  if (!hasIntegration("database")) {
    notFound();
  }

  const rendered = await renderProposalDocument(session, proposalId);
  if (!rendered) {
    notFound();
  }
  // Private bucket (review finding 1): presign the logo key at render time.
  // Fix round 2 (review N6): as a display COPY, never written back over the
  // rendered document — a presigned URL carries a timestamp + signature, and
  // this document shape is what `contract.pending_document_hash` hashes.
  const document: ProposalDocument = {
    ...rendered,
    company: { ...rendered.company, logoUrl: await presignMediaUrl(rendered.company.companyId, rendered.company.logoUrl) },
  };

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6 bg-ground p-8 text-ink print:p-0">
      <header className="ticket-head flex items-end justify-between gap-4 pb-4">
        <h1 className="flex min-w-0 flex-col gap-1">
          {document.company.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo
            <img src={document.company.logoUrl} alt="" className="h-12 w-auto object-contain" />
          ) : null}
          <span className="t-display text-2xl">{document.company.name}</span>
          <span className="t-label font-normal text-ink-soft">Roofing proposal</span>
        </h1>
        <div className="t-data shrink-0 text-right text-xs text-ink-soft">
          <p>V{document.version}</p>
          <p className="uppercase">{document.status.replace("_", " ")}</p>
          {document.expiresAt && <p>Expires {new Date(document.expiresAt).toLocaleDateString()}</p>}
        </div>
      </header>

      <section aria-labelledby="print-options" className="flex flex-col gap-4">
        <h2 id="print-options" className="t-label border-b border-ink pb-1">
          Options
        </h2>
        {document.options.map((option) => (
          <article key={option.id} className="border border-edge">
            <div className="flex items-baseline justify-between gap-3 border-b border-rule bg-ground-sunk px-3 py-2">
              <h3 className="t-display text-lg">
                {option.tier} · {option.title}
              </h3>
              <span className="t-data text-lg font-bold">{money(option.totalPriceCents)}</span>
            </div>
            <div className="px-3 py-2">
              {option.description && <p className="mb-2 text-sm text-ink-soft">{option.description}</p>}
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Included in the {option.tier} option</caption>
                <tbody className="ruled">
                  {option.includedLines.map((line) => (
                    <tr key={line.id}>
                      <td className="py-1">{line.description}</td>
                      <td className="t-data py-1 text-right text-ink-soft">
                        {line.quantity} {line.unit}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {option.upgradeLines.length > 0 && (
                <div className="mt-2 border-t border-rule pt-2 text-sm text-ink-soft">
                  <p className="t-label">Available upgrades</p>
                  {option.upgradeLines.map((line) => (
                    <p key={line.id} className="t-data text-xs">
                      {line.description} ({line.quantity} {line.unit})
                    </p>
                  ))}
                </div>
              )}
            </div>
          </article>
        ))}
      </section>

      <section aria-labelledby="print-schedule">
        <h2 id="print-schedule" className="t-label border-b border-ink pb-1">
          Payment schedule
        </h2>
        {Array.isArray(document.paymentSchedule) && (
          <ul className="ruled mt-1 text-sm">
            {document.paymentSchedule.map((row, i) => {
              const r = row as { label?: string; percentBps?: number; amountCents?: number };
              return (
                <li key={i} className="flex justify-between py-1">
                  <span>{r.label}</span>
                  <span className="t-data font-bold">
                    {r.percentBps != null ? `${(r.percentBps / 100).toFixed(1)}%` : r.amountCents != null ? money(r.amountCents) : "—"}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="print-terms">
        <h2 id="print-terms" className="t-label border-b border-ink pb-1">
          Terms
        </h2>
        <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-ink-soft">{document.termsSnapshot}</p>
      </section>
    </div>
  );
}
