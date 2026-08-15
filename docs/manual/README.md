# The manual

How to run your roofing business in this software, from the first lead to the deposit in your
account.

## What this is

Seven chapters, written for the people doing the work — owners, estimators, salespeople and office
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
| 6 | **[Run one job end to end](getting-started.md#10-before-your-first-real-customer)** | With a made-up homeowner and your own phone. An hour here is the difference between finding a problem yourself and finding it in a customer's kitchen. |

Steps 1 and 2 are the ones people skip. Both are refusals, not warnings — there is no way to
dismiss them and carry on.

## The seven chapters

| Chapter | Read it when |
| --- | --- |
| **[Getting started](getting-started.md)** | You are setting the company up: first login, the settings that gate everything, the price book, Stripe, texting. Start here on day one. |
| **[Leads and texting](leads-and-texting.md)** | A homeowner needs to reach you and one of your people needs to reach them: the lead form, the automatic acknowledgment, who you are legally allowed to text, the pipeline board, conversations, merging duplicates. |
| **[Estimating](estimating.md)** | You have a lead and need a number: the property record, measurements, the AI draft, the review sheet, and what blocks an estimate from becoming a proposal. |
| **[Proposals and signing](proposals-and-signing.md)** | The estimate is approved and the homeowner has to see it: Good/Better/Best, the payment schedule, sending, what they see on their phone, expiry, versions, the identity check, and what changes at signature. |
| **[Getting paid](getting-paid.md)** | The contract is signed and you want the deposit: card versus bank transfer, failures and retries, refunds, and exactly where the money goes. |
| **[AI and trust](ai-and-trust.md)** | Somebody — you, a partner, a customer — asks what the AI is doing with your pricing. Where it is, what it may touch, and what is written down every time it runs. |
| **[Your data](your-data.md)** | You want your records out, or somebody else's records in: the free export, what is in the bundle, spreadsheet imports, and what we do and do not do with your information. |

### Where you will jump between them

- Blocked from creating a proposal? [Estimating §7](estimating.md#7-what-blocks-the-next-step) is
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
  [Estimating §6](estimating.md#6-reading-the-review-sheet) and
  [AI and trust](ai-and-trust.md).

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
- **Assemblies cannot be created or edited** in the product. Formulas are read-only, and there is
  exactly one, for replacement jobs. On anything else no drafted line can reach *high* confidence,
  because there is no formula to check its quantity against. Ask us if you want another.
- **Ordering an aerial measurement report from inside the software.** You enter measurements
  yourself, by hand or working from photos. Both are fully supported. Ordering from a provider is
  waiting on a business agreement.
- **AI drafting for repair jobs.** Replacements only. Repairs are built by hand.
- **No AI reads your photos**, ever, anywhere in this product.
- **A measurement cannot be attached to an estimate after the estimate is started**, and there is
  no way to create a property on its own — a property arrives with a lead.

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
- **No notification bell or inbox.** Alerts reach you by email and on **Today**.
- **No screen shows the audit trail or the AI records** — they come out in your data export.
- **No scheduling, production, job costing, invoicing, or accounting sync.** Later.
- **No insurance claim workflows.** Deliberately out.
- **No field app.** Nothing here is designed for a roof.
- **English only.**
