import {
  COMPLIANCE_DOCUMENT_KINDS,
  COMPLIANCE_EXPIRY_THRESHOLD_DAYS,
  complianceKindLabel,
} from "@/db/schema/compliance";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  getComplianceRequirementStatus,
  listComplianceDocuments,
  listSupersededComplianceDocuments,
  type ComplianceDocumentView,
  type ComplianceRequirementStatus,
} from "@/modules/compliance";
import { dateTimeFormatter } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import {
  deleteComplianceDocumentAction,
  fileComplianceDocumentAction,
  setBidRequiredDocumentKindsAction,
  supersedeComplianceDocumentAction,
} from "./actions";

interface CompliancePageProps {
  searchParams: Promise<{ error?: string }>;
}

/**
 * The compliance vault (T097, US4, FR-030 to FR-032a) — the documents a
 * general contractor demands before they will take a bid.
 *
 * WHY THE FIRST BLOCK ON THIS PAGE IS THE DESIGNATION AND NOT THE DOCUMENTS.
 * Migration 0056 is the moment `submitBid` starts giving a real answer: until
 * it landed the gate refused on every company because there was no store, and
 * from here a company that has designated kinds is checked against what it
 * actually holds. A submission that silently starts refusing, for a reason
 * nobody surfaced, is the worst way for a contractor to learn that. So the
 * page opens with the two facts side by side — what is required, and what is
 * on file against it — and every row says which of the two it is short of.
 *
 * THE PENCIL RULE, APPLIED LITERALLY (DESIGN.md). A document recorded without
 * its PDF is not an error and is not hidden: it is a blank somebody has not
 * filled in, so it renders in graphite on a dashed rule with the words "no
 * file attached" beside it. A lapsed document is a settled bad fact, which is
 * what a stamp is for, and EXPIRED is on the reserved list. Everything still
 * in flight — "expires in 12 days" — is a written chip, never a stamp.
 *
 * ONE STAMP-RED ACTION on the surface: filing a document. Replacing one is an
 * ink action beside the document it replaces, and removing one is a struck
 * red-pen line, because it is the destructive path and the vault's whole
 * argument is that history survives.
 */
export default async function CompliancePage({ searchParams }: CompliancePageProps) {
  // Wrapped like every other settings page: settings/layout.tsx is the real
  // access-control boundary, but `next build` can attempt a static render
  // with zero env vars, so a forbidden throw here must resolve to an empty
  // render rather than fail the build.
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { error } = await searchParams;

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
  const [requirements, documents, superseded] = await Promise.all([
    getComplianceRequirementStatus(session, { asOf }),
    listComplianceDocuments(session, { asOf }),
    listSupersededComplianceDocuments(session),
  ]);

  const designated = requirements.filter((requirement) => requirement.required);
  const unmet = designated.filter((requirement) => !requirement.satisfied);

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        title="Compliance"
        meta={`${documents.length} on file`}
        lede="Proof of insurance, the additional-insured endorsement, your W-9 and your licence — the paperwork a general contractor asks for before they will take your number. What is designated below is checked every time a bid is submitted."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {/* The transition, stated. A contractor whose submissions start
          refusing must be able to find out why in one place, and it is this
          one. */}
      {unmet.length > 0 && (
        <Notice tone="stamp" heading="A bid cannot be submitted right now" role="alert">
          {unmet.map((requirement) => requirement.label).join(", ")}{" "}
          {unmet.length === 1 ? "is required to submit a bid and is not in force" : "are required to submit a bid and are not in force"}
          . File {unmet.length === 1 ? "it" : "them"} below, or take {unmet.length === 1 ? "it" : "them"} off the
          designated list if your general contractors do not ask for {unmet.length === 1 ? "it" : "them"}.
        </Notice>
      )}

      {/* --- FR-032a: what blocks a submission ------------------------------ */}
      <TicketBlock title="Required to submit a bid" tone="stock" note={`${designated.length} designated`}>
        <p className="mb-4 max-w-[68ch] text-sm text-ink-soft">
          Only the kinds you tick here stop a submission. Untick them all and nothing about compliance will block a
          bid — which is the right setting if your general contractors do not ask. A certificate of insurance does
          not itself confer additional-insured status, so the endorsement is its own line.
        </p>
        <form action={setBidRequiredDocumentKindsAction} className="flex flex-col gap-3">
          <ul className="ruled">
            {requirements.map((requirement) => (
              <li key={requirement.kind} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-1 py-2">
                <label className="flex min-w-0 items-center gap-2.5 text-sm text-ink">
                  <input
                    type="checkbox"
                    name="requiredKinds"
                    value={requirement.kind}
                    defaultChecked={requirement.required}
                    className="h-4 w-4"
                  />
                  <span>{requirement.label}</span>
                </label>
                <OnFile requirement={requirement} />
              </li>
            ))}
          </ul>
          <div className="flex justify-end">
            <button type="submit" className="t-btn">
              Save designation
            </button>
          </div>
        </form>
      </TicketBlock>

      {/* --- the vault ------------------------------------------------------ */}
      <TicketFrame title="On file" note={documents.length > 0 ? `${documents.length}` : undefined}>
        {documents.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>
              Nothing on file yet. Until a document is here, every bid you submit is refused for the kinds you
              designated above.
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

                  <div className="mt-3 flex flex-col gap-4 border-t border-rule pt-3">
                    <dl className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                      <Term label="Issued by" value={document.issuer} />
                      <Term label="Reference" value={document.reference} />
                      <Term label="Issued on" value={document.issuedOn} />
                      <Term label="Expires on" value={document.expiresOn} unfilledAs="does not expire" />
                      <Term label="File" value={document.storageKey} unfilledAs="no file attached" />
                      <Term label="Notes" value={document.notes} />
                    </dl>

                    <DocumentForm
                      action={supersedeComplianceDocumentAction}
                      idPrefix={`supersede-${document.id}`}
                      hiddenName="supersedesId"
                      hiddenValue={document.id}
                      heading="File the replacement"
                      hint="The document above stays on the record with its dates — what cover was in force, and when — and stops answering for this requirement."
                      defaultKind={document.kind}
                      submitLabel="Replace"
                    />

                    <form action={deleteComplianceDocumentAction} className="flex items-center justify-between gap-3">
                      <p className="max-w-[68ch] text-xs text-ink-soft">
                        Removing is for a document that should never have been filed. A lapsed one is replaced, not
                        deleted — the record of what was in force is what a general contractor asks for after a claim.
                      </p>
                      <input type="hidden" name="complianceDocumentId" value={document.id} />
                      <button type="submit" className="t-btn-void shrink-0" aria-label={`Remove ${document.label}`}>
                        Remove
                      </button>
                    </form>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      {/* --- filing a new one ---------------------------------------------- */}
      <TicketBlock title="File a document" tone="stock">
        <DocumentForm
          action={fileComplianceDocumentAction}
          idPrefix="file"
          heading={null}
          hint="Leave the expiry blank for anything that does not lapse, such as a W-9."
          submitLabel="File document"
          primary
        />
      </TicketBlock>

      {/* --- what was in force before -------------------------------------- */}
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
        Expiring documents are surfaced at {COMPLIANCE_EXPIRY_THRESHOLD_DAYS.join(", ")} days, once per document per
        threshold — a warning repeated every morning is a warning people learn to skip.
      </p>
    </div>
  );
}

/** What the vault holds against one designated kind, in the fewest words that are still actionable. */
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

/**
 * The expiry state of one document.
 *
 * A stamp for the settled fact (EXPIRED), a written chip for anything still
 * in flight (DESIGN.md: "Anything still in flight is a written chip, not a
 * stamp"), and the days remaining in words rather than as a colour.
 */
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

/**
 * The one form shape, used for filing and for replacing.
 *
 * Deliberately one component: a replacement that could not record an issuer
 * or an endorsement's form number would push a contractor back into email,
 * and two forms that drift apart is how that happens.
 */
function DocumentForm({
  action,
  idPrefix,
  hiddenName,
  hiddenValue,
  heading,
  hint,
  defaultKind,
  submitLabel,
  primary = false,
}: {
  action: (formData: FormData) => Promise<void>;
  /** This form is drawn once per document plus once for filing, so every hint id it mints has to be its own. */
  idPrefix: string;
  hiddenName?: string;
  hiddenValue?: string;
  heading?: string | null;
  hint?: string;
  defaultKind?: string;
  submitLabel: string;
  primary?: boolean;
}) {
  return (
    <form action={action} className="flex flex-col gap-3">
      {hiddenName && hiddenValue ? <input type="hidden" name={hiddenName} value={hiddenValue} /> : null}
      {heading ? <h3 className="t-label">{heading}</h3> : null}
      {hint ? <p className="max-w-[68ch] text-xs text-ink-soft">{hint}</p> : null}
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Kind" className="min-w-[14rem]">
          <select name="kind" defaultValue={defaultKind ?? "insurance_certificate"} className="t-field">
            {COMPLIANCE_DOCUMENT_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {complianceKindLabel(kind)}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Name"
          className="min-w-[16rem] flex-1"
          hintId={`${idPrefix}-label-hint`}
          hint="What you call it — a GC asks for the policy, not the category."
        >
          <input type="text" name="label" required aria-describedby={`${idPrefix}-label-hint`} className="t-field" />
        </Field>
        <Field label="Issued by" className="min-w-[12rem]">
          <input type="text" name="issuer" className="t-field" />
        </Field>
        <Field label="Reference" className="w-44" hintId={`${idPrefix}-reference-hint`} hint="Policy or licence number.">
          <input type="text" name="reference" aria-describedby={`${idPrefix}-reference-hint`} className="t-field" />
        </Field>
        <Field label="Issued on" className="w-40">
          <input type="date" name="issuedOn" className="t-field" />
        </Field>
        <Field label="Expires on" className="w-40">
          <input type="date" name="expiresOn" className="t-field" />
        </Field>
        <Field
          label="File reference"
          className="min-w-[16rem] flex-1"
          hintId={`${idPrefix}-storage-key-hint`}
          hint="The uploaded file's key, if you have one."
        >
          <input type="text" name="storageKey" aria-describedby={`${idPrefix}-storage-key-hint`} className="t-field" />
        </Field>
        <Field label="Notes" className="min-w-[16rem] flex-1">
          <input type="text" name="notes" className="t-field" />
        </Field>
        <button type="submit" className={primary ? "t-btn-stamp" : "t-btn"}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
