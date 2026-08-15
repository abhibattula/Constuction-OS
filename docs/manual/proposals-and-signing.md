# Proposals and signing

A proposal is the copy the homeowner sees. It takes the lines you already priced on an
estimate and packages them into up to three options — Good, Better, Best — with a payment
schedule and your contract terms printed underneath.

This chapter covers building the options, sending them (a person has to press the button —
always), what the homeowner sees on their end, how the link expires and how to replace it,
what a new version does to an old one, the identity check before signing, and what changes
the moment a homeowner signs.

Two things to know before anything else:

- **The software will never send a proposal for you.** There is no auto-send, no schedule,
  no setting that turns one on. That is a rule of the product, not an option.
- **Once a homeowner signs, the contract can never be edited.** Not by you, not by support,
  not by the vendor. That is deliberate, and the section at the end explains why it is on
  your side.

---

## Before you can send anything

Three settings shape this chapter. Only the first one gates creating a proposal — and it is a hard
stop. The other two decide what happens after it is sent.

Go to **Settings** in the left rail, then the **Company** page.

| What | Where | What happens if it is blank |
| --- | --- | --- |
| **Terms text** (under **Contract terms**) | Settings → Company | Hard stop. You cannot create a proposal at all — so nothing can be sent. |
| **Deposit type** and **Deposit value** (under **Money**) | Settings → Company | Creating and sending both work, but the homeowner cannot finish signing — they get "This company has not configured a deposit amount yet — contact your contractor." |
| **Share-link expiry (days)** (under **Money**) | Settings → Company | Never blank — it starts at 30 days. |

There is a fourth gate, and it lives on the estimate rather than in Settings: no line may still be
in pencil, and no line may be priced from an industry-baseline price book item. That one is covered
in [Estimating](estimating.md#7-what-blocks-the-next-step); section 1 below is where you meet it.

If terms are missing, the Company page shows a red **Terms not filled in** notice at the
top: "No contract terms configured — proposals cannot be created or sent until you add
attorney-approved terms below (unauthorized-practice-of-law guardrail)."

The honest reason for that hard stop: the vendor is not your lawyer and will not supply
contract language for you. You paste in terms your own attorney approved, and the product
prints them on your proposals unchanged.

**What this does behind the scenes.** The moment a proposal is created, your terms text is
*copied onto that proposal* and frozen there. Editing your terms later changes what future
proposals say. It never changes a proposal that already exists, and it never changes one a
homeowner already signed. The Company page says the same thing in one line: "This text is
copied onto every proposal at creation and never changes retroactively on proposals already
created."

---

## 1. Turn an approved estimate into a proposal

You start from the estimate, not from the Proposals list.

1. Open the estimate. It has to be **Approved** — the stamp at the top of the page says so.
2. Every line has to be reviewed. If some are not, you will see a **Still in pencil**
   notice: "N lines still need review (unreviewed or industry-baseline) before a proposal
   can be created." Go back through the review surface and **Ink it** or **Strike** each of
   those lines first. Note the "or industry-baseline" half of that sentence: a line priced
   from a starter price book item blocks **even after you ink it**, and the count will not
   fall until the item itself is replaced with one of your own. See
   [Estimating](estimating.md#7-what-blocks-the-next-step).
3. When the estimate is approved and every line is reviewed, a block appears headed **Ready
   for the customer's copy**, with the button **Create proposal**.
4. Press **Create proposal**. You land on the proposal page, which is where all the shaping
   happens.

What you get is a starting point, not a finished proposal: one **Good** option containing
every line on the estimate that was not struck, and a one-row payment schedule labelled
**Due on completion** at 100%. Both are meant to be changed in the next two steps.

**What this does behind the scenes.** Prices are never typed on the proposal. The server
adds up the estimate lines you put in each option and applies the estimate's tax rate. You
choose *which lines* are in an option; the system decides what that option costs. Nothing on
the homeowner's screen can change a price either.

---

## 2. Build Good, Better and Best

Everything below happens on the proposal page while it still says **draft**. Once it is
sent, the builder disappears and the page becomes read-only.

1. In the three boxes at the top — **Good**, **Better**, **Best** — fill in a **Title** and,
   if you want, a **Description**. The title is what the homeowner reads above the price.
2. Scroll to the table headed **What goes in each option**. Every reviewed line on the
   estimate is a row, with its **Price** beside it. Under each tier there are two columns:
   **Included** and **Upgrade**.
3. Tick **Included** for every line that is part of that option's price.
4. Tick **Upgrade** for lines you want to show as an add-on rather than build into the
   price. Upgrades are printed on the homeowner's copy under **Available upgrades**, with no
   price shown, and they are *not* part of the option's total.
5. Press **Save**. The **Options** block at the top of the page redraws with each tier's
   real total.

You do not have to use all three tiers. A tier only becomes an option if it has a title
*and* at least one included line — leave Better and Best blank and you have a single-option
proposal. The **Options** block notes how many you have, e.g. "1 of 3".

**What can go wrong here**

- **You press Save and land back on the page with a red "Not saved" box.** The message says
  which rule you broke. The most common two: no tier had both a title and an included line
  ("Add at least one option with a title and at least one included line"), or the payment
  schedule did not add up — see the next section.
- **A line you expected is missing from the table.** Struck lines are not offered. Put the
  line back on the estimate first (a struck line shows **Put back**), then create a new
  proposal version.
- **The Save button is gone.** The proposal has already been sent. Sent proposals cannot be
  edited — you make a new version instead (section 9).

---

## 3. Set the payment schedule

The **Payment schedule** block sits under the line table. Each row has a **Label**, a
**Percent**, the word **or**, and an **Amount ($)**. The help text on the page is the whole
rule: "Fill in either a percent or a dollar amount per row. Percent rows must total 100%."

1. Type a **Label** for the first row — "Deposit" is the suggested one.
2. Fill in **either** its **Percent** **or** its **Amount ($)**, not both.
3. Repeat for the rest of the schedule. Rows with no label are ignored, so unused rows can
   stay blank. There are six rows to start with; if a saved schedule is longer than that,
   every saved row still gets a slot when you come back.
4. Press **Save**.

Two shapes are accepted, and you cannot mix them in one schedule:

- **All percent rows**, adding up to exactly 100%. This is the usual choice, and the reason
  is practical: a percentage split works no matter which tier the homeowner picks.
- **All dollar rows**, adding up to exactly the price of the *first* option on the proposal
  (normally Good). Dollar amounts cannot match three different tier prices at once, so if
  the homeowner picks Better or Best the schedule will no longer match what they owe. Use
  percentages unless you have a specific reason not to.

**What can go wrong here**

- **"Payment schedule percentages must total 100% (got 97.50%)."** Your rows do not add up.
  The message tells you what they came to.
- **"A payment schedule must use either percentages or dollar amounts for every row, not a
  mix."** One row has a percent and another has a dollar amount. Pick one form.
- **"Payment schedule amounts must total the contract price."** You are on dollar rows and
  the total does not equal the first option's price.
- **A schedule row you typed vanished.** Rows without a label are dropped on save. Give
  every row you want kept a label.

The payment schedule is what the homeowner reads under **Payment schedule** on their copy.
It is a printed schedule, not an automatic billing plan — the only payment the product
actually collects today is the deposit, and that amount comes from your Settings → Company
deposit figure, not from this schedule.

---

## 4. Approve and send — the gate the software will never pass for you

When the options and the schedule are right, the bottom of the page has one action:
**Approve & Send**.

1. Press **Approve & Send**. Nothing is sent yet — a confirmation block opens, headed **Send
   this proposal to the homeowner?**
2. Read it: "This prints the homeowner's canary copy and creates a live share link. It
   cannot be undone — save any composition changes first."
3. Press **Confirm & send**, or **Cancel** to go back to editing.
4. The page reloads with a confirmation line: "Sent. The homeowner can now view this
   proposal at the link below."

That is the only way a proposal ever reaches a homeowner. There is no background job, no
webhook, no default and no toggle anywhere in Settings that will do it for you. This is one
of the seven rules the product is built under — *AI drafts, humans approve* — and it applies
to the whole customer-facing money path: estimates, proposals, contracts. A machine can put
words on the page; a person decides whether the customer sees them.

**What this does behind the scenes.** Pressing **Confirm & send** records *who* approved it
and when, stamps the proposal as sent, and sets its expiry date from your Share-link expiry
setting. Your name stays attached to that approval permanently in the record. If two people
press send at the same moment, only one send is recorded — the second gets "it cannot be
sent again" rather than sending twice.

**What can go wrong here**

- **"Proposal is already sent — it cannot be sent again."** Someone already sent it, or you
  double-clicked. Sending is a one-way door; there is no unsend. To change something, make a
  new version (section 9).
- **"This proposal has no contract terms recorded and cannot be sent."** Terms were missing
  when it was built. Fill them in on Settings → Company and create a new proposal.
- **You sent it with a mistake in it.** There is no recall. Fix the estimate if the mistake
  is in the numbers, then create a new proposal version. The homeowner's old link
  immediately stops working and tells them a newer version exists.

---

## 5. Getting the link to the homeowner

**The product does not deliver the link.** It does not text it and does not email it. That
step is yours today, and it is not built yet — say the sentence out loud so it does not
surprise you later.

After sending, the proposal page shows a block headed **Customer copy** containing the
address (`/share/…`) and a **Copy link** button, plus a line reading "Sent [date] · expires
[date]".

1. Press **Copy link**. The button changes to **Copied**.
2. Paste it where the homeowner will see it. If the lead has a text thread, open the lead,
   type into **Reply to this homeowner**, and press **Send**. Otherwise paste it into your
   own email or text.

Anyone holding that link can open the proposal — there is no password to view it. That is
deliberate: homeowners forward proposals to spouses and adjusters, and a login wall would
lose you deals. Viewing is open; *signing* is not (section 10).

---

## 6. What the homeowner sees

They land on a single page on their phone, with no login and no app. Top to bottom:

- **Your company name and logo**, with "Roofing proposal" under it and a red **Proposal**
  stamp in the corner.
- A reference line — document number, "Your copy", and "Expires [date]".
- **Choose your option** — one card per tier, showing **Good**, **Better** or **Best**, your
  title, the description, the price, and the list of what is included with quantities. Any
  upgrades you ticked appear under **Available upgrades**. Each card has a **Select this
  option** button, which becomes **Selected** once pressed.
- **Financing**, a link out to the lender's own page — but there is no switch for it in
  Settings yet, so unless the vendor has turned financing on for your company it does not
  appear at all.
- **Payment schedule** — exactly the rows you typed.
- **Terms** — your contract terms, as they read on the day this proposal was created.
- **Sign your proposal** — appears only after they have selected an option (section 10).
- **Have a question?** — a **Your question** box and a **Send** button.

When they send a question it lands in that lead's conversation in the office, and the person
the lead is assigned to gets a notification. The homeowner sees "Sent — your contractor will
follow up soon."

There is **no Decline button** on the homeowner's page today. A homeowner who does not want
the job simply stops, or tells you. A "declined" state exists in the system and can arrive
from an outside e-signature provider, but nothing in the beta signing flow lets a homeowner
decline with a button.

**What this does behind the scenes.** The homeowner's page is a live view of the proposal,
not a PDF attachment. There is no PDF today. If you need paper, open the proposal in the
office and print the page at `/proposals/[id]/print` in your browser — that view exists and
prints cleanly in black and white, but nothing on the proposal page links to it yet, so you
have to type the address.

---

## 7. Watching what happens

Once a proposal is sent, the proposal page grows an **Activity** block. It refreshes on its
own for a few minutes while you have the page open, so you can watch a homeowner work
through it. Every line says who did it — **Homeowner**, **Team** or **System** — and how
long ago.

The entries you will see:

| Entry | What happened |
| --- | --- |
| **Sent to homeowner** | You approved and sent it. |
| **Viewed** | The homeowner opened the link. Logged once a day, not once per tap. |
| **Selected an option** | With the tier noted. |
| **Asked a question** | With the first line of what they wrote. |
| **Verification code requested** / **Verification code confirmed** | The identity step, with the mode used. |
| **Signed** | Done. |
| **Signing needs attention** | A signature could not be completed — read the reason and follow up by hand. |
| **Payment started**, **Deposit paid**, **Payment failed** | The deposit. Covered in *Getting paid*. |
| **Link expired** | The review window ran out. |
| **Homeowner requested a fresh link** | They pressed the button on an expired link. |

The status chip at the top of the page follows the same story: **draft**, **sent**,
**viewed**, **option selected**, **signed**, **deposit paid**, **expired**, **declined**.

The Proposals list in the left rail shows one row per estimate — the live version only.
Older versions are not listed. If you are a sales user rather than the owner, the list shows
only proposals on estimates you created.

---

## 8. The link's lifetime, expiry, and fresh links

Every sent proposal gets an expiry date: the day you sent it plus your **Share-link expiry
(days)** setting, which starts at 30. The date is printed on the homeowner's copy and on the
**Customer copy** block in the office.

**Three days before it lapses**, the person who created the estimate gets a notification:
"Proposal expiring soon — a sent proposal expires [date] — follow up with the homeowner."
That fires once per proposal, not daily.

**When it lapses**, two things happen at different moments, and the gap between them can catch you
out.

*The homeowner's link dies at the exact moment of expiry.* No sweep, no delay — the page checks the
date as it loads.

*Your own screen catches up later.* The proposal's status only flips to **expired** when a sweep
runs, and that sweep runs once a day at about **8am Eastern**. So a proposal that lapsed at
lunchtime yesterday still reads **sent** on your Proposals list until this morning's sweep. **Do not
read the office status as proof the homeowner's link still works** — check the expiry date printed
on the **Customer copy** block instead. It is the date that is authoritative, not the chip.

When the link has lapsed, instead of the proposal the homeowner sees a page stamped **Expired**,
headed "This link has expired", with: "This proposal's review window has closed. Request a
fresh link and your contractor will send an updated one." There is one button: **Request a
fresh link**.

If they press it, they see "Sent — your contractor has been notified and will follow up with
a new link", and you (or whoever the lead is assigned to) get a notification: "Homeowner
requested a fresh link — their proposal link expired — create and send a new proposal
version."

**Nothing is issued automatically.** That button starts a conversation; it does not produce
a new proposal. To actually give them a live link:

1. Open the estimate the proposal came from.
2. Press **Create proposal** again.
3. Rebuild or adjust the options and schedule, then **Approve & Send**.
4. **Copy link** and send the new link to the homeowner yourself.

An expired proposal can always be replaced this way. So can one that was declined.

**What can go wrong here**

- **You shortened Share-link expiry and expected old links to change.** They do not. The
  expiry date is set at the moment of sending; changing the setting only affects proposals
  sent after the change.
- **The homeowner signed just before the link expired, and you are worried the link is now
  dead.** It is not. A signed or paid proposal keeps showing its signed state forever, even
  past its original expiry date.

---

## 9. Versions, and what "supersede" does

Every proposal carries a version number — **V1**, **V2** — shown next to its number at the
top of the page and on the homeowner's copy.

When you press **Create proposal** on an estimate that already has a live proposal, the new
one becomes V2 and the old one is **superseded** in the same instant. Superseding means:

- The old version's link stops showing the proposal. A homeowner who opens it sees a page
  stamped **Replaced**, headed "This proposal has been updated", with: "Your contractor sent
  an updated version of this proposal. Check your messages for the newest link, or contact
  your contractor."
- The old version can no longer be selected from, signed, or paid on.
- It disappears from your Proposals list, which only ever shows the live version.
- The change is recorded: who did it, when, and what state the old version was in when it
  was voided.

There is exactly one live version per estimate at any moment. That is enforced by the
database itself, not just by the screen — two people creating a version at the same second
cannot produce two live proposals.

**One version can never be superseded: a signed one.** If the live proposal is **signed** or
**deposit paid**, pressing **Create proposal** is refused with "Estimate … already has a
signed contract (proposal …) — a new proposal version cannot be created until that contract
is resolved." (A rough edge: the message prints the contract's current state, so once the deposit
has been paid it reads "already has a **deposit_paid** contract" — the software's own internal
word, leaking through. Same refusal, same reason.)
A signed proposal is a contract, and a contract does not quietly disappear because someone
made a new draft. Change orders on signed work are not built yet — for now, resolving a
signed contract is a conversation with the homeowner, not a button.

**What can go wrong here**

- **You made a new version to fix a typo and the homeowner was mid-signature.** The signing
  attempt fails cleanly with "This proposal version was superseded before signing could
  complete — request a fresh link", and a **Signing needs attention** line appears in
  Activity. Nobody ends up signed to a document that no longer exists. Send them the new
  link.
- **The homeowner says the link is "replaced" and they never got a new one.** Superseding an
  old link does not send the new one. Copy the new link and send it (section 5).

---

## 10. The identity step before signing

Signing is gated on two things: the homeowner must have selected an option, and they must
pass an identity check. The **Sign your proposal** block does not appear on their page at
all until an option is selected.

What they do:

1. Press **Sign this proposal**. Before they do, the page tells them where the code is coming
   from, and it tells them the truth for the mode you are actually on: "We'll text you a short
   code first, so we know it's you signing." on `otp_sms`, the same sentence with "email" on
   `otp_email`, and on the `stub` beta default — where nothing is sent to anybody — "Nothing gets
   sent to you at this step — your contractor has the short code for this proposal. Ask them for
   it, then type it in so we know it's you signing."
2. Type the code into **Verification code** and press **Verify**. On success the page reads
   "Verified — identity confirmed."
3. Type their name onto the signature line under **Type your full legal name**, tick "I
   consent to sign this document electronically (ESIGN Act)", and press **Sign**.
4. The page stamps **Signed** and reads "Signed — thank you! Your contractor has been
   notified."

### Beta behaviour: the code is 0000, and real delivery is not live yet

Which code works depends on **Settings → Company → Signature verification → Verification
mode**. There are three: `stub`, `otp_sms`, `otp_email`. Every company starts on `stub`.

- On **`stub`** — the beta default — **nothing is sent to anyone and the code is always
  `0000`.** The screen says so rather than promising a message: it sends the homeowner to you
  for the code. You are the one who has to tell them it is `0000`. Real one-time-code delivery
  is a launch requirement and is not switched on yet.
- On **`otp_sms`** or **`otp_email`**, the code is real: six digits, sent to the phone or
  email on the customer record, good for 10 minutes, five wrong tries and it stops
  accepting. These modes are fully built, but they need the vendor's text/email service
  configured for your deploy — until that is done, choosing them produces a code nobody
  receives.

**`stub` is a practice mode, not a live one.** It works on the demo and staging copies of the
software — which is where the rehearsal in *Getting started* is meant to be run. On a real,
live deploy it is refused: rather than quietly accepting `0000` on a signature that binds real
money, the software stops and says so, and the homeowner's signing attempt fails with no
explanation on their screen. Before you take a real signature, whoever set your account up has to
either switch you to `otp_sms` / `otp_email` with the text or email service configured, or
deliberately turn stub mode on for your deploy. Ask them which, and confirm it before you send a
proposal to a paying customer.

**One more thing about `otp_sms`.** The identity code goes to the phone number on the customer
record whatever that customer's recorded **consent basis** says, and at any hour of the day or
night. It is a message the homeowner asked for by pressing **Sign this proposal**, it carries no
marketing, and those two of the rules in
[Leads and texting](leads-and-texting.md#the-consent-rules-in-plain-english) do not gate it.

**A STOP does gate it.** A number that texted STOP is never sent a code — the phone company
requires that of your number no matter what the message is for. What the homeowner sees instead is
"We couldn't send your code…", and the way out is you: put a good number on their record, or move
the company to `otp_email`, or tell them the code yourself. Their signing is not blocked; only the
text is. The same applies to a phone number too mangled to check against the opt-out list — the
software will not text a number it cannot first prove is allowed.

Whichever mode was actually used is recorded against the signature. A signature taken with
the `0000` stub is never presented as if it had passed a real identity check — the Activity
line reads "Verification code confirmed · Mode: stub", and the mode is written into the
signature record permanently.

**What can go wrong here**

- **"We couldn't send your code. Nobody can look it up for you — not even your contractor — so
  ask them to check the phone number and email they have on file for you, then reload this page
  and start again."** This appears when a real mode had nothing to send with — no phone or email
  on the customer, or the messaging service is not configured. The message says out loud what you
  cannot do about it: **on a real mode nobody can read the code back**, including you, because it
  is stored scrambled. Add the missing phone or email to the customer, then have them reload and
  press **Sign this proposal** again for a fresh code.
- **"Incorrect verification code."** On stub mode, the code is exactly `0000`. On a real
  mode, five wrong tries and they need a new code.
- **"This verification code has expired — request a new one."** Real codes last 10 minutes.
- **"Your verification has expired or is invalid — please verify the code again before
  signing."** They passed the code check but took more than 15 minutes to type their name.
  They start the signing step again; nothing is lost.
- **"Select an option before signing."** They reached the signing step without picking a
  tier — usually an old tab. Reloading the page fixes it.
- **"This company has not configured a deposit amount yet — contact your contractor."** Fill
  in **Deposit type** and **Deposit value** on Settings → Company. The homeowner can then
  sign without you re-sending anything.
- **"Too many verification attempts on this link — try again later."** The identity step has
  its own, tighter limit: **10 attempts an hour** on one proposal link, counting every code
  requested *and* every code typed in. A homeowner who asks for three codes and mistypes seven
  is out for the rest of the hour. It clears on its own; nothing needs unlocking.
- **"Too many requests on this link — try again later."** A separate, wider limit of **20 an
  hour** on the same link, counting selecting a tier, asking a question, requesting a fresh
  link, signing and paying — and the identity attempts above count towards it too. Also clears
  on its own within the hour.

---

## 11. What happens the moment they sign

In one step, all of it recorded:

- The proposal becomes **signed**.
- A signature record is written — the name they typed, the phone or email used to verify
  them, the time, the verification mode, and a fingerprint of the exact document they were
  looking at.
- A contract is created against the option they selected, at that option's price, with the
  deposit calculated from your Settings → Company figure.
- **Signed** appears in Activity, and the person who created the estimate gets a "Proposal
  signed" notification.
- The lead moves forward on the board on its own.
- The homeowner's page changes to a **Signed** stamp with a **Next step** block: "Signed —
  your deposit hasn't been collected yet", and a **Pay deposit** button. The deposit is
  covered in *Getting paid*.

The fingerprint matters more than it sounds. It ties the signature to the precise document
that was on the screen — these options, these prices, this payment schedule, these terms. If
anyone ever asks what was signed, the answer is not a memory; it is a record.

---

## 12. Why the homeowner cannot switch tiers once signing starts

The moment a homeowner starts signing — the moment they pass the code check and the contract
is created — the tier is locked. Pressing **Select this option** on a different card after
that does not work.

What they see is a red-edged message on the card, in plain words:

> **Signing is already under way**
> Your choice was locked when signing started, so Better can't be picked now. This is
> deliberate: it makes sure the price you sign is the price you were shown.
> Ask your contractor for an updated proposal — they can send a new version with the option
> you want, and it arrives as a fresh link.

This is not a bug and there is no override. A signature has to be bound to a price the
homeowner actually saw. If tier switching were allowed mid-signature, someone could end up
signed to a number that was never on their screen — which is exactly the sort of dispute a
signed contract exists to prevent.

**What you do about it.** Nothing clever — you issue a new proposal version:

1. Open the estimate.
2. Press **Create proposal**, set the tier they want as the option you want them on, and
   **Approve & Send**.
3. **Copy link** and send them the new link.

The half-finished signing attempt on the old version dies with it. The homeowner starts
clean on the new link: pick the option, verify, sign.

This only applies once signing has started. Before that, a homeowner can change their mind
between Good, Better and Best as many times as they like; each change is logged in Activity
so you can see them going back and forth.

---

## 13. After signature: contracts are immutable

**Immutable means nothing about a signed contract can ever be changed or deleted.** Not the
price, not the tier, not the deposit, not the terms text. Not by you, not by an office
admin, not by the vendor's support. The database itself refuses the change, on every path the
software has and for every account the software uses, and there is no admin screen anywhere
that offers it.

The honest limit of that: the guard lives *in* the database, so somebody with owner-level access
to the database itself could switch it off before making a change. That takes a deliberate,
technical act by a person who already holds the keys to everything — and it would leave no trace
in this product's own record, which is exactly why it would be a serious matter rather than a
routine one. What it is not is a setting, a role, or a permission anyone can be granted from
inside the software.

The same rule covers the signature record: once written, it is never edited and never
removed.

Two things follow from that, and they are worth being clear about:

- **You cannot fix a signed contract.** If a signed contract has the wrong number in it, the
  answer is a conversation with the homeowner and a new agreement, the same as it would be
  on paper. Change orders are not built yet.
- **Nobody else can quietly change it either.** That is the point.

**Why this protects you.** Six months into a job, when a homeowner says "that's not the
price I signed" or "your terms didn't say that", you do not have to argue from memory. The
signed document is stored exactly as it was on their screen, with a fingerprint proving it
has not been altered, alongside who verified their identity and how, and the time. And
because nothing can be edited after the fact, the record is worth something as evidence —
a document anybody could have quietly edited afterwards is worth very little.

Before a signature lands, a contract is still adjustable — that is how the system re-binds
the price if a homeowner switches tiers a moment before signing. The lock falls at the
signature and never lifts.

**One caution about the beta, and it belongs in this section rather than buried in section 10.**
Everything above is about the record being *unaltered*, and that part is true today. What is
weaker in the beta is the *identity* half: while your company is on `stub` verification, the code
is `0000` and anyone holding the link can type it. The signature record honestly says so — it
stores `stub` as the mode, permanently — but that means the evidence amounts to "somebody who had
this link typed this name", not "this homeowner passed an identity check". Turning on real code
delivery is a launch requirement for exactly this reason. Do not lean on section 13's argument in
a real dispute until your account is off `stub`.

---

## Quick answers

**Can I unsend a proposal?** No. Make a new version; the old link tells the homeowner it was
replaced.

**Can I edit a proposal after sending?** No. The builder is only there while it is a draft.
New version.

**Does the homeowner need an account?** No. The link is the access. Anyone they forward it
to can read it, but signing requires the code step.

**Will the system text the proposal to the homeowner?** No — not built. You copy the link
and send it.

**Can two people work on the same proposal at once?** Yes, but the writes do not collide: a
save that lands after a send is refused rather than rewriting a document the homeowner
already has.

**Where do I see everything that happened?** The **Activity** block on the proposal page.
Behind that, every state change on a proposal, contract and signature is written to a
permanent audit record with who did it, when, and what the value was before. There is no
screen for that record — it comes out in your data export.

---

## Where to next

- [Getting paid](getting-paid.md) — the deposit: card versus bank transfer, failures, retries,
  refunds, and where the money actually goes.
- [Estimating](estimating.md#7-what-blocks-the-next-step) — why the **Create proposal** button is
  not there yet.
- [Getting started](getting-started.md#4-company-settings--the-sheet-everything-else-waits-on) —
  contract terms, the deposit figure, and the signature verification mode.
