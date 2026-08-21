import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { BidDomainError } from "@/modules/bidding";
import { formatBidDeadline } from "@/modules/bidding/document-html";
import { renderBidDocument, type BidDocument } from "@/modules/bidding/render";
import { money } from "@/app/_ui/format";
import { Notice } from "@/app/_ui/ticket";

interface BidPrintPageProps {
  params: Promise<{ id: string }>;
}

/**
 * Print-ready bid document view (T072) — the office-side rendering of
 * T069's document, section for section in contracts/api.md section 3's
 * order, driven off the SAME assembled object the download and the email
 * carry. The hash pins the CONTENT — the three cannot carry different
 * figures — and the deadline is printed through the same
 * `formatBidDeadline` the artifact uses, so the one field a renderer could
 * still read differently reads the same everywhere. (An earlier version of
 * this sentence claimed the shared object alone meant the three "can never
 * say different things"; it said more than the object guarantees — this
 * page and the artifact rendered the same `dueAt` as two different clock
 * times. G2 review, M1.) `@media print` in
 * globals.css swaps the palette to true black on white, and the browser's
 * own "Print / Save as PDF" is the output path (the same decision the
 * proposal print view records).
 *
 * FR-029a, on the surface where it is most tempting to break: no share
 * link, no e-signature request, no payment affordance. The signature block
 * at the foot is the SUBCONTRACTOR's own ruled blanks, filled in ink.
 */
export default async function BidPrintPage({ params }: BidPrintPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: bidPackageId } = await params;

  if (!hasIntegration("database")) {
    notFound();
  }

  let document: BidDocument;
  try {
    ({ document } = await renderBidDocument(session, bidPackageId));
  } catch (caught) {
    if (caught instanceof BidDomainError) {
      if (caught.code === "not_ready") {
        return (
          <div className="mx-auto max-w-2xl p-8">
            <Notice tone="pencil" heading="Nothing to print yet" role="status">
              {caught.message}
            </Notice>
          </div>
        );
      }
      notFound();
    }
    throw caught;
  }

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6 bg-ground p-8 text-ink print:p-0">
      {/* 1. Letterhead */}
      <header className="ticket-head flex items-end justify-between gap-4 pb-4">
        <h1 className="flex min-w-0 flex-col gap-1">
          <span className="t-display text-2xl">{document.letterhead.companyName}</span>
          <span className="t-label font-normal text-ink-soft">Subcontractor bid</span>
        </h1>
        <div className="t-data shrink-0 text-right text-xs text-ink-soft">
          <p>Bids due {formatBidDeadline(document.identification.dueAt)}</p>
        </div>
      </header>

      {/* 2. Project and GC identification */}
      <section aria-labelledby="bid-project">
        <h2 id="bid-project" className="t-label border-b border-ink pb-1">
          Project
        </h2>
        <dl className="mt-1 text-sm">
          <div className="flex justify-between gap-4 py-1">
            <dt className="t-label text-ink-soft">Project</dt>
            <dd className="t-data">{document.identification.projectName}</dd>
          </div>
          <div className="flex justify-between gap-4 py-1">
            <dt className="t-label text-ink-soft">General contractor</dt>
            <dd className="t-data">{document.identification.generalContractorName}</dd>
          </div>
          {document.identification.officialUrl && (
            <div className="flex justify-between gap-4 py-1">
              <dt className="t-label text-ink-soft">Solicitation</dt>
              <dd className="t-data break-all">{document.identification.officialUrl}</dd>
            </div>
          )}
        </dl>
      </section>

      {/* 3. Base bid */}
      <section aria-labelledby="bid-base">
        <h2 id="bid-base" className="t-label border-b border-ink pb-1">
          Base bid
        </h2>
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Base bid line items</caption>
          <tbody className="ruled">
            {document.baseBid.lines.map((line, index) => (
              <tr key={index}>
                <td className="py-1">
                  {line.description}
                  {line.lineType === "allowance" && <span className="t-label ml-2 text-xs text-ink-soft">allowance</span>}
                  {line.lineType === "note" && <span className="t-label ml-2 text-xs text-ink-soft">note</span>}
                </td>
                <td className="t-data py-1 text-right text-ink-soft">
                  {line.quantity} {line.unit}
                </td>
                <td className="t-data py-1 text-right">{line.priceCents === null ? "—" : money(line.priceCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="mt-2 text-sm">
          <div className="flex justify-between gap-4 py-0.5">
            <dt className="t-label text-ink-soft">Subtotal</dt>
            <dd className="t-data">{money(document.baseBid.subtotalCents)}</dd>
          </div>
          <div className="flex justify-between gap-4 py-0.5">
            <dt className="t-label text-ink-soft">Tax</dt>
            <dd className="t-data">{money(document.baseBid.taxCents)}</dd>
          </div>
          <div className="flex justify-between gap-4 border-t-[3px] border-double border-ink py-1">
            <dt className="t-label">Base bid total</dt>
            <dd className="t-data text-lg font-bold">{money(document.baseBid.totalCents)}</dd>
          </div>
        </dl>
      </section>

      {/* 4. Alternates */}
      <section aria-labelledby="bid-alternates">
        <h2 id="bid-alternates" className="t-label border-b border-ink pb-1">
          Alternates
        </h2>
        {document.alternates.length === 0 ? (
          <p className="mt-1 text-sm text-ink-soft">No alternates are offered.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Priced alternates, as adds or deducts</caption>
            <tbody className="ruled">
              {document.alternates.map((line, index) => (
                <tr key={index}>
                  <td className="py-1">{line.description}</td>
                  <td className="t-data py-1 text-right text-ink-soft">
                    {line.quantity} {line.unit}
                  </td>
                  <td className="t-label py-1 text-right">{line.direction === "add" ? "ADD" : "DEDUCT"}</td>
                  <td className="t-data py-1 text-right">{money(line.priceCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* 4a. Optional items — see render.ts on why this section exists */}
      {document.optionalItems.length > 0 && (
        <section aria-labelledby="bid-optional">
          <h2 id="bid-optional" className="t-label border-b border-ink pb-1">
            Optional items
          </h2>
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Optional items the general contractor may elect</caption>
            <tbody className="ruled">
              {document.optionalItems.map((line, index) => (
                <tr key={index}>
                  <td className="py-1">{line.description}</td>
                  <td className="t-data py-1 text-right text-ink-soft">
                    {line.quantity} {line.unit}
                  </td>
                  <td className="t-data py-1 text-right">{line.priceCents === null ? "—" : money(line.priceCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {/* 5. Unit-price schedule */}
      <section aria-labelledby="bid-unit-prices">
        <h2 id="bid-unit-prices" className="t-label border-b border-ink pb-1">
          Unit-price schedule
        </h2>
        {document.unitPriceSchedule.lines.length === 0 ? (
          <p className="mt-1 text-sm text-ink-soft">No unit-price work is quoted.</p>
        ) : (
          <>
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Unit-price schedule</caption>
              <thead>
                <tr>
                  <th scope="col" className="t-label py-1 text-left text-xs">Work</th>
                  <th scope="col" className="t-label py-1 text-right text-xs">Rate</th>
                  <th scope="col" className="t-label py-1 text-right text-xs">Est. qty</th>
                  <th scope="col" className="t-label py-1 text-right text-xs">Extended</th>
                </tr>
              </thead>
              <tbody className="ruled">
                {document.unitPriceSchedule.lines.map((line, index) => (
                  <tr key={index}>
                    <td className="py-1">{line.description}</td>
                    <td className="t-data py-1 text-right">
                      {line.rateCents === null ? "—" : `${money(line.rateCents)} / ${line.unit}`}
                    </td>
                    <td className="t-data py-1 text-right">{line.assumedQuantity}</td>
                    <td className="t-data py-1 text-right">{money(line.extendedCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-1 max-w-[68ch] text-xs text-ink-soft">{document.unitPriceSchedule.billsAtActual}</p>
          </>
        )}
      </section>

      {/* 6. Allowances with caps */}
      <section aria-labelledby="bid-allowances">
        <h2 id="bid-allowances" className="t-label border-b border-ink pb-1">
          Allowances
        </h2>
        {document.allowances.length === 0 ? (
          <p className="mt-1 text-sm text-ink-soft">No allowances are carried.</p>
        ) : (
          <>
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Allowances and their caps</caption>
              <tbody className="ruled">
                {document.allowances.map((line, index) => (
                  <tr key={index}>
                    <td className="py-1">{line.description}</td>
                    <td className="t-data py-1 text-right">capped at {money(line.capCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-1 text-xs text-ink-soft">Each allowance is carried in the base bid at the cap shown.</p>
          </>
        )}
      </section>

      {/* 7. Scope statement */}
      <section aria-labelledby="bid-scope">
        <h2 id="bid-scope" className="t-label border-b border-ink pb-1">
          Scope of work
        </h2>
        {(
          [
            ["Inclusions", document.scope.inclusions],
            ["Exclusions", document.scope.exclusions],
            ["Clarifications", document.scope.clarifications],
            ["Assumptions", document.scope.assumptions],
          ] as const
        ).map(([label, items]) => (
          <div key={label} className="mt-2">
            <h3 className="t-label text-xs text-ink-soft">{label}</h3>
            {items.length === 0 ? (
              <p className="text-sm text-ink-soft">None stated.</p>
            ) : (
              <ol className="ruled text-sm">
                {items.map((body, index) => (
                  <li key={index} className="py-1">
                    {index + 1}. {body}
                  </li>
                ))}
              </ol>
            )}
          </div>
        ))}
      </section>

      {/* 8. Addenda acknowledged by number */}
      <section aria-labelledby="bid-addenda">
        <h2 id="bid-addenda" className="t-label border-b border-ink pb-1">
          Addenda acknowledged
        </h2>
        {document.addendaAcknowledged.length === 0 ? (
          <p className="mt-1 text-sm text-ink-soft">No addenda have been issued against this invitation.</p>
        ) : (
          <ul className="ruled mt-1 text-sm">
            {document.addendaAcknowledged.map((addendum) => (
              <li key={addendum.number} className="py-1">
                Addendum {addendum.number}
                {addendum.issuedOn ? `, issued ${addendum.issuedOn}` : ""} — acknowledged and included in this
                bid.
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 9. Validity period — a blank filled in ink, never an invented term */}
      <section aria-labelledby="bid-validity">
        <h2 id="bid-validity" className="t-label border-b border-ink pb-1">
          Validity
        </h2>
        <p className="mt-1 text-sm">
          This bid is valid for <span className="unfilled t-data px-4">&nbsp;&nbsp;&nbsp;&nbsp;</span> days from
          the bid date.
        </p>
      </section>

      {/* 10. Signature block for the subcontractor */}
      <section aria-labelledby="bid-signature">
        <h2 id="bid-signature" className="t-label border-b border-ink pb-1">
          Signature
        </h2>
        <p className="mt-1 text-sm">Submitted by {document.execution.subcontractorName}:</p>
        <div className="mt-6 grid grid-cols-[3fr_2fr] gap-8">
          <div>
            <div className="h-7 border-b border-ink" />
            <p className="t-label mt-1 text-xs text-ink-soft">Authorized signature</p>
          </div>
          <div>
            <div className="h-7 border-b border-ink" />
            <p className="t-label mt-1 text-xs text-ink-soft">Date</p>
          </div>
        </div>
      </section>
    </div>
  );
}
