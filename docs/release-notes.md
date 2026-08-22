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
