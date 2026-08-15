# Estimating

This is the money path: a phone call comes in, you get quantities off the roof, the software drafts
a line-item estimate from your own price book, and you go through it line by line until every
number is one you would stand behind. What comes out the other end is an approved estimate you can
turn into a proposal.

The whole chapter turns on one idea. Anything the software drafted is **in pencil** — grey, dotted
underline, the word "pencil" written beside it. It counts for nothing until a person inks it. The
software will not let a penciled number leave the building.

**The path:** New lead → the property record → a measurement → Start estimate → Draft with AI →
review the draft → Submit for review → Approve → Create proposal.

---

## 1. Create the lead

A lead is the start of everything. Creating one also creates the customer record and the property
record in the same step — you never enter the address twice.

Leads from your hosted lead form and from inbound texts land in **Leads** on their own. This is how
you log one by hand, for a phone call or a referral.

1. In the left rail, click **Leads**.
2. Click **New lead** (top right).
3. Under **Who called**, pick a **Source**, then fill in **Customer name**. **Phone** and **Email**
   are both optional, but you need the phone if you ever want to text this person.
4. Tick the SMS consent box only if the homeowner actually said, on that call, that they are happy
   to get texts. Leave it alone otherwise. (The rules are in
   [Leads and texting](leads-and-texting.md).)
5. Under **Property address**, fill in **Address line 1**, **City**, **State** and **ZIP**.
   **Address line 2 (optional)** is there for units and lot numbers.
6. Add anything the estimator needs under **Call notes**.
7. Click **Create lead**.

You land on the lead's own page. The address you typed is now a property.

### What can go wrong

- **The form comes back with "Not created."** One of the required blanks is empty or the email
  address is malformed. Name, Address line 1, City, State and ZIP are all required.
- **You typed a customer who is already in the system.** The software notices and puts a **Possible
  duplicate** tag on the lead. Merging is on the lead page — see
  [Leads and texting](leads-and-texting.md).
- **You want to add a second roof for an existing customer.** There is no way to add a property on
  its own yet — a property only ever arrives with a lead or with a customer import — so log a
  second lead for that address.
- **You are looking for a Customers page.** There isn't one, and there is no menu entry for one
  either. Customers are reached through their lead or their property.

---

## 2. Open the property

From the lead page, click **View property, measurements & estimates**. You can also reach it from
**Properties** in the left rail.

The property page is the file for that roof. It shows:

- **Measurement reports** — every set of quantities anyone has entered for this address, each
  marked **Verified** or **Unverified**.
- **Estimates** — every estimate written against this property, with its status.
- **Start an estimate** — where an estimate begins.

Everything to do with this roof accretes here. The address, the measurements and the estimates stay
linked for good.

---

## 3. Get the measurements

The quantities are what the whole estimate is priced from. Nothing downstream is better than what
you put in here.

From the property page, click **Manage measurements**.

### Typing the numbers in

1. Under **New measurement**, leave **Entry mode** on **Manual**.
2. Fill in what you have under **Quantities**: **Total area (sqft)**, **Squares**, **Predominant
   pitch**, **Ridge (ft)**, **Hip (ft)**, **Valley (ft)**, **Eave (ft)**, **Rake (ft)**,
   **Penetrations (count)** and **Suggested waste (bps)**.
3. Leave any blank you do not have. A blank stays blank — it is never filled in with a guess.
4. Click **Save measurement**.

Waste is entered in basis points, which is hundredths of a percent: 10% waste is `1000`.

### Working from photos

Photo-assisted entry means you are reading the numbers off a photo instead of off a tape. **You
still type every number in yourself — nothing here is read by AI, and no AI ever reads a photo in
this product.**

1. Under **Property photos**, click **Add a photo** and pick the image. Repeat for as many as you
   want.
2. Under **New measurement**, set **Entry mode** to **Photo-assisted**.
3. Fill in **Quantities** from the photos and click **Save measurement**.

The newest photo is the one that appears later on the measurement plate beside your estimate lines.

### Ordering a report from a measurement provider is not available yet

**You cannot order an aerial measurement report from inside this software today.** The connection to
a measurement provider is a business agreement that has not been signed, so the ordering screen,
the status tracking and the automatic import of a provider's report are all switched off. Manual and
photo-assisted entry are the two supported ways to get quantities, and they are fully supported —
the estimate flow never waits on a provider. If you buy a report elsewhere, type its numbers in by
hand as a manual measurement.

### Marking a report verified

A report is **Not verified** until a person says otherwise. Click **Mark as verified** on it and the
tag changes to **Verified by** your name.

Verifying does not change any number. It is a signature: someone at your company has checked these
quantities.

If you later change a verified report's numbers, the button reads **Save changes (clears
verification)** and you get a confirmation prompt first. Saving wipes the verification, and someone
has to verify it again. That is deliberate — a verification only means something if it points at the
numbers that were actually checked.

### What can go wrong

- **"Enter valid numbers for measurement quantities."** Something non-numeric is in a number blank.
  Empty is fine; letters and stray characters are not.
- **A photo will not upload.** You will see the reason under the file picker. The most common cause
  is a file that is not an image. Photo upload needs JavaScript on; everything else on the page
  works without it.
- **You verified the wrong report.** There is no un-verify button. Save any change to the report and
  the verification clears.
- **Nothing forces a report to be verified before you draft an estimate from it.** The estimate will
  price off an unverified report perfectly happily, and the review screen will show you
  **Unverified** on the measurement plate. Look at that tag.

---

## 4. Start the estimate

Back on the property page, in the **Start an estimate** block:

1. Choose the **Job type** — **Replacement** or **Repair**.
2. Under **Link measurement (optional)**, choose the report this estimate should be priced from.
3. Click **Start estimate**.

You land in the estimate builder.

**Link the measurement now.** There is no control anywhere to attach a measurement to an estimate
after it has been started. An estimate with no measurement linked can never be drafted with AI and
can never take an assembly — the only fix is to start a fresh estimate from the property with the
report selected.

### What you are looking at

The heading reads **Estimate · replacement** (or repair), with the ticket number and **REV 1**
underneath. The stamp beside it is the estimate's status: **draft**, **review** or **approved**.

- **Lines** — the ledger. Every line is editable in place: **Description**, **Qty**, **Unit**,
  **Unit cost**, **Markup**, and the **Price** the customer sees. **Source** says where the line
  came from; **Updated** says who touched it last and when.
- **Write a line** — add a line by hand. Fill in **Description**, **Qty**, **Unit**, **Unit cost
  ($)** and **Markup (%)**, then click **Add line**.
- **Insert an assembly** — pick a saved bundle of items and click **Insert**. The software works out
  each quantity from the linked measurement. Greyed out if no measurement is linked.
- **Totals** — the tape down the right: Subtotal, Tax, Cost, Gross profit, Margin, and the Total.

If you see **Tax rate not filled in**, this estimate is untaxed. Fix it in Settings → Company;
existing estimates pick up the rate that was set when they were started.

---

## 5. Ask for an AI draft

When the estimate is a **replacement** with a measurement linked, a block appears titled **Draft
this estimate with AI**. Click **Draft with AI**.

Nothing appears for repairs. AI drafting is replacement-only. Build repairs by hand or with an
assembly.

You are taken to the review screen and the ticket starts printing: the measurement plate at the top,
the roll advancing, blank ruled lines waiting to be filled. The screen refreshes itself every couple
of seconds and shows the lines as they land.

You will also get an email when the draft is ready, if email delivery is set up for your company.
There is no notification bell in the product yet, so the review screen is where you watch it.

### What this does behind the scenes

The software sends the model your linked measurement and your price book, and asks it for two things
only: **which items** and **how many of each**. The model is told, in the instructions it is given,
that it must never return a price of any kind.

Every price on every drafted line is then worked out on the server from your own price book — the
unit cost off your item, the markup off your item. (There is a company-wide fallback markup in the
data, but no screen sets it, so in practice a blank markup on an item means exactly 0% — see
[Getting started](getting-started.md#5-your-price-book).) If the model tried to
invent an item that is not in your price book, that line is thrown away. If it asked for a quantity
more than ten times what the matching assembly formula works out for this roof, the line survives
but its confidence is forced down to **low**. If it asked for a quantity above 1,000 of anything,
the line is thrown away outright.

Every drafted line lands as **unreviewed** — in pencil. Your existing accepted, edited and
hand-written lines are never touched by a draft.

### What can go wrong

- **"Draft failed."** You get the reason on screen, plus a **Build manually** button. The estimate
  is untouched and fully editable. The commonest reason is that AI is not configured for this
  environment, which reads "AI is not configured — build this estimate manually."
- **"This is taking longer than expected."** After ten minutes the screen stops refreshing itself
  and offers **Check status** and a link back to the builder. Go back to the builder and press
  **Draft with AI** again — after ten minutes a stuck draft can always be re-requested.
- **You draft a second time.** Any line from the earlier draft that you never reviewed is struck and
  replaced. Lines you had already inked, changed, or written yourself are left exactly as they are.
- **The Source column shows something like `price_book:` and a long code.** That is the price book
  row the line was priced from. It is a raw reference, not a name — the description is the name.
- **"AI drafting default-on" in Settings does nothing yet.** The setting saves, but no estimate
  starts a draft on its own. Every AI draft in the product today is started by a person pressing
  **Draft with AI**.

---

## 6. Reading the review sheet

This is the screen the whole product is built around. Get this and you have the product.

The heading reads **AI draft review**, with **Back to builder** above it. Beside the heading you get
a running count: **N in pencil** and **N inked**. When nothing is left in pencil, a **REVIEWED**
stamp lands there instead.

Under it, in the software's own words: *"AI drafts in pencil. A line counts only once a human
re-inks it — that approval is the product's spine, and it is recorded against the draft that
produced it."*

### The four sections

The lines are grouped by what has happened to them.

| Section | What it means |
| --- | --- |
| **In pencil** | Drafted, and nobody has looked at it. Counts for nothing until you re-ink it. |
| **Inked** | You accepted it as drafted. |
| **Inked — you changed it** | You accepted it with your own quantity or cost. |
| **Struck** | Deleted. Counts for nothing in the estimate. You can put one back. |

A penciled line is grey, with a dotted underline under its numbers, and the word pencil beside it.
It is never colour alone — print the page in black and white and the distinction still reads.

### The confidence tag

Every drafted line carries a **Confidence** tag: **high**, **medium** or **low**.

Confidence is the model's own report on how solidly it derived that quantity, after the server has
had its say. It is not a probability, and it is not an opinion about your prices.

- **high** — the item and the quantity came straight off your measurement and a matching assembly
  formula, and the server checked it against that formula.
- **medium** — a reasonable step was taken. **Any item with no matching assembly formula to check
  it against is capped at medium**, no matter what the model claimed, because there is nothing
  standing behind that number but the model.
- **low** — a guess, incomplete measurement data, or a quantity that came back more than ten times
  the formula's answer.

**High confidence is not permission to skip the line.** It is a hint about which lines to look at
first.

Click **Why?** under a line to see the reason the model gave for that quantity — something like
"40 ridge ft + 10% waste". If the reason does not describe your roof, that is your signal.

### Acting on a line

Each line in the table has its own controls:

- **Ink it** — accept it exactly as drafted. The line moves to **Inked** and stops being grey.
- **Change it** — opens **Qty** and **Unit cost ($)** on the spot. Type your numbers, click
  **Save**. The line moves to **Inked — you changed it**, which is a fully reviewed line: it stops
  blocking, it counts in every total, and it is exactly as good as one you inked untouched. What it
  does *not* do is teach anything — nothing in the product learns from your corrections, and a
  changed line counts as a miss in the weekly acceptance score rather than a lesson. Change the line
  because the number is wrong, never because you think it will improve the drafting.
- **Strike** — delete it. The line moves to **Struck**, stops counting toward every total, and can
  never enter a proposal.
- **Put back** — on a struck line, restores it as inked.

If you want to change a description, a unit, or a markup, do it on the builder instead — the review
screen only opens quantity and unit cost.

**One trap worth knowing.** Pressing **Save** on a builder line without actually changing a value
does nothing at all — the line stays in pencil and keeps blocking the proposal. That is deliberate
(otherwise saving twenty untouched lines would be recorded as twenty edits, wrecking your acceptance
score), but it means the builder's **Save** is not a way to review a line. Use **Ink it** or
**Change it** on the review sheet. Change a value in the builder and the line does move — to
**Inked — you changed it**.

There is one bulk action, and it appears at the top only when there is at least one unreviewed
high-confidence line: **Ink every high-confidence line**. It inks every high-confidence line still
in pencil, in one go, each one recorded individually. Medium and low are never touched by it, and —
by design — no line the server could not check against a formula can ever be high, so this button
can never bulk-accept a *quantity* nothing verified.

**It says nothing about the price, and on a new company that matters.** You are given one assembly
out of the box, so on a replacement job this button can appear on your very first estimate — and the
lines it inks are priced from the 15 industry-baseline items you were given with it. Those are not
your costs. Inking them in bulk does not make them yours, and **every one of them still blocks the
proposal**; you will find that out at the **Create proposal** step, not here. See
[§7](#7-what-blocks-the-next-step). The button is a shortcut through the quantity review, not
through the pricing review.

### The measurement plate

At the foot of the sheet (at the top while the draft is still printing) is the **Measurement
plate**: the property photo clipped in under four corner marks, with every quantity the estimate
was priced from listed beside it. Anything you never entered reads **not measured**. The tag at the
top right says **Verified** or **Unverified**.

**No lines are drawn over the roof, and none ever will be from this data.** The product stores
lengths, not shapes. An outline traced over a homeowner's real roof would be invented measurement
data printed on the exact surface the price comes from. The photo is a reference and is labelled
**Photo — not to scale**.

### What can go wrong

- **"Not saved" at the top of the screen.** Read the sentence. Usually it means the line was
  replaced by a newer AI draft while you were working, or the estimate was approved by someone else
  in the meantime.
- **A line vanished while you were reading it.** Someone requested a fresh draft. Unreviewed drafted
  lines get struck and replaced; nothing you had inked was affected.
- **All the controls are gone.** The estimate has been approved. Approving locks the lines. Go to
  the builder and click **Create new revision**.
- **You struck a line and want it back, but the draft is running again.** The **Struck** section
  stays available on this screen no matter what the draft is doing, exactly so you can always put a
  line back.

---

## 7. What blocks the next step

Read this section carefully. A contractor who does not know these rules will think the software is
broken.

The estimate itself has no send button. What the homeowner eventually sees is a **proposal**, and a
proposal is created from an approved estimate. **Two conditions have to hold before the software
will create that proposal**, and it enforces both on the server — not just by hiding a button.

**1. No live line may still be in pencil.** Any line still sitting in **In pencil** blocks it. Ink
it, change it, or strike it. Struck lines never block anything.

**2. No live line may be priced from an industry baseline.** **Every new company is given a starter
catalog** — 15 items, loaded when your account was created; see
[Getting started](getting-started.md#5-your-price-book). Those rows are real, sensible roofing
numbers, but they are *somebody else's* numbers. They are labelled **Industry baseline** on the
price book page and drawn in pencil there for the same reason they are drawn in pencil everywhere
else: nobody at your company has confirmed them.

This is not a hypothetical branch you might avoid. Unless you replaced the starter items before
your first draft, **your first estimate will be full of baseline-priced lines**, and it will not
become a proposal until you deal with them.

A line priced from one of those rows blocks the proposal **even after you have inked it**. Inking
the line says you checked the quantity. It does not say the price is yours.

This is the one rule in the product that is not about convenience. The software will not put a
number in front of a homeowner, over your name, that was derived from somebody else's cost data and
presented as your own price.

**How to clear a baseline line.** Put your own number on the price book row it came from. That is
the fastest route and it needs no work on the estimate at all:

- **Open Settings → Price book, open the starter item, type your own Unit cost (or Markup), and
  press Save.** The **Industry baseline** tag comes off the row, and every line on every estimate
  priced from it stops blocking immediately. Nothing on the estimate has to be touched.
- **Or import your real costs** — Settings → Price book → **Import from CSV**, choosing **Update it
  in place** at the apply step so rows matching a starter item by name and unit take your cost and
  lose the tag. (Brand-new imported rows are your own numbers and are never tagged in the first
  place.)
- **Or add your own item by hand** under **Write a new item** — and then, on the estimate, strike
  the baseline-priced line and add or re-draft the line against your item. This is the long way
  round, and it is only necessary if you would rather not touch the starter row.

**Two edits that look like they should clear it and do not.** Both are deliberate:

- **A name or SKU change alone.** Renaming "Architectural Shingles (bundle)" to whatever you call it
  at the counter, or filling in the part number you order it by, leaves the tag exactly where it
  was. The block is about the *price*, and neither of those is a price. Type a cost.
- **Delete item.** A line holds the price it was drafted at, so deleting the starter row leaves that
  industry-baseline number sitting on the line and it keeps blocking — deleting is not a way out.
  If you delete rather than reprice, you also have to strike each affected line and add the work
  back against your own item.

**Repricing the row does not reprice estimates already built from it.** Lines keep the number they
were drafted at. The block lifts, but if you want your new cost on an existing estimate, edit the
line or re-draft it. If a line keeps blocking after you fixed the price, check that what you changed
was the cost or the markup — not just the name.

### Where you will see the block

- On an approved estimate, a notice reading **Still in pencil**: *N lines still need review
  (unreviewed or industry-baseline) before a proposal can be created.*
- The **Create proposal** button does not appear at all until both conditions are met.

The notice gives you a count, not a list — **it does not tell you which lines are baseline-priced,
and the review screen does not mark them either.** The **Industry baseline** tag lives only on the
price book page today.

**You do not have to find them, though.** Because the block lives on the price book item and is
cleared there, the reliable move is to go and clear the items — not to work out which lines they
are attached to:

1. Open **Settings → Price book** in a second tab. Every item still carrying the grey **Industry
   baseline** tag is a potential blocker. On a company that has not replaced anything, that is all
   15 starter items: Architectural Shingles (bundle), Ridge Cap Shingles, Synthetic Underlayment
   (roll), Ice & Water Shield (roll), Drip Edge, Starter Strip, Roofing Nails (box), Pipe Boot,
   Ridge Vent, Tear-Off Labor, Install Labor, Steep-Slope Labor Adder, Tear-Off Disposal, Roofing
   Permit, Material Delivery.
2. Put your own **Unit cost** (or **Markup**) on each one and press **Save**. The tag comes off as
   you go. Clearing all 15 clears the block on every estimate at once, including lines you already
   inked and lines that came in from **Insert an assembly** — the one starter assembly is built from
   those same items, so it stops blocking too.
3. Go back to the estimate and refresh. The count should be zero. Nothing on the estimate needed
   striking or re-entering.

If the count will not go down and no line is left in pencil, one of those items still has its tag —
usually because what was edited on it was the name rather than the cost, or because it was deleted
instead of repriced (a deleted item leaves its price on the lines already drafted from it, and those
still block; strike and re-add those lines against your own item).

**A third thing gates the proposal, and it is not about lines:** your company must have contract
terms saved in Settings → Company. Without them the software refuses to create a proposal at all.
[Getting started](getting-started.md) covers why.

---

## 8. Finish the estimate

1. **Submit for review** (optional). Moves a draft into **review** and puts it on the owner's
   **Today** screen as "Approve the estimate". Skip it if you are approving your own work.
2. **Approve.** This locks the lines. Only the owner, or the person who created the estimate, can
   approve.
3. **Create new revision.** Approved and something has to change? This clones the estimate into a
   fresh draft at the next revision number, with the struck lines left behind. The approved one
   stays on the record exactly as it was.
4. **Create proposal.** Appears once the estimate is approved and both blocking conditions above
   are clear. It builds a starter Good option from every line on the estimate; tiers, upgrades and
   pricing come next in [Proposals and signing](proposals-and-signing.md).

### What can go wrong

- **"must be in draft status to submit for review."** It has already been submitted or approved.
- **"is already approved."** Someone got there first. Refresh.
- **"create a new revision to edit its lines."** You are editing an approved estimate. Make a
  revision.
- **You approved too early.** Nothing is lost. Create a new revision, fix it, approve that.

---

## 9. What happens to your numbers over time

The first estimate you write in this software is the worst one it will ever produce, and that is by
design.

**Your price book becomes yours.** Every item you import or write by hand is yours from the moment
it exists, and every starter item becomes yours the moment you put your own cost on it. Every
drafted line priced from one of your own items stops blocking proposals. The more of your catalog is
yours, the less friction the review screen has — and there is a point where baseline lines stop
appearing at all, because there is nothing baseline left to price from.

**Your assemblies make the draft sharper.** An assembly is a bundle of items with a quantity formula
against the measurement. The draft is shown your assemblies and told to use them as its primary
guide, and the server checks every proposed quantity against the matching formula. An item covered
by an assembly formula can earn **high** confidence; an item with no formula behind it is capped at
**medium** forever.

**Assemblies cannot be created or edited anywhere in the software** — the price book page says so
itself ("Formulas are read-only here."), and there is no screen, import, or setting that writes one.
**You are given exactly one**, *Standard Asphalt Replacement*, and only we can add another. Three
consequences worth knowing on day one:

- **Insert an assembly** on the builder offers that one recipe and nothing else.
- On a **replacement** job, drafted lines can reach **high** confidence straight away, so the bulk
  **Ink every high-confidence line** button can appear on your very first estimate. Read the warning
  under [Acting on a line](#acting-on-a-line) before you press it.
- On repairs and anything else, no line can ever reach **high**, so that button never appears and
  every line is reviewed by hand. That is not a temporary state you grow out of; it lasts until we
  build you an assembly for that kind of work.

**Every decision you make on the review screen is recorded.** Ink, change, strike — each one is
written against the draft that produced the line, with your name and the time. Once a week those
decisions are rolled into an acceptance rate you can see in Settings → AI drafting: how many drafted
lines your team accepted, changed, struck or never looked at.

That number is a gate, not a scoreboard. Until it clears the bar, an owner cannot turn on wider
automatic drafting. It is the product proving itself against your own review record before it is
allowed to do more.

**None of it changes your prices on its own.** No amount of history lets the software price a line.
Prices come from your price book, and your price book changes when a person changes it.

---

## What this does behind the scenes

Three things worth knowing, because they are what makes the rest of this chapter trustworthy.

**The AI never prices anything.** It is asked for items and quantities, told explicitly never to
return a dollar amount, and its answer is checked against your catalog before a single price is
worked out on the server from your own numbers. An item it invents is dropped. A wild quantity is
dropped or downgraded.

**Nothing is silently deleted.** Striking a line does not remove it — it marks it void. It stops
counting toward every total, it can never enter a proposal, and it stays on the ticket where you can
see what came off and put it back.

**Every state change is written down.** Requesting a draft, the draft's progress, each line you ink
or change or strike, verifying a measurement, approving the estimate, creating a revision — each
one appends a record with who did it and when. That trail is never edited and never overwritten. It
is what lets you answer, months later, exactly how a number on a signed contract came to be.

---

## Where to next

- [Proposals and signing](proposals-and-signing.md) — turning an approved estimate into Good/Better/
  Best and getting it in front of the homeowner.
- [AI and trust](ai-and-trust.md) — the fuller answer on what the AI does and does not do.
- [Getting started](getting-started.md) — the price book, and the settings that gate sending.
