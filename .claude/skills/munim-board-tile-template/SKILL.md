---
name: munim-board-tile-template
description: How to create or change a tile (template) on a Munim board. Use whenever adding a tile to any board, building a new board from tiles, changing a board's heading/subtitle/sections, or porting a mockup tile into the app. Enforces the single-source rules — board chrome from the board record, comparison windows from the shared row grammar, tile specs through the card contract — so a change is made in ONE place, never per-tile.
---

# Munim — board tile templates

Repo: `C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim`

## Spec-driven boards — the standard from board three onwards

A new built-in board is a **spec object, not a page**. The spec lives in
`artifacts/api-server/src/features/boards/board-specs.ts` — every tile has a
stable KEY (`boardSlug:tile-name`), title, subtitle, the QUESTION it answers,
a `vizKind`, the action line, legend (first sentence visible, rest folds), and
NAMED GAPS (guideline 1.3). Three consumers read the same spec: the board
detail API ships it; `SpecBoard.tsx` renders it generically (no copy in page
code); `resolveContext` lists its tiles to Ask Munim by key. To add a board:
spec object + seed entry in `board-store.ts` + (only if needed) a new vizKind
renderer registered in SpecBoard's `VIZ` map + a v3 data endpoint. The Hourly
sales deep dive (`sales-hourly`) is the reference implementation. Design law
for every card: `docs/BOARD-DESIGN-GUIDELINES.md` in the handoff (part-vs-part
comparisons only; colour is a verdict past a threshold, never a series
default; every card ends in an action; state gaps on the card).

A board is: **one heading + a stat band + tiles grouped under section headers**. Every
tile is an instance of ONE shell with a spec'd body. Nothing on a tile is hand-copied
from another tile; if you are copying, you are creating drift — stop and extract.

## The single-source rules (check before writing any code)

| Thing | Its ONE home | Never |
|---|---|---|
| Board title / subtitle / section | `board` row in the DB (`board-store.ts` seeds it; `BoardHeader` resolves it by slug) | Hardcode a title/subtitle/askLabel prop on a page. The `title=` prop is a load-flicker fallback only — it must equal the seed, and `askLabel` must not exist as a separate string. |
| Comparison windows ("yesterday", "last 7 days", month rows…) | The shared row-grammar module (`features/boards/lib/windows.ts` once ported; until then `board-kpis.ts` window helpers) | Define a window list inside a tile. Two lists that are meant to be identical will drift; one list cannot. |
| Tile shell (title, subtitle, actions, Ask/pulse buttons, action footer) | `TileCard` in `BoardChrome.tsx` (system tiles) / `AnswerTile` in `Board.tsx` (ask tiles) — converging into one shell is the standing goal | Build a bespoke card div. New tile kinds get a `vizType`, not a new shell. |
| Filter placement (channel / window / store switches) | `TileControls` in `TableGrammar.tsx` — portals into `TileCard`'s header slot so filters sit top-right on the title line (guideline 7) | A hand-rolled `<div className="flex …">` in the tile, or a full-width bar under the header. Use `inline` only for a control that drives a sub-section, not the tile. |
| Tile content spec | `cardSpec` jsonb on `board_card`, shaped by `board-card-contract.ts` (v1) | Free-form JSON. The contract validates uniform row keys, numeric chart values, real dictionary metrics. |
| Enforceable card rules (title-is-a-name cap, chart-only-when-asked, baseline placeholder, column/row caps) | `artifacts/api-server/src/features/ask/card-rules.ts` — constants re-exported from `@workspace/board-grammar` so the web's `card-shape.ts` reads the same numbers | A second copy of a threshold or regex per surface (design-review prompt, answer prompt, render-time gate) — they must all read from this one module. |
| Numbers | Executable `MetricSpec` in `semantic-layer/schema.ts` → `POST /data/metric`, or an existing `/api/...` endpoint | Computing in the component, or fabricating. Numbers are computed by code, never authored. Any metric beyond a plain SUM/AVG (i.e. almost any board-tile number) needs the full `munim-add-metric` checklist — Python function + registry entry + (if it has a target) `business_targets.csv` + schema.ts entry, all four, every time. |
| Repeatable/schedulable visualizations | `metrics-registry.ts` entry (R8 Store Scorecard is the model) | A frozen answer card for something meant to re-run on live data. |

## Creating a new tile — the procedure

1. **Name the question, not the answer.** The tile title is the question it answers,
   ≤80 chars ("Stores · worst first vs baseline", not answer prose).
2. **Define every number** as `metric | table | aggregation | filters | window | format`.
   If a metric doesn't exist in `semantic-layer/schema.ts`, add it there (or mark
   `not_computable` with a reason) — follow `munim-add-metric` for the full checklist, not
   just this schema.ts step; an algorithmic board number needs the Python registry side too.
   New CSV columns go to `data/` + `semantic/manifest.py`.
3. **Pick windows from the row grammar** — never invent a window. If the tile needs a
   window the grammar lacks, add it TO the grammar so every card gets it.
4. **Choose a `vizType`** (`kpi | table | chart`) and emit a spec the card contract
   accepts: uniform row keys on every `tableData` row, numeric chart values, ≥1 real
   dictionary metric, `sourceQuestion` set (that's what ↻ refresh re-runs).
5. **End the tile in an action.** Every tile carries a one-line "→ what to do with
   this" footer. A number with no question attached is decor.
5a. **Every metric the tile visibly shows gets defined in `legend`, not just the
   newest one.** Found 2026-08-31 on `inventory-aging:scorecard`: the legend had only
   ever explained 2 of 6 columns (Aged, GMROI) — Stock-out rate, Frozen capital, Days
   of cover, and later Avg stock age were shown with no definition anywhere, silently,
   since the tile's creation. `legend[0]` is always visible (keep it short — cadence/
   framing); `legend[1]+` folds behind "How this is measured" (users click for it, so
   density there is fine — one sentence per column, plain, no need to trim). When you
   add a column to a table-shaped tile, re-read the WHOLE legend, not just whether your
   own new metric needs a mention — a tile audit before this happened would have caught
   the pre-existing gaps too.
6. **Register, don't fork:** if the tile should be schedulable on WhatsApp or
   plannable by Ask Munim, it's a `metrics-registry.ts` entry, not only a board card.

## Design law (from the accepted Sales-board mockup)

- **Colour is the exception.** Delta colouring only beyond thresholds (≈ warn ≤ −3%,
  bad ≤ −8%, good ≥ +5%). A healthy board is mostly ink-black.
- **A metric and its expectation share ONE cell, stacked** (`main` + muted sub-line),
  never two columns.
- **Dates are rows, never columns** — except a day-by-day grid where the grid is the point.
- **One definition per comparison** — a row labelled "Last 30 days" means the same
  thing on every tile of the board.
- **Ratios are never averaged or totalled** (margin, ATV recompute per window).
- **Tables over charts**; charts that exist are drawn per-breakpoint, never scaled.
- **Design tokens only** (`--surface --ink --mut --acc` …), status colours tonal not solid.
- Size ladder: KPI 29px > tile title 14px > subtitle 11.5px > table header 12.5px > cell
  14.5px (`Th`/`Td`/`MetricCell`'s `size="lg"`, the default since 1-Sep-2026 — omit the
  prop). Drop to `size="sm"` (header 11px, cell 13px) only for a genuinely crowded table
  — a wide date/hour grid, or several columns each stacking multiple lines. See
  `docs/design-guidelines.md` §1a.
- **Missing data is an explicit empty state** ("Waiting on yesterday's numbers"), never a blank.
- **Tables sort by header, by default.** Every table goes through `DataTable` (BoardChrome)
  or one of the grammar renderers — never a raw `<table>` — and inherits header sort with
  no work, provided its rows are plain `<tr>`/`<Tr>` elements (a hook-free row component
  needs `markPlainRow(...)`). `sortable={false}` only for a metrics-as-rows grid. Summary
  rows (Total / Average / Whole / Others) carry the word in their label so the sort can pin
  them; one grain per table (no weekly rows among monthly); a running period carries
  "(MTD)" in its label. `docs/BOARD-DESIGN-GUIDELINES.md` §16.

## Long lists — the pagination rule (founder, 3-Oct-2026)

The demo catalogue is small; a real one is not (PilotStore: ~180 categories,
4,000 SKUs, dozens of tag / option values). Any list whose length follows the
catalogue must be designed for the big case.

- **Rule.** A board table with **more than 20 data rows** (`TABLE_PAGINATE_OVER`)
  pages: page 1 is the **top 10** (`TABLE_PAGE_SIZE`) by the tile's ranked
  measure — or by the header sort the reader picked — with numbered controls
  (‹ 1 2 3 … 18 ›) and "11–20 of 180 rows". 20 rows or fewer: shown whole.
  Summary rows (Total / All … / Others, or a `Tr emphasis` row) never count
  and stay on every page. Constants: `@workspace/board-grammar`
  (`card-rules-constants.ts`).
- **It is ONE shared behaviour — do not page a tile by hand.**
  - `DataTable` (BoardChrome) pages any flat body inside a `TileCard` on its
    own, AFTER its header sort (so a sort ranks the whole list, not one page).
    An open drill row pages with its row. Pass `pageKey` when a tile control
    re-selects the rows (channel, window) so the pager returns to page 1;
    `paginate={false}` only where a renderer owns its population's paging.
  - Grouped renderers page per group with the same pager:
    `SectionedTable` (the flat rows and each OPEN section; a collapsed section
    keeps its top-5 fold) and `FacetedTable` (each attribute dimension).
  - `RankedActionList` keeps its two modes: `paging` (reference rankings —
    same `TablePager`) or `fold` (action lists ranked by ₹, small tail behind
    "+ show N more under ₹X"). Never both.
  - The pager is `features/boards/components/TablePager.tsx` (`TablePager`,
    `planPages`, `pageGroup`, `GroupPagerRow`). Never a second pager.
- **Pulse cards cannot page.** A card list caps at the top `ROWS` (10–12) by
  its measure, drops ₹0 rows, and says what it left out ("+K more", "TOP 12
  OF 180"). Never a card that grows with the catalogue.
- **Drop the dead tail.** A value / category / SKU with no sales in the
  tile's window is not a peer of the ones that sold: drop it (say how many in
  the header note) or sort it last. FacetedTable drops unsold attribute values.
- **Before adding a list tile, ask:** what is one row, and how many can there
  be on a 4,000-SKU, 200-category catalogue? If the answer is "unbounded",
  the endpoint should still return the whole ranked list only when the
  browser needs it to sort; cap server-side (`LIMIT`, `.head(n)`) when it
  does not.

Per-tile decisions (3-Oct-2026 review) live in `docs/features/boards.md`,
"Long lists".

## Channels — Overall, and what it breaks into

Never hardcode "Overall / Retail / Website". The channel model
(`@workspace/board-grammar` `salesChannelModel`; web `features/boards/channels.tsx`
`useChannelModel` / `useMetaChannelModel` / `OverallNote`; API
`brandChannelModel()` in `lib/brand-profile.ts`) derives the channels from the
stores that carry sales. One channel → Overall alone plus the note
("Overall = Online store (Shopify), the only channel connected"); several →
Overall plus each, named from the data; legacy → Retail stores + Website as
always. A tile with a channel switch hides the switch when it would have one
option. Rule and keys: `docs/features/boards.md`, "Channels".

## Changing board chrome (heading, subtitle, section, order)

Edit the **board record** (seed in `board-store.ts` for system boards — note the seeder
is insert-only, so an existing DB row needs a one-off `PATCH /api/boards/:id` or
migration). Do NOT touch tiles: if renaming a board requires editing more than the
record (+ at most the fallback prop and slug key), the page has drifted — fix the
drift as part of your change and note it.

## Phone layout (founder review, 20-Nov-2026)

Every tile must pass `docs/BOARD-DESIGN-GUIDELINES.md` §9.1 on a 375px phone.
You get it for free by building on `TileCard`, `DataTable`, `SkuCell`,
`KpiBand` and `features/boards/lib/phone.ts`:
- never wrap a tile body in your own `overflow-x-auto`, because `DataTable`
  already scrolls the table alone;
- gate value labels on marks with `useMarkLabels(markCount)` and size plots
  with `usePlotHeight`;
- pick a chart's unit from its own marks, not from the day total;
- write "tap", never "hover", and owner dates ("19 Nov"), never ISO;
- put `gg-chips` on every filter chip row (one line each on a phone);
- write grid minimums as `minmax(min(Npx, 100%), 1fr)`, never a bare px;
- give anything inside a tile body the tile's `px-4 md:px-5` padding;
- make every tappable chip or row button at least 36px tall on a phone (`min-h-9`);
- take colours from the tokens (`--ink`, `--mut`, `--mut2`, `--rule`, `--rule2`), never a hex;
- when a button changes a row's state (subscribe, mute, flag), change the row in place and don't move the page.
- never disable pinch-zoom; a form field on a phone is 16px (the shared CSS does it, don't override it smaller);
- a new route family gets a parent redirect (like `/boards` → `/boards/actions`), so no trimmed URL hits a 404.

## Verify before pushing

- `pnpm --filter @workspace/api-server run check` (typecheck) and board tests.
- In the browser (`/munim-dev-loop`): tile renders on the board, ↻ refresh works,
  the tile's Ask-glyph opens `/ask` with `ctx=tile` and "Update tile" round-trips.
- Contract check: add the tile, reload — the row keys render as columns, not raw JSON.
- Phone check at 375px: the page does not scroll sideways, and swiping the
  tile's table moves nothing above it.
