"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Announce, FieldError, Outcome, useFocusOnError } from "@/app/_ui/live";
import { Field } from "@/app/_ui/ticket";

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
 *
 * The consent paragraph's wording is TCPA-bound and reproduced verbatim from
 * docs/ops/10dlc.md; this pass restyled the type around it and changed not one
 * word of it.
 *
 * Polish audit I13/I14: the submit failure is tied to the FIELD focus returns
 * to (review P-5 — it used to be described by the `<form>`, which is not
 * inherited by descendants and left the announcement to nothing at all), it is
 * announced from a live region mounted before it exists, and the thank-you is
 * written into a second region that was likewise mounted first and then takes
 * focus.
 */
export function LeadFormClient({ companySlug, companyName }: LeadFormClientProps) {
  const [status, setStatus] = useState<"idle" | "submitting" | "done" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const errorId = useId();

  useFocusOnError(firstFieldRef, error);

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

  return (
    <div className="flex flex-col gap-4">
      <Announce>
        {status === "done" ? (
          <Outcome className="border-2 border-ink bg-canary-wash px-4 py-5">
            <p className="t-display text-2xl">Thanks — we received your request.</p>
            <p className="mt-2 text-sm text-ink">{companyName} will be in touch shortly.</p>
          </Outcome>
        ) : null}
      </Announce>

      {status !== "done" && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-5">
          {/* Honeypot — visually hidden, never focusable, never filled by a real visitor. */}
          <div aria-hidden="true" className="absolute left-[-9999px] h-0 w-0 overflow-hidden">
            <label>
              Company website
              <input type="text" name="companyWebsite" tabIndex={-1} autoComplete="off" />
            </label>
          </div>

          {/* Mounted from first render and filled later, matching pay-panel —
              a region injected in the same paint as its content announces
              unreliably, and this is a visitor's only signal that the button
              they just pressed did nothing. */}
          <Announce assertive>
            {error ? (
              <div className="border border-stamp bg-stamp-wash px-3 py-2.5">
                <FieldError id={errorId}>{error}</FieldError>
              </div>
            ) : null}
          </Announce>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              {/* The description belongs on the control focus lands on, not on
                  the <form>: descriptions are element-scoped and are not
                  inherited by descendants, so a screen-reader user heard
                  "Name, edit, required" and nothing about the failure. */}
              <input
                ref={firstFieldRef}
                type="text"
                name="name"
                required
                autoComplete="name"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                className="t-field t-tap"
              />
            </Field>
            <Field label="Phone">
              <input type="tel" name="phone" required autoComplete="tel" className="t-field t-tap" />
            </Field>
            <Field label="Email (optional)" className="sm:col-span-2">
              <input type="email" name="email" autoComplete="email" className="t-field t-tap" />
            </Field>
          </div>

          <fieldset className="flex flex-col gap-3 border border-rule p-3">
            <legend className="t-label px-1">Property address</legend>
            <Field label="Address line 1">
              <input type="text" name="line1" required autoComplete="address-line1" className="t-field t-tap" />
            </Field>
            <Field label="Address line 2 (optional)">
              <input type="text" name="line2" autoComplete="address-line2" className="t-field t-tap" />
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="City">
                <input type="text" name="city" required autoComplete="address-level2" className="t-field t-tap" />
              </Field>
              <Field label="State">
                <input type="text" name="state" required autoComplete="address-level1" className="t-field t-tap" />
              </Field>
              <Field label="ZIP">
                <input type="text" name="zip" required autoComplete="postal-code" className="t-field t-tap" />
              </Field>
            </div>
          </fieldset>

          <Field label="What do you need? (optional)">
            <input type="text" name="jobType" placeholder="e.g. full roof replacement, repair" className="t-field t-tap" />
          </Field>
          <Field label="Anything else? (optional)">
            <textarea name="notes" rows={3} className="t-field" />
          </Field>

          {/* TCPA-bound. Wording is verbatim from docs/ops/10dlc.md — restyled,
              never reworded. */}
          <label className="flex items-start gap-3 border border-rule bg-ground-sunk p-3 text-xs leading-relaxed text-ink">
            <input type="checkbox" name="smsConsent" className="mt-0.5 h-5 w-5 shrink-0" />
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
              <a href="/privacy-policy" className="t-link">
                Privacy Policy
              </a>{" "}
              and{" "}
              <a href="/terms" className="t-link">
                Terms
              </a>
              .
            </span>
          </label>

          <button type="submit" disabled={status === "submitting"} className="t-btn-stamp t-tap w-full sm:w-auto sm:self-start">
            {status === "submitting" ? "Submitting…" : "Request a quote"}
          </button>
        </form>
      )}
    </div>
  );
}
