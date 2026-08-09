# Product

<!-- impeccable:product-schema 1 -->

<!-- Product truth source: docs/superpowers/specs/2026-08-08-construction-os-design.md
     (approved by founder section-by-section, 2026-08-08) and
     specs/001-estimate-to-cash/spec.md. No live interview round was run for this
     record; the founder-approved design doc is the answer record. Facts below are
     confirmed founder decisions unless marked [inferred]. -->

## Platform

web

## Users

- **Primary: owners and estimators of US roofing companies, 3–100 employees.** They run
  sales and estimating personally or with a small office staff. Their job in this product:
  turn an address into a reviewed, priced, branded proposal in minutes, then get it signed
  and get the deposit paid. They are pros — fast with numbers, suspicious of software that
  hides how a price was reached, burned by per-seat pricing and data hostage-taking.
- **Salespeople** at the same companies: work leads, run the pipeline, send proposals.
- **Homeowners** (secondary, no account): receive a share-link proposal on their phone,
  compare Good/Better/Best, ask a question, sign, and pay a deposit in one sitting.
- **Crews** (Phase 2 field PWA): photo/voice capture on the roof — gloves, sunlight, one hand.
  Roughly a third of the field workforce is Spanish-first.

## Product Purpose

An AI-native operating system for US roofing contractors, replacing a fragmented 6–9 tool
stack with one connected platform across Lead → Estimate → Proposal → Contract → Project →
Invoice → Payment. The current slice (001-estimate-to-cash) is the sales money path:
lead intake with instant response, customer/property records, aerial measurement,
AI-drafted estimate calibrated to the contractor's own price book with per-line confidence
and one-tap correction, Good/Better/Best proposal, e-signature, deposit payment.
Success: first paying customers within 6–12 months; screenshots strong enough to sell in
PLG cold outreach ("send me an address, get a finished proposal in 10 minutes").

## Positioning

- **The platform that learns your numbers.** Estimate-vs-actual capture from job one
  (construction memory) is the moat; no incumbent or funded startup closes that loop.
- **AI drafts, cites, and never finalizes.** Every AI line carries confidence, a source
  label (measurement report / price book / labeled industry baseline), and a review state.
  Humans approve everything that touches money or legal documents. Fully-automatic
  estimates are the documented trust-killer (Handoff, Houzz Pro); draft-then-verify is
  the retention pattern. The verification UX, not the model, is the product.
- **The business model is a differentiator:** flat published pricing, unlimited free field
  seats, free structured export, migration-as-a-service — each inverts a documented
  incumbent complaint, and incumbents can only copy it by cannibalizing themselves.
- **Signature moment (UX thesis; final form decided in the world workshop):** *the estimate
  assembles itself* — address in → aerial imagery reveal → measurement lines draw over the
  roof → estimate lines stream in with confidence chips the estimator taps to verify.
  This moment is also the sales demo.

## Operating Context

Truck cabs, job trailers, kitchen-table sales calls, supplier counters, phones in sunlight.
The audience's daily visual vernacular: aerial/satellite measurement reports, chalk lines
and snapped string, shingle-course geometry and roof-plane facets, storm-radar maps, plan
sheets with title blocks and revision clouds, the foreman's clipboard and carbon-copy
triplicate forms, tape measures and speed squares and pitch gauges, OSHA/ANSI safety-signal
color systems, supplier counter tickets and packing slips, weather almanacs.

**Three surfaces, three modes (founder-decided):**
- **Office web = Operate.** Task completion first; brand lives in precise details.
  Light theme first (desk / truck-laptop daylight scene); dark later.
- **Field PWA = Operate, harsh scene** (not built yet; Phase 2). Sunlight, gloves, one
  hand: high-contrast light UI, ≥48px targets, ≤3 taps to any capture, camera/voice
  dominant, EN/ES toggle, visible offline/sync state. Nothing else on screen.
- **Customer share-link = Persuade.** The homeowner decides here (approve/sign/pay):
  professional, reassuring, photo-forward; actions unmissable; doubles as the
  contractor's marketing surface. Mobile-first.

**Home = the answer, not a menu:** each role lands on its briefing ("What needs
attention") with direct actions; navigation exists for wandering, the briefing for working.

## Capabilities and Constraints

- Slice 1 (current): leads + speed-to-lead texting, customers/properties, measurement
  recording, price-book import, AI estimate draft with per-line confidence/source/edit,
  manual estimate builder (AI is never load-bearing), G/B/B proposal, share-link
  view/select/question/sign (OTP step), Stripe deposit, structured export.
- Invite-only beta; founder creates company accounts; billing handled outside the product.
- Stack: Next.js monolith, Tailwind v4 + shadcn/ui base, Postgres/Drizzle with RLS.
  Current tokens in `src/app/globals.css` are explicit placeholders awaiting the world.
- **Performance budget (a commitment, not adjectives):** p75 interaction < 100 ms;
  optimistic UI; prefetched routes + View Transitions; skeletons only past 300 ms; 60 fps
  transform/opacity animation; `prefers-reduced-motion` respected; dense tables
  virtualized; global ⌘K command palette accepting natural language; AI output always streams.
- **Adaptive density (founder-decided):** calm guided surfaces by default; dense,
  keyboard-fast tables where pros live (estimates, pipeline, job costing).
- Legal guardrails: no claim-negotiation features or marketing (UPPA); AI findings labeled
  "Potential — requires verification"; contractors supply their own contract templates.

## Brand Commitments

- **Blank-slate brand.** "Construction OS" is a placeholder; **naming is open** and is
  part of the design work. No logo, no legacy palette, no inherited identity.
- **Distinctive identity, founder-decided:** one real aesthetic risk, disciplined
  execution. Looking like the incumbents is failure: dense blue-grey enterprise CRM
  (AccuLynx, JobNimbus), friendly SaaS pastel (Buildertrend, Roofr), utilitarian
  gray tables (Contractor Foreman).
- No AI-default looks (cream+serif+terracotta; near-black+acid accent; broadsheet
  hairlines) unless the chosen world genuinely calls for one.
- **Copy from the contractor's side of the screen:** "Send proposal", never "Submit".
  Plain trade language; no software jargon, no hype, no gamification.
- Boldness spent in one place; quality floor everywhere else.
- Final visual world is chosen by the founder from the workshop's decision round.

## Evidence on Hand

- No customers, testimonials, case studies, or benchmarks yet — **never fabricate them.**
- Market research: `docs/research/2026-08-08-market-research.md` (10-agent study; churn
  window, pricing complaints, AI trust patterns are citable as market facts).
- Approved design doc: `docs/superpowers/specs/2026-08-08-construction-os-design.md`.
- Feature spec: `specs/001-estimate-to-cash/spec.md`.
- Demonstration data (sample estimates, roofs, price books) may be authored at full
  fidelity and labeled synthetic; commercial claims (prices, customers, benchmarks,
  capabilities the product lacks) stay uninventable.

## Product Principles

1. **Draft, cite, verify.** AI output always shows confidence + source + review state and
   is always correctable in one tap; the human's approval is the product's spine.
2. **The estimate assembles itself, visibly.** The core mechanism is theater worth
   watching — and it is also the sales demo, so it must screenshot and screen-record well.
3. **Never waste a pro's motion.** Nothing retyped that the system already knows;
   keyboard-fast dense tables where the work lives; sub-100ms feel.
4. **The homeowner decides on their phone.** The share link is a persuasion surface and
   the contractor's storefront; it must make a 3–100-person roofing company look like the
   most professional bid on the kitchen table.
5. **Trust is structural.** Flat pricing, free export, visible sync state, honest labels
   ("industry baseline — calibrates to your numbers"); silent failure on money data is a
   release blocker.

## What Would Make a Polished Result Feel Wrong

- Looking like the category: blue-grey enterprise CRM density, friendly SaaS pastel,
  or generic gray admin tables. If a roofer can't tell the screenshot from AccuLynx or
  Buildertrend, the identity failed regardless of craft.
- Softness or cuteness. This audience reads mascots, pastels, rounded-everything and
  playful illustration as software built for someone else.
- AI mystique: sparkle icons, "magic" language, purple gradients, or any output that
  hides where a number came from. Confidence must read like an inspection tag, not a vibe.
- Timidity wearing "professional" as an excuse: a restrained neutral shell with one blue
  accent is the placeholder we already have, not a decision.
- Aesthetic risk spent everywhere at once — the founder asked for ONE real risk,
  disciplined; a costume that slows down an estimator violates Operate mode.
- Any invented testimonial, customer logo, benchmark, or price.

## Accessibility & Inclusion

- WCAG AA minimum across surfaces; visible focus everywhere; responsive to 360 px.
- Share link: mobile-first, works one-handed, primary action unmissable.
- Field surface (Phase 2): ≥48 px targets, high-contrast light UI for direct sunlight,
  EN/ES from day one.
- `prefers-reduced-motion` respected; the signature moment must have a reduced version.
