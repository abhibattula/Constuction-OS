# The manual

How to run your roofing business in this software, from the first lead to the deposit in your
account.

## What this is

Eight chapters, written for the people doing the work — owners, estimators, salespeople and office
staff. No software background needed.

Two things are true of every page in here:

- **It describes what the software actually does today**, not what it is meant to do. Where a
  feature does not exist, the sentence that would have described it says so instead, on the same
  line, so you never find out in front of a customer.
- **The screen wins.** Every button and heading named here was read out of the running product. If
  a label on your screen differs from a label in this manual, believe the screen and tell us — the
  manual is the thing that is wrong.

If you want the complete engineering account of what is missing, it is `docs/known-limitations.md`.
It is blunter than this manual and it is honest.

## Start here — a new company, in order

This is the order you will actually hit these, not the order the chapters are listed in. Budget
about an hour.

| # | Do this | Why now |
| --- | --- | --- |
| 1 | **[Contract terms](getting-started.md#4-company-settings--the-sheet-everything-else-waits-on)** — Settings → Company | **Hard stop.** Until Terms text has something in it, the software refuses to create a proposal at all. Nothing downstream works. |
| 2 | **[Deposit type and value](getting-started.md#4-company-settings--the-sheet-everything-else-waits-on)** — same sheet | Second hard stop, and it fails late: everything looks fine until a homeowner tries to sign and is told to contact you. |
| 3 | **[Your price book](getting-started.md#5-your-price-book)** | You start with **15 industry-baseline items that are not your costs**. Import your own before you draft anything — otherwise the draft comes back priced from somebody else's numbers, and every such line blocks the proposal. |
| 4 | **[Connect Stripe](getting-paid.md#connecting-stripe)** — Settings → Payments | So a homeowner can pay you on the same screen they signed on. The money goes straight to your own Stripe account; it never passes through us. |
| 5 | **[Set up texting](leads-and-texting.md)** — Settings → Messaging | Your sender number, your acknowledgment message, your quiet hours. Read the consent rules before the first send; the fines land on you. |
| 6 | **[Site conditions and crews](estimating.md#4-the-three-settings-that-make-a-price-yours)** — Settings → Site conditions, Settings → Crews | Without them every line is priced at flat catalog cost, whatever the roof is like. The industry bands are one button, and they arrive in pencil. |
| 7 | **[Compliance and your bidding settings](bidding.md#3-before-you-can-submit--the-compliance-vault)** | Only if you bid to general contractors. A bid submission is refused until the documents you designate are on file, and public opportunities match nothing until your trade code and service area are set. |
| 8 | **[Run one job end to end](getting-started.md#10-before-your-first-real-customer)** | With a made-up homeowner and your own phone. An hour here is the difference between finding a problem yourself and finding it in a customer's kitchen. |

Steps 1 and 2 are the ones people skip. Both are refusals, not warnings — there is no way to
dismiss them and carry on.

## The eight chapters

| Chapter | Read it when |
| --- | --- |
| **[Getting started](getting-started.md)** | You are setting the company up: first login, the settings that gate everything, the price book, Stripe, texting. Start here on day one. |
| **[Leads and texting](leads-and-texting.md)** | A homeowner needs to reach you and one of your people needs to reach them: the lead form, the automatic acknowledgment, who you are legally allowed to text, the pipeline board, conversations, merging duplicates. |
| **[Estimating](estimating.md)** | You have a lead and need a number: the property record, measurements, crews and site conditions, line types and cost-plus pricing, the AI draft, the review sheet, and what blocks an estimate from going anywhere. |
| **[Bidding](bidding.md)** | A general contractor invited you to bid: recording the invitation, public bid opportunities, the compliance documents that gate a submission, the scope statement, addenda, the bid document, and what happens after you send it. |
| **[Proposals and signing](proposals-and-signing.md)** | The estimate is approved and the homeowner has to see it: Good/Better/Best, the payment schedule, sending, what they see on their phone, expiry, versions, the identity check, and what changes at signature. |
| **[Getting paid](getting-paid.md)** | The contract is signed and you want the deposit: card versus bank transfer, failures and retries, refunds, and exactly where the money goes. |
| **[AI and trust](ai-and-trust.md)** | Somebody — you, a partner, a customer — asks what the AI is doing with your pricing. Where it is, what it may touch, and what is written down every time it runs. |
| **[Your data](your-data.md)** | You want your records out, or somebody else's records in: the free export, what is in the bundle, spreadsheet imports, and what we do and do not do with your information. |

### Where you will jump between them

- Blocked from creating a proposal? [Estimating §9](estimating.md#9-what-blocks-the-next-step) is
  the whole rule; [Getting started](getting-started.md#9-what-blocks-what--the-short-version) has
  the one-table summary of every block in the product.
- Homeowner cannot finish signing?
  [Proposals and signing §10](proposals-and-signing.md#10-the-identity-step-before-signing), then
  the deposit setting in [Getting paid](getting-paid.md#setting-the-deposit-amount).
- Homeowner says they paid and it is not showing?
  [Getting paid](getting-paid.md#they-say-they-paid-and-it-isnt-showing).
- Text will not send? The refusal reasons, word for word, are in
  [Leads and texting §3](leads-and-texting.md#3-what-the-software-refuses-to-send-word-for-word).
- Wondering why a drafted line is only *medium* confidence?
  [Estimating §8](estimating.md#8-reading-the-review-sheet) and
  [AI and trust](ai-and-trust.md).
- Submit button on a bid refusing? [Bidding §6](bidding.md#6-submitting-the-bid) lists every
  reason it gives, with what to do about each.
- Wondering why a price is higher than the square footage says?
  [Estimating §6](estimating.md#6-why-a-price-moved) — the panel that names every site
  condition that moved a line and the cents it added.

## The one idea worth reading twice

**Pencil and ink.**

Anything the software drafted for you shows up in grey, with a dotted line under it and the word
"pencil" nearby. It counts for nothing. A number only becomes real when a person looks at it and
inks it — and that action is recorded against the draft that produced it.

That is not decoration. It is how this product works. The software will draft an estimate for you
in seconds, and it will not let that estimate reach a homeowner until a human has been through it.
The same rule covers sending proposals, signing contracts, merging customer records, and applying
an import. **Nothing that touches money or a legal document happens without someone pressing a
button.**

The single exception, stated plainly so you do not discover it elsewhere: the acknowledgment
message to a brand-new lead sends by itself, because speed of response is the entire point of it.
It is your own template, word for word, with no AI anywhere near it. Everything else waits for a
person.

## Getting around

The list down the left side of the screen (across the top on a phone) is the whole product:

| | Where it takes you |
| --- | --- |
| **Today** | Your briefing — what needs attention right now. Open this first, every day: with no notification bell in the product yet, this page and your email are the whole alerting story. |
| **Leads** | The pipeline board |
| **Properties** | Every address you have on file, with its history |
| **Estimates** | Every estimate |
| **Proposals** | Every proposal, and its status |
| **Opportunities** | Public bid solicitations, read when you press Refresh. Owners, office staff and estimators; salespeople do not see it |
| **Bids** | Commercial bid packages. Same seats as Opportunities |
| **Settings** | Owners and office staff only. Salespeople do not see it at all |

## What is not built yet

Read this before you promise anything to a customer. Each item is explained where it belongs in the
chapters; this is the list in one place.

**Setup and accounts**

- **No self-serve signup, no billing screen.** Invite-only; we create your company and your owner
  login, and billing is a phone call.
- **No "add a user" screen.** Send us the names and roles and we add your staff.
- **Your company slug is not editable**, and no screen shows you your lead form's address — ask us
  for it.

**Estimating**

- **You start with 15 industry-baseline price book items and one assembly** — *Standard Asphalt
  Replacement*. None of the prices are yours, and every estimate line priced from one blocks the
  proposal until you replace the item, inked or not. Import your own costs first.
- **The industry site-condition bands are baseline too.** Adding them is one button and they arrive
  in pencil; a line whose price one of them moved blocks a proposal and a bid until a human decides
  the percentage.
- **Assemblies cannot be created or edited** in the product. Formulas are read-only, and there is
  exactly one, for replacement jobs. On anything else no drafted line can reach *high* confidence,
  because there is no formula to check its quantity against. Ask us if you want another. (Crews and
  site conditions are different — those you author yourself.)
- **A crew cannot be retired.** You can create and edit them; there is no control anywhere that
  takes one off the list, so a crew you have wound up stays there. Nothing lies and no money moves.
- **The starter crew has nothing pointed at it.** You are given one, but none of the fifteen starter
  items derives its labor from it, so a baseline estimate reports zero labor hours until you point
  an item at a crew yourself. That only matters if you use per-labor-hour overhead.
- **A waste factor is silently ignored on a line whose formula already includes waste.** The money
  is right — waste is never charged twice — but nothing on the screen says why your setting did
  nothing.
- **Ordering an aerial measurement report from inside the software.** You enter measurements
  yourself, by hand or working from photos. Both are fully supported. Ordering from a provider is
  waiting on a business agreement.
- **AI drafting for repair jobs.** Replacements only. Repairs are built by hand.
- **No AI reads your photos**, ever, anywhere in this product.
- **A measurement cannot be attached to an estimate after the estimate is started**, and there is
  no way to create a property on its own — a property arrives with a lead.

**Bidding to a general contractor**

- **The one public opportunity source ships switched off**, and there is no switch on any screen —
  turning it on is something we do on our side.
- **Nothing refreshes the opportunities list in the background**, and nothing tells you when a new
  solicitation appears or a response date approaches. The list is read when you press **Refresh**.
- **Private bid networks are not included.** This reads public procurement sources only.
- **A bid submission is refused until your designated compliance documents are on file and in
  force.** That is deliberate: a bid binds you the moment a GC relies on it.
- **No file upload and no edit button on the compliance sheet.** You record that a document exists
  and when it expires; the PDF itself lives wherever you keep it.
- **No revised bid.** Once a package is submitted there is no way to submit a new number; a late
  addendum is a phone call.
- **No printed validity period on the bid document** — it prints a blank for your pen.
- **No PDF.** Print from the browser, or download the self-contained HTML file.
- **No library of standard scope statements.** Exclusions are typed per package.
- **No company timezone**, so a bid deadline is read and shown in the server's zone, labelled.

**Proposals, signing and money**

- **The software does not deliver the share link.** You press **Copy link** and send it yourself.
- **The identity code is `0000`** while your company is on `stub` verification mode. Real code
  delivery must be switched on before a real customer signs.
- **No PDF of the proposal.** There is a print view at `/proposals/[id]/print`, but nothing links
  to it — you have to type the address into your browser.
- **No Decline button** for the homeowner, and **no change orders** on a signed contract.
- **Refunds** are issued from your own Stripe dashboard; a refund does not walk the job's status
  backwards.
- **No way to record a payment taken outside Stripe** — no cash, check or bank-transfer entry.
- **Receipts** are stored but shown on no screen, and no receipt is emailed to the homeowner.

**Leads and texting**

- **Quiet hours are read as UTC**, not your local time, and do not follow daylight saving.
- **No way to record an opt-out** a homeowner gave you by phone or email, and no way to undo one.
- **No way to correct a property address** once it is created.
- **No unmerge**, no outbound photos, no editing the lead form.

**Everywhere**

- **No Customers page.** There is no list of your customers anywhere. Reach a customer through
  **Leads** or **Properties**. (A menu entry for it used to be there and went nowhere; it has been
  removed rather than left as a dead link.)
- **No notification bell or inbox.** Alerts reach you by email and on **Today** — and neither
  covers public bid opportunities, which are read only when you open the page and press Refresh.
- **No screen shows the audit trail or the AI records** — they come out in your data export.
- **No scheduling, production, job costing, invoicing, or accounting sync.** Later.
- **No insurance claim workflows.** Deliberately out.
- **No field app.** Nothing here is designed for a roof.
- **English only.**
