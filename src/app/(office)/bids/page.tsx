import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { BidDomainError, listBidPackages } from "@/modules/bidding";
import { formatBidDeadline } from "@/modules/bidding/document-html";
import { money, relativeTime, ticketNo } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { createBidPackageAction } from "./actions";

interface BidsPageProps {
  searchParams: Promise<{ error?: string }>;
}

/**
 * The bid packages list (T070): the company's commercial invitations,
 * soonest deadline first — because on this ledger the deadline IS the
 * priority. `sales` never reaches it: the domain refuses every bid read for
 * that role, and the page folds that refusal into the same `notFound()` an
 * unknown id gets.
 */
export default async function BidsPage({ searchParams }: BidsPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  let packages;
  try {
    packages = await listBidPackages(session);
  } catch (caught) {
    if (caught instanceof BidDomainError) {
      notFound();
    }
    throw caught;
  }

  const open = packages.filter((pkg) => ["invited", "bidding", "priced"].includes(pkg.status));

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title="Bids"
        meta={<span>{packages.length} package{packages.length === 1 ? "" : "s"}</span>}
        lede="Commercial invitations to bid: price the job, assemble the package, and get it in before the GC's clock runs out."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      <TicketFrame title="Bid packages" note={`${open.length} open`}>
        {packages.length === 0 ? (
          <Blanks lines={3}>No bid packages yet — record the first invitation below.</Blanks>
        ) : (
          <div className="overflow-x-auto" data-density="ledger">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead className="border-b border-ink bg-ground-sunk">
                <tr>
                  <th scope="col" className="t-label px-3 py-2">No.</th>
                  <th scope="col" className="t-label px-3 py-2">Project</th>
                  <th scope="col" className="t-label px-3 py-2">General contractor</th>
                  <th scope="col" className="t-label px-3 py-2">State</th>
                  <th scope="col" className="t-label px-3 py-2 text-right">Due</th>
                  <th scope="col" className="t-label px-3 py-2 text-right">Subcontract</th>
                </tr>
              </thead>
              <tbody>
                {packages.map((pkg) => (
                  <tr key={pkg.id} className="ruled-row border-b border-rule align-middle last:border-0">
                    <td className="t-data px-3 py-1.5 text-xs">
                      <Link href={`/bids/${pkg.id}`} className="t-link">
                        {ticketNo(pkg.id, "")}
                      </Link>
                    </td>
                    <th scope="row" className="px-3 py-1.5 text-left font-normal">
                      <Link href={`/bids/${pkg.id}`} className="t-link">
                        {pkg.projectName}
                      </Link>
                    </th>
                    <td className="px-3 py-1.5">{pkg.generalContractorName}</td>
                    <td className="px-3 py-1.5">
                      {["submitted", "awarded", "lost", "no_decision", "missed", "no_bid"].includes(pkg.status) ? (
                        <Stamp tone={pkg.status === "missed" || pkg.status === "lost" ? "red" : "ink"}>
                          {pkg.status.replace("_", " ")}
                        </Stamp>
                      ) : (
                        <Chip tone="pencil">{pkg.status}</Chip>
                      )}
                    </td>
                    <td className="t-data px-3 py-1.5 text-right text-xs">
                      <span className="flex flex-col items-end">
                        <span>{formatBidDeadline(pkg.dueAt)}</span>
                        {["invited", "bidding", "priced"].includes(pkg.status) && (
                          <span className="text-ink-soft">{relativeTime(pkg.dueAt)}</span>
                        )}
                      </span>
                    </td>
                    <td className="t-data px-3 py-1.5 text-right">
                      {pkg.subcontractValueCents != null ? money(pkg.subcontractValueCents) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </TicketFrame>

      <TicketBlock title="Record an invitation" tone="stock">
        <form action={createBidPackageAction} className="flex flex-wrap items-end gap-3">
          <Field label="General contractor" className="min-w-[14rem]">
            <input type="text" name="generalContractorName" required className="t-field" />
          </Field>
          <Field label="Project" className="min-w-[16rem] flex-1">
            <input type="text" name="projectName" required className="t-field" />
          </Field>
          <Field
            label="Bids due"
            hintId="bid-due-hint"
            hint="The date AND time — commercial bids are due at 2pm, and the sweep acts on the minute."
          >
            <input type="datetime-local" name="dueAt" required aria-describedby="bid-due-hint" className="t-field" />
          </Field>
          <button type="submit" className="t-btn-stamp">
            Create bid package
          </button>
        </form>
      </TicketBlock>
    </div>
  );
}
