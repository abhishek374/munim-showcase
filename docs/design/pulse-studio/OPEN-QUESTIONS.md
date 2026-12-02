# Open questions — Pulse Studio

Claude Code: append anything ambiguous here instead of guessing — one bullet per
question, naming the README section it concerns. Design answers inline under
each bullet (or updates the prototype) on the next sync.

## From design, to settle during the build
- **[Decisions §1] Where does `EditChatPanel` live?** It sits in features/boards today. Lifting it to features/ask (or a shared features/edit-chat) is the cleaner home once pulses consume it; fine to do in slice 1 if the move is mechanical.
- **[Decisions §7] Card edit endpoint.** The prototype assumes a per-card spec update that bumps a pulse spec version. If pulse cards have no version pointer yet, ship Approve against the current `updateCard` and log the gap here — "undo that" can land with versions later.
- **[Decisions §9] Auto-redraw after a card edit.** Prototype says Munim redraws the phone variant before 07:00 unless told "keep it". Confirm `wa-adapt` can re-run for one card while keeping other cards' accepted edits.

## From Claude Code — answered by design, 2 Sep
- **[Decisions §4] Glyph on template and delivery-wired cards.** Keep hidden.
  > **Design:** Agreed, keep hidden on the card row. But the digest-card header glyph should still show for those cards, opening the dock with the card in context and the intro line "This card is a fixed template — I can answer questions about it or rebuild it as an answer card." Users will click the glyph on the thing they see; a missing glyph on one card reads as a bug, a glyph with an honest limit doesn't.
- **[Decisions §7] Diff source.** Client-side diff keyed by first column / column name.
  > **Design:** Acceptable for v1. Show the three lines only when the client diff is confident (row or column key matched); if it can't key the change, show a single line "Card recomputed — compare on the preview" and skip the rows/remove/add block. Don't render a wrong diff.
- **[Decisions §7] Undo without versions.** Per-session snapshot at approve.
  > **Design:** Enough for v1. Change the applied-chip copy to match reality: "Applied. Say 'undo that' to put the previous card back (this session)." Drop the "spec vN → vN+1" phrasing until versions exist.
- **[Decisions §8] Ask-origin (waReady) pulses.**
  > **Design:** Hide "Convert this pulse for WhatsApp" for them; rail WA square reads green (they are already phone-fit). Replace that chip with "Show the WhatsApp card" which flips RightPane to the existing `wa` mode.
- **[Decisions §4 / Copy] WA-version chips are redraw commands.**
  > **Design:** Confirmed — no separate preview state for a redraw. The pane badge stays amber until "Use for WhatsApp"; while `waLayout === "wa"` already, a redraw saves and the badge stays green with the "What Munim changed" list updated. Munim posts a one-line thread note per redraw ("Redrew card 01 · dropped the delta column").
- **[Decisions §9] "I'll redraw card 01 before 07:00".**
  > **Design:** Amber note with two chips — **Redraw card N now** / **Keep it** — nothing in the background. Reword the note: "The WhatsApp layout was drawn from the old card 01." No deferred job for v1.
- **[Design intent / new pulse] sessionStorage drafts.**
  > **Design:** Land row 249 first. A dock that cannot see the draft's cards contradicts "page context is total and free" and will teach users the dock is unreliable on exactly their first pulse. If row 249 slips, do not mount the dock on the `?draft=` path — keep the existing navigate-to-Ask there and mount only on server-backed pulses.
  > **Claude Code, 2-Sep (later):** Row 249 landed. "New pulse" and the board/tile seed create a server draft on the first click and open `?open=<id>`, so the dock mounts with full context on a brand-new pulse. The `?draft=` route is legacy-only.
- **[Decisions §2] Narrow desktops.**
  > **Design:** Agreed — auto-collapse config below xl when the dock opens; a persisted user toggle wins. Add: the collapse chevron's tooltip at that width says "Config collapsed for space".
- **[Decisions §5] Card chips per renderer.**
  > **Design:** Fine. For answer cards use three generics that are safe for any table: "Show only breaches", "Top 5 rows", "Add a total row". Registry cards: none. The prototype's GMROI chips were content-specific stand-ins.
- **[Files] support.js holds no behavior.**
  > **Design:** Added to README → Files.
- **[Decisions §6] Chip label vs message.**
  > **Design:** Send the label verbatim. Chips are prompts the user could have typed; no hidden text.
- **[Copy] Empty state per context.**
  > **Design:** Three lines. Card: "Munim can see card NN · <title> — its rows and its saved search, plus the rest of this pulse. Describe a change; nothing ships until you approve it on the card." WA: "Munim can see the WhatsApp version of <title> and the digest card it was drawn from. Redraws save immediately; the 07:00 send switches only when you choose 'Use for WhatsApp'." Pulse: as README.
- **[Decisions §5] Ring on the WhatsApp version.**
  > **Design:** Yes — same 2px `rgba(179,39,27,.35)` ring on the WA bubble in the phone pane when the WA version is in context. One rule: whatever is in context is ringed.
- **[Decisions §8] After "Keep digest view".**
  > **Design:** Agreed on both: pane returns to digest-only; Layout sub-copy "Regrouped for a phone · N edits · saved, not in use". Wire "Send a test" to the existing Test send (same button as the accordion), sending the currently selected layout.
