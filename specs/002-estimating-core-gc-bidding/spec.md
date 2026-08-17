# Feature Specification: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Feature Branch**: `002-estimating-core-gc-bidding`
**Created**: 2026-08-16
**Status**: Draft
**Input**: User description: "Rebuild the estimating engine on a real cost model and make the product submittable to general contractors, plus public bid opportunity search."

## Context

Feature 001 shipped a residential retail estimating tool: a materials list priced at `quantity × unit cost × (1 + markup)`. Domain research established that this is one of **four different estimating products** (residential retail, insurance restoration, commercial sub-to-GC, public works) that share almost nothing but a takeoff, and that the shipped cost model cannot express how work is actually priced.

The company is now building the **commercial sub-to-GC** product, with **public bid opportunities** as the work-finding channel.

## Clarifications

### Session 2026-08-16

- Q: How does a commercial bid relate to the existing residential money path (proposal → share link → homeowner e-signs → deposit)? → A: Separate path, shared estimate — a bid package is its own document with its own lifecycle, carrying no share token, no e-signature and no deposit. An awarded subcontract arrives from the general contractor and is recorded, not generated. The residential proposal, contract and payment behaviour is untouched.
- Q: How does a finished bid reach the general contractor? → A: Both — the sub can download a print-ready bid package to attach to their own reply or upload to the GC's portal, and can optionally send it by email from the product, with a record of what was sent and when.
- Q: How fresh must public bid opportunities be, and how long are they kept? → A: Fetched on demand when the contractor opens the opportunities view; never fetched in the background. Opportunities and the decisions recorded against them are kept indefinitely. Accepted consequence: the product cannot notify a contractor of a newly posted match, and cannot warn of an approaching deadline on an opportunity they have not yet accepted.
- Q: Who can price a bid, submit it, and manage compliance documents? → A: A third role, estimator, is added. An estimator may build and price estimates and assemble bid packages but may not submit a bid or edit compliance documents; submitting and the compliance vault remain owner/office. This separates preparing a number from committing the company to it.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - The price reflects the conditions of the job (Priority: P1)

An estimator prices a re-roof on a steep, two-storey house with two existing layers to tear off. Today the system charges the same labor rate as a single-layer 4/12 bungalow, and separately applies a steep-slope charge to every job whether or not it is steep. The estimator wants the price to reflect the actual conditions, and to be able to see exactly which conditions changed the number and by how much.

**Why this priority**: This is the defect that makes the product unusable for real work, and it is currently producing wrong prices on every estimate. Everything else in this feature rests on the cost model being right. It is also independently valuable: a residential contractor benefits from it without any of the commercial features.

**Independent Test**: Price the same roof twice — once at 6/12 single-storey single-layer, once at 10/12 two-storey two-layer — and confirm the labor cost differs, that the difference is attributable to named conditions, and that the sum of the stated condition amounts equals the difference.

**Acceptance Scenarios**:

1. **Given** a measurement recording a 6/12 predominant pitch, **When** the estimator drafts an estimate, **Then** no steep-slope charge appears on any line.
2. **Given** a measurement recording a 10/12 predominant pitch, **When** the estimator drafts an estimate, **Then** a steep-slope charge appears, is attributed to the pitch band it matched, and states the amount it added.
3. **Given** a priced line carrying condition adjustments, **When** the estimator opens the line's detail, **Then** each adjustment shows its name, the reason it applied, and the amount it contributed, and those amounts sum exactly to the difference between the base cost and the final cost.
4. **Given** a crew whose burdened hourly cost and daily production rate are recorded, **When** a labor item is priced from that crew, **Then** its unit cost equals the crew's loaded daily cost divided by its daily production, and the estimator can override the result.
5. **Given** an estimator changes a crew's wage, **When** they view the price book, **Then** items priced from that crew are flagged as out of date and are only repriced by an explicit, recorded action — never silently.

---

### User Story 2 - A bid a general contractor will accept (Priority: P1)

A roofing subcontractor receives an invitation to bid from a general contractor. To be considered, the sub must return a number **and** a statement of what that number covers: what is included, what is excluded, priced alternates, unit prices for work that cannot be quantified until demolition, allowances, and an acknowledgment of every addendum issued. A bare total gets levelled against competitors and loses.

**Why this priority**: This is the difference between a residential proposal tool and a product a commercial subcontractor can use at all. Without it the company cannot serve the chosen market. It is equal in priority to Story 1 because both are required for the product to be usable, but it depends on Story 1's line types.

**Independent Test**: Produce a complete bid package for a sample invitation and confirm it contains a base bid, at least one priced alternate, a unit-price schedule, an allowance, a scope statement with inclusions and exclusions, and acknowledgment of each addendum by number.

**Acceptance Scenarios**:

1. **Given** an approved estimate containing alternate and unit-price lines, **When** the sub produces a bid package, **Then** the base bid excludes both, alternates appear separately with their own prices as adds or deducts, and unit prices appear as rates with no amount in the base bid.
2. **Given** an item of work that cannot be quantified before demolition (for example decking replacement), **When** the estimator marks it as a unit price, **Then** it does not change the base bid total and appears on the bid package as a rate to be billed at actual quantity.
3. **Given** a scope statement with inclusions and exclusions, **When** the bid package is produced, **Then** both lists appear on the document.
4. **Given** an addendum is issued after the estimate was priced, **When** it is recorded against the bid package, **Then** the package is flagged as needing re-pricing and cannot be marked submitted until the addendum is acknowledged.
5. **Given** a bid package marked submitted, **When** the due date and time passes, **Then** its state reflects the outcome recorded by the sub (awarded, lost, or no decision) and the package remains a permanent record.

---

### User Story 3 - Knowing what to bid on (Priority: P2)

The subcontractor wants to see public bid opportunities relevant to their trade and service area without searching multiple government portals by hand, and to record a bid/no-bid decision against each one.

**Why this priority**: Valuable but not load-bearing — a sub with existing GC relationships can use Stories 1 and 2 with no opportunity feed at all. It is also the part with the most external dependency and the least control.

**Independent Test**: With the opportunity feed connected, confirm that roofing solicitations for the contractor's service area appear, that each links to its official source, and that a bid/no-bid decision can be recorded and later reviewed.

**Acceptance Scenarios**:

1. **Given** the contractor's trade and service area are configured, **When** the opportunity feed refreshes, **Then** only opportunities matching that trade classification and geography are presented.
2. **Given** an opportunity is presented, **When** the contractor opens it, **Then** they see its title, issuing agency, due date, and a link to the official public source it came from.
3. **Given** an opportunity the contractor decides not to pursue, **When** they record a no-bid decision with a reason, **Then** it is removed from the active list and retained for later review.
4. **Given** an opportunity the contractor decides to pursue, **When** they accept it, **Then** a bid package is created from it carrying the source reference and due date.
5. **Given** the opportunities view is open, **When** the contractor looks at the list, **Then** they can see when it was last retrieved, because nothing refreshes it in the background.

---

### User Story 4 - Staying eligible to bid (Priority: P3)

General contractors require proof of insurance, licensing, safety record and bonding capacity before they will accept a bid, and those documents expire. The sub wants one place holding the current versions with warning before anything lapses.

**Why this priority**: Real and recurring — lapsed prequalification silently removes a sub from bidder lists — but a sub can bid without it for a while by handling documents manually. Depends on nothing else in this feature.

**Independent Test**: Store a set of compliance documents with expiry dates and confirm that warnings appear at the defined thresholds and that an expired document is clearly distinguished from a current one.

**Acceptance Scenarios**:

1. **Given** a compliance document with an expiry date, **When** the expiry approaches the warning thresholds, **Then** the document is surfaced as expiring with the number of days remaining.
2. **Given** an expired compliance document, **When** the sub assembles a bid package, **Then** the package warns that a required document has lapsed.
3. **Given** an insurance certificate, **When** it is recorded, **Then** the system captures whether it carries an additional-insured endorsement, because a certificate alone does not confer that status.

---

### Edge Cases

- A measurement is missing a value a condition depends on (for example storey count): the condition does not apply, and the estimate records that it could not be evaluated and why, rather than silently omitting it.
- Two conditions target the same cost component: they stack in a defined, recorded order, and the recorded amounts still sum exactly to the total change.
- An estimator types a quantity directly over a calculated one: the typed number is treated as final, waste is not applied on top of it, and the line records that it was manually set.
- An estimate is approved and then a condition's definition changes in the catalog: the approved estimate does not change, because the conditions that applied were recorded onto it at pricing time.
- A public opportunity disappears from its source between refreshes: it is marked withdrawn rather than deleted, so a bid/no-bid decision already recorded against it is not lost.
- A bid package's due date and time passes with no submission: it is marked missed rather than silently expiring, and remains visible in history.
- An allowance is exceeded by actual cost: the overage is identified against the allowance rather than absorbed into the base bid.
- Cost-plus pricing is selected while individual lines still carry their own markup: the system refuses the combination rather than double-counting margin.

## Requirements *(mandatory)*

### Functional Requirements

**Cost model**

- **FR-001**: System MUST represent each priced item's cost as separate material, labor, equipment, subcontracted and other components, and MUST ensure the components always sum to the item's total unit cost.
- **FR-002**: System MUST support deriving a labor cost from a crew's size, burdened hourly cost, hours per day and daily production rate, and MUST allow an estimator to override the derived value. "Burdened" means the base wage plus payroll taxes, workers' compensation, unemployment insurance and any employer-paid benefits, expressed as a single percentage uplift a contractor supplies — the product does not compute it from its parts, but the definition MUST be stated where it is entered, because workers' compensation alone varies by an order of magnitude between trades.
- **FR-003**: System MUST record which crew and production rate a derived labor cost came from, and MUST flag derived costs as out of date when their inputs change.
- **FR-004**: System MUST NOT reprice existing estimates when a crew or catalog cost changes; repricing MUST be an explicit action that is recorded with the previous value.
- **FR-005**: System MUST record the labor hours represented by each line, so that overhead can be applied per labor hour.

**Conditions**

- **FR-006**: System MUST allow conditions that adjust cost (at minimum: pitch band, storey height, tear-off layer count, access difficulty and shift timing) to be defined as data, including which cost components they affect and in what order they apply. Where two conditions share an application order, the tie MUST be broken deterministically by their identifiers, so the same inputs always produce the same money.
- **FR-007**: System MUST evaluate condition applicability from measurement values a human entered or verified — the identical standard as FR-041, and no other. A measurement value from any other origin MUST NOT cause a condition to apply. System MUST record on each line every condition that applied, the reason it applied, and the amount it contributed.
- **FR-008**: The amounts recorded for the conditions on a line MUST sum exactly to the difference between the line's unadjusted and adjusted cost.
- **FR-009**: System MUST record conditions onto the estimate line at pricing time, such that later changes to a condition's definition do not alter an existing estimate.
- **FR-010**: System MUST identify conditions supplied as industry baseline defaults and MUST block **both** sending a proposal **and** submitting a bid that relies on them, in the same way baseline prices are already blocked. A bid binds the subcontractor once a general contractor relies on it, so the bid path MUST NOT be the weaker gate.
- **FR-011**: System MUST support conditional quantity rules, so that a charge such as a steep-slope adder applies only when the condition it names is met.

**Quantities and waste**

- **FR-012**: System MUST record a line's pre-waste quantity and its waste percentage separately from the final billed quantity.
- **FR-013**: System MUST apply waste only to items designated as taking waste, so that items such as starter course, ridge cap, drip edge and flashing are not inflated by a field-shingle waste factor.
- **FR-014**: When an estimator enters a quantity directly, System MUST treat it as the final quantity and MUST NOT apply waste on top of it.

**Line types and pricing**

- **FR-015**: System MUST support line types for standard work, unit-price work, allowances, alternates, optional items and notes, and MUST include each type in totals according to its type.
- **FR-016**: System MUST exclude unit-price and alternate lines from the base total while still pricing them for presentation.
- **FR-017**: System MUST support overhead recovery separately from profit, calculated either per labor hour or as a percentage of cost.
- **FR-018**: System MUST support profit expressed either as a markup on cost or as a target margin on price, and MUST make clear which is in use. A target margin MUST be less than 100%, since a margin of 100% describes a price with no cost and cannot be computed; the product MUST refuse the value rather than produce an error at pricing time.
- **FR-019**: System MUST support a contingency amount and MUST identify it separately from overhead and profit.
- **FR-020**: When pricing is calculated at the estimate level, System MUST allocate the result back across lines such that the allocated amounts sum exactly to the estimate total.
- **FR-021**: System MUST prevent estimate-level overhead and profit from being combined with per-line markup, to avoid double-counting margin.
- **FR-021a**: When a company switches to estimate-level pricing while estimates already carry per-line markup, System MUST refuse the switch and name the estimates that block it, rather than silently zeroing a margin someone entered deliberately. Existing estimates MUST retain the pricing mode they were created under.
- **FR-022**: System MUST support a tax basis of the full subtotal, materials only, or none, and MUST allow individual items to be marked non-taxable from the price book, so the setting is authored where the item is defined rather than repeated per estimate.

**Bidding to a general contractor**

- **FR-023**: System MUST allow a scope statement recording inclusions, exclusions, clarifications and assumptions, and MUST present it with the bid.
- **FR-024**: System MUST produce a bid package containing the base bid, priced alternates identified as adds or deducts, a unit-price schedule, allowances, and the scope statement.
- **FR-025**: System MUST record addenda against a bid package by number and MUST require every recorded addendum to be acknowledged before the package can be marked submitted.
- **FR-026**: System MUST flag a bid package as requiring re-pricing when an addendum is recorded after the estimate was priced.
- **FR-027**: System MUST track a bid package through its lifecycle, at minimum: invited, bid/no-bid decided, priced, submitted, and outcome recorded.
- **FR-028**: System MUST record the bid due date and time, and MUST distinguish a missed deadline from a declined opportunity. A package still unsubmitted once its due time passes MUST be marked missed automatically, without waiting for a person to notice.
- **FR-028a**: An addendum recorded **after** a bid has been submitted MUST NOT retroactively invalidate the submission. System MUST record it, mark the package as having a post-submission addendum, and prompt the subcontractor to decide whether to submit a revised bid — because a general contractor issuing a late addendum is the normal case, not an error.
- **FR-029**: System MUST retain submitted bid packages as a permanent record, including what was submitted and when.
- **FR-029a**: A bid package MUST be a distinct document from a homeowner proposal: it MUST NOT carry a public share link, MUST NOT request an electronic signature, and MUST NOT collect a deposit. It draws its priced content from an approved estimate, which both document types share.
- **FR-029b**: When a bid is awarded, System MUST allow the resulting subcontract received from the general contractor to be recorded against the bid package, including its value and execution date. System MUST NOT generate the subcontract.
- **FR-029c**: Existing residential proposal, contract, signature and payment behaviour MUST remain unchanged by this feature.
- **FR-029d**: System MUST produce a bid package as a self-contained, print-ready document the subcontractor can download, so it can be attached to their own reply or uploaded to whatever portal the general contractor requires.
- **FR-029e**: System MUST additionally allow the bid package to be sent by email to a recipient the subcontractor names, and MUST record what was sent, to whom, and when. Delivery failure MUST be surfaced to the subcontractor, because a bid believed sent and never received is indistinguishable from a missed deadline.

**Roles and authorisation**

- **FR-029f**: System MUST support an estimator role alongside the existing owner/office and sales roles. An estimator MUST be able to create and price estimates and assemble bid packages.
- **FR-029g**: System MUST restrict submitting a bid package and creating, editing or deleting compliance documents to owner/office. An estimator MUST NOT be able to perform either, and the refusal MUST state which role is required.
- **FR-029h**: Adding the estimator role MUST NOT widen what the existing sales role can see or do.

**Compliance documents**

- **FR-030**: System MUST store compliance documents with their type, issue and expiry dates, at minimum: insurance certificates, tax identification, licences, safety rating, and bonding capacity.
- **FR-031**: System MUST record, for an insurance certificate, whether an additional-insured endorsement is attached, separately from the certificate itself.
- **FR-032**: System MUST warn of expiring compliance documents at 60, 30 and 7 days before expiry, evaluated against the company's configured timezone, and MUST identify expired documents when a bid package is assembled.
- **FR-032a**: System MUST let a company designate which document kinds are **required to submit a bid**, defaulting to insurance certificate, additional-insured endorsement, tax identification and licence. Only designated kinds block a submission; the designation is a company setting, because what a general contractor demands varies by contractor and by market.

**Public bid opportunities**

- **FR-033**: System MUST retrieve public bid opportunities from official public sources on demand when the contractor opens the opportunities view, filtered to the contractor's trade classification and service area. System MUST NOT retrieve opportunities on a background schedule.
- **FR-033a**: System MUST retain retrieved opportunities and every decision recorded against them indefinitely, so that a contractor's bidding history remains reviewable after a solicitation closes.
- **FR-033b**: System MUST show, on the opportunities view, when the list was last retrieved, so a contractor is never misled about how current it is.
- **FR-033d**: System MUST let a company configure its **service area** as a set of states and/or counties, and its trade classification. Both are required before opportunities can be matched; an unconfigured company MUST be told what to configure rather than shown an empty list with no explanation.
- **FR-033c**: Because retrieval is on demand, System MUST NOT claim to alert a contractor to new opportunities or approaching deadlines on opportunities they have not accepted. Once an opportunity is accepted and becomes a bid package, its due date is tracked under FR-028.
- **FR-034**: System MUST retain, for every opportunity, a link to the official public source it came from.
- **FR-035**: System MUST allow a bid/no-bid decision with a reason to be recorded against an opportunity, and MUST retain that decision after the opportunity closes.
- **FR-036**: System MUST mark opportunities that are absent from their source on a subsequent retrieval as withdrawn rather than deleting them, and MUST show when that was observed.
- **FR-037**: System MUST ingest only from an explicit, recorded list of approved sources, where each entry states the basis on which access is permitted; ingesting from a source absent from that list MUST be impossible without adding it. System MUST NOT access any third-party service using a contractor's credentials on their behalf.
- **FR-038**: System MUST describe the origin of opportunities accurately in the interface, and MUST NOT imply coverage of private bid networks that are not ingested.

**Migration safety (this feature rewrites pricing underneath live data)**

- **FR-038a**: Each schema change MUST be independently reversible, and a failure partway through MUST leave the system in a state that still prices existing estimates correctly. A partially applied change that produces wrong money is worse than one that fails outright.
- **FR-038b**: Estimates that exist when a change is applied — in any state, including drafted but not approved — MUST continue to produce the totals they produced before it. New behaviour MUST be inert until a company opts into it.
- **FR-038c**: Documents already sent to a customer or a general contractor MUST NOT change as a result of any migration. What a recipient has seen is a fact, not a derived value.
- **FR-038d**: Where a legacy line's cost cannot be attributed to a specific component, System MUST attribute it to the unclassified component and MUST identify it as unclassified, rather than guessing a category. A guessed labor cost silently distorts per-labor-hour overhead.

**AI governance (extends constitution principle II)**

- **FR-039**: The AI MUST NOT return a price, cost, rate, factor or dollar amount of any kind; all monetary values MUST be computed by the system.
- **FR-040**: The AI MAY suggest which conditions apply, but System MUST independently evaluate every condition and MUST NOT apply one whose recorded evidence does not support it.
- **FR-041**: System MUST NOT use a measurement value supplied by the AI to trigger a cost condition; AI-supplied measurements MUST be presented for human confirmation and MUST reduce the affected lines' confidence until confirmed.
- **FR-042**: System MUST record every AI suggestion that was rejected, with the reason, alongside those that were accepted.

### Key Entities

- **Cost component**: the material, labor, equipment, subcontracted and other portions of an item's cost; always sums to the item total.
- **Crew**: a named crew with a size, burdened hourly cost, hours per day and production rate; the basis for derived labor costs.
- **Condition**: a named, categorised adjustment (pitch, height, layers, access, shift) with the components it affects, its magnitude, its application order, and the rule that decides when it applies. **"Condition" is the term used with contractors and throughout this specification; the stored form is named `condition_modifier` in the data model. They are the same thing, and no third name may be introduced.**
- **Applied condition**: the record on a priced line of a condition that applied — its name, reason, and the amount it contributed — captured at pricing time and immutable thereafter.
- **Line type**: whether a line is standard work, a unit price, an allowance, an alternate, an optional item, or a note; determines totals treatment and presentation.
- **Scope statement**: the inclusions, exclusions, clarifications and assumptions accompanying a bid.
- **Bid package**: an invitation to bid tracked through its lifecycle, holding the estimate, scope statement, addenda, due date and outcome.
- **Addendum**: a numbered change issued by the general contractor after the invitation, requiring acknowledgment.
- **Compliance document**: an insurance certificate, tax identification, licence, safety rating or bonding letter, with issue and expiry dates.
- **Opportunity**: a public solicitation with its issuing agency, due date, official source link, when it was retrieved, and the contractor's bid/no-bid decision.
- **Estimator**: a role that may prepare and price work but may not commit the company — it cannot submit a bid or alter compliance documents.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A steep-slope charge appears on estimates for roofs at or above the steep threshold and on no others — verified across a set of test roofs spanning the pitch range.
- **SC-002**: For every priced line, the recorded condition amounts sum exactly to the difference between its unadjusted and adjusted cost, with no rounding discrepancy, across at least 1,000 generated estimates.
- **SC-003**: An estimator can state, for any line on any estimate, why its price is what it is — naming each condition, its reason, and its contribution — without leaving the estimate.
- **SC-004**: Allocated line prices sum exactly to the estimate total in every pricing mode, verified across at least 1,000 generated estimates.
- **SC-005**: From an approved estimate, producing a complete bid package — base bid, alternates, unit prices, allowances, scope statement and addenda acknowledgment — requires no data to be re-entered that the system already holds, and no step outside the product. Measured by walking the documented path and counting re-keyed values; the target is zero.
- **SC-006**: No bid package can be marked submitted while an unacknowledged addendum is recorded against it.
- **SC-007**: 100% of presented opportunities carry a working link to their official public source.
- **SC-008**: No monetary value in any estimate originates from the AI — verified by inspection of the recorded AI outputs across the golden evaluation set.
- **SC-009**: Approving an estimate and then altering a condition's catalog definition leaves the approved estimate's totals unchanged.
- **SC-010**: Existing estimates created before this feature produce byte-identical totals after migration.
- **SC-011**: An estimator can price a bid end to end but cannot submit it or alter a compliance document, and every refusal names the role required — verified across all three roles.
- **SC-012**: A bid package carries no share link, requests no signature and collects no payment, verified by inspection of every bid package surface.

## Assumptions

- The commercial sub-to-GC market is the target. Insurance restoration (claim-format estimates and supplements) and public-works payroll compliance (prevailing wage determinations, certified payroll, subcontractor listing) are explicitly out of scope for this feature and are separate later work.
- Public opportunities are used primarily to identify projects and the general contractors bidding them, rather than to bid public work directly. Direct public-works bidding would require the payroll compliance excluded above.
- Only official public sources and sources offering sanctioned programmatic access are ingested. Private bid networks are not ingested in any form.
- Roofing remains the trade in scope. The cost model is designed not to preclude other trades, but no other trade's measurements are added by this feature.
- Existing residential proposal behaviour continues to work unchanged; this feature adds a commercial path alongside it rather than replacing it.
- The condition set ships with industry-standard defaults, labelled as defaults, which a contractor must replace with their own values before sending — consistent with existing handling of baseline prices.
- Imperial units only, consistent with the existing measurement model.
- A crew is represented by an average burdened cost and a size rather than by individually named members.
