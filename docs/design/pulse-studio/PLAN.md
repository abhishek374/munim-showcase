# Pulse Studio — implementation plan

Status: IMPLEMENTED in one pass on `feat/pulse-studio` (2-Sep-2026), all four slices; awaiting Abhishek's review and the design answers in OPEN-QUESTIONS.md. Tests: 12 new (page studio, dock edit lane, card diff, server ref helper); 97 green across pulse/boards/digest.
Tracker: row 243 (embedded chat pane on the pulse) is the direct item; row 240
(in-place card refinement, repoint "Refine with Munim") is absorbed by slice 3.
Branch: `feat/pulse-studio` off `dev`.

## The two flows this serves

| Flow | Page state today | What the dock does there |
|---|---|---|
| New pulse | `/pulse/new?open=<id>` with `status: "draft"` — a real server draft from the first click for every origin (rows 244 + 249; the `?draft=<key>` route is legacy-only) | Add-card lane: "Ask Munim to create an additional card" opens the dock in whole-pulse context; the answer previews as a ghost card in the digest pane; **Add card** writes it |
| Edit existing pulse | `/pulse/new?open=<id>` | Card-row glyph / digest-card glyph open the dock with **that card** in context; verify → preview on the card → approve replaces it in place |

Both are `CreatedView` in `PulseCreateStep.tsx`. The dock mounts once, in a
frame both views share; the sessionStorage `DraftView` gets the same frame but
only the add lane (it writes to the draft, exactly as `ReturnToDraftBar` does).

## What the code already gives us

- `EditChatPanel` (`features/boards/components/BoardAskPanel.tsx:117`) has the
  dock variant, header (history clock, new conversation, ⋮, close), context
  strip, thread persistence per `threadKey`, server history per `historyRef`,
  `commandIntercept`, `proposalSlot`. It is the dock.
- `Board.tsx:834` `DockFrame` is the mount pattern: flex row, `.28s` padding
  transition, pill when closed, `DockBus` for entry points, `StudioBus` for the
  on-tile preview state.
- Server: `routes/ask.ts` builds a rich whole-pulse context (every card's
  content, and an instruction to return the COMPLETE modified answer card when
  asked to edit one) and computes `pulseProposal` for registry matches.
  `askQuestion()` is untouched by any of this; only the context passed in changes.
- Thread history (`conversation-store.ts:481`) already lists refs by prefix
  (`ref` or `ref:%`), so card-scoped threads with ref `<pulseId>:<cardId>` show
  under `historyRef = pulseId` for free.
- Mutations exist for every approve: `useReplacePulseCard` (PATCH
  `/cards/:cardId`), `useAddPulseCard`, `useWaAdapt`, `useWaRedraw` (per-card
  via `cardId`, keeps prior accepted edits), `useSetWaState` (`waLayout`,
  verbatim `cardVariants` restore).
- A proposed answer spec renders in the digest pane with no server call:
  `digestPaneFallback` → `answerChatModelOf` → `AnswerChatCard` (the chat
  rendition, per the digest = chat standing rule).

## Gaps the plan has to close

1. **`EditChatPanel` needs four small props, no fork.**
   `promptChips` (row above the composer; click sends), `onWidenContext`
   (the dotted "whole pulse" link in the context strip), an imperative handle
   `{ seedComposer(text), submit(text), postNote(text, tone) }` for the
   pre-fill / auto-send entry points and the amber follow-through notes, and
   `emptyHint` already exists for the copy.
2. **Server has no card-scoped pulse context.** Today "Refine with Munim" is
   whole-pulse context plus a client-only `replaceCard` URL param. Add two
   context kinds in `routes/ask.ts`, mirroring the `tile` branch:
   `pulse-card` (ref `<pulseId>:<cardId>`) → pulse block + a FOCUSED CARD
   section + proposal targets that card; `pulse-wa` (same ref) → never reaches
   the model (see 4). `destinationFor` maps both to `"pulse"`.
3. **No structured diff and no pulse spec versions.** The model returns the
   complete modified card; the proposal card's rows / remove / add lines are
   computed client-side (first column as row key, column set difference).
   "Verified" is honest: the answer was code-executed against the metric
   layer. "Undo that" cannot be a version move (no pointer exists) — v1 keeps
   a per-session snapshot of the replaced card and re-PATCHes it; the gap is
   logged in OPEN-QUESTIONS as design pre-approved.
4. **WhatsApp lane is one-shot today.** `pickWaLayout` adapts and flips
   `waLayout` in one go, and the compare pane is gated on `waLayout === "wa"`.
   The lane needs page state `waProposal: none | adapting | proposed` so the
   compare pane can show with the amber badge *before* the flip. WA-version
   chips ("Drop the delta column" …) are redraw instructions: routed through
   `commandIntercept` → `waRedraw({ cardId })`, not the model — same as the
   Redraw box today, variant saved, sending still gated by `waLayout`.
5. **Page reflow.** Both views use `grid lg:grid-cols-2 max-w-[1100px]`.
   Extract `PulseStudioFrame` (config 330px · chevron · preview flex-1 · dock)
   used by both, with the rail, the persisted collapse, and the pill.
6. **`DigestCardShell` glyph.** Add an `onAsk` prop (26px circle in the
   header). The digest page passes nothing, so `/digest` is unchanged.

## Slices

### Slice 0 — prep (15 min)
- `git mv design_handoff_pulse_studio docs/design/pulse-studio` (README, the
  guardrail docs and the OPEN-QUESTIONS channel all assume that path).
- Branch `feat/pulse-studio` from `dev`. Tracker 243 → In Progress.

### Slice 1 — dock mount, page reflow, collapse rail
Files: new `features/ask/components/EditChatPanel.tsx` (lift), new
`features/pulse/components/PulseDock.tsx` (consumer), new
`features/pulse/components/PulseStudioFrame.tsx`, `PulseCreateStep.tsx`,
`Board.tsx` (import path only).
- Lift `EditChatPanel`, `DockHistoryControls`, `PanelMessage`,
  `ProposalSlotApi`, `UNDO_COMMAND_RE`, `fetchThreadMessages` to features/ask.
  `BoardAskPanel.tsx` re-exports them so nothing else moves. Lift the pill to
  `features/ask/components/AskMunimPill.tsx` and use it from `Board.tsx` too.
- `PulseDock`: `variant="dock"`, `threadKey = pulse-dock:<pulseId>`,
  `historyRef = pulseId`, whole-pulse context only in this slice, pulse hints,
  empty-state copy from README.
- `PulseStudioFrame`: closed = today's grid; open = flex row, drops the
  1100px cap, `.28s ease`; chevron 22×44 only while open; rail 54px
  (expand chevron, vertical "Config · N cards", Pulse chip, WA square);
  `localStorage pulse-dock-config-collapsed:<pulseId>`; closing restores full
  config; small screens use the dock's own fixed overlay.
- Tests (vitest, no login needed): dock aside + "Whole pulse" chip render;
  chevron collapses to rail and persists; close restores config; pill shows
  only when closed; Board dock tests still green after the lift.

### Slice 2 — entry points and context chip
Files: `PulseCreateStep.tsx`, `PulseDock.tsx`, `EditChatPanel.tsx` (props),
`DigestCardShell.tsx`, `routes/ask.ts`, `ask-service.ts`.
- Context state `{kind:'pulse'} | {kind:'card', cardId} | {kind:'wa', cardId}`
  in the frame; a `PulseDockBus` (same shape as `DockBus`) so any button on the
  page opens the dock in context.
- Replace all five `navigate("/ask?ctx=pulse…")` calls: card-row glyph → card;
  digest-card header glyph (new `onAsk`) → card; "Ask Munim to create an
  additional card" → whole pulse, `seedComposer("Add a card that ")`; Layout
  option 2 + Redraw → whole pulse, `submit("Convert this pulse for WhatsApp"
  + typed description)`; pill → whole pulse; glyph inside the WA pane → wa.
  Card glyph gating stays as today (no glyph on registry/template or
  subscription-wired cards — the server context says templates cannot be
  partially edited).
- Context chip labels, "whole pulse" link (context only, thread kept), 2px
  `rgba(179,39,27,.35)` ring on the card row and digest card in context.
- Prompt chips per context (README Copy); card chips come from the card's
  renderer / answer shape (v1: the three generic edits until renderers
  declare their own).
- Server: `pulse-card` and `pulse-wa` kinds (gap 2). Hints per context.
- `DraftView` (sessionStorage path) mounts the same frame with
  `pulse-draft` context and the add lane only.
- Tests: each entry point sets the right context and chip; seed vs submit;
  ring appears; server unit test for the `pulse-card` context builder.

### Slice 3 — card edit lane: verify → preview → approve
Files: `PulseDock.tsx` (proposalSlot, commandIntercept), `RightPane` in
`PulseCreateStep.tsx`, `DigestCardShell.tsx` (badge + border props), new
`features/pulse/lib/card-diff.ts`.
- Proposal card in the thread (rows / remove / add diff, "structural" chip,
  **Verify & preview on card** / Dismiss).
- Verify publishes `{cardId, proposedSpec}` to the frame's preview state; the
  digest card renders the proposed spec (amber PREVIEW badge, struck REMOVED
  rows, NEW tags, approval banner with README copy). Approve →
  `useReplacePulseCard`; badge flips to green UPDATED; card id survives so
  digest history stays continuous (row 240's requirement).
- Ghost card for the add flow (whole-pulse context, answer or registry
  `pulseProposal.add_card`): dashed card at the end, **Add card** →
  `useAddPulseCard`; ADDED chip after.
- `commandIntercept`: `UNDO_COMMAND_RE` → re-PATCH the last replaced card
  from the session snapshot; reply names what was restored.
- Follow-through (Decision 9, first half): after approve while
  `waLayout === "wa"`, `postNote` the amber "drawn from the old card" note
  with two chips, **Redraw card N** (→ `waRedraw({cardId})`) / **Keep it**.
- Tests: diff helper; verify renders proposed rows on the card; approve
  PATCHes and marks applied; discard clears; undo re-PATCHes. Plus a
  targeted eval (never the full bank) on 3–4 card-edit questions against the
  new `pulse-card` context.

### Slice 4 — WhatsApp convert lane
Files: `CreatedView` state, `RightPane` compare mode, `PulseDock.tsx`.
- "Convert this pulse for WhatsApp" (chip, Layout option, Redraw) →
  `waAdapt` → `waProposal = proposed` → RightPane `compare` with the amber
  "PREVIEW · NOT SENDING YET" badge, "What Munim changed", and the choice row
  **Use for WhatsApp** (`setWaState({waLayout:"wa"})`, radio shows Current,
  badge green "SENDS AT <sendTime>") / **Keep digest view** (variant kept,
  `waLayout` unchanged).
- WA-version context: messages and chips → `waRedraw({cardId, instruction})`
  via `commandIntercept`; pane refreshes; existing undo stack keeps working.
- Rail WA square green iff `waLayout === "wa"` (or `waReady`). Accordion
  sub-copy "Previewing below the digest — choose there" while proposed;
  Layout note copy from README.
- "N cards added since the phone layout was made" also posted as a thread
  note when a card is added while `waLayout === "wa"`.
- Tests: adapt → compare with amber badge without flipping `waLayout`;
  Use → PUT wa-state; Keep → no PUT; WA chip → wa-redraw with cardId.

## Prototype vs README — which one the build follows

`support.js` is the generic `dc-runtime` bundle and holds no prototype logic;
every interaction is the ~120-line `Component` script at the bottom of
`Pulse Studio v2.dc.html` (lines 422–546). Read that, not support.js.

Where the two disagree, the README wins unless listed as a question:

| Topic | Prototype | README | Build |
|---|---|---|---|
| Thread model | one canned flow at a time (`flow` slot); starting a second lane erases the first | append-only, close clears nothing | append-only (`EditChatPanel` already is) |
| Proposal Dismiss | no-op; no `dismissed` state | `proposal → previewed → applied \| dismissed` | Dismiss = `markDismissed`, text stays; Discard-from-preview clears the card preview and returns the proposal card |
| Re-entry after applied/declined | guarded: nothing happens | — | every entry point starts a fresh proposal |
| Card-row glyph | also posts a user message | open with card in context only | open only |
| "Additional card" chip | sends "Add a store scorecard to this pulse." at once | pre-fills "Add a card that …", not sent | pre-fill, not sent |
| Chip label vs message | label ≠ message sent (expanded prompt) | clicking a chip sends it | sends the label verbatim (question logged) |
| Collapse persistence | none; close does not reset | localStorage per pulse; close restores config | README |
| Reverting `waLayout` | digest row unclickable once wa is current | silent | keep today's `pickDigestLayout` (radio stays two-way) |
| Approve while WA proposed | no note (only when current) | note only when current | note when current **or** proposed (both were drawn from the old card) |
| Small screens | undesigned (no media queries) | dock's existing overlay | dock overlays below `lg`; chevron and rail hidden there; config full width |
| Version badge | `UPDATED · V3` (uppercase transform) | `UPDATED · vN` | version in its own span |
| Ghost card count | "3 of 3" while the rail says 2 cards | — | proposed cards do not count anywhere until added |

Copy taken from the prototype that the README omits (used verbatim): Munim's
lane replies, the "What Munim changed" prompt sentence, the three
`layoutWaSub` values, `Phone layout · current` pill, tooltips, the grey
`SAVED · NOT IN USE` badge state.

## Estimates
Slice 1 ≈ 0.5 day · Slice 2 ≈ 1 day (server kinds included) · Slice 3 ≈ 1.5
days · Slice 4 ≈ 0.5 day. Review stop after each.

## Questions appended to OPEN-QUESTIONS.md
See that file — fourteen bullets, each naming the README section.
