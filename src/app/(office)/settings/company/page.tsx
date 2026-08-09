import { COMPANY_ASSIGNMENT_RULES, COMPANY_DEPOSIT_TYPES, COMPANY_SIGN_VERIFICATION_MODES } from "@/db/schema/company";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { presignMediaUrl } from "@/integrations/r2";
import { getCompanySettings } from "@/modules/company";
import { updateSettingsAction } from "./actions";
import { LogoUploader } from "./logo-uploader";

interface CompanySettingsPageProps {
  searchParams: Promise<{ error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

/**
 * Company settings (T088, group-I-brief.md binding decision 4):
 * branding/logo, contractor-supplied terms_text (the UPL guardrail —
 * src/modules/proposal's `createProposal` blocks proposal creation, and by
 * extension send, while this is empty or whitespace-only), deposit
 * type/value, tax rate, share-link expiry, ack message template, and
 * lead-assignment rule. `owner_office`-only — enforced by
 * settings/layout.tsx AND again here (belt-and-suspenders, same pattern as
 * settings/price-book/page.tsx).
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
        <h1 className="text-2xl font-semibold">Company settings</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const settings = await getCompanySettings(session);
  const termsConfigured = Boolean(settings.termsText?.trim());
  // Private bucket (review finding 1): logo_url stores the storage key.
  const logoSrc = await presignMediaUrl(session.companyId, settings.logoUrl);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Company settings</h1>
        <p className="text-sm text-foreground/70">Branding, contract terms, deposits, tax, and lead assignment.</p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {!termsConfigured && (
        <p role="alert" className="rounded-default border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          No contract terms configured — proposals cannot be created or sent until you add attorney-approved terms below
          (unauthorized-practice-of-law guardrail).
        </p>
      )}

      <section className="flex flex-col gap-3 rounded-default border border-muted p-4">
        <h2 className="text-lg font-medium">Branding</h2>
        {logoSrc && (
          // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo, no next/image domain config for arbitrary tenant hosts
          <img src={logoSrc} alt="Current logo" className="h-12 w-auto object-contain" />
        )}
        <LogoUploader />
      </section>

      <form action={updateSettingsAction} className="flex flex-col gap-6 rounded-default border border-muted p-4">
        <section className="flex flex-col gap-3">
          <label className={LABEL_CLASS}>
            Company name (shown on proposals)
            <input type="text" name="name" defaultValue={settings.name} required className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Brand color
            <input type="color" name="brandColor" defaultValue={settings.brandColor ?? "#1a1a1a"} className={`${FIELD_CLASS} h-10 w-20 p-1`} />
          </label>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-medium">Contract terms</h2>
          <p className="text-xs text-foreground/70">
            Provide your attorney-approved contract terms — proposals cannot be sent without them. This text is copied
            onto every proposal at creation and never changes retroactively on proposals already created.
          </p>
          <label className={LABEL_CLASS}>
            Terms text
            <textarea name="termsText" defaultValue={settings.termsText ?? ""} rows={10} className={FIELD_CLASS} />
          </label>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          <label className={LABEL_CLASS}>
            Deposit type
            <select name="depositType" defaultValue={settings.depositType ?? ""} className={FIELD_CLASS}>
              <option value="">Not configured</option>
              {COMPANY_DEPOSIT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className={LABEL_CLASS}>
            Deposit value (dollars if flat, percent if percent)
            <input
              type="number"
              step="0.01"
              name="depositValue"
              defaultValue={settings.depositValue == null ? "" : (settings.depositValue / 100).toFixed(2)}
              className={FIELD_CLASS}
            />
          </label>
          <label className={LABEL_CLASS}>
            Tax rate (%)
            <input
              type="number"
              step="0.01"
              name="taxRatePercent"
              defaultValue={settings.taxRateBps == null ? "" : (settings.taxRateBps / 100).toFixed(2)}
              className={FIELD_CLASS}
            />
          </label>
          <label className={LABEL_CLASS}>
            Share-link expiry (days)
            <input type="number" name="proposalExpiryDays" defaultValue={settings.proposalExpiryDays} min={1} required className={FIELD_CLASS} />
          </label>
        </section>

        <section className="flex flex-col gap-3">
          <label className={LABEL_CLASS}>
            Lead acknowledgment message template
            <textarea name="ackMessageTemplate" defaultValue={settings.ackMessageTemplate ?? ""} rows={3} className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Lead assignment rule
            <select name="assignmentRule" defaultValue={settings.assignmentRule ?? ""} className={FIELD_CLASS}>
              <option value="">Not configured</option>
              {COMPANY_ASSIGNMENT_RULES.map((r) => (
                <option key={r} value={r}>
                  {r.replace("_", " ")}
                </option>
              ))}
            </select>
          </label>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-medium">Signature verification</h2>
          <p className="text-xs text-foreground/70">
            How a homeowner proves their identity before e-signing. &ldquo;stub&rdquo; accepts the fixed code 0000 (beta
            only — refused in production unless the deploy explicitly opts in); otp_sms / otp_email send a real
            one-time code to the customer contact on file.
          </p>
          <label className={LABEL_CLASS}>
            Verification mode
            <select name="signVerificationMode" defaultValue={settings.signVerificationMode} className={FIELD_CLASS}>
              {COMPANY_SIGN_VERIFICATION_MODES.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        </section>

        <button type="submit" className={PRIMARY_BUTTON_CLASS}>
          Save settings
        </button>
      </form>
    </div>
  );
}
