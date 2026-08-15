# Construction OS — Product & Platform Design

**Date:** 2026-08-08 · **Status:** Approved by founder (section-by-section, brainstorming session)
**Evidence base:** `docs/research/2026-08-08-market-research.md` (10-agent market research, Aug 2026)
**Source visions:** `construction_os_complete_spec.md` (127 sections), `OS DEF SPECS.txt` (90 sections)

## 0. Context & decisions

Construction OS is an AI-native operating system for US roofing contractors and small/mid-size
general contractors, replacing the fragmented 6–9 tool stack ($500–1,200/mo) with one connected
platform across the full lifecycle: Lead → Inspection → Estimate → Proposal → Contract → Project →
Field → Materials → Invoicing → Payment → Closeout → Warranty.

Founder decisions:
- **Startup for the US market**; solo founder + AI tooling; no US contractor network yet;
  success = first paying customers within 6–12 months.
- **Roofing + small companies first**, expanding later toward the entire civil/construction field.
- **Approach C: broad OS MVP** — the full connected OS vision, de-risked as **one data model
  built and shipped in revenue-ordered slices**, charging from Slice 1. (Research recommended a
  narrower wedge; the founder chose the broad OS knowingly — the slice sequencing is the mitigation.)
- Blank-slate brand ("Construction OS" is a placeholder); **distinctive** visual identity;
  **adaptive density** UI.

Research verdicts the design builds on:
- The AI-native all-in-one for 3–100-employee roofing/GC is **unclaimed whitespace** (Aug 2026).
- **Construction memory** (estimate→actual learning) is the deepest defensible moat; no vendor
  closes that loop; incumbents' per-seat pricing structurally starves them of field data.
- Winning AI pattern is **draft-then-verify with citations**; fully-automatic estimates destroy
  trust (Handoff, Houzz Pro evidence).
- The business model is itself a differentiator: flat pricing, unlimited free field seats, free
  export, migration-as-a-service — each inverts a documented incumbent complaint.
- A 2026–27 churn window is open (CoConstruct sunset Apr 2027, Buildertrend renewal hikes,
  AccuLynx add-on resentment).

## 1. Scope & module map (MVP)

Eight module groups on one shared database (★ = additions the source specs missed, from research):

1. **Core** — company setup; users with 4 roles at launch (Owner/Office, Sales, Crew, Customer);
   customers; properties (permanent, history-accreting); leads/pipeline.
   ★ Migration importer (CSV + QuickBooks history + price books). ★ Free structured export as a
   contractual guarantee.
2. **Sales** — inspections (photo/checklist); measurement ordering via API (GAF QuickMeasure /
   Roofr; bundled allowance, never marked up); **AI estimating** calibrated to the contractor's
   imported price book with per-line confidence/source/one-tap correction; estimate builder;
   Good/Better/Best proposals; embedded e-sign; contracts (contractor-supplied templates).
   ★ Speed-to-lead instant auto-text. ★ Wisetack financing offer in every proposal.
3. **Production** — projects auto-created on signed contract; crew calendar + weather flags;
   tasks; GPS-auto-filed photos; voice daily logs (EN/ES); change orders as signed addenda with
   photo evidence.
4. **Money** — deposit/progress/final invoices; Stripe Connect payments (card/ACH); basic job
   costing (estimate vs actual); QuickBooks Online sync (one-way at launch, two-way fast-follow).
   ★ Unlimited two-way texting included. No native ledger — QuickBooks stays the books.
5. **Insurance (roofing)** — claim record; ★ supplement tracking (line items, status, follow-ups,
   recovered-$ reporting); evidence packaging. **Documentation and comparison only — never claim
   negotiation** (UPPA guardrail).
6. **Customer** — share-link project page (status, photos, schedule, invoices; approve/sign/pay);
   grows into the full portal in Phase 2.
7. **AI layer** — assistant ("What needs my attention?"); role-specific daily briefing; drafting
   (messages, summaries, follow-ups); photo auto-classification; **silent estimate-vs-actual
   capture from job one** (construction memory seed). Every output carries confidence + sources +
   review state.
8. **Platform** — global search; notifications; audit trail; templates; document storage.

**Explicitly out of MVP (Phase 2+):** RFIs/submittals/drawings/takeoffs (GC pack), native CV roof
measurement, AI phone receptionist, canvassing, commissions, equipment/fleet, native offline app
(v1 is PWA with upload queue), marketplaces, multi-branch, 15-role RBAC.

## 2. Architecture

- **One TypeScript monolith** (Next.js) in a monorepo, serving office web UI, field PWA, and
  customer share-links; background worker for AI pipelines and integration syncs.
- **Postgres** with `company_id` row-level security for tenant isolation; pgvector for AI
  search/RAG in the same database.
- **Field surface v1 = PWA**: camera capture, streamed voice, IndexedDB upload queue. Native
  React Native/Expo app with true offline sync is Phase 2.
- **Managed job queue** for AI generation, photo classification, QBO sync, webhooks — UI never
  waits on a model.
- **AI on the Claude API**: Sonnet-tier for high-volume extraction/drafting/classification;
  Opus-tier for estimate reasoning; structured JSON outputs into `ai_event` records.
- **Embedded services (build none):** Stripe Connect, Wisetack, Twilio (A2P 10DLC), Dropbox Sign,
  QuickBooks Online, QuickMeasure/Roofr reports, NWS weather, Google Maps geocoding.
- Hosting: Vercel + Neon (or single VPS) + S3/R2 media; Sentry + PostHog. Infra < $200/mo
  pre-revenue.

## 3. Data model & AI governance

Spine: `Company → Customer → Property → Lead → Estimate(→EstimateLine) → Proposal → Contract →
Project → {ScheduleItem, Task, DailyLog, Photo, ChangeOrder, Claim(→Supplement)} → Invoice →
Payment (→QBO link)`.

- **EstimateLine** is the atomic unit: quantities, unit costs (material/labor/sub/equipment),
  markup, margin, plus `confidence`, `source`, `review_state`.
- **`ai_event`**: model, inputs hash, output, confidence, citations, disposition
  (accepted/edited/rejected). Serves as audit trail, AI-quality metric, and memory training signal.
- **`job_actuals`**: on project close, actuals (QBO costs + logged hours/materials) are written
  against original estimate lines. Silent in v1; powers calibrated estimating in Phase 3. This
  table is the moat.
- Immutable signed documents; soft-delete + audit everywhere.
- Governance (constitution Principle II): AI drafts and cites; humans approve all money/legal
  documents; AI findings labeled "Potential — requires verification"; AI respects role
  permissions; every AI flow has a manual fallback.

## 4. Build sequence (slices ship to real users; charging starts at Slice 1)

| Slice | Weeks | Contents | Exit |
|---|---|---|---|
| 0 Foundations | 1–2 | Monorepo, auth/orgs/4 roles, company setup, spine schema, CI, Sentry | Deployed skeleton |
| 1 Sales money path | 3–8 | Leads + speed-to-lead, customers/properties, measurement ordering, price-book import, AI estimate (confidence/edit), G/B/B proposal, e-sign, Stripe deposit | Private beta; first dollars; outreach demo ("address → proposal in 10 min") |
| 2 Production | 9–14 | Project auto-create, crew calendar + weather, tasks, GPS photos, voice daily logs (EN/ES), change orders | Field capture live |
| 3 Money | 15–20 | Invoices, payment tracking, QBO sync, basic job costing + `job_actuals`, share-link page, Wisetack | Lead→paid loop closed |
| 4 Insurance + intelligence | 21–26 | Claim + supplement tracking, AI assistant + daily briefing, search, notifications, migration importer + export guarantee | **Public launch mo 6–7** |

**Phase 2 (mo 7–15):** native mobile + offline sync, deeper voice capture, distributor ordering
(SRS SIPS → Beacon → ABC), AI receptionist embed, canvassing, commissions, reviews/reputation,
homeowner instant-quote widget, full portal, materials lifecycle, Verisk ESX certification start,
payments take-rate scale-up.
**Phase 3 (mo 16–30):** construction-memory products (calibrated estimating, profitability/risk
engines, opt-in benchmarks), native AI roof measurement (licensed imagery + patent counsel),
AI plan analysis/takeoffs, WIP/lien waivers/sub payments; **GC pack activates** (RFIs, submittals,
plan rooms, bid leveling, pay apps).
**Phase 4 (yr 3+):** expansion across the wider civil/construction field (exterior trades →
remodelers → light commercial), marketplaces/network effects only after adoption.

**GTM from month 2:** cold outreach powered by the Slice-1 demo; Reddit/Facebook roofing
communities; SEO on churn keywords ("AccuLynx alternative", "Buildertrend price increase");
CoConstruct/Buildertrend refugee campaign (free migration); founding pricing locked; Roofing
Insights review push after 10+ happy customers. Target: paying customers by month 4–6, 10–20 by
month 12.

## 5. Business model & quality bars

**Pricing:** published, flat, month-to-month. Founding $99–149/mo (locked), then ~$299/$499/$699
tiers. **Unlimited users — field seats free forever** (also feeds the moat); unlimited texting;
measurement allowance at cost; free export; free migration. Fintech layer: ~1% payments take +
financing referrals.

**AI quality:** golden estimate eval set (30–50 verified roofs) on every prompt/model change;
default-on gate = >80% of AI lines survive review unedited; wizard-of-Oz shadow estimates with
first 10 prospects; weekly `ai_event` disposition dashboard.

**Error handling:** AI never load-bearing (manual paths always work); integrations queued,
retried, idempotent, visible sync status — silent failure on money data is a release blocker;
field capture queues offline, nothing lost on bad signal.

**Testing:** TDD on money math; Playwright e2e on the golden workflow (lead → paid deposit);
contract tests against sandbox APIs; AI eval suite in CI.

## 6. UI & design direction

Decisions: blank-slate brand (naming is part of design); **distinctive** identity — one real
aesthetic risk, disciplined execution (screenshots must sell in PLG outreach); **adaptive
density** — calm guided surfaces by default, dense keyboard-fast tables where pros live
(estimates, pipeline, job costing).

**Surface modes (Impeccable):**
- **Office web = Operate.** Task completion first; brand in precise details; light theme first
  (desk/truck-laptop daylight scene), dark later.
- **Field PWA = Operate, harsh scene.** Sunlight, gloves, one hand: high-contrast light UI,
  ≥48px targets, ≤3 taps to any capture, camera/voice dominant, EN/ES toggle, visible
  offline/sync state. Nothing else on screen.
- **Customer share-link = Persuade.** The homeowner decides here (approve/sign/pay):
  professional, reassuring, photo-forward; actions unmissable; doubles as the contractor's
  marketing surface.

**"Smooth, fast, interactive, immersive" as budget, not adjectives:** p75 interaction < 100 ms;
optimistic UI; prefetched routes + View Transitions; skeletons only past 300 ms; 60 fps
transform/opacity animation; `prefers-reduced-motion` respected; dense tables virtualized;
global ⌘K command palette accepting natural language (the AI command center as an interaction
primitive, not a chatbot page); AI output always streams.

**Signature moment (UX thesis; final form decided in the world workshop):** *the estimate
assembles itself* — address in → aerial imagery reveal → measurement lines draw over the roof →
estimate lines stream in with confidence chips the estimator taps to verify. This moment is also
the sales demo.

**Home = the answer, not a menu:** each role lands on its briefing ("What needs attention") with
direct actions; navigation exists for wandering, the briefing exists for working.

**Design process contract (runs at start of Slice 1 UI work):**
1. `impeccable init` → PRODUCT.md (product truth, audience, brand commitments, naming).
2. New-world workshop (`new-work.md`): derive 7 candidate visual worlds from the audience's real
   world — raw material: chalk lines/snapped string, shingle-course geometry, plan sheets/title
   blocks, aerial imagery, storm-radar maps, foreman's clipboard/carbon-copy forms, tape-measure
   and level markings, safety-signal color systems, supplier counter-ticket vernacular — run the
   mandatory `concept-seed.mjs` roll, present the decision page with sketches; **founder picks
   the world**.
3. Direction contract comment in the root layout; `craft-floor.md` before UI edits; `detect.mjs`
   after UI changes; finish-reviewer + documenter agents at the end → DESIGN.md written from the
   built world.
4. frontend-design guardrails: no AI-default looks (cream+serif+terracotta, near-black+acid
   accent, broadsheet hairlines) unless the chosen world genuinely calls for one; typography with
   a point of view; copy from the contractor's side of the screen ("Send proposal", never
   "Submit"); boldness spent in one place; quality floor: responsive to 360 px, visible focus,
   WCAG AA.

## 7. Legal guardrails (release blockers)

No claim-negotiation features or marketing (UPPA; state-by-state counsel before storm workflow
ships; geo-gate aggressive features). TCPA/A2P 10DLC for all SMS. Two-party consent defaults for
any recording; no voiceprints (BIPA). Contractors supply their own attorney-approved contract
templates. No money transmission — processor-held funds only. Free-export guarantee doubles as
the privacy posture; never sell contractor data to suppliers/carriers/manufacturers.

## 8. Risks & kill-tests (~$30k total, run alongside Slices 0–1)

1. Wizard-of-Oz shadow estimates with 10 roofers — proceed only if >80% of AI lines survive
   review. 2. Migration offer to 50 churn-pool contractors — <5 LOIs ⇒ reposition as wedge tool.
3. Bilingual voice daily-log prototype with 5 crews — measure week-4 daily active use.
4. Written volume pricing from measurement providers + margin model. 5. Count design partners
   asking for RFIs in 6 months (prediction ~0 ⇒ GC pack stays Phase 3).
