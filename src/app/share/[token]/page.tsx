import { resolveShareToken } from "@/modules/proposal/share";
import type { ProposalDocument, ProposalDocumentOption } from "@/modules/proposal/render";

interface SharePageProps {
  params: Promise<{ token: string }>;
}

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

const TIER_LABELS: Record<string, string> = { good: "Good", better: "Better", best: "Best" };

/**
 * Homeowner share-link landing (T040/T042 — completes the T021 stub).
 * `resolveShareToken` returns a discriminated state so this page renders
 * distinct, honest copy for each unavailable case without ever leaking
 * WHICH tenant or proposal a mistyped/expired/superseded token almost
 * matched. Read-only for this slice (US1): no option-selection, sign, or
 * pay actions — those land in US2. A "viewed" `proposal_event` per visit is
 * explicitly OUT of scope here (group-I-brief.md binding decision 3: "US2
 * scope — for now render only, no event, document") — this page does not
 * write anything.
 */
export default async function SharePage({ params }: SharePageProps) {
  const { token } = await params;
  const resolved = await resolveShareToken(token);

  if (resolved.state !== "active") {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
        <h1 className="text-lg font-semibold">{unavailableHeading(resolved.state)}</h1>
        <p className="text-sm text-foreground/70">{unavailableCopy(resolved.state)}</p>
      </main>
    );
  }

  return <ProposalView document={resolved.document} />;
}

function unavailableHeading(state: "expired" | "superseded" | "not_found"): string {
  if (state === "expired") return "This link has expired";
  if (state === "superseded") return "This proposal has been updated";
  return "This link is not available";
}

function unavailableCopy(state: "expired" | "superseded" | "not_found"): string {
  if (state === "expired") {
    return "This proposal's review window has closed. Contact your contractor for a fresh link.";
  }
  if (state === "superseded") {
    return "Your contractor sent an updated version of this proposal. Check your messages for the newest link, or contact your contractor.";
  }
  return "It may have expired, been superseded, or the address may have been mistyped. Contact your contractor for a fresh link.";
}

function ProposalView({ document }: { document: ProposalDocument }) {
  return (
    <main className="flex flex-1 flex-col gap-6 py-4">
      <header className="flex flex-col gap-1">
        {document.company.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo, no next/image domain config for arbitrary tenant hosts
          <img src={document.company.logoUrl} alt={document.company.name} className="h-10 w-auto object-contain" />
        ) : (
          <span className="text-lg font-semibold">{document.company.name}</span>
        )}
        <p className="text-xs text-foreground/60">
          Proposal &middot; v{document.version}
          {document.expiresAt && <> &middot; expires {new Date(document.expiresAt).toLocaleDateString()}</>}
        </p>
      </header>

      <section className="flex flex-col gap-4">
        {document.options.map((option) => (
          <OptionCard key={option.id} option={option} />
        ))}
      </section>

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-sm font-medium">Payment schedule</h2>
        <PaymentSchedule schedule={document.paymentSchedule} />
      </section>

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-sm font-medium">Terms</h2>
        <p className="whitespace-pre-wrap text-xs text-foreground/70">{document.termsSnapshot}</p>
      </section>
    </main>
  );
}

function OptionCard({ option }: { option: ProposalDocumentOption }) {
  return (
    <article className="flex flex-col gap-2 rounded-default border border-muted p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="rounded-default bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">{TIER_LABELS[option.tier] ?? option.tier}</span>
        <span className="text-lg font-semibold">{formatCents(option.totalPriceCents)}</span>
      </div>
      <h3 className="font-medium">{option.title}</h3>
      {option.description && <p className="text-sm text-foreground/70">{option.description}</p>}
      <ul className="mt-1 flex flex-col gap-1 text-sm text-foreground/80">
        {option.includedLines.map((line) => (
          <li key={line.id}>
            {line.description} &middot; {line.quantity} {line.unit}
          </li>
        ))}
      </ul>
      {option.upgradeLines.length > 0 && (
        <div className="mt-2 flex flex-col gap-1 border-t border-muted pt-2 text-sm text-foreground/60">
          <span className="text-xs font-medium uppercase text-foreground/50">Available upgrades</span>
          {option.upgradeLines.map((line) => (
            <span key={line.id}>
              {line.description} &middot; {line.quantity} {line.unit}
            </span>
          ))}
        </div>
      )}
    </article>
  );
}

function PaymentSchedule({ schedule }: { schedule: unknown }) {
  if (!Array.isArray(schedule)) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm text-foreground/80">
      {schedule.map((row, i) => {
        const label = typeof row === "object" && row !== null && "label" in row ? String((row as { label: unknown }).label) : `Row ${i + 1}`;
        const percentBps = typeof row === "object" && row !== null && "percentBps" in row ? (row as { percentBps?: number }).percentBps : undefined;
        const amountCents = typeof row === "object" && row !== null && "amountCents" in row ? (row as { amountCents?: number }).amountCents : undefined;
        return (
          <li key={i} className="flex items-center justify-between gap-2">
            <span>{label}</span>
            <span className="font-medium">{percentBps != null ? `${(percentBps / 100).toFixed(1)}%` : amountCents != null ? formatCents(amountCents) : "—"}</span>
          </li>
        );
      })}
    </ul>
  );
}
