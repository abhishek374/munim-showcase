# Open questions for the design agent — Board Studio (B5)

Per the README's protocol: one question per bullet, tagged with the README
section it concerns. Answer inline under each bullet (or update the prototype)
and commit back.

- **[Decisions §3 / State machine] Structural lane on built-in boards.** The
  built-in boards' specs are code (`board-specs.ts`), not versioned data — a
  "spec v4 → v5" pointer move has nothing to move on them today. Is the
  structural lane expected on built-ins at v1 (forcing the specs-as-data
  migration first), or does v1 scope structural edits to ask-created/user
  boards (`origin: "ask"`) with built-ins cosmetic-only until they migrate?

- **[Screens §3 Focus preview] Tiles that cannot be verified.** The preview
  banner says "Verified to the rupee against the metric layer." Two chart
  components (`band_columns_chart`, currently `cumulative_line_chart`) run on
  authored series, not executed datasets — the executor cannot recompute them.
  For such a tile, does the structural lane (a) grey out with "this tile can't
  be re-verified yet", (b) preview with an explicit UNVERIFIED amber banner and
  still allow approve, or (c) hide the Munim icon entirely?

- **[Screens §1 Launcher] "2 things need you" source.** The count feeds from
  the board's "What needs you today" panel — only 3 boards have exception
  feeds until the per-tile exception rules (A4) land. On a board with no feed,
  is the launcher just the idle/labelled state, or should the dock derive
  attention counts another way (e.g. grammar nudges)?

- **[Focus mode] Board-wide structural edits.** "Make all tiles weekly"
  resolves to N tiles; Focus is single-tile by design. Does a multi-tile
  structural edit (a) walk tile-by-tile through Focus sequentially, (b) get a
  board-level preview state we haven't designed, or (c) get rejected with
  "one tile at a time" in v1?

- **[Dock chrome §history] Retention + instructions storage.** Is the
  7-day-verbatim / 30-day-archive policy per board (stored on the board
  record) or a global config? And does "Instructions for this board…" write to
  the board record or to the founder-editable business-context layer (which
  already exists and feeds every answer)?

- **[Interactions §cosmetic] Theme-deviation caveat in the cosmetic lane.**
  The Board Grammar requires cosmetic colour changes to carry the caveat
  "deviates from the prescribed theme". Does the cosmetic applied-chip carry
  that caveat text inline (like the Undo chip), or is it recorded only in the
  spec/version log?

- **[Design tokens] Token mapping.** The prototype's palette (#f7f4ef /
  #b3271b / Outfit / Spline Sans Mono) is the pulse-card print palette; the
  app runs on CSS vars (--bg/--surface/--acc…) with a dark theme. Confirm the
  dock should bind to the app tokens (inheriting dark mode) rather than
  hard-coding the print palette — and if the dock is deliberately light-only,
  say so.
