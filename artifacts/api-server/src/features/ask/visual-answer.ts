export type VisualAnswerType = "prose" | "table" | "chart";

/**
 * The five chart shapes Ask Munim can draw (ask-chart-types, 15-Sep —
 * `.agents/specs/ask-chart-types.md`). `line`/`bar`/`hbar` carry 1-3 series
 * (hbar caps at 2 — grouped horizontal bars crowd past that); `stacked_bar`/
 * `stacked_area` carry 2-6 PARTS OF ONE WHOLE, never a baseline. `parseChartType`
 * is the one place a raw model string becomes this type — nothing else should
 * hand-roll the enum check.
 */
export const CHART_TYPES = ["line", "bar", "hbar", "stacked_bar", "stacked_area"] as const;
export type ChartKind = (typeof CHART_TYPES)[number];
export type VisualChartType = ChartKind | null;

export function parseChartType(raw: unknown): VisualChartType {
  return typeof raw === "string" && (CHART_TYPES as readonly string[]).includes(raw) ? (raw as ChartKind) : null;
}

/**
 * `values` carries one number per series, `values[0] === value`, ONLY when
 * the point is part of a validated multi-series chart (chartSeries.length
 * >= 2) — normalizeChartData's job. Absent on every ordinary one-series
 * point, which is exactly today's shape: nothing that reads only `value`
 * (old renderers, the WhatsApp image, a CSV of an old card) has to change.
 */
export interface VisualChartPoint {
  label: string;
  value: number;
  values?: number[];
}

export interface NormalizedVisualAnswer {
  answerType: VisualAnswerType;
  chartType: VisualChartType;
  /** Series names, first = the primary measure. null for a one-series chart (or no chart). */
  chartSeries: string[] | null;
  tableData: Record<string, string | number>[] | null;
  chartData: VisualChartPoint[] | null;
}

// ── Natural order (dates, hours, weekdays, months) ───────────────────────────

/** yyyy-mm or yyyy-mm-dd — the same shape report-mode.ts's labelLooksDated checks. */
const DATE_VALUE = /^\d{4}-\d{2}(-\d{2})?$/;
const WEEKDAY_NAMES = new Set([
  "sun", "mon", "tue", "wed", "thu", "fri", "sat",
  "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
]);
const MONTH_NAMES = new Set([
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
]);
/** "0", "13", "13:00", "9am", "9 am" — an hour-of-day axis. */
const HOUR_VALUE = /^([01]?\d|2[0-3])(:00)?\s*(am|pm)?$/i;

function labelLooksNaturallyOrdered(label: string): boolean {
  const s = label.trim();
  if (!s) return false;
  if (DATE_VALUE.test(s)) return true;
  const lower = s.toLowerCase();
  return WEEKDAY_NAMES.has(lower) || MONTH_NAMES.has(lower) || HOUR_VALUE.test(lower);
}

/** Every label already sits on a recognized order (dates, hours, weekdays, months) — never re-sort these. */
function hasNaturalOrder(labels: readonly string[]): boolean {
  return labels.length > 0 && labels.every(labelLooksNaturallyOrdered);
}

// ── shapeChart — the deterministic post-normalize shaping (ask-chart-types) ──

/**
 * Applied by every normalizer (and by report-mode.ts's promoteVisual) after a
 * chart's points and series are otherwise settled. Two guarantees, both from
 * the shipped points alone, never a new number:
 *
 *   1. sort — a non-dated bar/hbar/stacked_bar is sorted by value desc (a
 *      stacked bar by the SUM of its parts); a chart whose labels already
 *      carry a natural order (dates, hours, weekdays, months) is left as is.
 *   2. auto-hbar — a one-series non-dated bar with more than 8 points, or any
 *      label over 14 characters, reads better sideways.
 */
export function shapeChart(
  chartType: VisualChartType,
  points: VisualChartPoint[],
  chartSeries: string[] | null,
): { chartType: VisualChartType; points: VisualChartPoint[] } {
  if (!chartType || points.length === 0) return { chartType, points };

  let type = chartType;
  let pts = points;

  if (type === "bar" || type === "hbar" || type === "stacked_bar") {
    const labels = pts.map((p) => p.label);
    if (!hasNaturalOrder(labels)) {
      const isStacked = type === "stacked_bar";
      const weight = (p: VisualChartPoint) =>
        isStacked && p.values?.length ? p.values.reduce((sum, v) => sum + v, 0) : p.value;
      pts = [...pts].sort((a, b) => weight(b) - weight(a));
    }
  }

  if (type === "bar" && !chartSeries) {
    const labels = pts.map((p) => p.label);
    if (!hasNaturalOrder(labels) && (pts.length > 8 || labels.some((l) => l.length > 14))) {
      type = "hbar";
    }
  }

  return { chartType: type, points: pts };
}

// ── Series caps by chart type (card-rules.ts's chartSeriesError mirrors these) ─

/** min/max series a chart type accepts when chartSeries is declared. */
function seriesCapFor(chartType: ChartKind): { min: number; max: number } {
  if (chartType === "stacked_bar" || chartType === "stacked_area") return { min: 2, max: 6 };
  if (chartType === "hbar") return { min: 2, max: 2 };
  return { min: 2, max: 3 }; // line, bar
}

function normalizeChartSeries(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const names = raw.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim());
  return names.length >= 2 ? names : null;
}

/**
 * Parse chartData, with `chartSeries` and each point's `values` when the
 * chart is multi-series. A malformed multi-series payload — a series-count
 * outside the chart type's cap, a `values` length mismatch, a non-finite
 * entry, or `values[0] !== value` — degrades to the first series only
 * (chartSeries: null, each point keeps its primary value); the points
 * themselves are never dropped for that reason. A stacked type that degrades
 * because it has fewer than 2 series becomes "bar" — a stack of one part
 * isn't a stack.
 */
export function normalizeChartData(
  value: unknown,
  rawSeries: unknown,
  chartType: VisualChartType,
): { points: VisualChartPoint[] | null; chartSeries: string[] | null; chartType: VisualChartType } {
  if (!Array.isArray(value) || value.length === 0) return { points: null, chartSeries: null, chartType };

  const points: VisualChartPoint[] = [];
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      return { points: null, chartSeries: null, chartType };
    }
    const point = candidate as Record<string, unknown>;
    const label = typeof point.label === "string" ? point.label.trim() : String(point.label ?? "").trim();
    const rawValue = point.value;
    const numericValue =
      typeof rawValue === "number"
        ? rawValue
        : typeof rawValue === "string" && rawValue.trim()
          ? Number(rawValue)
          : Number.NaN;

    if (!label || !Number.isFinite(numericValue)) return { points: null, chartSeries: null, chartType };

    const values = Array.isArray(point.values)
      ? point.values.map((v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN))
      : undefined;

    points.push(values ? { label, value: numericValue, values } : { label, value: numericValue });
  }

  const capType: ChartKind = chartType ?? "bar";
  const isStacked = capType === "stacked_bar" || capType === "stacked_area";
  const toSingleSeries = (nextType: VisualChartType) => ({
    points: points.map((p) => ({ label: p.label, value: p.values?.[0] ?? p.value })),
    chartSeries: null,
    chartType: nextType,
  });

  const seriesNames = normalizeChartSeries(rawSeries);
  if (!seriesNames) return toSingleSeries(isStacked ? "bar" : chartType);

  const cap = seriesCapFor(capType);
  if (seriesNames.length < cap.min || seriesNames.length > cap.max) {
    return toSingleSeries(isStacked ? "bar" : chartType);
  }

  const malformed = points.some(
    (p) =>
      !p.values ||
      p.values.length !== seriesNames.length ||
      p.values.some((v) => !Number.isFinite(v)) ||
      Math.abs(p.values[0]! - p.value) > 1e-9,
  );
  if (malformed) return toSingleSeries(isStacked ? "bar" : chartType);

  return { points, chartSeries: seriesNames, chartType: chartType ?? "bar" };
}

function looksNumericCell(v: unknown): boolean {
  if (typeof v === "number") return true;
  if (typeof v !== "string") return false;
  return /^₹?\s*-?[\d,]+(?:\.\d+)?\s*(?:Cr|L|K)?\s*%?$/i.test(v.trim());
}

/** Column NAMES that mean "this is the entity/date axis". Anchored at the
 *  start with a word boundary, so "Store" and "Category performance" match
 *  while "Sales per Store" and "Storefront" don't. */
const ENTITY_COLUMN_NAME =
  /^(store|category|channel|region|area|city|catchment|sku|product|item|brand|date|day|week|month|hour|label|name|entity|group|segment|metric|type)\b/i;

/**
 * House column order (30-Aug): the ENTITY/date column comes FIRST, metric
 * columns after — the model sometimes emits "Sales | Category", which reads
 * backwards. Deterministic, no model involved. The entity column is found by
 * NAME first, cells second:
 *   1. a name-matched column with mostly non-numeric cells,
 *   2. else any name-matched column — "Store" full of numeric codes ("101")
 *      is still the entity (Abhishek, 30-Aug: cells alone can't tell a code
 *      column from a metric),
 *   3. else the first mostly-non-numeric column (the original heuristic) —
 *      which alone also mistook prose-valued metrics ("not computable…")
 *      for the entity.
 * A table that is all unnamed numbers, or already ordered, passes through
 * untouched. JSON objects keep insertion order, so rebuilding each row
 * rebuilds the render order everywhere.
 */
export function orderTableColumns(
  rows: Record<string, string | number>[],
): Record<string, string | number>[] {
  if (rows.length === 0) return rows;
  const cols = Object.keys(rows[0]!);
  if (cols.length < 2) return rows;
  const numericCount = (c: string) => rows.filter((r) => looksNumericCell(r[c])).length;
  const mostlyText = (c: string) => numericCount(c) <= rows.length / 2;
  const named = cols.filter((c) => ENTITY_COLUMN_NAME.test(c.trim()));
  const labelCol = named.find(mostlyText) ?? named[0] ?? cols.find(mostlyText);
  if (!labelCol || labelCol === cols[0]) return rows;
  const ordered = [labelCol, ...cols.filter((c) => c !== labelCol)];
  return rows.map((r) => Object.fromEntries(ordered.filter((c) => c in r).map((c) => [c, r[c]!])));
}

function normalizeTableData(value: unknown): Record<string, string | number>[] | null {
  if (!Array.isArray(value)) return null;

  const rows = value.flatMap((candidate): Record<string, string | number>[] => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const entries = Object.entries(candidate);
    if (
      entries.length === 0 ||
      entries.some(([, cell]) => typeof cell !== "string" && !(typeof cell === "number" && Number.isFinite(cell)))
    ) {
      return [];
    }
    return [Object.fromEntries(entries) as Record<string, string | number>];
  });

  return rows.length ? orderTableColumns(rows) : null;
}

// ── Multi-card answer sets (2026-08-29) ─────────────────────────────────────

/**
 * One card of a user-enumerated card set ("two pulse cards: 1)… 2)…").
 * Each card is a self-contained mini-answer: its own name, prose, and
 * visuals — so a pulse can hold one pulse_card per entry and every delivery
 * surface renders it with the ordinary answer machinery.
 */
export interface AskAnswerCard {
  title: string;
  answer: string;
  stats: { label: string; value: string }[] | null;
  tableData: Record<string, string | number>[] | null;
  chartData: VisualChartPoint[] | null;
  chartType: VisualChartType;
  chartSeries: string[] | null;
}

const MAX_ANSWER_CARDS = 6;
const MAX_CARD_STATS = 4;

/**
 * Normalize the model's `cards` emission. Structural only — figures are the
 * answer model's responsibility under the same grounding rules as the main
 * answer. A malformed card is dropped, not repaired; fewer than TWO valid
 * cards returns [] (a "set" of one is just the answer, and the flat
 * answer/tableData already carries it).
 */
export function normalizeAnswerCards(value: unknown): AskAnswerCard[] {
  if (!Array.isArray(value)) return [];
  const cards: AskAnswerCard[] = [];
  for (const candidate of value.slice(0, MAX_ANSWER_CARDS)) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const c = candidate as Record<string, unknown>;
    const title = typeof c.title === "string" ? c.title.trim() : "";
    const answer = typeof c.answer === "string" ? c.answer.trim() : "";
    if (!title || !answer) continue;

    const stats = Array.isArray(c.stats)
      ? (c.stats as unknown[])
          .filter(
            (s): s is { label: string; value: string } =>
              s !== null &&
              typeof s === "object" &&
              typeof (s as Record<string, unknown>).label === "string" &&
              ((s as Record<string, unknown>).label as string).trim().length > 0 &&
              (typeof (s as Record<string, unknown>).value === "string" ||
                typeof (s as Record<string, unknown>).value === "number"),
          )
          .map((s) => ({ label: s.label.trim(), value: String(s.value) }))
          .slice(0, MAX_CARD_STATS)
      : [];
    const tableData = normalizeTableData(c.tableData);
    const declaredChartType = parseChartType(c.chartType);
    const chartResult = normalizeChartData(c.chartData, c.chartSeries, declaredChartType);
    let chartData = chartResult.points;
    let chartType = chartResult.chartType;
    let chartSeries = chartResult.chartSeries;
    if (chartType && chartData) {
      const shaped = shapeChart(chartType, chartData, chartSeries);
      chartType = shaped.chartType;
      chartData = shaped.points;
    }
    // A card with a name and a sentence but no data of its own is chrome,
    // not a card — it cannot refresh or render as a digest card.
    if (!stats.length && !tableData && !chartData) continue;

    cards.push({
      title: title.slice(0, 80),
      answer,
      stats: stats.length ? stats : null,
      tableData,
      chartData,
      chartType,
      chartSeries,
    });
  }
  return cards.length >= 2 ? cards : [];
}

/**
 * Convert Gemini's loose visualization fields into one renderable visual.
 *
 * Usable data wins over a mislabeled answerType, while malformed/empty data is
 * removed so the client can safely fall back to the prose answer.
 */
export function normalizeVisualAnswer(parsed: Record<string, unknown>): NormalizedVisualAnswer {
  const rawAnswerType = parsed.answerType;
  const declaredType: VisualAnswerType =
    rawAnswerType === "table" ? "table" : rawAnswerType === "chart" ? "chart" : "prose";
  const declaredChartType = parseChartType(parsed.chartType);
  const chartResult = normalizeChartData(parsed.chartData, parsed.chartSeries, declaredChartType);
  const chartData = chartResult.points;
  const tableData = normalizeTableData(parsed.tableData);

  if (chartData && (declaredType === "chart" || declaredChartType !== null || !tableData)) {
    const shaped = shapeChart(chartResult.chartType ?? "bar", chartData, chartResult.chartSeries);
    return {
      answerType: "chart",
      chartType: shaped.chartType,
      chartSeries: chartResult.chartSeries,
      tableData: null,
      chartData: shaped.points,
    };
  }

  if (tableData) {
    return { answerType: "table", chartType: null, chartSeries: null, tableData, chartData: null };
  }

  if (chartData) {
    const shaped = shapeChart(chartResult.chartType ?? "bar", chartData, chartResult.chartSeries);
    return {
      answerType: "chart",
      chartType: shaped.chartType,
      chartSeries: chartResult.chartSeries,
      tableData: null,
      chartData: shaped.points,
    };
  }

  return { answerType: "prose", chartType: null, chartSeries: null, tableData: null, chartData: null };
}
