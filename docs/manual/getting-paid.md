# Getting paid

This page covers the last step of the job: collecting the deposit on a signed contract.

The short version: the homeowner signs, then pays by card or bank transfer on the same link they
signed on. The money lands in **your** Stripe account. It never passes through us, not for a
minute, and there is nothing in this software that can move it, hold it, or take a cut of it.

This software collects the **deposit** and nothing else. Progress payments and final invoices are
not built — the payment schedule you type into a proposal is text the homeowner reads, not
something the software will bill for. You collect the rest the way you collect it today.

---

## Connecting Stripe

You cannot take a deposit until your Stripe account is connected and approved. Do this once, when
you set up the company.

1. Open **Settings**, then **Payments**. The page says "Collect signed-contract deposits by card or
   bank transfer."
2. Press **Connect with Stripe**. You are handed off to Stripe's own onboarding pages.
3. Fill in what Stripe asks for: your legal business details, the bank account you want paid into,
   and identity verification. This is Stripe's form, not ours, and it is the same form every
   business fills in.
4. When Stripe sends you back, you land on the Payments page again. If Stripe is still checking
   your details you will see **Stripe is reviewing** — "This can take a few minutes; refresh status
   below once you're done."
5. Press **Refresh status**. Look at the **Accepting charges** row. When it reads **Enabled**, you
   can take deposits. Until then it reads **Not yet**.

The page also shows your **Account** number at Stripe, whether **Details submitted** is Yes or No,
and **Status as of** — the time we last checked with Stripe.

If you need to change your bank account, your business address, or anything else Stripe holds,
press **Update Stripe details**. That takes you back into Stripe's own pages. If you never finished
the first time, the same button reads **Finish onboarding**.

### What can go wrong

- **"Accepting charges: Not yet", days after you finished.** Stripe is still asking you for
  something. Press **Update Stripe details** and read Stripe's checklist — it is usually an ID
  document or a missing business detail. The page tells you plainly: "This account can't accept
  deposit payments yet — finish onboarding to unlock the share-page pay step for your homeowners."
- **You finished at Stripe but this page still says Not yet.** Press **Refresh status**. We keep a
  copy of your Stripe status and it can be a few minutes behind.
- **A homeowner reaches the pay screen before you are approved.** They see "This contractor hasn't
  finished setting up payments yet — pay the contractor directly." Nothing is charged and nothing
  is faked. Collect that deposit yourself and finish your Stripe setup.
- **"Stripe not wired up".** That means the whole environment has no Stripe keys — it is a setup
  problem for whoever installed the software for you, not something you can fix from this page.

### What this does behind the scenes

The account created here is a normal Stripe account in **your** business's name. You get your own
Stripe login, your own dashboard, your own payouts, and your own tax paperwork from Stripe. This
software is connected to it with permission to do seven things: create the account, send you into
Stripe's onboarding, read whether the account is approved, start a deposit charge, re-read that
charge's status, cancel a deposit charge that was never paid, and read a receipt link. That is the
whole list — there is no eighth call anywhere in the code. It cannot pay itself, pay anyone else,
refund, or change your payout schedule.

---

## Setting the deposit amount

The deposit amount comes from your company settings, not from anything typed on the proposal.

1. Open **Settings**, then **Company**, and find the block titled **Money**.
2. Set **Deposit type** to either `flat` or `percent`. Leaving it on "Not configured" is what blocks
   everything below.
3. Set **Deposit value**. The hint under the field is the rule: "Dollars if flat, percent if
   percent." So `1500` with a flat type is $1,500; `10` with a percent type is 10%.
4. Save.

The deposit is worked out at the moment the homeowner signs, from the option they actually picked.
Percent deposits are calculated on that option's total and rounded to the nearest cent. Flat
deposits ignore the contract total entirely — $1,500 flat is $1,500 whether the job is $9,000 or
$40,000.

### What can go wrong

- **No deposit configured.** The homeowner cannot sign at all. They are stopped with "This company
  has not configured a deposit amount yet — contact your contractor." Set it before you send
  anything.
- **You change the deposit setting after a contract is signed.** The signed contract keeps the
  amount it was signed with. Changing the setting only affects contracts signed from then on. That
  is deliberate — the signed number is the number.
- **The deposit works out to zero.** The pay screen says "No deposit is due on this contract." and
  there is nothing to collect.

---

## How the homeowner pays

You do not do anything here. This is what happens on their phone, so you can talk them through it.

1. After signing, their proposal link shows a **Next step** box: "Signed — your deposit hasn't been
   collected yet." with a **Pay deposit** button.
2. **Pay deposit** opens the deposit stub. The heading is **Pay your deposit** and the amount is
   printed under **Deposit due to <your company name>**.
3. The payment box is titled **Card or bank transfer**. They fill it in and press the button, which
   reads **Pay $2,500.00** (or whatever the deposit is). While it submits, the button reads
   **Paying…**.
4. They see **"Payment submitted — confirming now. This page will update automatically."**
5. When the money is confirmed the page changes to **Deposit received**, with a **Paid** stamp, and
   their proposal link reads "Deposit received — thank you! Your contractor has been notified."

The link they signed on is the link they pay on. It does not expire once a proposal is signed — a
signed or paid link keeps working, so a homeowner can come back a week later and pay.

When the deposit confirms, an email with the subject **Deposit paid** goes to whoever created the
estimate, if email delivery is set up for your company. The job also shows **Deposit paid** in the
proposal's activity list, the proposal itself is stamped "deposit paid", the lead moves to won, and
the job drops off **Today**. There is no notifications inbox in the product yet, so email and the
proposal page are the two places this shows up.

### What can go wrong

- **They lost the text.** Open the proposal in the office and use **Copy link** under **Customer
  copy**. Same link, still valid.
- **"Too many requests on this link — try again later."** There is a cap of 20 actions an hour on a
  single proposal link, shared across signing and paying. A homeowner who reloaded the pay page
  fifteen times while signing can hit it. It clears by itself within the hour.
- **They pressed pay and nothing changed after a minute.** The page checks for the result for about
  36 seconds after they submit, then stops. Have them reload the page. See "They say they paid and
  it isn't showing" below.

---

## Card versus bank transfer — and why a bank transfer sits in "processing" for days

Both methods sit in the same box on the homeowner's screen. Stripe decides which fields to show.
What matters to you is that they behave completely differently in time.

| | Card | Bank transfer (ACH) |
| --- | --- | --- |
| Money confirmed | Seconds | Several business days — commonly around four |
| What the screen shows in the meantime | Nothing, it just finishes | **"Your bank transfer is processing — this can take a few business days."** |
| Can it fail later? | No — a card either goes through or it doesn't, right then | **Yes.** It can fail days after it started |
| What you should tell the homeowner | "You're all set" | "It's started. It clears in a few business days." |

**A bank transfer is not a card.** When someone pays by bank transfer, nothing is checked in the
moment except that the account details are the right shape. The transfer is then pushed through the
banking system, and the banks take days to say yes or no. There is no way to speed this up, and
there is no way to know earlier.

So for those days, the money is neither paid nor failed. The software shows exactly that instead of
guessing:

- **The homeowner's screen** keeps the heading "Pay your deposit" and shows the sentence "Your bank
  transfer is processing — this can take a few business days. This page updates itself when it
  clears, and this link keeps working if you close it." There is no pay button while a transfer is
  in flight, so they cannot pay twice. A thin bar advances on the page while it re-checks every ten
  seconds; after about five minutes of the page being left open it stops and shows "Still
  processing." with a **Check again** link.
- **Your screen** — the proposal page in the office — shows a notice headed **Bank transfer
  processing**: "The homeowner's ACH deposit is in progress and can take a few business days to
  clear."
- **Today** still lists the job under **What needs attention** as **Collect the deposit**, because
  the deposit is not collected yet. That is correct, not a bug. It drops off the list the day the
  money confirms.

**What the homeowner is not told:** nothing reaches them when the money clears. The page promises
only what it can keep — that it refreshes itself while it is open, and that the link stays good —
because **this software sends the homeowner no message of any kind when a transfer confirms.** The
notification goes to whoever created the estimate, and to nobody else. It used to say "We'll email
you once it's confirmed", which was a promise no part of the product could honour; that sentence has
been removed. So a homeowner who closes the tab hears nothing until you tell them. Call or text them
yourself when you see the deposit confirm.

### What can go wrong

- **A homeowner panics on day three.** Nothing is wrong and nothing is lost. Show them the same
  sentence on their own screen. If they want proof the transfer left their bank, that is a question
  for their bank, not for you.
- **The transfer fails on day four.** This is normal and it happens — usually not enough money in
  the account, or the account details were wrong. The status flips from processing to failed, and
  the retry path opens back up (see below).
- **Someone tells you Stripe already paid you out.** Payouts run on Stripe's schedule for money that
  has actually settled. A transfer still in processing has not settled and is not in a payout.

### What this does behind the scenes

Nothing on the homeowner's phone decides whether a payment is real. Stripe tells our server
directly, out of band, and only that message moves a payment from processing to paid or failed.
Every one of those moves is written into the permanent record with a timestamp — including the
moment the transfer started, which is the question that gets asked when a bank transfer is later
disputed.

---

## When a payment fails, and how retrying works

A failure is never a dead end here. A failed attempt leaves the contract exactly where it was —
signed, deposit still owed — and the homeowner can try again on the same link.

What each side sees:

- **The homeowner**, next time they open the pay link: "Your last payment attempt didn't go through
  — you can try again below." with a working payment box underneath.
- **You**, on the proposal page: a notice headed **Deposit attempt failed** — "The homeowner's last
  deposit attempt failed — they can retry from their share link." Stripe's own reason code is
  printed in brackets in that sentence when Stripe gave one.
- **The activity list** on that proposal records **Payment started**, **Payment failed** and, when it
  finally works, **Deposit paid**.
- **An email** with the subject **Payment failed** goes to whoever created the estimate, if email
  delivery is set up for your company. You get that email once per proposal — a second or third
  failed attempt on the same job will not email you again. There is no notifications inbox inside
  the product yet, so email is the only way this reaches you.

What to do: call the homeowner. Tell them the attempt didn't go through and that they can pay again
from the same link. A card decline is usually the bank, not you — a different card or a call to
their bank fixes most of them.

### What can go wrong

- **They try again and it fails again.** You will not get a second email. Watch the proposal page
  instead — the **Deposit attempt failed** notice always shows the most recent attempt.
- **They insist their card was charged on a failed attempt.** A failed attempt takes no money. Some
  banks show a temporary hold that disappears on its own within a few days. If they can see a real
  charge in their statement, look the payment up in Stripe by amount and date — Stripe is the record.
- **Two people trying to pay the same deposit at the same time**, say a husband on a phone and a
  wife on a laptop. One of them gets "Another payment attempt for this contract is in flight — try
  again in a moment." That is the software refusing to open two live charges on one contract. Only
  one deposit can ever be collected.

---

## Refunds

**Refunds are not built into this software.** You issue a refund from your own Stripe dashboard,
the same as any other Stripe payment — find the payment, refund it in full or in part.

What this software does with it: when Stripe reports the refund, the payment's status here changes
to refunded and the refund is written into the permanent record for that job. You do not have to
tell the software anything.

### What can go wrong

- **You refund and the proposal still says "deposit paid".** That is current behaviour. The payment
  itself is marked refunded, but the job's own status is not walked backwards. Note what happened in
  the job however you normally would.
- **You refund a bank transfer that is still processing.** There is nothing to refund yet — a
  transfer in flight has not paid you. Wait for it to confirm or fail.
- **A refund you issued does not appear.** Same answer as a missing payment, below: Stripe is the
  record, and a message that did not reach us is fixable by whoever runs your installation.

---

## Where the money actually goes

This is worth being exact about, because it is the part people assume wrong.

**Every deposit is charged straight onto your own Stripe account.** The money is in your Stripe
balance from the moment it settles. It does not sit with us and then get forwarded to you. There is
no holding account, no float, no "we release funds weekly". We are not in the path.

What follows from that, practically:

- **Payout timing is Stripe's, and yours to set.** Stripe pays out to your bank on whatever
  schedule your Stripe account is on — daily, weekly, or manual. Change it in Stripe. Nothing in
  this software affects when you get paid.
- **Disputes and chargebacks are yours.** If a homeowner disputes a card charge, Stripe notifies you
  and you respond in your Stripe dashboard. We do not receive the dispute, cannot answer it for you,
  and do not track disputes in the product yet — watch your Stripe email.
- **We cannot freeze, hold, or claw back your money.** There is no button for it anywhere, for
  anyone, because the software has no way to move funds. The only Stripe actions it can take are
  listed under "Connecting Stripe" above. If this software went dark tomorrow, your Stripe account
  and the money in it would be untouched.
- **We take nothing out of a deposit today.** The platform fee on your company record is set to
  zero, so the full deposit is charged to your account. If that ever changes it would be a fee you
  agreed to, and it would be a visible line in Stripe on each payment.
- **Financing is a hand-off, not a payment.** If financing is switched on for your proposals, the
  homeowner is sent out to the lender's own site. That money never comes through here and this
  software keeps no record of it.

### What this does behind the scenes

The charge is created on your connected account, with the amount worked out on our server from your
own deposit setting. The homeowner's browser never sends an amount — it cannot, by design. That is
also why the deposit cannot be edited to a different number on the way through.

---

## They say they paid and it isn't showing

Work through this in order. You will usually find the answer at step two.

1. **Open the proposal in the office and read the top of the page.** If it says **Bank transfer
   processing**, the payment is real and in flight — see the timing above. If it says **Deposit
   attempt failed**, they tried and it did not go through; the reason is in brackets.
2. **Read the activity list on that proposal.** **Payment started** means they reached the payment
   box on your link. Nothing at all means they never got that far — check they were on the right
   link, or send it again with **Copy link**.
3. **Look the payment up in your Stripe dashboard**, by amount and date. Stripe is the record of
   whether money moved, always.
   - **Stripe shows it succeeded, but this software still shows the deposit as owed.** The message
     from Stripe did not reach us. The money is yours regardless — it is in your Stripe account. Tell
     whoever runs your installation: the missed message can be replayed and the job will catch up.
     There is no "mark as paid" button in the product, and that is on purpose — the software will
     not claim money moved unless the processor says it did.
   - **Stripe shows nothing.** They did not complete the payment, or they paid a different
     contractor. Ask them for the amount, the date and the last four digits and check again.
   - **You got an email titled "Payment status needs attention".** That is the software telling you
     it could not process a message from Stripe after several tries — "check its status in Stripe."
     Same answer: Stripe is the record, and the missed message can be replayed.
4. **If they paid you by check, cash or a transfer straight to your bank**, this software has no
   record of it and no way to record it — recording payments taken outside Stripe is not built.
   Keep that in your books as you do now.

---

## What is on the record

For every deposit, the software keeps the amount, whether it was card or bank transfer, the current
status, Stripe's own reference for the charge, the reason code if it failed, and Stripe's receipt
link. Every change of status is written into the permanent audit trail with a timestamp, and it
cannot be edited afterwards.

Two honest gaps in that: the receipt link is stored but is not shown on any screen yet — you can see
it in your Stripe dashboard, and it is included in your data export. And the product does not email
the homeowner a receipt; if they want one, send it from your Stripe dashboard.

Everything above comes out in your data export, free and complete, whenever you want it. See
[Your data](your-data.md).

---

## Where to next

- [Proposals and signing](proposals-and-signing.md) — how the contract that owes you this deposit
  came to exist, and why it can never be edited afterwards.
- [Getting started](getting-started.md#7-connecting-stripe-so-you-can-take-deposits) — the Stripe
  connection, step by step, if you have not done it yet.
- [Your data](your-data.md) — the export, including every payment and its full status history.
