# Your data

Everything you type into this software is yours. This page covers how to get it all back out,
how to bring your existing numbers in, and what happens to your information while it sits here.

Two of these are things you do on a screen. The third is a promise, and it is worth reading.

---

## Your export, any time you want it

You can pull a complete copy of your company's records out of this software whenever you feel
like it. There is no fee, no form to fill in, no phone call, and nobody at our end who has to
approve it. You do not have to say why you want it. If you are leaving, you can take everything
with you on your way out — there is no waiting period and nothing is held back.

That is not a feature we can quietly remove later. It is written into the rules the software is
built under, alongside the rules that stop us selling your pricing and that keep your records
walled off from every other company using the product.

Only an **Owner** can run an export. Salespeople cannot see the Settings section at all.

### How to do it

1. Click **Settings** in the menu (down the left on a computer, across the top on a phone).
2. Click **Export your data**.
3. Click **Request export**.
4. The line appears in **Export history** marked **Queued**, then **Building…**. Leave the page
   if you want — it keeps building.
5. When it is done the line reads **Ready** with a **Download** button beside it. The button also
   tells you the date the link stops working.
6. Click **Download**. You get one ZIP file.

If your email is set up on your account, you also get an email titled "Your data export is ready"
when the bundle finishes. There is no bell or alert list inside the software yet, so if you do not
use email, come back to **Settings → Export your data** and check the **Export history** list.

### The limits

- **One at a time.** Ask for a second export while one is still building and you get: "An export
  is already in progress for your company — wait for it to finish before requesting another."
- **Five a day.** Past five in twenty-four hours you get told to try again tomorrow. This is a
  guard against a stuck button, not a rationing scheme — one export contains everything, so five
  in a day is already more than anyone needs.
- **The download link lasts seven days.** After that the button stops working. The file itself is
  not deleted from your computer once you have downloaded it — only the link expires. If you miss
  the window, request a new export; it costs nothing.

### What can go wrong

**"Storage not wired up."** The place bundles are stored has not been configured for your
installation. There is no **Request export** button at all in this state. Tell whoever set up
your account.

**The line says Failed.** The reason is printed on the same line. The usual message is "The
export failed unexpectedly — try again." Requesting a second export is safe; nothing was
half-written, and the first attempt did not change any of your records.

**The Download button is gone.** The seven days ran out. Request a fresh one.

**The export is taking a long time.** See the honest limitation below.

### What this does behind the scenes

The software takes a single, consistent snapshot of your company's records — everything is read
at one moment in time, so an estimate written while the export is running either makes it in whole
or not at all. It never lands half-finished. The bundle is then put in storage and you are handed
a private link that only works for seven days and only for you.

Your request, the moment the bundle became ready, and the count of rows in every folder are all
written into your audit trail, the same as any other action in the software.

**One honest limitation.** The bundle is assembled in the computer's memory in one go rather than
written out piece by piece. For a normal roofing company this is invisible — a few seconds. For a
company with years of history and tens of thousands of text messages, the export takes noticeably
longer and puts real strain on the server while it runs. It still completes and it still contains
everything; it is just slower and heavier than it would be for a small shop. Building it in
streaming pieces is a known improvement that has not been made yet.

---

## What is in the bundle

Unzip it and you get one folder per kind of record. Each folder holds the same information twice:
a **.csv** file you can open in Excel, Google Sheets, or Numbers, and a **.json** file that
another software system can read directly.

| Folder | What is in it |
| --- | --- |
| `company` | Your company record — name, branding, contract terms, tax rate, deposit rules |
| `users` | Everyone on your account: name, email, phone, role |
| `customers` | Every customer, including the ones you imported |
| `properties` | Every address on file |
| `leads` | Every lead and its stage |
| `conversations` / `messages` | Every text thread and every individual message, in and out |
| `price_book_items` | Your materials, labor, equipment and disposal rates |
| `assemblies` / `assembly_items` | Your saved assemblies and the lines inside them |
| `measurement_reports` | Roof measurements, however they were entered |
| `estimates` / `estimate_lines` | Every estimate and every line on it, with its costs |
| `proposals` / `proposal_options` / `proposal_events` | Every proposal, its Good/Better/Best options, and every time one was viewed or opened |
| `contracts` / `signature_records` | Signed contracts and the signature trail behind them |
| `payments` | Every deposit and payment, with its status |
| `notifications` | Every notice the software raised for your staff |
| `audit_log` | Who did what, when, and what the value was before they changed it |
| `ai_events` | Every AI draft — what went in, what came out, how confident it was, and whether a person accepted, edited or rejected it |
| `sms_opt_out_registry` | Every phone number that has texted STOP |
| `import_batches` / `export_jobs` | The record of every import and export you have ever run |

Nothing is trimmed. Deleted customers, superseded proposals, rejected AI lines and old versions
are all in there. "Complete" means the whole history, not the tidy current view.

There is also a `media` folder containing a single file, `manifest.json`. This is a **list** of
every photo, signed contract document, measurement report document and company logo you have
stored — with the original filename you uploaded, so you can recognise them — but **it does not
contain the picture and PDF files themselves.** Getting the actual image and document files into
the bundle is a known gap that has not been built yet. If you need those files today, ask whoever
runs your installation and they can retrieve them for you.

### What is deliberately not in it

- **The picture and document files**, as above — only the list of them.
- **Your login password.** Sign-in is handled by a separate service and we never hold it.
- **Verification codes** sent during sign-in. They expire in minutes and mean nothing later.
- **Raw messages from Stripe, Twilio and the signing service.** These are plumbing records of
  what a third party sent us. Everything they resulted in — the payment, the text, the signature —
  is in the bundle in a form you can actually read.
- **Two internal tables.** One is a running tally of how often your staff accept AI drafts, which
  the software recalculates from the `ai_events` folder that *is* in the bundle. The other is a
  job-costing table that nothing writes to yet, because job costing is not built.
- **Anything belonging to another company.** Obviously — but it is enforced by the database
  itself, not by us remembering to filter.

---

## Bringing your price book in from a spreadsheet

You do not have to type your rates in one at a time. If you have them in a spreadsheet — and most
contractors do — you can bring them across in one go.

Two things happen before anything is written: the software guesses which of your columns is which,
and **you** confirm or correct that guess. Nothing lands in your price book until you have looked
at it and pressed the button.

### How to do it

1. Save your spreadsheet as a **CSV** file. In Excel that is File → Save As → CSV. Excel's own
   `.xlsx` files are not supported in this release — the software will tell you so and stop rather
   than guess. The file has to be under 10 MB, which is many thousands of rows.
2. Go to **Settings → Price book** and click **Import from CSV**.
3. Under **Upload**, click **Upload a price book CSV** and pick your file. It says **Uploading…**
   while it goes across.
4. The batch appears under **This batch** with the word `uploaded`, then `mapping` a moment later.
5. Now you match up columns. Six fields are listed:

   | Field | Required | What it wants |
   | --- | --- | --- |
   | **Name** | yes | What the item is called |
   | **Kind** | no | material, labor, equipment, disposal, or other |
   | **Unit** | yes | sq, sqft, lf, ea, hr, bundle, roll, or other |
   | **Unit cost ($)** | yes | What it costs you |
   | **Markup (%)** | no | Your default markup on this item |
   | **SKU** | no | Your item code or part number |

   Each one has a dropdown listing your spreadsheet's column headings. The software has already
   filled in its best guess — the note above the fields says either "We matched columns
   automatically" or "Claude suggested the mapping below", and either way ends with "review and
   adjust before continuing. Nothing is written until you confirm." Pick **— none —** for any
   field your spreadsheet does not have.
6. Click **Confirm mapping**. The batch moves to `review` and tells you how many rows are ready.
7. Decide what happens to items you already have, under **If a row matches an existing item (same
   name + unit)**: **Skip it (default)**, or **Update it in place**. Skip is safer; update is what
   you want when the spreadsheet is your new price list.
8. Click **Apply import**.
9. You get a stamped **Applied** and a plain count: how many items were added or updated, how many
   rows were skipped, out of how many total. Open **Row notes** to see every row that was skipped
   or flagged, by row number, with the reason. Click **View price book** to see the result.

Every past import stays listed under **Past imports** with its row count and how many were skipped,
so you can always go back and look.

### What can go wrong

**"This looks like an Excel (.xlsx) or other binary file, not CSV."** You saved the wrong format.
Re-save as CSV.

**"This file has no header row — nothing to map."** The first line of your file has to be column
headings, not data.

**A required field will not let you continue.** Name, Unit and Unit cost are mandatory. If your
spreadsheet genuinely does not have one of them, you cannot import it as-is — add the column and
re-save.

**Rows come back skipped.** Every skipped row is listed with its reason. The common ones:

- *unrecognized unit "SQUARE"* — the unit column has to end up as one of sq, sqft, lf, ea, hr,
  bundle, roll or other. The software understands some spellings (squares, square feet, SF, linear
  feet, each, hours, rolls, bundles) but it will not guess at anything else, because sq and sqft
  are not interchangeable and getting that wrong would silently wreck your pricing.
- *invalid unit cost "12,34"* — the cost has to look like a dollar amount: `35`, `$1,234.50`,
  `89.99`. Three decimal places are refused rather than rounded, and a comma used as a decimal
  point is refused rather than read as thousands.
- *duplicate of existing item "..." — skipped* — you chose **Skip it**. Re-run with **Update it in
  place** if you meant to overwrite.
- *missing name* — blank name column on that row.

**A markup does not import but the row does.** If the markup cell cannot be read, the item is
still saved with no markup and the row shows up in **Row notes** saying so. Fix it by hand later.

**The import fails partway through.** You are told how many rows made it in before the failure,
and those rows are really in your price book. Fix the file and import the rest.

### What this does behind the scenes

Rows are written in batches of 500 at a time, and each batch either lands completely or not at all
— you never end up with half a row. Every single item added or changed is written to your audit
trail with your name on it.

Imported items are marked as **your own numbers**, never as "industry baseline". That distinction
matters: an estimate line priced from an industry-baseline item blocks the proposal **even after a
human has inked that line** — inking says you checked the quantity, not that the price is yours —
while a line priced from your imported rates never blocks anything. Bringing your price book in is
what turns that gate off. The full rule is in
[Estimating](estimating.md#7-what-blocks-the-next-step).

That applies to starter rows your file *matches*, too, as long as you pick **Update it in place**
at the apply step: the row takes your cost and **loses its "industry baseline" mark**, the same way
editing its unit cost by hand on the price book page does. Under the default **Skip it**, nothing
on an existing row is touched — mark included. One thing that never clears the mark is a change to
the item's name or SKU alone: the gate is about the price, so type a cost.

---

## Bringing customers across from another system

The machinery for importing your customer list and past jobs from another system is built and
tested — same CSV, same column matching, same review step, and it will pick up name, secondary
name, email, phone, full address and notes. **There is no screen for it yet.** Today it has to be
run for you by whoever set up your account; you cannot start one yourself the way you can with the
price book. Adding the screen is a known gap.

Two things are worth knowing about it before you ask for one.

**Every imported contact starts with no texting permission.** It does not matter what a "consent"
or "opted in" column in your old system says. A permission recorded by different software, under
different wording, at some unknown time, is not something we can stand behind if a homeowner
complains — and the penalties for texting someone who did not agree land on you, not on the
software. So the software ignores that column entirely and marks every imported customer as having
given no permission. Somebody on your team has to ask each one and record it, or the customer has
to text you first. If a number is already on your STOP list, that stays honoured through the
import.

**Duplicates are pointed out, never silently merged.** If an imported customer looks like someone
you already have, the row still imports as its own record and the batch flags it: "possible
duplicate of existing customer ... — review on the customer/lead page". You decide whether they
are the same person. The software will not quietly weld two of your customers together.

---

## What we do and do not do with your information

Plainly, with nothing hidden in it:

**Your pipeline and your pricing are never sold or handed to anybody else.** Not to suppliers. Not
to insurance carriers. Not to shingle manufacturers. Not to a lead-buying service, a marketing
list, or a "market insights" report. What you charge, what things cost you, who your customers are,
what you have quoted and what you have won — none of it leaves your account for any commercial
purpose. This is one of the seven rules the software is built under, sitting in the same paragraph
as the free-export guarantee, and it is not something a sales conversation can be talked around.

**No other company can see your records.** This is not a setting somebody could leave switched off.
The database itself refuses to return another company's rows, on every table, on every query, all
the time.

**There is no benchmarking feature.** Nothing in the software compares your numbers to other
contractors' numbers, because nothing in the software is allowed to look at more than one
company's data at a time. If that ever gets built it will be something you opt into deliberately.

**Your own numbers stay in your own account.** Every AI draft records whether your estimator
accepted, edited or rejected each line. That record is yours — it is in your export, in the
`ai_events` folder — and it is not pooled with anyone else's. Be clear about what it is and is not:
it is a record of what your team decided, and it feeds the weekly acceptance score. **It does not
train anything.** No amount of accepting or correcting makes a future draft come back closer to how
you price work; the drafting reads your price book, your assemblies and the measurement, and
nothing else.

**Everything that touches money or a legal document is written down.** Who did it, what changed,
when, and what the value was before. That trail cannot be edited from inside the software, and it
comes out in your export in the `audit_log` folder.

**What people at our end can reach.** The people who run and maintain your installation have
administrative access to the servers your data sits on, the same as with any hosted software. What
they are not allowed to do is take your pricing or your pipeline and give, sell or show it to
anybody in your industry. That is the commitment above, and it is the one that actually matters.

---

## Where to go next

- [Getting started](getting-started.md) — first login and the settings that gate everything
- [AI and trust](ai-and-trust.md) — what is recorded about AI drafts and why
- [Leads and texting](leads-and-texting.md) — the texting permission rules in full
