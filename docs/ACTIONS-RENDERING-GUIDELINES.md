# Actions rendering guidelines — the language of "what needs you today"

The house rules for how a `BoardActionItem` (`artifacts/web/src/features/actions/types.ts`)
reads, whichever board produced it and whichever provider translated it. Companion to
[`BOARD-DESIGN-GUIDELINES.md`](./BOARD-DESIGN-GUIDELINES.md) (how a board *reads*) and
[`PULSE-GUIDELINES.md`](./PULSE-GUIDELINES.md) (how a pulse card *reads*) — this one is the
third leg: how one flagged item, collapsed or expanded, states its case.

> **Why this exists.** `BoardActionItem` is already one structural shape for every board
> (severity, impact, title/body/action, optional contextLine/why/drivers —
> `HANDOFF-actions-across-boards.md` §2.1). What was never decided is the *voice* — three
> providers wrote three providers' worth of prose, each reasonable alone, subtly different
> side by side. Per the founder direction logged in that handoff's §16 (2026-09-04): finalizing
> this is Phase 1 work, done **before** Phase 2 (RCA) has to fill the same panel under
> deadline. This doc is that finalized language — the template Phase 2 plugs into.

Read this before writing or editing an item's copy. If a rule here is wrong for your item,
break it and say why in the code comment; do not break it silently.

---

## 0. Plain-language voice (founder, 24-Nov-2026) — read this first

**This section overrides §3–§7, §11 and §12 wherever they disagree.** The sections below still
hold for structure (fields, formatters, the honesty rules of §1 and §5.2). What changed is the
*voice*: the founder could not follow the cards ("Velocity is −54.6%… still inside its forecast
band… before it becomes a band-breaker"). Every card, every investigation sentence and every
AI-written summary on "Actions across boards", on a board's "What needs you today" tile and in
the actions pulse now follows the rules here. The same rules go into every prompt that writes
card or summary text (`holistic-scan.ts`, `board-summary.ts`): §0.6 is the block to paste.

### 0.1 Who reads this

A store owner, on a phone, between other work. They are smart but have no context: they have
not seen the board, the model, or yesterday's card. Each card must make sense alone.

### 0.2 The card shape — four lines, in this order

| Line | Field | It says | Example (Batman, 23-Nov-2026) |
|---|---|---|---|
| 1. What happened | `title` | The thing, then what happened to it, in everyday words. No method words. | **Batman #4380 is selling less than half what it did** |
| 2. The numbers | `body`, first sentence | Now, then before. One time window, named in days or weeks, the same window everywhere on the card. | ₹31.1k in the last 30 days, down from ₹68.4k the 30 days before. |
| 3. What it means | `body`, second sentence | The likely reading, at the confidence the evidence has (§0.4). Say when Munim could not tell. | The same product also sells as Batman #8668, which went from ₹15.5k to ₹85.6k, so buyers may have moved to it. All 5 listings together sold ₹2.2L, up from ₹1.4L. |
| 4. Do | `action` | One step the owner can take, and when to close the card. Imperative. | Check Batman #4380 is in stock and priced like Batman #8668. If the move to the new listing is deliberate, close this. |

Then, only when the card is opened:

- `contextLine` is **"How we measured"**: one plain line on the comparison. "Compared with the
  30 days before. Flagged because it is the biggest fall in sales value in the catalogue."
- `why` is the **investigation result** in the same voice (§0.5).
- `drivers` (the numbers panel) keeps §6's rows but with plain labels (§0.3).

### 0.3 Words

- **Names.** Use the short name a person would say, plus the SKU number: "Batman #4380", not
  "DIY Block Set Super Hero - Batman #4380". The data service sends `shortName`; never cut a
  name in the browser.
- **Say what moved, not the method.** Banned on any card or summary, with what to say instead:

| Do not write | Write |
|---|---|
| velocity, run rate | "selling X% less", "sales fell from ₹a to ₹b" |
| forecast band, 80% interval, band-breaker, outside the band | "more than its usual ups and downs", "lower than we forecast" |
| weekday-matched baseline, expected (alone) | "what a normal week would give", "what we forecast" |
| usual swing ±x% | "it normally moves by about x% either way" (only when x > 0) |
| sales-at-risk mover, genuine downturn | "the biggest fall in sales value" |
| deviation, gap (alone), delta | "₹a less than", "x% below" |
| network contribution | "share of all sales" |
| anomaly, not-an-anomaly, premise | "unusual", "normal for it", "could not tell" |
| cohort, D15 curve, maturity | "products launched in {month}", "15 days after launch" |
| SKU (alone, as a name) | the product's short name |

- **Same word, same thing.** Pick one word for a measure and keep it on the whole card: "sales"
  means net sales ex-GST everywhere; do not switch to "revenue" or "value" mid-card.
- **No made-up terms.** If the code has a name for something ("holistic", "look-back", "scope"),
  it never reaches the reader.

### 0.4 Numbers and confidence

- Every number has its comparison next to it (§1.1 still holds): "₹31.1k, down from ₹68.4k".
- Round for reading: ₹ through `inr()`. Say "half", "a third", "double" when the ratio is within
  2 points of it; otherwise a whole percent ("51% less").
- One window per card. If two measures use different windows, the card names both, or shows one.
- **Confidence words, by what the evidence is:**
  - measured fact → plain statement ("sales fell from ₹68.4k to ₹31.1k");
  - arithmetic share → "accounts for" ("stock-outs account for ₹12k of it");
  - two things moved together → "may", "at the same time" ("buyers may have moved to …");
  - Munim could not test it → **say so**: "Munim could not tell whether this is unusual: there
    is too little history for this product." Never call an untested move normal (the 24-Nov
    bug: −74% shown as "within its normal range").
- When two parts of Munim disagree (the card, its investigation, Ask), the card says so in one
  sentence. It never shows two verdicts side by side without comment.

### 0.5 Investigation results (`why`) in this voice

| Result | Reads as |
|---|---|
| Normal for it | "This is normal for {name}: ₹a against about ₹b in a normal week. It usually moves by about x% either way, so no cause to look for." |
| Could not test | "Munim could not tell whether this is unusual: {name} has too little history. ₹a against ₹b expected." |
| Explained | "{cause} accounts for {share}% of the fall: {cause} went from ₹a to ₹b in the same weeks." |
| Not explained yet | "Munim checked {n} things. None explains it. Not checked: {list}." |
| Moved together, not proven | "{thing} also fell in the same weeks. This may be linked; it is not proven." |
| Stock-out estimate | "Being out of stock {d} of {n} days cost about ₹x (an estimate: it assumes normal sales on the days it was in stock)." |

### 0.6 The prompt block (paste into every prompt that writes card or summary text)

```
Write for a store owner on a phone who has not seen the board. Plain words, short sentences,
one idea per sentence, active voice.
Order: what happened (the thing, then what happened to it) → the numbers (now, then before, one
time window) → what it likely means → one thing to do.
Name products by their short name plus SKU number ("Batman #4380").
Never use: velocity, band, forecast band, interval, baseline, deviation, anomaly, cohort,
contribution, swing, premise, "sales-at-risk", "mover". Say what moved and by how much instead.
Every number has its comparison next to it ("₹31.1k, down from ₹68.4k").
Say "may" for anything that is not measured. If something was not tested, say "could not tell".
Never call a large fall "normal" unless the figures you were given say it is normal.
```

### 0.8 A summary never repeats a card (founder, 24-Nov-2026)

Every open item is drawn in full as its own card under the summary. A board tile once read the same
forecast three times: the summary headline, a summary point, then the card. So the summary
(`board-summary.ts`, `NO_REPEAT_RULES` in both prompts):

- never writes a point about an open item, and never copies a card's title or figures;
- has a headline that is a one-line verdict: how many things need the owner and which matters
  most ("1 thing needs a look: Batman #4380"), or that nothing does;
- has points only for tile figures no card shows, and no point that only says "nothing to report";
- has no action of its own on a board (`action` is null): each card carries its own.

Simulated on 23-Nov inputs for every board with figures: with the old prompt every board's tile
repeated its cards (the forecast 3 times, Batman, Soft Toy and Secret Santa 2–3 times each); with
this rule none did.

### 0.7 Worked before and after (live cards, 23-Nov-2026)

**Product Catalogue — a falling product**
- Before: *DIY Block Set Super Hero - Batman #4380 is the biggest sales-at-risk mover today.*
  *₹31.1k in the last 30 days (1.2% of all sales). Velocity is −54.6% (last 30 days vs the prior
  30), still inside its forecast band, but the largest sales value on a genuine downturn — worth a
  look before it becomes a band-breaker.* → *Check how this SKU is listed, priced and stocked
  before its slide sets in*
- After: see §0.2.

**Product Catalogue — an occasion ahead**
- Before: *Secret Santa / Christmas gifting is 27 days away — we expect ₹14.0L over the 16 of its
  24 days the forecast covers. That is −3.1% against the 16 days just gone. Last year this
  occasion ran +116.1% over baseline, led by Deleted product +115%, Soft Toy +32%.*
- After: **Secret Santa / Christmas gifting is 27 days away.** *We forecast ₹14.0L for its
  first 16 days, about the same as the last 16 days (₹14.5L). Last year sales during this
  occasion were more than double a normal period, led by Soft Toy (+32%).* → *Check stock and
  range depth for gifting this week.*

**Sales Deep Dive — the next 28 days**
- Before: *Next 28 days: we expect ₹25.3L. That is +7.0% against the 28 days just gone. The
  forecast knows the festival calendar — festivals move 19–21 days year on year, so "same date
  last year" comparisons mislead.*
- After: **Sales over the next 28 days should be about ₹25.3L.** *That is 7% more than the last
  28 days (₹23.6L). The forecast follows this year's festival dates, not last year's.* → *Check
  stock for the coming occasion.*

## 1. The two rules that override everything

**1.1 A number is never printed without saying what it should have been.** Every value in
`body` names its comparison in the same clause — expected, target, baseline, or "the N days
just gone" — never a bare number sitting by itself. This is `BOARD-DESIGN-GUIDELINES.md` §1.2
applied to prose instead of a table cell.

**1.2 Never say more than was measured.** An item's copy claims exactly the confidence its
evidence supports — a declared threshold is a fact, a hypothesis is a hypothesis, a
correlation is not a cause. §5 below is the concrete, worked version of this rule; it is the
rule Phase 2 exists to get right, so read it twice.

---

## 2. What's already right — keep doing this

Read closely, the three existing providers already agree on more than they disagree on. Do
not "fix" any of the following; it is the baseline every new provider should copy:

- **Numbers only ever go through `inr()` / `pct()` / `num()`** (`BoardChrome.tsx`) — never a
  hand-rolled `.toFixed()` or a template-literal rupee string. One formatter means a lakh
  never disagrees with itself between two providers (`BOARD-DESIGN-GUIDELINES.md` §14's rule,
  restated for prose).
- **`contextLine` is two clauses joined by " · "**: a magnitude/count fact, then a
  methodology/framing fact — `"₹40.0k short on the day · expectation is the demand forecast,
  not last year"`. Mono, muted, never restates `title` or `body` verbatim.
- **The comparison word is "against"** — "₹4.2L against ₹4.6L expected", never "vs.", "versus",
  or "compared to" inside a sentence (a legend-style " · vs 7-day avg" tag on a `driver` row is
  the one place "vs" is the right register — see §4).
- **`action` is always imperative, always a concrete next step**, never "look into this" or
  "investigate further."
- **`title` never carries a command.** It states the finding — third person, subject first —
  never "Check X" or "Fix Y." The imperative lives in `action` alone. See §3.

## 3. Title

**Convention: a descriptive statement of the finding, subject first, no trailing period.**

Two sub-patterns, chosen by what kind of finding it is:

| Finding is… | Title includes the number? | Worked example |
|---|---|---|
| A **quantified deviation** — the whole point is "how far off" | Yes — the number IS the headline | `Yelahanka took −10.6% against expectation` |
| A **categorical fact** — outside a band, dead network-wide, behind a curve | No — state the fact, put the number in `body` | `Winter Candle 220g is falling outside its forecast band` |

Both are correct today (network-pulse uses the first, product-catalogue and inventory-aging
the second) — this is not an inconsistency to fix, it is the rule made explicit. Use whichever
matches the shape of what was found; do not force a number into a categorical title just for
symmetry with another provider.

**Worked examples per band:**

- `act_today` — `Yelahanka took −10.6% against expectation` · `Winter Candle 220g is falling
  outside its forecast band` · `Winter Candle 220g is out at Yelahanka`
- `needs_look` — `HSR Layout is behind the pace it needs for September` · `Diwali Drop 2 is
  behind the catalogue's D15 curve`
- `worth_knowing` — `Next 28 days: we expect ₹86.2L` · `Ganesh Chaturthi is 42 days away — we
  expect ₹12.4L over its 21-day window`

## 4. Body

**Convention: state the observed number, then "against" what it should have been, naming the
window or basis in the same sentence.**

```
{observed, formatted} against {expected/target/baseline, formatted} {basis, if not obvious}
```

- Always run every number through `inr()` / `pct()` / `num()`.
- **Percent sign convention**: use `pct()`'s default signed form (`+8.0%` / `−4.1%`) for
  anything that is a **deviation, gap, or delta** — a thing that could have gone either way.
  Strip the sign (`.replace("+", "")`) only for a value that is structurally a **magnitude or
  share that is never presented as a change** — a % of network contribution, a % of a cohort
  sold by a milestone. If a reader could reasonably ask "up or down from what?", keep the sign;
  if the number is inherently 0–100%, drop it.
- **Rounding**: one decimal for a deviation/gap percentage (`pct()` default). Zero decimals for
  a cumulative share/progress percentage where sub-percent precision isn't a real signal (a
  cohort's "62% sold by D15"). This already holds across all three providers — keep it, don't
  invent a third rounding rule for a new metric.
- A trailing clause may add one more fact ("and +5.8% against its own usual weekday") but stop
  there — `body` is one to two sentences. A third fact belongs in `contextLine` or `drivers`,
  not a run-on `body`.

**Worked examples per band:**

- `act_today` — `₹4.2L against ₹4.6L expected — and +5.8% against its own usual weekday.`
- `needs_look` — `₹18.4L of a ₹42.0L target with 12 of 30 days gone. To be on pace it should be
  at ₹19.9L — it needs ₹1.3L a day to close the gap.`
- `worth_knowing` — `That is +6.2% against the 28 days just gone. The forecast knows the
  festival calendar — festivals move 19–21 days year on year, so "same date last year"
  comparisons mislead.`

## 5. Why — the honesty section

`why` is the one field whose content changes meaning between today and Phase 2. Both regimes
are specified here so Phase 2 has nothing left to invent.

### 5.1 Today (Phase 1): declarative — explain the comparison's BASIS, not a cause

Every `why` written today explains **what "expected" means and why that comparison is fair** —
never what caused the number to move. This is already the pattern in every `why` that exists
(`network-pulse.ts`'s two items, `product-catalogue.ts`'s occasion note) — it holds because
Phase 1 has no causal evidence to offer, only a declared baseline. Naming a cause here would be
a claim the surface cannot back up.

**Template:** *"{The comparison} measures {observed} against {the specific baseline}, not
{the naive alternative} — {one sentence on why that's the fairer read}."*

**Worked examples per band:**

- `act_today` — *"Yesterday is compared with what the demand forecast expected of Yelahanka on
  this weekday, not with the network. The split below says whether the shortfall came from
  fewer bills or smaller baskets — the two have different fixes."*
- `needs_look` — *"'Should be by now' is the month target × the share of the month the forecast
  expects to have landed — the festival calendar means the month is not sold evenly, so a
  linear day-of-month reading would flatter or punish the wrong stores."*
- `worth_knowing` — omitting `why` is acceptable at this band when `contextLine` already states
  the basis in full (the forward-28 item does this). Add one only if the basis needs more than
  one clause to state fairly.

**A `why` must never do these things, in Phase 1:**
- Name a driver, a person, or an operational cause ("stock ran out because…", "the promo
  ended…") — that is `drivers` and RCA's job, not a declared-baseline explanation's job.
- Use causal language at all — no "because", "due to", "caused by", "the reason is." If the
  sentence needs one of those words, it has drifted from methodology into a claim Phase 1 has
  no evidence for.

### 5.2 Phase 2 (future): RCA-fed — render the verdict, never inflate it

Once `why` is populated from a real `Investigation` (`rca-engine.ts`), it renders the
structured verdict already computed — narrated, never re-derived (the engine's own comment:
*"narrate from it, do not re-derive"*). The engine's own "Narration contract" comments
(`rca-engine.ts:1031, 1110`) are the ground truth this section reconciles with, not a
competing convention:

| RCA outcome | `why` reads as | Confidence language allowed |
|---|---|---|
| `explained` — a hypothesis verified `supported` | Attribute the cause with the verified numbers: *"{driver} explains {contributionPct}% of the move — {driver}'s own trailing figure moved {direction} the same window."* | Stated plainly, numbers shown. |
| `not-an-anomaly` — the premise check found the move inside normal range | *"This is within {entity}'s normal range against its weekday-matched baseline — no cause to name."* Never invent a cause for a move that measurement says isn't real. | "High" — this is a measured fact, not an inference (matches the engine's own rule). |
| `partial` / `inconclusive` | Present as an investigation **in progress**: what was checked, what showed nothing, what wasn't reached (budget). *"Checked {dimensions scanned}; nothing there explained more than {X}% of the move. {dimensions skipped} wasn't reached — worth a look."* Never commit to a single cause. | At most "medium" — match the engine's own cap verbatim. |
| A `DriverCheck` with `kind: "influence"` (correlation, not arithmetic) | *"{driver} moved {direction} the same window — worth checking, not yet confirmed."* Never *"caused by."* | Hedge with "worth checking" / "consistent with", never "confirmed" unless verification ran and came back `supported`. |
| A `DriverCheck` with `kind: "component"` (arithmetic decomposition) | This one MAY use direct attribution — a component is arithmetic truth, not an inference: *"{component} accounts for {share} of the move; the rest sits in {other component}."* | Plain statement — this is subtraction, not a hypothesis. |
| Cross-metric relationship, no measured link | *"These look like two separate issues — no measured relationship between them this window."* Co-movement alone is correlation; say so, per the engine's own compound-narration rule. | — |
| **The stock-out lost-sales estimate** (HANDOFF §19.3 — own in-stock velocity × days at zero × realised price, from the registry metric `stockout_lost_sales`) | *"Stock-outs on {SKU} (out {d} of {n} days) cost an estimated ₹X this window — roughly Y% of the gap — assuming normal sell-through ({v} units/day when in stock) and no substitution to another SKU or store; an estimate, not verified causation."* Several SKUs: *"Stock-outs on {k} SKUs ({a}, {b} and {c}) cost an estimated…"*. A share under 1 % reads *"roughly under 1% of the gap"*. When the entity is NOT behind its baseline the share is dropped and the sentence closes *"{entity} is not behind its baseline this window, so this is not explaining a shortfall."* | A **third register, more hedged than either of the two above** — "an estimated", "roughly", "assuming", "not verified causation", every time it renders. Never `explains` / `accounts for`, never a `supported` hypothesis's confidence. This is NOT `contributionPct`: that is a filtered re-measure of an additive slice; a stock-out is not a slice of sales, so its number is a different quantity (`StockoutLostSales.pctOfGap`) and is never mixed with a verified share. |
| **The three-way breakdown** (HANDOFF §19.2 — closes every `why` except `not-an-anomaly`) | Only when nothing contributes: *"Checked N things; none of them explains it."* Then, each only when non-empty, in this order: *"Contributes: …"* (components and verified slices) · *"Consistent with the move, not proven: …"* (influence drivers) · *"Ruled out: …"* · *"Checked, undecided: …"* (a driver with no baseline of its own, a slice between the refute and support thresholds) · *"Not measured this window: …"* (a declared driver the executor could not measure) · *"Not measurable: … — no data source."* (the metric's declared `UnmeasuredFactor`s — footfall, weather). | Names only — the numbers live in the rows. **"Not measurable" is stated, never omitted**: a fully checked, unexplained investigation must read as a closed one, not a blank. A supported slice the lead sentence already attributed is not repeated in *Contributes*. "not proven", not "not confirmed", mid-list — `confirmed` is pinned to a sentence end by the honesty test so it is never read as a verdict. |

**The one honesty rule that governs all of the above, stated once so it never has to be
re-derived under deadline:** *a driver check that shows only correlation (an "influence" kind,
or any co-movement without a verified, quantified share) must never be phrased as "caused by."*
Use "moved together with", "the same week as", "worth checking" instead. Reserve direct
attribution ("X accounts for Y%") for a verified `supported` hypothesis or a `component` driver,
where the number is either tested evidence or arithmetic, not a coincidence of timing. The
stock-out estimate row above is not an exception to this rule — it is a separate, more hedged
category that sits below both.

## 6. Drivers — the WHAT MOVED IT panel

One row per `{label, value, unit}` (`ActionDriver`, `types.ts`). Convention, already consistent
across all three providers:

- `label` names the metric plainly — `Bills`, `Average bill`, `Month to date`.
- `value` is the metric's own figure, formatted (`inr()` / a plain number / a percentage).
- `unit` carries the comparison tag, always relative to a named baseline — `−6.2% vs 7-day
  avg`, `to land the target`, `not ordinary noise`. This is the one place `"vs"` (not
  `"against"`) is correct — `unit` is a legend-style tag, not a sentence.
- The first row block is always the plainest fact available before anything derived — observed,
  then expected, then the gap — so a reader who reads only the top row still has the number
  that matters.

**Phase 2 addition, specified now:** when `drivers` renders from `Investigation.driverChecks`,
one row per driver, in the SAME shape:
- `label` = `d.displayName`
- `value` = `d.current` formatted, or `"—"` when `d.status === "unavailable"` — never blank the
  row silently; an unavailable driver is itself information ("do not speculate about it", per
  the engine's own contract).
- `unit` = the movement + the §19.2 bucket, in the register of §5.2. The tag vocabulary, one
  per bucket, never mixed:
  - `"-12.0% vs its own baseline — contributes"` — a component driver in the declared direction;
  - `"+40.0% vs its own baseline — consistent with the move, not confirmed"` — an influence
    driver in the declared direction (correlation; the hedge is part of the tag);
  - `"within normal range — ruled out"` — inside its own range;
  - `"+4.2% vs its own baseline — moved the other way, ruled out"` — anomalous, but it offset
    the move rather than adding to it;
  - `"-2.2% vs the window before — no baseline to judge against"` / `"no figure for the window
    before"` — checked, undecided;
  - `"unavailable — not measured"` — a declared driver with no figure this window;
  - for the stock-out driver, when the §19.3 estimate ran: `"no proven seller sat at zero stock
    this window — ruled out"` (a physical ruled-out, better than the rate's window-over-window
    move) or `"estimated below — not a verified cause"`.
  "Ruled out" is worth stating explicitly: it narrows the story exactly as the engine's own
  narration contract says it should.
- **The estimate block (§19.3)**, after the driver rows: `Stock-out lost sales (est.)` · `₹X` ·
  `"≈Y% of the gap · assumes normal sell-through, no substitution"` (or `"not against a shortfall
  · …"` when the entity is above its baseline), then up to three rows `{SKU} — out {d} of {n}
  days` · `₹x` · `"{v} u/day × ₹{price} · estimate"` — the inputs the number came from, so the
  reader can check the arithmetic.
- **Absent factors (§19.2)**, always the last rows: `Footfall` · `—` · `"not measurable — no data
  source"`. One row per declared `UnmeasuredFactor`; never dropped to tidy the panel.

## 7. Action — the recommendation line

**Convention: imperative, addressed to a concrete next step, never vague.** Every action line
across all three providers already follows this; the only thing to add is a loose (not
mechanical) correlation between severity and register:

| Band | Register | Worked examples |
|---|---|---|
| `act_today` | Something to do now, today | `Ask the store lead what changed — stock, staffing or footfall.` · `Transfer from a store holding idle cover, or raise a PO.` |
| `needs_look` | Verify or plan | `Check ranging and stock cover for this SKU on Inventory & Cash.` · `Agree a daily number with this store lead at the weekly review.` |
| `worth_knowing` | Confirm or prepare, not urgent | `Confirm range depth and store allocation for the coming occasion.` |

This is a register to lean toward, **not a verb whitelist** — the same action text often
correctly serves both `act_today` and `needs_look` cases of one exception type (a mild miss and
a severe one usually call for the same next step; the severity badge already carries the
urgency, the action line doesn't need to re-state it). Do not force a stronger verb onto a
`needs_look` item just to hit the table above if the honest next step is a "Check."

**Never:** blame language ("fix what you broke"), a command implying the reader personally
caused the problem, or a vague deferral ("look into this further" — say what, specifically, to
look into).

### 7.1 Driver-derived actions (HANDOFF §19.4)

When an item's `action` is filled from a ledger investigation
(`render-insight.ts: renderAction`), the line is pulled FROM whichever driver actually moved —
never one fixed sentence per severity band regardless of cause. One lever, one line, in this
priority:

| What contributes | `action` reads as |
|---|---|
| The §19.3 estimate is positive | `Transfer {SKU} from a store holding idle cover, or raise a PO — {SKU} sat at zero {d} of {n} days.` (several: `Transfer {a}, {b} and {k} more … — {k} SKUs sat at zero this window.`) — the Inventory & Cash summary's own wording (`data-service/v3.py`), so the same fix reads the same on both surfaces |
| The stock-out rate moved (no estimate available) | `Check stock cover at {store} on Inventory & Cash — its stock-out rate moved {pct} against its own baseline.` |
| Basket (`avg_bill_value`) — alone, or the larger arithmetic share | `Check pricing and assortment at {store} — the basket is the side that moved ({pct} against its own baseline).` |
| Traffic (`bills`) | `Ask the store lead what changed on the floor at {store} — bills fell {pct} against its own baseline; check staffing, hours and shelf stock.` |
| Campaign-attributed revenue | `Check whether {store} was in this week's campaign sends — campaign-attributed revenue fell {pct} with sales.` |
| Nothing (fully ruled out), a rise, a non-anomaly, or a move a dimension slice explains | **null** — the item keeps its own line. For a store-miss item that is the generic `Ask the store lead what changed — stock, staffing or footfall`, which §19.4 names as the honest recommendation when everything measurable is ruled out; for a stock-out item it is its own transfer/PO line. A null never overwrites a specific line with a generic one. |

### 7.2 A brand with no physical stores (4-Oct-2026)

A brand whose capabilities say `has_physical_stores: false` (an online-only Shopify brand such
as PilotStore, whose one `store_id` is `web`, "Online store") never reads "store lead", "floor",
"staffing", "footfall", "network" or "transfer from a store":

- Investigation actions (`renderAction`, `ctx.noStores`): traffic reads `Check what changed on
  the site for {entity} — orders fell {pct} …; check traffic, ads, checkout and out-of-stock
  bestsellers.`; basket reads `Check pricing and assortment for {entity} …`; the lost-sales
  line reads `Restock {SKU} or raise a PO — …`.
- Registry look-backs on `store_id` read the **total only** (the one store IS the total — both
  readings flagged one shortfall twice), named `totalLabelNoStores` ("The business"), with the
  policy's `action.noStores` line.
- Client providers (`useBrandCopyConditions().noStores`): "of all sales" for a SKU's share,
  "Orders" / "Average order" for bills / average bill, no margin row without unit costs.
- The holistic digest drops the retail/web split and the stock-based category index, and the
  prompt uses the board's `framingNoStores`.

## 8. Where this applies today

| Provider | Change from this pass |
|---|---|
| `network-pulse.ts` | None — already the model these rules generalize from (§2, §5.1). |
| `product-catalogue.ts` | Added `why` to `decliningSku` (both branches) and `behindCohort` — previously the two most-acted-on exception types on this board had no methodological grounding while the least urgent one (`opportunity`) did. Wording only; `excSeverity` / `excImpact` unchanged. |
| `inventory-aging.ts` | Added a `why` per `kind`, generalizing `KIND_CONTEXT`'s pattern into a full methodology sentence for the expand panel. `KIND_SEVERITY` / the return-exposure floor are unchanged. |

**Known gap, no longer real (checked 2026-09-05):** this section used to say
`inventory-aging.ts`'s `title`/`body`/`action` text, generated server-side by
`data-service/v3.py`'s `/inventory/summary`, formats rupees as raw comma-grouped `₹{x:,.0f}`
rather than the `inr()` short-form every other provider uses — that is stale, since `v3.py`'s
own `_inr_short()` mirrors `inr()`'s lakh/crore thresholds exactly. Inventory bodies have also
picked up a comparison per §1.1 since that was written: the return-exposure line prints the ₹
figure it is ranked by alongside the median returning SKU's own rate, and the dead-stock action
names the store the markdown or withdrawal applies to.

### 8.1 One tile, any board (6-Sep-2026)

"What needs you today" is ONE component, `features/actions/components/ActionsTodayTile.tsx`,
with a **scope** — never a per-board wrapper. Built-in spec boards declare it as
`vizKind: "actions-today"` with `params.boards` (`"inventory-aging"`, `"web-flow,network-pulse"`,
or `"all"`); the Sales page mounts it with `scope={["network-pulse"]}`; the card library carries
it as the `needs-you-today` template (`vizType: "actions"`), which a person can add to their own
board from the New Board picker — scope `"all"` there, honouring the pane's mute. Rows, order and
the row component are `BoardActionsTile`'s, so the tile, the pane and a personal board can never
disagree. A single-board scope calls only that board's provider hook; a multi-board scope reads
every provider (the pane's cached queries) and shows board chips, names a board that failed or
has no feed in a footnote, and is the error state only when every board in scope failed. Adding a
board to this surface is still: give it a provider in `providers/index.ts` (and a server scan in
`SCANNABLE_BOARDS`) — the tile then works for it everywhere, no wrapper.

## 9. Phase 2 readiness checklist

Phase 2 landed 2026-09-04 (branch `feat/actions-phase2-3`; `HANDOFF-actions-across-boards.md`
§17.1). The renderer is `api-server/src/features/actions/render-insight.ts`, one function per
row of §5.2 / §6, pinned by `render-insight.test.ts`. Status against the list:

- [x] Every `why` sourced from an `Investigation` matches a row in §5.2's table — no new
  phrasing invented ad hoc. Three refinements were needed the moment real data hit the
  templates, recorded here so they are the doc's rules and not the code's:
  - **A verified share past 100 %** (offsetting slices — the engine's `shareOfDelta` "may exceed
    1 when moves offset") is shown as-is with the clause *"— more than the whole move, other
    slices moved the other way"*, never trimmed to look tidier.
  - **A component leg at or past 100 %** reads *"{A} accounts for the whole move; {B} moved the
    other way ({B's %})"* — "the rest sits in {B}" would name a leg that offset the move.
  - **In-progress with no signal at all** reads *"nothing there explained any of the move"*
    (not "more than 0%"), and dimension lists are cut to four names plus *"and N more"* — a
    panel paragraph is not the place for eighteen join-discovered axes.
  - [x] `not-an-anomaly` and `inconclusive`/`partial` outcomes never read more confident than
  the engine's own narration contract allows.
- [x] No `DriverCheck` with `kind: "influence"` is ever phrased as "caused by." (Only an
  anomalous influence driver reaches the paragraph at all, always as *"moved {direction} the
  same window — worth checking, not yet confirmed."*)
- [x] `drivers` rows for an `unavailable` check still render (as unavailable), never disappear.
  Two comparisons on a driver row are kept apart: the verdict tag uses the driver's **own
  baseline deviation** (`deviationPct`, *"−12.0% vs its own baseline — anomalous"*); a driver
  with no verdict shows its **window-over-window** move (*"+3.1% vs the window before"*), and
  one with no prior figure says so (*"no figure for the window before"*).
- [x] A cross-metric relationship with no measured link is rendered as "two separate issues",
  never left implying a connection by proximity alone. In practice the ledger only links rows
  that verified the **same slice** (a measured fact), and the panel says exactly that — *"the
  same slice shows up on {items}"* — outside `why`, never as a shared cause.

**Honest-diagnosis pass (HANDOFF §19, 2026-09-04)** — `classify-checks.ts` (the three-way
breakdown), `lost-sales.ts` + `investigate.ts` (the estimate, one extra executor call), pinned by
`classify-checks.test.ts`, `lost-sales.test.ts` and the §19 blocks of `render-insight.test.ts`:
- [x] Every factor an investigation touched, or declares it cannot touch, lands in exactly one
  `CheckOutcome` bucket; the `why` closes with the breakdown and the rows carry the bucket tags.
- [x] The stock-out estimate renders only in its own register (§5.2's estimate row) and never
  borrows `explains` / `accounts for` / a `supported` verdict.
- [x] `action` is driver-derived (§7.1) or null — never a generic line written over a specific one.

**Holistic-scan items (Phase 3)** are observations, not investigations: their `why` follows
§5.1 (basis of the comparison, never a cause) and the validator drops any item whose `why` or
`body` uses a causal word, whose title starts with a command, or whose evidence has fewer than
two rows. Two boards run it (HANDOFF §20): Inventory & Cash and Product Catalogue. The rules,
validator and rendering are one; what differs per board is only the digest (which numbers are
read together) and the one paragraph telling the model what a cross-number pattern on THAT
board looks like. A holistic item renders through the same `ActionItem` as everything else —
same title/body/action/contextLine/why/drivers, the provenance line *"Read across the whole
board by Munim"* being the only tell — and takes the review verdict below like any other
diagnosis, but never the "Investigate again" control (it has no one row to re-run).

## 10. Panel controls — the review verdict and "Investigate again"

Two controls sit in the expanded panel under the provenance line (HANDOFF §20). They are the
only interactive copy in the panel besides Retry, so their states are fixed here, word for word,
the way every other line in this doc is. Both are small mono lines in the panel's own register —
underlined accent text, never a boxed button: a judgment on the *reasoning* belongs beside the
reasoning, not in the action row, which is about the *item*.

**10.1 The review verdict (HANDOFF §16 item 5).** A person's judgment on the DIAGNOSIS — distinct
from the follow-up flag, which marks the item. Offered only where there is a diagnosis to judge:
a ledger-fed panel (background, on-demand or holistic), never a declarative one. Neutral,
second-person, no praise and no blame in either direction; "not correct" rather than "wrong"
because the person is rating a read, not scolding it.

| State | Copy |
|---|---|
| Not yet reviewed | `Is this diagnosis correct?` · `Correct` · `Not correct` |
| Saving | `Saving your review…` |
| Reviewed correct | `You marked this diagnosis correct.` · `Undo` |
| Reviewed not correct | `You marked this diagnosis not correct.` · `Undo` |
| Failed to save | `Couldn’t save that review right now.` · `Retry` |

`Undo` clears the verdict (it does not flip it — a person who changes their mind clears and
re-marks, so the record never holds a verdict nobody chose). The verdict is cleared server-side
whenever the diagnosis it judged is replaced: a fresh investigation (including "Investigate
again" below), a signature change, or a holistic pattern whose `why` moved — a review never
outlives the text it was about.

**10.2 "Investigate again" (HANDOFF §17.1's open item, the human force of §17 item 4).** A
person asking for a fresh read of one row — one that already holds a diagnosis, or one marked
`resolved` — the two states the background pass never re-runs on its own. Offered on any
ledger-fed row with something investigable behind it; not on a holistic pattern (no one row to
re-run) and not while the automatic first-open investigation is still in flight.

| State | Copy |
|---|---|
| Idle | `Investigate again` |
| In flight | `Investigating again — reading what moved it…` |
| Failed | `Couldn’t investigate this one right now.` · `Retry` |
| Done | No line of its own — the panel re-renders with the fresh `why` / `drivers`, and the provenance line reads `Investigated by Munim on request`. The previous diagnosis stays on screen until the new one lands; nothing is blanked while waiting. |

The in-flight and failed lines are the same shape as the first-open investigation's (§9's
*"Investigating — reading what moved it…"*) with the one word that says this is a re-run — a
reader who has learned one has learned the other. A forced re-run that fails leaves the
previous diagnosis in place, so "failed" never means "lost".

## 11. Look-back rows (registry scanner)

> **24-Nov-2026: the wording below is superseded by §0.** The structure (fields, impact
> registers, when the swing clause appears) still holds; the strings are now plain: title
> `{entity} is {x}% below/above its {forecast | target | target range | normal level for these
> weekdays} over {window}`; body `{metric}: {observed} over {window}, against {expected} for its
> {expected label}.` plus `Over {n}-day periods it normally moves by about {x}% either way.` only
> when there is history AND the swing is above zero; contextLine `How we measured: {basis} ·
> {stake}`. `registry.test.ts` pins the exact strings.

`actions/scan/registry.ts` (HANDOFF §21.1 (b) / §21.3) writes one row per (metric × entity ×
window) that crosses its band — the arithmetic look-back, not a provider's hand-written copy.
The template is fixed in `registryItem()`, not per-board, so a new policy in `schema.ts` reads in
this voice for free. Every claim below cites the line that produces it.

- **Title** — `{entity} is {pct} against its {expected} over {window}`
  (`registry.ts:304`). A quantified deviation per §3's first row: the number is the headline
  because the whole point of a look-back is "how far off."
- **Body** — `{metric}: {observed} against {expected} {label} over {window} — the usual swing for
  a {n}-day window is ±{swing}` (`registry.ts:307`). The swing clause is appended only when there
  is history to read it from (`c.historyPoints > 0`) — a target policy compares against a fixed
  number with no prior windows, so the clause is dropped rather than printing a fabricated
  `±0.0%` (comment at `registry.ts:305-306`).
- **contextLine** — `{₹ stake} · expectation is the {expected}, not last year`, unless the policy
  states its own `basis` — then that string is used verbatim in its place (`registry.ts:288-289,
  309`). The `{₹ stake}` half is the policy's impact register (below); the two clauses keep §2's
  "magnitude fact, then methodology fact" split.
- **Drivers** — three fixed rows, `Observed` / the expected label capitalized / `Gap`
  (`registry.ts:267-274`), the same "plainest fact first" order §6 asks for. A `share_of` policy
  appends a fourth row naming the ₹ figure the deviation is scaled against
  (`registry.ts:276-277`); a `restore_stock` policy appends the stock-to-restore row instead
  (`registry.ts:279-280`).
- **Action** — filled from the policy's own `lookback.action` templates, `each` for one entity or
  `total` for the network figure, with `{name}`/`{window}`/`{metric}` substituted
  (`registry.ts:308`, `fill()` at `registry.ts:209-211`) — never a line invented by the scanner
  itself.
- **`why`** — always `null` at scan time (`registry.ts:312`); the row's `target` IS the window it
  named (`registry.ts:290-298`), so the background pass investigates it in the same pass and
  writes `why` the way any flagged row's investigation does (§5).

**The three impact registers** (`impactOf()`, `registry.ts:214-233`, stated in `contextLine` via
the `stake` string at `registry.ts:282-287`) — each is a different claim about what the ₹ figure
means, and the wording says so every time, never left to be inferred:

| Impact kind | Exact wording | What it claims |
|---|---|---|
| `gap_vs_expected` | `"₹X short over the last N days"` (`registry.ts:287`) | A shortfall against what was expected — the plainest claim, used when the metric itself is the thing that matters (net sales vs. forecast). |
| `share_of` | `"₹X of {label} at that rate — a scale, not lost sales"` (`registry.ts:284`) | The deviation expressed as a share of a named ₹ figure (e.g. web net sales) — explicitly a scale for orientation, not a claim that ₹X was lost. |
| `restore_stock` | `"₹X of stock to close the gap — a purchase requirement, not lost sales"` (`registry.ts:286`) | The stock needed to bring a cover metric back inside its band — a purchase requirement, explicitly not a sales claim. |

## 12. The actions pulse card

`pulse/cards/actions-across-boards.ts` renders the same declarative rows the pane and board tiles
show (§6's rule: nothing recomputed) as one WhatsApp message and one PNG. The WhatsApp text is the
authoritative copy — "WhatsApp-text-first" per the file's own module doc (`actions-across-
boards.ts:6-10`) — and its contract is fixed by `actionsAcrossBoardsText()`:

- **Bands are bold headings with counts** — `*ACT TODAY · 3*` (`actions-across-boards.ts:119`),
  one heading per non-empty severity band, in the pane's own order (act today, needs a look,
  worth knowing).
- **One bullet per item** — `• [Board] title — ₹` (`actions-across-boards.ts:124`); the ₹ suffix
  is dropped only when the title already carries its own rupee figure, so a number is never
  printed twice.
- **The next step, indented on its own line** — `  → action` (`actions-across-boards.ts:125`),
  printed only where the board's own endpoint states one; a board with nothing to add gets no
  arrow line rather than a placeholder.
- **A silent board still gets a line** — `"Nothing from X today."` for every board in scope with
  zero items (`actions-across-boards.ts:129-130`), so a reader never wonders whether a board was
  simply skipped.
- **Never a dropped row** — a phone-width fit reformats the list, it does not trim it (the
  standing rule stated in the module doc, `actions-across-boards.ts:8-10`); every row the adapter
  read is in the message.

**Ledger rows are on the card (closed the same night, HANDOFF §21.4):** the card declares the insight
ledger as a source (`ledger:actions`, resolved by `card-models.ts` beside the v3 endpoints), so the
holistic scan's patterns, the look-back rows (§11) and an investigated item's driver-derived action all
print. The join also gives every row a **delivery** state against what was last sent — `new`,
`changed` (its band or rupee bucket moved), `unchanged`, `recovered` — read off
`action_insight.last_sent_signature`, which the send gate (`send-gates.ts`) writes after a confirmed
send. Two copies of the pulse share the renderer: the daily one (`presentation.mode: "delta"`) prints
only new, changed and recovered rows under those three headings plus one line counting what is still
open unchanged, and is skipped entirely when there is nothing to say; Monday's roll-up
(`mode: "all"`) prints everything open with `(new)` marking rows never sent. The exact words:
`*NEW · n*`, `*CHANGED · n* — moved band or size since last sent`, `*RECOVERED · n* — no longer
flagged`, `{n} still open, unchanged since last sent — Monday's roll-up carries the whole list.`

## 13. Root and symptoms (T4, 27-Sep-2026 — behind `ACTIONS_CLUSTER=on`, default off)

> **Status, 28-Sep-2026: on in dev and in prod.** On the live Actions rows that day (15 rows, 4
> with an investigation) **no group forms**, so the switch changes nothing on screen until an
> investigation verifies a cause that names other flagged rows. Two faults found that day are
> fixed in the rule and the rendering below: unrelated SKUs at one store were filed together as
> sharing a cause, and a single-board tile showed "part of: …" for a root on another board.
> Still open, and only for the lineage rule: a more urgent child can sit folded under a less
> urgent root.

**One root, symptoms beneath it. A cluster exists only on a verified shared fact — never by
wording.** The list that shows every board (`/boards/actions`) shows one root row with its
children folded under a single mono toggle (`+7 more, same cause` / `Hide 7 more`); there, and
only there, a root's body closes with the cluster label (`HSR Layout · 7 days to 8 Aug — 8
items share this cause`) and a child's with `part of: <that label>` (web `cluster-view.ts`
`groupByCluster`). A row shown without its root — a single-board tile, "What needs you today" —
is an ordinary row with no such line. Exactly two facts, both already in the ledger, make a
cluster (api-server `features/actions/cluster.ts`):

- the **same verified investigation target** (`ledgerKeyForTarget`, outcome `explained` or
  `partial` with at least one supported slice). **The root is the row the investigation is
  about** — the store's own row for a store-week run. A stock-out or dead-stock SKU at that
  store borrows the store's run; it is a symptom only when the investigation names it: a
  supported slice on that SKU, or, for a stock-out, a supported stock-out driver. No such root
  in the list, or no row it names, and there is no cluster. Sharing a store and a week is not
  sharing a cause;
- a **declared `DriverEdge`** whose driver row is itself flagged for the same entity and window
  (the driver row is the root).

Title similarity, a shared word, a model's opinion — never. A row whose
cause did not verify (`inconclusive`, `not-an-anomaly`, no investigation yet) stays alone,
labelled as its investigation already labels it. A child whose root is not in view renders as an
ordinary row — nothing is folded without the row that explains it. The label is built from the
target's entity and the engine's window, never from any row's title.
