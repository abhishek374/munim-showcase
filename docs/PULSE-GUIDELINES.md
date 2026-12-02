# Pulse guidelines — what makes a good pulse

A pulse is a named report that arrives on a schedule — in the Pulse Digest, and on
WhatsApp when recipients are chosen. These are the rules for creating pulses that stay
worth reading, and the defaults the product applies so a careless pulse is hard to make.

## The bar: would you notice if it stopped arriving?

A good pulse answers a question the owner actually re-asks. If nobody would notice it
missing after two weeks, it should not exist. Every pulse must have:

1. **One question it answers** — "how did stores do vs their baseline yesterday?", not
   "some sales numbers". The name should state it: "Stores vs baseline", not "Report 3".
2. **A reason for its cadence** — daily for operating decisions (store pace, stock
   risk), weekly for mix and trend reviews (categories, cohorts), hourly only for
   live-trading windows. If the underlying data refreshes daily, an hourly pulse is
   noise.
3. **Fresh numbers, honestly labeled** — a pulse re-computes at send time. When data
   can't be refreshed, the card says "snapshot as of <date>" rather than presenting
   stale numbers as current. Never fabricate.
4. **An owner** — every pulse records who created it (`createdBy`, shown on its
   created-state screen). The owner decides its schedule and whether it keeps running.
   Seeded pulses belong to "system"/"example".
5. **The right render** — the card delivered must show what the source showed. A tile
   pulse carries the report that renders *that tile*; when no built-in report matches,
   the pulse starts empty and the create-step screen asks — sending the wrong report is
   worse than sending none (see `tile-cards.ts`).

## Defaults the product enforces

- **Created paused.** A new pulse never delivers until the owner explicitly starts it
  (`enabled: false` on create). It feeds the creator's digest immediately — digest
  visibility and WhatsApp delivery are independent actions.
- **Creator auto-subscribed.** You made it, you follow it. Others opt in from the
  digest catalogue; recipients (WhatsApp) are always chosen explicitly.
- **Blockers, not silent failure.** A pulse that can't send says why ("Choose at least
  one recipient", "Turn the schedule on") — the checklist and schedulability are
  computed in one place server-side.
- **Weekly means weekly.** Cadence maps to a real cron: weekly with no day chosen
  defaults to Monday; every-3-days steps by three; nothing silently fires daily.

## Anti-patterns (delete on sight)

- **Duplicates** — two pulses answering the same question at slightly different times.
  Merge into one; a pulse supports several recipients and several cards.
- **Orphans** — a pulse whose owner left or whose question stopped mattering. If it has
  no subscribers and no recipients for a month, delete it.
- **Wrong-render pulses** — a card whose image has nothing to do with the pulse's name.
  These erode trust in every other pulse; fix the mapping or delete the pulse.
- **Kitchen sinks** — cards bundled because they exist, not because they are read
  together. A pulse may run to 6–8 cards (see *Card limits* below); the test is whether
  a reader acts on them as one decision, not the count.

## Creating pulses — the three doors

Every door lands on the same create-step screen (`PulseCreateStep.tsx`) — a draft
confirm step for board/tile-origin pulses (nothing exists server-side until "Create
pulse"), or the created-state screen directly for ask-origin and blank pulses. The old
`PulseComposer` modal was retired once this screen covered every origin (create-step
redesign, phase 7).

1. **From Ask Munim** — any answer's "Add to a pulse…" action. Multi-entity tables can
   go in as one combined card or one card per row. The saved card carries the metric
   calls that produced the answer, so scheduled refreshes re-run them for fresh data.
2. **From a board tile** — the pulse icon on any tile. Creates nothing until confirmed;
   arrives named after the tile and carrying the report that renders it.
3. **From the Pulse page** — "New pulse" starts empty; add cards on the created-state
   screen (built-in report chips, or ask Munim to create a card).

---

# Card design — how a pulse card is drawn

Everything below is enforced by `features/pulse/card-canvas.ts` (geometry, palette,
type ramp, formatters) and `card-blocks.ts` (the blocks a card is composed from).
Change the token, not the card: a number written inline in one card is a number that
will disagree with the next one.

> **Defect this fixes (1-Sep-2026): a whole card KIND was silently exempt from this
> rule.** `renderAnswerCard`/`renderAnswerBars` (the `kind:"answer"` card any Ask Munim
> question becomes when added to a pulse) and `renderWaVariant` (the WhatsApp-adapted
> phone-fit layout, any card once wa-adapted) hand-rolled their own `ctx.font =
> "13px sans-serif"` calls and a separate, non-brand colour palette
> (`report-renderer.ts`'s local `TEXT_DARK`/`TEXT_MID`/`CARD_BG` etc., white background
> instead of the paper `C.surface`) — a leftover from before `card-canvas.ts`/
> `card-blocks.ts` existed, never migrated. A directly-authored pulse ("Sales · Morning
> Brief") and a pulse Ask Munim created from a question ("Sales Target Achievement")
> looked like two different products' output side by side in the same digest. Fixed by
> porting all three onto the shared blocks (`drawHeader`, `drawTable`, `drawHero`,
> `drawTiles`, `drawRails`, and the new `drawBarList` added for the answer-card chart
> view) — **every pulse card, whoever authored it, now draws through the same primitives
> by construction**, the same way every board tile draws through `Th`/`Td` regardless of
> who built the tile (see `docs/design-guidelines.md` §1a for the board-side version of
> this same rule). If a future card type needs its own drawing, it still MUST go through
> `card-canvas.ts`'s `font()`/`C`/`T` and `card-blocks.ts`'s blocks — a hand-rolled
> `ctx.font` string is the one thing that silently opts a card out of every future
> palette or type-ramp change.

## The governing constraint

A pulse card is **sent as an image and read on a phone**. There is no scroll, no
sideways pan, no tooltip, no filter, no legend panel to open. Everything a reader
needs is on the card or it is lost.

Two consequences that decide most arguments:

- **A card may run tall; it must never run wide.** One logical width, `CARD_W = 600`,
  for every card. Vertical space is cheap — a reader scrolls the chat.
- **Apparent type size is `size / CARD_W`.** Growing the type means spending width,
  which means fewer columns or shorter values. There is no other lever. This is why
  the formatters below are strict about characters.

## Resolution and type

- Draw through `createCard(height)`, which allocates a `SCALE`× (3×) backing store and
  scales the context once. All drawing code uses logical coordinates; the PNG lands at
  1800px wide and is downsampled by the phone rather than stretched.
- Never write `ctx.font` by hand. Use `font(weight, size, family)` — it appends the
  rupee fallback family, and a card that forgets it ships a tofu box to a subscriber.
- Sizes come from the `T` ramp. Current values, in logical px:

  | Token | px | Used for |
  |---|---|---|
  | `headerTitle` / `headerMeta` | 25 / 17 | title bar |
  | `tableName` / `tableCell` | 19 / 20 | row labels / numeric cells |
  | `tableHead` | 17 | column labels |
  | `sectionLabel` | 15 | tracked-out caps introducing a block |
  | `barLabel` | 12 | numbers printed on bars |
  | `legendTerm` / `legendBody` | 15 / 15 | the definitions footnote |
  | `footer` | 15 | sent-by line |

## Fonts

Outfit (`FONT_SANS`) for words, Spline Sans Mono (`FONT_MONO`) for every number, so
digits are tabular and columns line up. Registered per weight — 300–700 sans,
400–700 mono — because @napi-rs/canvas selects a real face per weight and would
otherwise synthesise a fake bold.

**Neither font contains `₹` (U+20B9).** This is the fonts themselves, verified against
their cmaps, not a subsetting artifact. The browser hides it by falling back silently;
a canvas has no such chain. Noto Sans Mono's latin-ext subset is registered as
`MunimRupee` and named in every font string. Fallback is per glyph, so digits stay
Spline and only the rupee sign comes from Noto.

## Numbers

> **Defect this fixes (2-Sep-2026): three separate places decided "is this ₹?" by
> guessing from the metric's NAME, and two of them guessed wrong.** `answer-card.ts`
> and `answer-table-join.ts` each ran a keyword regex over the metric name
> (`sales|revenue|value|cash|...`) to pick currency vs plain formatting — a list that
> is structurally always one metric behind (it already missed `frozen_capital`/
> `transfer_freeable` once, 30-Aug, then `target`, 1-Sep: "Monthly Target" shipped as
> raw `3,84,29,000` instead of `₹3.84Cr` on a real Ask-Munim-created pulse, sitting
> right next to a correctly-formatted `MTD Sales` column in the same row). Separately,
> `report-builder.ts`'s `formatCurrency` — the most widely-used of the three — had **no
> crore tier at all**, so any total ≥1Cr just grew lakh digits forever. Fixed: currency
> detection now reads the metric's own declared `unit` in the semantic layer
> (`schema.ts` — "INR", "₹/sqft", etc.) instead of re-guessing per caller, and
> `formatCurrency` was brought onto the same ladder as `inrCompact`/the board's `inr()`.
> **If you add a new currency-formatting call site, resolve it from the metric's `unit`
> — never add another name-keyword list.**

> **Follow-up (2-Sep-2026): the same two call sites had no percentage case at all.**
> `answer-table-join.ts`'s `BreakdownColumn` and `answer-card.ts`'s per-column resolver
> only distinguished currency vs plain, so a `%`-denominated metric (`targets.vs_target`)
> fell into the plain branch and a "Vs target" column shipped raw ratios like `37.045`
> instead of `37.0%`. Fixed the same way as the currency case: `BreakdownColumn.format`
> is now a `"currency" | "percent" | "plain"` union resolved from the metric's `unit`
> (`unit === "%"` → percent), not a second keyword list. `answer-table-join.ts`'s
> `formatPercent()` rounds to 1 decimal with a `%` suffix and **no sign** — this is an
> achievement ratio (MTD ÷ target × 100), not a delta, so it never carries the pulse
> cards' `pct()` +/− convention meant for vs-forecast swings.

> **Follow-up (28-Sep-2026): a "%" metric does not always arrive in percent.** The data
> service returns a `ratio` spec as a 0–1 fraction (`gross_margin_pct` 0.357) and a
> `registry` or `simple` one in percent points (`vs_target` 37.045), so an answer card
> on gross margin printed `0.4%`. `answer-card.ts` now reads every executor value
> through `percentPoints()` (`schema.ts`, the one place that scale is decided) before
> it formats, so the cell, the chart point and the total carry the same number. The
> Actions formatter does the same (`actions/format.ts` `byUnit(value, unit, def)`).
> **Code that prints a "%" metric passes the metric's definition; it never guesses the
> scale from the size of the value.**

- `inr(v)` → `₹8.1L`, `₹1.17Cr`, `₹45.3k`. **Crore carries two decimals below ₹10Cr**,
  because that is what the Sales Deep Dive board prints and what the card spec's own
  figures use (`₹1.05Cr`, `₹9.47Cr`). The widest result is therefore **seven
  characters**.

  An earlier draft of this doc capped it at six to buy a point of type size. That was
  wrong: it rendered `₹1.17Cr` as `₹1.2Cr`, so a reader holding the card next to the
  board saw two different numbers for the same thing. **Agreeing with the board
  outranks type size** — size the columns for seven characters instead.
- Values below 1L promote to `k`; a value that would round to `₹100.0L` promotes to
  `₹1.02Cr` **before** rounding, not after.
- `pct(v)` drops its decimal above 100% — a decimal on a swing that large is noise, and
  it costs a character in every row of that column.
- `lakh(v)` → a bare `6.9`, for tables and bar labels that state `₹ lakh` once. Dropping
  the symbol and suffix is worth about three characters per cell, which is what buys a
  larger type size. Adaptive precision keeps it to four characters.
- `pct(v)` → `+7.7%` / `−13.2%`, with a real minus sign. Pass `withSymbol: false` when
  the column header already carries the unit.
- **`signTone(v)`, not `deltaTone(v)`, on cards.** Cards colour red below zero and green
  at or above it, with no neutral band — `+0.0%` sitting grey between a red row and a
  green row reads as a third state that does not exist. `deltaTone`'s neutral band is
  for boards, where there is room for it.

## Tables

- Column widths must **sum exactly to the content band** (`CARD_W - 2 × PAD = 560`, or
  the panel's inner width), so the table is flush with the rules above and below it.
- Size each column to **the widest value it can actually hold**, not to taste. A
  fixed-layout table cannot recover from an overflow except by an ellipsis, and an
  ellipsised number is worse than no number. Prefer **absolute widths with a stated
  reason per column** over fractions of the band — fractions hide the arithmetic, and
  every clipped column so far came from one. Absorb rounding drift into the name column.
- When six columns of crore-scale values will not fit, the **name column gives up
  points before the numbers do**: a slightly smaller store name is still readable, an
  ellipsised one is not.
- **Column labels wrap to a second line; they never ellipsise.** A clipped header makes
  the column unreadable in a way a clipped value does not, because nothing else on the
  card says what the column is. Pass `HEAD_H_1LINE` when no label wraps — reserving the
  two-line allowance everywhere is dead space.
- Every row gets the **same 1px rule**. Summary rows are marked by weight (600), never
  by size: growing the type overflows columns sized for the body rows. An `Average` row
  carries a muted label; a `Total` row does not.
- Row labels are mono like the values; a `section` row turns one table into two
  sections whose columns still line up.
- **Six columns is the cap**, and five is more comfortable once every cell carries `₹`.
  Rows are cheap — 8–10 is fine, and the full set often beats a top-N.

## Charts

Bars are scaled **per band**, so heights compare within a chart and not across two.
That is the right trade — a shared scale would flatten a ₹1.6L channel next to a ₹10L
one — but it has to be repaired for the reader:

- **Print the value on the bars.** Labels go above the bar in `barLabel`, in the band's
  own unit with the unit stated once in the band note (`₹51.4L today · ₹L per hour`).
  A flagged bar's label lifts clear of its caret and takes the caret's colour.
- **Colour means anomaly, not magnitude.** `ok` is a flat pale green; `bad` (below the
  hour's own range) is red, `warn` (above it) is amber, and both get a caret. The range
  is the series' own trailing history, not a fixed threshold.

## Composition

- A card is a sequence of blocks, each taking a top `y` and returning the `y` it
  finished at. Blocks whose height depends on text flow (legend, alert, section label)
  expose a `*Height()` measurer so the canvas can be sized in one pass before drawing.
- **Group blocks into panels.** `drawPanel` bounds a region so the card reads as a few
  objects rather than one continuous column of rules. `Live · Network now` uses three:
  the numbers, the shape of the day, the notes.
- **No prose on the image.** The card is the table. The sentence that reads it out goes
  in the WhatsApp message text beside the image — export it as `<card>Read(model)` so
  the digest's collapsed row can use the same string.
- **The definitions block is a footnote, not a headline.** Small, light, and set in the
  muted greys. It earns its space because a WhatsApp image has no tooltip, but the eye
  should reach the table first.

## Card limits

Ruled by the owner, 25-Aug-2026, overriding earlier guidance:

| | Limit |
|---|---|
| Cards per pulse | **6–8** |
| Rows per table | **8–10 is fine**; the full set often beats a top-N |
| Columns per table | **6 maximum** — and six only fits crore-scale values if the name column runs smaller |

## Provenance, not coupling

A pulse card records the board tile it originated from (`SOURCE_TILE_KEY`) and mirrors
that tile's formula, so the two agree by construction. It does **not** import the
tile's code, and it does not copy the tile's layout — a tile is built for a wide screen.
When no shipped tile carries the card's columns, leave the key `null` rather than
pointing at a tile that does not have them.
