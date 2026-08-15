# Leads and texting

Everything between "a homeowner wants a roof" and "one of your people is talking to them."

This page covers your lead form, the automatic text a new lead gets, the rules about who you are
allowed to text, the pipeline board, the message thread on each lead, and what to do when the same
homeowner shows up twice.

**Read the consent section.** It is the longest part of this page for a reason. Texting a homeowner
who never agreed to be texted is against US federal law, the fines are per message, and they land
on your company, not on us. The software refuses to send some texts on purpose. Those refusals are
protecting you.

---

## Your lead form

A public web page, in your name, that a homeowner fills in to ask for a quote. Anything submitted
on it becomes a lead in your pipeline within seconds.

The page lives at:

```
https://<your-site>/forms/<your-company-name>
```

The last part is set up for you when your account is created. **There is no screen in the software
that shows you this address** — ask whoever set your account up for the exact link, then save it
somewhere you can find it.

### Putting it to work

1. Get your form link (above).
2. Put it on the "Free Estimate" or "Contact Us" button on your website.
3. Put it in your Google Business Profile, your Facebook page, and the link in your ad copy.
4. Test it yourself once, with your own phone number, before you point real traffic at it.

### What the homeowner sees

Your logo and company name across the top, then a heading that reads **Request a roofing quote
from [your company]**, and these blanks:

| Blank | Required |
| --- | --- |
| **Name** | Yes |
| **Phone** | Yes |
| **Email (optional)** | No |
| **Property address** — Address line 1, Address line 2 (optional), City, State, ZIP | Line 1, City, State and ZIP are required |
| **What do you need? (optional)** | No |
| **Anything else? (optional)** | No |
| The SMS consent checkbox (see below) | **No — and this is deliberate** |

They press **Request a quote** and see **Thanks — we received your request.**

### The consent checkbox

Above the button there is a tick box with this wording:

> By checking this box, you agree to receive SMS messages from [your company] about your roofing
> inquiry. Message and data rates may apply. Message frequency varies. Reply STOP to unsubscribe,
> HELP for help. See our Privacy Policy and Terms.

It is **not required**. A homeowner can send the form without ticking it, and you still get the
lead. That is a legal requirement, not an oversight: agreeing to texts may not be a condition of
getting a quote.

What the box changes is what happens next. Ticked, the homeowner gets an automatic text. Not
ticked, the lead is flagged for one of your people to phone.

### What can go wrong

- **"Too many submissions from this address — try again later."** The form accepts 5 submissions
  per hour from one internet connection. It is there so nobody can bomb a homeowner's phone with
  acknowledgment texts by filling your form in over and over. A real homeowner will never see it.
  If a customer does hit it (an office where several people share one connection, say), take the
  details over the phone and enter the lead yourself.
- **"Too many submissions for this contact — try again later."** A second, separate limit: 5 per
  hour for one phone number or email address, whichever internet connection they come from. Same
  cause, same fix.
- **"could not submit — try again."** The submission did not save. Nothing was created. (If the
  homeowner's own internet connection dropped before the form reached us, they see **"Something
  went wrong — please try again"** instead. Either way, nothing was created.)
- **The Privacy Policy and Terms links on the form do not go anywhere real yet.** They point at
  `/privacy-policy` and `/terms`. Both pages open, but neither is a policy: each says plainly that
  it is a placeholder and that your company has to publish its own there. Before you run paid
  advertising or apply for texting approval, real policies have to be at those two addresses — the
  carriers check.
- **You cannot change the form's questions, its wording or its look.** What is described above is
  what you get.

### What this does behind the scenes

Every submission creates three linked records at once: the **customer**, the **property** (the
address), and the **lead**. The property is permanent — the next time you work at that address, its
history is already there.

The form never reuses an existing customer record, even when the phone number matches one you
already have. Instead it flags the pair for you to look at, and you decide whether they are the
same person. See [Merging duplicates](#merging-duplicate-leads).

---

## The instant acknowledgment

The moment a lead is created — from the form, from a text, or typed in by your office — the
software decides between two things, and does exactly one of them:

**Either** it sends the homeowner a text, **or** it flags the lead for a person to call. Never both,
never neither.

### Who gets the text

Both of these have to be true:

1. There is a phone number on the record, and
2. consent is recorded for that number — the form's box was ticked, or your office ticked the
   verbal-consent box when logging a call.

That is the whole rule. Everyone else gets flagged for a phone call.

### What the text says

You write it, in **Settings → Messaging → Acknowledgment text → Message template**. You can drop in
`{{company_name}}` and `{{customer_name}}` and they get filled in. The panel underneath, **What the
homeowner receives**, shows you the finished message with example values.

If you leave the template empty, the software sends:

> Thanks for reaching out to [your company]! We'll be in touch shortly.

Acknowledgment texts go out **24 hours a day, including inside your quiet hours**. They are a direct
reply to somebody who just contacted you, which is the one kind of message that is allowed at any
hour, and speed of response is the entire point.

### What "flagged for a call" looks like

- The lead gets a red **Needs first touch** tag on the pipeline board.
- It appears on your **Today** page under **What needs attention** as **Call [name]**, tagged **No
  text sent**, with an **Open lead** button.
- The assigned salesperson gets an email, if email is switched on for your account.
- If the homeowner left an email address, they get a short courtesy email from you saying you
  received their request.

**There is no notification bell in the app yet.** Flagged leads are found on **Today** and on the
board — that is the whole alerting story right now, so build the habit of opening **Today** first.

### What can go wrong

- **A flagged lead disappears from Today the moment somebody moves it.** The **Call [name] · No text
  sent** line is only printed while the lead is sitting in **New** or **Contacted**. Move it to
  **Inspection** — or anywhere further along — and the line vanishes, whether or not anyone ever
  actually phoned. The red **Needs first touch** tag stays on the card on the board, so the board is
  the reliable place to look. Do not treat a lead leaving Today as evidence it was called.
- **Today only prints twelve lines.** Past twelve it stops and points you at the full list, and
  money items (a signed proposal waiting on a deposit, for instance) are printed before first-touch
  lines. On a busy day, un-texted leads can be pushed off the bottom entirely. On any day with more
  than a handful of items, work the board as well as Today.
- **Every lead is flagged and none are texted.** Texting is not switched on for your account yet, or
  no sender number is saved in **Settings → Messaging → Sender → Sender number**. The messaging
  settings page shows a **SMS not wired up** notice when that is the case.
- **The text failed to send.** The lead falls back to **Needs first touch**, the same as if it had
  never had consent. A failed text is never the only signal you get.
- **The homeowner says they got two texts.** They should not have. Report it — the send is written
  down before it is attempted precisely so a retry cannot send twice.

### What this does behind the scenes

The record of "we are about to text this person" is saved to your database *before* the message is
handed to the phone network, and the outcome is written back afterwards. If anything crashes in
between, the retry finds the earlier attempt and picks up where it left off instead of sending a
second, real, billable message to your customer.

---

## The consent rules, in plain English

US law — the TCPA, plus the carrier registration scheme known as A2P 10DLC — governs business
texting to consumers. Statutory damages run **$500 per message**, and up to **$1,500 per message**
where the violation is knowing or willful. Per message. A careless list of two hundred numbers is a
six-figure problem, and it is your company's problem.

So the software will not let *you* text people you cannot prove said yes. Below is exactly how it
decides. None of this is legal advice; it is a description of what the code does.

One message is partly outside all of it, and you should know that before you read further: when a
homeowner presses **Sign this proposal** on a link you sent them, the identity code goes to the
phone number on their record whatever their **consent basis** says, and at any hour, quiet hours or
not. It is a message the homeowner asked for, in the moment they asked for it, and it carries no
marketing, so those two rules below do not apply to it. **A STOP still does.** A number that texted
STOP is never texted a code either — the homeowner is told the code could not be sent and is sent
back to you, and you either fix the number on their record or read them the code. See
[Proposals and signing](proposals-and-signing.md#10-the-identity-step-before-signing).

### 1. Who gets an automatic text

Only a contact with a phone number **and** a recorded consent basis. There are exactly two ways a
consent basis gets recorded:

| Shown on the lead as | How it got there |
| --- | --- |
| `web_form` | The homeowner ticked the consent box on your lead form themselves. |
| `verbal` | Your office ticked **The homeowner verbally agreed to receive SMS updates during this call** while logging the call on the **New lead** page, or ticked **I confirm the homeowner verbally agreed to receive SMS updates (e.g. during a follow-up call)** and pressed **Record consent** on the lead. |

You can see which one applies on the lead page, on the line marked **SMS consent**. If it reads
*not recorded* in grey, nobody may text that person.

**Tick the verbal box only when it actually happened.** It is a written attestation with your user
account's name on it, kept permanently. It is the evidence you would produce if this were ever
questioned. Ticking it because you want the send box to work is falsifying a consent record.

### 2. Who gets flagged for a phone call instead

Everybody else. In particular:

- The homeowner who submitted your form without ticking the box.
- The homeowner your office logged from a phone call without ticking the verbal box.
- **Anyone who texts your number out of the blue.** An inbound text is *not* consent to be texted
  back. The lead is created, the message lands in the thread, and the send box stays shut until a
  human records a real consent basis obtained some other way — normally by phoning them back and
  asking.
- Anyone with no phone number on file.
- Anyone who has opted out (permanently — see below).

A phone call is not a downgrade. It is faster, it is legal, and for a roof it usually wins anyway.

### 3. What the software refuses to send, word for word

When sending is blocked, the message thread shows **Sending is off** with one of these reasons:

| Reason shown | What it means |
| --- | --- |
| **SMS is not configured for this environment.** | Texting is not switched on for your account. Nothing you can fix from inside the app. |
| **No sender number is configured — set one in Settings > Messaging.** | Your company has no texting number saved. An owner types in the number that was provisioned for you. |
| **This contact has no phone number on file.** | Nothing to text. |
| **This contact has opted out of SMS.** | Permanent. Do not attempt to work around this. |
| **No recorded SMS consent for this contact.** | The only recoverable one — see the **Record consent** box directly beneath it. |

Only the "no recorded consent" case offers you a way forward on the screen. That is on purpose:
every other reason is a wall, not a gate.

**Quiet hours are not on that list, and that matters.** The reply box does not shut during quiet
hours, and nothing warns you before you type. You write the message, press **Send**, and only then
get a red **Not saved** notice at the top of the lead reading **Within quiet hours —
non-transactional messages only send outside the configured window.** The message is not saved and
not sent. Nothing schedules it for later, so you have to come back and send it again yourself once
the window is over.

**A note on the sender number.** An owner cannot invent one. **Settings → Messaging** will only save
a number that was provisioned for your company by whoever set your account up, and it checks before
saving. Type in a number that was not assigned to you and you get **That number is not provisioned
for your company — contact support to get a sender number assigned.** If texting has not been wired
up for your account at all, saving is refused outright with **A sender number can only be saved once
Twilio credentials are configured, so ownership can be verified.** Either way the answer is the same:
ask whoever set your account up.

### 4. STOP — and it is permanent

If a homeowner replies with any of these words, on its own, in any mix of upper and lower case:

**STOP · STOPALL · UNSUBSCRIBE · CANCEL · END · QUIT**

...then that phone number is recorded as opted out, and:

- **It is permanent.** There is no un-STOP button anywhere in this software, for anyone, including
  the owner.
- **It applies to your whole company.** Not just that one lead, not just that one salesperson —
  every record in your company that carries that phone number is switched off at the same moment,
  and any *future* record created with that number arrives already opted out. A homeowner who says
  stop today and fills in your form again next spring still does not get texted.
- **It survives merging.** If you merge two customer records and either one of them was opted out,
  the surviving record is opted out. Merging can never quietly turn texting back on for somebody.
  It also cannot upgrade consent: a merge keeps the *weaker* of the two consent bases, never the
  stronger.
- **You cannot record consent over it.** Trying returns **This contact has opted out of SMS —
  consent cannot be recorded over an opt-out.**

The phone network also suppresses that number independently of us, at the carrier, which is a second
layer you do not control and should not try to.

Getting a number back on is not a software problem — it needs fresh, documented, unambiguous consent
from the homeowner, and there is no flow for that in the product. Treat STOP as final.

**Three honest gaps in this area:**

- **The STOP text itself never appears in the conversation thread.** This is the one you are most
  likely to be caught out by. The opt-out is applied immediately and written to the permanent
  record, but the message the homeowner sent is not saved to the thread — so the thread simply ends
  on whatever came before, with no visible "STOP" in it. What you *will* see, on the lead, is the
  **SMS consent** line and the reply box replaced by **Sending is off — This contact has opted out
  of SMS.** Read that as your evidence the homeowner opted out; do not go looking in the thread for
  the word, and do not conclude from an unchanged thread that nothing happened.
- **If a homeowner asks you to stop by phone or email, there is no button to record it.** The
  opt-out list is only written by an inbound STOP text (or by a merge carrying an existing opt-out
  across). Until there is a switch, your options are to stop texting them by hand — and note it on
  the lead — or to ask them to text the word STOP to your number, which is the only way to get it
  recorded properly.
- **A STOP from a number you have no record of is not stored in your account.** The carrier still
  blocks it; your records simply have nothing to attach it to.

**HELP** is not handled by anything in this product. The reply a homeowner gets when they text HELP
is a setting on your texting account with the phone company, configured by whoever set your account
up during your texting registration — not something you or we control from inside the app, and not
something that happens on its own. Confirm with them that it is switched on and says something
sensible before you point real traffic at your number.

### 5. Quiet hours

Set in **Settings → Messaging → Quiet hours**, as **Stop sending at** and **Resume sending at**. The
default is 21:00 to 08:00 — "don't text overnight."

| Message | Blocked during quiet hours? |
| --- | --- |
| The automatic acknowledgment to a brand-new lead | **No.** It goes 24/7. |
| A reply you type into a lead's message thread | **Yes.** |

**The important catch: these times are read as UTC, not as your local time.** The software has no
timezone setting yet. If you type your own local hours in, you will block the wrong part of the day
— possibly the middle of your working afternoon.

Until a timezone setting exists, enter the converted times. To block 9pm–8am local:

| Your time zone | Stop sending at | Resume sending at |
| --- | --- | --- |
| Eastern, winter (EST) | 02:00 | 13:00 |
| Eastern, summer (EDT) | 01:00 | 12:00 |
| Central, winter (CST) | 03:00 | 14:00 |
| Central, summer (CDT) | 02:00 | 13:00 |
| Mountain, winter (MST) | 04:00 | 15:00 |
| Mountain, summer (MDT) | 03:00 | 14:00 |
| Pacific, winter (PST) | 05:00 | 16:00 |
| Pacific, summer (PDT) | 04:00 | 15:00 |

**It does not adjust itself for daylight saving.** Change it twice a year, or accept an hour of
drift.

Setting both times to the same value means "never quiet." That is accepted without complaint, so do
not do it by accident.

### 6. Before you send anything at all

Business texting to US consumers also requires your sending number to be registered with the phone
carriers under a scheme called A2P 10DLC. That registration is handled for you, it takes weeks of
external review, and **until it is approved, texts can be filtered or silently dropped by the
carriers regardless of what this software does**. Confirm with whoever set your account up that
registration is complete before you rely on texting for speed-to-lead.

---

## The pipeline board

**Leads** in the menu. Every lead you can see, in a column per stage, newest at the top of each
column. The heading of the page shows a count — *"12 on the pad"*.

The columns, left to right, and what they mean:

| Column | Use it for |
| --- | --- |
| **New** | Nobody has spoken to them yet. |
| **Contacted** | You have reached them. |
| **Inspection** | An inspection is booked or done. |
| **Estimating** | You are building the numbers. |
| **Proposal sent** | It is out with the homeowner. |
| **Negotiation** | They are asking questions, or signed and haven't paid. |
| **Won** | Closed. |
| **Lost** | Dead. |

### Moving a lead

1. Find the card.
2. Pick the stage from the dropdown at the bottom of the card.
3. Press **Move**.

From inside a lead, the same thing lives in the **Move stage** block: pick a **Stage**, optionally
fill in **Lost reason**, press **Update**.

You can move a lead backwards as well as forwards, and you can pull one back out of **Won** or
**Lost**. It is your board.

### The stages the software moves for you

- Sending a proposal moves the lead to **Proposal sent**.
- A signed contract moves it to **Negotiation**.
- A paid deposit moves it to **Won**.

Automatic moves only ever go forwards, and they never touch a lead you have already marked **Won**
or **Lost**.

### The tags on a card

| Tag | Meaning |
| --- | --- |
| **Ack sent** | The acknowledgment text went out. |
| **Needs first touch** | Nobody texted them. Phone them now. |
| **Possible duplicate** | This homeowner may already be in your records. |

Each card also shows the address, where the lead came from, how long ago it arrived, and who it is
assigned to (or **Unassigned**).

### Adding a lead by hand

**New lead**, top right of the board. Fill in **Who called** (Source, Customer name, Phone, Email),
the verbal consent box if and only if it applies, the **Property address**, and **Call notes**. Press
**Create lead**. It goes through the same acknowledgment decision as any other lead.

### What can go wrong

- **A salesperson cannot see a lead you can.** Salespeople see only leads assigned to them or
  created by them. Owners and office staff see everything. That is by design.
- **The Lost reason box did nothing.** It is only saved when the stage you are moving to is
  **Lost**.
- **A column says 40 but shows fewer.** Columns show 50 at a time; use **Show more** at the foot of
  the column.
- **Nothing is being assigned to anyone.** Set an assignment rule in **Settings → Company → Leads →
  Lead assignment rule**. Unassigned is a normal, visible state, not an error — somebody just has to
  claim it.

---

## Conversations

Every lead has a **Messages** block at the bottom of its page: one thread, in order, oldest at the
top.

The homeowner's messages are printed on yellow and marked **Homeowner**. Yours are on white and
marked **Office**. Under each message is its state:

| State | Meaning |
| --- | --- |
| **Queued** | Handed over, not gone yet. |
| **Sent** | Left our side. |
| **Delivered** | The phone network confirmed it arrived. |
| **Failed** | It did not arrive. The reason is printed beside it. |
| **Received** | The homeowner sent it to you. |

### Replying

1. Open the lead.
2. Type into **Reply to this homeowner**.
3. Press **Send**.

Up to 1,600 characters. Your quiet hours apply to replies — a reply is not urgent business the way
an acknowledgment is. The box stays open during quiet hours and only refuses once you press
**Send**, so what you typed is lost and nothing is queued; see
[Quiet hours](#5-quiet-hours).

If the box is missing and you see **Sending is off** instead, the reason is printed right there;
see [the table above](#3-what-the-software-refuses-to-send-word-for-word).

### Photos the homeowner sends

They appear in the thread as **Attachment** links. Sending a photo *out* from the office is not
built — replies are text only.

### What can go wrong

- **A text from a number you don't know creates a whole new lead.** That is intended: nothing gets
  dropped. But an incoming text carries no address, so the new lead's property reads **Address
  unknown — captured from inbound text**. **There is no screen for correcting a property address
  yet** — the practical fix is to phone them, create a proper lead with the real address, and merge
  the two customer records.
- **The reply box is shut on a lead that came in by text.** Correct and deliberate — see the consent
  rules. Phone them, and if they agree to texts, use **Record consent**.
- **Long threads.** The page shows the most recent 200 messages.
- **A homeowner replies and nobody notices.** The assigned salesperson gets an email if email is
  switched on for your account. There is no in-app alert bell yet.
- **The thread goes quiet and the reply box has shut.** If **Sending is off** now reads **This
  contact has opted out of SMS**, the homeowner texted STOP. That text is deliberately not added to
  the thread, so the thread looks unchanged — see [STOP](#4-stop--and-it-is-permanent).

---

## Merging duplicate leads

The same homeowner phones you Monday and fills in your form on Wednesday. You now have two customer
records with one phone number between them.

The software never merges them for you. It shows you the pair and asks.

### How it flags them

When a lead is created, its phone number (or email, if there is no phone) is compared against your
existing records. A match tags the lead **Possible duplicate** on the board, and puts a line on your
**Today** page: **Check a possible duplicate: [name]**.

### Merging

1. Open the lead.
2. Find the red-edged block, **Possible duplicate customers**.
3. Check the name, phone and email shown for each candidate.
4. Press **Merge into [name]** on the one that is genuinely the same person.

The record you are looking at is the one that survives. The other is folded into it.

**This cannot be undone.** There is no unmerge. If you are not sure, leave it — two records cost you
nothing; a wrong merge is permanent.

### What moves

- Every property and every lead belonging to the folded-in record moves onto the surviving one.
- Message threads follow their leads automatically.
- Both addresses stay on the surviving customer as separate properties. Merging joins *people*, not
  addresses.
- The folded-in record stops appearing in your lists.
- The whole merge is written to the permanent record, including a full copy of what was folded in.

### What happens to texting permission

Two rules, both deliberately cautious:

1. **Opted out wins.** If either record was opted out, the survivor is opted out, and the phone
   number of whichever record was opted out goes onto your company's permanent opt-out list.
   **Only that number.** If the two records carried different phone numbers and only one of them
   had opted out, the other number is not added — so a brand-new lead arriving on that second
   number in future turns up with texting permission intact. If a homeowner has told you to stop,
   and you can see they have two numbers on file, ask them to text STOP from the second one too.
2. **The weaker consent wins.** If one record says `web_form` and the other says nothing, the
   survivor ends up with nothing. You are only now deciding these are the same person; the software
   will not let one record borrow the other's permission.

If that leaves you unable to text a customer you genuinely have permission to text, phone them, ask,
and use **Record consent**.

### What can go wrong

- **"Only the owner or a sales user assigned to one of these leads can merge them."** Ask an owner,
  or get the lead assigned to you.
- **"One of these customers has already been merged/removed."** Somebody beat you to it. Reload.
- **No duplicate block appears.** Nothing shares that phone number or email. Two records for the
  same person with different numbers will not be spotted — matching is on phone number, then email,
  and nothing else.

---

## Not built yet, in one place

Everything below is stated where it belongs above; this is the summary.

- No way to record an opt-out that a homeowner gave you by phone or email.
- No way to undo a merge.
- No way to correct a property address after it is created.
- Quiet hours are read in UTC and do not follow daylight saving.
- No notification bell — alerts reach you by email and on **Today**.
- No sending photos out from the message thread.
- No editing the lead form's questions or appearance.
- The lead form's Privacy Policy and Terms links open placeholder pages, not real policies.
- A homeowner's STOP text is acted on but never shown in the thread.
- Quiet-hours refusals are not queued for later — you resend by hand.
- No **Customers** page, and no menu link for one either. Work through **Leads** and
  **Properties**; every customer is reachable from one or the other.

---

**Next:** [Estimating](estimating.md) — turning a lead into a number. Or
[Getting started](getting-started.md) if your messaging settings are not filled in yet.
