/**
 * propose_card — the agent engine's board/tile edit tool, in code
 * (`.agents/specs/agent-write-tools.md` §2).
 *
 * The model says WHAT it wants (action, target, a card spec naming evidence
 * ids); everything else is decided here, by the same code that already
 * decides it for the workflow engine:
 *   · the target is resolved with card-proposals.ts (title/id match, and the
 *     replace-vs-add similarity scoring when the model names no target) — the
 *     model adds intent, the thresholds stay where they are;
 *   · the card is built from the evidence ledger (breakdown-shape.ts pivots a
 *     breakdown; numbers are only ever executor results or, for a pure
 *     presentation edit, the tile's own stored figures re-arranged);
 *   · the card is validated by card-rules.ts (title-is-a-name with the 50-char
 *     TOOL cap, chart only when the question asked, placeholder columns,
 *     column/row caps, baseline on a new date-scoped card) and then by
 *     board-card-contract.ts's buildBoardCardSpec — the same verdict the route
 *     reads today.
 * No write happens here or anywhere in the loop: the result is a PROPOSAL the
 * user approves in the UI, through the ordinary board endpoints.
 *
 * Pure apart from the injected board lookup (CardProposalsDeps, loaded lazily
 * by card-proposals.ts) — no static @workspace/db import.
 */
import type { AskResult, BoardEditProposal } from "./ask-service.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";
import { buildBoardCardSpec, type BoardCardVerdict } from "./board-card-contract.js";
import { ENTITY_LABELS, MONEY_RE, entityLabel, formatValue, shapeBreakdown, titleCase, windowLabelOf } from "./breakdown-shape.js";
import { cardHasBaseline, chartSeriesError, chartTypeError, columnCapError, placeholderBaselineError, rowCapError, titleError } from "./card-rules.js";
import { computeBoardProposal, findBoardTile, matchTileByTitle, tileRefParts, type CardProposalsDeps } from "./card-proposals.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import type { PulseToolProposal } from "./draft-pulse.js";
import { CHART_TYPES, type ChartKind, type VisualChartType } from "./visual-answer.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ProposeAction = "add" | "replace" | "remove" | "move";
export const PROPOSE_ACTIONS: readonly ProposeAction[] = ["add", "replace", "remove", "move"];
type Direction = "up" | "down" | "top" | "bottom";
const DIRECTIONS: readonly Direction[] = ["up", "down", "top", "bottom"];

/**
 * Where the ask is editing (AskOptions.editTarget): the board in context, one
 * tile on it ("slug:cardId"), a pulse (its id) or one pulse card
 * ("pulseId:cardId"). propose_card reads board/tile; draft_pulse reads pulse.
 */
export interface EditTarget {
  kind: "board" | "tile" | "pulse" | "pulse-card";
  ref: string;
  label?: string | null;
}

/** A tile's stored rendered answer — what a presentation-only edit re-arranges. */
export interface StoredTileAnswer {
  answerType?: string | null;
  chartType?: VisualChartType;
  chartSeries?: string[] | null;
  tableData?: Record<string, string | number>[] | null;
  chartData?: { label: string; value: number; values?: number[] }[] | null;
  /** boardCard.spec.metrics of the stored tile. */
  metrics?: { table: string; metricName: string; displayLabel: string }[] | null;
}

/**
 * A tile turn's stored plan, seeded into the agent loop as evidence
 * e0…e(n-1) (AskOptions.tilePlan): the model cites these ids for a pure
 * presentation change instead of re-running anything. Ids for results the
 * loop gathers itself start at e(n).
 */
export interface SeededTile {
  calls: MetricCall[];
  sourceQuestion?: string | null;
  title?: string | null;
  answer?: StoredTileAnswer | null;
}

export interface BoardToolProposal {
  kind: "board";
  tool: "propose_card";
  action: ProposeAction;
  attachable: boolean;
  errors: string[];
  /** replace with the tile's own stored evidence — no executor call was needed. */
  presentationOnly: boolean;
  /** A failed proposal the model may no longer retry (the second failure ends the attempt). */
  final: boolean;
  /** The placement the approval card shows. Absent when the target could not be resolved. */
  boardProposal?: BoardEditProposal;
  /** add/replace: the card, validated. */
  boardCard?: BoardCardVerdict;
}

/** Every proposal the agent's write tools can hand back. */
export type AgentProposal = BoardToolProposal | PulseToolProposal;

export interface ProposeContext {
  question: string;
  ledger: MetricResult[];
  seeded?: SeededTile;
  editTarget?: EditTarget;
  /** The column/row caps depend on where the card lands. */
  destination?: "board" | "pulse" | "none";
  deps?: CardProposalsDeps;
  /**
   * The question the chart-only-when-asked rule reads (card-rules
   * chartTypeError); defaults to `question`. The workflow's proposal node
   * (workflow-proposals.ts) passes the reused answer's question too, so an edit
   * that keeps a chart the user asked for earlier is not refused.
   */
  vizQuestion?: string;
  /**
   * The card's source question (spec.sourceQuestion — the tile's description,
   * the question a refresh re-asks); defaults to `question`. On a command turn
   * ("add this to my board") it is the originating analytic question.
   */
  sourceQuestion?: string;
}

interface CardSpecArgs {
  title?: string;
  answerType?: "table" | "chart" | "number";
  chartType?: ChartKind;
  evidence?: string[];
  columns?: string[];
  baseline?: string;
  component?: string;
}

type Row = Record<string, string | number>;

interface BuiltCard {
  title: string;
  answerType: "table" | "chart";
  chartType: VisualChartType;
  /** Series names, first = the primary measure. null for a one-series chart. */
  chartSeries: string[] | null;
  tableData: Row[] | null;
  chartData: { label: string; value: number; values?: number[] }[] | null;
  metrics: { table: string; metricName: string; displayLabel: string }[];
  metricCalls: MetricCall[];
  sourceQuestion: string;
  presentationOnly: boolean;
}

// ── Argument parsing ──────────────────────────────────────────────────────────

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function specArgs(raw: unknown): CardSpecArgs {
  const s = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const answerType = ["table", "chart", "number"].includes(String(s["answerType"])) ? (s["answerType"] as CardSpecArgs["answerType"]) : undefined;
  const chartType = (CHART_TYPES as readonly string[]).includes(String(s["chartType"])) ? (s["chartType"] as CardSpecArgs["chartType"]) : undefined;
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : undefined);
  return {
    title: str(s["title"]),
    answerType,
    chartType,
    evidence: list(s["evidence"]),
    columns: list(s["columns"]),
    baseline: str(s["baseline"]),
    component: str(s["component"]),
  };
}

export function parseEvidenceId(id: string): number | null {
  const m = /^\s*e(\d+)\s*$/i.exec(id);
  return m ? Number(m[1]) : null;
}

// ── Evidence ──────────────────────────────────────────────────────────────────

type Resolved = { kind: "seeded"; call: MetricCall } | { kind: "ledger"; result: MetricResult };

function resolveEvidence(ids: string[], ctx: ProposeContext): { items: Resolved[]; errors: string[] } {
  const n = ctx.seeded?.calls.length ?? 0;
  const total = n + ctx.ledger.length;
  const range = total ? `e0…e${total - 1}` : "none yet";
  const items: Resolved[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    const k = parseEvidenceId(id);
    if (k === null) {
      errors.push(`"${id}" is not an evidence id (ids look like e0, e1; in the ledger: ${range})`);
      continue;
    }
    if (k < n) {
      items.push({ kind: "seeded", call: ctx.seeded!.calls[k]! });
      continue;
    }
    const r = ctx.ledger[k - n];
    if (!r) {
      errors.push(`${id} is not in the evidence ledger (in the ledger: ${range}) — run the metric first, then propose`);
      continue;
    }
    if (r.status !== "ok") {
      errors.push(`${id} did not succeed (${r.status}${r.reason ? `: ${r.reason}` : ""}) — it cannot fill a card`);
      continue;
    }
    items.push({ kind: "ledger", result: r });
  }
  return { items, errors };
}

function displayLabelOf(call: MetricCall, fallback: string): string {
  const def = call.metric ? SEMANTIC_LAYER.tables[call.table]?.metrics.find((m) => m.name === call.metric) : undefined;
  return def?.displayName ?? fallback;
}

function metricRefsOf(calls: MetricCall[], labels: Map<string, string> = new Map()): BuiltCard["metrics"] {
  const seen = new Set<string>();
  const out: BuiltCard["metrics"] = [];
  for (const c of calls) {
    if (!c.metric) continue;
    const key = `${c.table}.${c.metric}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ table: c.table, metricName: c.metric, displayLabel: labels.get(key) ?? displayLabelOf(c, c.metric) });
  }
  return out;
}

// ── Numbers as the tile shows them (mirrors the client's numOf) ───────────────

/** "₹1.2L", "1,234", "12%" → a number; NaN when the cell is not a figure. */
export function figureOf(v: unknown): number {
  if (typeof v === "number") return v;
  const s = String(v ?? "").replace(/[₹,%\s]/g, "").replace(/^−/, "-");
  const m = /^(-?[\d.]+)(Cr|L|k|K)?$/.exec(s);
  if (!m) return NaN;
  const n = parseFloat(m[1]!);
  return m[2] === "Cr" ? n * 1_00_00_000 : m[2] === "L" ? n * 1_00_000 : m[2]?.toLowerCase() === "k" ? n * 1_000 : n;
}

const isFigure = (v: unknown): boolean => !Number.isNaN(figureOf(v));

/** A table's chart points: the first non-figure column is the label, the first figure column the value (≤10 rows, as the tile's own toggle draws it). */
function chartFromTable(rows: Row[]): { label: string; value: number }[] {
  if (!rows.length) return [];
  const keys = Object.keys(rows[0]!);
  const labelKey = keys.find((k) => !isFigure(rows[0]![k])) ?? keys[0]!;
  const valueKey = keys.find((k) => k !== labelKey && isFigure(rows[0]![k]));
  if (!valueKey) return [];
  return rows.slice(0, 10).map((r) => ({ label: String(r[labelKey]), value: figureOf(r[valueKey]) }));
}

// ── Columns ───────────────────────────────────────────────────────────────────

const norm = (s: string) => s.trim().toLowerCase();

/** A column label reduced to its words — "Net Sales (₹) · last 7 days" → "net sales" — so the answer's names match the code's. */
function colKey(s: string): string {
  return s
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s·\s.*$/, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The card column a spec column names: exact, then by its words, then one containing the other. */
function matchColumn(have: string[], c: string): string | undefined {
  const k = colKey(c);
  return (
    have.find((h) => norm(h) === norm(c)) ??
    (k ? have.find((h) => colKey(h) === k) : undefined) ??
    (k ? have.find((h) => colKey(h) && (colKey(h).includes(k) || k.includes(colKey(h)))) : undefined)
  );
}

/**
 * Apply the spec's column list to the rows: reorder/subset by label (matched
 * loosely — the model names columns as the answer showed them, code builds
 * "Net Sales (₹) · last 7 days"), or a positional rename when every column is
 * listed once. Columns it cannot match never fail the card: the code-built
 * columns stand, the matched ones first in the order given (live test 15-Sep:
 * 4 of 4 propose_card failures were column names, and none was retried).
 */
function applyColumns(rows: Row[], columns: string[] | undefined): { rows: Row[]; errors: string[] } {
  if (!columns?.length || !rows.length) return { rows, errors: [] };
  const have = Object.keys(rows[0]!);
  const picked = columns.map((c) => matchColumn(have, c));
  if (picked.every((k): k is string => Boolean(k)) && new Set(picked).size === picked.length) {
    return { rows: rows.map((r) => Object.fromEntries(picked.map((k) => [k, r[k]!]))), errors: [] };
  }
  if (!picked.some(Boolean) && columns.length === have.length && new Set(columns.map(norm)).size === columns.length) {
    return { rows: rows.map((r) => Object.fromEntries(have.map((k, i) => [columns[i]!, r[k]!]))), errors: [] };
  }
  const first = [...new Set(picked.filter((k): k is string => Boolean(k)))];
  const order = [...first, ...have.filter((h) => !first.includes(h))];
  return { rows: rows.map((r) => Object.fromEntries(order.map((k) => [k, r[k]!]))), errors: [] };
}

// ── The baseline ──────────────────────────────────────────────────────────────

// cardHasBaseline lives in card-rules.ts (the one source: design review reads it too); re-exported here.
export { cardHasBaseline };

/**
 * The baseline code supplies when a table has none: an "Average" row, each
 * figure the mean of the rows shown in that column (for a store breakdown,
 * the store average; for a stock snapshot, the same). Null when the table is
 * not an entity/date table with figures, or has one row.
 */
export function withAverageRow(rows: Row[]): Row[] | null {
  if (rows.length < 2) return null;
  const cols = Object.keys(rows[0]!);
  const labelCol = cols[0]!;
  if (cols.length < 2 || rows.every((r) => isFigure(r[labelCol]))) return null;
  // Rows of DIFFERENT measures ("Measure" / "Metric" tables) have no average.
  if (/^(?:measure|metric)s?$/i.test(labelCol)) return null;
  const avg: Row = { [labelCol]: "Average" };
  let figures = 0;
  for (const c of cols.slice(1)) {
    const vals = rows.map((r) => figureOf(r[c]));
    if (vals.some((v) => Number.isNaN(v))) {
      avg[c] = "—";
      continue;
    }
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sample = String(rows[0]![c] ?? "");
    avg[c] = /₹/.test(sample) ? formatValue(mean, true) : /%\s*$/.test(sample) ? `${mean.toFixed(1)}%` : typeof rows[0]![c] === "number" ? Math.round(mean * 10) / 10 : formatValue(mean, false);
    figures++;
  }
  return figures ? [...rows, avg] : null;
}

/** Entity/date first: a first column that holds only figures is the wrong way round. */
function orientationError(rows: Row[]): string | null {
  if (!rows.length) return null;
  const first = Object.keys(rows[0]!)[0];
  if (first === undefined || Object.keys(rows[0]!).length < 2) return null;
  return rows.every((r) => isFigure(r[first])) ? `the first column "${first}" holds figures — put the entity or date column first, metrics as columns` : null;
}

// ── Building the card ─────────────────────────────────────────────────────────

/** A pure presentation edit: the tile's stored figures, re-arranged. No executor call. */
function reshapeStored(stored: StoredTileAnswer, spec: CardSpecArgs, seeded: SeededTile): { card?: Omit<BuiltCard, "title" | "sourceQuestion" | "presentationOnly">; errors: string[] } {
  const tableData = stored.tableData?.length ? stored.tableData : null;
  const chartData = stored.chartData?.length ? stored.chartData : null;
  const want = spec.answerType ?? (stored.answerType === "chart" ? "chart" : "table");
  const metrics = stored.metrics?.length ? stored.metrics : metricRefsOf(seeded.calls);
  if (want === "chart") {
    const points = chartData ?? (tableData ? chartFromTable(tableData) : []);
    if (points.length < 2) return { errors: ["the tile has no chart data for that view — run_metric its stored calls again (the preamble lists them) and build the chart from those results"] };
    const dated = points.some((p) => /\d{4}-\d{2}-\d{2}|\b\d{1,2} [A-Z][a-z]{2}\b/.test(p.label));
    // A new chartType invalidates the stored series pairing (a table reshaped
    // into a chart has none, and re-typing a chart clears it too — the model
    // must re-cite the evidence, through the ledger path, to get a new one).
    const chartType = spec.chartType ?? stored.chartType ?? (dated ? "line" : "bar");
    const chartSeries = spec.chartType ? null : (stored.chartSeries ?? null);
    return { card: { answerType: "chart", chartType, chartSeries, tableData: null, chartData: points, metrics, metricCalls: seeded.calls }, errors: [] };
  }
  const baseRows: Row[] | null = tableData ?? (chartData ? chartData.map((p) => ({ Item: p.label, [metrics[0]?.displayLabel ?? "Value"]: p.value })) : null);
  if (!baseRows?.length) return { errors: ["the tile has no stored rows to show as a table — run_metric its stored calls again and build the card from those results"] };
  const { rows, errors } = applyColumns(baseRows, spec.columns);
  if (want === "number" && rows.length !== 1) errors.push(`answerType "number" needs one figure, the tile has ${rows.length} rows — use a table`);
  return { card: { answerType: "table", chartType: null, chartSeries: null, tableData: rows, chartData: null, metrics, metricCalls: seeded.calls }, errors };
}

/** The one numeric column of an executor row set, other than the grouping keys. */
function valueKeyOf(rows: Record<string, unknown>[], exclude: string[]): string | null {
  const keys = Object.keys(rows[0] ?? {}).filter((k) => !exclude.includes(k) && rows.some((r) => typeof r[k] === "number"));
  return keys.length === 1 ? keys[0]! : null;
}

const DATE_KEY_RE = /^(date|day|trading_date|dt|week|month)$/i;

/** Series caps by chart type — mirrors card-rules.ts's chartSeriesError. */
function seriesCapFor(chartType: ChartKind): number {
  if (chartType === "stacked_bar" || chartType === "stacked_area") return 6;
  if (chartType === "hbar") return 2;
  return 3;
}

/**
 * A multi-series chart from 2+ CITED breakdowns ("show last week too", "vs
 * last week", "as a stacked bar"): every series is a real evidence result —
 * the current call and its baseline (offsetDays), or several parts of one
 * whole. Never invented: the breakdowns are paired by matching, in-order
 * labels (the same dimension/date axis); anything else is refused with the
 * reason named, not guessed at.
 */
function buildMultiSeriesChart(
  series: MetricResult[],
  spec: CardSpecArgs,
): { card?: Omit<BuiltCard, "title" | "sourceQuestion" | "presentationOnly">; errors: string[] } {
  const chartType: ChartKind = spec.chartType ?? "bar";
  const cap = seriesCapFor(chartType);
  if (series.length > cap) {
    return { errors: [`chartType "${chartType}" allows at most ${cap} series; ${series.length} breakdowns were cited`] };
  }

  const isStacked = chartType === "stacked_bar" || chartType === "stacked_area";
  if (isStacked) {
    // A stack of parts shares its date range (retail vs web sales, THIS
    // week); the same metric over DIFFERENT date ranges is a baseline
    // comparison, not a stack — refuse it toward bar/line instead.
    const metrics = series.map((r) => r.call.metric);
    const sameMetric = metrics.every((m) => m === metrics[0]);
    const ranges = series.map((r) => JSON.stringify(r.call.dateRange ?? null));
    const sameRange = ranges.every((d) => d === ranges[0]);
    if (sameMetric && !sameRange) {
      return {
        errors: [
          `chartType "${chartType}" needs PARTS OF ONE WHOLE, not a baseline: these ${series.length} breakdowns are the same metric over different date ranges — use "bar" or "line" for a vs-baseline comparison instead`,
        ],
      };
    }
  }

  // Pairing (16-Sep-2026): each breakdown comes back in its OWN order (the
  // executor sorts by value), and a baseline over dates carries DIFFERENT
  // dates by design (last week's days). So entity rows pair by label, as a
  // set; dated rows pair day-by-day in date order and take the current
  // (first) series' dates as the labels.
  const keyed = (r: MetricResult): { dated: boolean; rows: { label: string; row: Record<string, unknown> }[] } | null => {
    const rows = r.series;
    if (!rows?.length) return null;
    const keys = Object.keys(rows[0]!);
    const dateKey = keys.find((k) => DATE_KEY_RE.test(k)) ?? null;
    const dim = r.call.dimension?.find((d) => d !== dateKey) ?? keys.find((k) => k !== dateKey && rows.every((x) => typeof x[k] !== "number")) ?? null;
    const labelKey = dateKey ?? dim;
    if (!labelKey) return null;
    const out = rows.map((x) => ({ label: String(x[labelKey]), row: x as Record<string, unknown> }));
    if (dateKey) out.sort((a, b) => a.label.localeCompare(b.label));
    return { dated: !!dateKey, rows: out };
  };
  const all = series.map(keyed);
  if (all.some((k) => !k)) return { errors: ["the cited evidence has no labeled rows to chart"] };
  const first = all[0]!;
  const mismatch = {
    errors: [
      "the cited evidence does not cover the same entities/days in every series — a multi-series chart needs the SAME stores/categories (or the same number of days) across every series (e.g. a breakdown and its baseline call with offsetDays); run them with matching dimensions and windows, or propose a table instead",
    ],
  };
  if (all.some((k) => k!.dated !== first.dated || k!.rows.length !== first.rows.length)) return mismatch;
  const aligned: Record<string, unknown>[][] = [first.rows.map((x) => x.row)];
  for (const k of all.slice(1)) {
    if (first.dated) {
      aligned.push(k!.rows.map((x) => x.row));
      continue;
    }
    const byLabel = new Map(k!.rows.map((x) => [x.label, x.row]));
    const rows = first.rows.map((x) => byLabel.get(x.label));
    if (rows.some((r) => !r)) return mismatch;
    aligned.push(rows as Record<string, unknown>[]);
  }
  const labels = first.rows.map((x) => x.label);

  const valueKeys = series.map((r) => valueKeyOf(r.series!, []));
  if (valueKeys.some((k) => !k)) return { errors: ["a chart series needs exactly one numeric measure per breakdown"] };
  // Series names (16-Sep-2026, chart-types-12 ct-05): a name is a word, not a
  // number, so the tool's own column names win when it gave one per series
  // ("Retail Sales", "Web Sales"). Otherwise the metric's display name, and
  // where two would read the same, what actually tells them apart: a filter
  // only this call carries (store_id = web → "Web"), then the window ("Net
  // Sales (₹)" for both the current and prior period). The live failure was
  // retail vs web over the SAME window, named "Category Sales (₹)" and
  // "Category Sales (₹) · last 30 days".
  const given = (spec.columns ?? []).map((c) => c.trim()).filter(Boolean);
  const named = given.length === series.length + 1 ? given.slice(1) : given.length === series.length ? given : null;
  const filterKey = (f: unknown) => JSON.stringify(f);
  const distinguishing = (r: MetricResult): string | null => {
    const mine = (r.call.filters ?? []) as { column?: string; op?: string; value?: unknown }[];
    const others = series.filter((x) => x !== r).map((x) => new Set(((x.call.filters ?? []) as unknown[]).map(filterKey)));
    const own = mine.filter((f) => others.every((o) => !o.has(filterKey(f))));
    const eq = own.find((f) => f.op === "eq" && f.column && f.value !== undefined);
    return eq ? entityLabel(eq.column!, eq.value as string) : null;
  };
  const base = series.map((r) => displayLabelOf(r.call, r.label));
  const chartSeries =
    named && new Set(named).size === named.length
      ? named
      : series.map((r, i) => {
          if (base.filter((b) => b === base[i]).length === 1) return base[i]!;
          const d = distinguishing(r);
          if (d) return `${base[i]} · ${d}`;
          const w = windowLabelOf(r.call.dateRange);
          return i > 0 && w ? `${base[i]} · ${w}` : base[i]!;
        });
  const points = labels.map((label, i) => {
    const values = aligned.map((rows, si) => Number(rows[i]![valueKeys[si]!]));
    return { label, value: values[0]!, values };
  });

  return {
    card: {
      answerType: "chart",
      chartType,
      chartSeries,
      tableData: null,
      chartData: points,
      metrics: metricRefsOf(series.map((r) => r.call)),
      metricCalls: series.map((r) => r.call),
    },
    errors: [],
  };
}

/** A card from executor results in the ledger — shaped, never computed. */
function buildFromResults(results: MetricResult[], spec: CardSpecArgs): { card?: Omit<BuiltCard, "title" | "sourceQuestion" | "presentationOnly">; codeTitle?: string; errors: string[] } {
  const calls = results.map((r) => r.call);
  const labels = new Map(results.filter((r) => r.call.metric).map((r) => [`${r.call.table}.${r.call.metric}`, displayLabelOf(r.call, r.label)] as const));
  const metrics = metricRefsOf(calls, labels);
  const series = results.filter((r) => Array.isArray(r.series));
  const scalars = results.filter((r) => !Array.isArray(r.series));
  const want = spec.answerType ?? (series.length ? "table" : scalars.length === 1 ? "number" : "table");
  if (series.length && scalars.length) {
    return { errors: ["the evidence mixes breakdowns and single numbers — a card is one shape; propose it from breakdowns or from single numbers"] };
  }

  if (series.length) {
    if (series.length === 1) {
      const r = series[0]!;
      const rows = r.series!;
      if (!rows.length) return { errors: [`the breakdown has no rows — nothing to put on a card`] };
      const keys = Object.keys(rows[0]!);
      const dateKey = keys.find((k) => DATE_KEY_RE.test(k)) ?? null;
      const dim = r.call.dimension?.find((d) => d !== dateKey) ?? keys.find((k) => k !== dateKey && rows.every((x) => typeof x[k] !== "number")) ?? null;
      const valueKey = valueKeyOf(rows, [dim ?? "", dateKey ?? ""]);
      if (want === "chart") {
        if (!valueKey) return { errors: ["a chart holds one measure; this breakdown has several — use a table"] };
        const entities = dim ? new Set(rows.map((x) => String(x[dim]))) : new Set([""]);
        if (dateKey && entities.size > 1) return { errors: [`a chart holds one series; this breakdown has ${entities.size} ${dim} values over dates — use a table, or filter to one`] };
        const ordered = dateKey ? [...rows].sort((a, b) => String(a[dateKey]).localeCompare(String(b[dateKey]))) : [...rows].sort((a, b) => Number(b[valueKey]) - Number(a[valueKey]));
        const points = ordered.map((x) => ({ label: dateKey ? String(x[dateKey]) : entityLabel(dim ?? "", x[dim ?? ""]), value: Number(x[valueKey]) }));
        return { card: { answerType: "chart", chartType: spec.chartType ?? (dateKey ? "line" : "bar"), chartSeries: null, tableData: null, chartData: points, metrics, metricCalls: calls }, errors: [] };
      }
      const shaped = dim ? shapeBreakdown(rows, dim, r.call.metric, windowLabelOf(r.call.dateRange)) : null;
      const base: Row[] =
        shaped?.rows ??
        rows.map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [ENTITY_LABELS[k] ?? titleCase(k), k === dim ? entityLabel(k, v) : formatValue(v, MONEY_RE.test(k))])));
      const { rows: out, errors } = applyColumns(base, spec.columns);
      if (want === "number" && out.length !== 1) errors.push(`answerType "number" needs one figure; this breakdown has ${out.length} rows — use a table`);
      return { card: { answerType: "table", chartType: null, chartSeries: null, tableData: out, chartData: null, metrics, metricCalls: calls }, codeTitle: shaped?.title, errors };
    }
    // Several breakdowns AND a chart was asked for: a multi-series chart,
    // built from these cited results — never invented (buildMultiSeriesChart).
    if (want === "chart") return buildMultiSeriesChart(series, spec);
    // Otherwise: joined on their one shared, non-date grouping, into a table.
    const dims = series.map((r) => (r.call.dimension ?? []).filter((d) => !DATE_KEY_RE.test(d)));
    const dim = dims[0]?.length === 1 && dims.every((d) => d.length === 1 && d[0] === dims[0]![0]) ? dims[0]![0]! : null;
    if (!dim || series.some((r) => Object.keys(r.series![0] ?? {}).some((k) => DATE_KEY_RE.test(k)))) {
      return { errors: ["several breakdowns join only on ONE shared grouping with no date axis (e.g. each by store_id) — propose one of them, or re-run them with the same single dimension"] };
    }
    const entLabel = ENTITY_LABELS[dim] ?? titleCase(dim);
    const headers: string[] = [];
    const cols = series.map((r) => {
      const valueKey = valueKeyOf(r.series!, [dim]);
      let header = displayLabelOf(r.call, r.label);
      const w = windowLabelOf(r.call.dateRange);
      if (headers.includes(header) && w) header = `${header} · ${w}`;
      headers.push(header);
      return { r, valueKey, header, money: MONEY_RE.test(r.call.metric ?? "") || MONEY_RE.test(valueKey ?? "") };
    });
    if (cols.some((c) => !c.valueKey)) return { errors: ["a joined breakdown must hold one measure per result"] };
    const first = cols[0]!;
    const order = [...first.r.series!].sort((a, b) => Number(b[first.valueKey!]) - Number(a[first.valueKey!])).map((x) => String(x[dim]));
    const cell = cols.map((c) => new Map(c.r.series!.map((x) => [String(x[dim]), x[c.valueKey!]] as const)));
    const base: Row[] = order.map((e) => {
      const row: Row = { [entLabel]: entityLabel(dim, e) };
      cols.forEach((c, i) => {
        const v = cell[i]!.get(e);
        row[c.header] = v === undefined ? "—" : formatValue(v, c.money);
      });
      return row;
    });
    const { rows: out, errors } = applyColumns(base, spec.columns);
    return { card: { answerType: "table", chartType: null, chartSeries: null, tableData: out, chartData: null, metrics, metricCalls: calls }, errors };
  }

  // Single numbers.
  if (want === "chart") {
    if (scalars.length < 2) return { errors: ["a chart of one number is not a chart — use answerType \"number\""] };
    const points = scalars.map((r) => ({ label: r.label, value: Number(r.value) }));
    if (points.some((p) => !Number.isFinite(p.value))) return { errors: ["a chart needs a figure for every bar; one result has none"] };
    return { card: { answerType: "chart", chartType: spec.chartType ?? "bar", chartSeries: null, tableData: null, chartData: points, metrics, metricCalls: calls }, errors: [] };
  }
  const money = (r: MetricResult) => MONEY_RE.test(r.call.metric ?? "") || /₹/.test(r.label);
  const withChange = scalars.some((r) => typeof r.change === "number");
  // The metric's display name, not the call string; the window only where two
  // rows would otherwise read the same (live test 15-Sep: "Measure" showed
  // "v4_trading_day.net_sales (last 7d)").
  const measureOf = (r: MetricResult): string => {
    const name = displayLabelOf(r.call, r.label);
    const twin = scalars.filter((x) => displayLabelOf(x.call, x.label) === name).length > 1;
    const w = windowLabelOf(r.call.dateRange);
    return twin && w ? `${name} · ${w}` : name;
  };
  const base: Row[] =
    want === "number" && scalars.length === 1
      ? [
          {
            Metric: displayLabelOf(scalars[0]!.call, scalars[0]!.label),
            Value: formatValue(scalars[0]!.value, money(scalars[0]!)),
            // The number's own comparison stays on the card — it is its baseline.
            ...(typeof scalars[0]!.change === "number"
              ? {
                  Change: formatValue(scalars[0]!.change, money(scalars[0]!)),
                  "Change %": typeof scalars[0]!.changePct === "number" ? `${scalars[0]!.changePct.toFixed(1)}%` : "—",
                }
              : {}),
          },
        ]
      : scalars.map((r) => ({
          Measure: measureOf(r),
          Value: formatValue(r.value, money(r)),
          ...(withChange ? { Change: typeof r.change === "number" ? formatValue(r.change, money(r)) : "—", "Change %": typeof r.changePct === "number" ? `${r.changePct.toFixed(1)}%` : "—" } : {}),
        }));
  if (want === "number" && scalars.length !== 1) return { errors: [`answerType "number" needs one figure; the evidence has ${scalars.length}`] };
  const { rows: out, errors } = applyColumns(base, spec.columns);
  return { card: { answerType: "table", chartType: null, chartSeries: null, tableData: out, chartData: null, metrics, metricCalls: calls }, errors };
}

/**
 * A card from executor results — the same shaping propose_card uses, for
 * draft_pulse's preview (draft-pulse.ts): shaped, never computed.
 */
export function cardFromResults(
  results: MetricResult[],
  spec: { answerType?: "table" | "chart" | "number"; chartType?: "line" | "bar"; columns?: string[] },
): { card?: Omit<BuiltCard, "title" | "sourceQuestion" | "presentationOnly">; errors: string[] } {
  const out = buildFromResults(results, spec);
  return { ...(out.card ? { card: out.card } : {}), errors: out.errors };
}

/**
 * The card for an add/replace: built, then held to the card rules and the
 * board-card contract. Returns the verdict and whether it re-arranged the
 * tile's own stored figures (no executor call).
 */
export function buildProposedCard(
  action: "add" | "replace",
  rawSpec: unknown,
  ctx: Pick<ProposeContext, "question" | "ledger" | "seeded" | "destination" | "vizQuestion" | "sourceQuestion">,
): { verdict: BoardCardVerdict; presentationOnly: boolean; built?: BuiltCard } {
  const spec = specArgs(rawSpec);
  const fail = (errors: string[], presentationOnly = false) => ({ verdict: { attachable: false, errors } as BoardCardVerdict, presentationOnly });
  const seeded = ctx.seeded?.calls.length ? ctx.seeded : undefined;

  // Which evidence fills the card. On a tile turn with no ids, a replace is
  // the tile's own stored evidence — the presentation-edit default.
  const ids = spec.evidence ?? (seeded && action === "replace" ? seeded.calls.map((_, i) => `e${i}`) : []);
  if (!ids.length) return fail(["spec.evidence is required for add/replace — name the evidence ids (e0, e1…) whose results fill the card"]);
  const { items, errors: evidenceErrors } = resolveEvidence(ids, ctx);
  if (evidenceErrors.length) return fail(evidenceErrors);
  const seededHits = items.filter((i) => i.kind === "seeded").length;
  if (seededHits && seededHits !== items.length) {
    return fail(["the evidence mixes the tile's stored ids with new results — to add a column or window to this tile, run_metric its stored calls again beside the new ones and cite only those new ids"]);
  }
  const presentationOnly = seededHits > 0;

  const shaped = presentationOnly
    ? seeded!.answer
      ? reshapeStored(seeded!.answer, spec, seeded!)
      : { errors: ["the tile's stored figures are not available here — run_metric its stored calls again and build the card from those results"] }
    : buildFromResults(items.map((i) => (i as { result: MetricResult }).result), spec);
  if (!shaped.card) return fail(shaped.errors, presentationOnly);

  const title = spec.title ?? (presentationOnly ? seeded!.title ?? undefined : undefined) ?? (shaped as { codeTitle?: string }).codeTitle;
  // Every card carries a baseline (Abhishek, 15-Sep): a table without one gets
  // its Average row here, from the rows shown — the tool supplies it instead of
  // failing, and design review then sees a real one. A table that already has
  // one (a vs-baseline / prior-window / change column) is left as it is.
  const tableRows = shaped.card.tableData;
  const averaged = tableRows?.length && !cardHasBaseline(tableRows) ? withAverageRow(tableRows) : null;
  const built: BuiltCard = {
    ...shaped.card,
    ...(averaged ? { tableData: averaged } : {}),
    title: title ?? "",
    sourceQuestion: presentationOnly ? seeded!.sourceQuestion ?? ctx.sourceQuestion ?? ctx.question : ctx.sourceQuestion ?? ctx.question,
    presentationOnly,
  };

  // The card rules (card-rules.ts) — each a sentence the model can act on.
  const errors = [...shaped.errors];
  const tErr = title ? titleError(title) : "spec.title is required — a NAME for the card, ≤50 characters";
  if (tErr) errors.push(tErr);
  const cErr = chartTypeError(built.answerType === "chart" ? "chart" : spec.answerType ?? built.answerType, ctx.vizQuestion ?? ctx.question);
  if (cErr) errors.push(cErr);
  const sErr = chartSeriesError(built.chartType, built.chartSeries, built.chartData);
  if (sErr) errors.push(sErr);
  const rows = built.tableData ?? [];
  if (rows.length) {
    const colCount = Object.keys(rows[0]!).length;
    const capErr = columnCapError(colCount, ctx.destination === "pulse" ? "pulse" : "board");
    if (capErr) errors.push(capErr);
    if (ctx.destination === "pulse") {
      const rowErr = rowCapError(rows.length);
      if (rowErr) errors.push(rowErr);
    }
    for (const col of Object.keys(rows[0]!)) {
      const p = placeholderBaselineError(col, rows.map((r) => r[col]));
      if (p) errors.push(p);
    }
    const o = orientationError(rows);
    if (o) errors.push(o);
  }
  // The baseline must be IN the card, not just named: a comparison column or
  // an average / target row in the table; a chart compares its points.
  const hasBaseline =
    built.answerType === "chart"
      ? (built.chartSeries?.length ?? 0) >= 2 || (built.chartData?.length ?? 0) >= 2
      : cardHasBaseline(built.tableData ?? []);
  if (action === "add" && !presentationOnly && built.metricCalls.some((c) => c.dateRange) && !hasBaseline) {
    errors.push(
      "the card has no baseline — run its comparison beside it (the same call with offsetPeriods: 1, or the target) and cite both, or propose a breakdown (it gets an average row)",
    );
  } else if (spec.baseline && !hasBaseline) {
    errors.push(`spec.baseline names "${spec.baseline}" but the card holds no such column or row — cite the evidence that computes it`);
  }

  // The contract's own verdict — the same one the route reads today.
  const pseudo = {
    answerType: built.answerType,
    chartType: built.chartType,
    chartSeries: built.chartSeries,
    tableData: built.tableData,
    chartData: built.chartData,
    spec: { name: built.title, metrics: built.metrics, ...(spec.component ? { component: spec.component } : {}) },
  } as unknown as AskResult;
  const contract = buildBoardCardSpec(pseudo, built.sourceQuestion, built.metricCalls);
  const all = [...errors, ...contract.errors];
  if (all.length) return { verdict: { attachable: false, errors: all }, presentationOnly, built };
  return { verdict: contract, presentationOnly, built };
}

// ── Placement ─────────────────────────────────────────────────────────────────

function targetArgs(raw: unknown): { cardId?: string; title?: string } {
  const t = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return { cardId: str(t["cardId"]), title: str(t["title"]) };
}

/** A tile the model named, on the board: by row id, else by title. undefined = nothing named. */
async function namedTile(
  boardRef: string,
  target: { cardId?: string; title?: string },
  deps: CardProposalsDeps | undefined,
): Promise<{ tile: { cardId: string; title: string }; similarity: number } | { error: string } | undefined> {
  if (target.cardId) {
    const t = await findBoardTile(boardRef, target.cardId, deps);
    if (t) return { tile: t, similarity: 1 };
    if (!target.title) return { error: `no ask-created tile with id ${target.cardId} on this board` };
  }
  if (target.title) {
    const { match, tiles } = await matchTileByTitle(boardRef, target.title, deps);
    if (match) return { tile: { cardId: match.cardId, title: match.title }, similarity: match.score };
    return {
      error: tiles.length
        ? `no tile on this board matches "${target.title}" — the editable tiles are ${tiles.map((t) => `"${t.title}"`).join(", ")}`
        : "this board has no ask-created tiles to edit (built-in tiles are not editable from chat)",
    };
  }
  return undefined;
}

interface Placement {
  proposal?: BoardEditProposal;
  errors: string[];
}

async function placeCard(
  action: "add" | "replace",
  args: Record<string, unknown>,
  card: BuiltCard | undefined,
  reason: string,
  ctx: ProposeContext,
): Promise<Placement> {
  const tile = ctx.editTarget?.kind === "tile" ? tileRefParts(ctx.editTarget.ref) : null;
  const boardRef = ctx.editTarget?.kind === "board" ? ctx.editTarget.ref : (tile?.boardSlug ?? null);
  const add = (boardSlug: string | null, why: string): BoardEditProposal => ({ action: "add", boardSlug, targetCardId: null, targetTitle: null, similarity: null, reason: reason || why });
  if (!boardRef) {
    // A plain Ask turn: the tool proposes the CARD, never the board — the
    // client opens the board picker, "Create a new board" first (Decision 1).
    if (action === "replace") return { errors: ["replace needs a board or tile in context; on a plain ask propose add — the user picks the board"] };
    return { proposal: add(null, "the user picks the board"), errors: [] };
  }
  if (action === "add") return { proposal: add(boardRef, "a new tile"), errors: [] };

  if (tile) {
    // The ref NAMES the tile (computeTileProposal's rule): no title matching,
    // and a spec-authored tile or a stale id produces no proposal.
    const found = await findBoardTile(tile.boardSlug, tile.cardId, ctx.deps);
    if (!found) return { errors: ["the tile in context is not an ask-created tile on this board, so it cannot be replaced — propose add instead"] };
    return { proposal: { action: "replace", boardSlug: tile.boardSlug, targetCardId: found.cardId, targetTitle: found.title, similarity: 1, reason: reason || "editing the tile in context" }, errors: [] };
  }
  const named = await namedTile(boardRef, targetArgs(args["target"]), ctx.deps);
  if (named && "error" in named) return { errors: [named.error] };
  if (named) {
    return { proposal: { action: "replace", boardSlug: boardRef, targetCardId: named.tile.cardId, targetTitle: named.tile.title, similarity: named.similarity, reason: reason || "the tile you named" }, errors: [] };
  }
  // replace with no target named: the route's replace-vs-add scoring decides.
  // The model adds intent; the threshold stays where it is.
  const scored = await computeBoardProposal(
    boardRef,
    { title: card?.title ?? "", sourceQuestion: card?.sourceQuestion ?? ctx.question, tableData: card?.tableData ?? null },
    ctx.question,
    ctx.deps,
  );
  return { proposal: scored.action === "replace" ? { ...scored, reason: reason || scored.reason } : scored, errors: [] };
}

async function placeStructural(
  action: "remove" | "move",
  args: Record<string, unknown>,
  reason: string,
  ctx: ProposeContext,
): Promise<Placement> {
  const direction = DIRECTIONS.find((d) => d === args["direction"]);
  if (action === "move" && !direction) return { errors: [`move needs a direction: ${DIRECTIONS.join(", ")}`] };
  const tile = ctx.editTarget?.kind === "tile" ? tileRefParts(ctx.editTarget.ref) : null;
  const boardRef = ctx.editTarget?.kind === "board" ? ctx.editTarget.ref : (tile?.boardSlug ?? null);
  if (!boardRef) return { errors: [`${action} needs a board in context — ask from the board`] };
  const target = targetArgs(args["target"]);
  let resolved: { tile: { cardId: string; title: string }; similarity: number } | undefined;
  const named = await namedTile(boardRef, target, ctx.deps);
  if (named && "error" in named) return { errors: [named.error] };
  if (named) resolved = named;
  else if (tile) {
    const found = await findBoardTile(tile.boardSlug, tile.cardId, ctx.deps);
    if (!found) return { errors: [`the tile in context is not an ask-created tile, so it cannot be ${action === "remove" ? "removed" : "moved"} from chat`] };
    resolved = { tile: found, similarity: 1 };
  }
  if (!resolved) return { errors: [`name the tile to ${action} (target.title or target.cardId)`] };
  return {
    proposal: {
      action,
      boardSlug: boardRef,
      targetCardId: resolved.tile.cardId,
      targetTitle: resolved.tile.title,
      ...(action === "move" ? { direction } : {}),
      similarity: resolved.similarity,
      reason: reason || (tile ? "the tile in context" : "matched by title"),
    },
    errors: [],
  };
}

// ── The tool ──────────────────────────────────────────────────────────────────

/**
 * propose_card in code: resolve, build, validate. `final` is set by the
 * caller (runTool) — this function does not know how many attempts came
 * before.
 */
export async function proposeCard(args: Record<string, unknown>, ctx: ProposeContext): Promise<BoardToolProposal> {
  const action = PROPOSE_ACTIONS.find((a) => a === args["action"]);
  const reason = (str(args["reason"]) ?? "").slice(0, 240);
  const base = { kind: "board" as const, tool: "propose_card" as const, final: false };
  if (!action) return { ...base, action: "add", attachable: false, errors: [`action must be one of ${PROPOSE_ACTIONS.join(", ")}`], presentationOnly: false };

  if (action === "remove" || action === "move") {
    const placed = await placeStructural(action, args, reason, ctx);
    return { ...base, action, attachable: !placed.errors.length, errors: placed.errors, presentationOnly: false, ...(placed.proposal ? { boardProposal: placed.proposal } : {}) };
  }

  const { verdict, presentationOnly, built } = buildProposedCard(action, args["spec"], ctx);
  const placed = await placeCard(action, args, built, reason, ctx);
  const errors = [...verdict.errors, ...placed.errors];
  const finalAction = placed.proposal?.action === "add" || placed.proposal?.action === "replace" ? placed.proposal.action : action;
  return {
    ...base,
    action: finalAction,
    attachable: verdict.attachable && !placed.errors.length,
    errors,
    presentationOnly,
    boardCard: errors.length && verdict.attachable ? { attachable: false, errors } : verdict,
    ...(placed.proposal ? { boardProposal: placed.proposal } : {}),
  };
}

/** The tool's reply to the model: the verdict, compact. */
export function proposalReply(p: BoardToolProposal, attempt: { final: boolean }): Record<string, unknown> {
  const spec = p.boardCard?.spec;
  const card = spec
    ? {
        title: spec.title,
        answerType: spec.answerType,
        ...(spec.chartType ? { chartType: spec.chartType } : {}),
        ...(spec.chartSeries?.length ? { chartSeries: spec.chartSeries } : {}),
        ...(spec.tableData?.length ? { columns: Object.keys(spec.tableData[0]!), rows: spec.tableData.length } : {}),
        ...(spec.chartData?.length ? { points: spec.chartData.length } : {}),
      }
    : undefined;
  const where = p.boardProposal
    ? {
        action: p.boardProposal.action,
        board: p.boardProposal.boardSlug ?? "(none in context — the user picks a board)",
        ...(p.boardProposal.targetTitle ? { target: p.boardProposal.targetTitle } : {}),
      }
    : undefined;
  if (p.attachable) {
    return {
      attachable: true,
      proposal: { ...where, ...(card ? { card } : {}), ...(p.presentationOnly ? { presentationOnly: true } : {}) },
      note: "The app shows this for approval — you never perform it, and the answer must not say it was done. finish next.",
    };
  }
  return {
    attachable: false,
    errors: p.errors,
    ...(where ? { proposal: where } : {}),
    hint: attempt.final
      ? "Do not call propose_card again this turn. finish now; the answer will say what could not be built."
      : "Fix the spec from the errors and call propose_card once more — this is the last retry.",
  };
}
