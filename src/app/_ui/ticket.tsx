import type { ReactNode } from "react";
import Link from "next/link";
import { IconBack } from "./icons";

/**
 * The Counter Ticket's component vocabulary.
 *
 * Every surface in this product is a printed ticket: a masthead strip, ruled
 * lines that carry one record each, values typed into the blanks, and a copy
 * identity that says who the sheet belongs to. These are the atoms — nothing
 * below is decorative, and each `tone` means something:
 *
 *   stock   the working copy      the contractor's own sheet
 *   canary  the customer's copy   anything the homeowner sees or has been sent
 *   pink    the record copy       history, audit trail, exports, archives
 *   stamp   blocked / attention   a red-stamped problem on the money path
 *   pencil  not filled in yet     drafted, unverified, unconfigured
 *
 * Server components only: no state, no effects, no client bundle.
 */

export type Copy = "stock" | "canary" | "pink" | "stamp" | "pencil";

const HEAD_TONE: Record<Copy, string> = {
  stock: "bg-ground-sunk text-ink border-b border-rule",
  canary: "bg-canary text-band-ink border-b border-edge",
  pink: "bg-pink text-band-ink border-b border-edge",
  stamp: "bg-stamp text-stamp-ink border-b border-stamp",
  pencil: "bg-transparent text-pencil border-b border-dashed border-pencil",
};

const BODY_TONE: Record<Copy, string> = {
  stock: "bg-ground-raised border-edge",
  canary: "bg-canary-wash border-edge",
  pink: "bg-pink-wash border-edge",
  stamp: "bg-stamp-wash border-stamp",
  pencil: "bg-transparent border-pencil border-dashed",
};

/**
 * A page's masthead: the strip across the top of a counter ticket. Company /
 * document name at the left in condensed caps, the ticket's own reference data
 * typed at the right, one double rule under the whole thing.
 */
export function Masthead({
  title,
  backHref,
  backLabel,
  meta,
  chips,
  actions,
  lede,
}: {
  title: ReactNode;
  backHref?: string;
  backLabel?: ReactNode;
  /** Typed reference data — ticket number, revision, dates. */
  meta?: ReactNode;
  /** State written into the ticket's margin. */
  chips?: ReactNode;
  actions?: ReactNode;
  lede?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-3">
      {backHref ? (
        <Link href={backHref} className="t-link inline-flex w-fit items-center gap-2 text-sm">
          <IconBack className="h-3.5 w-3.5" />
          {backLabel ?? "Back"}
        </Link>
      ) : null}
      <div className="ticket-head flex flex-wrap items-end justify-between gap-x-6 gap-y-3 pb-3">
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="t-display text-3xl sm:text-4xl">{title}</h1>
          {chips ? <div className="flex flex-wrap items-center gap-2">{chips}</div> : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          {meta ? <div className="t-data text-xs text-ink-soft">{meta}</div> : null}
          {actions}
        </div>
      </div>
      {lede ? <p className="max-w-[68ch] text-sm text-ink-soft">{lede}</p> : null}
    </header>
  );
}

/**
 * A ticket block: a square-cut sheet with a printed label strip. The strip's
 * fill is the block's copy identity — canary means the homeowner sees this,
 * pink means it is the record, red means it is stopping the money path.
 */
export function TicketBlock({
  title,
  tone = "stock",
  note,
  actions,
  children,
  className,
  headingLevel = 2,
  id,
}: {
  title?: ReactNode;
  tone?: Copy;
  /** Typed reference data printed at the right of the label strip. */
  note?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  headingLevel?: 2 | 3;
  id?: string;
}) {
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return (
    <section id={id} className={`border ${BODY_TONE[tone]} ${className ?? ""}`}>
      {title ? (
        <div className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2 ${HEAD_TONE[tone]}`}>
          <Heading className="t-label">{title}</Heading>
          <div className="flex flex-wrap items-center gap-3">
            {note ? <span className="t-data text-xs">{note}</span> : null}
            {actions}
          </div>
        </div>
      ) : null}
      <div className="p-4">{children}</div>
    </section>
  );
}

/** The same sheet, with no padded body — for a block whose child is a table or a ruled list. */
export function TicketFrame({
  title,
  tone = "stock",
  note,
  actions,
  children,
  className,
  headingLevel = 2,
  id,
}: {
  title?: ReactNode;
  tone?: Copy;
  note?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  headingLevel?: 2 | 3;
  id?: string;
}) {
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return (
    <section id={id} className={`border ${BODY_TONE[tone]} ${className ?? ""}`}>
      {title ? (
        <div className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2 ${HEAD_TONE[tone]}`}>
          <Heading className="t-label">{title}</Heading>
          <div className="flex flex-wrap items-center gap-3">
            {note ? <span className="t-data text-xs">{note}</span> : null}
            {actions}
          </div>
        </div>
      ) : null}
      {children}
    </section>
  );
}

/**
 * A rubber stamp. Reserved for state a human (or a settled system fact) has
 * committed: APPROVED, SENT, SIGNED, PAID, VOID, EXPIRED.
 *
 * `onBand` is REQUIRED whenever the stamp sits on a canary or pink fill.
 * Those two are paper — identical in both modes — while `--ink`/`--stamp-text`
 * theme-swap, so an unmarked stamp on a band printed at 1.25:1 (the PAID stamp
 * on the homeowner's deposit page) and 2.04:1 (the state marker in the share
 * letterhead's first viewport) in dark mode. See review P-1.
 */
export function Stamp({
  children,
  tone = "ink",
  size = "sm",
  onBand = false,
  className,
}: {
  children: ReactNode;
  tone?: "ink" | "red" | "pencil";
  size?: "sm" | "lg";
  /** Set when the stamp is struck onto a `bg-canary` / `bg-pink` band. */
  onBand?: boolean;
  className?: string;
}) {
  const toneClass = onBand
    ? tone === "red"
      ? "text-band-stamp"
      : "text-band-ink"
    : tone === "red"
      ? "text-stamp-text"
      : tone === "pencil"
        ? "text-pencil"
        : "text-ink";
  return (
    <span className={`stamp-mark ${size === "lg" ? "stamp-mark-lg" : ""} ${toneClass} ${className ?? ""}`}>
      {children}
    </span>
  );
}

/**
 * A tag written into the ticket's margin: source, review state, delivery state.
 * Never color alone — the word itself is the label.
 */
export function Chip({
  children,
  tone = "ink",
  className,
}: {
  children: ReactNode;
  tone?: "ink" | "red" | "pencil" | "canary" | "pink";
  className?: string;
}) {
  const toneClass =
    tone === "red"
      ? "text-stamp-text"
      : tone === "pencil"
        ? "text-pencil border-dashed"
        : tone === "canary"
          ? "bg-canary text-band-ink border-edge"
          : tone === "pink"
            ? "bg-pink text-band-ink border-edge"
            : "text-ink";
  return <span className={`t-chip ${toneClass} ${className ?? ""}`}>{children}</span>;
}

/**
 * An empty region rendered as what it actually is: a ticket with blank ruled
 * lines waiting to be filled. The lines are the affordance — they say "records
 * land here", where a bordered grey box says nothing.
 */
export function Blanks({ children, lines = 3 }: { children: ReactNode; lines?: number }) {
  return (
    <div
      className="ruled-blank border border-dashed border-pencil"
      style={{ minHeight: `calc(${lines} * var(--rule-pitch))` }}
    >
      <p className="px-4 py-3 text-sm text-ink-soft">{children}</p>
    </div>
  );
}

/**
 * A labelled ruled blank. The label is printed above the line in condensed
 * caps, the way a form names the space you write in.
 */
export function Field({
  label,
  children,
  hint,
  hintId,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  /** Rendered OUTSIDE the `<label>` — text inside a wrapping label becomes part of the control's accessible name, which is how a helpful hint turns into an unreadable one. */
  hint?: ReactNode;
  /** Point the control's `aria-describedby` here when the hint carries a condition the user must know. */
  hintId?: string;
  className?: string;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-1 ${className ?? ""}`}>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="t-label text-ink-soft">{label}</span>
        {children}
      </label>
      {hint ? (
        <span id={hintId} className="text-xs text-ink-soft">
          {hint}
        </span>
      ) : null}
    </div>
  );
}

/** One printed row: a term at the left, its typed value hard against the right margin. */
export function Entry({
  term,
  children,
  className,
}: {
  term: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`ruled-row flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 ${className ?? ""}`}>
      <dt className="t-label text-ink-soft">{term}</dt>
      <dd className="t-data text-sm text-ink">{children}</dd>
    </div>
  );
}

/**
 * A note printed onto the ticket by the system rather than by a person.
 *
 * `pencil` is the honest rendering of "not filled in yet" — an unconfigured tax
 * rate, missing terms, SMS not wired up: a blank the world is still waiting on,
 * drawn as a dashed graphite frame rather than a yellow warning box. `stamp` is
 * a red-stamped blocker. `canary`/`pink` mark the note as belonging to the
 * customer's copy or the record copy.
 */
export function Notice({
  tone = "pencil",
  heading,
  children,
  role,
  className,
}: {
  tone?: Copy;
  heading?: ReactNode;
  children: ReactNode;
  /** Kept explicit: `alert` for a blocked action, `status` for a standing fact. */
  role?: "alert" | "status";
  className?: string;
}) {
  return (
    <div role={role} className={`border ${BODY_TONE[tone]} ${className ?? ""}`}>
      {heading ? <p className={`t-label px-3 py-1.5 ${HEAD_TONE[tone]}`}>{heading}</p> : null}
      <div className="px-3 py-2.5 text-sm text-ink">{children}</div>
    </div>
  );
}

/**
 * The counter tape: a narrow running-total rail whose figures sum visibly down
 * the right margin. The last row is the one that was totted up.
 *
 * `muted` rows are NOT addends, and a tape whose visible column does not sum
 * to its own printed total is a tape that lies — on a $10,000 estimate the
 * figures above the double rule added to $20,800 against a TOTAL of $10,800,
 * and the dashboard put Won and Lost above a "Live" count that excludes them,
 * separated from the addends by text colour alone (review P-15). So when there
 * IS a total, muted rows are torn off below it: their own rule, their own
 * `<dl>`, their own heading. Only the addends sit above the double rule.
 * Without a total there is nothing to sum to, and every row prints in order.
 */
export function Tape({
  title,
  rows,
  total,
  asideLabel = "Not in the total",
  stamp,
  className,
}: {
  title: ReactNode;
  rows: { label: ReactNode; value: ReactNode; muted?: boolean }[];
  total?: { label: ReactNode; value: ReactNode };
  /** Names what the muted rows are, once they have been torn off below the total. */
  asideLabel?: ReactNode;
  stamp?: ReactNode;
  className?: string;
}) {
  const addends = total ? rows.filter((row) => !row.muted) : rows;
  const asides = total ? rows.filter((row) => row.muted) : [];

  return (
    <section className={`tape border border-rule ${className ?? ""}`}>
      <h2 className="t-label border-b border-rule px-3 py-2 text-ink-soft">{title}</h2>
      <dl className="px-3 py-2">
        {addends.map((row, i) => (
          <TapeRow key={i} label={row.label} value={row.value} muted={row.muted} />
        ))}
        {total ? (
          <div className="mt-1 flex items-baseline justify-between gap-3 border-t-2 border-double border-ink pt-2">
            <dt className="t-label">{total.label}</dt>
            <dd className="t-data text-lg font-bold text-ink">{total.value}</dd>
          </div>
        ) : null}
      </dl>
      {asides.length > 0 ? (
        <>
          <h3 className="t-label border-t border-rule px-3 pt-2 text-ink-soft">{asideLabel}</h3>
          <dl className="px-3 pb-2">
            {asides.map((row, i) => (
              <TapeRow key={i} label={row.label} value={row.value} muted />
            ))}
          </dl>
        </>
      ) : null}
      {stamp ? <div className="flex justify-end px-3 pb-3">{stamp}</div> : null}
    </section>
  );
}

function TapeRow({ label, value, muted }: { label: ReactNode; value: ReactNode; muted?: boolean }) {
  const tone = muted ? "text-ink-soft" : "text-ink";
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <dt className={`text-xs ${tone}`}>{label}</dt>
      <dd className={`t-data text-sm ${tone}`}>{value}</dd>
    </div>
  );
}
