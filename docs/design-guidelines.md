# Design guidelines — boards and tiles

Written because tiles are increasingly **generated on the fly** (from an Ask answer, or by
an agent composing a board). A generated tile cannot ask a designer what size its heading
should be. These are the rules it has to inherit.

Every rule below came from a real defect found in review, and each one names it.

> **Scope.** This doc is the *implementation law* — how a tile is built in React:
> the size ladder, `StatusBadge` tones, motion, confirmations, `.num` formatting.
> The *design law* — how a board should read (marks, comparisons, colour as a
> verdict, density, phone layout, aggregate-first sourcing) — lives in its
> companion, [`BOARD-DESIGN-GUIDELINES.md`](./BOARD-DESIGN-GUIDELINES.md). Where
> they touch (the size ladder, tokens, the empty state), this doc owns the pixel
> and the companion owns the reading.

---

## 1. Chrome is never louder than data

The one rule everything else follows from. A tile exists because of a number. Titles,
section labels, status chips and board names are **navigation** — the reader already knows
where they are. If any of them outweighs the figure underneath, the tile is wrong.

**Concretely, the size ladder on a board:**

| Role | Size | Weight |
|---|---|---|
| Kicker (`Product · board`) | 11px | 600 |
| Board title (h1) | `clamp(21px, 2vw, 27px)` | 600 |
| **KPI value** | **29px** | **600** |
| Tile title | 14px | 600 |
| Tile subtitle | 11.5px | 400 |
| Table header (`lg`, standard) | 12.5px | 700 |
| Table cell (`lg`, standard) | 14.5px | 400 |
| Table header (`sm`, dense exception) | 11px | 500 |
| Table cell (`sm`, dense exception) | 13px | 400 |

The board title sits **below** the KPI value on purpose.

> **Defect this fixes:** the board `h1` was 38px against 29px KPI values — a static
> navigation label 31% larger than the live numbers, then a 2.7× drop to 14px tile titles
> with nothing in between, which made everything below it look crushed.

**For a generated tile:** small label → metric → supporting context. Never two large text
elements competing in one card.

### 1a. Table density: `lg` is the standard, `sm` is the deliberate exception

Every board and pulse table reads from the same two-tier ramp — `Th`/`Td`/`MetricCell`
in `features/boards/components/BoardChrome.tsx`, prop `size?: "sm" | "lg"`, **defaulting
to `"lg"`.** Omit the prop and a new tile gets the standard for free; the whole point is
that nobody has to remember to opt in anymore. This flipped 1-Sep-2026 — it used to default
to `"sm"` and `"lg"` was a one-tile trial (the Sales snapshot card). It is now proven
across every tile on the Sales Deep Dive board, including a 15-column date grid and
several 8–10 column tables with stacked multi-line cells.

**Reach for `size="sm"` only when the tile is genuinely too crowded at `lg` — judged by
building it and looking, not by a column count guessed in advance.** Two situations
where that actually happens:

1. **A wide date-per-column or hour-per-column grid** where the column count runs well
   past ten and every cell is a compact single value (the store-by-day grid is the
   sanctioned example in [`BOARD-DESIGN-GUIDELINES.md`](./BOARD-DESIGN-GUIDELINES.md) §4)
   — `lg`'s tighter padding buys back the width these need.
2. **A table where several data-bearing columns each stack more than one line** (a
   value + a delta + a share, not just a value + a muted note) AND the column count is
   already high — the compounding of "many columns" and "many lines per cell" is what
   actually runs out of room, not either alone. A 9-column table of single values reads
   fine at `lg`; the same nine columns each carrying three stacked lines will not.

A wide free-text column (a "Read"/"What worked" prose cell) is not on its own a reason
to drop to `sm` — give it its own smaller inline `fontSize` if it needs to stay compact
next to `lg` numeric siblings (see `ProdSkuMaturityTile`'s Read column), the same way a
section-header or drill-down sub-row keeps its own fixed small type regardless of the
table's size (see `SectionedTable.tsx`'s `SectionHeaderRow` and `FacetedTable.tsx`'s
dimension-total/top-SKU rows) — those are a different row/cell KIND, not the tile's
primary data density, and they intentionally sit outside the `sm`/`lg` ramp entirely.

**If you hand-roll a `<td>`/`<th>` instead of using `Td`/`Th`, you have opted that cell
out of this system silently** — it will not track a future default change and will drift
from its row's siblings the moment they do (this happened twice: a product-row's SKU
cell, and an inventory-row's indented first cell, both fixed 1-Sep-2026). Route every
data cell through `Td`/`Th`/`MetricCell`, even one that needs unusual padding — pass
`size` through rather than reimplementing the ramp.

---

## 2. Status colour is tonal, never solid

Use `StatusBadge` from `features/boards/components/BoardChrome`. Do **not** use
`components/ui/badge` on a board tile.

```tsx
<StatusBadge tone="positive">active</StatusBadge>
<StatusBadge tone="warning">9d overrun</StatusBadge>
```

Tones: `neutral` `positive` `warning` `negative` `accent`.

A tonal badge is a **12% tint of the same token as its text**, so the pair can never
desynchronise across themes. Solid fills are reserved for a single primary action per
screen — never for a state label.

> **Defect this fixes:** the drop selector used `variant="default"` and
> `variant="destructive"`, filling `active` and `9d overrun` with full-strength accent and
> red. Two solid red chips made a one-word status the loudest thing in a card whose point
> was the sell-through percentage below it.

---

## 3. Names come from the record, not the page

A board's title is whatever `board.title` says. Pass `slug` to `BoardHeader` and let it
resolve; use the literal `title` prop only as the loading fallback.

> **Defect this fixes:** three pages had drifted from their board records — the sidebar
> read "Product Drops", "Store Intelligence" and "Campaigns" while the pages read
> "Collection Drops", "Store vs Store" and "Campaign Readout". Each page had hardcoded its
> own `h1`, so renaming a board only renamed half the app.

---

## 4. Motion: fade and scale, never travel

Dialogs and popovers **fade in with a subtle scale** (98%, 150ms). Nothing slides across
the screen for a small action.

Panels docked to an edge (a right-hand `Sheet`) may enter from **their own edge** — that is
a different, intentional pattern.

> **Defect this fixes:** `dialog.tsx` and `alert-dialog.tsx` carried shadcn's default
> `slide-in-from-left-1/2` + `slide-in-from-top-[48%]`. Combined with the `-50%` centring
> translate, every dialog in the app flew in diagonally from the upper left, which read as
> unrelated screens being layered rather than a contextual action opening in place.

---

## 5. Never state something the system cannot deliver

A label describes what will actually happen, not what a flag says.

> **Defect this fixes:** pulse status was read straight off `enabled`. A pulse with no
> subscription-backed card never sends, however enabled it looks — so "Active" promised a
> WhatsApp message that would never arrive. Status is now derived
> (`scheduled` / `paused` / `draft`) and a pulse that cannot send reads "Not scheduled".

Applies to generated tiles too: if a metric could not be computed, say so. Do not render a
confident zero.

---

## 6. Confirmations are in-app, and they name the thing

Destructive actions use `AlertDialog` in the product's own language, naming the object and
the consequence. Never `window.confirm` — it renders the browser's chrome, not ours, and
inside an embedded preview it carries the host's own framing.

```
Delete pulse?
This will permanently remove Morning Network Pulse and its schedule.
2 recipients will stop receiving it.
                                        [ Cancel ]  [ Delete pulse ]
```

---

## 7. One interaction, one entry point

If a control already exists in the context it belongs to, do not add a second trigger in
the global header.

> **Defect this fixes:** the top bar and the sidebar BOARDS header both dispatched the same
> board-browser event, so one interaction had two triggers on every page — including Ask,
> where a board search competes with the conversation for attention.

Global header = truly global. Everything else lives inside its own context.

---

## 8. The digest is the chat rendition

An answer card in the Pulse Digest renders EXACTLY what the Ask Munim conversation
rendered — same component (`AnswerVisual`), same prose, stats, chart, and table. The
digest is not a re-projection, a summary, or a redesign of the answer; only WhatsApp
gets an adapted layout (wa-adapt, content and density only). If a rendition change is
wanted, it is made in the chat's own components and both surfaces move together.

Two corollaries:

- **No bespoke digest renderers for answer cards.** The `answer:chat` renderer mounts
  the chat's component; a second rendition of the same answer is drift by construction.
- **A card never replays the story of its creation.** Sentences about registry matching,
  proposals, approval flows, or what "was not gathered in this run" are creation-time
  chat talk. They are stripped when the answer becomes a card
  (`answer-card-meta.ts::stripCreationMeta`) — the daily card carries data, plus at most
  one brief bottom note (e.g. "Numbers as of \<date\>").

> **Defect this fixes (29-Aug):** answer cards stored a headline re-projection the digest
> board could not draw ("This card has no renderer"), while the card title carried the
> whole narration sentence — including "No registered pulse report matches this custom
> multi-metric… specification", replayed every single day. Abhishek: "I really don't want
> to make any changes in what people see in the AskMunim response and what they see in
> the digest. Let that be the same."

---

## Checklist for a generated tile

- [ ] Small label → metric → supporting context; only one large text element
- [ ] `StatusBadge` with a tone, not a filled `Badge`
- [ ] Value uses `.num` (mono numerals) and `inr()` / `num()` / `pct()` formatting
- [ ] Title ≤ 14px; never competes with the value
- [ ] Table cells go through `Td`/`Th`/`MetricCell` — no hand-rolled `<td>`/`<th>`
- [ ] Table density is `lg` (the default — just omit `size`) unless it's genuinely
      crowded (§1a); if `sm`, say why in a comment
- [ ] Wide content scrolls inside the card (`overflow-x-auto`), never widens the page
- [ ] Missing data renders an explicit empty state, not a zero
- [ ] Both themes checked — all colour via `var(--…)` tokens, no literal hex
