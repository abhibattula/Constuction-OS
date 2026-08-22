# Estimating

This is the money path: a phone call comes in, you get quantities off the roof, the software drafts
a line-item estimate from your own price book, and you go through it line by line until every
number is one you would stand behind. What comes out the other end is an approved estimate — which
becomes a proposal for a homeowner, or the priced scope inside a
[bid package](bidding.md) for a general contractor.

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

A commercial invitation to bid does not start here. It starts on **Bids** — see
[Bidding](bidding.md#1-record-the-invitation) — and the estimate you write for it is the same
estimate this chapter describes.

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
you put in here — and since the software started pricing **site conditions** (§4), the report is
also what decides whether a job is charged as steep, two-storey or a tear-off of two layers.

From the property page, click **Manage measurements**.

### Typing the numbers in

1. Under **New measurement**, leave **Entry mode** on **Manual**.
2. Fill in what you have. The blanks are grouped in the order a roof is actually measured:

   | Group | Blanks |
   | --- | --- |
   | **Roof and pitch** | Total area (sqft), Squares, Predominant pitch, Steep area (sqft), Low-slope area (sqft) |
   | **Edges and lines** | Ridge, Hip, Valley, Eave, Rake, Flashing, Step flashing, Gutter, Downspout — all in feet |
   | **Penetrations** | Penetrations (count), Skylights (count), Chimneys (count) |
   | **Structure and access** | Stories, Existing layers, Decking condition, Decking to replace (sqft), Access rating, Suggested waste (bps) |

3. Click **Save measurement**.

Waste is entered in basis points, which is hundredths of a percent: 10% waste is `1000`.

**Predominant pitch is one control, and it is the one the money comes off.** Pick it from the list
(`4/12`, `8/12`, and so on) and the software works the rise out of it. There is no second box for
the rise, deliberately: two boxes could disagree, and on a walk-on roof that disagreement was worth
$500 in steep-slope labor.

### Blank is not zero

The page says this in its own words and it is the most important sentence on the screen:

> Leave a field blank when it was not measured. Blank is not zero — a blank field tells the estimate
> that a condition could not be checked, instead of pricing the job as though the answer were none.

If nobody counted the layers, leave **Existing layers** blank. The estimate will then tell you that
the tear-off condition **could not be checked** — which is a question you can answer — rather than
quietly pricing the roof as one layer, which is an answer nobody gave.

### Working from photos

Photo-assisted entry means you are reading the numbers off a photo instead of off a tape. **You
still type every number in yourself — nothing here is read by AI, and no AI ever reads a photo in
this product.**

1. Under **Property photos**, click **Add a photo** and pick the image. Repeat for as many as you
   want.
2. Under **New measurement**, set **Entry mode** to **Photo-assisted**.
3. Fill in the quantities from the photos and click **Save measurement**.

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
numbers that were actually checked. It is also the route the software uses when the AI claims to
have spotted something on the roof: see [§8](#8-reading-the-review-sheet).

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

## 4. The three settings that make a price yours

An estimate is only as good as the catalog behind it. Three sheets in **Settings** decide what a
number means before any estimate is written, and a company that skips them gets a flat catalog price
on every job regardless of what the roof is like.

### Crews — what an hour of your labor actually costs

**Settings → Crews.** In the page's own words: *a crew is an average burdened cost and a size, not a
roster.*

**Write a new crew** takes five blanks: **Name**, **People**, **Wage ($/hr)** per person,
**Burden (%)** over that wage, and **Hours/day**. The burden is payroll tax, workers' comp and
general liability; in roofing it is routinely 40% or more, and a wage on its own understates what a
day costs you badly. The blank opens at 45% for that reason.

The page prints the arithmetic so you can reproduce it on a calculator:

```
Loaded hourly  =  size × base wage × (1 + burden)
Loaded daily   =  hours per day × loaded hourly
```

**A crew is not a list of names and it does not schedule anybody.** It is a cost per hour with a
size attached, and its only job is to be divided into a production rate.

### Deriving a labor cost instead of typing one

On any price book item, under **Labor basis**, you can point the item at a crew instead of typing a
labor cost:

- **Units per crew-day** — "this crew lays 30 squares of shingle a day"; or
- **Crew-hours per unit** — "this takes 0.4 crew-hours a square".

The software divides the crew's loaded cost by the production rate and writes the answer into the
item's labor component. The row then carries a **Labor from *[crew]*** tag, and the page says
**Derived from *[crew]*** with the rate beside it.

**A wage rise does not reprice anything by itself.** Change a crew's wage, size, burden or hours and
every item derived from it goes stale — the crews page shows **N items out of date** and the price
book shows **Derived labor has fallen behind its crew** with the list. Nothing has moved. Pressing
**Recompute every stale item** is what moves it, and it is one deliberate, recorded act.

That is the point, not an omission. A wage edit that silently repriced the catalog would silently
reprice every drafted estimate sitting in someone's review queue, including ones already sent to a
customer's kitchen table. Prices change when a person changes them.

**One thing that has no screen yet:** the starter catalog you were given includes a starter crew,
but none of the fifteen starter items points at it. Until you point an item at a crew yourself, a
baseline estimate reports zero labor hours — which matters only if you use per-labor-hour overhead
(§5).

### Site conditions — the reason a hard roof costs more

**Settings → Site conditions.** The page's own lede says what these are for:

> A steep, two-storey, two-layer roof costs more LABOR and not one cent more shingle. A condition
> names that fact, says which measurement decides it, and multiplies the cost component it actually
> drives — so every adjustment on an estimate can be shown to a customer with the reason it applied.

Each condition carries:

| Blank | What it is |
| --- | --- |
| **Code** | What a bid document prints — `STEEP_GT`, `HIGH_2STORY` |
| **Name** | What a person calls it |
| **Kind of condition** | one of `pitch`, `story`, `layers`, `access`, `shift`, `complexity`, `region`, `other`. It files the condition; it does not decide anything |
| **Adjusts** | which part of the cost this moves: material, labor, equipment, sub, other, or every component |
| **By (%)** | `+25` adds a quarter. A negative number is a discount |
| **Order** | Low first. Conditions stack multiplicatively, so order decides cents |
| **When does it apply?** | when a measurement compares, when a measurement is in a band, to every job, or by hand only |
| **Which items does it reach?** | tick the kinds of price book item it may adjust — a pitch band belongs on labor alone, because a steep roof costs more labor and not one cent more shingle |

**Order really does decide cents.** Two bands of +25% applied one after the other are not +50%;
each one multiplies what the one before it left. The software applies them in the order you set,
rounds each step against the running cost, and records what it did — which is what makes the
explanation on the estimate add up exactly (§6).

**If your company has no conditions at all**, the conditions page offers **Add the industry bands**
— the trade's standard bands, the ones Xactimate carries and NECA's labor-unit manual publishes.
They land in pencil, labelled **Industry baseline**, because the percentages are somebody else's.
**A line priced with a baseline band blocks a proposal and blocks a bid submission** until a human
sets the percentage, exactly as a baseline-priced item does (§9). Read the number, decide it is
yours, and save it.

**Retiring a condition does not move a price you have already quoted.** The confirmation says so:
*"It stops applying to new pricing. Estimates already priced keep their own copy of the factor and
the reason, so nothing you have quoted moves."*

### Waste — and the one place it is silently ignored

Waste lives on the price book item: a **Takes waste** tick and a **Default waste (%)**.

The software resolves a line's waste factor in this order, and stops at the first answer it finds:

1. the assembly item's own waste, if the line came from an assembly;
2. the item's **Default waste (%)**;
3. the measurement report's **Suggested waste (bps)**;
4. otherwise zero.

**And then forces it to zero if the item is not ticked "Takes waste".** Underlayment takes waste;
a permit does not.

**One case is worth knowing about, because nothing on the screen says it.** If an item's quantity
formula already multiplies waste in itself, the software forces that line's waste factor to zero so
the customer is never charged twice. It is the right answer for the money — but the item's **Takes
waste** and **Default waste (%)** settings are ignored on that line and nothing tells you. If you
set a waste factor on an item and it appears to do nothing, that is the reason to check first.

### The five components of a cost

Every item's unit cost is the sum of five parts: **Material**, **Labor**, **Equipment**, **Sub** and
**Other**. The unit cost is printed as their sum, and you edit the parts.

**Entering a cost as a single total is allowed and it costs you two things.** The whole amount lands
in **Other**, the row is tagged **Cost not split**, and:

- a site condition that adjusts *labor* cannot reach it — there is no labor on that line to
  adjust; and
- per-labor-hour overhead has no basis to work from on that line.

The estimate says so where you meet it: *"This line's cost was entered as a total, so nobody has
said what part of it is labor. A condition adjusts a PART of a cost — split it below and the ones
that apply to this roof will start reaching it."*

---

## 5. Start the estimate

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
- **Why these numbers** — one expandable row per line, under the ledger. This is where a line's
  waste, its components, its type, and every site condition that moved it live. See
  [§6](#6-why-a-price-moved).
- **Write a line** — add a line by hand: **Description**, **Qty**, **Unit**, **Unit cost ($)** and
  **Markup (%)**, then **Add line**.
- **Insert an assembly** — pick a saved bundle of items and click **Insert**. The software works out
  each quantity from the linked measurement. Greyed out if no measurement is linked.
- **Totals** — the tape down the right: Subtotal, Tax, and the Total, with Cost, Gross profit and
  **Gross margin** torn off below the double rule as the cost basis.
- **Not in this total** — a second tape, printed only when the estimate has lines that are priced
  and deliberately excluded from the bid. See **line types** below.
- **Pricing** — how this estimate recovers overhead and profit. Owner and office only.

If you see **Tax rate not filled in**, this estimate is untaxed. Fix it in Settings → Company;
existing estimates pick up the rate that was set when they were started.

If you see **No site conditions configured**, nothing on this estimate reflects pitch, storey height
or layer count — every line is priced at its flat catalog cost. That is §4.

### Line types — six kinds of line, four of which are not in the total

Open a line under **Why these numbers** and one of the blanks is **Line type**. It matters, because
four of the six carry money that is not in the Subtotal:

| Line type | What it does to the money |
| --- | --- |
| **Standard — priced into the estimate** | The ordinary kind. In the Subtotal. |
| **Allowance — a capped figure** | In the Subtotal, like a standard line. The bid document restates it under Allowances, at the amount the base bid carries — there is no separate cap field, so the amount you price it at *is* the cap. |
| **Unit price — a rate, billed at actual** | A rate you are quoting. **Not** in the Subtotal; it appears under **Not in this total** and, on a bid document, in its own schedule. |
| **Alternate — priced, outside the base bid** | An add or a deduct the customer may take. **Not** in the Subtotal. |
| **Optional — offered, not included** | Priced work they may elect. **Not** in the Subtotal. |
| **Note — no money** | Carries nothing at all. It still prints, on the estimate and on the bid document, with no price against it. |

The moment you change a line to one of the four, the **Subtotal falls by that line's price** and the
amount reappears under **Not in this total**. Nothing is lost and nothing is hidden — but if you
were not expecting it, that is what happened.

**A proposal can only carry base-bid lines.** Alternates, optional items and unit-price lines cannot
be put in a Good/Better/Best tier, and the tier builder will not offer them. The residential way to
offer an add is another tier or an upgrade line. The commercial way is the
[bid document](bidding.md#5-the-bid-document), which has a section for each of them.

**And you cannot change the type back on an approved estimate**, because an approved estimate's
lines are locked. If you mark a line alternate and then need it in a proposal, create a new
revision, change it back, and approve that.

### The line drawer: before waste, after waste, and what it is made of

Expanding a line under **Why these numbers** gives you, on an unlocked estimate:

- **Before waste** — the quantity before any waste factor.
- **Waste (%)** — the factor.
- **Billed** — not a blank. It is worked out from the two beside it, and it is the number that gets
  priced.
- **Line type** and **Taxable**.
- The five **cost components** (Material, Labor, Equipment, Sub, Other) with the **Unit cost**
  printed as their sum.

The billed quantity is derived on purpose. An estimator can see, defend and override a waste factor;
nobody can defend a number that already has waste multiplied into it and no record of how much.

The ledger row above still takes a billed quantity typed directly — and if you type one there, the
software sets the pre-waste quantity to match and the factor to zero, because somebody who types 71
means 71 billed.

**Saving the components makes that cost yours**, and it clears the site conditions recorded against
that line — they described a price book figure the line is no longer carrying.

### Pricing: per-line markup, or cost-plus

The **Pricing** block is owner and office only. It has two modes, and the note on the block strip
tells you which one you are in.

**Per-line markup** is the default and it is how every estimate written before this feature works.
Margin is carried on each line's **Markup (%)**. Estimate-level overhead, contingency and profit are
not applied at all. The only thing settable here is the **Tax basis**.

**Cost-plus** is the commercial way to price, and it is what a general contractor's bid tab expects.
The block prints the buildup, in the order the software actually computes it:

| Term | What it is |
| --- | --- |
| **Direct cost** | The sum of the line costs |
| **Contingency (x%)** | A percentage of direct cost |
| **Overhead** | **None**, **Per labor hour** (a dollar rate × the estimate's labor hours), or **Percent of cost** |
| **Burdened cost** | Direct + contingency + overhead |
| **Profit** | **Markup on cost** or **Margin on price**, at the rate you set |
| **Subtotal** | Burdened cost + profit |
| **Tax basis** | Full subtotal, materials only, or none |

Under cost-plus every line's markup is zero by rule — the Markup column draws a dash and no blank,
because a blank the software would refuse is a trap rather than a control.

**Markup and margin are not the same number.** The page says it beside the choice: *20% markup on
$100 of cost is $20; a 20% margin on price is $25. The method is half the number.*

### Gross margin is not your profit rate

This one has bitten people who wrote the software, so it is worth a heading.

The Totals tape prints **Gross margin**. Under cost-plus that figure includes **the overhead
recovery as well as the profit**, so it reads *larger* than the profit rate you configured in the
Pricing block. The Pricing block says so on the sheet: *"The tape's gross margin includes the
overhead recovery as well as this profit rate, so it reads larger than the rate set here. It is not
the profit rate."*

If you read a 28% gross margin as 28% profit and bid the next job to match, you have bid your
overhead away. Your profit rate is the one you typed under **Profit (%)**.

### Switching between the two

The switch is one button — **Switch to cost-plus pricing** or **Switch to per-line markup** — and it
refuses in both directions rather than quietly dropping money:

- switching **to cost-plus** is refused while any line still carries a markup, and it names the
  lines;
- switching **back** is refused while estimate-level overhead, contingency or profit is set.

Clear whichever it names, then switch.

---

## 6. Why a price moved

Under the ledger is a block headed **Why these numbers**, with one expandable row per line. This is
the trust surface of the whole estimating feature, and it is where you answer a customer who asks
what a charge is for.

Expand a line and you get:

- **Before conditions** — what the line cost at flat catalog price.
- **One row per applied condition** — its name, its code, the **reason it applied to this roof**
  written out ("this report records a pitch rise of 9, and the band starts at 8"), the percentage,
  which component it moved, and **the cents it added**.
- **With conditions** — the line's cost after all of them.

**The figures add up exactly, and that is a guarantee rather than a rounding convention.** The
software rounds each condition against the running cost and stores what it did at the moment it
priced the line, so `before + what each one added = after`, to the cent. The panel says the
arithmetic out loud underneath. A panel whose numbers do not add up to the number beside them is not
an explanation; it is an argument with a customer that nobody can win.

### The conditions that did *not* apply

Below the applied ones is **Not applied, as things stand today**, and it distinguishes two things a
missing charge can mean:

- **Did not apply** — the condition was checked and this roof does not meet it. "Did not apply —
  this report records a pitch rise of 4, and the band starts at 8."
- **Could not be checked**, marked **Not measured** — the report has no value for the measurement
  the condition reads. "Could not be checked — this report records no storey count."

A charge that is absent looks identical either way on a total. They are completely different things
to tell an estimator, and the second one is a question you can go and answer.

That list is evaluated against the price book and the measurement **as they stand now**, not as they
stood when the line was priced — so it answers "what would apply today", which is what you want when
a charge is missing.

### The estimate keeps its own copy

Everything in the applied list is a snapshot taken when the line was priced: the percentage, the
reason, the cents. Change a condition's percentage tomorrow, or retire it altogether, and an
estimate you have already priced does not move. Re-price it deliberately, or write a new revision.

---

## 7. Ask for an AI draft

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

The software sends the model three things: your linked measurement report, your **assemblies with
their quantity formulas**, and your price book **as a list of item names, kinds and units**.

**Your costs are not in that list.** Not the unit cost, not the markup, not a component. The model
is asked which items and how many, and it is never shown a number it could echo back as a price.

What it returns is a list of lines — each an item id from your catalog, a quantity **before waste**,
a short reason and a confidence word — plus four advisory things it is allowed to *say* and never to
*do*:

- **which site conditions it thinks apply** to this roof;
- **what it thinks it can see** on the roof that your report does not record;
- scope notes and exclusions;
- a list of things it could not price and recommends you handle as unit-price work.

**The server decides all of it.** It evaluates every site condition itself, against your measurement
report, whatever the model suggested — applying ones the model never mentioned and refusing ones it
did. It resolves waste itself and applies it to the model's pre-waste quantity. And it prices every
line from your own catalog: the unit cost off your item, the markup off your item.

If the model tried to invent an item that is not in your price book, that line is thrown away. If it
asked for a quantity more than ten times what the matching assembly formula works out for this roof,
the line survives but its confidence is forced down to **low**. If it asked for a quantity above
1,000 of anything, the line is thrown away outright. It may only choose three of the six line
types — standard, unit price and note — because an allowance is a dollar figure and an alternate
decides what sits in the base bid, and neither of those is a machine's call.

**One formula is deliberately withheld from it.** If one of your assembly formulas already
multiplies waste in, the software does not show the model that formula — it tells it the formula was
withheld and why. Asking for a pre-waste number while showing a formula that includes waste is how
you get waste charged twice.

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

## 8. Reading the review sheet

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
- **low** — a guess, incomplete measurement data, a quantity that came back more than ten times the
  formula's answer, **or a line the server is deliberately holding** because a site condition on it
  could not be checked without a measurement only the model claims to have. That last one is the
  next section.

**High confidence is not permission to skip the line.** It is a hint about which lines to look at
first.

Click **Why?** under a line to see the reason the model gave for that quantity — something like
"22 squares x 3 bundles a square". The model is asked for the quantity BEFORE waste and your own
waste factor is added afterwards, so a reason that mentions waste is itself a warning sign. If the
reason does not describe your roof, that is your signal.

On an estimate drafted before this version of the software, the reason may be gone: the record it
was stored in has an older shape. The line says so where the reason would be, rather than looking
like a line the model never explained. Re-draft the estimate to get it back.

### What the AI suggested, and what the server did

When a draft carries anything advisory, a block appears near the top of the review sheet headed
**What the AI suggested, and what the server did**. It is drawn in pencil, it has no controls on it,
and it says, in its own words: *"None of this priced anything."* Three things can be in it.

**Measurements the model says it observed.** The model can report something it thinks it can see —
"this looks like two layers". The software **never prices from it**. What happens instead:

- if your report already records that field and the model's number matches yours, the entry reads
  **Already measured** and nothing was done with it. The price came off your number, not the
  model's;
- if your report records that field and the model's number is **different**, it reads **Disagrees
  with your report** and prints both. Nothing was priced from the model's number and there is no
  button to accept it — but "your report records 1 and the model says it saw 3" is worth knowing
  before you send a price;
- if your report leaves it blank, it reads **Not confirmed**, and every line whose site conditions
  could not be checked without it is **held at low confidence**. The block tells you how many, and
  it is the reason those lines read low;
- if it is not a measurement this product stores at all — or is one the software works out for
  itself from your other numbers, like the pitch multiplier — it says so and nothing was done with
  it. You are only ever asked to confirm a number there is a field for.

**This is the front door to that hold, and it is the only one.** If you go and look at the roof and
the model was right, put the number on the measurement report yourself. The block links you there,
and it tells you what that costs: **saving a quantity clears that report's verification**, so
somebody has to verify it again. That is the point. A number nobody has stood behind must not price
a job, and the software will not let the model's guess become a charge without a person's name
against it.

**Site conditions the model named**, each marked **Applied** or **Not applied** with the server's
own reason — "this report records a pitch rise of 4, and the band starts at 8". The model's opinion
is advisory in both directions and the server checks every predicate itself.

**Lines the server would not write.** The model can propose a line the server refuses: an item that
is not in your catalog, a quantity beyond anything a single line can carry, or an allowance or
alternate, which are yours to decide and not the model's. Each one is named here with the reason.
The same block says how many lines were kept but marked low confidence because the quantity was more
than ten times what your own assembly formula produces for this roof.

**Applied without the model asking.** Conditions your measurement earned that the model never
mentioned. This one exists so the list above cannot be mistaken for the whole set of conditions
considered: the money moved on your report's evidence, not on the model's opinion.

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

If you want to change a description, a unit, a markup, a waste factor, a line type or a cost
component, do it on the builder instead — the review screen only opens quantity and unit cost.

**One trap worth knowing.** Pressing **Save** on a builder line without actually changing a value
does nothing at all — the line stays in pencil and keeps blocking the proposal. That is deliberate
(otherwise saving twenty untouched lines would be recorded as twenty edits, wrecking your acceptance
score), but it means the builder's **Save** is not a way to review a line. Use **Ink it** or
**Change it** on the review sheet. Change a value in the builder and the line does move — to
**Inked — you changed it**.

There is one bulk action, and it appears at the top only when there is at least one unreviewed
high-confidence line: **Ink every high-confidence line**. It inks every high-confidence line still
in pencil, in one go, each one recorded individually. Medium and low are never touched by it, and —
by design — no line the server could not check against a formula can ever be high, and no line the
server is holding for an unconfirmed measurement can ever be high. So this button can never
bulk-accept a *quantity* nothing verified.

**It says nothing about the price, and on a new company that matters.** You are given one assembly
out of the box, so on a replacement job this button can appear on your very first estimate — and the
lines it inks are priced from the 15 industry-baseline items you were given with it. Those are not
your costs. Inking them in bulk does not make them yours, and **every one of them still blocks the
proposal**; you will find that out at the **Create proposal** step, not here. See
[§9](#9-what-blocks-the-next-step). The button is a shortcut through the quantity review, not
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

## 9. What blocks the next step

Read this section carefully. A contractor who does not know these rules will think the software is
broken.

The estimate itself has no send button. What the homeowner eventually sees is a **proposal**, and a
proposal is created from an approved estimate. **Three conditions have to hold before the software
will create that proposal**, and it enforces all three on the server — not just by hiding a button.

**1. No live line may still be in pencil.** Any line still sitting in **In pencil** blocks it. Ink
it, change it, or strike it. Struck lines never block anything.

**2. No live line may be priced from an industry baseline.** **Every new company is given a starter
catalog** — 15 items, loaded when your account was created; see
[Getting started](getting-started.md#5-your-price-book). Those rows are real, sensible roofing
numbers, but they are *somebody else's* numbers. They are labelled **Industry baseline** on the
price book page and drawn in pencil there for the same reason they are drawn in pencil everywhere
else: nobody at your company has confirmed them.

**3. No live line may carry an industry-baseline site condition.** This is the new one, and it
catches people who have carefully cleared every price book item. If you pressed **Add the industry
bands** on Settings → Site conditions, those percentages are ours, not yours — and a line whose
price was moved by one is blocked for exactly the reason a baseline-priced line is. Open the
condition, decide the percentage, and save it.

This is not a hypothetical branch you might avoid. Unless you replaced the starter items before
your first draft, **your first estimate will be full of baseline-priced lines**, and it will not
become a proposal until you deal with them.

A line priced from one of those rows blocks the proposal **even after you have inked it**. Inking
the line says you checked the quantity. It does not say the price is yours.

This is the one rule in the product that is not about convenience. The software will not put a
number in front of a homeowner, over your name, that was derived from somebody else's cost data and
presented as your own price. **The same three conditions block a commercial bid submission**, and
there they are joined by two more — see [Bidding §6](bidding.md#6-submitting-the-bid).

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
- The **Create proposal** button does not appear at all until every condition is met.

The notice gives you a count, not a list — **it does not tell you which lines are baseline-priced,
and the review screen does not mark them either.** The **Industry baseline** tag lives on the price
book page and on the site conditions page, and nowhere else.

**You do not have to find them, though.** Because the block lives on the price book item and on the
condition, and is cleared there, the reliable move is to go and clear those — not to work out which
lines they are attached to:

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
3. Open **Settings → Site conditions** and do the same for anything still tagged **Industry
   baseline** there.
4. Go back to the estimate and refresh. The count should be zero. Nothing on the estimate needed
   striking or re-entering.

If the count will not go down and no line is left in pencil, one of those items or bands still has
its tag — usually because what was edited on it was the name rather than the cost, or because it was
deleted instead of repriced (a deleted item leaves its price on the lines already drafted from it,
and those still block; strike and re-add those lines against your own item).

**A fourth thing gates the proposal, and it is not about lines:** your company must have contract
terms saved in Settings → Company. Without them the software refuses to create a proposal at all.
[Getting started](getting-started.md) covers why.

---

## 10. Finish the estimate

1. **Submit for review** (optional). Moves a draft into **review** and puts it on the owner's
   **Today** screen as "Approve the estimate". Skip it if you are approving your own work.
2. **Approve.** This locks the lines. Only the owner, or the person who created the estimate, can
   approve.
3. **Create new revision.** Approved and something has to change? This clones the estimate into a
   fresh draft at the next revision number, with the struck lines left behind. The approved one
   stays on the record exactly as it was.
4. **Create proposal.** Appears once the estimate is approved and every blocking condition above is
   clear. It builds a starter Good option from every base-bid line on the estimate; tiers, upgrades
   and pricing come next in [Proposals and signing](proposals-and-signing.md).

**Or attach it to a bid package.** An approved estimate is also what prices a commercial bid — on
the bid package, **Attach an approved estimate**. Nothing about the estimate changes; the bid
package reads it. See [Bidding](bidding.md).

### What can go wrong

- **"must be in draft status to submit for review."** It has already been submitted or approved.
- **"is already approved."** Someone got there first. Refresh.
- **"create a new revision to edit its lines."** You are editing an approved estimate. Make a
  revision.
- **You approved too early.** Nothing is lost. Create a new revision, fix it, approve that.

---

## 11. What happens to your numbers over time

The first estimate you write in this software is the worst one it will ever produce, and that is by
design.

**Your price book becomes yours.** Every item you import or write by hand is yours from the moment
it exists, and every starter item becomes yours the moment you put your own cost on it. Every
drafted line priced from one of your own items stops blocking proposals. The more of your catalog is
yours, the less friction the review screen has — and there is a point where baseline lines stop
appearing at all, because there is nothing baseline left to price from.

**Your conditions become yours the same way.** The industry bands land in pencil and stop blocking
the moment a human decides the percentage. After that, every estimate you write charges a steep,
two-storey, two-layer roof what it actually costs you — with the reason printed beside the money.

**Your crews make your labor honest.** An item whose labor is derived from a crew's loaded cost
moves when your wages move — the moment you press **Recompute every stale item**, and not before.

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

Crews and site conditions are different: those you write yourself. A site condition can also be
**retired** when you stop charging for it — it stops applying to new pricing and every estimate
already priced keeps its own copy of the factor. **A crew cannot be retired**, though: there is no
control for it anywhere, so a crew you have wound up stays on the list. Nothing about that is
dangerous — no money moves and nothing on your price book starts lying — but it is worth knowing
before you name a crew after somebody who might leave.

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

Four things worth knowing, because they are what makes the rest of this chapter trustworthy.

**The AI never prices anything, and it is never shown a price.** It is asked for items and
quantities, told explicitly never to return a dollar amount, and its catalog list carries names,
kinds and units and no costs at all. Its answer is checked against your catalog before a single
price is worked out on the server from your own numbers. An item it invents is dropped. A wild
quantity is dropped or downgraded.

**A model-observed measurement is a suggestion, never a charge.** The value the model claims to have
seen is not in the measurement object the server prices from, so no condition can read it, however
the software is later changed. The only route from that suggestion to a price runs through a person
editing the measurement report — which clears the report's verification and is recorded with their
name.

**Nothing is silently deleted.** Striking a line does not remove it — it marks it void. It stops
counting toward every total, it can never enter a proposal, and it stays on the ticket where you can
see what came off and put it back.

**Every state change is written down.** Requesting a draft, the draft's progress, each line you ink
or change or strike, verifying a measurement, applying a condition, approving the estimate, creating
a revision — each one appends a record with who did it and when. That trail is never edited and
never overwritten. It is what lets you answer, months later, exactly how a number on a signed
contract came to be.

---

## Where to next

- [Proposals and signing](proposals-and-signing.md) — turning an approved estimate into Good/Better/
  Best and getting it in front of the homeowner.
- [Bidding](bidding.md) — turning an approved estimate into a subcontractor bid for a general
  contractor.
- [AI and trust](ai-and-trust.md) — the fuller answer on what the AI does and does not do.
- [Getting started](getting-started.md) — the price book, and the settings that gate sending.
