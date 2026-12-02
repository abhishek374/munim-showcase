# Handoff: Board Studio — docked Ask Munim on a board (B5)

## How to run this with Claude Code
1. Drop this folder into the Munim repo (suggested: `docs/design/board-studio/` — same pattern as the existing `docs/design/pulse-create-step/`), commit it to a feature branch.
2. Open the prototype (`Board Studio.dc.html`) in a browser first and click through: dock modes, tile Munim icon → Focus, Verify & preview → Approve, history/⋮ popovers. You review; Claude Code implements.
3. Start Claude Code at the repo root and prompt roughly:
   > Implement the B5 Studio view specced in docs/design/board-studio/README.md. It is a design reference, not code to copy — build it in the existing React app: dock beside `/boards/:id` (features/boards), route chat through the existing `askQuestion()` entry point (features/ask — keep its signature), reuse AutoGrowTextarea and the COMPOSER_HINTS rotation with a dock-specific hint list. Respect every "Decisions" bullet. Work in slices and stop for review after each: (1) dock shell + reflow, (2) tile Munim affordance + Focus mode, (3) edit lanes + verify→preview→approve, (4) history/menu/long-context banner.
4. Slice-by-slice is the important part — approve each PR-sized chunk against the prototype rather than accepting one big diff. Point it at `docs/features/ask.md` and `boards.md` ("Important behavior — do not change" sections) as guardrails.
5. Out of scope for the build: the prototype's top toolbar mode toggle (comparison tool only), and the backend summarization job (spec it as an interface; the banner can ship against a stub).
6. **Asking the design side questions:** there is no live channel between Claude Code and the design agent. Use the repo as the channel — tell Claude Code to append anything ambiguous to `docs/design/board-studio/OPEN-QUESTIONS.md` (one question per bullet, with the README section it concerns) instead of guessing. This design project tracks the same repo; on the next sync the design agent reads that file, answers inline (or updates the prototype), and commits back. Slow-loop, but every question and ruling stays versioned next to the spec.

## Design intent — why it is shaped this way
The rationale behind the spec, from the design sessions; if an implementation detail fights one of these, the intent wins:
- **The conversation belongs to the board.** Each board has its own Munim thread(s) that persist with the board and reopen with it — not one global chat that happens to know about boards. The thread carries every tile's tag; tile events (edit, remove) land IN the conversation as events, so Munim never re-references a ghost tile. History, memory, and the 7-day/30-day retention policy are all per-board.
- **Page context is total and free.** The dock knows the whole page (spec, tiles, windows, tiers, snapshot version) because the board IS a spec — no scraping, no partial context. That's why suggestions can be board-specific and why "make the funnel tile weekly" resolves by name.
- **The board is the single artifact.** No mockup layer, no preview render in chat that duplicates queries. Cheap iteration happens on text (plan card, pending-edit card); expensive computation happens once (verify), and its result is shown on the tile itself in Focus.
- **The main board never lies.** It never displays an unverified or unapproved state, and it only re-tiles twice per session (dock open, approve). All intermediate states live in the dock or in Focus.
- **Approval happens where judgment happens.** You approve on the tile because the tile is the thing being judged — chat only points to it.
- **Two lanes because two costs.** Cosmetic ops are free and undoable inline; structural ops change the numbers, so they verify first and version the spec. Rollback after approve is a version move, never an inline undo.
- **The dock is a studio member, not a widget.** Same Ask Munim brain as `/ask` (one `askQuestion()` entry point), different posture: board-change suggestions instead of data-question starters, edit cards instead of answer cards.

## Overview
The Studio view from the Board Studio plan (§4 stage 3): Ask Munim docked on an existing board page, used to edit that board conversationally. Covers the closed launcher, the docked panel, three dock layout modes, the two edit lanes (cosmetic-direct / structural-confirm), and the verify → preview → approve flow for structural edits.

## About the design files
`Board Studio.dc.html` is a **design reference built in HTML** — an interactive prototype showing intended look and behavior, not production code. Recreate it in Munim's existing React app using the component registry, SpecBoard renderers, and existing tokens. The prototype's mock board (web funnel) is stand-in content; the studio chrome is the deliverable.

## Fidelity
**High-fidelity** for chrome, colors, type, spacing, and states. The board tiles behind the dock are **low-fidelity stand-ins** — real boards render via the registry.

## Decisions (ruled in review, 30 Aug)
1. **Dock mode: Reflow is the shipped default.** The dock owns a 380px right rail; the board grid reflows (`auto-fit minmax(330px, 1fr)` steps 3→2→1 columns — tiles never squash). Overlay exists only as small-screen behavior. The 3-mode toggle in the prototype is a comparison tool, NOT shipping UI.
2. **Focus mode is automatic, not chosen.** Entered when an edit is tile-scoped: clicking the tile's Munim icon, or a chat message that resolves to one tile. Never for board-level asks. Rest of the board collapses to a left thumbnail rail (112px); "← Back to board" always visible at the top of the rail — Focus must never be a dead end.
3. **Structural lane is verify → preview → approve** (not apply-then-verify). Munim recomputes through the metric executor first; the verified result renders **in place on the tile in Focus mode** (never on the main board); approval happens **on the tile**, not in chat. The main board never displays an unverified or unapproved state, and only re-tiles twice per session: dock open, and approve.
4. **No inline Undo after approve.** Rollback is a spec-version pointer move ("undo that" in chat). Cosmetic ops keep their inline Undo chip (they apply immediately).

## Screens / states

### 1. Closed launcher (bottom-right, fixed)
Pill: 1px `#d3cbbd` border, `#fffdf9` bg, radius 24px, padding 8px 14px 8px 9px, shadow `0 8px 22px rgba(34,32,29,.14)`, slow pulse ring animation (3.2s, `rgba(179,39,27,.28)` → transparent).
Contents: 30px circular Munim glyph badge (cream `#f7f4ef` bg, 1px `#e7e1d6` border, glyph `#b3271b`) + label 12.5px + optional red count chip (`rgba(179,39,27,.1)` bg, 20px radius).
Four states (all in the prototype's "Launcher, closed" row): icon-only idle · labelled "Ask Munim" · "2 things need you" + 7px red dot (fed by the board's "What needs you today" panel) · tile-context "Edit “<tile>”" (shown after hovering/selecting a tile).

### 2. Dock (open, Reflow)
380px column (tweakable 300–480), `#fffdf9` bg, 1px `#d3cbbd` left border, flex column:
- **Header** (13px pad): 22px Munim glyph badge + "Ask Munim" 13px/600 + close ✕.
- **Context chip**: "In context: <tile or Whole board>" — 11px, `#f2eee7` bg, red 6px dot. Thread context carries every tile's tag.
- **Messages**: user bubbles right-aligned, `#22201d` bg, radius 12/12/4/12; Munim replies plain text 12.5px `#3d3a35`.
- **Proposed edit card (structural)**: `#fffdf9`, 1px `#d3cbbd`, radius 12. Header "Proposed edit · structural" + amber chip "not yet verified". Body = key→value diff rows (`Grain: ~daily~ → weekly`). Footer buttons: primary dark **Verify & preview** + Discard.
- **Status chips**: previewing = amber "✓ Verified — previewing on the tile. Approve it there."; applied = green "Funnel tile is now weekly · spec v4 → v5. Say 'undo that' to move back a version."; cosmetic applied = green chip with inline **Undo**.
- **Composer**: quick chips (Add a tile · Change the window · Explain this tile) + input row.

### 3. Focus mode
Left rail 112px: "← Back to board" button (dark, 11px) then one thumbnail card per tile (title 10.5px + placeholder bar; active = 1px `#22201d` border). Right: the focused tile full-size in a card with a 2px `rgba(179,39,27,.4)` outline ring.
Tile badge cycles by edit step: red EDITING → amber "PREVIEW · NOT ON THE BOARD" → green "APPLIED · SPEC v5" (10px uppercase, .08em tracking, tinted bg).
Preview state renders the **proposed** tile (recomputed data) plus an approval banner under it: amber-tinted (`rgba(154,98,18,.07)` bg, `.28` border), copy "Verified to the rupee against the metric layer. Looks correct?", buttons **Approve** (green `#1f6b4f` fill) and **Discard**.

### 4. Tile affordance (on every board tile)
26px circular icon button, top-right of tile header: Munim glyph 13px in `#b3271b`, 1px `#d3cbbd` border, `#f7f4ef` bg; hover = `rgba(179,39,27,.09)` bg + red border; tooltip "Edit with Munim". Clicking enters Focus with that tile in context. (Remove is owner-only, later — lands in the conversation as an event per the plan.)

## Interactions & behavior
- Dock open/close: board pane transitions padding/width `.28s ease`; grid reflow is pure CSS (`auto-fit`), no JS measurement.
- Cosmetic ops (rename, chart↔table, reorder, colour-within-theme): typed ops, apply immediately, inline Undo, no recompute.
- Structural ops (grain, window, new metric/tile): pending card → Verify & preview (recompute + parity check) → Focus preview on tile → Approve writes spec vN+1 and regenerates the snapshot → board reflects it on return.
- Discard at any step returns to the pending card; nothing touched the board.
- SAMPLE tier is sticky: a grain change does not alter honesty tiers; the tile's sample footnote persists in preview.

## Dock chrome, context, and history (added 30 Aug)
- **Header actions** (right side, borderless icon buttons, hover `rgba(34,32,29,.06)`): history clock → popover listing this board's past threads (title + age, `num` tabular ages) with footer note "Threads older than 30 days are summarized into board memory, then archived"; ⋮ overflow → "Instructions for this board…", "Download transcript", divider, "Summarize & clear thread". (Pattern reference: the Claude M365 sidebar; do NOT copy Logout — auth lives in the app shell, the dock never carries account actions.)
- **Page context is total and automatic.** The dock opens knowing the full page: board id + title, every tile's spec (title, template, window, grain, honesty tier), applied filters, snapshot version. Shown to the user as the opening context card ("Munim can see this page in full…"). Board edits AND open data questions are both in scope — the board context narrows suggestions, not capability. Route both through the existing `askQuestion()` entry point (see `docs/features/ask.md` — single entry point, keep its signature) with a board-context envelope, rather than a second ask service.
- **Suggestions are surface-specific.** The dock's chips are board-CHANGE suggestions derived from the board's own state (grammar nudges, stale windows, frequency-ordering violations — e.g. "Move campaign split up — it's your fastest-moving number"), labelled with the Munim glyph: "CHANGES MUNIM SUGGESTS FOR THIS BOARD". The `/ask` page keeps its data-question suggestions; do not share the suggestion source between surfaces.
- **Composer matches the real Ask composer** (`features/ask/pages/Ask.tsx` + `composer-hints.ts`): rounded-14 bordered card, borderless 13.5px input, rotating teaching placeholders (board-scoped set, e.g. "Describe a change to this board, or ask it anything…"; after an applied edit: "Reply, or /skillify to save this edit as a reusable skill"), bottom row inside the card: + (attach/context), mic, send ↑ right-aligned. Reuse `AutoGrowTextarea` and the `COMPOSER_HINTS` rotation mechanism with a dock-specific hint list.
- **Long-context policy** (Anthropic's PPT add-in exposes no meter — it silently "handles long sessions"; we make it one notch more honest): backend compacts silently (older turns → running summary + the board's spec-version log, which is the durable record of what was done); past a threshold the thread shows an amber banner "This thread spans N days. Turns older than 7 days were folded into a summary" with a **Summarize & continue** button; the widget persists only the last X days verbatim (default 7, configurable), older threads live in the history popover until 30 days, then are summarized into board memory and archived. Never hard-truncate without the summary step; the spec version history means a purged thread loses chat prose, never board state.
- **/skillify** (decided direction: skill, not prompt): after a successful edit sequence the composer hints "/skillify"; it turns the thread's applied ops into a named, reusable skill (mirrors M365 Skills: save a proven process as a one-click action). "Summarize into a prompt" is the internal mechanism, not the user-facing verb.

## State machine
`dockOpen: bool` · `mode: 'board' | 'focus'` (focus auto-entered on tile scope) · `focusTile: tileId | null` · `editStep: 'pending' | 'previewed' | 'applied'` per structural op. Approve: `editStep → applied`, stays in Focus; Back to board exits to `mode: 'board'`.

## Design tokens
Bg `#f7f4ef` · panel `#f2eee7` · surface `#fffdf9` · ink `#22201d` · muted `#6d6862` / `#a29c93` · rules `#e7e1d6` / `#d3cbbd` · accent red `#b3271b` · green `#1f6b4f` · amber `#9a6212` · hover `rgba(34,32,29,.05)`. Font: Outfit (400/500/600); numerals Spline Sans Mono, tabular. Radii: cards 13–14px, buttons 8–9px, pills 20–24px. Shadows: card `0 1px 2px rgba(34,32,29,.05)`, launcher `0 8px 22px rgba(34,32,29,.14)`.

## Assets
Munim glyph (inline SVG, currentColor — same mark as pulse cards):
`<svg viewBox="0 0 64 64"><circle cx="32" cy="15.5" r="6" fill="none" stroke="currentColor" stroke-width="3.4"/><path d="M18 27.5h28" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M21 33.5h22l-3 17.5a4 4 0 0 1-3.9 3h-8.2a4 4 0 0 1-3.9-3z" fill="currentColor"/></svg>`
Replace with the production brand mark if a higher-fidelity file exists.

## Files
- `Board Studio.dc.html` — the interactive prototype (open in a browser; toolbar mode toggle is prototype-only). The full approval loop is replayable via "Run the flow again" in the applied chip.
- Context docs in the parent project: `BOARD-DESIGN-GUIDELINES-v3.md` (house rules), the Board Studio plan (§3 Board Grammar, §4 flow) — the studio enforces both.
