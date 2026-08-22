# Bidding to a general contractor

This chapter is the commercial side of the product: a general contractor invites you to bid, you
price the work, you write down exactly what you are and are not doing, and you get a document to
them before their clock runs out.

It is a different job from a residential proposal and the software treats it differently, for one
reason worth saying at the top. **A homeowner can decline a proposal. A general contractor carries
your number into a bid tab and holds you to it.** A bid binds your company the moment a GC relies
on it — so everything in here that refuses, refuses harder than the residential path does, and the
refusals are the feature.

**The path:** record the invitation → begin bidding → attach an approved estimate → write the scope
→ acknowledge every addendum → submit → record what happened.

**Who can do what.** Owners, office staff and estimators can all assemble a package: record it,
attach the estimate, write the scope, record and acknowledge addenda, and download the document.
**Only an owner or office user can submit it**, email it, record the outcome or reopen a missed
deadline. Salespeople do not see **Bids** or **Opportunities** at all. The reason is in the
software's own words on the page: *"Submitting a bid binds the company to its number, so it takes
the owner/office role. Everything here is assembled — hand it over."*

---

## 1. Record the invitation

Click **Bids** in the left rail. The columns are **No.**, **Project**, **General contractor**,
**State**, **Due** and **Subcontract**. *State* here is the package's own state — invited, bidding,
priced, submitted, awarded — not a US state; a settled one is stamped and anything still in flight
is a written chip.

Under **Record an invitation**, fill in:

- **General contractor** — who invited you.
- **Project** — what they called it.
- **Bids due** — and read the hint: *"The date AND time — commercial bids are due at 2pm, and the
  sweep acts on the minute."*

Click **Create bid package**. The package starts at **invited**: the invitation is on the record and
no decision has been made.

**The deadline is a real deadline.** Every hour, the software sweeps packages whose due time has
passed with nothing submitted and marks them **missed**. That is a different fact from **no bid**:
one is a deadline you let go by, the other is a decision you made, and the software will not blur
them.

**About the clock.** There is no company timezone in this product yet, so a deadline you type is
read in the server's timezone — and every screen and the printed document show it back with its zone
written next to it. Check that it says what you meant before the day itself.

### Bid or no bid

On an **invited** package you get two choices:

- **Begin bidding** — moves it to **bidding** and opens the assembly controls.
- **Decline**, with a **No-bid reason** that is required. The reason is not paperwork: it is what
  your company reads back next quarter when somebody asks which GCs are worth answering.

You can also decline *after* you have started pricing — a company that begins a bid, finds the job
is wrong for them and walks away has declined, and that decision should not sit in **bidding** until
the deadline sweeps it to missed. What you cannot do is decline a bid you have already submitted. A
bid in a GC's hands is not un-bid.

### If you miss one

A missed package shows **Deadline missed** and, for an owner or office user, a way back:

> The due time passed with nothing submitted, and the sweep marked this package missed. General
> contractors extend bid dates — reopening restores the package to the state it was swept from, with
> the new deadline the GC named.

You give the **New due date and time** — which must be in the future — and a **Reason**. The package
returns to whichever state it was actually in when the sweep took it, never a guess: an invitation
nobody priced comes back as an invitation, not as a priced bid.

---

## 2. Public bid opportunities

**Opportunities** in the left rail is a list of solicitations published by public agencies, read
from their own official sources when you ask for them. Its lede says the boundary plainly: *Private
bid networks are not included.*

That is the whole scope of this page, and it is worth being blunt about it with your own
salespeople: this reads public procurement sources only.

### Two settings decide whether anything appears

Both live in **Settings → Company**:

- **Trade classification (NAICS)** — roofing contractors are `238160`. This decides which postings
  are read at all.
- **Service area** — states (`TX, OK, NM`), counties (`TX:Bell`), or both. The state prefix on a
  county is required, because Washington County exists in thirty states.

Until both are filled in, the page tells you so and lists what is missing rather than showing you an
empty list. An empty list and a list nobody has asked for anything are different things.

**A service area written as counties alone will match nothing today.** The source that ships with
the product publishes a city and a state for each posting and no county. The page says this beside
the empty list when it applies to you. Add the states you cover.

### Nothing refreshes this in the background

This is the sentence to read twice, and the page carries it in its own block:

> This list is read only when you press Refresh, so it is as current as the time above and no more.
> Nothing here watches for new solicitations or warns you about a deadline. Once you accept one it
> becomes a bid package, and its deadline is tracked there.

There is no background schedule, no email when something matching lands, and no reminder before a
response deadline. Opening the page and pressing **Refresh now** is the whole mechanism. If your
week depends on catching a posting the day it goes up, keep doing whatever you do today as well.

### The source ships switched off

The one source on the approved list is the federal contract-opportunities extract published on
SAM.gov, and **it is switched off on every company as delivered.** The page says so and why: the
address it would read has been written down from the publisher's documentation and has never
actually been fetched by anybody here, and seeding it on would make the first contractor who presses
**Refresh** the experiment.

**Turning it on is not something you can do from the product.** There is no switch on any screen.
Ask us, and it is a database change on our side. Until then, pressing **Refresh** reads nothing at
all, and the page says exactly that: *"Every approved source is switched off for this company, so
pressing Refresh reads nothing at all."*

That is deliberate and it is written down as a launch gate, not as an oversight.

### Deciding on one

Each row gives you the solicitation, the issuing agency, the place of performance, the source it
came from, and when responses are due. Two buttons:

- **Pursue** — creates a bid package straight away, carrying the agency as the general contractor,
  the title as the project, the deadline, and a link back to the official notice. You land on the
  new package.
- **No bid**, with a required **Reason**.

Both are kept for good, in **Decisions on record**, including after the posting closes. A decision
is a record of what your company chose and it is never overwritten — if the position changes,
record a new invitation by hand.

**Pursue needs a published deadline.** If the agency published no response date, the software
refuses to create a package from it and tells you to open the official notice and record the
invitation by hand with the date the agency gives. A bid package with no deadline is a package the
sweep cannot track.

**A posting that disappears is marked withdrawn, not deleted.** If a source stops listing something
that was there before, the row is marked **Withdrawn** and stays on your list — and if it comes
back, the mark is lifted. If a source cannot be read at all, nothing is marked withdrawn on account
of a pass that never happened; you get **A source could not be read** with the reason.

### What is never done on your behalf

The page ends with a paragraph that is a promise rather than a description:

> Only official public sources are read, and only the ones listed above. Private bid networks are
> not read, and this product never signs in to any service on your behalf.

We do not hold credentials for any bid service, and there is no way to give us any.

---

## 3. Before you can submit — the compliance vault

**Settings → Compliance** holds the paperwork a general contractor asks for before they will take
your number: proof of insurance, the additional-insured endorsement, your W-9 and your licence.

**This is a hard gate on submitting a bid, and it is the deliberate kind.** If a designated document
is missing or has lapsed, the submit button refuses and names it. There is no override.

The reason is the one this whole chapter turns on. A GC who discovers an expired certificate after
award does not void your bid — they hold you to the price *and* to the requirement, and you buy the
cover at whatever it costs that week. A silent pass is the one outcome worse than a refusal you can
read.

### What is required is your choice

Four kinds are ticked when your company is created, because they are the four GCs ask for most
often:

- certificate of insurance
- additional-insured endorsement
- tax identification (W-9)
- contractor licence

Untick anything your GCs do not ask for. **Untick all four and nothing about compliance stops a
submission** — that is a supported setting and the right one if the people you bid to do not ask.
The page shows what is designated and what is on file against it side by side, so the two are never
a guess.

### The endorsement is its own line, on purpose

A certificate of insurance does not itself make a general contractor an additional insured. An
endorsement on the underlying policy does — CG 20 10 for ongoing operations, CG 20 37 for completed
operations — and a subcontract asks for it by form number. An ACORD 25 that merely names the GC in
its description box is the single most common reason a subcontractor is dropped from a bidder list.

So the endorsement is a separate record with its own expiry and its own file, and having a
certificate on file says nothing about whether you have the endorsement.

### Filing, replacing and removing

- **File document** records a new one: kind, name, issuer, reference, issue and expiry dates, a file
  reference and notes. Leave the expiry blank for anything that does not lapse, such as a W-9.
- **Replace** files a renewal against an existing document. The old one stays on the record with its
  dates — what cover was in force, and when — and stops answering for the requirement.
- **Remove** is for a document that should never have been filed at all. A lapsed one is replaced,
  not removed. Once a document is part of a replacement chain the software refuses to remove it,
  because "what cover was in force on the day of the loss" is the question a GC asks after a claim.

Owners and office staff do all of this. **An estimator can read the vault but cannot change it** —
what your company tells a general contractor about its insurance is the owner's to state. An
estimator assembling a package gets a read-only vault at **Compliance**, reached from the warning on
the bid page.

### Expiry

You get a message at 60, 30 and 7 days before a document lapses — once per document per threshold,
because a message repeated every morning is one people learn to skip. Owner and office seats get it,
because they are the only ones who can file the renewal. If nobody looked for two months, you get
one message at 7 days rather than three in one morning.

**Two things worth knowing about the dates:**

- A document is in force **through** its expiry date. A certificate that reads "valid through 1
  March" covers the 1st.
- Because there is no company timezone yet, the day is judged ten hours behind UTC — Hawaii time —
  so that no US company is ever refused early. A submission at six in the evening on the day cover
  ends is never refused. The error runs slightly in your favour and never against you.

### Two things you cannot do yet

- **There is no file uploader on this sheet.** You can record that a certificate exists and when it
  expires — which is what the gate and the expiry messages read — but the box for the PDF takes a
  file reference typed in, and a record with no file renders in pencil with "no file attached"
  beside it. The GC still asks you for the PDF.
- **There is no edit button.** A mis-keyed expiry has to be corrected by removing the record (if it
  is not in a chain) and filing it again. Filing a *replacement* would record a renewal that did not
  happen, so do not use it for a typo.

---

## 4. Price it, scope it, and acknowledge the addenda

### Attach the estimate

A bid package carries an **approved** estimate, and attaching it is what prices the package —
there is no separate "mark priced" step. Under **Priced from**, choose the estimate and click
**Attach**. The package moves to **priced**.

The estimate is the same estimate the rest of this manual describes. Two things from
[Estimating](estimating.md) matter more here than they do residentially:

- **Cost-plus pricing** (Estimating §5) is what a GC's bid tab expects: direct cost, contingency,
  overhead, profit, in that order, with the buildup printed.
- **Line types** (Estimating §5) are how alternates, optional items, unit-price rates and allowances
  get onto the bid document at all. A line marked **alternate** leaves the base bid and reappears in
  the document's Alternates section as an add or a deduct; a **unit price** line goes into the
  unit-price schedule; an **allowance** stays in the base bid and prints its cap.

### The scope statement

Four collections, each its own block on the package, each an ordered list you write a line at a
time: **Inclusions**, **Exclusions**, **Clarifications** and **Assumptions**.

An inclusion is what you are doing. **An exclusion is what you are not doing, and it is the
most-read paragraph of any subcontractor bid** — the software says so in the empty state, because
an exclusion nobody wrote is the argument you lose in six months. A clarification is your reading of
an ambiguous drawing. An assumption is a fact your price depends on that nobody has confirmed.

Each line has **Save**, **Up**, **Down** and **Remove**. Add one with **Add inclusion** (or
exclusion, clarification, assumption).

**They belong to this package and no other.** There is no library of standard exclusions to draw
from — you type them per package. That is a real cost and it is worth knowing about before your
tenth bid; the reason it is not shared is that a shared row, edited later, would rewrite what every
already-submitted bid says was sent.

**Once you submit, the scope is frozen.** The refusal says why: it *"is part of the permanent record
of what the general contractor was sent and cannot be edited."*

### Addenda

When the GC issues an addendum, record it: its **Number** (their number — `1`, `2`, `2A`, `3R`),
**What changed**, and the date it was **Issued on**. Then **Acknowledge** it.

Three things follow from recording one:

- **The number is unique on the package.** Recording the same number twice is refused by name.
- **If the package was already priced, it is flagged Needs re-pricing.** Re-attach the approved
  estimate — a new revision, if the addendum changed the work — and the flag comes down.
- **Acknowledging is a person saying they have read what changed.** It records who and when, and a
  second press is refused rather than overwriting the first. **Every addendum must be acknowledged
  before the bid can be submitted**, and an unacknowledged one is left off the printed document
  entirely.

**An addendum that arrives after you have submitted does not invalidate your bid.** That is the
normal case, not an error. The package says so:

> The submission stands — decide whether to submit a revised bid. This product cannot produce a
> revised bid yet; if the number no longer holds, tell the general contractor directly and record
> the outcome here when it lands.

Read that as written. There is no revised-bid mechanism in the software today. A late addendum that
moves your number is a phone call.

---

## 5. The bid document

Once an estimate is attached, **Open the print-ready bid document** takes you to the package as the
GC will see it. It is one sheet, in this order, and the order is fixed:

1. **Letterhead** — your company name, and the words *Subcontractor bid*, with the bid deadline.
2. **Project** — the project, the general contractor, and the official notice link if there is one.
3. **Base bid** — the line items, subtotal, tax, base bid total.
4. **Alternates** — each priced and marked **ADD** or **DEDUCT**. "No alternates are offered." when
   there are none.
5. **Optional items** — priced work the GC may elect, when the estimate carries any.
6. **Unit-price schedule** — work, rate, estimated quantity and extended amount (the downloadable
   file adds a unit column; the print view leaves it out), followed by the statement that governs
   it: *"Unit-price work is billed at the actual quantity measured in the
   field, at the rate quoted; the extended amounts shown assume the estimated quantities and are not
   part of the base bid."*
7. **Allowances** — each carried in the base bid at its cap. There is no separate cap field on an
   allowance line, so the amount you price it at is the amount printed: if you mean to carry
   $2,000 for a stone coping you cannot yet price, price the line at $2,000.
8. **Scope of work** — inclusions, exclusions, clarifications and assumptions, numbered, in the
   order you put them in.
9. **Addenda acknowledged** — by number, with the date each was issued. Acknowledged ones only.
10. **Validity** — *"This bid is valid for ____ days from the bid date."*
11. **Signature** — *Submitted by [your company]*, over two ruled blanks for a signature and a date.

**The validity period is a blank you fill in with a pen, and that is on purpose.** There is no
setting anywhere in this product that records how long your bids stand, and printing an invented
number of days on a document that binds you would be making up a contract term. If you want a
printed validity today, write it as a clarification in your scope.

**There is no share link, no signature request and no payment on a bid.** A proposal has all three;
a bid has none of them, and the signature block at the foot is your own ink-on-paper block, not a
request to anybody. That is a rule the software enforces on itself, not a convention.

**There is no PDF export.** The print view is a print stylesheet — use your browser's own
**Print / Save as PDF**. The **Download the submitted document** link (after submission) gives you a
self-contained HTML file with no styling dependencies, which is what you attach to a reply or upload
to whatever portal the GC requires.

---

## 6. Submitting the bid

**Submit this bid** appears on a **priced** package, for owners and office staff only. Choose the
**Delivery** — a **Download** you hand over yourself, or an **Email** with its recipient — and press
**Submit bid**.

The footnote under the button is the whole point of the step:

> Submitting binds the company to this number. The document is assembled and its hash recorded at
> this moment — every later delivery must be the same document.

### What has to be true first

Everything in **Cannot be submitted yet** has to clear, and the software lists **every** reason at
once rather than the first one it finds. Against a 2pm deadline, telling you one problem at a time
is not a usability complaint — it is how a bid goes in late.

The reasons, in the words you will see:

| It says | What to do |
| --- | --- |
| No approved estimate is attached to this bid package | Attach one (§4) |
| The attached estimate is *[status]* — a bid can only carry an approved estimate | Approve it |
| Estimate line *[id]* is an AI draft nobody has reviewed | Review it on the estimate |
| Estimate line *[id]* is still priced from industry-baseline catalog data | Put your own cost on the price book item |
| Estimate line *[id]* carries an industry-baseline condition band | Set the percentage on Settings → Site conditions |
| Addendum *[n]* has not been acknowledged | Acknowledge it (§4) |
| No *[document]* is on file, and it is required to submit a bid | File it (§3) |
| The *[document]* "*[name]*" expired on *[date]* and is required to submit a bid | Replace it (§3) |

The first five are the same checks that gate a residential proposal, used unchanged — a bid must not
be the weaker gate, and the cheapest way to guarantee "not weaker" is "identical, plus more".

**One refusal deserves its own sentence**, because it looks like a fault and is not:

> This company requires *[documents]* to submit a bid, and the compliance document store could not
> be read to check them. Refusing rather than recording a submission that claims a check nobody
> performed.

If the software cannot check your compliance documents, it refuses. It does not pass. A recorded
submission that asserts a check nobody ran would tell you your certificate had been verified when
nothing had looked at it.

### Warned early, refused late

You will usually meet a lapsed document long before the Submit button. While a package is still
being assembled, a red block appears at the top of it naming the document and what to do:

> The certificate of insurance "General liability 2025-26" lapsed on 2026-06-30. File the renewal in
> Settings → Compliance before this bid is submitted.

That warning is drawn for estimators too — they are exactly who it is written for — with a link to
the read-only vault and a note that an owner or office user files the renewal. A product that only
refused would tell a subcontractor about a lapsed certificate at 1:58pm on the day of a 2pm
deadline, which is the same as not telling them.

---

## 7. Getting it to the general contractor

Every way the document leaves the building is recorded under **Deliveries**, with when, how, to whom
and what happened.

**Download** gives you the self-contained HTML file, and the page says so beside the link: *(each
download is recorded as a delivery)*. Estimators can download; that is why the download exists — so
the person who assembled the package can attach it to their own reply.

**Email** hands the document to our email provider as the body of the message. Only owners and
office staff can send one: an email is a fresh disclosure of your pricing to a party the owner did
not choose. Use **Re-send by email to** on the package to send it again.

**What the status words mean:**

| Status | What it means |
| --- | --- |
| `recorded` | Somebody downloaded the document. |
| `sent` | The email provider accepted the message and gave us its id. |
| `failed` | It did not go, with the reason beside it. The person who sent it also gets a notification. |

**"Sent" means accepted by the provider, not read by the GC.** There is no bounce handling yet, so
a message the provider accepted and later bounced still reads `sent`. If a bid matters, ring them.

**There is no automatic retry after a failure**, deliberately: a failure needs a person's eyes
before your company's number goes out again.

**A re-delivery must be the same document.** If the package has changed since it was submitted — an
addendum acknowledged, for instance — the software refuses to send it and says so, rather than
letting two different documents go out under one submission.

---

## 8. Awarded, lost, or no decision

On a **submitted** package, an owner or office user gets **Record the outcome**: **Awarded**,
**Lost** or **No decision**, with the subcontract value and execution date if you won.

On an awarded package there is a **Subcontract** block, and its empty state says what the software
does and does not do here:

> Awarded — record the subcontract the GC sends back. This product transcribes it; it never
> generates one.

Record the **Value** and the **Executed on** date off the document the GC sent. Nothing here drafts
a subcontract, and nothing signs one.

An outcome is recorded once. Recording a second one is refused, naming what was already recorded and
when.

---

## 9. What this cannot do yet

Read this before you promise anything to a general contractor.

- **No revised bid.** Once a package is submitted there is no path back. A late addendum that moves
  your number is handled by talking to the GC.
- **No printed validity period.** The document leaves a blank for your pen (§5).
- **No PDF.** Browser print, or the downloadable HTML file.
- **No file upload on the compliance sheet**, and **no edit button** on a filed document (§3).
- **No library of standard scope statements.** You type your exclusions per package (§4).
- **No company timezone.** Deadlines are read and printed in the server's zone, labelled; compliance
  expiry is judged ten hours behind UTC so that it never refuses a US company early.
- **No background retrieval of public opportunities, and no message when one appears.** The list is
  read when you press Refresh, and only then (§2).
- **The one public source ships switched off**, and switching it on is something we do on our side
  (§2).
- **Nothing links a certificate to its endorsement.** The vault can answer "is an endorsement on
  file"; it cannot answer "does *this* certificate carry one".
- **No bond, no prequalification packet, no bid tabulation.** Out of scope for this slice.

---

## Where to next

- [Estimating](estimating.md) — the estimate a bid package carries: site conditions, line types,
  cost-plus pricing, and what blocks an estimate from going anywhere.
- [Getting started](getting-started.md) — the company settings this chapter depends on, including
  your trade classification and service area.
- [Your data](your-data.md) — everything on this page comes out in the export, bid packages,
  addenda, scope statements and compliance records included.
