# Handoff: Pulse Studio — the board dock on Pulse Config

## How to run this with Claude Code
1. Drop this folder into the Munim repo at `docs/design/pulse-studio/` (same pattern as `docs/design/board-studio/` and `docs/design/pulse-create-step/`); commit to a feature branch.
2. Open `Pulse Studio v2.dc.html` in a browser and click through first: card-row glyph → dock with card in context → "Drop GMROI and stock turns" → Verify & preview on card → Approve; "Convert this pulse for WhatsApp" → Use for WhatsApp; "Ask Munim to create an additional card" → Add card; the chevron between config and preview. You review; Claude Code implements.
3. Start Claude Code at the repo root and prompt roughly:
   > Implement the Pulse Studio dock specced in docs/design/pulse-studio/README.md. It is a design reference, not code to copy. Reuse `EditChatPanel` (features/boards/components/BoardAskPanel.tsx) in `variant="dock"` — do not fork a new chat panel; lift it to features/ask if boards shouldn't own it. Mount it beside the pulse page in `PulseCreateStep.tsx` the way `Board.tsx` mounts `BoardAskPanel`. Replace every `navigate("/ask?ctx=pulse…")` on that page with opening the dock in context. Keep `askQuestion()` as the single entry point. Respect every "Decisions" bullet. Work in slices and stop for review after each: (1) dock mount + page reflow + collapse rail, (2) entry points and context chip, (3) card edit lane verify→preview→approve on the digest card, (4) WhatsApp convert lane against `wa-adapt` and the Layout radio.
4. Guardrails: `docs/features/pulse.md`, `docs/features/whatsapp.md` and `docs/features/ask.md` "Important behavior — do not change" sections; `docs/PULSE-GUIDELINES.md` for card rendering.
5. **Questions back to design:** append to `docs/design/pulse-studio/OPEN-QUESTIONS.md` (one bullet per question, naming the README section) instead of guessing. This design project tracks the repo and answers on sync.

## Design intent
- **One dock, two hosts.** The pulse dock is the board dock — same `EditChatPanel`, same header (history clock, new conversation, ⋮, close), same composer (+ menu with files/skills, Ask button, rotating hints). What differs is the host page, the context it passes, and the default prompts. If a pulse-only behavior tempts a fork, it belongs in a prop.
- **No trip to /ask.** Every "ask Munim" affordance already on Pulse Config opens the dock in place. The page the user is editing stays on screen.
- **Context is what you clicked, not a tab.** A card glyph puts that card in context; "whole pulse" widens it. This scales to any number of cards and to the WhatsApp rendition, which has its own glyph.
- **Approve where it renders.** Card edits preview on the digest card; the WhatsApp conversion previews in the stacked "For WhatsApp" pane. The subscribed digest and the 07:00 send never carry an unapproved state.
- **Three panes by default, two on demand.** Config · preview · chat side by side; config collapses to a rail when the preview needs room. Never hide config outright.

## About the design file
`Pulse Studio v2.dc.html` is a **design reference built in HTML** — an interactive prototype, not production code. The Pulse Config page in it is a redraw of `PulseCreateStep.tsx` as it exists today (OpenView: back links, Pulse chip + name, "Cards · delivered together", add chips, created panel with Digest refresh + "Also send to WhatsApp" accordion, RightPane digest view). The mock card content (Working-capital health, availability misses) is stand-in; the dock, its entry points and the page reflow are the deliverable.

## Fidelity
**High-fidelity** for the dock chrome, context chip, prompt chips, preview badges, approval banners and the collapse rail (all use the app's tokens from `index.css`). **Existing page** elements should keep their current implementation — do not restyle Pulse Config to match the prototype pixel for pixel.

## Decisions
1. **Reuse, don't fork.** `EditChatPanel` `variant="dock"`, `threadKey` per pulse (`pulse-dock:<pulseId>`), `historyRef` = pulse id, `contextLabel` from the context state, `hints` = a pulse hint list (see Copy). The `PulseAskPanel` retired in phase 7 is not the reference; the board dock is.
2. **Layout on open.** The page drops its `max-w-[1100px]` cap and its 2-column grid becomes a flex row: config column fixed 330px · collapse chevron · preview `flex-1 min-w-0` · dock `lg:w-[400px] xl:w-[460px]` (the dock's own classes). Transition `.28s ease` on the padding/width, as `Board.tsx` does. Small screens: the dock's existing fixed overlay behavior.
3. **Collapse rail.** A 22×44 chevron button sits between config and preview only while the dock is open. Collapsed config is a 54px rail: expand chevron, vertical "Config · N cards" label, Pulse chip, WA status square (green when the phone layout is current, grey otherwise). State persists per pulse in localStorage (`pulse-dock-config-collapsed:<pulseId>`). Closing the dock always restores full config.
4. **Entry points (all existing buttons; each currently navigates to /ask).**
   - Card row glyph "Refine with Munim" → open, context = that card.
   - Digest card header glyph (add one to `DigestCardShell`, 26px circle, same as board tile affordance) → open, context = that card.
   - "Ask Munim to create an additional card" chip → open, context = whole pulse, composer pre-filled "Add a card that …" (cursor at end, not sent).
   - WhatsApp Layout option "Update Pulse Digest to fit WhatsApp" and the "Redraw" button → open, context = whole pulse, sends "Convert this pulse for WhatsApp" (Redraw appends the typed description).
   - Floating "Ask Munim" pill bottom-right when closed → open, whole pulse. Same pill as `Board.tsx`.
   - Glyph on a card inside the "For WhatsApp" pane → open, context = WhatsApp version of that card.
5. **Context chip.** "In context: Card 01 · <title>" / "WhatsApp version · <title>" / "Whole pulse · <name>". Card contexts show a "whole pulse" dotted link at the right that widens context without clearing the thread. The card row and digest card in context get a 2px `rgba(179,39,27,.35)` ring.
6. **Default prompts** are chips above the composer, set by context (see Copy). Clicking a chip sends it.
7. **Card edit lane = verify → preview → approve.** Proposal card in the thread (rows / remove / add diff, "Verify & preview on card"). On verify the digest card renders the proposed spec with an amber "PREVIEW · NOT IN THE DIGEST" badge, removed rows struck through with a REMOVED tag, new rows tagged NEW, and an approval banner under the card body: "Verified against the metric layer. The digest and the 07:00 send keep the current card until you approve." Approve / Discard. Approve = `useUpdatePulseCard` (or the card's spec endpoint) + spec version bump; the badge flips to green "UPDATED · vN". No inline undo after approve — "undo that" is a version move (reuse `UNDO_COMMAND_RE` and the board's `commandIntercept`).
8. **WhatsApp convert lane.** "Convert this pulse for WhatsApp" calls `waAdapt` and switches RightPane to `compare` mode: digest on top, "For WhatsApp · what the group receives" below (existing `WaVariantMock`/`WaCardImage`), "What Munim changed" list, then a choice row: **Use for WhatsApp** (sets `waLayout = "wa"`; Layout radio shows Current) / **Keep digest view** (variant saved, `waLayout` unchanged). Badge on the pane header: amber "PREVIEW · NOT SENDING YET" → green "SENDS AT 07:00".
9. **Follow-through.** After an approved card edit while `waLayout === "wa"`, Munim posts one amber note in the thread: "The WhatsApp layout was drawn from the old card. I'll redraw card 01 for the phone before 07:00 — or say 'keep it'." Adding a card while `waLayout === "wa"` posts the existing "N cards added since the phone layout was made" state as a thread note as well as the config banner.
10. **Out of scope.** The prototype's "Reset journey" button and step copy; the mock card data; any change to the digest page (`/digest`).

## Screens / states

### A. Closed
Pulse Config as today, `max-w-[1100px]`, 2-col grid. Plus the floating pill (bottom-right, `fixed bottom-5 right-5`, `rounded-full border px-4 py-2.5 text-[13px] font-medium shadow-lg`, surface bg, `--rule2` border, glyph 14px).

### B. Open, three panes
Row: config 330px · chevron · preview flex-1 · dock. Padding 22px 20px 60px 26px. Preview column keeps "Pulse Digest View" heading + stamp, then the bordered `--bg` panel with `DigestCardShell`s (gap 10px). Digest card header gains the glyph button (26px circle, `rgba(255,255,255,.35)` border on the red/ink header, `rgba(255,255,255,.1)` bg, hover `.25`).

### C. Open, config collapsed
Rail 54px as in Decision 3. Preview takes the rest. Chevron flips to ›.

### D. Dock (from `EditChatPanel` dock variant — unchanged)
Header `px-4 py-3 border-b` surface bg: glyph 15px, "Ask Munim" 13px/600, then history clock, new-conversation, ⋮, close (all `p-1.5 rounded-[8px]`, `--mut2`, hover `--hov`). Context strip `px-4 py-1.5 text-[11px]` `--hov` bg, 6px red dot, plus the "whole pulse" link (10.5px, `--acc`, dotted underline) when a card is in context. Empty state copy (see Copy). Messages as the board: user bubble ink bg radius 12/12/4/12; Munim plain 12.5px `--ink`; collapsed `ThinkingSteps` trail line above each answer. Composer as the board: prompt chips row (`rounded-full border px-2.5 py-1 text-[11.5px]`, hot chip = `--acc` border + `color-mix(acc 6%)` bg), `AutoGrowTextarea` with rotating hints, `ComposerPlusMenu`, Ask button (`--acc` bg, surface text, `rounded-[10px] px-3.5 py-1.5 text-[13px]`).

### E. Proposal card (thread)
`--surface` bg, 1px `--rule2`, radius 12. Header "Proposed edit · card 01" + chip "structural" (10px, `--warn`, 10% tint). Body rows 11.5px: Rows `~8~ → **7**`, Remove (in `--acc`), Add (in `--pos`). Footer: primary **Verify & preview on card** (`--acc` fill) + Dismiss (bordered).

### F. Digest card in preview / applied
Card border `rgba(154,98,18,.5)` while previewing, `rgba(31,107,79,.4)` once applied. Header badge 10px uppercase .06em: preview `#f2d9a4` bg / `#3a2c07` text; applied `rgba(0,0,0,.22)` bg / `#eafff4` text. Approval banner: `rgba(154,98,18,.07)` bg, `.28` border, radius 10, 9px 12px; Approve `--pos` fill, Discard bordered.

### G. Ghost card (add flow)
2px dashed `rgba(154,98,18,.5)`, `rgba(154,98,18,.04)` bg; header "3 of 3 · not in the digest yet" + PREVIEW chip; banner "Verified against yesterday's close. Add it to the digest?" with **Add card** / Discard. Applied → normal ink-header card with a green ADDED chip.

### H. WhatsApp pane (compare mode)
Heading "For WhatsApp · what the group receives" in `--acc`, badge at right (Decision 8). Panel `WA.panel` bg radius 12 padding 14: sender row (Munim Reports / Whatsapp TG · daily 07:00), card bubbles max 360px, timestamp. Below: "What Munim changed" card (`--surface`, 1px `--rule`, radius 10) with bullet list, divider, then the choice row: **Use for WhatsApp** (`#128c5e` fill, white) / **Keep digest view** (bordered).

## State
```
dockOpen: boolean                       // per session
configCollapsed: boolean                // persisted per pulse
context: {kind:'pulse'} | {kind:'card', cardId} | {kind:'wa', cardId}
thread: EditChatPanel owns it (threadKey per pulse, server-backed history)
per card: proposal → previewedSpec → applied (spec version bump) | dismissed
wa: none → adapting → proposed(variant saved) → current (waLayout='wa') | declined (variant kept, waLayout unchanged)
```
Transitions: any entry point sets `dockOpen=true` and `context`; close keeps the thread and clears nothing; "whole pulse" only changes `context`. Preview state lives in page state, never written to the pulse until Approve. Approve/Add/Use-for-WhatsApp call the existing mutations (`useUpdatePulse`, `useAddCardToPulse`, `waAdapt`, `patch({waLayout})`).

## Copy
Empty state: "Munim can see this pulse — its N cards and their saved searches, the daily refresh, and the WhatsApp send to <group> at <time>. Describe a change, or pick one below. Nothing changes until you approve it on the card."

Pulse hints (rotating placeholders): "Describe a change to this pulse, or ask it anything…" · "Name any card — "make the availability card top 5"" · ""Convert this pulse for WhatsApp"" · ""Add a card with …" — nothing changes until you approve" · ""Why did days of cover drop?" — data questions work here too".
Card hint: "Describe a change to this card — "make it weekly", "drop a row"…". WA hint: "Describe a change to the WhatsApp version…".

Prompt chips — whole pulse: Convert this pulse for WhatsApp · Add a <suggested registry card> card · Only send when something breaches. Card: three card-type-specific edits from the card's renderer (prototype uses "Drop GMROI and stock turns", "Show only breaches", "Reorder rows by cash at risk"). WA version: Drop the delta column · Bigger hero number · One tile per line.

Config accordion sub-copy when a variant is previewing: "Previewing below the digest — choose there". Layout note when not current: "Pick the second option and Munim redraws it for a phone in the chat — you approve before it sends."

## Design tokens
From `artifacts/web/src/index.css` (light): `--bg #f7f4ef`, `--surface #fffdf9`, `--ink #22201d`, `--mut #6d6862`, `--mut2 #a29c93`, `--rule #e7e1d6`, `--rule2 #d3cbbd`, `--acc #b3271b`, `--pos #1f6b4f`, `--warn #9a6212`, `--hov rgba(34,32,29,.05)`. WhatsApp: `#128c5e` badge, panel `#0b141a`, bubble `#1f2c34`, text `#e9edef`, meta `#8696a0`. Preview amber `#f2d9a4` / `#3a2c07`. Radii 8/9/10/12/14; chips 20px. Mono numerals via `--app-font-mono`.

## Files
- `Pulse Studio v2.dc.html` + `support.js` — the prototype (open directly in a browser). `support.js` is the generic dc-runtime and holds no prototype logic; every interaction is the `Component` script at the bottom of the `.dc.html` (lines 422–546).
- `OPEN-QUESTIONS.md` — the channel back to design.
- Source read for this spec: `features/pulse/pages/PulseCreateStep.tsx` (OpenView, RightPane), `features/boards/components/BoardAskPanel.tsx` (EditChatPanel), `features/boards/pages/Board.tsx` (dock mount + pill), `features/ask/composer-hints.ts`.
