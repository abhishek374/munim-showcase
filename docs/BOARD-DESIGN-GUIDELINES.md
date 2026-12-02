# Board design guidelines

The house rules for every board on this platform. Two boards exist — the **Sales
board** and the **Hourly sales deep dive** — and they were built by arguing every
one of these decisions out loud. Board three onwards should not repeat the
argument.

Read this before designing a card. If a rule here is wrong for your board, break
it and say why on the card; do not break it silently.

> **Scope.** This doc is the *design law* — how a board should read: marks,
> comparisons, colour, density, disclosure, phone layout, and where the numbers
> come from. The *implementation law* — how a tile is built in React (the size
> ladder, `StatusBadge` tones, motion, `.num` formatting) — lives in its
> companion, [`design-guidelines.md`](./design-guidelines.md). The two barely
> overlap; when they do (the size ladder, tokens, the empty state), the companion
> is the source of truth for the pixel and this doc for the reading.

---

## 1. The three rules that override everything

**1.1 Never compare a part period with a whole one.** Not on a tile, not on a
chart, not in a tooltip. If today is at 16:00, yesterday is at 16:00 too. If the
week is five days old, last week is five days old. Where a like-for-like cut is
impossible, either drop the comparison or plot the part period as its own mark
and label it — the live board draws the running day lighter and keeps it out of
the cumulative lines entirely.

**1.2 A number without a comparison is decoration.** Every value carries what it
should have been: plan, band, prior period, or its own baseline. Pick ONE, name
it once, and use the short form in the cell — `+8.0% vs past`, with the window
defined in the legend. Do not repeat "vs the same days just gone" in forty cells.

**1.3 State the gap, do not hide it.** If the data cannot answer the question the
card raises, say so on the card. *There is only one vintage of the forecast* is a
sentence on the live board because the board would otherwise imply an evolving
plan it does not have. A named gap gets fixed; an absent one gets forgotten.

---

## 2. Choosing the mark

| The question | The mark | Not |
|---|---|---|
| Which *hour or day* went wrong? | **Columns**, one per period | A cumulative line — a bad hour is a slightly flatter segment nobody sees |
| Are we going to make it? | **Cumulative line**, actual solid → forecast dashed | Columns — you cannot read a running total off bars |
| Is this *inside normal*? | **Band** (shaded interval) behind the marks | A single forecast line — it implies precision the model has not got |
| How do two or three entities compare over time? | **One plot, one colour per entity**, cumulative | Stacked columns — they hide which part moved |
| Rank, with a number to act on | **Table**, worst first | A bar chart of twelve stores |
| Parts of a whole, at one moment | **Stacked column** — the only place stacking is allowed | |

**Never stack retail and website on a time axis.** They have different weeks — a
festival lifts the shops and barely moves the site — and adding them together
hides which one moved. Separate lines, or a filter.

**Two panels beat two scales.** A cumulative line and a daily bar differ by an
order of magnitude by day 31. If you need both, stack two panels sharing one x
axis. Never a secondary y axis.

---

## 3. Colour

The palette is fixed in `lab_shell.BOARD_CSS`. Do not introduce colours.

| Token | Means | Used for |
|---|---|---|
| `--s1` blue | Actual; retail | Bars, the retail line |
| `--s2` orange | Forecast; website | Forecast bars, the website line |
| `--ink` | Overall, the sum | The overall line |
| `--mut2` | Context, not a target | 7-day average, prior period, bands |
| `--neg` red | **Act on this** | Only past a threshold |
| `--pos` green | Meaningfully ahead | Only past a threshold |
| `--warn` amber | Watch | The step before red |

**Red and green are a verdict, not a scale.** A mark earns a colour only when it
leaves a band or crosses a stated threshold — never as a default series colour,
and never as a continuous gradient. Four steps, not a ramp: a gradient invites
reading a 3% difference off two shades of the same red. `dcls()` in `lab_shell`
is the one function that decides; use it rather than inventing thresholds.

**Colour a reference line at your peril.** The 7-day average was accent red once;
on a board where red means "act", an ordinary week read as a crisis.

**`--mut2` fails contrast for small numeric text.** Checked directly on the
Product board: `--mut2` (#a29c93) on `--surface` (#fffdf9) computes to ~2.7:1 —
well under readable, and a populated cell reads as blank at a glance. Use `--mut`
(~5.4:1) for any numeric cell a reader is meant to actually read; reserve `--mut2`
for genuinely secondary chrome (a sub-label under a sub-label, a formula caption)
where "easy to skip" is the point.

---

## 4. Density and labels

* **12 data columns max** in a table (`lab_shell.MAX_COLS`). Past that, move the
  wide axis into rows. Two sanctioned exceptions, both declared on the card: the
  day-by-day date grid, and an All-measures view the reader opted into.
* **A crowded table earns `size="sm"`, not a smaller column cap.** The React
  implementation's table cells default to a `size="lg"` type ramp — see
  [`design-guidelines.md`](./design-guidelines.md) §1a for the pixel values and the
  rule for when a tile is dense enough to drop to `size="sm"` instead (a date/hour
  grid past ten-ish columns, or fewer columns each stacking several lines). Reach for
  `sm` before you reach for cutting a column the card actually needs.
* **Label some marks, not all.** Every few bars carry their number, the newest
  always labelled; the rest are on hover. Eleven labels at 9px is a wall of type,
  and a wall of type is not read.
* **Put the numbers where they survive the shrink.** On a wide chart, tag the
  line itself with entity and value at the join and at the end. On a phone, where
  a label is wider than the plot it annotates, move them to a legend row and let
  the chart keep only its gridlines. Same numbers, whichever fits.
* **The legend carries the summary; the chart carries the shape.**
* **Long legends fold.** One sentence — the one that changes how you READ the
  chart — stays visible. The method goes behind *How this is measured*. Four
  paragraphs under a card is a third of the card.
* **Minimize whitespace, as a default, not a per-tile ask** (founder ruling,
  restated 2026-09-03 after coming up repeatedly across sessions — treat as a
  standing rule, not something to re-derive per tile). A column is as wide as
  its content needs, not as wide as its header text — numbers rarely need a
  wide column. Wrap long text (a SKU name, a query string) into the row's
  existing line-height rather than leaving whitespace to force it onto one
  line or force a horizontal scroll. Collapse a numeric range that only varies
  by rounding noise ("342–343 ms") to one rounded number — a range column
  earns its width only when the spread is a real, readable signal, not display
  jitter. Prefer wrapping over horizontal scroll wherever the content allows it.

---

## 5. Charts must be drawn twice

One SVG stretched into a desktop pane and into a phone box scales its type by the
same factor. 1240 units in a 366px box is a 0.3 scale, which renders an 8px axis
label at 2px.

**Emit a pane drawing and a phone drawing** with their own proportions and tick
density, and swap them with `.cvW` / `.cvN`. Never scale one drawing across both,
and never solve it with a horizontal scroll: a chart you have to scroll sideways
is a chart nobody scrolls.

Rule of thumb: pick the viewBox width so the render scale lands between 0.9 and
1.3. Ticks: hourly every 2; week every 1; month every 5 wide, every 10 narrow.

And do not render the same chart twice for two *modes*. A filter view and a
stacked view of the same charts cost 35KB of duplicate SVG for pixels nobody ever
saw twice. Render once; let the mode decide how many are on screen.

---

## 6. Collapsing and disclosure

**Every collapsed section must still show something.** A section that renders
only a heading forces you to open it to learn whether it was worth opening. Pin a
summary: the newest window, the seven-day figure, the top three, a real subtotal.

The collapse control is the **Excel outline** — a ± box inset into the first
column, with a bracket down the rows it owns. Two rules learned the hard way:

* **Inset it; do not give it a column.** Auto table layout hands spare width to
  every column: 30px asked for came back 72px, with the bracket floating in the
  middle of nothing.
* **Anything that must survive a sideways scroll is `position:sticky` on the
  CONTENTS, not the cell.** A section heading spans the whole table, so sticking
  the cell is a no-op and the label slides away while its rows stay pinned.

Markup contract, read by `mountOutline()`:

```
tr.sec[data-sid]   the section heading; its first cell holds the button
tr[data-sid].opt   a row that folds away when the section closes
tr[data-sid]       a row that stays visible either way (a pin)
```

Rows hide by class, not by removal, so opening is a class flip: no re-render, no
lost scroll position.

---

## 7. Controls

* **A control that changes which ROWS exist does not belong beside one that
  changes which COLUMNS show.** On the products card, measures and channel scope
  are filters and share a row; the ranking window sits on its own line in the
  accent colour with a note saying it changes which products appear.
* **Put a control next to what it drives.** A switch in the top bar reads as
  board-wide. If it drives one card, it lives on that card, with a label that
  says its scope.
* **Filters live top-right of the card header, on the same line as the title —
  never a separate bar underneath.** (Added after the Product board review: a
  `.cardbar` full-width row below `.th` was consistently read as "misaligned" and
  as wasted white space, even when functionally fine. Default to a `header_right`
  slot inside `.th` — title/subtitle left, control(s) right, one line. Reach for
  a below-header `.cardbar` only when there are genuinely too many controls to
  fit on one line without wrapping badly, and even then keep it to one row, right
  aligned, not stacked `.cbrow`s with dotted separators.)
  **Code home: `TileControls` in `TableGrammar.tsx`.** It portals into the slot
  `TileCard` exposes in its header, so a tile keeps its filter state locally but
  the control paints top-right on the title line. Every renderer's `control` prop
  takes a `TileControls` and nothing else — the React app had five hand-rolled
  copies of this div and three had drifted to a left-aligned bar under the header
  before it was extracted. Pass `inline` only for a control that drives a
  SUB-SECTION rather than the tile (the month switch on a category breakdown):
  the rule below — put a control next to what it drives — wins there.
  **Below `md` (phones) the filter slot drops to its own full-width row under
  the title**, with the Ask/pulse glyphs staying on the title line. Sharing one
  line at phone width let the controls take their full width and squeezed the
  title and subtitle into a one-to-two-word column (demo, 24-Sep-2026).
* **A filter hides a comparison.** Prefer stacking or small multiples. A
  drop-down is right only where the alternatives are different *questions* —
  "what is selling in Indiranagar" is not a narrower view of "what is selling".
* **Preferences persist** (`PREF`, localStorage, keyed per board): section state,
  measure selections, scope, device override. A board you re-configure every
  morning is a board you stop configuring. No reset button — it undoes state the
  reader cannot see; a default switch does the same job legibly.

---

## 8. The board renders without JavaScript

Every card must be complete in the markup. Script may *enhance* — swap a scope,
draw an on-demand fold, turn a table into cards — but a card that is empty until
script runs is an empty card in a sanitising preview, a locked-down browser, or a
saved page. Where content is drawn client-side, ship a server-rendered table as
what shows instead.

Escape everything that reaches the markup. Half the category names in this
catalogue contain an ampersand; a raw one is invalid HTML that a browser forgives
and a sanitiser does not.

---

## 9. Phone is a layout, not a preview

Under 700px every table becomes a card list and nothing scrolls sideways. It is
**automatic** — decided by width, never by a switch. The Desktop / Tablet / Phone
bar starts on Auto and exists to check the other layouts from a desktop.

Past four columns a card gets a group picker rather than sixteen numbers stacked
per row, defaulting to the first group that actually has numbers — the leftmost
group on several cards is the still-maturing day, which is all em-dashes.

Where a fold would open eleven charts on a phone, open the table instead.

### 9.1 Phone rules every board, tile and chart gets for free (founder review 20-Nov-2026)

These live in the shared components, so a new board follows them by using
`BoardHeader`, `KpiBand`, `TileCard`, `DataTable`, `SkuCell` and
`features/boards/lib/phone.ts`. Do not re-decide them per tile, and do not
hand-roll a replacement that skips them.

**The first screen test.** On a 375px phone the first screen of a board shows
its key numbers *and* the first chart or table (on Actions, the whole action
list). If it shows only a header and two numbers, the board fails.

1. **The page never scrolls sideways.** Only a table does, inside its own box
   (`DataTable` owns `overflow-x-auto`). `TileCard`'s body and the pulse card
   seam only clip, and the app pane clips sideways. Nothing in a tile (filters,
   notes, charts, alert lines) may move when a table is swiped. One sideways
   scroll at most, never a page scroll plus a chart scroll.
2. **No line refuses to wrap outside a table.** A `whitespace-nowrap` status
   line was enough to widen every board past the screen.
3. **Board header: two rows.** Title + ••• + Ask Munim on the first row; the
   freshness stamp + refresh on the second. The section kicker hides; the
   description folds to one tappable line. The "not synced yet" tail is
   desktop-only (it stays in the title/aria label).
4. **KPI tiles go two a row**, with the value scaled down to fit.
5. **Tile header: title + glyphs on one line; the description is one line**,
   tap for the rest. Filters render through `TileControls` (§7) or, where a
   tile keeps them in the body, as rows that do not scroll. Explanatory notes
   beside filters are desktop-only (`gg-phone-hide`); the legend carries them.
6. **Legends fold** behind "+ How to read this" on a phone. Print and md+
   always show them.
7. **The frozen first column is 36–42% of the screen and wraps between
   words.** Only the label column is pinned. In a two-row header, the second
   row's first `<th>` is a number column and is never pinned. Product
   rows use `SkuCell`: picture + the distinguishing part of the title (after
   the family prefix, `shortSkuName`), 2 lines at most, full title on tap. The
   "SKU …1234" tail moves to the grey line under the name (`splitSkuTail`). Do
   not drop the name for the picture alone: variants share a photo.
8. **Value labels on marks: at most 8 on a phone** (`useMarkLabels`). Past
   that they overlap. Values move to the tap tooltip, and the peak may keep
   its label. Phone plots get more height (`usePlotHeight`).
9. **A unit follows the marks, not the total.** Hourly bars of a ₹96k day
   are ₹k, not ₹L (₹L printed "0.0" on every bar).
10. **Touch words.** Never "hover"; write "tap".
11. **Dates are the owner's** ("19 Nov"), never the ISO key.
12. **The floating Ask button is a 44px round glyph on a phone**, so it does
   not sit over rows and totals.
13. **A filter row is one line** (`gg-chips` on the row's container). On a
   phone the chips tighten, and a row that still does not fit swipes on its
   own. Two filter rows = two lines, never four.
14. **A grid minimum never exceeds the screen.** Write
   `minmax(min(330px, 100%), 1fr)`, never `minmax(330px, 1fr)`: a fixed
   minimum wider than a phone pushed the pulse card past the right edge, where
   the page's sideways clip cut it off. Small cards that should pair up use
   `min(Npx, calc(50% - gap/2))`, as KpiBand and StatBand do.
15. **The board brief ("What needs you today") shows only what to act on.**
   Act-today and needs-a-look points stay. Worth-knowing and fine points
   fold behind "+ N more notes" on a phone (`ActionsSummary`).
16. **Anything inside a tile body carries the tile's side padding**
   (`px-4 md:px-5`). The body clips sideways, so unpadded text runs from the
   card's edge and is cut on the right.
17. **Thumb-sized targets on a phone.** A chip, segment or row button is at
   least 36px tall (`gg-chips` and `Segmented` do it; elsewhere use
   `min-h-9`). Top-bar buttons (☰, theme) are 40px.
18. **Colour comes from the tokens, never a hex.** Helper text is `--mut2`,
   which is 4.7:1 on a card (it was 2.7:1, and the founder said the whole app
   felt "soft"). Borders are `--rule` / `--rule2`. If something must read
   stronger, use the next token up (`--mut`, `--ink`). Don't invent a grey.
19. **An action in a list changes the row in place; it never moves the
   page.** Subscribe turns into "✓ Subscribed" on the same row, and the
   reader leaves with Done (pinned bar) when they choose. A view that hides
   the list keeps a way back ("Add more pulses"). See
   `features/digest/components/PulsePicker.tsx`.
20. **Never turn pinch-zoom off.** The viewport tag carries no
   `maximum-scale` or `user-scalable=no`: a reader zooms into a dense chart.
   iOS zooms into a form field under 16px on focus, so on a phone every
   `input`, `textarea` and `select` is 16px (`index.css` does it for all).
21. **Every URL lands somewhere.** A parent path (`/boards`) redirects to a
   real page, and the 404 offers a way on (Ask, Actions across boards). A
   new route family adds its parent redirect in `App.tsx`.

Verify every board change at 375px: `document.scrollingElement.scrollWidth`
and the app pane's `scrollWidth` equal the viewport, and swiping a table moves
nothing above it.

---

## 10. Writing on a board

* Say the comparison once, in the legend; use the short form in the cell.
* Name a control in the words of the job: `Ranked on`, `Showing`, `These five
  read`.
* Every card ends in one action line — what to DO if the number is bad. **Only
  if it says something the legend doesn't.** If the action line and the legend
  both restate the same sentence, cut the action line: two blocks of explanatory
  text under one table read as noise, not as two kinds of help.
* **Every metric shows its formula on demand.** The card's info affordance
  surfaces the metric's exact definition, pulled from its `MetricSpec` in the
  semantic layer — never re-typed on the card. A formula that lives in two places
  will disagree in one.
* Prefer "day so far" to "at this hour" when you mean cumulative. That ambiguity
  cost a round of review.
* Titles are what the thing is: `Current week`, not `Running week`.

**Text budget — added after the Product board review, applies everywhere:**

* **Max 2 lines under any card title/subtitle.** If the explanation needs more,
  it belongs in the legend, not the subtitle. The subtitle is "what is this
  card", not "how does it work."
* **Max 2 lines under any stat number.** One line for the comparison, one for the
  target if it has one — not a caption sentence AND a separate target sentence.
  `SKUs to 80% of sales · target ≥60` beats a caption plus a second target line.
* **Max ~3 lines for a card's legend, total**, even when several `<span>`s
  concatenate into it. A legend that needs its own scroll has failed at the one
  job a legend has: say the one thing that changes how the card is read, cut the
  rest. If the mechanics genuinely need more, the card is asking too much of one
  legend — that's a design smell, not a licence to write a paragraph.
* **The board's own intro line** (under the H1, above the stat band) is capped at
  ~2.5 lines for the same reason.

---

## 11. Traps that have already bitten

Each of these cost a build:

1. **Bare class names collide.** `.bar` is the sparkline class —
   `display:inline-block; width:66px; height:7px` — and browsers apply CSS
   width/height to SVG geometry, so every column rendered as a flat capsule.
   Same for `.act` (the card action bar) used as a legend swatch. **Namespace
   every chart class**: `.hbar`, `.cuma`, `.runa`.
2. **A naive minifier eats meaningful whitespace.** `>\s+<` → `><` also removes
   the single space in `<span>-4.8%</span> <span>vs plan</span>`, printing
   `-4.8%vs plan` across every comparison line. Collapse only whitespace that
   spans a newline, or runs of two or more.
3. **Pandas column names shadow DataFrame methods.** A column called `where`
   makes `row.where` a bound method, not your data.
4. **Read the axis from the data, not from the copy.** `agg_trading_hour` buckets
   every store into 10:00–20:00 including the website, while the Sales board's
   text claims the site trades 09:00–23:00. One of them is wrong; a board that
   reads its hours off the table cannot be.
5. **Slicing a source file by `index()` markers deletes what is between them.**
   Two of these guidelines were nearly lost that way. Swap blocks by anchored
   line spans and re-parse before writing.
6. **One `<table>` element, two different column counts.** The Product board's
   SKU-maturity card nested a differently-shaped "New-SKU contribution by age"
   sub-table (11 columns) inside the same `<table>` as the main cohort grid (10
   columns), sharing one column grid across rows that don't agree on column
   count. Browsers fight to reconcile the widths and the two halves visibly stop
   lining up — read by a reviewer as "the header and the values aren't talking to
   each other." A `colspan` off by one on a section-header row does the same.
   **Two differently-shaped grids are two `<table>` elements**, full stop — even
   in one card, even if it means writing the shared window-label column twice.

---

## 12. Verification, every build

Headless at **390 / 760 / 1280 / 1440**:

* no console errors, no duplicate IDs, no horizontal overflow
* every control cycles, and the state persists across a reload
* **the board renders complete with JavaScript disabled**
* a signed-off board still rebuilds **byte-identical** after shared-code changes

The scripts are in `verify/`. A change to `lab_shell` is not done until the Sales
board rebuilds byte-for-byte identical.

---

## 13. Sourcing the numbers — aggregate first

A card sources every number from the **aggregate table by default**. The
aggregates exist so a card never scans raw bills for a total the aggregate
already holds — and the semantic manifest already says so in each table's
`use_when`: *"always prefer `sales_daily` for network/store summary queries,"*
*"never aggregate `transactions` to get daily totals — use `sales_daily`."* The
same shape holds in the v3 universe: `agg_drop_status`, `agg_trading_hour`, and
the `dim_`/`bridge_` tables are the first stop.

**Drop to a raw table only for a grain or a dimension the aggregate cannot
express** — a per-bill sequence, a SKU cut the daily rollup doesn't carry. When
you do, **name the pair on the card's info** (`raw: transactions → agg:
sales_daily`) so the day-end pass can see exactly where a new aggregate would pay
for itself in latency, and promote it later.

**Prefer an existing metric over a new one.** A metric already in the semantic
layer is a metric already tested; a new one is a new surface to verify. Reach for
a new `MetricSpec` only when no existing one answers the question — and if even
the raw tables cannot, the honest card says *we do not have this dataset yet*
(mark it `not_computable` with the reason), never a fabricated or confidently
wrong number. That named gap is the onboarding list for the next data cut.

---

## 14. Where the code lives

```
lab_shell.py         BOARD_CSS, formatters, tile(), PREF, mountOutline(),
                     PHONE_JS, minify(), DEVBAR — everything shared
lab_windows.py       the row grammar: every card's date windows, defined once
cards_dim.py         the dimension-card template (rows = a dimension)
build_lab_charts.py  chart helpers: nice(), table_view(), VIZ_CSS
build_board_*.py     one file per board, importing the above
```

A second board is a file that imports the shell, not a copy of it. A copy is how
two boards end up disagreeing about what a lakh is.

---

## 15. The Board Grammar (founder ruling 2026-08-28)

Machine-enforced in `artifacts/api-server/src/features/boards/board-grammar.ts`
(`validateBoardDraft`). Every board a session or Ask Munim generates passes this
validator before a spec is written. The rules, in the order they bite:

**Hard caps.** A board holds at most **10 tiles** — this is a build error, not
advice; past ten the page neither loads nor reads well, and the answer is a
second board. Eight tiles earns a "consider splitting" nudge. The stat band
carries at most **6 KPIs**; detail lives one tile deeper. The summary layer
anchors top-left (stat band first; a warning otherwise).

**Comparison policy is typed, not per-tile taste.**

| Metric kind | Windows | Baseline | Aggregations |
|---|---|---|---|
| Additive (₹, units, bills) | last 7d · MTD · last month | MTD vs last-month same point (pace); 7d vs trailing 30d daily avg | total AND daily average |
| Ratio / percentage | last 7d · MTD | **target, else forecast, else trailing run-rate** | average only — no total |
| Point-in-time gauge | latest | delta vs prior period | delta only |

For ratio metrics this ordering (target → forecast → run-rate) supersedes the
older "target, else last-70 avg, else forecast" wording in the component
registry's `BASELINE_RULE`.

**Data honesty tiers.** Every displayed metric is one of:
- `real` — computed through the metric layer, parity-checked at build. No badge;
  real is the quiet default.
- `sample` — dummy data to make a layout reviewable. Watermarked on the tile,
  listed in the plan card, and **never narrated as insight** by Munim.
- `provided` — a number the owner typed in. Printed with its date
  ("provided by owner, 28 Aug") — a `provided` value without a date is a build
  error, because a hardcode that cannot announce its staleness is a lie waiting
  to happen.

**Theme lock.** The framework is not a choice: React, the component registry's
renderers, the existing tokens. An unregistered `vizKind`/component is a build
error — a genuinely new shape is a registry proposal, not an inline one-off.
Cosmetic deviations (an accent shift) are allowed but always carry the caveat
"deviates from the prescribed theme", in the plan card and in the spec.

**Publish is a schedule, not a reveal** (founder, 28-Aug). A generated board is
visible to its creator immediately, frozen on its build-time snapshot (a
one-time board). *Publishing* is the explicit second act: pinning it to the
shared rail and attaching a refresh cadence (or deliberately leaving it
one-time). This is also where owner-only permissions begin.

**Tile origin travels with the tile.** Spec-authored (backend) tiles and
chat-authored tiles are different origins of the same contract; each tile
records `origin: "spec" | "ask"` so the two populations can later be unified by
a data migration, not a redesign.

---

## 16. Tables sort by header (founder ruling 2026-09-05)

**Every table on a tile sorts by clicking a column header.** This is a default
ability of a tile, not a feature a tile opts into. Code home: `table-sort.ts`
(the rules) and the answer `DataTable` in `AnswerVisual.tsx` (the chrome). Every
Ask-authored tile, every chat answer and every pulse preview table draws through
that one component and inherits sorting with no work.

Spec-authored tiles inherit it from the grammar (`table-sort-grammar.tsx`,
shipped 5-Sep): `DataTable` sorts any flat table on its own by reading each
cell's text out of the tile's `<tr>` elements, and the grouped renderers sort
INSIDE their groups — `SectionedTable` within each section (section headers stay
put; the top-N fold then shows the top N by the chosen column), `FacetedTable`
within each dimension, `RankedActionList` over the whole ranking before its fold
or pager (a row keeps its original rank number while sorted — the rank is
information, not a row counter). A tile adds nothing to get this, with three
rules:

* **Rows are plain `<tr>`/`<Tr>` elements.** A row drawn by a component
  (`<SkuRow r={r} />`) is opaque to the grammar unless the component is
  hook-free and marked `markPlainRow(SkuRow)`; never mark one that uses hooks.
  A row + drill-panel pair, or a colSpan cell, makes the table unsortable, by
  design — the shape is not a flat list.
* **Every table goes through `DataTable`.** A raw `<table className="gg-table">`
  gets nothing (the Web Flow tiles were converted 5-Sep). Pass
  `style={{ tableLayout: "fixed", minWidth: undefined }}` to keep a fixed layout.
* **Opt out only where rows are not peers.** `sortable={false}` is for a
  metrics-as-rows grid (`MonthlySnapshot`: turns vs GMROI vs aged% by a month's
  value is meaningless) and for a renderer that has already sorted inside its
  groups. It is not a way to switch the feature off on a table you find awkward.

The rules (`table-sort.ts` is their code form):

1. **Default is the engine's order** — the ranking the question asked for. It is
   never stored. "Reset to default order" drops the override; it is not "sort by
   column one".
2. **The click cycle is sort → reverse → default.** A number column sorts
   largest-first on the first click; a text column A to Z. There is no
   double-click meaning: a double-click fires the single click first, and it
   does not exist on a phone.
3. **Numbers sort as numbers.** Formatted cells ("₹48.02L", "12,400", "36.8%",
   "▼3%") are parsed; a ▼ change sorts as negative. Blanks and "—" sink to the
   bottom in both directions.
4. **Summary rows are not peers.** A Total / Average / Overall / Others /
   Network / All-stores row pins to the bottom under a heavier rule, in its own
   order, whichever direction. Detection is by label (whole word) or by
   structure (the row equals the sum of the rest in the sorted column). An
   average is only ever caught by its label, so an unlabelled average row is a
   build error — no reader can tell it from a peer.
5. **Memory is per person, per browser, per tile** (localStorage keyed by user
   id + board + tile), never on the board record. A sort must never change what
   another reader sees. Contrast the chart↔table flip, which IS board-wide.
6. **The footer names the state** ("Sorted by Web Sales, largest first · Reset
   to default order"). This is the one place a reset link is allowed under §7's
   "no reset button" rule: the state it undoes is named right beside it.
7. **A remembered column the refreshed tile no longer has is ignored**, silently,
   and the table falls back to engine order.

What goes IN a table so the sort stays honest (learned on the Monthly Channel
Performance tile, 5-Sep, where "L12M Total" sorted to the top and "L12M Monthly
Average" landed mid-list):

* **Label summary rows with the word**: "L12M Total", "Daily average", "Monthly
  average". Never "L12M" alone for a total; never an average hidden in a
  subtitle.
* **One grain per table.** Weekly rows and monthly rows as peers sort into
  nonsense; a daily average among monthly totals sorts last on largest-first and
  reads as the worst month. The other grain is a labelled summary row or a second
  table.
* **A running period is a peer and will sort low.** Mark it in the label —
  "2026-08 (MTD)" — so the low position reads as "partial", not "bad". §3 already
  forbids colouring it against a threshold.
* **Ratios get an overall row only if it is recomputed for the window**, never
  the mean of the rows. If you cannot recompute, leave the row out: the label
  rule will pin it, but it is still a lie.
* **Put the row label in a text column.** Leading with a rank number is fine —
  the label column is found — but a table with no text column has nothing to pin
  on.
* **Rank columns keep the engine's numbering** when sorted by another column. Do
  not renumber; the original rank is information.

---

## 17. Chart vs table (16-Sep-2026)

Complements §2's "choosing the mark" — this is the shape/size checklist once
you've decided a chart earns its place at all. Munim's chart rules, shared with
Claude's Data plugin chart skills so a chart built by a session and a chart
built by hand read the same way.

**The five allowed shapes, and what each is for:**

| Shape | For | Series / parts |
|---|---|---|
| **Line** | A trend over time — actual vs same-days-last-week, actual vs forecast | 1–3 series |
| **Bar** (vertical) | Comparing entities side by side | ≤ 8–12 entities; 2 series reads as grouped actual vs baseline |
| **Horizontal bar** | Ranking — many entities, or long labels (SKU names, store names) | Largest first |
| **Stacked bar** | Parts of one whole, per entity, at one moment | 2–6 parts (e.g. retail vs web) |
| **Stacked area** | Composition over time | 2–6 parts |

**Never:** pie, donut, 3D of any kind, a second (dual) y-axis — §2 already bans
this for the cumulative-line-vs-daily-bar case, and it holds everywhere else
too — or a baseline stacked in as if it were a part of the whole. A baseline is
a reference, drawn as its own line or a band (§2), never a stacked segment.

**Point limits — past these, roll up or switch to a table, don't shrink the
marks to fit:**

| Shape | Limit | Past the limit |
|---|---|---|
| Line | ~90 points | Roll up to weeks, or use a table |
| Vertical bars | 12 categories | Use a table |
| Horizontal bars | 25 entities | Top-N + a table for the rest |
| Stacked (bar or area) | 6 parts, 3 series | Fewer parts, or a faceted set |

**A table is the default** when the reader needs to read a number exactly, or
a row carries 3+ measures — a chart cannot show three precise numbers per
entity without turning into a table with extra steps. Reach for a chart only
when the point is the *shape*: a trend, a ranking, a composition.

**Drawing rules, once a chart is chosen:**

* **Bars start at zero.** A truncated axis is the fastest way to make a 2%
  move look like a crisis.
* **Categories sort by value**, largest first, unless there's a natural order
  the reader already has in their head — dates, hours of the day, weekdays.
  Don't re-sort a calendar.
* **Consistent scales across panels a reader is meant to compare side by
  side.** Two small multiples on different y-axis ranges cannot be compared by
  eye, which defeats the reason to put them side by side.
* **The title names the card; the insight lives in the summary line.** This is
  Munim's title rule (§10, "Titles are what the thing is") — a chart does not
  get its own exception for an "insight title" ("Sales are down 8%" as the
  title). Name the card, say the insight in the legend or the stat line under
  it.

**Print.** Every board's "⋯" menu carries **Print / Save as PDF** under its
Export group (`window.print()`, `@media print` in `index.css`, the runtime
preparation in `src/lib/print-prepare.ts`). The rule for what prints:
**controls are chrome and never print; content does.** Content is the board
title, its data-as-of line, and every tile's title, subtitle, legend, action
line and full table or chart — the same thing a reader scrolls past on
screen. Chrome is the sidebar, the top bar, any open Ask dock, panel or pill,
the product tour, and every tile's own controls — filter switches, ± outline
toggles, disclosure chevrons, the sort footer, "show more"/pager footers, the
"⋯"/rename/Ask/pulse/refresh/remove buttons — each carrying the same
`[data-no-print]` marker the sort footer and Ask's own card-to-PDF export
already used. A new control gets the marker the day it is written; a new
tile shell gets `data-print-tile`.

*Print mode.* Before the browser lays the print out, the document enters
print mode (`html[data-printing]`): the board's page wrapper
(`data-print-page`) takes the printed column's width — the `@page` box read
from `index.css` through the CSSOM, never a paper size assumed in code — and
tables get their print typography. Everything below is then measured on
screen exactly as it will print, for Ctrl+P (synchronously in `beforeprint`)
and for the menu print (which also waits for tiles, images and charts).

*Page breaks* follow the board's real structure, not a blanket `avoid`
(which is what produced the first print's fifteen blank sheets): a tile that
fits a sheet — measured at no more than 85% of the page's content height —
prints unbroken and begins on a fresh sheet if it has to; a taller tile
flows; a tile's header never sits alone at the foot of a sheet, its legend
and action line never alone at the head of the next; a section band is never
the last thing on a sheet; a section-header row keeps its first rows; a
table row never splits, and a long table repeats its column header on each
sheet.

*Fitting the sheet.* Cells may wrap — a number carries no space, so it never
breaks; headers, names and notes fold — and each table is measured against
its own container: one that fits keeps full size, one that still overflows
is scaled by exactly its container-over-content ratio (`--print-table-zoom`),
so the widest column always lands inside the card. Charts scale to the
column through their SVG `viewBox`; in print mode they re-measure at that
column first, so the menu print scales them ~1×. Lazy SKU thumbnails are
loaded before the dialog opens, and deferred tiles mount. The page always
prints in the light palette, even from a dark-theme screen. The suggested
filename ("<board> — Munim — <date>") comes from `document.title` and is
honoured by Chrome's own *Save as PDF* destination; the *Microsoft Print to
PDF* printer names the file itself.

---

## 18. The board header and its "⋯" menu (founder review 16-Sep-2026)

**The header is two blocks, stacked.** Title block first — kicker, board
name (with the inline rename pencil), description capped at two lines and
~820px. Then ONE status row: the data-freshness line on the left, every
control hard right on the board's content column — the "⋯" menu and the Ask
Munim glyph, both 33px, on the same optical line as the freshness text. The
controls never sit in a column beside the title: that column steals width
from the description, puts the freshness line on the description's baseline,
and, the moment the header wraps (Ask dock open, any phone), leaves the
controls floating mid-width. Code home: `BoardHeader` in `BoardChrome.tsx`.

**The "⋯" menu is three groups, each a different kind of thing**
(`BoardOwnership.tsx`):

| Group | What it is | Items |
|---|---|---|
| Status (top, a label) | What the board IS | Owned by … · Public / Private |
| This board | Actions on the board record inside Munim | Make private / public (editors, not built-in boards) · Transfer to… (editors) · Duplicate to my boards (everyone) |
| Export | Actions that take the rendering OUT of Munim | Print / Save as PDF |

The verb and the destination are in the label: *Duplicate to my boards*
makes a board, *Print / Save as PDF* makes a file, and they are never in the
same group — "Save a copy" beside "Save as PDF" read as one action. Rename
lives on the title, pin and create-pulse in the sidebar's per-board row menu;
neither belongs here. There is no board-wide Open / Collapsed control any
more: a grouped tile's own ± toggles and its design defaults are the control
next to what it drives (§7).
