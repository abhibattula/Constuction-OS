# Getting started

Setting up a new roofing company, in the order you actually hit it: what we set up before you
log in, your first sign-in, the settings that have to be filled in before anything can go out to
a homeowner, your price book, taking deposits, and texting leads.

Budget about an hour, and do it before you put a real customer through the software. Two of the
steps below are hard stops — the product will refuse to produce a proposal or let a homeowner
finish signing until they are done.

---

## 1. What we set up before you log in

There is no sign-up page. Accounts are created by us, one company at a time, and billing is
handled outside the software — there is no card on file, no plan picker, and no invoice screen
in the product. If you need to change what you pay for, that is a phone call, not a settings
page.

Before you get a login, we create:

- **Your company record**, including the short web name (your "slug") used in your lead form
  address — `/forms/your-company-name`. Pick it before we set you up; it is not editable in the
  software.
- **The owner login**, tied to your email address. You get an email invitation; accepting it is
  how your account is created.
- **Your texting number**, if you are using the lead-texting feature. The number is provisioned
  on our messaging account and assigned to you — you then type it into your settings (step 6),
  and the software checks it really is yours before it saves.

**Adding your salespeople and office staff is not something you can do yourself yet** — there is
no "add a user" screen. Send us the names, emails, and whether each person is an owner/office
user or a salesperson, and we will add them. Owners and office staff see **Settings**;
salespeople do not.

### What can go wrong

- **The invitation email never arrives.** Check spam, then tell us. We can re-send it; there is
  nothing you can do from inside the product.
- **You picked a slug you now hate.** Changing it changes your lead form address and breaks any
  link already printed on a yard sign or truck. Get it right the first time.

---

## 2. Your first login

1. Open the invitation email and follow the link.
2. Set your password (or sign in with the method the invite offers).
3. You land on **Today** — the first item in the list down the left side of the screen. On a
   phone that list becomes a strip of tabs under the heading.

**Today** is your briefing. The heading is your company name, followed by the day's ticket
number, the date, and how many open items there are. Underneath, **What needs attention** lists
the things waiting on a person, most urgent first, each with a button that takes you straight
there. On day one it says *"Nothing is waiting on you. New leads land on the top line the moment
they come in."* That is correct — you have no work yet.

The rest of the list down the left is **Leads**, **Properties**, **Estimates**, **Proposals**,
and — for owners and office staff only — **Settings**.

**There is no Customers page and no menu entry for one.** Get to customer records through
**Leads** or **Properties**; every customer is reachable from one or the other.

### What this does behind the scenes

Everything you see is scoped to your company at the database level, not just hidden in the
screen. Another contractor on the same software cannot read your leads, your prices, or your
proposals even if someone made a mistake in the code — the database itself refuses.

---

## 3. The settings sheet

Click **Settings**. You get a list headed **Settings** with the note **9 sheets**, under the
frame **On the pad**:

| Sheet | What it covers |
| --- | --- |
| **Company** | Branding, contract terms, deposits, tax rate, lead assignment — and, if you bid to general contractors, your trade classification and service area |
| **Messaging** | Lead acknowledgment template, sender number, and quiet hours |
| **Price book** | Materials, labor, and assemblies used to build estimates |
| **Crews** | What an hour of your labor actually costs, so a price book item can derive its labor from a crew instead of a typed number |
| **Site conditions** | The bands that make a steep, two-storey or two-layer roof cost what it actually costs |
| **Compliance** | Insurance, endorsement, W-9 and licence — and which of them stop a commercial bid submission |
| **Payments** | Connect Stripe to collect signed-contract deposits |
| **AI drafting** | Acceptance rollups, the SC-002 gate, and the default-on switch |
| **Export your data** | Free, complete, structured export of everything you've entered |

Work down them in that order. **AI drafting** and **Export your data** need nothing from you on
day one — they are covered in [AI and trust](ai-and-trust.md) and [Your data](your-data.md).
**Crews** and **Site conditions** are covered in
[Estimating §4](estimating.md#4-the-three-settings-that-make-a-price-yours), and **Compliance** in
[Bidding §3](bidding.md#3-before-you-can-submit--the-compliance-vault) — skip the last one entirely
if you only do residential work.

---

## 4. Company settings — the sheet everything else waits on

Open **Settings → Company**. The page is headed **Company settings**.

If your contract terms are empty, a red-stamped notice sits at the top: **"Terms not filled in —
No contract terms configured — proposals cannot be created or sent until you add attorney-
approved terms below."** It is telling the truth. Fill in this sheet first.

### Steps

1. **Letterhead.** Under **Logo**, choose your logo file. It appears on proposals, on the
   homeowner's view, and on your lead form. Keep it under 2 MB.
2. **Identity.** Fill in **Company name (shown on proposals)** — this is the name a homeowner
   reads, so use the name on your trucks, not your LLC filing name if they differ. Set your
   **Brand color**.
3. **Contract terms.** Paste your own contract terms into **Terms text**. See the hard stop
   below.
4. **Money.** Set **Deposit type** (`flat` or `percent`) and **Deposit value** — dollars if
   flat, percent if percent. Set your **Tax rate (%)**. Set **Share-link expiry (days)** — how
   many days a proposal link stays live before it expires; it starts at 30.
5. **Leads.** Write your **Lead acknowledgment message template** (the same field appears on the
   Messaging sheet, with a preview — use that one). Choose a **Lead assignment rule**:
   `round robin` spreads new leads across your salespeople in turn, `fixed` sends them all to
   one person you name on the Messaging sheet.
6. **Signature verification.** Leave **Verification mode** on `stub` only if we have told you
   to. `stub` accepts the fixed code `0000` and exists for beta testing; `otp_sms` and
   `otp_email` send the homeowner a real one-time code. **Before you send a proposal to a real
   customer, this must be `otp_sms` or `otp_email`.**
7. Press **Save settings**.

### The hard stop: contract terms

**The software will not create a proposal — and therefore will not send one — until Terms text
has something in it.** Not a warning, not a checkbox you can dismiss. It refuses.

Here is the honest reason, in one sentence: we do not supply legal contract templates, because a
roofing contract is a legal document that has to be yours — written or reviewed by your own
attorney, matched to your state's home-improvement rules and your own scope, warranty, and
cancellation language — and a software vendor handing you one would be practicing law it is not
licensed to practice.

Get your existing contract terms from your attorney or your current paperwork, paste them in,
and have your attorney look at the result before the first real send.

### What this does behind the scenes

When you create a proposal, the software takes a **copy** of your terms as they read at that
moment and attaches it to that proposal permanently. Editing your terms later changes what
future proposals say and changes nothing about proposals already created. A homeowner who signed
last month signed the words that were on the page last month, and you can still see them.

### What can go wrong

- **You save and the page comes back with "Not saved" at the top.** One of the fields is
  invalid — usually a deposit or tax value that is not a plain number, or share-link expiry set
  below 1 day. Fix the flagged field and save again.
- **You skip the deposit type or value.** Everything looks fine right up until a homeowner tries
  to sign, at which point they are told *"This company has not configured a deposit amount yet —
  contact your contractor"* and cannot finish. Set both before your first send.
- **You skip the tax rate.** Nothing blocks — but every estimate you build shows the notice
  **"Tax rate not filled in — This estimate is untaxed until a rate is set"**, and it will go
  out untaxed if you ignore it.
- **Whitespace is not terms.** A **Terms text** box containing only spaces or a blank line counts
  as empty, and the block stays in force.
- **You want to offer financing on the homeowner's page.** That switch exists in the data but has
  no control on this sheet yet — ask us to turn it on for you.

---

## 5. Your price book

Open **Settings → Price book**. This is the list of materials, labor, equipment, and disposal
costs the software prices every estimate line from.

**A brand-new company is not empty.** When your account was created, 15 starter items were loaded
for you — shingles, ridge cap, underlayment, ice-and-water, drip edge, starter strip, nails, pipe
boot, ridge vent, tear-off labor, install labor, a steep-slope adder, disposal, permit, and
delivery. They show in grey with an **Industry baseline** tag next to them.

**Those are not your costs.** They are published industry averages, put there so the software has
something to compute with on day one — not because anybody looked at your invoices. Treat every one
of them as a placeholder.

The software enforces that. **Any estimate line still priced from a baseline-tagged item blocks the
proposal.** You can review the line, you can accept it, you can ink it — it still blocks. That is
deliberate: reviewing a line is not the same as owning the number under it.

**How you clear it.** The block is on the price book *item*, not on the estimate line — so you clear
it on this page, by putting your own number on the row:

- **Open a starter item, type your own Unit cost (or Markup), and press Save.** The **Industry
  baseline** tag comes off that row there and then, and every estimate line priced from it stops
  blocking. This is the whole procedure. Do it for all 15 and you are done.
- **A CSV import does it too.** Settings → Price book → **Import from CSV**, and at the apply step
  pick **Update it in place** rather than the default **Skip it**: any starter row your file matches
  by name and unit gets your cost and loses its tag. Rows your file does not match keep theirs, and
  under **Skip it** nothing on an existing row is touched at all.
- **Adding your own item instead also works** — a row you create is never tagged. But an estimate
  already drafted from a starter row will not switch to it on its own; see the last bullet.

**Two things do not clear it, and both catch people out:**

- **Renaming a row, or typing a SKU into it.** Only the cost or the markup counts. Calling the item
  what you call it at the counter does not make the price under it yours, and the software will not
  pretend otherwise.
- **Delete item.** An estimate line keeps the number it was built with, so deleting the starter row
  leaves that industry-baseline price sitting on the line — it still blocks, on purpose. If you
  would rather delete than reprice, you also have to go to the estimate, strike each affected line,
  and add the work back against your own item.
  [Estimating §9](estimating.md#9-what-blocks-the-next-step) walks through that.

One more thing worth knowing: **repricing a row does not reprice estimates already built from it.**
Lines hold the price they were drafted at. The block lifts, but if you want the new number on an
existing estimate, edit the line (or re-draft it).

The practical advice is unchanged, and it is still worth doing on day one: **get your own numbers in
before you draft your first estimate**, and you will never meet the block at all.

### Writing items by hand

1. Scroll to **Write a new item**.
2. Choose **Kind** — `material`, `labor`, `equipment`, `disposal`, or `other`.
3. Type the **Name** as you would say it at the supply counter.
4. Choose the **Unit** — `sq`, `sqft`, `lf`, `ea`, `hr`, `bundle`, `roll`, or `other`. These are
   the only units the software understands; there is no free-text unit.
5. Enter **Unit cost ($)** — your cost, not your sell price.
6. Enter **Markup (%)** if this item carries one. Leave it blank and the item prices at cost —
   there is no company-wide default markup setting, so a blank markup means exactly zero.
7. Enter a **SKU** if you order by part number. Optional.
8. Press **Add item**.

To change an item later, click its row to open it, edit the fields, and press **Save**.
**Delete item** removes it from future estimates; estimates already built keep the numbers they
were built with.

### Assemblies

Below the items list, **Assemblies** shows bundles whose quantities are worked out from a roof
measurement — shingle bundles from squares, drip edge from eave feet, and so on. **The page states
plainly that formulas are read-only here, and there is no way to create or edit an assembly in the
software yet.**

**You start with exactly one:** *Standard Asphalt Replacement*, a full tear-off and architectural
shingle replacement, built from the same 15 starter items. One assembly, for one kind of job.

Two things follow, and they matter on day one:

- **Insert an assembly** on the estimate builder offers that one recipe and nothing else.
- On a replacement job, an AI-drafted line **can** reach **high** confidence, because there is now
  a formula for the software to check the quantity against. On anything that is not a replacement,
  nothing can — so the bulk **Ink every high-confidence line** button appears on replacements and
  stays away everywhere else. Read [Estimating](estimating.md#8-reading-the-review-sheet) before
  you use it: the lines it inks are priced from the starter numbers, and those still block the
  proposal.

If you want a second assembly, or this one changed to match how you actually work, send us the
recipe — it cannot be done from inside the software, now or by an owner.

### What can go wrong

- **You enter your sell price as the unit cost and also set a markup.** You will be marked up
  twice. Unit cost means your cost.
- **You use a unit the software does not have.** Pick the closest real unit; `other` exists but
  nothing computes quantities from it automatically.
- **Two items with the same name and unit.** Allowed when you type them by hand, but the import
  in the next section treats same-name-same-unit as a duplicate — so keep names distinct.

---

## 6. Importing your price book from a spreadsheet

Open **Settings → Price book → Import from CSV**. The page is headed **Import price book**.

### What your file needs

- **A CSV file.** Save your spreadsheet as CSV first — an Excel `.xlsx` file is not accepted
  here. Under 10 MB.
- **A header row.** A file with no header row fails immediately with *"This file has no header
  row — nothing to map."*
- **Three columns you cannot do without:** the item **Name**, the **Unit**, and the **Unit cost
  ($)**. The import will not continue until each of those three is pointed at a column.
- **Three optional columns:** **Kind**, **Markup (%)**, and **SKU**.

Column headings do not have to match anything. "Item Name", "Description", "UOM", "Rate", "Part
Number" and similar are all recognized, and you can correct any of it by hand in the next step.

### Steps

1. Under **Upload**, choose your file at **Upload a price book CSV**.
2. The page shows **This batch** with the message *"Reading the file and proposing a column
   mapping…"* while it works. If it sits there, press **Check again**.
3. When the mapping appears, check each field — **Name**, **Kind**, **Unit**, **Unit cost ($)**,
   **Markup (%)**, **SKU** — against the spreadsheet column it has been pointed at. Change any
   that are wrong; set one to **— none —** if your file has no such column. Required fields are
   marked with a star. The page tells you how many rows it found and states plainly: *"Nothing is
   written until you confirm."*
4. Press **Confirm mapping**.
5. Now decide what happens to duplicates. Under **If a row matches an existing item (same name +
   unit)**, choose **Skip it (default)** or **Update it in place**. Skip leaves what you already
   have alone; update overwrites that item's kind, cost, markup and SKU with the spreadsheet's.
6. Press **Apply import**.
7. You get a stamped **Applied** and a plain count: how many items were added or updated, how
   many rows were skipped, out of how many total. Open **Row notes** to see, row by row, exactly
   which rows were skipped and why. Then **View price book**.

### What the review step does and does not show

It shows the row count and which of your spreadsheet columns feeds each field. **It does not show
you a row-by-row preview of the items that are about to be created.** If your file is one you
have never imported before, run it once with duplicates set to **Skip it**, look at the result,
and correct from there.

### What this does behind the scenes

Nothing from the file touches your price book until you press **Apply import** — that is enforced
by the software itself, not just by the order of the buttons. Every row that applies is recorded
in your audit trail, and rows that were skipped are recorded with the reason, so an import is
never silently partial.

Everything you import is marked as **your** number. Imported rows are never tagged industry
baseline and never block a proposal — and if you chose **Update it in place**, a starter row your
file matched loses its **Industry baseline** tag along with its old price, because the cost on it
is now yours.

### What can go wrong

- **A row is skipped for "unrecognized unit".** Your spreadsheet uses a unit word the software
  does not know. Squares, square feet, SF, linear feet, each, hour, rolls and bundles are all
  understood; anything else must be edited in the spreadsheet and re-imported.
- **A row is skipped for "unrecognized kind".** A blank kind is fine — it becomes `material`. A
  typo like "materal" is refused rather than guessed at.
- **A row is skipped for a missing name or cost.** Those two, plus unit, are the minimum.
- **A markup that could not be read.** The item still applies, priced with no markup, and the row
  note says so. Fix the markup by hand on the price book page.
- **You meant to update and left it on skip.** Nothing was overwritten; every duplicate is listed
  in **Row notes**. Re-run the same file with **Update it in place**.
- **The import never leaves "uploaded".** Press **Check again**; if it stays stuck, tell us — the
  background job that reads the file is not running.
- **The page says "Storage not wired up".** There is no upload box because file storage is not
  configured for this environment. Tell us; type your items by hand in the meantime.

---

## 7. Connecting Stripe so you can take deposits

Open **Settings → Payments**. This is what lets a homeowner pay their deposit on the same screen
where they signed.

1. Read the line at the top: *"Connect a Stripe account to collect deposits directly — the
   platform never holds your funds; Stripe pays you out on its normal schedule."* That is
   accurate. The money is yours and moves into your account, not ours.
2. Press **Connect with Stripe**. You are handed to Stripe's own signup, which asks for your
   business details, your bank account, and identity verification. Use the legal entity that
   holds the bank account.
3. When Stripe sends you back, the page shows **Stripe is reviewing** and, under **Stripe Connect
   account**, four lines: **Account**, **Details submitted**, **Accepting charges**, and **Status
   as of**.
4. Wait, then press **Refresh status**. When **Accepting charges** reads **Enabled**, you can take
   deposits.
5. If it still reads **Not yet**, press **Finish onboarding** — Stripe will tell you what it is
   still waiting for. You can go back as many times as you need. Once you are live, that button
   becomes **Update Stripe details**.

Until **Accepting charges** is **Enabled**, the page says it plainly: *"This account can't accept
deposit payments yet — finish onboarding to unlock the share-page pay step for your homeowners."*
Your proposals still send and can still be signed; the homeowner just has no pay button.

### What can go wrong

- **The page says "Stripe not wired up".** That is our end, not yours — the environment has no
  Stripe keys. Tell us.
- **Stripe asks for documents you don't have to hand.** Nothing is lost. Come back to
  **Settings → Payments** and press **Finish onboarding** to pick up where you stopped.
- **You connected the wrong Stripe account.** There is no disconnect button. Tell us before you
  take a real payment.
- **Refunds.** You issue those from your own Stripe dashboard; there is no refund screen in this
  software. See [Getting paid](getting-paid.md).

---

## 8. Setting up texting

Open **Settings → Messaging**, headed **Messaging settings**. This controls the automatic text a
new lead gets, which number it comes from, and when the software is not allowed to text.

Read [Leads and texting](leads-and-texting.md) for the consent rules in full. This section is
only the setup.

1. **Acknowledgment text.** Write your **Message template**. You can use `{{company_name}}` and
   `{{customer_name}}`, which are filled in at send time. Under it, **What the homeowner
   receives** shows the finished message on a yellow slip — check it reads like something a
   person wrote. Leave the box empty and a plain default is used; the homeowner always gets
   something.
2. **Sender.** Type the **Sender number** we assigned you, in the `+15125550100` form. Set
   **Default assignee** if your lead assignment rule is `fixed` — this is the person every new
   lead goes to.
3. **Quiet hours.** Set **Stop sending at** and **Resume sending at**. This is the window you do
   **not** want texts going out. Overnight windows are normal and handled correctly. **Read the
   limitation below before you type your own hours in** — these times are currently read as UTC,
   not your local clock, so the default `21:00`–`08:00` is *not* 9pm–8am where you are.
   [Leads and texting](leads-and-texting.md#5-quiet-hours) has the conversion table.
4. Press **Save messaging settings**.

At the bottom, **Consent language (reference)** shows a copy of the SMS consent disclosure. It is
read-only, and it is there so you and your attorney can see the shape of what your customers agree
to. **Do not treat it as the exact live wording.** Two things about it are currently wrong: it
opens "By submitting this form", where the live form says "By checking this box", and it says the
disclosure sits next to the phone field, where in fact it sits beside its tick box just above the
submit button. If you are quoting the disclosure for a texting registration or for an attorney,
open your own lead form and copy the words off it — the carriers compare what you submit against
the live page.

### What blocks the texts

- **No sender number saved: no automatic texts at all.** Every new lead is flagged for a manual
  call instead. Nothing is lost, but nobody gets an instant reply.
- **No recorded consent for a contact: no text to that contact**, ever, regardless of settings.
  They get flagged for a manual call.
- **A contact who replied STOP: no text, permanently.** That is a legal line, not a preference,
  and there is no override anywhere in the product.

### What this does behind the scenes

The acknowledgment text is treated as transactional — it answers someone who just contacted you —
so **it sends 24 hours a day and ignores your quiet hours**. Quiet hours apply to everything else.

**One honest limitation, in the same breath:** quiet hours are currently read as UTC, not your
local time zone, and the help text on the settings page does not say so. If you are in Central
time, a `21:00`–`08:00` window is really blocking 4pm to 3am in the summer and 3pm to 2am in the
winter — the offset changes with daylight saving. Until we add a time zone
setting, enter the window converted to UTC — the table in
[Leads and texting](leads-and-texting.md#5-quiet-hours) does the arithmetic for every US zone — or
leave the default alone and rely on the fact that acknowledgment texts, the only ones that fire
automatically, are exempt anyway.

### What can go wrong

- **"A sender number can only be saved once Twilio credentials are configured."** Our end. Tell
  us.
- **"That number is not provisioned for your company."** You typed a number we did not assign
  you, or typed it wrong. It must match exactly, including the `+1`.
- **"That sender number is already in use by another company."** Same — wrong number. Every
  number belongs to exactly one company, so that inbound replies never land in someone else's
  inbox.
- **"Sender number must be in E.164 format, e.g. +15125550142."** Plus sign, country code, no
  spaces, dashes, or parentheses. The hint under the field says the same thing: *"E.164, e.g.
  +15125550100."*
- **The page says "SMS not wired up".** Texting is off for this environment; every lead routes to
  a manual call until we turn it on.

---

## 9. What blocks what — the short version

| If this is not set | Then this cannot happen |
| --- | --- |
| **Contract terms** (Settings → Company) | No proposal can be created at all, so nothing can be sent |
| **Deposit type and value** (Settings → Company) | The homeowner cannot finish signing — they are told to contact you |
| **Stripe: Accepting charges = Enabled** | The homeowner can sign but has no way to pay a deposit |
| **Your own price book items** | Drafts come back priced from the 15 starter items, which are not your costs |
| **Any line still priced from an "Industry baseline" item** | That estimate cannot become a proposal — or a commercial bid — until your own unit cost or markup is on that item (a rename or a SKU does not count, and deleting the item does not either) |
| **Any line moved by an "Industry baseline" site condition** (Settings → Site conditions) | Same block, different page: the percentage that moved the price is ours until a human decides it. [Estimating §9](estimating.md#9-what-blocks-the-next-step) |
| **No site conditions at all** | Nothing is blocked, but every line is priced at flat catalog cost whatever the roof is like — no steep, storey or layer charge. [Estimating §4](estimating.md#4-the-three-settings-that-make-a-price-yours) |
| **A designated compliance document missing or lapsed** (Settings → Compliance) | No commercial bid can be submitted, and the refusal names the document. [Bidding §3](bidding.md#3-before-you-can-submit--the-compliance-vault) |
| **Trade classification and service area** (Settings → Company) | Nothing is blocked, but the public bid opportunities page matches nothing and tells you which of the two is missing |
| **Sender number** (Settings → Messaging) | No automatic text to a new lead; every lead is flagged for a manual call |
| **Verification mode still `stub`** | Signing works, but the homeowner's identity code is the fixed `0000` — beta testing only |
| **Tax rate** | Nothing is blocked; estimates go out untaxed with a notice on the page |

---

## 10. Before your first real customer

Run one job all the way through with a made-up homeowner and your own phone number:

1. Add a lead, add the property, record a measurement.
2. Build an estimate and review every line.
3. Build a Good/Better/Best proposal, press **Approve & Send**, then press **Copy link** — the
   software does not deliver the link, you do — and text or email it to yourself.
4. Open the link on your phone, pick an option, sign it, and pay a $1 deposit with a real card.

   **Check this before you start.** If your account is on `stub` verification — the setting every
   company starts on — the code is the fixed `0000` and this step works on a demo or practice copy
   of the software. On a live account, `stub` is refused: the signing step simply fails, with
   nothing on the homeowner's screen explaining why. So before you rehearse, ask whoever set your
   account up which verification mode you are on and whether stub signing is permitted on your
   deploy. If it is not, they need to switch you to `otp_sms` or `otp_email` — with the text or
   email service actually configured — and the code will arrive on the phone or email on the
   customer record instead.
5. Check the money landed in your Stripe account.

That hour is the difference between finding a problem yourself and finding it in a customer's
kitchen. When it works end to end, you are set up.

Next: [Estimating](estimating.md).
