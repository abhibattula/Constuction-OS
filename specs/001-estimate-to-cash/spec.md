# Feature Specification: Estimate-to-Cash Sales Money Path

**Feature Branch**: `001-estimate-to-cash`
**Created**: 2026-08-08
**Status**: Draft
**Input**: User description: "Slice 1 of the approved Construction OS design (docs/superpowers/specs/2026-08-08-construction-os-design.md): the roofing sales money path — lead intake with instant response, customer/property records, aerial measurement ordering, AI-drafted estimate calibrated to the contractor's price book with per-line confidence and editing, Good/Better/Best proposal, e-signature, and deposit payment."

## Clarifications

### Session 2026-08-08

- Q: How do companies get into the product and pay for it during this slice? → A: Invite-only;
  founder creates company accounts for design partners; subscriptions billed manually outside the
  product. In-product self-serve signup and subscription billing are out of scope for this slice.
- Q: Which job types does AI estimate drafting cover in this slice? → A: Full roof replacements
  only (measurement-driven). Repairs are estimated manually using saved templates/assemblies; the
  AI acceptance gate (SC-002) is measured on replacement estimates.
- Q: What identity confirmation is required before a homeowner signs? → A: Build the signing flow
  with a one-time-code step from day one, but during the invite-only beta the step runs in stub
  mode accepting the fixed test code "0000" (no real delivery). Real one-time-code delivery must
  be enabled before public launch; the signature audit trail always records which verification
  mode was used.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Address to send-ready proposal in minutes (Priority: P1)

A roofing contractor (owner, estimator, or salesperson) enters a property address (usually from a
new lead), orders an aerial roof measurement from within the system, and receives an AI-drafted,
line-item estimate priced from their own imported price book. Every AI-drafted line shows a
confidence level and where its numbers came from (measurement report, price book, or labeled
industry baseline). The estimator reviews, corrects any line with one tap, chooses which lines go
into Good / Better / Best packages, and generates a branded proposal — without re-typing anything
that already exists in the system.

**Why this priority**: This is the product's reason to exist and its sales demo ("send me an
address, get a finished proposal in minutes"). Nothing else in the slice matters if this journey
is weak. It also starts the estimate-vs-actual data loop that becomes the long-term moat.

**Independent Test**: Can be fully tested by entering a real address with a sample price book and
producing a reviewed, send-ready proposal — no homeowner interaction, payments, or lead source
required.

**Acceptance Scenarios**:

1. **Given** a company with an imported price book, **When** the estimator records a roof
   measurement for a valid US address (manual or photo-assisted entry in this slice; provider
   report ordering once the provider partnership is enabled), **Then** a measurement report is
   attached to the property record and its quantities (area, squares, pitch, edge lengths, waste
   suggestion) are available to the estimate without manual transcription.
2. **Given** a completed measurement, **When** the estimator requests an AI draft, **Then** a
   line-item estimate is produced where every line shows quantity, unit, unit cost, markup,
   customer price, a confidence indicator, and a source label — and no line claims certainty the
   system does not have.
3. **Given** an AI-drafted estimate, **When** the estimator edits any quantity, price, or line,
   **Then** totals recalculate immediately and the edit is recorded as a human disposition on
   that line.
4. **Given** a reviewed estimate, **When** the estimator builds a proposal, **Then** they can
   assign lines/upgrades to Good / Better / Best options and the proposal renders with company
   branding, scope, options, price, payment schedule, and terms.
5. **Given** the AI service is unavailable, **When** the estimator works on an estimate, **Then**
   the full manual estimate builder works end-to-end (AI is never load-bearing).

---

### User Story 2 - Homeowner approves, signs, and pays a deposit from their phone (Priority: P2)

The homeowner receives a link to a professional proposal page, compares the Good / Better / Best
options, picks one, asks a question if needed, signs electronically, and pays the deposit — all
from their phone in one sitting. The contractor sees every step (viewed, option selected, signed,
paid) as it happens.

**Why this priority**: This closes the money loop — the difference between a quoting tool and an
operating system. Deposit collection is the moment revenue becomes real and is the strongest
retention proof for the founding cohort.

**Independent Test**: Can be tested with any manually created proposal by completing the
view → select → sign → pay journey on a mobile device, with payment in a sandbox.

**Acceptance Scenarios**:

1. **Given** a sent proposal, **When** the homeowner opens the link on a phone, **Then** the
   proposal renders cleanly with options, photos (if attached), price, and a single clear
   primary action.
2. **Given** an open proposal, **When** the homeowner selects an option and signs, **Then** the
   signature is captured with a tamper-evident audit trail (who, when, what document version),
   and the contract price reflects the selected option.
3. **Given** a signed contract with a required deposit, **When** the homeowner pays by card or
   bank transfer, **Then** the payment is recorded against the job, a receipt is delivered, and
   the contractor is notified.
4. **Given** any step (viewed / selected / signed / paid), **When** it occurs, **Then** the
   contractor sees the status change on the lead/deal without refreshing or asking.
5. **Given** a proposal, **When** financing is enabled for the company, **Then** the homeowner
   sees a monthly-payment financing option and can start a prequalification without leaving the
   page — with no impact on the cash flow if declined.

---

### User Story 3 - No lead waits: instant response and a living pipeline (Priority: P3)

A homeowner submits an inquiry (web form, inbound text, or manual entry — phone calls are logged
by staff as manual entries). Within moments, consented leads get a professional acknowledgment
text and the rest are flagged for immediate follow-up; the lead appears in the company pipeline
with source, property, and next-step, and moves through stages (new → contacted → inspection →
estimating → proposal sent → negotiation → won/lost) as work happens — automatically wherever
the system already knows the answer.

**Why this priority**: Speed-to-lead is a documented, named lost-revenue pain ("they called back
the next morning instead of that afternoon") with no strong incumbent. It also feeds Stories 1–2
with real leads, but those stories are fully testable without it.

**Independent Test**: Can be tested by creating a lead through each intake channel and verifying
the acknowledgment message, pipeline placement, and automatic stage transitions.

**Acceptance Scenarios**:

1. **Given** a new lead from any source, **When** it is created, **Then** — if it has a textable
   number and a recorded consent basis — an acknowledgment text is sent within 2 minutes (24/7)
   using the company's name and configurable message; otherwise the assigned user is flagged for
   immediate manual follow-up within the same window; in both cases the lead is assigned per
   company rules.
2. **Given** an inbound text reply from the homeowner, **When** it arrives, **Then** it lands in
   a unified conversation thread on the lead, visible to the assigned user.
3. **Given** a lead whose proposal was sent, **When** the homeowner signs and pays, **Then** the
   lead's stage updates automatically without manual dragging.
4. **Given** a duplicate-looking lead (same phone/email/address), **When** it is created,
   **Then** the system suggests a merge with the existing customer/property and a human confirms.

---

### User Story 4 - Bring your numbers with you: price book and history import (Priority: P4)

During onboarding, the contractor imports their price book (materials, labor rates, assemblies)
and optionally historical customers/jobs from spreadsheets or their previous system. From that
moment, AI estimates price from *their* numbers — never from unlabeled generic data — and they
can export everything they ever enter, free, in structured formats.

**Why this priority**: Company-calibrated pricing is the trust unlock for Story 1 (generic-data
estimates are the documented failure mode of competitors), and the export guarantee is the
stated anti-lock-in differentiator. It is last only because a built-in starter price book
(clearly labeled industry baseline) lets Stories 1–3 function before import.

**Independent Test**: Can be tested by importing a sample spreadsheet price book, generating an
estimate that uses those exact rates, and round-tripping a full structured export.

**Acceptance Scenarios**:

1. **Given** a spreadsheet price book, **When** the contractor imports it, **Then** items map to
   materials/labor/assemblies with a review step for unmatched rows, and nothing imports
   silently wrong.
2. **Given** an imported price book, **When** an AI estimate is drafted, **Then** every priced
   line cites the price-book item it used; lines with no matching item are flagged and priced
   from a clearly labeled industry baseline requiring review.
3. **Given** any company data (customers, properties, leads, estimates, proposals, documents),
   **When** the owner requests an export, **Then** they receive complete structured files
   without fees or support tickets.

---

### Edge Cases

- Measurement provider fails, is slow (> 1 hour), or has no imagery (new construction, heavy tree
  cover): estimator is notified and can enter measurements manually or from photos; the estimate
  flow never blocks on the provider.
- Address not found / rural or unparseable address: manual property creation with map-pin
  placement.
- Price book has no match for a needed item: line is flagged, priced from labeled baseline data,
  and cannot ship in a proposal without human review.
- Homeowner requests changes: proposal revision creates a new version; the old version and its
  view/sign history are preserved; only one version is signable at a time.
- Deposit payment fails: homeowner gets a clear retry path; contractor sees "signed, deposit
  pending" — a signed-but-unpaid state that cannot be mistaken for a closed sale.
- Proposal link expires or is forwarded: links expire after a configurable period; viewing is
  open via link, but signing passes the identity-confirmation step (one-time code; stub code
  "0000" during beta), and the signature record captures the verification mode used.
- One customer, multiple properties: estimates and proposals always attach to the correct
  property; property history stays intact.
- Two estimators edit the same estimate: last-write wins per line with visible attribution;
  concurrent editing does not corrupt totals.
- Company has no logo/branding yet: proposals render with a clean neutral default, never broken.
- Homeowner on a poor connection: the proposal page stays readable and signable on slow mobile
  networks.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST support company records (provisioned by the vendor during the
  invite-only beta — see Clarifications), users (Owner/Office, Sales roles at minimum),
  customers, properties, and leads, where a property is a permanent record linked to its
  customer and all downstream records.
- **FR-002**: The system MUST capture leads from manual entry (including phone calls logged by
  staff), a hosted web form, and inbound text messages from unknown numbers, assign them per
  company rules, and track them through the defined sales pipeline (fixed stage set in this
  slice: new → contacted → inspection → estimating → proposal sent → negotiation → won/lost;
  per-company pipeline customization is a later slice).
- **FR-003**: The system MUST send an automatic acknowledgment text within 2 minutes, around the
  clock, to every new lead that has a textable phone number and a recorded consent basis
  (web-form consent checkbox, or a recorded verbal-consent basis captured at manual entry), with
  company-configurable wording, honoring opt-outs and configurable quiet-hour rules for
  non-transactional follow-ups. Leads without SMS consent MUST be flagged to the assigned user
  for immediate manual follow-up within the same 2-minute window, with email acknowledgment when
  an email is on file. Homeowner replies are recorded in a unified per-lead conversation.
- **FR-004**: The system MUST attach roof measurements to a property through a
  provider-agnostic measurement interface. In this slice, manual and photo-assisted entry are
  the primary, fully supported paths. In-product provider ordering (order placement, status
  tracking, and report ingestion via webhook) is designed into the same interface and activates
  once a measurement-provider partnership concludes (an external business dependency); enabling
  it MUST NOT require schema or workflow changes.
- **FR-005**: The system MUST support manual and photo-assisted entry of roof measurements as a
  first-class alternative whenever a provider report is unavailable.
- **FR-006**: The system MUST import a contractor price book (materials, labor, assemblies) from
  spreadsheet files with a human review step for unmatched or ambiguous rows.
- **FR-007**: The system MUST generate an AI-drafted, line-item estimate for full roof
  replacement jobs from the measurement, property details, and the company price book, where
  every line carries quantity, unit, costs, markup, customer price, confidence level, and source
  attribution. Repair jobs are estimated via the manual builder with saved templates/assemblies
  (AI line drafting for repairs is out of scope for this slice).
- **FR-008**: The system MUST label any line priced from non-company data as industry baseline
  and require human review before that line can appear in a proposal.
- **FR-009**: The system MUST provide a fully functional manual estimate builder (add/edit/delete
  lines, assemblies, markup, tax, waste) that works when AI is unavailable.
- **FR-010**: The system MUST record the human disposition of every AI-drafted line (accepted,
  edited, rejected) and retain AI generation metadata for audit and quality measurement.
- **FR-011**: The system MUST let the estimator compose proposals with Good / Better / Best
  options from estimate lines and optional upgrades, rendered with company branding, scope,
  price, payment schedule, and terms supplied by the company.
- **FR-012**: The system MUST deliver proposals via a link the homeowner can open on any device,
  and record view, option-selection, question, signature, and payment events with timestamps
  visible to the contractor in real time.
- **FR-013**: The system MUST capture legally valid electronic signatures with a tamper-evident
  audit trail bound to the exact document version signed.
- **FR-013a**: The signing flow MUST include an identity-confirmation step structured for
  one-time codes. During the invite-only beta this step MAY run in stub mode accepting the fixed
  test code "0000", clearly marked as a non-production verification mode in configuration and in
  the signature audit trail. Real one-time-code delivery (text or email) MUST be enabled before
  public launch, and signatures captured in stub mode carry link-possession-level evidence only.
- **FR-014**: The system MUST collect deposit payments by card and bank transfer against a signed
  contract, deliver receipts, and mark the distinct states signed-unpaid, payment-processing
  (bank transfers settle asynchronously over days and MUST be visibly distinct from paid), and
  signed-paid, including delayed-failure handling that restores the retry path.
- **FR-015**: The system MUST optionally present a financing offer with monthly payment estimates
  inside the proposal when enabled by the company, without blocking the standard payment path.
- **FR-016**: The system MUST NOT send any estimate, proposal, or contract to a homeowner without
  an explicit human approval action.
- **FR-017**: The system MUST suggest merges for probable duplicate customers/properties/leads
  and only merge on human confirmation.
- **FR-018**: The system MUST provide free, complete, structured export of all company data on
  demand.
- **FR-019**: The system MUST version proposals; superseded versions become unsignable while
  their history is preserved.
- **FR-020**: The system MUST maintain an audit trail (who, what, when, previous value) for
  estimates, proposals, contracts, signatures, and payments.
- **FR-021**: The system MUST enforce role-based access so that sales users see their assigned
  leads and estimates while owners see everything, and AI answers respect the same boundaries.
- **FR-022**: The system MUST record measurement, estimate, and proposal linkage such that no
  quantity or price is ever re-typed between those records ("enter once, reuse everywhere").

### Key Entities

- **Company**: The contractor business; branding, terms, lead-assignment rules, message
  templates, deposit and tax settings.
- **User**: A person acting in a role (Owner/Office, Sales); owns leads/estimates per permissions.
- **Customer**: A buyer; may own multiple properties; holds contact info and communication history.
- **Property**: A permanent physical-location record; accretes measurements, estimates,
  proposals, and (later) projects across its lifetime.
- **Lead**: A sales opportunity connecting customer + property + source + stage + assigned user.
- **Measurement Report**: Roof quantities (area, squares, pitch, ridges/hips/valleys/eaves/rakes,
  waste suggestion) with provenance (provider, manual, photo-assisted) and the source document.
- **Price Book / Price Book Item**: The company's materials, labor rates, and assemblies with
  units and costs; the pricing authority for estimates.
- **Estimate / Estimate Line**: The priced scope; each line holds quantity, unit, costs, markup,
  customer price, confidence, source attribution, and human disposition.
- **Proposal / Proposal Option**: Customer-facing packaging of an estimate into Good/Better/Best
  options with terms and payment schedule; versioned; tracks homeowner events.
- **Contract / Signature Record**: The accepted option with its signature audit trail bound to a
  document version.
- **Payment**: A deposit transaction (method, amount, status, receipt) linked to the contract.
- **AI Event**: A record of each AI generation — inputs, output, confidence, sources, and human
  disposition.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: An estimator can go from entering a new address to a send-ready proposal in under
  15 minutes (median) for a standard single-family roof, excluding measurement-provider wait time.
- **SC-002**: At least 80% of AI-drafted estimate lines are accepted without edit by beta
  contractors (measured over their last 20 full-replacement estimates) before AI drafting is
  enabled by default.
- **SC-003**: A homeowner can complete view → select option → sign → pay deposit on a phone in
  under 5 minutes without contractor assistance.
- **SC-004**: 100% of new leads with a textable number and recorded SMS consent receive an
  acknowledgment text within 2 minutes, at any hour; 100% of remaining leads are flagged for
  manual follow-up (with email acknowledgment where possible) within the same window.
- **SC-005**: Zero re-keying across the path: measurement quantities, estimate lines, and
  proposal prices flow without any manual transcription step in the happy path.
- **SC-006**: 100% of homeowner-facing documents sent were explicitly human-approved, and every
  AI-drafted line displays its confidence and source at review time.
- **SC-007**: At least 10 companies actively run the full path (lead through paid deposit) within
  3 months of this slice reaching beta, with at least half converting to paid subscriptions.
- **SC-008**: Fewer than 2% of signed contracts end in a payment-failure dead end (homeowner
  abandoned after failed deposit with no retry).

## Assumptions

- Scope is US residential roofing retail (replace/repair) sold to homeowners; insurance-claim
  jobs may use the same path but claim/supplement workflows are a later slice.
- Access is invite-only in this slice: company accounts are created by the vendor for design
  partners, and subscription billing happens outside the product (manual invoicing/payment
  links). Self-serve signup and in-product subscription billing are explicitly out of scope.
- Aerial measurements come from an established third-party provider at launch, with per-report
  cost absorbed into subscription allowances; native measurement is deliberately out of scope.
- Deposit amount is company-configurable (flat amount or percentage of contract).
- Sales tax is a company-configurable rate applied at estimate level; multi-jurisdiction tax
  automation is out of scope for this slice.
- E-signature validity relies on an established embedded signing capability meeting US
  ESIGN/UETA requirements (consent capture, disclosure, tamper-evident trail).
- Payments are processed by an established processor; the platform never holds funds.
- Financing offers are provided by an established consumer-financing partner; the platform never
  lends or brokers beyond referral.
- Automatic texting complies with US messaging regulations (consent capture, opt-out handling,
  registered business messaging). Manual lead entry captures a verbal-consent basis checkbox
  (staff attests the caller agreed to receive texts); automated non-transactional follow-ups
  respect configurable quiet hours.
- Provider measurement ordering is an external business dependency (partner agreement); the
  measurement interface, ordering flow, webhook, and ingestion are designed now and activate
  without schema or workflow changes when a provider agreement concludes.
- Contract terms/templates are supplied by the contractor (their attorney-approved language);
  the platform provides merge fields, not legal content.
- Office/sales UI ships in English for this slice; bilingual field surfaces arrive with the
  field slice.
- A clearly labeled starter industry-baseline price book lets new companies try the flow before
  importing their own numbers.
- Photos may be attached to leads/properties in this slice; structured photo documentation and
  daily logs are the next slice.
