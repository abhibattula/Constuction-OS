import { COMPANY_ASSIGNMENT_RULES, COMPANY_DEPOSIT_TYPES, COMPANY_SIGN_VERIFICATION_MODES } from "@/db/schema/company";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { presignMediaUrl } from "@/integrations/r2";
import { getCompanySettings } from "@/modules/company";
import { formatEntries } from "@/modules/opportunity/service-area";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Field, Masthead, Notice, TicketBlock } from "@/app/_ui/ticket";
import { updateSettingsAction } from "./actions";
import { LogoUploader } from "./logo-uploader";

interface CompanySettingsPageProps {
  searchParams: Promise<{ error?: string }>;
}

/**
 * Company settings (T088, group-I-brief.md binding decision 4):
 * branding/logo, contractor-supplied terms_text (the UPL guardrail —
 * src/modules/proposal's `createProposal` blocks proposal creation, and by
 * extension send, while this is empty or whitespace-only), deposit
 * type/value, tax rate, share-link expiry, ack message template, and
 * lead-assignment rule. `owner_office`-only — enforced by
 * settings/layout.tsx AND again here (belt-and-suspenders, same pattern as
 * settings/price-book/page.tsx).
 *
 * Everything on this sheet is printed onto the homeowner's canary copy later,
 * which is why an unset value here reads as an unfilled blank in graphite
 * rather than as a neutral empty field.
 */
export default async function CompanySettingsPage({ searchParams }: CompanySettingsPageProps) {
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
        <Masthead title="Company settings" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const settings = await getCompanySettings(session);
  const termsConfigured = Boolean(settings.termsText?.trim());
  // Private bucket (review finding 1): logo_url stores the storage key.
  const logoSrc = await presignMediaUrl(session.companyId, settings.logoUrl);

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        title="Company settings"
        lede="Branding, contract terms, deposits, tax, and lead assignment."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {!termsConfigured && (
        <Notice tone="stamp" heading="Terms not filled in" role="alert">
          No contract terms configured — proposals cannot be created or sent until you add attorney-approved terms below
          (unauthorized-practice-of-law guardrail).
        </Notice>
      )}

      <TicketBlock title="Letterhead">
        <div className="flex flex-col gap-4">
          {logoSrc && (
            // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo, no next/image domain config for arbitrary tenant hosts
            <img src={logoSrc} alt="Current logo" className="h-12 w-auto self-start object-contain" />
          )}
          <LogoUploader />
        </div>
      </TicketBlock>

      <form action={updateSettingsAction} className="flex flex-col gap-5">
        <TicketBlock title="Identity">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Company name (shown on proposals)">
              <input type="text" name="name" defaultValue={settings.name} required className="t-field" />
            </Field>
            <Field label="Brand color">
              <input
                type="color"
                name="brandColor"
                defaultValue={settings.brandColor ?? "#1a1a1a"}
                className="t-field h-11 w-24 p-1"
              />
            </Field>
          </div>
        </TicketBlock>

        <TicketBlock title="Contract terms">
          <div className="flex flex-col gap-3">
            <p className="max-w-[68ch] text-sm text-ink-soft">
              Provide your attorney-approved contract terms — proposals cannot be sent without them. This text is copied
              onto every proposal at creation and never changes retroactively on proposals already created.
            </p>
            <Field label="Terms text">
              <textarea name="termsText" defaultValue={settings.termsText ?? ""} rows={10} className="t-field" />
            </Field>
          </div>
        </TicketBlock>

        <TicketBlock title="Money">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Deposit type">
              <select name="depositType" defaultValue={settings.depositType ?? ""} className="t-field">
                <option value="">Not configured</option>
                {COMPANY_DEPOSIT_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Deposit value" hintId="deposit-value-hint" hint="Dollars if flat, percent if percent.">
              <input
                type="number"
                step="0.01"
                name="depositValue"
                aria-describedby="deposit-value-hint"
                defaultValue={settings.depositValue == null ? "" : (settings.depositValue / 100).toFixed(2)}
                className="t-field text-right"
              />
            </Field>
            <Field label="Tax rate (%)">
              <input
                type="number"
                step="0.01"
                name="taxRatePercent"
                defaultValue={settings.taxRateBps == null ? "" : (settings.taxRateBps / 100).toFixed(2)}
                className="t-field text-right"
              />
            </Field>
            <Field label="Share-link expiry (days)">
              <input
                type="number"
                name="proposalExpiryDays"
                defaultValue={settings.proposalExpiryDays}
                min={1}
                required
                className="t-field text-right"
              />
            </Field>
          </div>
        </TicketBlock>

        <TicketBlock title="Leads">
          <div className="flex flex-col gap-4">
            <Field label="Lead acknowledgment message template">
              <textarea name="ackMessageTemplate" defaultValue={settings.ackMessageTemplate ?? ""} rows={3} className="t-field" />
            </Field>
            <Field label="Lead assignment rule" className="sm:w-72">
              <select name="assignmentRule" defaultValue={settings.assignmentRule ?? ""} className="t-field">
                <option value="">Not configured</option>
                {COMPANY_ASSIGNMENT_RULES.map((r) => (
                  <option key={r} value={r}>
                    {r.replace("_", " ")}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </TicketBlock>

        <TicketBlock title="Public bid opportunities">
          <div className="flex flex-col gap-4">
            <p className="max-w-[68ch] text-sm text-ink-soft">
              What you bid and where. Both are required before public bid opportunities can be matched — until they are
              filled in, the opportunities page tells you so rather than showing an empty list. Nothing here is shared
              with anyone; it decides which public solicitations are read.
            </p>
            <Field
              label="Trade classification (NAICS)"
              hintId="trade-classification-hint"
              hint="Roofing contractors are 238160. Separate several with commas."
            >
              <input
                type="text"
                name="tradeClassification"
                aria-describedby="trade-classification-hint"
                defaultValue={formatEntries(settings.tradeClassificationCodes)}
                placeholder="238160"
                className="t-field"
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Service area — states"
                hintId="service-area-states-hint"
                hint="Two-letter codes, separated by commas: TX, OK, NM."
              >
                <input
                  type="text"
                  name="serviceAreaStates"
                  aria-describedby="service-area-states-hint"
                  defaultValue={formatEntries(settings.serviceAreaStates)}
                  placeholder="TX"
                  className="t-field"
                />
              </Field>
              <Field
                label="Service area — counties"
                hintId="service-area-counties-hint"
                hint="Written STATE:County, as TX:Bell — the state prefix is required, because Washington County exists in thirty states. The federal source publishes city and state and no county, so a county-only service area matches nothing from it."
              >
                <input
                  type="text"
                  name="serviceAreaCounties"
                  aria-describedby="service-area-counties-hint"
                  defaultValue={formatEntries(settings.serviceAreaCounties)}
                  placeholder="TX:Bell"
                  className="t-field"
                />
              </Field>
            </div>
          </div>
        </TicketBlock>

        <TicketBlock title="Signature verification">
          <div className="flex flex-col gap-3">
            <p className="max-w-[68ch] text-sm text-ink-soft">
              How a homeowner proves their identity before e-signing. &ldquo;stub&rdquo; accepts the fixed code 0000 (beta
              only — refused in production unless the deploy explicitly opts in); otp_sms / otp_email send a real
              one-time code to the customer contact on file.
            </p>
            <Field label="Verification mode" className="sm:w-72">
              <select name="signVerificationMode" defaultValue={settings.signVerificationMode} className="t-field">
                {COMPANY_SIGN_VERIFICATION_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </TicketBlock>

        <button type="submit" className="t-btn-stamp self-start">
          Save settings
        </button>
      </form>
    </div>
  );
}
