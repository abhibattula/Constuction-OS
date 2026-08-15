"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { loadStripe, type Stripe, type StripeElements } from "@stripe/stripe-js";
import { money } from "@/app/_ui/format";
import { Announce, FieldError, Outcome } from "@/app/_ui/live";
import { explainShareFailure, shareFailureSentence, type ShareApiError } from "../failure";

const START_ATTEMPT = {
  couldNot: "start the payment",
  retry: "Reload the page and try again. Nothing has been charged.",
} as const;

interface PayPanelProps {
  token: string;
  publishableKey: string;
  amountCents: number;
}

type Phase = "loading" | "ready" | "submitting" | "submitted" | "error";

/**
 * Stripe Payment Element (T051): a client-only Elements mount for a
 * direct-charge PaymentIntent (card + ACH both offered — the element itself
 * picks which fields to show). Loaded ONLY when the parent server page
 * (page.tsx) already confirmed Stripe is configured — this component
 * assumes `publishableKey` is real and never renders a fallback state of
 * its own (that honest-unavailable branch lives entirely in the server
 * page, per group-L-brief.md's NATIVE-FALLBACK NOTE).
 *
 * Money authority stays server-side throughout: `amountCents` here is
 * DISPLAY ONLY (server-rendered from src/modules/payment/pay.ts); the
 * actual PaymentIntent amount was already fixed by the server when it was
 * created (`POST /api/share/[token]/pay`, called on mount below) — this
 * component never sends an amount to Stripe itself.
 *
 * Polish audit I13/I14: a decline is announced assertively (a homeowner must
 * not sit on a failed card), the message is tied to the payment form through
 * `aria-describedby`, and the "submitted, confirming now" outcome is written
 * into a live region that already existed and then takes focus.
 */
export function PayPanel({ token, publishableKey, amountCents }: PayPanelProps) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stripeRef = useRef<Stripe | null>(null);
  const elementsRef = useRef<StripeElements | null>(null);
  const errorId = useId();

  useEffect(() => {
    let cancelled = false;

    async function init(): Promise<void> {
      try {
        const response = await fetch(`/api/share/${encodeURIComponent(token)}/pay`, { method: "POST" });
        const body: ShareApiError & { clientSecret?: string; accountId?: string } = await response
          .json()
          .catch(() => ({}));
        if (!response.ok || !body.clientSecret || !body.accountId) {
          // `PayDomainError` carries codes this page can say something useful
          // about — already_paid, concurrent_attempt, connect_not_ready — and
          // its terminal messages end in "(current state: X)" (review P-14).
          throw new Error(shareFailureSentence(explainShareFailure(body, START_ATTEMPT)));
        }

        const stripe = await loadStripe(publishableKey, { stripeAccount: body.accountId });
        if (cancelled) return;
        if (!stripe) {
          throw new Error("Could not load the payment form — try again.");
        }
        const elements = stripe.elements({ clientSecret: body.clientSecret });
        const paymentElement = elements.create("payment");
        if (containerRef.current) {
          paymentElement.mount(containerRef.current);
        }
        stripeRef.current = stripe;
        elementsRef.current = elements;
        if (!cancelled) setPhase("ready");
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not start the payment — try again.");
          setPhase("error");
        }
      }
    }

    void init();
    return () => {
      cancelled = true;
    };
    // Runs once per mount — a fresh PayPanel instance (new `key`) is the
    // intended way to retry after an error, matching src/app/share/
    // [token]/sign-panel.tsx's per-step-state convention.
  }, [token, publishableKey]);

  // Poll while a just-submitted payment is confirming server-side (the
  // Stripe webhook, not this client, is the source of truth for
  // succeeded/processing/failed — src/jobs/payments.ts) — same bounded
  // poll shape as payment-status-poller.tsx's `processing` case.
  useEffect(() => {
    if (phase !== "submitted") return;
    let attempts = 0;
    const interval = setInterval(() => {
      attempts += 1;
      router.refresh();
      if (attempts >= 12) clearInterval(interval);
    }, 3000);
    return () => clearInterval(interval);
  }, [phase, router]);

  async function handleSubmit(): Promise<void> {
    const stripe = stripeRef.current;
    const elements = elementsRef.current;
    if (!stripe || !elements) return;

    setPhase("submitting");
    setError(null);

    const result = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: `${window.location.origin}/share/${encodeURIComponent(token)}/pay` },
      redirect: "if_required",
    });

    if (result.error) {
      setError(result.error.message ?? "Payment failed — check your details and try again.");
      setPhase("ready");
      return;
    }

    setPhase("submitted");
  }

  return (
    <section aria-labelledby="pay-panel" className="border border-edge bg-ground-raised">
      <h2 id="pay-panel" className="t-label border-b border-rule bg-ground-sunk px-4 py-2">
        Card or bank transfer
      </h2>

      <div className="flex flex-col gap-3 px-4 py-4">
        <Announce assertive>
          {phase === "submitted" ? (
            <Outcome className="border border-ink bg-ground-sunk px-3 py-2.5 text-sm text-ink">
              Payment submitted — confirming now. This page will update automatically.
            </Outcome>
          ) : error ? (
            <div className="border border-stamp bg-stamp-wash px-3 py-2.5">
              <FieldError id={errorId}>{error}</FieldError>
            </div>
          ) : null}
        </Announce>

        {phase !== "submitted" && (
          <>
            <div ref={containerRef} aria-describedby={error ? errorId : undefined} />
            {phase === "loading" && <p className="text-sm text-ink-soft">Loading payment form…</p>}
            {phase !== "error" && (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={phase !== "ready" && phase !== "submitting"}
                className="t-btn-stamp t-tap w-full"
              >
                {phase === "submitting" ? "Paying…" : `Pay ${money(amountCents)}`}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
