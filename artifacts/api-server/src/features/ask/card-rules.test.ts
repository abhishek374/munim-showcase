/**
 * card-rules.ts — constants (verified against docs/BOARD-DESIGN-GUIDELINES.md,
 * docs/PULSE-GUIDELINES.md and the design-review critic), the pure validators
 * (exported and unit-tested only in P1 — none is wired into a request path
 * yet), and the design-review prompt text moved here verbatim.
 */
import { describe, expect, it } from "vitest";
import {
  BOARD_COLS,
  CHART_ASK_RE,
  CHART_ASK_SUPPLEMENT_RE,
  CHART_CHOICE_RULE,
  PULSE_COLS,
  ROWS,
  TITLE_MAX,
  cardRulesForPrompt,
  cardHasBaseline,
  chartAsked,
  chartSeriesError,
  dropSatisfiedBaselineFindings,
  chartTypeError,
  columnCapError,
  placeholderBaselineError,
  rowCapError,
  titleError,
} from "./card-rules.js";

describe("constants", () => {
  it("match today's docs and code", () => {
    // docs/PULSE-GUIDELINES.md: "Six columns is the cap".
    expect(PULSE_COLS).toBe(6);
    // docs/BOARD-DESIGN-GUIDELINES.md: "12 data columns max in a table".
    expect(BOARD_COLS).toBe(12);
    // docs/PULSE-GUIDELINES.md: "Rows per table … 8–10 is fine" — the upper end.
    expect(ROWS).toBe(10);
    // The design-review critic's own prose already says 50; card-contract.ts's
    // isName enforces 80 for the model-answer path today — a real, reported
    // gap (spec §4 row 2), not one this module silently closes.
    expect(TITLE_MAX).toBe(50);
  });
});

describe("titleError — title-is-a-name, TOOL cap (50)", () => {
  it("accepts a short name", () => {
    expect(titleError("Store sales vs target · MTD")).toBeNull();
  });

  it("rejects empty", () => {
    expect(titleError("   ")).toMatch(/empty/);
  });

  it("rejects over the 50-character cap", () => {
    const long = "A".repeat(51);
    expect(titleError(long)).toMatch(/50-character cap/);
  });

  it("rejects an imperative", () => {
    expect(titleError("Add a card that shows sales")).toMatch(/instruction, not a name/);
  });

  it("rejects narration", () => {
    expect(titleError("Here's the sales card you asked for")).toMatch(/narrates/);
  });

  it("rejects a sentence (over 8 words, ends in punctuation)", () => {
    expect(titleError("It shows sales moved over the last few days.")).toMatch(/sentence, not a name/);
  });

  it("rejects too many words for a name (over 12, under the character cap)", () => {
    expect(titleError("a b c d e f g h i j k l m")).toMatch(/too many words/);
  });
});

describe("chartTypeError — chart only when the question asked for one", () => {
  it("is fine for a non-chart answerType regardless of the question", () => {
    expect(chartTypeError("table", "how did stores do")).toBeNull();
  });

  it("is fine for a chart when the question asked for one", () => {
    expect(chartTypeError("chart", "show sales trend over time")).toBeNull();
    for (const word of ["chart", "graph", "plot", "trend", "trendline", "sparkline", "visualize", "visualise", "over time"]) {
      expect(CHART_ASK_RE.test(`please ${word} this`)).toBe(true);
    }
  });

  it("errors when a chart is proposed but nothing asked for one", () => {
    expect(chartTypeError("chart", "how did stores do last week")).toMatch(/did not ask for a chart/);
  });

  it("also recognizes the new chart types' own words (stacked, horizontal bar, area chart, hbar)", () => {
    for (const phrase of ["as a stacked bar", "a horizontal bar chart", "an area chart", "as an hbar"]) {
      expect(chartAsked(`show this ${phrase}`)).toBe(true);
      expect(CHART_ASK_SUPPLEMENT_RE.test(phrase)).toBe(true);
    }
    expect(chartAsked("how did stores do last week")).toBe(false);
  });
});

describe("chartSeriesError — series shape by chart type", () => {
  it("is fine for a single-series (or no) chart", () => {
    expect(chartSeriesError(null, null, null)).toBeNull();
    expect(chartSeriesError("bar", null, null)).toBeNull();
    expect(chartSeriesError("bar", ["Sales"], null)).toBeNull();
  });

  it("a stacked chart with fewer than 2 series is refused", () => {
    expect(chartSeriesError("stacked_bar", null, null)).toMatch(/needs 2-6 series/);
    expect(chartSeriesError("stacked_area", ["Retail"], null)).toMatch(/needs 2-6 series/);
  });

  it("caps: line/bar 3, hbar 2, stacked 6", () => {
    expect(chartSeriesError("bar", ["a", "b", "c"], null)).toBeNull();
    expect(chartSeriesError("bar", ["a", "b", "c", "d"], null)).toMatch(/at most 3 series/);
    expect(chartSeriesError("hbar", ["a", "b"], null)).toBeNull();
    expect(chartSeriesError("hbar", ["a", "b", "c"], null)).toMatch(/at most 2 series/);
    expect(chartSeriesError("stacked_bar", ["a", "b", "c", "d", "e", "f"], null)).toBeNull();
    expect(chartSeriesError("stacked_bar", ["a", "b", "c", "d", "e", "f", "g"], null)).toMatch(/at most 6 series/);
  });

  it("every point's values must have one entry per series", () => {
    const bad = [{ value: 1, values: [1, 2] }, { value: 1, values: [1] }];
    expect(chartSeriesError("bar", ["a", "b"], bad)).toMatch(/one entry per series/);
    const good = [{ value: 1, values: [1, 2] }, { value: 3, values: [3, 4] }];
    expect(chartSeriesError("bar", ["a", "b"], good)).toBeNull();
  });
});

describe("CHART_CHOICE_RULE — rendered into both the design-review and the answer prompt", () => {
  it("names every chart type and the never-list", () => {
    for (const kind of ["line", "bar", "hbar", "stacked_bar", "stacked_area"]) {
      expect(CHART_CHOICE_RULE).toContain(kind);
    }
    expect(CHART_CHOICE_RULE).toMatch(/Never:.*pie.*donut/);
  });
});

describe("placeholderBaselineError — a column of one repeated placeholder", () => {
  it("flags a column that is the same placeholder string down every row", () => {
    expect(placeholderBaselineError("vs baseline", ["No baseline available", "No baseline available", "No baseline available"])).toMatch(
      /is a placeholder/,
    );
    expect(placeholderBaselineError("vs baseline", ["Not gathered", "Not gathered"])).toMatch(/is a placeholder/);
  });

  it("does not flag a column of real, varying values", () => {
    expect(placeholderBaselineError("vs baseline", ["+5.4%", "-2.1%", "+0.3%"])).toBeNull();
  });

  it("does not flag when only SOME rows are the placeholder", () => {
    expect(placeholderBaselineError("vs baseline", ["No baseline available", "+5.4%"])).toBeNull();
  });

  it("does not flag an empty or non-string column", () => {
    expect(placeholderBaselineError("vs baseline", [])).toBeNull();
    expect(placeholderBaselineError("sales", [100, 200, 300])).toBeNull();
  });
});

describe("column/row caps", () => {
  it("column cap is BOARD_COLS on a board, PULSE_COLS on a pulse", () => {
    expect(columnCapError(12, "board")).toBeNull();
    expect(columnCapError(13, "board")).toMatch(/exceeds the board cap of 12/);
    expect(columnCapError(6, "pulse")).toBeNull();
    expect(columnCapError(7, "pulse")).toMatch(/exceeds the pulse cap of 6/);
  });

  it("row cap is ROWS", () => {
    expect(rowCapError(10)).toBeNull();
    expect(rowCapError(11)).toMatch(/exceeds the cap of 10/);
  });
});

describe("the baseline decided in code — cardHasBaseline / dropSatisfiedBaselineFindings", () => {
  const withAverage = [
    { Store: "Indiranagar", "Net Sales": "₹52.1L" },
    { Store: "Koramangala", "Net Sales": "₹48.3L" },
    { Store: "Average", "Net Sales": "₹44.6L" },
  ];
  const bare = withAverage.slice(0, 2);
  const LIVE = "The card lacks a baseline or comparison point (e.g., vs target, prior 7 days, or % share of total)";

  it("an Average row, a comparison column or two windows of one measure is a baseline; bare rows are not", () => {
    expect(cardHasBaseline(withAverage)).toBe(true);
    expect(cardHasBaseline([{ Store: "Indiranagar", "Net Sales": "₹52.1L", "vs baseline": "+4%" }])).toBe(true);
    expect(cardHasBaseline([{ Store: "Network average", Sales: 1 }, { Store: "X", Sales: 2 }])).toBe(true);
    expect(cardHasBaseline(bare)).toBe(false);
  });

  it("the live-test finding is dropped when the card has its Average row; kept when it has none; other findings always stand", () => {
    const other = "The title narrates instead of naming the card";
    expect(dropSatisfiedBaselineFindings([LIVE, other], withAverage)).toEqual([other]);
    expect(dropSatisfiedBaselineFindings(["No comparison point is shown"], withAverage)).toEqual([]);
    expect(dropSatisfiedBaselineFindings([LIVE, other], bare)).toEqual([LIVE, other]);
    expect(dropSatisfiedBaselineFindings([LIVE], null)).toEqual([LIVE]);
  });
});

describe("cardRulesForPrompt — moved verbatim from graph.ts's designReview", () => {
  // The EXACT bullet block that was inline in graph.ts's prompt template
  // literal before the move (P1 must not change this text — see
  // .agents/specs/agent-write-tools.md §4 and §7's P1 rows), updated 15-Sep
  // (ask-chart-types) to fold CHART_CHOICE_RULE into the "ONE visual" bullet.
  // Any future, deliberate change to the design-review criteria updates BOTH
  // this fixture and card-rules.ts together.
  const EXPECTED = [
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

  it("renders the design-review card criteria byte-identical to the pre-move text", () => {
    expect(cardRulesForPrompt()).toBe(EXPECTED);
  });

  it("is assembled the same way graph.ts's designReview prompt assembles it (Check for: ... - entityDateCheck ...)", () => {
    const entityDateCheck = "shared entity/date grounding check text";
    const rendered = `Check for:
${cardRulesForPrompt()}
- ${entityDateCheck}
List only concrete, specific issues. If it looks good, return an empty issues array.`;
    const original = `Check for:
${EXPECTED}
- ${entityDateCheck}
List only concrete, specific issues. If it looks good, return an empty issues array.`;
    expect(rendered).toBe(original);
  });
});
