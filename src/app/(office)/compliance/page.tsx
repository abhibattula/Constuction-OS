import Link from "next/link";
import { notFound } from "next/navigation";
import { COMPLIANCE_EXPIRY_THRESHOLD_DAYS, complianceKindLabel } from "@/db/schema/compliance";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  canFileComplianceDocuments,
  ComplianceDomainError,
  getComplianceRequirementStatus,
  listComplianceDocuments,
  listSupersededComplianceDocuments,
  type ComplianceDocumentView,
  type ComplianceRequirementStatus,
} from "@/modules/compliance";
import { dateTimeFormatter } from "@/app/_ui/format";
import { Blanks, Chip, Masthead, Notice, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";

/**
 * T127 — THE VAULT, READ-ONLY, FOR THE ROLE THE WARNING IS WRITTEN FOR.
 *
 * `COMPLIANCE_READ_ROLES` admits an estimator deliberately, and
 * data-model.md section 8's capability table gives them `read`. But T097 put
 * the vault under `/settings`, whose layout redirects every non-owner to `/`,
 * so the read they are entitled to reached them only as a document's NAME
 * inside a bid warning — and, for one round, as a link that bounced them
 * (`docs/known-limitations.md` 12.3, Group I review F5).
 *
 * This is the same list `listComplianceDocuments` already returns, with every
 * write control absent. That absence is the whole design: FR-029g reserves
 * filing, editing and removing to owner/office, because what this company
 * tells a general contractor about its insurance is the owner's to state. So
 * an estimator can see whether the certificate is in force and read its
 * number off the record; they cannot change a word of it, and the page says
 * who can.
 *
 * NOT IN THE NAV, and that is a decision rather than an omission. An owner
 * reaches the vault through Settings, where they can act on it; an estimator
 * reaches it from the bid package that made them care. A second Compliance
 * entry in the rail for one of three roles would be a third answer to "where
 * does compliance live" — and every entry in `NAV_ITEMS` today is a route
 * every seat that sees it can use (`docs/known-limitations.md` 7.13).
 *
 * The role literal deciding whether the Settings link is drawn is NOT here:
 * it is `canFileComplianceDocuments`, exported by the domain module beside
 * the guard that enforces it, so this page restates no role list
 * (`src/lib/auth.roles.test.ts`).
 */
export default async function ComplianceVaultPage() {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Compliance" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  // ONE INSTANT for the whole page, so the requirement summary and the
  // document list cannot disagree about what "today" is — the same reason the
  // submission gate stamps one `asOf` through every check it makes.
  const asOf = new Date();

  let requirements: ComplianceRequirementStatus[];
  let documents: ComplianceDocumentView[];
  let superseded: Awaited<ReturnType<typeof listSupersededComplianceDocuments>>;
  try {
    [requirements, documents, superseded] = await Promise.all([
      getComplianceRequirementStatus(session, { asOf }),
      listComplianceDocuments(session, { asOf }),
      listSupersededComplianceDocuments(session),
    ]);
  } catch (error) {
    // `sales` is on neither half of FR-029g and lands here. Not-found rather
    // than a redirect, for the same reason the bid package gives a `sales`
    // session a 404: a refusal that names a surface tells them it exists.
    if (error instanceof ComplianceDomainError) {
      notFound();
    }
    throw error;
  }

  const mayFile = canFileComplianceDocuments(session.role);
  const designated = requirements.filter((requirement) => requirement.required);
  const unmet = designated.filter((requirement) => !requirement.satisfied);

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        title="Compliance"
        meta={`${documents.length} on file`}
        lede="What this company has on file for a general contractor to ask for, and which of it is in force today. This page is the record; filing and replacing a document is the owner's."
      />

      {unmet.length > 0 && (
        <Notice tone="stamp" heading="A bid cannot be submitted right now" role="alert">
          {unmet.map((requirement) => requirement.label).join(", ")}{" "}
          {unmet.length === 1
            ? "is required to submit a bid and is not in force"
            : "are required to submit a bid and are not in force"}
          .{" "}
          {mayFile ? (
            <>
              File {unmet.length === 1 ? "it" : "them"} in{" "}
              <Link href="/settings/compliance" className="t-link">
                Settings &rarr; Compliance
              </Link>
              .
            </>
          ) : (
            <>An owner or office user files the renewal in Settings &rarr; Compliance.</>
          )}
        </Notice>
      )}

      <TicketBlock title="Required to submit a bid" tone="stock" note={`${designated.length} designated`}>
        <p className="mb-4 max-w-[68ch] text-sm text-ink-soft">
          Only the ticked kinds stop a submission, and which kinds are ticked is a company setting. A certificate of
          insurance does not itself confer additional-insured status, so the endorsement is its own line.
        </p>
        <ul className="ruled">
          {requirements.map((requirement) => (
            <li key={requirement.kind} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-1 py-2">
              <span className="flex min-w-0 items-center gap-2.5 text-sm text-ink">
                <span>{requirement.label}</span>
                {requirement.required ? (
                  <Chip tone="ink">Required to submit</Chip>
                ) : (
                  <Chip tone="pencil">Not designated</Chip>
                )}
              </span>
              <OnFile requirement={requirement} />
            </li>
          ))}
        </ul>
      </TicketBlock>

      <TicketFrame title="On file" note={documents.length > 0 ? `${documents.length}` : undefined}>
        {documents.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>
              Nothing on file yet. Until a document is here, every bid submitted is refused for the kinds designated
              above.
            </Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {documents.map((document) => (
              <li key={document.id} className="px-4 py-2">
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className={`text-sm font-medium ${document.storageKey ? "text-ink" : "pencil-mark"}`}>
                        {document.label}
                      </span>
                      <span className="t-data text-xs text-ink-soft">{document.kindLabel}</span>
                      {document.required && <Chip tone="ink">Required to submit</Chip>}
                      {!document.storageKey && <Chip tone="pencil">No file attached</Chip>}
                    </span>
                    <ExpiryMark document={document} />
                  </summary>

                  <dl className="mt-3 grid gap-x-6 gap-y-1.5 border-t border-rule pt-3 sm:grid-cols-2">
                    <Term label="Issued by" value={document.issuer} />
                    <Term label="Reference" value={document.reference} />
                    <Term label="Issued on" value={document.issuedOn} />
                    <Term label="Expires on" value={document.expiresOn} unfilledAs="does not expire" />
                    <Term label="File" value={document.storageKey} unfilledAs="no file attached" />
                    <Term label="Notes" value={document.notes} />
                  </dl>
                </details>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      {superseded.length > 0 && (
        <TicketFrame title="Replaced" tone="pink" note={`${superseded.length}`}>
          <ul className="ruled" data-density="ledger">
            {superseded.map((document) => (
              <li key={document.id} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-4 py-2">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-sm text-ink">{document.label}</span>
                  <span className="t-data text-xs text-ink-soft">{complianceKindLabel(document.kind)}</span>
                </span>
                <span className="t-data text-xs text-ink-soft">
                  {document.issuedOn ?? "?"} to {document.expiresOn ?? "?"} · replaced{" "}
                  {document.supersededAt ? dateTimeFormatter.format(document.supersededAt) : "?"}
                </span>
              </li>
            ))}
          </ul>
        </TicketFrame>
      )}

      <p className="max-w-[68ch] text-xs text-ink-soft">
        Expiring documents are surfaced at {COMPLIANCE_EXPIRY_THRESHOLD_DAYS.join(", ")} days, to the owner and office
        seats who can file the renewal.{" "}
        {mayFile ? (
          <>
            Filing, replacing and removing happen in{" "}
            <Link href="/settings/compliance" className="t-link">
              Settings &rarr; Compliance
            </Link>
            .
          </>
        ) : (
          <>
            Filing, replacing and removing are the owner&rsquo;s: what this company tells a general contractor about
            its insurance is theirs to state.
          </>
        )}
      </p>
    </div>
  );
}

/** What the vault holds against one kind, in the fewest words that are still actionable. Same wording as the settings sheet, deliberately: two answers to "is it in force" is one too many. */
function OnFile({ requirement }: { requirement: ComplianceRequirementStatus }) {
  if (requirement.onFile === 0) {
    return <span className="t-data text-xs text-ink-soft">nothing on file</span>;
  }
  if (!requirement.satisfied) {
    return (
      <span className="flex items-center gap-2">
        <span className="t-data text-xs text-ink-soft">
          {requirement.onFile} on file, {requirement.onFile === 1 ? "lapsed" : "all lapsed"}
        </span>
        <Stamp tone="red">Expired</Stamp>
      </span>
    );
  }
  return (
    <span className="t-data text-xs text-ink-soft">
      {requirement.onFile} on file
      {requirement.soonestExpiry ? ` · next expires ${requirement.soonestExpiry}` : " · does not expire"}
    </span>
  );
}

/** A stamp for the settled fact (EXPIRED), a written chip for anything still in flight. */
function ExpiryMark({ document }: { document: ComplianceDocumentView }) {
  if (document.expiresOn === null) {
    return <span className="t-data text-xs text-ink-soft">does not expire</span>;
  }
  if (document.expired) {
    return (
      <span className="flex items-center gap-2">
        <span className="t-data text-xs text-ink-soft">{document.expiresOn}</span>
        <Stamp tone="red">Expired</Stamp>
      </span>
    );
  }
  const days = document.daysUntilExpiry ?? 0;
  const warning = days <= Math.max(...COMPLIANCE_EXPIRY_THRESHOLD_DAYS);
  return (
    <span className="flex items-center gap-2">
      <span className="t-data text-xs text-ink-soft">{document.expiresOn}</span>
      {warning && (
        <Chip tone={days <= 7 ? "red" : "ink"}>
          {days === 0 ? "Expires today" : `${days} day${days === 1 ? "" : "s"} left`}
        </Chip>
      )}
    </span>
  );
}

/** A term/value pair. An unfilled blank is graphite on a dashed rule with the state written in words — never an em dash on its own. */
function Term({ label, value, unfilledAs = "not recorded" }: { label: string; value: string | null; unfilledAs?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="t-label text-xs text-ink-soft">{label}</dt>
      <dd className={value ? "t-data text-sm text-ink" : "unfilled t-data text-sm"}>{value ?? unfilledAs}</dd>
    </div>
  );
}
