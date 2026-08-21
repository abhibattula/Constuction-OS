import type { BidDocument, BidDocumentLine } from "./render";

/**
 * The bid document as a SELF-CONTAINED, print-ready HTML file (T073,
 * FR-029d): one string, inline styles, no external stylesheet, no script —
 * the subcontractor attaches it to their own reply or uploads it to whatever
 * portal the general contractor requires, where nothing of this app exists.
 * The email delivery job (T074) sends the same string as the message body,
 * so what is mailed IS what is downloaded — one renderer, one hash.
 *
 * The styling is the counter ticket's LOGIC in print form, per DESIGN.md:
 * square-cut, hairline rules, a double rule under the masthead and above a
 * total, condensed caps for what is printed ON the form, monospace for every
 * figure, no shadow, no rounding, no color but ink on stock. What it refuses
 * matters as much here as on screen: no share link, no e-signature request,
 * no payment affordance (FR-029a) — the signature block at the foot is the
 * subcontractor's own two ruled blanks.
 *
 * SECTION ORDER IS THE DOCUMENT'S OWN KEY ORDER, which render.ts constructs
 * in contracts/api.md section 3's normative order.
 */

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function money(cents: number): string {
  return usd.format(cents / 100);
}

/**
 * THE one formatter for a bid deadline, used by every surface that prints
 * it: this artifact (downloaded AND emailed), the print view, the detail
 * page and the bids ledger. It existed twice before — the pages rendered
 * server-local with no zone label while this file rendered UTC-labelled,
 * so one package's deadline read as two different clock times on two
 * surfaces sharing one hash (G2 review, M1).
 *
 * Server-local, because that is what the deadline MEANS here: the
 * `datetime-local` input that recorded it parses in the server's timezone
 * (the create action's decision 6 — no company timezone exists until group
 * I), so rendering the same zone back is the only reading that round-trips
 * what the estimator typed. Zone-LABELLED, because FR-028 is exact about
 * the time ("commercial bids are due at 2pm") and an unlabelled clock time
 * on a document that leaves the app is a guess about where the reader is.
 *
 * Constructed per call, not at module scope, so the zone is read at render
 * time — which is also what lets the print-page test pin the two surfaces
 * to one string under an explicit non-UTC TZ.
 */
export function formatBidDeadline(dueAt: string | Date): string {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(dueAt));
}

const RULE = "border-bottom:1px solid #999;";
const LABEL = "font-family:Arial Narrow,Arial,sans-serif;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;";
const DATA = "font-family:Courier New,monospace;";

function sectionHeading(title: string): string {
  return `<h2 style="${LABEL}font-size:12px;margin:22px 0 6px;${RULE}padding-bottom:3px;">${esc(title)}</h2>`;
}

function moneyLineRows(lines: BidDocumentLine[]): string {
  return lines
    .map(
      (line) => `<tr>
        <td style="${RULE}padding:4px 8px 4px 0;">${esc(line.description)}${line.lineType !== "standard" ? ` <span style="${LABEL}font-size:9px;">[${esc(line.lineType.replace("_", " "))}]</span>` : ""}</td>
        <td style="${RULE}${DATA}padding:4px 8px;text-align:right;white-space:nowrap;">${line.quantity} ${esc(line.unit)}</td>
        <td style="${RULE}${DATA}padding:4px 0 4px 8px;text-align:right;white-space:nowrap;">${line.priceCents === null ? "&mdash;" : money(line.priceCents)}</td>
      </tr>`,
    )
    .join("\n");
}

function scopeList(items: string[]): string {
  if (items.length === 0) return `<p style="margin:2px 0;color:#555;">None stated.</p>`;
  // Numbered clauses, the way a bid's scope reads — never a styled bullet.
  return items
    .map((body, index) => `<p style="margin:2px 0;${RULE}padding:3px 0;">${index + 1}. ${esc(body)}</p>`)
    .join("\n");
}

export function bidDocumentHtml(document: BidDocument): string {
  const alternates = document.alternates
    .map(
      (line) => `<tr>
        <td style="${RULE}padding:4px 8px 4px 0;">${esc(line.description)}</td>
        <td style="${RULE}${DATA}padding:4px 8px;text-align:right;white-space:nowrap;">${line.quantity} ${esc(line.unit)}</td>
        <td style="${RULE}${LABEL}font-size:10px;padding:4px 8px;text-align:right;">${line.direction === "add" ? "ADD" : "DEDUCT"}</td>
        <td style="${RULE}${DATA}padding:4px 0 4px 8px;text-align:right;white-space:nowrap;">${money(line.priceCents)}</td>
      </tr>`,
    )
    .join("\n");

  const unitPrices = document.unitPriceSchedule.lines
    .map(
      (line) => `<tr>
        <td style="${RULE}padding:4px 8px 4px 0;">${esc(line.description)}</td>
        <td style="${RULE}${DATA}padding:4px 8px;text-align:right;">${esc(line.unit)}</td>
        <td style="${RULE}${DATA}padding:4px 8px;text-align:right;white-space:nowrap;">${line.rateCents === null ? "&mdash;" : `${money(line.rateCents)} / ${esc(line.unit)}`}</td>
        <td style="${RULE}${DATA}padding:4px 8px;text-align:right;">${line.assumedQuantity}</td>
        <td style="${RULE}${DATA}padding:4px 0 4px 8px;text-align:right;white-space:nowrap;">${money(line.extendedCents)}</td>
      </tr>`,
    )
    .join("\n");

  const allowances = document.allowances
    .map(
      (line) => `<tr>
        <td style="${RULE}padding:4px 8px 4px 0;">${esc(line.description)}</td>
        <td style="${RULE}${DATA}padding:4px 0 4px 8px;text-align:right;white-space:nowrap;">${money(line.capCents)}</td>
      </tr>`,
    )
    .join("\n");

  const addenda =
    document.addendaAcknowledged.length === 0
      ? `<p style="margin:2px 0;color:#555;">No addenda have been issued against this invitation.</p>`
      : document.addendaAcknowledged
          .map(
            (addendum) =>
              `<p style="margin:2px 0;${RULE}padding:3px 0;">Addendum ${esc(addendum.number)}${addendum.issuedOn ? `, issued ${esc(addendum.issuedOn)}` : ""} &mdash; acknowledged and included in this bid.</p>`,
          )
          .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Bid &mdash; ${esc(document.identification.projectName)}</title>
</head>
<body style="margin:0;background:#fff;color:#111;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.45;">
<div style="max-width:720px;margin:0 auto;padding:36px 28px;">

  <header style="border-bottom:3px double #111;padding-bottom:10px;">
    <p style="${LABEL}font-size:20px;margin:0;">${esc(document.letterhead.companyName)}</p>
    <p style="${LABEL}font-size:11px;margin:2px 0 0;color:#444;">Subcontractor bid</p>
  </header>

  ${sectionHeading("Project")}
  <table style="width:100%;border-collapse:collapse;">
    <tr><td style="${LABEL}font-size:10px;padding:3px 8px 3px 0;width:11em;">Project</td><td style="${DATA}padding:3px 0;">${esc(document.identification.projectName)}</td></tr>
    <tr><td style="${LABEL}font-size:10px;padding:3px 8px 3px 0;">General contractor</td><td style="${DATA}padding:3px 0;">${esc(document.identification.generalContractorName)}</td></tr>
    ${document.identification.officialUrl ? `<tr><td style="${LABEL}font-size:10px;padding:3px 8px 3px 0;">Solicitation</td><td style="${DATA}padding:3px 0;">${esc(document.identification.officialUrl)}</td></tr>` : ""}
    <tr><td style="${LABEL}font-size:10px;padding:3px 8px 3px 0;">Bids due</td><td style="${DATA}padding:3px 0;">${esc(formatBidDeadline(document.identification.dueAt))}</td></tr>
  </table>

  ${sectionHeading("Base bid")}
  <table style="width:100%;border-collapse:collapse;">
    ${moneyLineRows(document.baseBid.lines)}
    <tr><td colspan="2" style="${LABEL}font-size:10px;padding:6px 8px 2px 0;text-align:right;">Subtotal</td><td style="${DATA}padding:6px 0 2px 8px;text-align:right;">${money(document.baseBid.subtotalCents)}</td></tr>
    <tr><td colspan="2" style="${LABEL}font-size:10px;padding:2px 8px 2px 0;text-align:right;">Tax</td><td style="${DATA}padding:2px 0 2px 8px;text-align:right;">${money(document.baseBid.taxCents)}</td></tr>
    <tr><td colspan="2" style="${LABEL}font-size:11px;padding:4px 8px 0 0;text-align:right;border-top:3px double #111;">Base bid total</td><td style="${DATA}font-weight:700;padding:4px 0 0 8px;text-align:right;border-top:3px double #111;">${money(document.baseBid.totalCents)}</td></tr>
  </table>

  ${sectionHeading("Alternates")}
  ${document.alternates.length === 0 ? `<p style="margin:2px 0;color:#555;">No alternates are offered.</p>` : `<table style="width:100%;border-collapse:collapse;">${alternates}</table>`}

  ${document.optionalItems.length > 0 ? `${sectionHeading("Optional items")}<table style="width:100%;border-collapse:collapse;">${moneyLineRows(document.optionalItems)}</table>` : ""}

  ${sectionHeading("Unit-price schedule")}
  ${
    document.unitPriceSchedule.lines.length === 0
      ? `<p style="margin:2px 0;color:#555;">No unit-price work is quoted.</p>`
      : `<table style="width:100%;border-collapse:collapse;">
    <tr>
      <th style="${LABEL}font-size:10px;text-align:left;padding:0 8px 2px 0;">Work</th>
      <th style="${LABEL}font-size:10px;text-align:right;padding:0 8px 2px;">Unit</th>
      <th style="${LABEL}font-size:10px;text-align:right;padding:0 8px 2px;">Rate</th>
      <th style="${LABEL}font-size:10px;text-align:right;padding:0 8px 2px;">Est. qty</th>
      <th style="${LABEL}font-size:10px;text-align:right;padding:0 0 2px 8px;">Extended</th>
    </tr>
    ${unitPrices}
  </table>
  <p style="margin:6px 0 0;font-size:12px;color:#333;">${esc(document.unitPriceSchedule.billsAtActual)}</p>`
  }

  ${sectionHeading("Allowances")}
  ${document.allowances.length === 0 ? `<p style="margin:2px 0;color:#555;">No allowances are carried.</p>` : `<table style="width:100%;border-collapse:collapse;">${allowances}</table><p style="margin:6px 0 0;font-size:12px;color:#333;">Each allowance is carried in the base bid at the cap shown.</p>`}

  ${sectionHeading("Scope of work")}
  <p style="${LABEL}font-size:10px;margin:8px 0 2px;">Inclusions</p>
  ${scopeList(document.scope.inclusions)}
  <p style="${LABEL}font-size:10px;margin:8px 0 2px;">Exclusions</p>
  ${scopeList(document.scope.exclusions)}
  <p style="${LABEL}font-size:10px;margin:8px 0 2px;">Clarifications</p>
  ${scopeList(document.scope.clarifications)}
  <p style="${LABEL}font-size:10px;margin:8px 0 2px;">Assumptions</p>
  ${scopeList(document.scope.assumptions)}

  ${sectionHeading("Addenda acknowledged")}
  ${addenda}

  ${sectionHeading("Validity")}
  <p style="margin:2px 0;">This bid is valid for <span style="${DATA}">__________</span> days from the bid date.</p>

  ${sectionHeading("Signature")}
  <p style="margin:2px 0 18px;">Submitted by ${esc(document.execution.subcontractorName)}:</p>
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="width:55%;padding-right:24px;">
        <div style="border-bottom:1px solid #111;height:26px;"></div>
        <p style="${LABEL}font-size:10px;margin:3px 0 0;">Authorized signature</p>
      </td>
      <td>
        <div style="border-bottom:1px solid #111;height:26px;"></div>
        <p style="${LABEL}font-size:10px;margin:3px 0 0;">Date</p>
      </td>
    </tr>
  </table>

</div>
</body>
</html>
`;
}
