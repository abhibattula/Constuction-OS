---
name: Construction OS
description: A carbon-copy counter ticket for estimate-to-cash — AI drafts in pencil, only a human makes it ink.
colors:
  ground: "#fbfaf7"
  ground-sunk: "#f2efe6"
  ground-raised: "#ffffff"
  ink: "#23211c"
  ink-soft: "#4a4740"
  pencil: "#6e6a61"
  rule: "#c9c3b4"
  edge: "#8b8375"
  stamp: "#c8372d"
  stamp-text: "#a82a21"
  stamp-ink: "#fbfaf7"
  stamp-wash: "#fbe9e7"
  canary: "#f2d678"
  canary-wash: "#fdf4d8"
  pink: "#efc3bd"
  pink-wash: "#fbeae7"
  band-ink: "#23211c"
  band-stamp: "#9c261e"
typography:
  display:
    fontFamily: "Big Shoulders Display, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.875rem"
    fontWeight: 700
    lineHeight: 0.95
    letterSpacing: "0.02em"
  label:
    fontFamily: "Big Shoulders Display, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "0.11em"
  stamp:
    fontFamily: "Big Shoulders Display, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.16em"
  body:
    fontFamily: "Libre Franklin, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  data:
    fontFamily: "Courier Prime, ui-monospace, SFMono-Regular, monospace"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "-0.01em"
    fontFeature: "tnum 1, lnum 1"
rounded:
  default: "0px"
spacing:
  hairline: "1px"
  tight: "0.25rem"
  cell: "0.5rem"
  block: "1rem"
  stack: "1.5rem"
  rule-pitch-guided: "2.75rem"
  rule-pitch-ledger: "2rem"
  tap: "2.75rem"
components:
  button-stamp:
    backgroundColor: "{colors.stamp}"
    textColor: "{colors.stamp-ink}"
    typography: "{typography.display}"
    rounded: "{rounded.default}"
    padding: "0.5rem 1.1rem"
    height: "2.75rem"
  button-stamp-hover:
    backgroundColor: "{colors.stamp-text}"
    textColor: "{colors.stamp-ink}"
  button-stamp-disabled:
    backgroundColor: "transparent"
    textColor: "{colors.pencil}"
  button-ink:
    backgroundColor: "{colors.ground-raised}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.default}"
    padding: "0.35rem 0.75rem"
    height: "2.25rem"
  button-ink-hover:
    backgroundColor: "{colors.ground-sunk}"
    textColor: "{colors.ink}"
  button-void:
    backgroundColor: "transparent"
    textColor: "{colors.stamp-text}"
    typography: "{typography.label}"
    padding: "0.1rem 0"
    height: "2.25rem"
  field:
    backgroundColor: "{colors.ground-raised}"
    textColor: "{colors.ink}"
    typography: "{typography.data}"
    rounded: "{rounded.default}"
    padding: "0.4rem 0.5rem"
    height: "2.25rem"
  field-invalid:
    backgroundColor: "{colors.stamp-wash}"
    textColor: "{colors.ink}"
  field-disabled:
    backgroundColor: "{colors.ground-sunk}"
    textColor: "{colors.pencil}"
  chip:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.stamp}"
    rounded: "{rounded.default}"
    padding: "0.25rem 0.4rem 0.18rem"
  chip-canary:
    backgroundColor: "{colors.canary}"
    textColor: "{colors.band-ink}"
  chip-pink:
    backgroundColor: "{colors.pink}"
    textColor: "{colors.band-ink}"
  stamp-mark:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.stamp}"
    rounded: "{rounded.default}"
    padding: "0.3rem 0.5rem 0.22rem"
  ticket-block:
    backgroundColor: "{colors.ground-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.default}"
    padding: "{spacing.block}"
  ticket-block-canary:
    backgroundColor: "{colors.canary-wash}"
    textColor: "{colors.ink}"
  ticket-block-pink:
    backgroundColor: "{colors.pink-wash}"
    textColor: "{colors.ink}"
  tape:
    backgroundColor: "{colors.ground-sunk}"
    textColor: "{colors.ink}"
    rounded: "{rounded.default}"
    padding: "0.5rem 0.75rem"
    width: "16rem"
---

# Design System: Construction OS

## Overview

**Creative North Star: "The Counter Ticket"**

Every money document in this product is one carbon-copy triplicate. The same ruled artifact appears in white, canary and pink copy logic; AI drafts it in pencil and only a human makes it ink. Confidence, source, review state and audience are carried by paper grammar the roofing trade already believes, not by a legend a user has to learn. The world explicitly refuses the category's blue-grey CRM: no KPI tiles, no rounded status pills, no dashboard chrome. The unit of the whole product is the ruled line — a record at the left, its state in the margin, its action or its amount hard against the right.

The translation is honest flat print, not costume. Sheets are square-cut (`0px` radius everywhere), rules are true hairlines, stamps are boxed condensed caps struck a couple of degrees off-square, and the tear line between copies is a real perforation of dotted holes. What the build refuses is as load-bearing as what it draws: there is no faked paper grain, no CSS emboss, no imitation ink bleed, no drop shadow anywhere. Depth is carried by three ground tones and one hairline, exactly as a printed form carries it. The standing discipline this world was chosen under is that the moment it starts simulating the *texture* of paper rather than the *logic* of paper, it becomes a skin instead of a system.

Light is the committed default because of the scene: an owner at a desk or a truck laptop in daylight, and a homeowner on a phone, often outdoors. Dark is the same ticket under a work light — the carbon sheet rather than the top copy — and it is held to the same AA floor. Both modes are machine-verified: `src/app/_ui/contrast.test.ts` parses the shipped `globals.css` and runs 108 assertions — 96 measured pairings across the two modes, plus twelve guards: that the copy bands and their inks never theme-swap, that no theme-swapping ink is legible on either band, that every wash token in the stylesheet is a sheet the matrix measures, that the three token sets the matrix is derived from are non-empty and name real tokens, and that the dark block genuinely overrides rather than silently inheriting — so changing a hex is what makes the suite go red. The pairings are a cross product of three named token sets rather than a list: every ink on every sheet, and every control-boundary token on every sheet. Deriving it rather than listing it is what found the last defect — `--edge` at 2.81:1 against `--canary-wash` in dark, the border of every field and button inside a canary block, unmeasured because nobody had thought to write that row down. The listed version measured six of the twelve text-on-wash pairings and none of the nine boundary-on-wash pairings.

**Key Characteristics:**
- Six functional colors, each with a job; none decorative.
- Square-cut everything: `0px` radius, hairline borders, zero shadows.
- Three voices: condensed trade gothic mastheads, printed-form body, typewriter values.
- The ruled line, not the card or the tile, is the atomic unit.
- Density is rule pitch (`2.75rem` guided / `2rem` ledger), not a separate mode.
- Pencil vs. ink is the product's central distinction and is never color alone.

## Colors

A warm, printed palette of two marking colors and four paper colors, in which every hue is a claim about who owns the sheet and whether a human has committed to it. Two further tokens — the **band inks** — carry no job of their own; they are fixed cuts of ink and stamp red for the one place in the system where a color is not allowed to change with the theme. They are recorded below because they shipped, not because the palette grew a job.

### Primary
- **Stamp Red** (`{colors.stamp}` fill / `{colors.stamp-text}` for text): the one unmissable action, a thing that needs attention, or a blocked money path. It fills the single primary button per surface, the invalid-field border, the void/decline mark, and the caret and `accent-color` of every native control. The text variant is a darker cut used whenever red carries a word instead of a fill, so it stays AA on stock and on wash. `{colors.stamp-ink}` is the only color permitted on a stamp fill; `{colors.stamp-wash}` is its faint backing sheet. `{colors.stamp-text}` is **not** cleared for a canary or pink band — it measures 4.38:1 on pink — which is what `{colors.band-stamp}` exists for.

### Secondary
- **Canary Copy** (`{colors.canary}`, wash `{colors.canary-wash}`): means *the customer can see this*. It fills the label strip of any block the homeowner has been sent or is looking at — the share letterhead, option blocks, the sent-proposal region — and the wash backs those bodies. It is also the text-selection highlight, which is the one place it is used purely as the house yellow.

### Tertiary
- **Pink Copy** (`{colors.pink}`, wash `{colors.pink-wash}`): means *this is the record*. Activity trails, audit history, exports and archives. Pink never marks something actionable; it marks something already filed.

### Neutral
- **Ticket Stock** (`{colors.ground}`): the paper every surface is printed on — warm white, not cream. It is the page ground and the light-mode browser theme color.
- **Sunk Stock** (`{colors.ground-sunk}`): the shaded band on a printed form. Block label strips, the nav rail, the counter tape body, disabled fields, scrollbar tracks.
- **Raised Stock** (`{colors.ground-raised}`): the top copy lifted off the stack. The interior of a ticket block and of every input.
- **Carbon Black** (`{colors.ink}`): verified values, headings, body text, the masthead's double rule.
- **Soft Carbon** (`{colors.ink-soft}`): secondary body, ledes, term labels, typed reference meta. Still AA on stock.
- **Pencil Graphite** (`{colors.pencil}`): drafted, unverified, or not yet filled in. Placeholders, AI-authored values, unconfigured settings, struck void lines.
- **Printed Rule** (`{colors.rule}`): the hairline a row registers to, and the repeating gradient of an empty ruled region.
- **Control Edge** (`{colors.edge}`): the boundary of a ticket, a field, a button. Kept distinct from the rule specifically so control boundaries clear WCAG 1.4.11's 3:1 — one token doing both jobs is the defect this palette was rebuilt to prevent.

### Band Inks

Canary and pink are **paper**, and paper does not change under a work light: `--canary` and `--pink` are byte-identical in the light and dark blocks of `globals.css`, on purpose. Every other color in this system swaps between the two blocks. That is the whole reason these two tokens exist — an ink that re-resolves with the theme, printed on a band that does not, has no defined contrast at all, and the arithmetic goes bad fast rather than gently. Carbon Black on canary is 11.23:1 in light; the dark cut of the same token on the same unchanged canary is **1.25:1**, and that shipped, on the PAID stamp of the homeowner's deposit-confirmation page. The share letterhead's state stamp rendered at 2.04:1 and the lead page's cross-reference at 1.38:1 the same way.

- **Band Ink** (`{colors.band-ink}`): the ink printed on a canary or pink fill. Byte-identical to Carbon Black, and deliberately a separate token so it can be pinned — 11.23:1 on canary, 10.12:1 on pink, in **both** modes because it never re-resolves. It carries block label strips, canary/pink chips, band headings, and neutral stamps struck on a band.
- **Band Stamp** (`{colors.band-stamp}`): red on a band. The only genuinely new value in this palette — `{colors.stamp-text}` (`#a82a21`) measures 4.38:1 on pink and fails, so the band cut is a shade darker at 5.41:1 on canary and 4.88:1 on pink. It carries a red stamp struck on a band and the underline of `.t-link-band`, the band's own cross-reference.

Neither token appears in the dark block, and that absence is asserted by name: `contrast.test.ts` fails if a copy band or either band ink is ever overridden there, because the band pairings are measured once and only cover both modes as long as that holds. Eight further assertions state in numbers why no swapping ink may be printed on a band at all — every one of `ink`, `ink-soft`, `pencil` and `stamp-text` is under 4.5:1 on both papers in dark, by a wide margin.

### Named Rules
**The Six Jobs Rule.** Each color has a job and none is decorative. Canary means the customer can see this. Pink means this is the record. Stamp red means primary action, needs attention, or blocked. Pencil means drafted, unverified, or not filled in yet. Ink means verified. Ground is the paper. Introducing a seventh color, or using one of the six for its prettiness, breaks the product's entire state language. The band inks are not a seventh job and are not an exception to this: they are ink and stamp red said again in a form that survives a surface which does not theme-swap, and they mean exactly what their parents mean.

**The Paper Does Not Theme-Swap Rule.** Canary and pink are paper: identical in both modes, because a canary sheet is canary under a work light too. Anything printed on one is therefore pinned as well — `{colors.band-ink}` and `{colors.band-stamp}`, never `{colors.ink}`, `{colors.ink-soft}`, `{colors.pencil}` or `{colors.stamp-text}`. This is not a preference and it is not caught by eye: the failure is invisible in the default light mode and only appears under the dark palette, which is how a 1.25:1 stamp reached the homeowner's deposit page with a green suite behind it. The washes (`{colors.canary-wash}`, `{colors.pink-wash}`) are the opposite case — they *do* swap, so they take ordinary `{colors.ink}` and a band ink on a wash would be the same mistake pointing the other way.

**The Pencil Is Never Color Alone Rule.** A drafted value carries all three marks: graphite color, a 1px dotted underline (`.pencil-mark`), and the state written in words beside it. An unfilled blank carries graphite plus a dashed bottom rule (`.unfilled`) plus a written "not measured" / "not sent". Colorblind, printed, or greyscale, the pencil/ink distinction must still read.

**The Contrast Floor Rule.** Every rendered pairing clears 4.5:1 for text and text on a filled control, and 3:1 for control boundaries, in *both* modes. This is not a guideline: `src/app/_ui/contrast.test.ts` parses the shipped stylesheet and asserts it. Change a hex and the test is what tells you.

## Typography

**Display Font:** Big Shoulders Display (variable 400–800, with `ui-sans-serif`, `system-ui`, `sans-serif`)
**Body Font:** Libre Franklin (variable 400–700, with `ui-sans-serif`, `system-ui`, `sans-serif`)
**Label/Mono Font:** Courier Prime (400/700, with `ui-monospace`, `SFMono-Regular`, `monospace`)

**Character:** Condensed American trade gothic for anything printed *onto* the form, a printed-form workhorse for anything a person reads in sentences, and a typewriter for every value typed *into* a blank. The pairing is a supply-house counter ticket read out loud: headline shouted in caps, terms set plainly, figures struck by machine. All three faces are self-hosted latin woff2 (~103 KB total, `display: swap`), so the build never reaches the network and no font host sees a homeowner request their own proposal.

### Hierarchy
- **Display** (700, `1.875rem` rising to `2.25rem` at `sm`, line-height `0.95`, `0.02em`, uppercase): page mastheads and the app wordmark. One per surface.
- **Stamp** (700, `0.8125rem` / `1.375rem` large, line-height 1, `0.16em`–`0.2em`, uppercase, boxed): committed state only.
- **Label** (600, `0.875rem`, line-height 1.2, `0.11em`, uppercase): the caps printed above a ruled blank, block label strips, term names in an entry row, nav items.
- **Body** (400, `0.875rem`): sentences, ledes, hints. Ledes cap at `68ch`.
- **Data** (400, `0.875rem`, `-0.01em`, tabular lining figures): money, quantities, dates, ids, revisions, ticket numbers, meta lines. Tabular figures are also switched on globally at `body`, so numbers align in every grid whether or not `.t-data` is applied.

### Named Rules
**The Typed-Into-The-Blank Rule.** If a value came off the system — an amount, a count, a date, an id, a ticket number — it is set in Courier. If it is a sentence a person reads, it is Libre Franklin. If it is printed onto the form rather than into it, it is Big Shoulders in caps. A number in the body face means someone reached for the wrong voice.

**The One Masthead Rule.** Exactly one display-scale line per surface, in the masthead strip above the double rule. Section heads step down to Label; they never compete with the masthead.

**The Heading Order Rule.** Every heading in this system is set in Label, so its level is invisible on the screen and carries no weight at all except for somebody navigating by heading. That is exactly why it goes wrong: `Masthead` is the surface's `h1`, a `TicketBlock` or `TicketFrame` label strip is an `h2` (`h3` with `headingLevel={3}`), a `Tape` opens at `h2`, and a component drawn inside a block starts at `h3` and steps down from there. A file may not skip a level and may not open deeper than `h3` — `src/app/_ui/a11y.test.ts` parses the JSX and says so, because two of these had already shipped: a panel that opened at `h4` under an `h2`, and four scope collections drawn as `h3` beside their own siblings so a heading list filed them under whichever block happened to precede them. A `Notice` heading is deliberately a `<p>`: a notice is an aside, not a section.

## Layout

The office shell is a two-column ticket: a fixed `15rem` (`md:w-60`) sunk-stock rail on the left carrying the wordmark, role and date over a double-ruled head, with the main sheet filling the rest at `1rem` padding rising to `1.5rem` at `sm`. Below `md` the rail collapses to a horizontal scrolling nav strip across the top. There is no max-width container: a ticket is as wide as the stock, and the ledger tables scroll horizontally inside their own frame rather than shrinking the type.

The briefing's first viewport is a `minmax(0,1fr) 16rem` grid at `lg` — the ruled attention list beside the counter-tape rail — collapsing to a single column below. Blocks stack at `1.5rem`; interiors pad at `1rem`; ruled rows pad at `0.5rem`–`0.625rem` vertical. Vertical rhythm is not a spacing scale at all but a **rule pitch**: `--rule-pitch` sets the minimum height of every ruled row and the period of every blank-line gradient.

The share surface is mobile-first and single-column, with `2.75rem` minimum tap targets (`.t-tap`) on every homeowner control.

**44px, and why it is not 48.** Constitution IV requires "minimum 48px touch targets" — of **field surfaces**, which is the subject of that sentence and of everything else in it (gloves, sunlight, camera and voice as primary inputs, Spanish, a visible offline indicator). This slice ships no field surface; the field PWA is Phase 2. For a homeowner's phone and the office UI, 44px is the governing standard — WCAG 2.5.5 Level AAA and Apple's HIG both — and `.t-tap` is set to it deliberately. **`.t-tap` must not be inherited by a field surface as-is.** The field slice raises it to `3rem`, or adds a `.t-tap-field` sibling; it is a hard gate on that slice (`docs/ops/launch-gates.md` 3.7).

### Named Rules
**The Density Is Rule Pitch Rule.** There is one grammar at two line-heights, never two modes. `[data-density="ledger"]` retunes `--rule-pitch` from `2.75rem` to `2rem` and tightens `.t-field` with it (`1.85rem` min-height, `0.8125rem` type) so an estimator scanning forty lines gets forty lines. It is applied to the list and table regions where pros live — the estimate ledger, price book, pipeline, proposal lines — and never to guided or homeowner-facing surfaces. Nothing else changes: same colors, same components, same borders.

**The Blanks Are The Affordance Rule.** An empty region renders as ruled blank lines (`.ruled-blank`), not as a bordered grey box with centered helper text. A counter ticket does not stop where the last entry stops; the remaining rules are what say more lands here.

## Elevation & Depth

**This system has no shadows at all.** There is no `box-shadow` anywhere in the stylesheet and none should be added. Depth is entirely tonal and linear, the way a stack of carbon paper carries it: three ground tones (`ground-sunk` for a shaded band, `ground` for the page, `ground-raised` for the top copy) plus exactly two line weights (a `1px` hairline for rules and control edges, a `3px double` rule under a masthead or above a total). A block reads as lifted because it is raised stock inside a hairline edge on sunk-adjacent ground — not because anything floats.

### Named Rules
**The Flat Print Rule.** No drop shadows, no glows, no gradients used as lighting, no faked paper grain, no CSS emboss, no imitation ink bleed. The only gradients in the system are structural: the repeating hairline of a ruled blank, the dotted holes of a perforation, the serrated foot of the counter tape, and the moving highlight of the printing indicator. If a surface feels flat, the answer is a rule, a ground step, or a stamp — never texture.

## Shapes

Square-cut, without exception: `--radius: 0px`, and every button, field, chip, stamp and block inherits it. A counter ticket is guillotined, not rounded. Borders are the entire form language — hairline `1px` for rules and control edges, `2px` for a stamp box and an invalid field, `3px double` for a masthead's underline and a tape's total line, and `1px dashed` for anything pencil (an unfilled blank, a disabled control, an empty region).

Three cut edges are signatures. The **perforation** (`.perforated-top` / `.perforated-bottom`) is a 3px band of dotted holes on a 9px period. The **counter tape** is torn off a roll rather than cut square, so its foot is serrated with an 8px zigzag that also says the tape keeps running past the figures on it. The **registration marks** on the measurement plate are four `12px` corner crops in ink, which is what "clipped onto the sheet" means here.

### Named Rules
**The Perforation Means Audience Rule.** A tear line is drawn only where a region genuinely belongs to a different audience than the one above it — the homeowner's option blocks below the contractor's letterhead, for instance. It is never a decorative divider between two sections of the same sheet. In this build it appears on exactly one surface, and that restraint is the rule.

## Components

Controls are drawn in the form's own vocabulary: a button is a stamped or inked box, an input is a ruled blank, a state tag is something written in the margin. Nothing is a generic UI widget wearing paper colors.

### Buttons
- **Shape:** square-cut (`0px`), no radius under any circumstances.
- **Stamp (primary):** stamp-red fill with stock-colored caps, `2px` matching border, `2.75rem` minimum height, `0.5rem 1.1rem` padding, `1.0625rem` display caps at `0.09em`. **One per surface** — it is the single unmissable action.
- **Ink (default):** raised stock, carbon caps, hairline edge border, `2.25rem` minimum height, `0.9375rem` caps at `0.08em`.
- **Hover:** stamp deepens to the darker red cut; ink darkens its ground to sunk stock and its border to full carbon. No lift, no shadow, no scale.
- **Focus:** a global `2px` stamp-red outline at `2px` offset on `:focus-visible` — the same ring on every focusable element in the product.
- **Disabled:** never a grey fill. The button empties out to transparent with graphite text and a **dashed** border — it is visibly an un-filled blank rather than a dead control.
- **Void (destructive):** not a button shape at all. Red-pen caps on a `1px` underline, matched to `2.25rem` height so a struck-line action shares a baseline with the ink action beside it; hover flushes stamp-wash behind it.

### Chips
- **Style:** a written-in state tag in the margin — `0.8125rem` display caps at `0.1em`, hairline border in `currentColor`, no fill by default, never wrapped.
- **State:** ink for a plain fact, stamp-red text for a problem, graphite with a **dashed** border for something drafted, and canary or pink *filled* when the tag itself is declaring copy ownership. A filled chip's own text is `{colors.band-ink}`, not `{colors.ink}`, for the reason under Band Inks. The word is always the label; the color only reinforces it.

### Cards / Containers
The **ticket block** is the system's card: a square-cut sheet with an optional printed label strip whose fill is the block's copy identity — sunk stock for the contractor's own working copy, canary for anything the homeowner sees, pink for the record, stamp-red for something stopping the money path, dashed graphite for something not configured yet. The body takes the matching wash and a hairline edge, with `1rem` internal padding (or none, in the frame variant, when the child is a ruled list or a table). Shadow strategy: none, per the Flat Print Rule.

### Inputs / Fields
- **Style:** a ruled blank you type into — Courier at `0.875rem`, raised-stock ground, hairline edge border, square corners, `0.4rem 0.5rem` padding, `2.25rem` minimum height, full width. Placeholders are graphite.
- **Label:** condensed caps printed *above* the line, the way a form names the space you write in. Hints render outside the `<label>` so they never contaminate the accessible name.
- **Focus:** the global stamp-red outline. **Hover:** border steps to soft carbon.
- **Invalid:** `2px` stamp-red border on a stamp-wash ground, driven by `aria-invalid` — the state that fails validation is the same state a screen reader is told about.
- **Disabled:** sunk-stock ground, graphite text, not-allowed cursor.

### Navigation
The rail is a column (a horizontally scrolling strip on mobile) of label-cased caps with `2.75rem` tap targets and a transparent hairline border at rest, so the active item can take its border without shifting anything. It sits on sunk stock under the double-ruled wordmark block. A skip link is the first focusable element on every office page and renders as a stamp button when focused.

### Icons
One stroke system product-wide: a 24-unit grid, `1.75` stroke, **butt caps and miter joins** — the square-cornered geometry of a printed form, not the rounded strokes of a generic icon set. Every icon is `aria-hidden` by construction and always sits beside the words that carry the meaning. No unicode glyphs, no emoji, no icon fonts.

### The Stamp
A rubber stamp: boxed condensed caps, `2px` border in `currentColor`, struck `-2.5°` off-square, at `0.8125rem` (`0.16em`) or `1.375rem` (`0.2em`, `3px` border) for a terminal verdict. **Reserved** for state a human — or a settled system fact — has committed: APPROVED, SENT, SIGNED, PAID, VOID, EXPIRED, REVIEWED. Anything still in flight is a written chip, not a stamp. Ink for a settled neutral fact, red for a settled bad one, graphite for a draft state. Struck onto a canary or pink fill it takes the band inks instead — `{colors.band-ink}` for the neutral cut, `{colors.band-stamp}` for the red one — which the `Stamp` primitive carries as a required `onBand` prop rather than leaving to the caller's judgment.

### The Counter Tape
A `16rem` rail of running figures on sunk stock with a hairline left border and a serrated torn foot. Rows are small term/figure pairs; muted rows drop to soft carbon; the total sits above a `3px double` carbon rule and is set at `1.125rem` bold Courier. A large stamp may hang at its foot. This is the product's answer to a KPI tile row and replaces it entirely.

### The Measurement Plate
The property photo clipped onto the sheet under four ink registration marks, with every quantity the estimate is priced from typed onto its own ruled line beside it, Courier hard against the right margin. Missing values render as `.unfilled` — graphite on a dashed rule with the words "not measured". It deliberately draws **no lines over the roof**: the product stores lengths, not geometry, and an outline traced over a homeowner's real roof would be invented measurement data on the surface a price is derived from.

### Motion
Two animations, both structural. `.feeds-in` runs a ruled line in from `0.5rem` below over `420ms` on `cubic-bezier(0.16, 1, 0.3, 1)`, staggered `55ms` per `--feed-index` — the sheet feeding out of the printer as values land. `.advancing` sweeps a canary highlight across a region for `1400ms` on loop, the printer's live head while a draft is still coming off the roll. Both are transform/opacity only so they stay on the compositor, and both use `both` fill so the global `prefers-reduced-motion` guard leaves every line settled with its state intact rather than blank.

## Do's and Don'ts

### Do:
- **Do** give every color its job: canary = the customer can see this, pink = this is the record, stamp red = act/attention/blocked, pencil = drafted or unfilled, ink = verified.
- **Do** render pencil as graphite *plus* a dotted or dashed stroke *plus* the state written in words. Never color alone.
- **Do** reserve stamps for committed state (APPROVED, SENT, SIGNED, PAID, VOID, EXPIRED, REVIEWED); use a written chip for anything still in flight.
- **Do** draw a perforation only where the region below genuinely belongs to a different audience than the region above.
- **Do** change density by changing `--rule-pitch` (`2.75rem` guided, `2rem` ledger) and nothing else — one grammar at two line-heights.
- **Do** set every system-derived value in Courier with tabular figures, and every printed-on label in condensed display caps.
- **Do** keep exactly one stamp-red primary action per surface.
- **Do** run the contrast test after touching any hex; it parses the shipped stylesheet and runs 108 assertions across both modes.
- **Do** print `{colors.band-ink}` or `{colors.band-stamp}` — and nothing else — on a canary or pink *fill*. The bands are paper and do not theme-swap, so their ink must not either.
- **Do** render empty states as ruled blank lines with a plain sentence on them.
- **Do** keep icons on the 24-grid at 1.75 stroke with butt caps and miter joins, always `aria-hidden`, always beside words.

### Don't:
- **Don't** add rounded corners. `--radius` is `0px` and the world is guillotine-cut.
- **Don't** add a shadow, glow, or lighting gradient. There are none in the build; depth is three ground tones and two line weights.
- **Don't** answer a flat-looking surface with faked paper grain, CSS emboss, or imitation ink bleed. Reach for a rule, a ground step, or a stamp.
- **Don't** introduce KPI tiles or rounded status pills. The ruled line and the counter tape are this product's replacements for both.
- **Don't** introduce a seventh color, or use one of the six decoratively.
- **Don't** set a color on a child of a canary or pink band through a token that theme-swaps. It looks correct in light and disappears in dark; the band inks exist for exactly this.
- **Don't** stamp a state that is still in flight, or stamp something purely for emphasis.
- **Don't** use a perforation as a generic section divider.
- **Don't** grey out a disabled control with a fill; empty it to a dashed graphite outline.
- **Don't** put a system-derived number in the body face, or a sentence in Courier.
- **Don't** use a unicode glyph or emoji as an icon, and never let an icon carry meaning without an adjacent word.
- **Don't** ship a second display-scale line on a surface that already has a masthead.

---

## Provenance and standing gaps

Recorded here because they cannot be inferred later and must not be mistaken for finished work.

**No comp round and no approval point occurred.** The assigned direction — The Counter Ticket, candidate 3 of 7, seed key `0a74987a` — is a derived grounded candidate rather than a catalog world, so it ships no QUALITY BAR board and no hero; only the three unchosen challengers had them. No image generation was available in this environment, so `visualize.md`'s three-option comp approval could not run and **there was no approval point at all**. The card's written first-viewport descriptions were the comp.

**The screenshots came from a render harness that has since been deleted and was never committed.** The environment has no Postgres and no Docker, so the app cannot boot with data — every office and share route redirects or 404s. The harness rendered the real `src/app/_ui` primitives against the real production stylesheet and the real self-hosted fonts, served over HTTP so `/_next/static` resolved, with each page's composition mirrored and synthetic data authored at full fidelity. Primitives, tokens, type and CSS were genuinely verified; page-level composition in those images was a faithful mirror rather than the executed page. **A real screenshot pass against a seeded database is still owed before this world is called visually verified.** All demonstration content (sample addresses, tier names, prices) lived only in that harness; nothing synthetic ships in the repo.

**Replacement list — founder actions, not hidden defects:**
- **The homeowner's job photo strip is not built.** The share surface has no session and no `propertyId`; `ProposalDocument` (`src/modules/proposal/render.ts`) carries no photos, and that exact shape is what `contract.pending_document_hash` hashes (`src/modules/contract/sign.ts`). Adding a field would change the hash of every pending contract, so this needs a deliberate domain decision about carrying photo keys without disturbing the signature-binding hash.
- **No contractor license number on the share letterhead.** The `company` schema has no license column; it needs a migration plus a settings field. A marked placeholder was rejected as worse than omission on a live homeowner-facing legal document.
- **The measurement plate deliberately draws no lines over the roof.** If facet geometry ever lands in `measurement_report.facets`, that is where the drawn overlay belongs.
- **Two SMS-consent link targets are documented placeholders** (`/privacy-policy` and `/terms` on the hosted lead form) — pre-existing, tracked in `docs/ops/10dlc.md`. Both routes now exist and are drawn in the world (pencil notice on ticket stock, the world's own rendering of a blank still waiting on somebody), so neither link 404s; the policies themselves are still a founder action.
- **~~`/customers` is in the office nav and the route does not exist~~** — resolved in `542ac23`. The nav entry was removed rather than the route built; every entry in `NAV_ITEMS` is now a shipped route. There is still no customers surface, which is a product decision (`docs/known-limitations.md` 7.13), not a styling one.
- **`next/font/local` did not emit font preload links** in this build; with `display: swap`, same-origin delivery and 103 KB total this costs one round trip after CSS parse rather than a blocked paint.
- **Naming is still open.** `PRODUCT.md` records "Construction OS" as a placeholder; this pass deliberately did not rename the product, and the ticket/counter vernacular this world establishes is the obvious source for that round.

**The standing discipline** carried forward from the direction card's honest risk: this world works because it translates the *logic* of carbon-copy paper, not its surface. The failure mode is costume — the moment texture, grain, or nostalgia is added to make a screen feel more "ticket-like", the system has stopped being a state language and become a theme.
