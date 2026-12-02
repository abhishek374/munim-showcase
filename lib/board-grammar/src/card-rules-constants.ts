/**
 * The card rules' shared constants and patterns — the numbers and regex that
 * MUST agree between the web's pulse-card shape gate
 * (`artifacts/web/src/features/pulse/lib/card-shape.ts`) and the
 * api-server's card rules module (`artifacts/api-server/src/features/ask/
 * card-rules.ts`, `.agents/specs/agent-write-tools.md` §4).
 *
 * Written once here rather than twice — the same move the pulse card shape
 * standard made for its own duplication risk (docs/features/pulse.md,
 * "written three times so it cannot drift") — because this package is
 * dependency-free (no React, no fetch, no DOM) and already imported by both
 * `@workspace/api-server` and `@workspace/web`.
 *
 * Values verified against docs/BOARD-DESIGN-GUIDELINES.md ("12 data columns
 * max"), docs/PULSE-GUIDELINES.md ("Six columns is the cap", "Rows per
 * table … 8–10 is fine") and the design-review card criteria in
 * artifacts/api-server/src/features/ask/graph.ts on 15-Sep-2026. The
 * design-review prompt's own text still says "≤10 columns" for the board
 * orientation bullet — a pre-existing mismatch against BOARD_COLS below,
 * left as prose (P1 does not change that wording; see the card-rules.ts
 * module doc).
 */

/** A card title is a NAME, never a sentence — the tool-originated-spec cap
 *  (P2). Today's model-answer path still enforces 80 chars in
 *  `card-contract.ts`'s `isName`; only the critic's prose already says 50. */
export const TITLE_MAX = 50

/** "Six columns is the cap" — docs/PULSE-GUIDELINES.md. */
export const PULSE_COLS = 6

/** "12 data columns max in a table" — docs/BOARD-DESIGN-GUIDELINES.md. */
export const BOARD_COLS = 12

/** "Rows per table … 8–10 is fine" — docs/PULSE-GUIDELINES.md; used as the cap. */
export const ROWS = 10

/**
 * A chart is drawn only when the question actually asked for one — the
 * pulse/board card shape standard (Abhishek, 3-Sep). Moved here verbatim
 * from `card-shape.ts` so the future `propose_card` tool (P2) can refuse
 * `answerType: "chart"` with the SAME pattern the client's render-time gate
 * already uses, rather than a second regex that can drift from this one.
 */
export const CHART_ASK_RE = /\b(chart|graph|plot|trend|trendline|sparkline|visuali[sz]e|over time)\b/i

export function chartAskedFor(question: string | null | undefined): boolean {
  return !!question && CHART_ASK_RE.test(question)
}

/**
 * Long-table rule (founder, 3-Oct-2026): a board table with MORE than
 * `TABLE_PAGINATE_OVER` data rows pages — the top `TABLE_PAGE_SIZE` by the
 * tile's ranked measure on page 1, numbered page controls for the rest.
 * Summary rows (Total, All …) never count and stay on every page. Implemented
 * once in `DataTable` (`web/src/features/boards/components/BoardChrome.tsx`,
 * pager in `TablePager.tsx`); a pulse card, which cannot page, caps at the
 * top `ROWS` plus a "+N more" line instead. Skill: munim-board-tile-template.
 */
export const TABLE_PAGINATE_OVER = 20

/** Rows per page once a table pages (see TABLE_PAGINATE_OVER). */
export const TABLE_PAGE_SIZE = 10
