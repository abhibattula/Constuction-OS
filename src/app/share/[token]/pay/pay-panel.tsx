"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { loadStripe, type Stripe, type StripeElements } from "@stripe/stripe-js";

interface PayPanelProps {
  token: string;
  publishableKey: string;
  amountCents: number;
}

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:opacity-50";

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
 */
export function PayPanel({ token, publishableKey, amountCents }: PayPanelProps) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stripeRef = useRef<Stripe | null>(null);
  const elementsRef = useRef<StripeElements | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function init(): Promise<void> {
      try {
        const response = await fetch(`/api/share/${encodeURIComponent(token)}/pay`, { method: "POST" });
        const body: { clientSecret?: string; accountId?: string; error?: string } = await response.json().catch(() => ({}));
        if (!response.ok || !body.clientSecret || !body.accountId) {
          throw new Error(body.error ?? "Could not start the payment — try again.");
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

  if (phase === "submitted") {
    return (
      <p role="status" className="rounded-default border border-accent/40 bg-accent/5 p-3 text-sm text-foreground">
        Payment submitted — confirming now. This page will update automatically.
      </p>
    );
  }

  return (
    <section className="flex flex-col gap-3 rounded-default border border-muted p-4">
      <div ref={containerRef} />
      {phase === "loading" && <p className="text-sm text-foreground/60">Loading payment form…</p>}
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
      {phase !== "error" && (
        <button type="button" onClick={handleSubmit} disabled={phase !== "ready" && phase !== "submitting"} className={PRIMARY_BUTTON_CLASS}>
          {phase === "submitting" ? "Paying…" : `Pay ${currency.format(amountCents / 100)}`}
        </button>
      )}
    </section>
  );
}
