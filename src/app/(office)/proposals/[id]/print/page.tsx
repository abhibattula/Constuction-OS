import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { presignMediaUrl } from "@/integrations/r2";
import { renderProposalDocument, type ProposalDocument } from "@/modules/proposal/render";

interface PrintPageProps {
  params: Promise<{ id: string }>;
}

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

/**
 * Proposal print view (T042 binding decision 2: "an HTML print view route
 * ... PDF generation is NOT in scope this slice — print stylesheet
 * suffices"). Office-authenticated (unlike the homeowner share page), so it
 * reuses `renderProposalDocument`'s access-checked path rather than a
 * token. `print:` utility classes hide chrome the browser's own "Print" /
 * "Save as PDF" affordance doesn't need — no PDF library involved.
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
    <div className="mx-auto flex max-w-2xl flex-col gap-6 bg-background p-8 text-foreground print:p-0">
      <header className="flex items-center justify-between gap-4 border-b border-muted pb-4">
        <div>
          {document.company.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo
            <img src={document.company.logoUrl} alt={document.company.name} className="h-12 w-auto object-contain" />
          ) : (
            <span className="text-xl font-semibold">{document.company.name}</span>
          )}
        </div>
        <div className="text-right text-xs text-foreground/60">
          <p>Proposal v{document.version}</p>
          <p className="capitalize">{document.status.replace("_", " ")}</p>
          {document.expiresAt && <p>Expires {new Date(document.expiresAt).toLocaleDateString()}</p>}
        </div>
      </header>

      <section className="flex flex-col gap-4">
        {document.options.map((option) => (
          <article key={option.id} className="rounded-default border border-muted p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-medium capitalize">
                {option.tier} &middot; {option.title}
              </h2>
              <span className="text-lg font-semibold">{formatCents(option.totalPriceCents)}</span>
            </div>
            {option.description && <p className="mt-1 text-sm text-foreground/70">{option.description}</p>}
            <table className="mt-2 w-full text-left text-sm">
              <tbody>
                {option.includedLines.map((line) => (
                  <tr key={line.id} className="border-t border-muted">
                    <td className="py-1">{line.description}</td>
                    <td className="py-1 text-right text-foreground/60">
                      {line.quantity} {line.unit}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {option.upgradeLines.length > 0 && (
              <div className="mt-2 border-t border-muted pt-2 text-sm text-foreground/60">
                <p className="text-xs font-medium uppercase">Available upgrades</p>
                {option.upgradeLines.map((line) => (
                  <p key={line.id}>
                    {line.description} ({line.quantity} {line.unit})
                  </p>
                ))}
              </div>
            )}
          </article>
        ))}
      </section>

      <section>
        <h2 className="text-sm font-medium">Payment schedule</h2>
        {Array.isArray(document.paymentSchedule) && (
          <ul className="mt-1 text-sm">
            {document.paymentSchedule.map((row, i) => {
              const r = row as { label?: string; percentBps?: number; amountCents?: number };
              return (
                <li key={i} className="flex justify-between border-t border-muted py-1">
                  <span>{r.label}</span>
                  <span>{r.percentBps != null ? `${(r.percentBps / 100).toFixed(1)}%` : r.amountCents != null ? formatCents(r.amountCents) : "—"}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-medium">Terms</h2>
        <p className="whitespace-pre-wrap text-xs text-foreground/70">{document.termsSnapshot}</p>
      </section>
    </div>
  );
}
