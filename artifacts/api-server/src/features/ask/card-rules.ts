/**
 * The card rules — the single source for the enforceable pieces of the
 * board/pulse card standard (`.agents/specs/agent-write-tools.md` §4).
 *
 * Today these rules are enforced (or merely described) in four places that
 * have to be kept in step by hand: the design-review critic's prompt
 * (`graph.ts`), the answer-model prompt rule 15, the render-time pulse card
 * shape gate (`artifacts/web/src/features/pulse/lib/card-shape.ts`),
 * and prose in `docs/BOARD-DESIGN-GUIDELINES.md` / `docs/PULSE-GUIDELINES.md`.
 * This module is the "what"; the docs keep the "why" (the same move the
 * pulse card shape standard made — docs/features/pulse.md, "written three
 * times so it cannot drift" — finished: written once, rendered three ways).
 *
 * P1 (this module) only:
 *  (a) the constants, re-exported from `@workspace/board-grammar` — that
 *      package is dependency-free and already imported by both
 *      `@workspace/api-server` and `@workspace/web`, so it is where the
 *      web's `card-shape.ts` and this module both read TITLE_MAX / the
 *      column-and-row caps / CHART_ASK_RE from, rather than each keeping a
 *      copy that can drift (see that package's `card-rules-constants.ts`);
 *  (b) pure validators for the future `propose_card` tool (P2) — exported
 *      and unit-tested ONLY. None of them is wired into an existing request
 *      path here: the design-review critic keeps its own 50-char title
 *      mention (rendered from `cardRulesForPrompt()` below, unchanged text),
 *      and `card-contract.ts`'s `isName` keeps its existing 80-char cap for
 *      the model-answer path — the 50-char cap is scoped to tool-originated
 *      specs only, which is P2 (spec §4 row 2, §7 P1 row);
 *  (c) `cardRulesForPrompt()`, the card-criteria bullet text the
 *      design-review node renders — moved here VERBATIM from `graph.ts` so
 *      the rendered prompt is byte-identical to before the move (see
 *      `card-rules.test.ts`'s snapshot test).
 *
 * Constants verified against today's code and docs on 15-Sep-2026:
 *  - TITLE_MAX=50 matches ONLY the design-review critic's prose (below);
 *    `card-contract.ts`'s `isName` enforces 80 today for the model-answer
 *    path — a real gap the spec calls out (§4 row 2), not fixed here.
 *  - PULSE_COLS=6 matches docs/PULSE-GUIDELINES.md ("Six columns is the cap").
 *  - BOARD_COLS=12 matches docs/BOARD-DESIGN-GUIDELINES.md ("12 data columns
 *    max"). The design-review prompt's own board-orientation bullet still
 *    says "≤10 columns" (unchanged below, verbatim) — a pre-existing
 *    mismatch against the documented 12, left as-is; P1 must not change
 *    prompt wording.
 *  - ROWS=10 matches docs/PULSE-GUIDELINES.md ("Rows per table … 8–10 is
 *    fine"), used as the upper end of that range.
 */
import {
  TITLE_MAX,
  PULSE_COLS,
  BOARD_COLS,
  ROWS,
  CHART_ASK_RE,
} from "@workspace/board-grammar";
import { IMPERATIVE_TITLE_RE, NARRATION_TITLE_RE } from "./card-contract.js";
import type { VisualChartType } from "./visual-answer.js";

export { TITLE_MAX, PULSE_COLS, BOARD_COLS, ROWS, CHART_ASK_RE };

/**
 * A local supplement to `@workspace/board-grammar`'s CHART_ASK_RE (ask-chart-types,
 * 15-Sep) — that constant lives in `lib/` and this feature build must not touch
 * `lib/**`, so the five new chart types' own words ("stacked", "horizontal bar",
 * "area chart", "hbar") are matched here instead of folded into the shared
 * regex. `chartAsked()` is the combined check every caller should use in place
 * of a bare `CHART_ASK_RE.test(...)`.
 */
export const CHART_ASK_SUPPLEMENT_RE = /\b(stacked|horizontal\s*bar|hbar|area\s*chart)\b/i;

export function chartAsked(question: string): boolean {
  return CHART_ASK_RE.test(question) || CHART_ASK_SUPPLEMENT_RE.test(question);
}

// ── Pure validators — exported and unit-tested only in P1; not yet wired ─────
// into any request path. Each returns a human-readable error string (what
// the future propose_card tool's verdict hands back to the model to fix, per
// spec §2.2 step 4) or null when the input is fine.

/**
 * Title-is-a-name, with the TOOL cap (50 chars) — stricter than
 * `card-contract.ts`'s `isName` (80 chars), which stays as it is for the
 * model-answer path. Reuses the SAME imperative/narration patterns as
 * `isName` so the two checks can never quietly diverge on what counts as
 * "reads like an instruction" or "narrates instead of naming".
 */
export function titleError(title: string): string | null {
  const s = title.trim();
  if (!s) return "title is empty";
  if (s.length > TITLE_MAX) return `title is ${s.length} characters, over the ${TITLE_MAX}-character cap`;
  if (IMPERATIVE_TITLE_RE.test(s)) return `title "${s}" reads as an instruction, not a name`;
  if (NARRATION_TITLE_RE.test(s)) return `title "${s}" narrates instead of naming the card`;
  if (/[.!?]\s*$/.test(s) && s.split(/\s+/).length > 8) return `title "${s}" reads as a sentence, not a name`;
  if (s.split(/\s+/).length > 12) return `title "${s}" is too many words for a name`;
  return null;
}

/**
 * Chart only when the question asked for one (pulse/board card shape
 * standard, 3-Sep) — the same `CHART_ASK_RE` the web's render-time gate
 * (`card-shape.ts`) applies, so a tool-proposed chart and a rendered pulse
 * card agree on when a chart is earned.
 */
export function chartTypeError(answerType: string, question: string): string | null {
  if (answerType !== "chart") return null;
  if (chartAsked(question)) return null;
  return `answerType "chart" but the question "${question}" did not ask for a chart/graph/trend`;
}

/**
 * Series shape by chart type (ask-chart-types spec, "Data" table): line/bar/hbar
 * take 1-3 series (hbar caps at 2 — grouped horizontal bars crowd past that);
 * stacked_bar/stacked_area take 2-6 PARTS OF ONE WHOLE. A single-series chart
 * (chartSeries absent or under 2 names) needs no series check UNLESS it claims
 * to be stacked — a "stack" of one part is not a stack. Every point's `values`
 * must be exactly chartSeries.length long when chartSeries is present.
 */
export function chartSeriesError(
  chartType: VisualChartType,
  chartSeries: string[] | null | undefined,
  chartData: { value: number; values?: number[] }[] | null | undefined,
): string | null {
  if (!chartType) return null;
  const declared = chartSeries?.length ?? 0;
  if (declared < 2) {
    if (chartType === "stacked_bar" || chartType === "stacked_area") {
      return `chartType "${chartType}" needs 2-6 series (parts of a whole); chartSeries has ${declared}`;
    }
    return null;
  }
  const isStacked = chartType === "stacked_bar" || chartType === "stacked_area";
  const max = isStacked ? 6 : chartType === "hbar" ? 2 : 3;
  if (declared > max) {
    return `chartType "${chartType}" allows at most ${max} series; chartSeries has ${declared}`;
  }
  if (chartData?.length) {
    const mismatched = chartData.find((p) => (p.values?.length ?? 0) !== declared);
    if (mismatched) {
      return `every chartData point's "values" must have one entry per series (chartSeries has ${declared})`;
    }
  }
  return null;
}

/**
 * A column whose values are all the SAME placeholder string ("No baseline
 * available", "Not gathered", …) is a column that should have been omitted,
 * not shown once and repeated — the gap the spec calls out (§4 row 4): today
 * this is only a design-review critic judgment call, never a code check.
 */
const PLACEHOLDER_BASELINE_STRINGS = ["no baseline available", "not gathered", "n/a", "not available"];

export function placeholderBaselineError(columnLabel: string, values: readonly unknown[]): string | null {
  if (!values.length) return null;
  const first = values[0];
  if (typeof first !== "string") return null;
  const normalizedFirst = first.trim().toLowerCase();
  if (!PLACEHOLDER_BASELINE_STRINGS.some((p) => normalizedFirst === p || normalizedFirst.includes(p))) return null;
  const allSame = values.every((v) => typeof v === "string" && v.trim().toLowerCase() === normalizedFirst);
  if (!allSame) return null;
  return `column "${columnLabel}" is a placeholder ("${first}") repeated down every row — omit it instead`;
}

/** Column cap by destination — BOARD_COLS on a board, PULSE_COLS on a pulse. */
export function columnCapError(columnCount: number, destination: "board" | "pulse"): string | null {
  const cap = destination === "pulse" ? PULSE_COLS : BOARD_COLS;
  if (columnCount <= cap) return null;
  return `${columnCount} columns exceeds the ${destination} cap of ${cap}`;
}

/** Row cap — ROWS (the upper end of the documented 8–10 range). */
export function rowCapError(rowCount: number): string | null {
  if (rowCount <= ROWS) return null;
  return `${rowCount} rows exceeds the cap of ${ROWS}`;
}

// ── The baseline — present in the card, decided in code ──────────────────────

type CardRow = Record<string, string | number>;

/** A column that IS a comparison point: vs a baseline / target, a prior window, a change, an average or share. */
const BASELINE_COL_RE = /\b(?:baseline|target|vs\.?|versus|prior|previous|earlier|before|last\s+(?:week|month|year|period)|change|growth|delta|share|avg|average|median|mean)\b|Δ/i;
/** A row that IS a comparison point. */
const BASELINE_ROW_RE = /^(?:average|avg|network average|mean|median|target|baseline)\b/i;

/**
 * Every card carries a baseline (Abhishek, 15-Sep) and ANY real one counts: a
 * comparison column, an Average / network-average / target row, or one
 * measure over two windows as rows — actually in the table, not just named.
 */
export function cardHasBaseline(rows: readonly CardRow[]): boolean {
  if (!rows.length) return false;
  const cols = Object.keys(rows[0]!);
  if (cols.some((c) => BASELINE_COL_RE.test(c))) return true;
  const first = cols[0];
  if (first === undefined) return false;
  const labels = rows.map((r) => String(r[first] ?? "").trim());
  if (labels.some((l) => BASELINE_ROW_RE.test(l))) return true;
  // One measure over two windows as rows ("Net Sales (₹) · last 7 days" and
  // "… · last 7 days, 7 days earlier"): the earlier row is the comparison.
  const measures = labels.map((l) => l.replace(/\s·\s.*$/, ""));
  return new Set(measures).size < measures.length;
}

/** A design-review finding that says the card has no baseline / comparison point. */
const NO_BASELINE_FINDING = /\b(?:lacks?|lacking|missing|no|without|absent|needs?)\b[^.]{0,60}\b(?:baseline|comparison(?:\s+point)?|benchmark|reference\s+point)\b|\bbaseline\b[^.]{0,30}\b(?:missing|absent)\b/i;

/**
 * The critic's "no baseline" finding, dropped when the card has one in code
 * (cardHasBaseline) — a judgement the rows settle cannot flip the card off
 * (live dev test 15-Sep: a card WITH its "Average ₹44.6L" row was refused for
 * "lacks a baseline or comparison point"). Every other finding stands.
 */
export function dropSatisfiedBaselineFindings(findings: string[], rows: readonly CardRow[] | null | undefined): string[] {
  if (!findings.length || !rows?.length || !cardHasBaseline(rows)) return findings;
  return findings.filter((f) => !NO_BASELINE_FINDING.test(f));
}

// ── The rendered rules text ───────────────────────────────────────────────────

/**
 * Chart-type choice + the never-list (ask-chart-types spec, 15-Sep) — the
 * single source both the design-review critic (cardRulesForPrompt below) and
 * the answer prompt (pipeline-steps.ts rule 6) render, so the two prompts
 * cannot quietly diverge on which of the five chart types fits a question.
 */
export const CHART_CHOICE_RULE =
  `Chart type: trend over time → line (2+ series = two/three lines, e.g. actual vs its ` +
  `baseline); comparison across ≤8 entities → bar (2+ series = grouped bars vs a baseline); ` +
  `ranking, more than 8 entities, or long labels → hbar; part-to-whole per entity → stacked_bar; ` +
  `composition over time → stacked_area. A table is still the default for a card — chart only ` +
  `when the question asks for one or the data plainly is a trend/comparison. Never: pie, donut, ` +
  `3D, dual axis, a baseline stacked as a part of a stacked chart, more than 6 stacked parts, ` +
  `more than 3 lines/grouped bars (2 for horizontal bars).`;

/**
 * The card-criteria bullets the design-review node renders — moved here
 * VERBATIM from `graph.ts`'s `designReview` (this exact text, in this exact
 * order, previously inlined in the prompt template literal). The caller
 * appends its own `- ${entityDateCheck}` line (shared with the non-card
 * branch of the same prompt, so it stays in `graph.ts`) and the
 * "List only concrete…" / QUESTION / ANSWER / CARD / GATHERED tail.
 */
export function cardRulesForPrompt(): string {
  return [
    `- The card TITLE is a NAME — what the thing is (e.g. "Store sales vs target · MTD"), ≤50 characters, never a sentence, never Munim narrating ("I have drafted…", "This is a single report view because…"), never a caveat or an explanation. Explanation belongs under the card, not in its title (docs/BOARD-DESIGN-GUIDELINES.md text budget).`,
    `- Readable labels (not raw column/field names or code-shaped strings)`,
    `- No duplicate rows or redundant information saying the same thing twice`,
    `- A baseline or comparison point present (vs last period, vs target, % share of total, or an Average / network-average row — any real one counts) — a bare number with no context is a problem`,
    `- ONE visual, exactly what was asked (pulse/board card standard, 3-Sep): a stat band AND a table, an extra chart, a second table, or a breakdown the question did not ask for is an issue. Chart only if the question asked for a chart/graph/trend; a single number is one tile; everything else is a table. ${CHART_CHOICE_RULE}`,
    `- Table orientation: entity/date column first, metrics as columns (≤10 columns); one metric across dates × few entities → dates as rows, entities as columns; many entity values or several metrics → entities as rows, metrics as columns.`,
    `- Baseline is REAL: the user's baseline if they named one, else a sensible one (average, share of total, prior period, a % where it helps). A placeholder column ("No baseline available", "Not gathered" repeated down the rows) is an issue — omit it instead.`,
    `- The prose reads the table in one or two sentences and does not swap the asked breakdown for a different one without saying so.`,
    `- COVERAGE against the QUESTION below: does the card actually contain every element the user asked for — each requested column, split, and summary row (a total/average row belongs IN the table, not only in prose)? A requested element that is missing without an explicit "could not compute" note in the answer is an issue. A GATHERED number that fulfils part of the request but never made it into the card is an issue.`,
  ].join("\n");
}
