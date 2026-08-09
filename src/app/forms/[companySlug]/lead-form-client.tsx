"use client";

import { useState, type FormEvent } from "react";

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:opacity-60";

interface LeadFormClientProps {
  companySlug: string;
  companyName: string;
}

/**
 * Hosted lead form (T058): client component so it can POST to the JSON API
 * route and show an inline "thank you" state without a full navigation —
 * the page shell around this (page.tsx) is server-rendered and carries no
 * tenant-sensitive data beyond name/logo (contracts/api.md).
 *
 * SMS consent checkbox is DELIBERATELY not `required` (docs/ops/10dlc.md:
 * "Consent must not be a condition of purchase/service") — the form
 * submits successfully whether it's checked or not; unchecked just routes
 * the lead into FR-003's manual-follow-up branch instead of an ack text.
 * The honeypot field is visually hidden and unreachable by tab order —
 * real visitors never see or fill it.
 */
export function LeadFormClient({ companySlug, companyName }: LeadFormClientProps) {
  const [status, setStatus] = useState<"idle" | "submitting" | "done" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("submitting");
    setError(null);

    const form = new FormData(event.currentTarget);
    const body = {
      name: String(form.get("name") ?? ""),
      phone: String(form.get("phone") ?? ""),
      email: String(form.get("email") ?? ""),
      address: {
        line1: String(form.get("line1") ?? ""),
        line2: String(form.get("line2") ?? ""),
        city: String(form.get("city") ?? ""),
        state: String(form.get("state") ?? ""),
        zip: String(form.get("zip") ?? ""),
      },
      jobType: String(form.get("jobType") ?? ""),
      notes: String(form.get("notes") ?? ""),
      smsConsent: form.get("smsConsent") === "on",
      honeypot: String(form.get("companyWebsite") ?? ""),
    };

    try {
      const response = await fetch(`/api/forms/${encodeURIComponent(companySlug)}/leads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        setError(payload?.error ?? "Something went wrong — please try again.");
        setStatus("error");
        return;
      }
      setStatus("done");
    } catch {
      setError("Something went wrong — please try again.");
      setStatus("error");
    }
  }

  if (status === "done") {
    return (
      <div role="status" className="rounded-default border border-emerald-300 bg-emerald-50 p-6 text-sm text-emerald-900">
        <p className="font-medium">Thanks — we received your request.</p>
        <p className="mt-1 text-emerald-800">{companyName} will be in touch shortly.</p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4 rounded-default border border-muted p-6">
      {/* Honeypot — visually hidden, never focusable, never filled by a real visitor. */}
      <div aria-hidden="true" className="absolute left-[-9999px] h-0 w-0 overflow-hidden">
        <label>
          Company website
          <input type="text" name="companyWebsite" tabIndex={-1} autoComplete="off" />
        </label>
      </div>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <label className={LABEL_CLASS}>
        Name
        <input type="text" name="name" required className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Phone
        <input type="tel" name="phone" required className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Email (optional)
        <input type="email" name="email" className={FIELD_CLASS} />
      </label>

      <fieldset className="flex flex-col gap-2 rounded-default border border-muted p-3">
        <legend className="px-1 text-sm font-medium">Property address</legend>
        <label className={LABEL_CLASS}>
          Address line 1
          <input type="text" name="line1" required className={FIELD_CLASS} />
        </label>
        <label className={LABEL_CLASS}>
          Address line 2 (optional)
          <input type="text" name="line2" className={FIELD_CLASS} />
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
        What do you need? (optional)
        <input type="text" name="jobType" placeholder="e.g. full roof replacement, repair" className={FIELD_CLASS} />
      </label>
      <label className={LABEL_CLASS}>
        Anything else? (optional)
        <textarea name="notes" rows={3} className={FIELD_CLASS} />
      </label>

      <label className="flex items-start gap-2 text-xs text-foreground/70">
        <input type="checkbox" name="smsConsent" className="mt-0.5" />
        <span>
          By checking this box, you agree to receive SMS messages from {companyName} about your roofing inquiry.
          Message and data rates may apply. Message frequency varies. Reply STOP to unsubscribe, HELP for help. See
          our{" "}
          {/* Placeholder link targets (code review fix round 1, IMPORTANT 7)
              — docs/ops/10dlc.md:80's suggested copy requires these two
              links; this app has no per-company privacy-policy/terms URL
              field yet, so these point at company-neutral, documented
              placeholder routes. FOUNDER ACTION before public launch: wire
              real destinations (either real pages at these paths, or swap
              in per-company URLs once that settings field exists) — see
              docs/ops/10dlc.md's status tracker. */}
          <a href="/privacy-policy" className="underline underline-offset-2">
            Privacy Policy
          </a>{" "}
          and{" "}
          <a href="/terms" className="underline underline-offset-2">
            Terms
          </a>
          .
        </span>
      </label>

      <button type="submit" disabled={status === "submitting"} className={BUTTON_CLASS}>
        {status === "submitting" ? "Submitting…" : "Request a quote"}
      </button>
    </form>
  );
}
