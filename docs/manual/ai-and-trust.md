# AI and trust

This is the chapter for the person who does not trust software with their pricing.

You should not. Nobody should. So this page tells you exactly where the AI is in this product,
exactly what it is allowed to touch, and exactly what gets written down every time it runs. If
something in here does not match what you see on your screen, the screen is right and this page is
wrong — tell us.

Three things are true of every AI feature in this software, and nothing you or we can switch will
change them:

1. **The AI never sets a price.** Not one. Prices come off your price book, worked out on our
   server, from your own numbers.
2. **Nothing reaches a homeowner unless a person pressed a send button.** There is no setting that
   automates it, because the automatic path was never built.
3. **Every AI run is written down before the AI is even asked** — and what you then did with it,
   ink or change or strike, is written down against it.

The rest of this page is the detail behind those three sentences.

---

## Where the AI actually is

There are exactly two places in this product where AI runs. Two. If you are on any other screen,
nothing is being generated.

**1. Drafting estimate lines.** On an estimate for a **replacement** job that has a measurement
linked, a block titled **Draft this estimate with AI** appears with a **Draft with AI** button. That
is the big one, and the rest of this page is mostly about it.

**2. Suggesting spreadsheet column matches on a price book import.** When you import a CSV of your
materials and labor, the software first matches your column headings by itself, with no AI at all.
Only if that leaves a required field unmatched does it ask the AI for help — and when it does, the
review screen says so in words: **"Claude suggested the mapping below — review and adjust before
continuing. Nothing is written until you confirm."** You then press **Confirm mapping**. Nothing is
written to your price book until you do.

That is the whole list. To be explicit about what does **not** exist yet, because a salesperson
somewhere will promise it:

- **No AI writes your text messages or emails to homeowners.** The only message this software sends
  on its own is the lead acknowledgment you wrote yourself, word for word, in Settings → **Messaging
  settings** under **Acknowledgment text**. It is a fixed template with your company name and the
  customer's name filled in. No model touches it.
- **No AI looks at your photos.** You upload photos to a property and read the measurements off them
  yourself. Photo classification is a name in the database and nothing else — it is not built.
- **No AI drafts repair estimates.** Replacements only. Ask for a draft on a repair and the draft
  fails with a message saying so.
- **No AI negotiates or interprets an insurance claim.** That is deliberately out of this product
  and will stay out.
- **No AI changes your price book.** Not a cost, not a markup, not an item name, not a formula.
  Those change when a person changes them.
- **No AI changes your measurements.** It can say what it thinks it sees; only a person can write a
  number onto a measurement report.
- **No AI creates, prices or submits a bid**, and none is anywhere near a bid document, a scope
  statement or a compliance record.

---

## 1. It never sets your prices

This is the one that matters most, so here is the actual sequence, step by step.

1. You press **Draft with AI** on the estimate.
2. The software gathers three things and sends them to the model: the linked measurement report's
   numbers, your assemblies with their quantity formulas, and your price book items — **as a list of
   names, kinds and units, with no cost of any kind on it.** The model is not shown your unit costs,
   your markups or your components. It used to be, as "context only", and that was the single input
   that made "never return a price" hard to hold: a model that has been shown the numbers can echo
   one back, and the resulting line would look exactly like a line the server priced.
3. The model is instructed — in writing, as a rule it must follow without exception — to **never
   invent, estimate, or return a price, cost, or dollar amount of any kind**. Its job is which items
   and how many, and nothing else.
4. What comes back is a list of lines, each one an item id from *your* catalog, a quantity **before
   waste**, a short reason, and a confidence word. **There is no money anywhere in that answer.** The
   answer is checked against a strict shape before it is trusted at all; anything malformed is thrown
   away and the draft fails.
5. Our server then prices every line itself. It re-reads your price book fresh, looks up each item,
   and takes the unit cost and markup from your row. Not from the model. Not from a cached copy sent
   earlier — a fresh look, on purpose, so an item you deleted in the last thirty seconds is treated
   as unknown.
6. Anything the server cannot vouch for is dropped before you ever see it:
   - an item id that is not in your price book — **dropped**;
   - a quantity of zero or less, or one that is not a real number — **dropped**;
   - a quantity above 1,000 of anything — **dropped**, because no single legitimate roofing line is
     that large;
   - a quantity more than ten times what your own assembly formula says it should be — **kept, but
     forced down to low confidence** so it lands in front of you in red.
7. The surviving lines are written onto your estimate **in pencil**, every one of them, waiting for
   you.

So when you look at a drafted line that reads `Ridge cap · 46 lf · $4.20`, the `46` is the model's
suggestion and the `$4.20` is your own price book row. Multiply your rate by a quantity you then
inked, and the number is yours. It was always yours. The model never saw a dollar sign.

### The two things it is allowed to say, and never to do

The model can also volunteer two opinions, and the server treats both as advice it checks for
itself.

**Which site conditions it thinks apply.** It might say a roof looks steep. The server ignores the
opinion and evaluates every condition against your own measurement report — applying ones the model
never mentioned and refusing ones it did. Both directions are recorded and both are shown to you on
the review sheet, with the server's own reason for each refusal.

**What it thinks it can see on the roof.** It might report two layers where your report records
none. **The value never reaches a price.** It is not in the measurement the server prices from at
all, so no site condition can read it, however this software is later changed. What happens instead
is that every line whose conditions could not be checked without that number is held at low
confidence, the review sheet says so, and the only route from the model's guess to a charge is you
going and putting the number on the measurement report — which clears that report's verification and
is recorded with your name against it.

If your report already records the field, the model's version is filed and does nothing. You are
never offered a choice between the number you entered and the number a machine guessed. But the
review sheet does tell you **which** of two things happened: if the model's number matches yours it
reads *Already measured*, and if it does not it reads **Disagrees with your report** and prints both
numbers — "your report records 1 and the model says it saw 3". That changed no price and there is no
button on it. It is the software telling you something worth knowing and leaving the decision where
it belongs: with you, on the roof.

### What this does behind the scenes

The pricing code and the AI code are physically separate. The part of the software that talks to the
model has no ability to price anything — there is no pricing logic in it to go wrong. The part that
prices has no ability to talk to a model. That is not a policy someone could forget; it is how the
thing is built, and there is an automated test that runs on every change proving a drafted line is
priced from your catalog and never from anything the model returned.

---

## 2. Nothing reaches a homeowner without a human pressing send

A drafted line cannot travel. Here is every gate between an AI suggestion and a homeowner's phone.

**Gate one: pencil.** Every AI-drafted line arrives with the review state "unreviewed" — shown to
you as **In pencil**. A pencil line counts for nothing. It is excluded from the estimate's totals
and it can never enter a proposal.

**Gate two: you, on the review sheet.** On **AI draft review** you go line by line: **Ink it**,
**Change it**, or **Strike**. There is an **Ink every high-confidence line** button when high-
confidence lines are waiting, and even that is you, pressing a button, once. Nothing inks itself
after a timer.

**Gate three: the proposal will not be created.** If any line is still in pencil, or is priced from
an item labelled **Industry baseline** (a starter number we loaded, not one of yours — and it blocks
even after you ink the line), the **Create proposal** button is not there. In its place
you get a notice headed **Still in pencil** telling you how many lines are unresolved. This is
enforced on the server too, not just hidden in the screen.

**Gate four: two presses to send.** On a proposal, **Approve & Send** does not send. It opens a
block headed **Send this proposal to the homeowner?** which spells out what will happen, and you
then press **Confirm & send** — or **Cancel**. Two deliberate actions, by a signed-in person, whose
name is recorded against the send.

There is no scheduled send, no auto-follow-up, no "send when confidence is high", no setting on any
page that makes a proposal go out by itself. Those things are not switched off — they were never
built, and this manual will tell you plainly on the day one of them is.

The one thing the software genuinely does send on its own is the lead acknowledgment text or email
when a new lead comes in with permission to be contacted — your own template, no AI, covered in
[Leads and texting](leads-and-texting.md).

---

## 3. Every AI run is recorded — before it runs

This is the part people find surprising, so read it twice.

The record is written **before the model is called**, not after. The moment you press **Draft with
AI**, a row is created that says: this company, this kind of job, this model, this exact set of
inputs, awaiting a human decision. Only then is the model asked anything.

That ordering is deliberate. If the model call fails, times out, or the server falls over halfway,
the record still exists and still says "an attempt was made here and never finished." There is no
version of events where the software quietly tried something and left no trace.

When the call finishes, the same row is filled in with what came back, how long it took, and how
much it cost in tokens. When you act on the lines, the row records your decision — accepted, edited,
or rejected — and **who** decided.

### What is in that record

| What | Why you would care |
| --- | --- |
| Which model, by name | Answers "was this the old version or the new one?" |
| The exact inputs it was given | The measurement numbers and the catalog it was reasoning from |
| A fingerprint of those inputs | Lets you prove two runs saw identical inputs |
| Everything it returned | Every proposed item, quantity, reason and confidence word |
| Your decision | Accepted, edited or struck — and pending until someone decides |
| Who decided | The user, by name, not "the system" |
| How long it took, what it cost | Ordinary operating detail |
| When it happened | To the second |

Two columns in that record — a written confidence summary and a source list — exist in the database
but are **left empty today**. Per-line confidence lives on the estimate line itself, which is what
the review sheet shows you, and a line's source is stored on the line. Nothing is lost; it is just
recorded in a different place than a first design intended.

**These rows cannot be deleted.** Not by us, not by a bad piece of code, not by an administrator
clicking the wrong thing. The database itself refuses the delete. They can be updated exactly twice
in their life — once to record the model's answer, once to record your decision — and that is the
only writing that is ever permitted on them.

### The separate, stricter trail

Alongside the AI record there is a second one: the audit trail. It covers far more than AI — every
estimate approval, every line you edit, every proposal sent, every signature, every payment, every
settings change — and it records who, what, when, and **what the value was before you changed it**.

That one is completely append-only. It cannot be updated at all, by anyone, ever. The database will
raise an error and abort the transaction if anything tries. That is not a company policy; it is a
rule inside the database, enforced below the level of the application.

---

## The acceptance gate on Settings → AI drafting

Owners and office staff can open **Settings** → **AI drafting**. This page is the software's own
report card, and it is graded by you without you doing anything extra.

Here is what it is doing.

Every drafted line you ink, change or strike is a vote. Once a week — Monday mornings — the software
counts up the last **90 days** of those votes for your company and writes down the score. The score
is one number:

> **Acceptance rate (accepted ÷ dispositioned)** — of the drafted lines your team actually made a
> decision about, what share did you accept **without changing a thing**?

Lines you edited count against it. Lines you struck count against it. Lines nobody has looked at yet
are left out of the sum entirely — they are not counted as failures, they are just not votes yet.
Which means the number cannot be flattered by drafting a lot and reviewing none.

### Reading the page

1. Open **Settings** → **AI drafting**.
2. Top right, a stamp reads **Gate met** or **Gate not met**. That is the whole verdict.
3. **Current acceptance (SC-002 gate)** gives you the numbers: the acceptance rate, the gate row
   itself — labelled **Gate (≥ 80%, min 20 reviewed lines)** — then **Drafted lines (90 days)**,
   the breakdown **Accepted / edited / rejected / unreviewed**, **Median draft latency**, **Token
   spend (in / out)**, and when it was **Computed**.
4. **Default-on drafting** holds a single checkbox, **AI drafting default-on**, and a **Save**
   button.
5. **Trend**, printed on the pink record copy, lists every weekly score you have ever had, newest
   first, up to about half a year.

### The bar, in plain numbers

Two conditions, both required:

- **At least 80%** of your reviewed drafted lines were accepted with no edit.
- **At least 20** drafted lines have actually been reviewed.

The second one is there for an honest reason. Without it, one accepted line would be a 100%
acceptance rate and the gate would fall over on the first draft anybody ran. Twenty reviewed lines
is roughly two fully-reviewed drafted estimates — the smallest sample where one line going the wrong
way moves the score by less than five points, so no single line can flip the verdict on its own.

If you have not cleared it, the checkbox is greyed out and a line underneath says: **"Locked until
the ≥ 80% acceptance gate is met (the server refuses it either way)."** That parenthesis is not a
figure of speech. The rule lives in the part of the software that writes to the database, not in the
screen — someone with the skill to bypass the greyed-out checkbox still gets refused, with a message
saying whether the problem is no history at all, too small a sample, or a rate below 80%. Turning
the switch back **off** is always allowed, immediately, no conditions.

Flipping it on is itself recorded in the audit trail, including the exact score it was granted on.

### Say this part out loud: the switch does nothing yet

**The default-on switch is built, gated and audited — and no part of the product reads it today.**
Turning it on changes nothing you will notice. There is no flow anywhere in this release that starts
an estimate with an AI draft automatically; every draft happens because someone pressed **Draft with
AI**. The gate, the score, and the switch are the machinery that will govern automatic drafting when
it is built, put in place first, on purpose, so that the day it ships it cannot ship ungoverned.

We would rather tell you that than let you find out by flipping a switch and wondering why nothing
happened.

### What can go wrong

**"No rollup has run yet."** Expected on a new account. The score is computed weekly and there is
nothing to count until your team has reviewed some drafted lines. It is not broken.

**Your rate looks low and you disagree with it.** Look at **Accepted / edited / rejected /
unreviewed** rather than the percentage. A rate of 60% built from five accepted and three edited
lines is not a judgment about anything — it is eight lines. This is also exactly why the 20-line
minimum exists.

**Your rate is low early on.** Expected. The draft is only as good as the catalog and assemblies it
reasons from, and a new company starts on 15 industry-baseline items and one assembly that were
written for roofing in general, not for you — so the first drafts price off somebody else's numbers
and get edited the most. As your own items land and we build your assemblies, the drafts sharpen and
the score recovers. The 90-day window means an early bad patch ages out on its own.

**The score never moves.** Check that people are actually working the **AI draft review** sheet
rather than leaving pencil lines behind in the builder. Only decisions made against drafted lines
are votes — and pressing **Save** on a builder line you did not actually change is a no-op, so it
casts no vote and does not move the line out of pencil. (That no-op is deliberate: the builder posts
every field on every save, and without it saving twenty untouched lines would be recorded as twenty
edits and drive a perfect score to zero.)

**You cannot find the page at all.** It is owner and office staff only. Sales users do not see
**Settings** in the menu.

---

## What can go wrong with the AI itself

**"AI is not configured — build this estimate manually."** The AI connection is not set up on your
installation. Everything else works exactly as before; build the estimate by hand or from an
assembly. Every AI feature in this product has a full manual path behind it, and that is a rule the
software is built to, not a nicety.

**The draft failed.** You get a block headed **Draft failed**, the reason in plain words, and a
**Build manually** link. Your estimate is untouched — the failure never writes a line, never changes
a number, and never locks anything. Ask for another draft or carry on by hand.

**It proposed fewer lines than you expected.** Some were dropped by the server for the reasons
listed earlier — an item that is not in your catalog, or a quantity outside the sane range. The
review sheet now names them, under **Lines the server would not write**, with the reason beside each
one. Add the missing items by hand if they belong on the job.

**A line looks wrong.** Press **Why?** under the line's name to read the reason the model gave for
that exact quantity. If the reason does not hold up, **Strike** it. Striking is not deletion — the
line moves to the **Struck** section, counts for nothing, and can be brought back with **Put back**.

**Everything came back at medium confidence.** An item with no matching assembly formula behind it
is capped at medium no matter how sure the model claimed to be, because there is nothing to check
its quantity against. You are given one assembly, *Standard Asphalt Replacement*, so **high** lines
are reachable on replacement work and on nothing else — on a repair, or on any job that assembly
does not cover, the cap fires on every line and the **Ink every high-confidence line** button never
appears. Assemblies cannot be created inside the software — ask us to build yours, and those items
can then earn **high** too.

**And a caution in the other direction, for replacement jobs.** Because you do start with an
assembly, **high** lines and that bulk button can appear on your very first estimate — priced from
the 15 industry-baseline items you also started with. High confidence is a statement about the
*quantity*, checked against a formula. It says nothing about whether the price is yours, and a
baseline-priced line blocks the proposal however confidently it was drafted. See
[Estimating §9](estimating.md#9-what-blocks-the-next-step).

**A second draft wiped out the first one's lines.** Only the pencil ones. Anything you had already
inked, changed, or written by hand is never touched by a re-draft. The replaced pencil lines are
struck, not destroyed, and they still count in your acceptance score.

---

## Why you should want all this recorded

It is easy to read a page about audit trails as a page about being watched. It is the opposite, and
here is the practical version.

**It is your evidence in an argument.** Eighteen months from now a homeowner says the ridge footage
on their contract was wrong. You can show the measurement report the estimate was built from, the
quantity that was drafted, the reason given for it, the person who inked it, the minute they did,
and the fact that nothing changed after signature. That is a conversation you win in five minutes
instead of losing over three weeks.

**It is your evidence about us.** Every AI run in your account is a record you can inspect. If the
software ever produced a number you did not authorise, the proof is in your own data — not in a log
file we control and could edit. We cannot edit it either.

**It is yours to take.** Go to **Settings** → **Export your data**, press **Request export**, and
when it is ready press **Download**. The bundle includes the AI records (`ai_events`) and the full
audit trail (`audit_log`) as both CSV and JSON, alongside everything else. Free, complete, whenever
you want, no support ticket. Full detail in [Your data](your-data.md).

**It is nobody else's.** Your pipeline and your pricing are not sold, shared, or shown to suppliers,
carriers, or manufacturers. There is no cross-company benchmarking in this product; if one is ever
built it will be opt-in and you will be asked.

The one honest gap: **there is no screen in the product today that shows you the audit trail or the
raw AI records.** Proposals have their own **Activity** list, and the review sheet shows you the
per-line reason, but the complete history comes out through the export rather than through a page
you can browse. It is all there, it is all yours, and reading it currently means opening a
spreadsheet.

---

## What our own testing does and does not prove

Worth knowing if somebody asks how good the drafting is, because the honest answer is narrower than
people expect.

We run the estimating pipeline against a checked-in set of sample roofs on every change. What that
set proves is **coherence** — that the formulas, the harness and the expected answers agree with
each other, and that an obvious composition mistake (a replacement estimate with no underlayment on
it) is caught. It does not prove **accuracy**: the expected quantities were produced by running the
formulas themselves, not by a domain expert pricing those roofs independently. The test runner says
so on every run.

A set of expert-verified roofs is owed before that testing is allowed to gate anything, and it is on
the launch list. Until then, treat the acceptance rate on Settings → AI drafting — which is your own
team's review record, not our score — as the number that means something.

---

## The short version

If someone asks you what the AI in this software does, this is the honest answer:

> It reads my measurements and a list of my item names and suggests which ones to put on an estimate
> and how many. It is never shown a price, so it cannot echo one back — my prices are my prices. If
> it thinks it can see something on the roof, that is a question for me to answer on the measurement
> report, not a charge. Every line it writes lands in pencil and counts for zero until I ink it.
> Nothing goes to a customer until I press send twice. And every single time it runs, it writes down
> what it was asked, what it said, what it suggested that we refused, and what I did about it — in a
> record that cannot be deleted and that I can download any time I like.

---

## Where to next

- [Estimating](estimating.md) — the drafting and review workflow in full, step by step.
- [Proposals and signing](proposals-and-signing.md) — the send gate and what the homeowner sees.
- [Your data](your-data.md) — the export, what is in it, and what we do and do not do with your
  data.
