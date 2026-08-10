import { LEAD_SOURCES } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Field, Masthead, TicketBlock } from "@/app/_ui/ticket";
import { createManualLeadAction } from "./actions";

interface NewLeadPageProps {
  searchParams: Promise<{ error?: string }>;
}

/**
 * Manual lead creation (T062): staff-logged phone calls (source "manual"),
 * a verbal SMS-consent basis checkbox, and — since a staff member can also
 * be logging a referral or other channel — a source picker.
 *
 * This is a guided surface, so it keeps the tall rule pitch: few blanks, plenty
 * of room, nothing tightened to ledger density. Same grammar as the estimate
 * ledger, two line-heights apart.
 */
export default async function NewLeadPage({ searchParams }: NewLeadPageProps) {
  try {
    await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { error } = await searchParams;

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Masthead
        backHref="/leads"
        backLabel="Leads"
        title="New lead"
        lede="Log a phone call or any other manually-captured inquiry."
      />

      {error && <ErrorNotice heading="Not created">{error}</ErrorNotice>}

      <form action={createManualLeadAction} className="flex flex-col gap-5">
        <TicketBlock title="Who called">
          <div className="flex flex-col gap-4">
            <Field label="Source" className="w-56">
              <select name="source" defaultValue="manual" className="t-field">
                {LEAD_SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {s.replace("_", " ")}
                  </option>
                ))}
              </select>
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Customer name">
                <input type="text" name="primaryName" required className="t-field" />
              </Field>
              <Field label="Phone">
                <input type="tel" name="phone" className="t-field" />
              </Field>
              <Field label="Email">
                <input type="email" name="email" className="t-field" />
              </Field>
            </div>
            <label className="flex items-start gap-2 border border-rule bg-ground-sunk p-3 text-sm text-ink">
              <input type="checkbox" name="verbalSmsConsent" className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                The homeowner verbally agreed to receive SMS updates during this call (records{" "}
                <code className="t-data">sms_consent_basis = &quot;verbal&quot;</code> — leave unchecked if consent was
                not given).
              </span>
            </label>
          </div>
        </TicketBlock>

        <TicketBlock title="Property address">
          <div className="flex flex-col gap-4">
            <Field label="Address line 1">
              <input type="text" name="addressLine1" required className="t-field" />
            </Field>
            <Field label="Address line 2 (optional)">
              <input type="text" name="addressLine2" className="t-field" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="City">
                <input type="text" name="city" required className="t-field" />
              </Field>
              <Field label="State">
                <input type="text" name="state" required className="t-field" />
              </Field>
              <Field label="ZIP">
                <input type="text" name="zip" required className="t-field" />
              </Field>
            </div>
          </div>
        </TicketBlock>

        <TicketBlock title="Call notes">
          <Field label="Notes (optional)">
            <textarea
              name="notes"
              rows={4}
              placeholder="What did they need? Anything the assigned rep should know?"
              className="t-field"
            />
          </Field>
        </TicketBlock>

        <button type="submit" className="t-btn-stamp self-start">
          Create lead
        </button>
      </form>
    </div>
  );
}
