import { and, eq, or } from "drizzle-orm";
import { withCompany } from "@/db";
import { appUser } from "@/db/schema/user";
import { AuthError, requireRole } from "@/lib/auth";
import { smsConsentDisclosure } from "@/lib/consent-copy";
import { hasIntegration } from "@/lib/env";
import { getCompanySettings } from "@/modules/company";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Field, Masthead, Notice, TicketBlock } from "@/app/_ui/ticket";
import { updateMessagingSettingsAction } from "./actions";

interface MessagingSettingsPageProps {
  searchParams: Promise<{ error?: string }>;
}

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
 *
 * The template preview is printed on CANARY: it is a rehearsal of what lands
 * on the customer's copy, and the world reserves canary for exactly that.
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
        <Masthead title="Messaging settings" />
        <Blanks lines={3}>Database is not configured.</Blanks>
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
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        title="Messaging settings"
        lede="Lead acknowledgment texts, your sender number, quiet hours, and the default lead assignee."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {!hasIntegration("twilio") && (
        <Notice tone="pencil" heading="SMS not wired up" role="status">
          SMS is not configured for this environment yet — leads will always route to the manual-follow-up flag until
          Twilio credentials are set.
        </Notice>
      )}

      <form action={updateMessagingSettingsAction} className="flex flex-col gap-5">
        <TicketBlock title="Acknowledgment text">
          <div className="flex flex-col gap-3">
            <Field
              label="Message template"
              hintId="ack-template-hint"
              hint="Placeholders: {{company_name}}, {{customer_name}}."
            >
              <textarea
                name="ackMessageTemplate"
                aria-describedby="ack-template-hint"
                defaultValue={settings.ackMessageTemplate ?? ""}
                rows={3}
                placeholder={DEFAULT_ACK_TEMPLATE}
                className="t-field"
              />
            </Field>
            <figure className="border border-edge bg-canary-wash">
              <figcaption className="t-label border-b border-edge bg-canary px-3 py-1.5 text-band-ink">
                What the homeowner receives
              </figcaption>
              <p className="t-data px-3 py-2.5 text-sm text-ink">{previewAckTemplate(settings.ackMessageTemplate)}</p>
            </figure>
          </div>
        </TicketBlock>

        <TicketBlock title="Sender">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Sender number" hintId="sender-number-hint" hint="E.164, e.g. +15125550100.">
              <input
                type="text"
                name="twilioNumber"
                defaultValue={settings.twilioNumber ?? ""}
                aria-describedby="sender-number-hint"
                className="t-field"
              />
            </Field>
            <Field
              label="Default assignee"
              hintId="default-assignee-hint"
              hint={"Used when the assignment rule is “fixed”."}
            >
              <select
                name="defaultAssigneeUserId"
                defaultValue={settings.defaultAssigneeUserId ?? ""}
                aria-describedby="default-assignee-hint"
                className="t-field"
              >
                <option value="">Not configured</option>
                {assignableUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} ({u.role.replace("_", " ")})
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </TicketBlock>

        <TicketBlock title="Quiet hours">
          <div className="flex flex-col gap-3">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Stop sending at">
                <input type="time" name="quietHoursStart" defaultValue={settings.quietHoursStart} required className="t-field" />
              </Field>
              <Field label="Resume sending at">
                <input type="time" name="quietHoursEnd" defaultValue={settings.quietHoursEnd} required className="t-field" />
              </Field>
            </div>
            <p className="max-w-[68ch] text-sm text-ink-soft">
              Enter the window you do NOT want non-transactional messages sent — e.g. the default 21:00 to 08:00 means
              &ldquo;don&apos;t text between 9pm and 8am.&rdquo; Acknowledgment texts (FR-003) are transactional and
              always send 24/7 regardless of this window.
            </p>
          </div>
        </TicketBlock>

        <button type="submit" className="t-btn-stamp self-start">
          Save messaging settings
        </button>
      </form>

      <TicketBlock title="Consent language (reference)" tone="pink" note="Record copy">
        <div className="flex flex-col gap-3">
          <p className="max-w-[68ch] text-sm text-ink-soft">
            The exact disclosure printed beside the consent checkbox on your hosted lead form — below the notes
            field, above the submit button. This is the wording to put in your A2P 10DLC campaign application:
            carriers check what you file against what the form actually says. Read-only here, and read from the
            form&apos;s own copy, so the two cannot fall out of step.
          </p>
          <p className="t-data border border-edge bg-ground-raised px-3 py-2.5 text-sm text-ink">
            {smsConsentDisclosure(settings.name)}
          </p>
        </div>
      </TicketBlock>
    </div>
  );
}
