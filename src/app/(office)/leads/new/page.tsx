import Link from "next/link";
import { LEAD_SOURCES } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { createManualLeadAction } from "./actions";

interface NewLeadPageProps {
  searchParams: Promise<{ error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

/**
 * Manual lead creation (T062): staff-logged phone calls (source "manual"),
 * a verbal SMS-consent basis checkbox, and — since a staff member can also
 * be logging a referral or other channel — a source picker.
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
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <Link href="/leads" className="text-sm text-accent underline underline-offset-2 hover:no-underline">
          &larr; Leads
        </Link>
        <h1 className="text-2xl font-semibold">New lead</h1>
        <p className="text-sm text-foreground/70">Log a phone call or any other manually-captured inquiry.</p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <form action={createManualLeadAction} className="flex flex-col gap-6 rounded-default border border-muted p-4">
        <label className={LABEL_CLASS}>
          Source
          <select name="source" defaultValue="manual" className={FIELD_CLASS}>
            {LEAD_SOURCES.map((s) => (
              <option key={s} value={s}>
                {s.replace("_", " ")}
              </option>
            ))}
          </select>
        </label>

        <section className="grid gap-4 sm:grid-cols-2">
          <label className={LABEL_CLASS}>
            Customer name
            <input type="text" name="primaryName" required className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Phone
            <input type="tel" name="phone" className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Email
            <input type="email" name="email" className={FIELD_CLASS} />
          </label>
        </section>

        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="verbalSmsConsent" className="mt-0.5" />
          <span>
            The homeowner verbally agreed to receive SMS updates during this call (records{" "}
            <code>sms_consent_basis = &quot;verbal&quot;</code> — leave unchecked if consent was not given).
          </span>
        </label>

        <fieldset className="flex flex-col gap-3 rounded-default border border-muted p-3">
          <legend className="px-1 text-sm font-medium">Property address</legend>
          <label className={LABEL_CLASS}>
            Address line 1
            <input type="text" name="addressLine1" required className={FIELD_CLASS} />
          </label>
          <label className={LABEL_CLASS}>
            Address line 2 (optional)
            <input type="text" name="addressLine2" className={FIELD_CLASS} />
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className={LABEL_CLASS}>
              City
              <input type="text" name="city" required className={FIELD_CLASS} />
            </label>
            <label className={LABEL_CLASS}>
              State
              <input type="text" name="state" required className={FIELD_CLASS} />
            </label>
            <label className={LABEL_CLASS}>
              ZIP
              <input type="text" name="zip" required className={FIELD_CLASS} />
            </label>
          </div>
        </fieldset>

        <label className={LABEL_CLASS}>
          Call notes (optional)
          <textarea name="notes" rows={4} placeholder="What did they need? Anything the assigned rep should know?" className={FIELD_CLASS} />
        </label>

        <button type="submit" className={PRIMARY_BUTTON_CLASS}>
          Create lead
        </button>
      </form>
    </div>
  );
}
