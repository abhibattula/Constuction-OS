import { and, eq, or } from "drizzle-orm";
import { withCompany } from "@/db";
import { appUser } from "@/db/schema/user";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { getCompanySettings } from "@/modules/company";
import { updateMessagingSettingsAction } from "./actions";

interface MessagingSettingsPageProps {
  searchParams: Promise<{ error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

/**
 * Consent-language snippet (T061 binding decision 5: "read-only from
 * docs/ops/10dlc.md contents summarized — hardcode the string, cite the
 * doc"). Verbatim from docs/ops/10dlc.md's "Suggested exact copy for the
 * lead form" section — keep these two in sync if either changes (that doc
 * is the source of truth; this is a read-only display of it).
 */
const CONSENT_SNIPPET =
  "By submitting this form, you agree to receive SMS messages from {company} about your roofing inquiry. " +
  "Message and data rates may apply. Message frequency varies. Reply STOP to unsubscribe, HELP for help. " +
  "See our Privacy Policy and Terms.";

const DEFAULT_ACK_TEMPLATE = "Thanks for reaching out to {{company_name}}! We'll be in touch shortly.";

/** Same substitution src/jobs/lead-created.ts's `renderAckTemplate` performs at send time — duplicated here (a page rendering a preview, not the send path itself) rather than importing from the jobs layer. */
function previewAckTemplate(template: string | null): string {
  const base = template && template.trim().length > 0 ? template : DEFAULT_ACK_TEMPLATE;
  return base.replace(/\{\{\s*company_name\s*\}\}/g, "Acme Roofing").replace(/\{\{\s*customer_name\s*\}\}/g, "Jamie Homeowner");
}

/**
 * Messaging settings (T061, group-M-brief.md binding decision 5):
 * acknowledgment template + live-data preview, Twilio sender number, quiet
 * hours window (non-transactional sends only — ack SMS is transactional
 * and always 24/7 regardless of this window), the "fixed" assignment
 * rule's default assignee, and a read-only consent-language reference.
 * `owner_office`-only — enforced by settings/layout.tsx AND again here,
 * same belt-and-suspenders pattern every other settings page uses.
 */
export default async function MessagingSettingsPage({ searchParams }: MessagingSettingsPageProps) {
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
        <h1 className="text-2xl font-semibold">Messaging settings</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const settings = await getCompanySettings(session);
  const assignableUsers = await withCompany(session.companyId, (tx) =>
    tx
      .select({ id: appUser.id, name: appUser.name, role: appUser.role })
      .from(appUser)
      .where(and(eq(appUser.companyId, session.companyId), or(eq(appUser.role, "sales"), eq(appUser.role, "owner_office"))))
      .orderBy(appUser.name),
  );

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Messaging settings</h1>
        <p className="text-sm text-foreground/70">
          Lead acknowledgment texts, your sender number, quiet hours, and the default lead assignee.
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {!hasIntegration("twilio") && (
        <p role="status" className="rounded-default border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          SMS is not configured for this environment yet — leads will always route to the manual-follow-up flag until
          Twilio credentials are set.
        </p>
      )}

      <form action={updateMessagingSettingsAction} className="flex flex-col gap-6 rounded-default border border-muted p-4">
        <section className="flex flex-col gap-2">
          <label className={LABEL_CLASS}>
            Lead acknowledgment message template
            <textarea
              name="ackMessageTemplate"
              defaultValue={settings.ackMessageTemplate ?? ""}
              rows={3}
              placeholder={DEFAULT_ACK_TEMPLATE}
              className={FIELD_CLASS}
            />
          </label>
          <p className="text-xs text-foreground/60">
            Placeholders: <code>{"{{company_name}}"}</code>, <code>{"{{customer_name}}"}</code>. Preview:
          </p>
          <p className="rounded-default bg-muted p-3 text-sm italic text-foreground/80">
            &ldquo;{previewAckTemplate(settings.ackMessageTemplate)}&rdquo;
          </p>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          <label className={LABEL_CLASS}>
            Sender number (E.164, e.g. +15125550100)
            <input type="text" name="twilioNumber" defaultValue={settings.twilioNumber ?? ""} className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Default assignee (used when assignment rule is &ldquo;fixed&rdquo;)
            <select name="defaultAssigneeUserId" defaultValue={settings.defaultAssigneeUserId ?? ""} className={FIELD_CLASS}>
              <option value="">Not configured</option>
              {assignableUsers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} ({u.role.replace("_", " ")})
                </option>
              ))}
            </select>
          </label>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          <label className={LABEL_CLASS}>
            Quiet hours start — stop sending at
            <input type="time" name="quietHoursStart" defaultValue={settings.quietHoursStart} required className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Quiet hours end — resume sending at
            <input type="time" name="quietHoursEnd" defaultValue={settings.quietHoursEnd} required className={FIELD_CLASS} />
          </label>
        </section>
        <p className="text-xs text-foreground/60">
          Enter the window you do NOT want non-transactional messages sent — e.g. the default 21:00 to 08:00 means
          &ldquo;don&apos;t text between 9pm and 8am.&rdquo; Acknowledgment texts (FR-003) are transactional and
          always send 24/7 regardless of this window.
        </p>

        <button type="submit" className={PRIMARY_BUTTON_CLASS}>
          Save messaging settings
        </button>
      </form>

      <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
        <h2 className="text-lg font-medium">Consent language (reference)</h2>
        <p className="text-xs text-foreground/60">
          From docs/ops/10dlc.md — the compliant disclosure shown on the hosted lead form near the phone field.
          Read-only here; edit the source doc to change it.
        </p>
        <p className="rounded-default bg-muted p-3 text-sm text-foreground/80">{CONSENT_SNIPPET}</p>
      </section>
    </div>
  );
}
