import type { CSSProperties, ReactNode } from "react";
import Link from "next/link";
import { presignMediaUrl } from "@/integrations/r2";
import type { SignatureVerificationMode } from "@/db/schema/contract";
import { resolveShareToken, type ShareState } from "@/modules/proposal/share";
import type { ProposalDocument, ProposalDocumentOption } from "@/modules/proposal/render";
import { money } from "@/app/_ui/format";
import { Stamp } from "@/app/_ui/ticket";
import { ExpiredView } from "./expired";
import { FinancingSection } from "./financing-section";
import { QuestionForm } from "./question-form";
import { SelectOptionButton } from "./select-option-button";
import { SignPanel } from "./sign-panel";

interface SharePageProps {
  params: Promise<{ token: string }>;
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
 *
 * Polish audit I18: the letterhead is now a real `<h1>` naming whose proposal
 * this is (a homeowner lands here cold from a text message with no site
 * chrome), the logo rides inside it as decoration, and the options section
 * carries an `<h2>` so the per-option `<h3>`s have a parent.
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
      <ProposalView token={token} document={document} interactive={false} stampWord="Signed">
        <div role="status" className="border border-edge bg-ground-raised">
          <p className="t-label border-b border-edge bg-ink px-3 py-1.5 text-ground">Next step</p>
          <div className="flex flex-col gap-3 px-3 py-3">
            <p className="text-sm text-ink">Signed — your deposit hasn&apos;t been collected yet.</p>
            <Link href={`/share/${token}/pay`} className="t-btn-stamp t-tap w-full">
              Pay deposit
            </Link>
          </div>
        </div>
      </ProposalView>
    );
  }

  if (resolved.state === "paid") {
    return (
      <ProposalView token={token} document={document} interactive={false} stampWord="Paid">
        <div role="status" className="border border-edge bg-ground-raised px-3 py-3">
          <p className="text-sm text-ink">Deposit received — thank you! Your contractor has been notified.</p>
        </div>
      </ProposalView>
    );
  }

  // resolved.state === "active"
  return (
    <ProposalView
      token={token}
      document={document}
      interactive
      stampWord="Proposal"
      signVerificationMode={resolved.signVerificationMode}
    />
  );
}

function UnavailableView({ state }: { state: UnavailableState }) {
  return (
    <main className="border border-edge bg-ground-raised">
      <div className="ticket-head flex items-center justify-between gap-3 px-4 py-3">
        <span className="t-label text-ink-soft">Roofing proposal</span>
        <Stamp tone="red">{state === "superseded" ? "Replaced" : state === "declined" ? "Declined" : "Void"}</Stamp>
      </div>
      <div className="flex flex-col gap-2 px-4 py-6">
        <h1 className="t-display text-2xl">{unavailableHeading(state)}</h1>
        <p className="text-sm text-ink-soft">{unavailableCopy(state)}</p>
      </div>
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

/** The selected option's price when one has been picked; otherwise the lowest-priced option — a reasonable illustrative figure for the "as low as $X/mo" teaser before a homeowner has committed to a tier. `0` when there are no options at all (FinancingSection renders a generic "Financing available" line in that case). */
function financingIllustrationPriceCents(document: ProposalDocument): number {
  const selected = document.options.find((o) => o.selected);
  if (selected) return selected.totalPriceCents;
  if (document.options.length === 0) return 0;
  return Math.min(...document.options.map((o) => o.totalPriceCents));
}

/**
 * The document reference a homeowner and a contractor can both say out loud.
 * Built from the two facts already printed on the page (sent date, version) —
 * never from a database id, which this surface must not echo into the DOM.
 */
function documentReference(document: ProposalDocument): string {
  const sent = document.sentAt ? new Date(document.sentAt) : null;
  const stamp = sent
    ? `${sent.getFullYear()}-${String(sent.getMonth() + 1).padStart(2, "0")}${String(sent.getDate()).padStart(2, "0")}`
    : "DRAFT";
  return `NO. ${stamp}-V${document.version}`;
}

function ProposalView({
  token,
  document,
  interactive,
  stampWord,
  signVerificationMode,
  children,
}: {
  token: string;
  document: ProposalDocument;
  interactive: boolean;
  stampWord: string;
  /** Only the `active` state renders the signing panel, so only that call site supplies it. */
  signVerificationMode?: SignatureVerificationMode;
  children?: ReactNode;
}) {
  return (
    <main className="flex flex-col gap-4">
      {/* The letterhead block: the contractor's name on the customer's canary
          copy, with the document stamped and referenced the way a counter
          ticket is. */}
      <header className="border border-edge bg-canary-wash">
        <div className="flex items-start justify-between gap-3 border-b border-edge bg-canary px-4 py-3">
          <h1 className="flex min-w-0 flex-col gap-1 text-band-ink">
            {document.company.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo, no next/image domain config for arbitrary tenant hosts
              <img src={document.company.logoUrl} alt="" className="h-9 w-auto object-contain" />
            ) : null}
            <span className="t-display text-2xl leading-tight">{document.company.name}</span>
            <span className="t-label font-normal">Roofing proposal</span>
          </h1>
          <Stamp tone="red" onBand className="mt-1 shrink-0">
            {stampWord}
          </Stamp>
        </div>
        <p className="t-data flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs text-ink-soft">
          <span>{documentReference(document)}</span>
          <span aria-hidden="true">·</span>
          <span>Your copy</span>
          {document.expiresAt ? (
            <>
              <span aria-hidden="true">·</span>
              <span>Expires {new Date(document.expiresAt).toLocaleDateString()}</span>
            </>
          ) : null}
        </p>
      </header>

      {children}

      <section aria-labelledby="share-options" className="flex flex-col">
        <h2 id="share-options" className="t-label border border-b-0 border-edge bg-ink px-4 py-2 text-ground">
          Choose your option
        </h2>
        <div className="flex flex-col">
          {document.options.map((option, index) => (
            <OptionStub
              key={option.id}
              token={token}
              option={option}
              interactive={interactive}
              index={index}
              perforated={index > 0}
            />
          ))}
        </div>
      </section>

      {interactive && <FinancingSection financingEnabled={document.company.financingEnabled} priceCents={financingIllustrationPriceCents(document)} />}

      {/* The schedule and the terms are part of the DOCUMENT, so they stay on
          canary with the letterhead and the options — everything the homeowner
          is agreeing to is printed on their own copy. The question form below
          is not part of the document (it is a message back to the office), so
          it stays on plain stock. */}
      <section aria-labelledby="share-schedule" className="border border-edge bg-canary-wash">
        <h2 id="share-schedule" className="t-label border-b border-edge bg-canary px-4 py-2 text-band-ink">
          Payment schedule
        </h2>
        <div className="px-4 py-3">
          <PaymentSchedule schedule={document.paymentSchedule} />
        </div>
      </section>

      <section aria-labelledby="share-terms" className="border border-edge bg-canary-wash">
        <h2 id="share-terms" className="t-label border-b border-edge bg-canary px-4 py-2 text-band-ink">
          Terms
        </h2>
        <p className="whitespace-pre-wrap px-4 py-3 text-xs leading-relaxed text-ink-soft">{document.termsSnapshot}</p>
      </section>

      {/* Signing sits AFTER the schedule and the terms it binds — the
          homeowner has scrolled past what they are agreeing to before the one
          Stamp Red action on the page appears. */}
      {interactive && document.status === "option_selected" && signVerificationMode && (
        <SignPanel token={token} verificationMode={signVerificationMode} />
      )}

      {interactive && (
        <section aria-labelledby="share-question" className="border border-edge bg-ground-raised">
          <h2 id="share-question" className="t-label border-b border-rule bg-ground-sunk px-4 py-2">
            Have a question?
          </h2>
          <div className="px-4 py-3">
            <QuestionForm token={token} />
          </div>
        </section>
      )}
    </main>
  );
}

/**
 * One Good/Better/Best option, printed as a tear-off ticket stub: the tier
 * name in the stub's own head, the total typed hard against the right margin,
 * and a perforation where this stub separates from the one above it.
 */
function OptionStub({
  token,
  option,
  interactive,
  index,
  perforated,
}: {
  token: string;
  option: ProposalDocumentOption;
  interactive: boolean;
  index: number;
  perforated: boolean;
}) {
  return (
    <article
      className={`feeds-in border border-edge bg-canary-wash ${perforated ? "perforated-top border-t-0" : ""}`}
      style={{ "--feed-index": index } as CSSProperties}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-edge px-4 py-3">
        <h3 className="t-display text-2xl">
          {TIER_LABELS[option.tier] ?? option.tier}
          <span className="sr-only"> option: {option.title}</span>
        </h3>
        <p className="t-data text-2xl font-bold text-ink">{money(option.totalPriceCents)}</p>
      </div>

      <div className="flex flex-col gap-3 px-4 py-3">
        <p className="text-sm font-medium text-ink">{option.title}</p>
        {option.description && <p className="text-sm text-ink-soft">{option.description}</p>}

        <ul className="ruled border-y border-rule">
          {option.includedLines.map((line) => (
            <li key={line.id} className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
              <span className="min-w-0 text-ink">{line.description}</span>
              <span className="t-data shrink-0 text-xs text-ink-soft">
                {line.quantity} {line.unit}
              </span>
            </li>
          ))}
        </ul>

        {option.upgradeLines.length > 0 && (
          <div className="flex flex-col gap-1">
            <p className="t-label text-ink-soft">Available upgrades</p>
            <ul className="ruled">
              {option.upgradeLines.map((line) => (
                <li key={line.id} className="flex items-baseline justify-between gap-3 py-1.5 text-sm text-ink-soft">
                  <span className="min-w-0">{line.description}</span>
                  <span className="t-data shrink-0 text-xs">
                    {line.quantity} {line.unit}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {interactive ? (
          <SelectOptionButton
            token={token}
            tier={option.tier}
            selected={option.selected}
            tierLabel={TIER_LABELS[option.tier] ?? option.tier}
          />
        ) : (
          option.selected && (
            <p>
              <Stamp>Selected</Stamp>
            </p>
          )
        )}
      </div>
    </article>
  );
}

function PaymentSchedule({ schedule }: { schedule: unknown }) {
  if (!Array.isArray(schedule)) return null;
  return (
    <ul className="ruled">
      {schedule.map((row, i) => {
        const label = typeof row === "object" && row !== null && "label" in row ? String((row as { label: unknown }).label) : `Row ${i + 1}`;
        const percentBps = typeof row === "object" && row !== null && "percentBps" in row ? (row as { percentBps?: number }).percentBps : undefined;
        const amountCents = typeof row === "object" && row !== null && "amountCents" in row ? (row as { amountCents?: number }).amountCents : undefined;
        return (
          <li key={i} className="flex items-baseline justify-between gap-3 py-2 text-sm">
            <span className="text-ink">{label}</span>
            <span className="t-data font-bold text-ink">
              {percentBps != null ? `${(percentBps / 100).toFixed(1)}%` : amountCents != null ? money(amountCents) : "—"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
