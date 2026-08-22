# Release notes

What changed, written for the person using the software rather than for the person who built it.

**This file is the place release notes live.** There was no such place until the compliance vault
shipped a change that alters what the Submit button does on every existing company, and a change
like that has to be announced somewhere a contractor can read. One section per release, newest
first. Anything a contractor would notice — a new screen, a button that starts refusing, a default
that arrives switched on — belongs here in the words they would use for it. The complete engineering
account of what is missing stays in `docs/known-limitations.md`, which is blunter and is meant to
be.

---

## The estimate now knows what the job is like — and there is a whole commercial side to the product

This is the big one, and it changes numbers you have already seen. Read the first two sections even
if you read nothing else.

### A price can now say why it is what it is

A steep, two-storey, two-layer roof costs more **labour** and not one cent more shingle, and until
this release the software could not express that. It priced every roof at the flat catalog cost and
applied a steep-slope charge to jobs whether or not they were steep.

**Settings → Site conditions** is a new page. A condition names a fact about a job — a pitch band, a
storey count, a layer count, access — says which measurement decides it, and multiplies the part of
the cost it actually drives. On the estimate, a new block headed **Why these numbers** prints, for
every line, each condition that applied, the reason it applied *to this roof*, and the cents it
added. Those amounts add up to the line exactly. They are meant to be read out to a customer.

The conditions that did **not** apply are there too, and the page distinguishes two things that used
to look identical on a total: *did not apply* — the roof does not meet it — and *could not be
checked*, when the measurement report has no value for the field the condition reads. The second one
is a question you can go and answer.

**If your company existed before this release you have no conditions at all**, and no migration gave
you any, deliberately: your pricing configuration is yours to change. The page carries one button,
**Add the industry bands**, which files the trade's standard bands in pencil. They arrive labelled
**Industry baseline** — like your starter price book items — so a line one of them moved will block a
proposal and a bid until somebody decides the percentage is right.

### Your labour cost can come off a crew instead of a guess

**Settings → Crews** records what an hour actually costs you: a crew size, a base wage, and the
burden over it — payroll tax, workers' comp, general liability, routinely 40% or more. A price book
item can then derive its labour from that crew and a production rate, instead of a number somebody
typed once.

**A wage rise does not reprice anything by itself.** The items derived from that crew are flagged
out of date and nothing moves until somebody presses **Recompute every stale item**. That is
deliberate: a wage edit that quietly repriced the catalog would quietly reprice every estimate
sitting in a review queue, including ones a salesperson has already read out at a kitchen table.

### The measurement form asks more, and blank now means something

The measurement sheet went from ten blanks to twenty-four, grouped in the order a roof is measured.
The new ones are what the conditions read: **Stories**, **Existing layers**, decking condition, steep
and low-slope area, access rating, and more edge lengths.

**Leave a field blank when it was not measured. Blank is not zero.** A blank layer count tells the
estimate that a tear-off condition could not be checked, instead of pricing the roof as one layer,
which is an answer nobody gave.

### Six kinds of line, four of which are not in the total

An estimate line now has a type: **standard**, **allowance**, **unit price**, **alternate**,
**optional** or **note**. Standard and allowance are in the base bid; a note carries no money; and an
alternate, an optional item and a unit-price rate are each priced on their own and added to no total.

**If you change a line to one of those four, the Subtotal falls by that line's price** and the amount
reappears in a second tape headed **Not in this total**. Nothing is lost. It is where a commercial
bid document reads them from.

### Cost-plus pricing, and one word to be careful about

The estimate builder has a new **Pricing** block, for owners and office staff. Estimates keep working
exactly as before — margin on each line's markup — unless you switch to **cost-plus**, which is how a
general contractor's bid tab expects to see a number: direct cost, contingency, overhead (a rate per
labour hour, or a percentage of cost), then profit as a markup on cost or a margin on price, with the
whole buildup printed.

**The gross margin on the totals tape is not your profit rate.** Under cost-plus it includes the
overhead recovery as well as the profit, so it reads larger than the rate you set. The Pricing block
says so on the sheet. Read a 28% gross margin as 28% profit and bid the next job to match, and you
have bid your overhead away.

### Bidding to a general contractor

**Bids** is a new page and a new way of working: record an invitation with its deadline, decide bid
or no-bid with a reason, attach an approved estimate, write your scope — inclusions, **exclusions**,
clarifications, assumptions — record and acknowledge every addendum by the GC's own number, and
produce a print-ready bid document with the base bid, alternates as adds or deducts, a unit-price
schedule, allowances at their caps, the scope, the addenda and a signature block.

Then submit it, by download or by email, with every delivery recorded. Then record what happened:
awarded, lost, or no decision, and the subcontract value off the document the GC sends back.

Three things to know before you rely on it:

- **Only an owner or office user can submit.** Estimators price and assemble; submitting binds the
  company to its number.
- **A missed deadline is swept hourly** and marked **missed**, which is a different fact from a
  no-bid. If the GC extends the date, an owner can reopen it.
- **A submitted bid cannot be revised.** If an addendum lands afterwards and your number no longer
  holds, that is a phone call. The product records the addendum and says so rather than offering a
  button that pretends.

### Public bid opportunities, and exactly what they are

**Opportunities** lists solicitations published by public agencies, matched to the trade
classification and service area you set in Settings → Company. Pursuing one creates a bid package.
Every decision is kept, including after the posting closes.

Two things it is important not to misread, and the page says both:

- **Nothing refreshes this in the background.** The list is read when you press **Refresh** and at no
  other time. Nothing here watches for a new posting or a response date.
- **The one source ships switched off.** Its address was written from the publisher's documentation
  and has never actually been fetched, so it is disabled on every company until somebody checks it
  by hand. Turning it on is something we do on our side; there is no switch on any screen. Ask us.

Private bid networks are not included.

### A third seat: the estimator

There is a new role. An **estimator** can build and price estimates and assemble bid packages, and
can read — but not change — the compliance vault. They cannot submit a bid. Salespeople are
unchanged and see neither Bids nor Opportunities.

### And two smaller things you may notice

- The AI draft review sheet now has a block headed **What the AI suggested, and what the server
  did**, which tells you why a line is being held at low confidence when the model claims to have
  spotted something your measurement report does not record. It is also the only route to confirming
  it, and it goes through the measurement report — which clears that report's verification.
- **The AI is no longer shown your costs at all.** It is given your item names, kinds and units. It
  never could return a price; now it has not seen one either.

---

## The compliance vault — bids can be submitted again, and your documents are what decides

**Bid submission was blocked for every company until this release.** Not slowed, not warned about:
refused. The product had nowhere to keep a certificate of insurance, and the submit gate would not
record a bid whose insurance it could not check — so it refused every time, on every company, with
"there is no compliance document record". **It now works as soon as your compliance documents are on
file.** The refusal you may have met yesterday has become one you can act on: instead of a sentence
about a missing record, you get "No certificate of insurance is on file, and it is required to
submit a bid."

Everything below follows from that one change.

### Four documents are required by default

**Settings → Compliance** is a new page. It lists every kind of document this product stores, says
which of them block a bid submission, how many you have on file against each, and when the next one
expires. Four are ticked to start with:

- certificate of insurance
- additional-insured endorsement
- tax identification (W-9)
- contractor licence

Those four are the ones general contractors ask for most often. They are a starting point, not a
rule.

### You choose the list, and ticking nothing is a legal answer

Untick anything your general contractors do not ask for. If you untick all four, nothing about
compliance stops a submission — that is a supported setting, not a loophole, and it is the right one
if the people you bid to do not ask. The page says what is designated and what is on file beside each
other, so the two are never a guess.

### The endorsement is its own line, on purpose

A certificate of insurance does not itself make a general contractor an additional insured. An
endorsement on the underlying policy does — CG 20 10 for ongoing operations, CG 20 37 for completed
operations — and a subcontract asks for it by form number. An ACORD 25 certificate that merely names
the GC in its description box is the single most common reason a subcontractor is dropped from a
bidder list. So the endorsement is a separate document with its own expiry and its own file, and
having a certificate on file says nothing about whether you have the endorsement.

### You are warned 60, 30 and 7 days before anything expires

Once per document per threshold — a warning repeated every morning is a warning people learn to
skip. Owner and office seats get it, because they are the only ones who can file the renewal. If the
warning was missed for two months, you get one warning at 7 days rather than three in one morning.

### Two things worth knowing

- **Expiry is judged ten hours behind UTC**, which is Hawaii time, because this product has nowhere
  to record your company's timezone yet. In practice: a certificate is honoured until it has lapsed
  everywhere in the United States, so a submission at six in the evening on the day cover ends is
  never refused. It errs slightly in your favour and never against you.
  (`docs/known-limitations.md` 12.1.)
- **Only owner/office can open Settings → Compliance.** An estimator assembling a bid package still
  sees the warning that names the lapsed document on the bid page; they are told who can file the
  renewal rather than being handed a link that would bounce them. (12.3.)
