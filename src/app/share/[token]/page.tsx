import type { ReactNode } from "react";
import Link from "next/link";
import { presignMediaUrl } from "@/integrations/r2";
import { resolveShareToken, type ShareState } from "@/modules/proposal/share";
import type { ProposalDocument, ProposalDocumentOption } from "@/modules/proposal/render";
import { ExpiredView } from "./expired";
import { FinancingSection } from "./financing-section";
import { QuestionForm } from "./question-form";
import { SelectOptionButton } from "./select-option-button";
import { SignPanel } from "./sign-panel";

interface SharePageProps {
  params: Promise<{ token: string }>;
}

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

const TIER_LABELS: Record<string, string> = { good: "Good", better: "Better", best: "Best" };

/** The states that never carry a document — a plain "not available" message, mobile-first single column (src/app/share/[token]/layout.tsx). `expired` gets its OWN view (below) — T090's "request a fresh link" affordance. */
type UnavailableState = Extract<ShareState, "not_found" | "superseded" | "declined">;

/**
 * Homeowner share-link landing (T040/T042/T046 — completes the T021 stub;
 * T046 is the real interactive surface; T048/T049 add OTP + signing; T090
 * adds the expired-link "request a fresh link" flow). `resolveShareToken`
 * returns a discriminated state so this page renders distinct, honest
 * copy/behavior for every shape a homeowner might hit, per data-model.md's
 * proposal status machine collapsed to the share-surface ladder:
 *   - `not_found` / `superseded` / `declined`: terminal, read-nothing views
 *     (closes the Group I deferred minor — `declined` used to fall through
 *     to the generic "active" branch and render as if still actionable).
 *   - `expired`: terminal, but with a working "request a fresh link"
 *     action (T090, src/app/share/[token]/expired.tsx).
 *   - `signed` / `paid`: terminal but INFORMATIVE — the homeowner can still
 *     see what they signed/paid, just with no further actions.
 *   - `active` (proposal.status sent|viewed|option_selected): the real
 *     interactive surface — option cards with a working "select" button
 *     (T047), a question form (T047), and — once an option is selected —
 *     the OTP + sign panel (T048/T049, src/app/share/[token]/sign-panel.tsx).
 *     `recordView: true` here is what logs the deduped `viewed`
 *     proposal_event — the ONLY call site in the app that passes it (see
 *     share.ts's docstring on why route handlers never do).
 */
export default async function SharePage({ params }: SharePageProps) {
  const { token } = await params;
  const resolved = await resolveShareToken(token, undefined, { recordView: true });

  if (resolved.state === "not_found" || resolved.state === "superseded" || resolved.state === "declined") {
    return <UnavailableView state={resolved.state} />;
  }

  if (resolved.state === "expired") {
    return <ExpiredView token={token} />;
  }

  // Fix round 1 (review finding 1): `document.company.logoUrl` is a raw
  // storage key — the bucket is private, so swap in a short-lived presigned
  // GET (or nothing) before it reaches an <img src>. Server-rendered, so
  // this works with no session on the public surface.
  //
  // Fix round 2 (review N6): build a DISPLAY COPY rather than writing the
  // presigned URL back over the rendered document. A presigned URL embeds a
  // timestamp and a signature, and this same document shape is hashed into
  // `contract.pending_document_hash` (src/modules/contract/sign.ts) — the two
  // are separate call sites today, but a document that has been mutated with
  // a per-render value is one refactor away from a non-deterministic hash.
  const document: ProposalDocument = {
    ...resolved.document,
    company: {
      ...resolved.document.company,
      logoUrl: await presignMediaUrl(resolved.document.company.companyId, resolved.document.company.logoUrl),
    },
  };

  if (resolved.state === "signed") {
    return (
      <ProposalView token={token} document={document} interactive={false}>
        <StatusBanner tone="info">
          <span className="flex flex-col items-center gap-2">
            Signed — your deposit hasn&apos;t been collected yet.
            <Link
              href={`/share/${token}/pay`}
              className="rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
            >
              Pay deposit
            </Link>
          </span>
        </StatusBanner>
      </ProposalView>
    );
  }

  if (resolved.state === "paid") {
    return (
      <ProposalView token={token} document={document} interactive={false}>
        <StatusBanner tone="success">Deposit received — thank you! Your contractor has been notified.</StatusBanner>
      </ProposalView>
    );
  }

  // resolved.state === "active"
  return <ProposalView token={token} document={document} interactive />;
}

function UnavailableView({ state }: { state: UnavailableState }) {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
      <h1 className="text-lg font-semibold">{unavailableHeading(state)}</h1>
      <p className="text-sm text-foreground/70">{unavailableCopy(state)}</p>
    </main>
  );
}

function unavailableHeading(state: UnavailableState): string {
  if (state === "superseded") return "This proposal has been updated";
  if (state === "declined") return "This proposal was declined";
  return "This link is not available";
}

function unavailableCopy(state: UnavailableState): string {
  if (state === "superseded") {
    return "Your contractor sent an updated version of this proposal. Check your messages for the newest link, or contact your contractor.";
  }
  if (state === "declined") {
    return "You previously declined this proposal. Contact your contractor if you'd like to revisit it.";
  }
  return "It may have expired, been superseded, or the address may have been mistyped. Contact your contractor for a fresh link.";
}

function StatusBanner({ tone, children }: { tone: "info" | "success"; children: ReactNode }) {
  const toneClass =
    tone === "success"
      ? "border-emerald-300 bg-emerald-50 text-emerald-900"
      : "border-accent/40 bg-accent/5 text-foreground";
  return (
    <p role="status" className={`rounded-default border p-3 text-sm ${toneClass}`}>
      {children}
    </p>
  );
}

/** The selected option's price when one has been picked; otherwise the lowest-priced option — a reasonable illustrative figure for the "as low as $X/mo" teaser before a homeowner has committed to a tier. `0` when there are no options at all (FinancingSection renders a generic "Financing available" line in that case). */
function financingIllustrationPriceCents(document: ProposalDocument): number {
  const selected = document.options.find((o) => o.selected);
  if (selected) return selected.totalPriceCents;
  if (document.options.length === 0) return 0;
  return Math.min(...document.options.map((o) => o.totalPriceCents));
}

function ProposalView({
  token,
  document,
  interactive,
  children,
}: {
  token: string;
  document: ProposalDocument;
  interactive: boolean;
  children?: ReactNode;
}) {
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

      {children}

      <section className="flex flex-col gap-4">
        {document.options.map((option) => (
          <OptionCard key={option.id} token={token} option={option} interactive={interactive} />
        ))}
      </section>

      {interactive && <FinancingSection financingEnabled={document.company.financingEnabled} priceCents={financingIllustrationPriceCents(document)} />}

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-sm font-medium">Payment schedule</h2>
        <PaymentSchedule schedule={document.paymentSchedule} />
      </section>

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-sm font-medium">Terms</h2>
        <p className="whitespace-pre-wrap text-xs text-foreground/70">{document.termsSnapshot}</p>
      </section>

      {interactive && document.status === "option_selected" && <SignPanel token={token} />}

      {interactive && (
        <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
          <QuestionForm token={token} />
        </section>
      )}
    </main>
  );
}

function OptionCard({
  token,
  option,
  interactive,
}: {
  token: string;
  option: ProposalDocumentOption;
  interactive: boolean;
}) {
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
      {interactive ? (
        <div className="mt-2">
          <SelectOptionButton token={token} tier={option.tier} selected={option.selected} />
        </div>
      ) : (
        option.selected && (
          <span className="mt-2 self-start rounded-default bg-accent px-3 py-1 text-xs font-medium text-white">Selected</span>
        )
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
