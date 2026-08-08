<!--
Sync Impact Report
- Version change: 1.0.0 → 1.0.1 (PATCH, 2026-08-08): clarified AI quality gate wording —
  acceptance threshold standardized to "at least 80% (≥80%)" (was ambiguous ">80%") to match
  spec SC-002 and launch gates; eval-set floor clarified to "≥30 verified roofs before public
  launch, grown from design-partner data with explicit partner consent" (was "30–50" with no
  timing). No principle semantics changed.
- Prior: (template) → 1.0.0 (initial ratification, 2026-08-08)
- Modified principles: n/a (Quality & Performance Standards wording only)
- Added sections: Core Principles (7), Quality & Performance Standards, Development Workflow & Legal Guardrails, Governance
- Removed sections: none
- Templates: ✅ .specify/templates/plan-template.md (generic Constitution Check gate — compatible)
             ✅ .specify/templates/spec-template.md (no constitution references)
             ✅ .specify/templates/tasks-template.md (no constitution references)
- Follow-up TODOs: none
-->

# Construction OS Constitution

## Core Principles

### I. One Connected Data Model — Enter Once, Reuse Everywhere
Every module MUST read and write the shared record spine
(Company → Customer → Property → Lead → Estimate → Proposal → Contract → Project →
Field/Money records). No module may keep a private copy of a shared entity. A feature
that requires the user to re-key data that already exists in the system is
non-compliant and MUST be redesigned. Properties are permanent records that accrete
history across projects.

### II. AI Drafts, Humans Approve (NON-NEGOTIABLE)
Every AI output MUST be stored as an `ai_event` carrying model, inputs hash,
confidence, sources, and review state, and MUST be labeled as AI-generated until a
human verifies it. Estimates, contracts, change orders, invoices, and any
customer-facing legal or financial document MUST NOT be sent without explicit human
approval. AI MUST enforce the same role permissions as the UI. The product MUST NOT
make legal or insurance-coverage determinations, and MUST NOT invent measurements,
prices, or contract terms. Every AI flow MUST degrade to a fully working manual path.

### III. The Money Path Ships First
Build priority follows the revenue workflow: lead → estimate → proposal → e-sign →
deposit → invoice → QuickBooks. A module not on the money path is deferred until the
path is solid end-to-end. Every slice MUST ship to real users and be chargeable;
"big-bang" launches of unshipped breadth are prohibited.

### IV. Field-First Simplicity
Field surfaces MUST work one-handed, in sunlight, with gloves: minimum 48px touch
targets, at most 3 taps to any capture action, camera and voice as primary inputs,
English/Spanish selectable, and visible offline/sync status. Field workers MUST NOT
need a training manual; voice and camera replace typing wherever possible.

### V. Embed Commodities, Build Differentiators
E-signature, payments, financing, SMS, measurement reports, and the accounting ledger
are integrations (Dropbox Sign, Stripe Connect, Wisetack, Twilio, QuickMeasure/Roofr,
QuickBooks Online), never in-house builds; QuickBooks remains the books of record.
Building a commodity capability in-house requires written justification in the plan's
Complexity Tracking. Engineering effort concentrates on what nobody ships: calibrated
AI estimating, construction memory, voice-first capture, profitability intelligence.

### VI. Construction Memory From Day One
Every completed job MUST write actuals (`job_actuals`) alongside its original estimate
lines, and every AI disposition (accepted / edited / rejected) MUST be logged. This
learning loop is the product's moat: it is never optional telemetry, and no feature
may bypass it. Seeded/industry baseline data MUST be labeled as such and never
presented as the contractor's own numbers.

### VII. Data Portability & Contractor Trust
Free, structured export of all customer data is a contractual guarantee. Contractor
pipeline/pricing data MUST NOT be sold or disclosed to suppliers, carriers, or
manufacturers. All money/legal records carry an immutable audit trail (who, what,
when, previous value). Tenant isolation is enforced at the database layer (RLS on
company_id). Cross-tenant benchmarking requires explicit opt-in with minimum-cohort
suppression.

## Quality & Performance Standards

- Interactions: p75 < 100 ms; optimistic UI for writes; route changes prefetched;
  skeletons (never spinners) and only when > 300 ms.
- Animation: transform/opacity only, 60 fps, `prefers-reduced-motion` respected; one
  orchestrated signature moment per surface, not scattered effects.
- Accessibility: WCAG AA contrast (sunlight legibility demands it), visible keyboard
  focus, responsive to 360 px.
- AI quality gate: a golden estimate eval set (at least 30 verified roofs before public
  launch; grown from design-partner data with explicit partner consent) runs on every
  prompt/model change; an AI estimating flow may default-on only when at least 80% (≥80%)
  of its drafted lines survive human review unedited.
- Testing: TDD on all money math (estimates, invoices, payments); Playwright e2e on
  the golden workflow (lead → paid deposit); contract tests against integration
  sandboxes. Integrations are queued, retried, idempotent, with user-visible sync
  status — silent failure on money data is a release blocker.

## Development Workflow & Legal Guardrails

- Features flow through Spec-Kit: /speckit-specify → clarify → plan → tasks →
  implement, on feature branches (git extension hooks handle branching/commits).
- UI work follows the Impeccable contract: PRODUCT.md and DESIGN.md as authority,
  direction contract in the root layout, detector + finish review before ship.
- Legal guardrails (release blockers): no claim-negotiation features or marketing
  (UPPA); TCPA/A2P 10DLC compliance for all SMS; two-party consent defaults for any
  recording; no money transmission (processor-held funds only); contractors supply
  their own contract templates (no unauthorized practice of law).

## Governance

This constitution supersedes all other development practices. Amendments require a
documented change, a semantic version bump (MAJOR: principle removal/redefinition;
MINOR: new principle or material expansion; PATCH: clarification), and an updated
Sync Impact Report. Every /speckit-plan run MUST pass the Constitution Check gate
against these principles; violations require explicit justification in Complexity
Tracking or a redesign. Runtime development guidance lives in CLAUDE.md.

**Version**: 1.0.1 | **Ratified**: 2026-08-08 | **Last Amended**: 2026-08-08
