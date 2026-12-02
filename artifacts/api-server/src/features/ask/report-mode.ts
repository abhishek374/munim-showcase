/**
 * Report mode — the answer-stage visual gate and the multi-block report contract.
 *
 * Two decisions used to live in prompt prose ("choose answerType from the shape
 * of the data") and were therefore non-deterministic: the same question drew a
 * chart on one run and dumped a table on the next. This module moves both into
 * code:
 *
 *   1. reportGate() — BEFORE the answer call, from the executed results alone,
 *      decide whether this answer has enough material for a multi-view
 *      mini-report. When it does, the answer prompt gains the blocks contract
 *      (reportInstructionBlock) and the model plans the presentation first,
 *      then fills the views. The model never decides WHETHER a report happens.
 *
 *   2. promoteVisual() — AFTER the answer call, deterministically promote a
 *      flat answer whose data plainly warrants a chart (one measure across 3+
 *      entities → bar; a dated series of 5+ points → line). Pure code over
 *      already-executed numbers, so it can't invent a value.
 *
 * parseReportBlocks() is the fail-closed half of the contract: every block the
 * model emits is structurally validated, and chart values are grounded against
 * the numbers the executor actually returned — an ungrounded chart is dropped
 * and logged, never rendered. Degrade, never block: an answer whose blocks all
 * fail still ships with its ordinary chart/table.
 */
import { logger } from "../../lib/logger.js";
import type { MetricResult } from "./metric-tool.js";
import type { PlannerResult } from "./planner.js";
import type { Investigation } from "./rca-engine.js";
import type { AskChartPoint } from "./ask-service.js";
import { normalizeChartData, parseChartType, shapeChart, type ChartKind, type VisualChartType } from "./visual-answer.js";
import { chartAsked } from "./card-rules.js";

// ── Block types ───────────────────────────────────────────────────────────────

export interface ReportStatItem {
  label: string;
  value: string;
  change?: string;
  changeTone?: "pos" | "neg" | "warn" | "mut";
}

export interface WaterfallStep {
  label: string;
  value: number;
  kind: "start" | "delta" | "end";
}

export type AskReportBlock =
  | { kind: "stats"; stats: ReportStatItem[] }
  | { kind: "note"; text: string }
  | { kind: "chart"; title: string; chartType: ChartKind; chartSeries?: string[] | null; data: AskChartPoint[] }
  | { kind: "table"; title: string; rows: Record<string, string | number>[] }
  /** Code-built ONLY (buildWaterfallBlock) — never parsed from model output. */
  | { kind: "waterfall"; title: string; steps: WaterfallStep[] };

const MAX_BLOCKS = 6;
const MIN_BLOCKS = 2;
const MAX_CHART_POINTS = 60;
const MAX_TABLE_ROWS = 50;

// ── The gate ──────────────────────────────────────────────────────────────────

export interface ReportGate {
  open: boolean;
  /** Which promotion signals fired — logged and echoed into the prompt. */
  signals: string[];
}

const DATE_KEY = /^(date|day|month|week|period)$/i;
const DATE_VALUE = /^\d{4}-\d{2}(-\d{2})?$/;

function isDatedSeries(r: MetricResult): boolean {
  if (r.status !== "ok" || !r.series?.length) return false;
  const first = r.series[0]!;
  return Object.entries(first).some(
    ([k, v]) => DATE_KEY.test(k) || (typeof v === "string" && DATE_VALUE.test(v)),
  );
}

/**
 * The user saying "give me a report" IS the gate — no data-shape quorum
 * needed on top of an explicit ask. Matches asks for the report form itself
 * or for more than one visual; deliberately narrow so "give me insights"
 * (an analysis ask, judged by the data-shape signals below) doesn't match.
 */
const EXPLICIT_REPORT_ASK =
  /\b(report|dashboard|charts|graphs|visuali[sz]ations?|multiple (chart|table|visual)s?)\b|\bchart\b.{0,60}\btable\b|\btable\b.{0,60}\bchart\b/i;

/**
 * ≥2 independent signals of analytical depth open the gate — or ONE explicit
 * ask for the report form. Thresholds match the promotion rule measured on
 * the 26-Aug transcripts: single-number and single-list answers stay flat;
 * decompositions, RCAs, multi-grain scans and asked-for reports become
 * reports.
 */
export function reportGate(
  question: string,
  plan: PlannerResult,
  gathered: MetricResult[],
  investigation: Investigation | null,
): ReportGate {
  const ok = gathered.filter((r) => r.status === "ok");
  const signals: string[] = [];

  // Explicit ask: sufficient on its own — but only when something actually
  // executed, because a report needs real rows to draw.
  if (EXPLICIT_REPORT_ASK.test(question) && ok.length) {
    signals.push("the user asked for a report / multiple visuals");
    return { open: true, signals };
  }

  if (ok.length >= 3) signals.push(`${ok.length} executed metric calls`);

  const dims = new Set(ok.flatMap((r) => r.call.dimension ?? []));
  if (dims.size >= 2) signals.push(`${dims.size} distinct dimensions scanned`);

  if (investigation) signals.push("root-cause investigation ran");

  // An entity breakdown must be over a real entity dimension — a date-
  // dimensioned series would otherwise double-count with the dated-series
  // signal below and open the gate from one call. Thresholds match the
  // chart rules (3+ entities draws a bar, 5+ points draws a line): any
  // breakdown or series that deserves a chart also counts toward a report.
  const breakdown = ok.find(
    (r) => r.call.dimension?.length && !DATE_KEY.test(r.call.dimension[0]!) && (r.series?.length ?? 0) >= 3,
  );
  if (breakdown) signals.push(`a ${breakdown.series!.length}-entity breakdown`);

  const dated = ok.find((r) => isDatedSeries(r) && (r.series?.length ?? 0) >= 5);
  if (dated) signals.push(`a ${dated.series!.length}-point dated series`);

  return { open: signals.length >= 2, signals };
}

// ── The prompt contract (injected only when the gate is open) ─────────────────

export function reportInstructionBlock(gate: ReportGate): string {
  return [
    `REPORT MODE (code-decided: ${gate.signals.join("; ")})`,
    `This answer has enough real data for a mini-report. PLAN THE PRESENTATION FIRST:`,
    `decide which 2–4 views together tell the story (the headline numbers, the trend,`,
    `the breakdown, the evidence), then fill each view from the GATHERED REAL DATA.`,
    `ADD a top-level "blocks" array to your JSON — for this answer only, it is a`,
    `permitted extra key. Order the blocks the way the story reads:`,
    `  {"kind":"stats","stats":[{"label":"<KPI>","value":"<formatted, e.g. ₹1.4L>",`,
    `     "change":"<vs baseline, optional>","changeTone":"pos"|"neg"|"warn"|"mut"}, ...]}   // 2–4 headline KPIs, lead with this`,
    `  {"kind":"note","text":"<1–2 sentences bridging to the next view>"}`,
    `  {"kind":"chart","title":"<what it shows>","chartType":"line"|"bar"|"hbar"|"stacked_bar"|"stacked_area",`,
    `     "chartSeries":["<series name>", ...] | omit for one series,`,
    `     "data":[{"label":"<short>","value":<RAW number, not a formatted string>,`,
    `        "values":[<one per chartSeries, values[0]===value>] | omit for one series}, ...]}`,
    `     // line/bar = trend/comparison (2+ series = vs a baseline), hbar = ranking, stacked_bar/stacked_area = parts of one whole (2-6, never a baseline)`,
    `  {"kind":"table","title":"<what it shows>","rows":[{...}, ...]}   // only when 3+ columns all matter`,
    `Rules: ${MIN_BLOCKS}–5 blocks. EVERY number must come verbatim from the gathered data or`,
    `the snapshot above — never invent, extrapolate or re-derive a value (invented chart`,
    `values are detected and the block is discarded). One chart per distinct view — don't`,
    `chart the same numbers twice. Still fill answerType/chartData/tableData as usual`,
    `(they are the fallback for surfaces that don't render blocks).`,
  ].join("\n");
}

// ── Parsing + grounding ───────────────────────────────────────────────────────

/**
 * Numbers stated in a code-built prompt block (the data snapshot) — also real,
 * code-fetched figures, so charts built from them are legitimate. Handles the
 * snapshot's own formats: plain numbers with commas, and ₹-scaled K/L/Cr.
 * Without this, every trend chart drawn from the snapshot's daily series was
 * dropped as "invented" (observed on the first RCA probe: 14% grounded).
 */
export function numbersInText(text: string): number[] {
  const out: number[] = [];
  const re = /₹?\s*([\d,]+(?:\.\d+)?)\s*(Cr|L|K)?\b/g;
  for (const m of text.matchAll(re)) {
    const raw = Number(m[1]!.replace(/,/g, ""));
    if (!Number.isFinite(raw)) continue;
    const scale = m[2] === "Cr" ? 1e7 : m[2] === "L" ? 1e5 : m[2] === "K" ? 1e3 : 1;
    out.push(raw * scale);
  }
  return out;
}

/** Every number the executor returned — the universe a chart value must come from. */
function gatheredNumbers(gathered: MetricResult[], investigation: Investigation | null): number[] {
  const out: number[] = [];
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    if (typeof r.value === "number") out.push(r.value);
    for (const row of r.series ?? []) {
      for (const v of Object.values(row)) if (typeof v === "number") out.push(v);
    }
  }
  for (const inv of investigation ? [investigation, ...(investigation.secondaries ?? [])] : []) {
    const t = inv.totalDelta;
    out.push(t.current, t.prior, t.delta);
    for (const scan of inv.dimensionsScanned) {
      for (const c of scan.topContributors) {
        out.push(c.current, c.prior, c.delta);
        if (c.expected !== undefined) out.push(c.expected);
      }
    }
    for (const c of inv.components ?? []) out.push(c.current, c.prior);
    for (const drill of inv.segmentScans ?? []) {
      for (const c of drill.topCells) out.push(c.current, c.prior, c.delta);
    }
  }
  return out;
}

/**
 * A chart value is grounded when it matches an executed number within 1%
 * (rounding slack), at any of the scales the prompt culture uses (raw,
 * thousands, lakhs, crores — the model sometimes converts despite the raw-
 * number rule). Small values (|v| ≤ 100) are exempt: they're usually derived
 * percentages/shares, which are legitimate but not verifiable this cheaply.
 */
function isGrounded(value: number, universe: number[]): boolean {
  if (Math.abs(value) <= 100) return true;
  for (const scale of [1, 1e3, 1e5, 1e7]) {
    const target = value * scale;
    for (const u of universe) {
      if (u === 0) continue;
      if (Math.abs(target - u) <= Math.abs(u) * 0.01 + 1) return true;
    }
    if (universe.some((u) => u === 0 && target === 0)) return true;
  }
  return false;
}

const isFlatRow = (r: unknown): r is Record<string, string | number> =>
  r !== null &&
  typeof r === "object" &&
  !Array.isArray(r) &&
  Object.values(r as object).every((v) => typeof v === "string" || typeof v === "number");

/**
 * Validate the model's block emission. Invalid blocks are dropped one by one
 * (reasons returned for logging); fewer than MIN_BLOCKS survivors drops the
 * report entirely — a one-block "report" is just the flat visual with extra
 * chrome, and the flat visual is already there.
 */
export function parseReportBlocks(
  raw: unknown,
  gathered: MetricResult[],
  investigation: Investigation | null,
  /** The code-built data snapshot — its figures are real too (see numbersInText). */
  snapshotText?: string,
): { blocks: AskReportBlock[]; dropped: string[] } {
  const dropped: string[] = [];
  if (!Array.isArray(raw)) return { blocks: [], dropped: raw === undefined ? [] : ["blocks is not an array"] };

  const universe = gatheredNumbers(gathered, investigation);
  if (snapshotText) universe.push(...numbersInText(snapshotText));
  const blocks: AskReportBlock[] = [];

  for (const [i, b] of raw.slice(0, MAX_BLOCKS).entries()) {
    if (b === null || typeof b !== "object") {
      dropped.push(`block ${i}: not an object`);
      continue;
    }
    const o = b as Record<string, unknown>;
    switch (o["kind"]) {
      case "stats": {
        const stats = Array.isArray(o["stats"])
          ? (o["stats"] as unknown[])
              .filter(
                (s): s is Record<string, unknown> =>
                  s !== null && typeof s === "object" &&
                  typeof (s as Record<string, unknown>)["label"] === "string" &&
                  typeof (s as Record<string, unknown>)["value"] === "string",
              )
              .slice(0, 6)
              .map((s) => ({
                label: String(s["label"]).slice(0, 60),
                value: String(s["value"]).slice(0, 40),
                ...(typeof s["change"] === "string" ? { change: s["change"].slice(0, 80) } : {}),
                ...(["pos", "neg", "warn", "mut"].includes(s["changeTone"] as string)
                  ? { changeTone: s["changeTone"] as ReportStatItem["changeTone"] }
                  : {}),
              }))
          : [];
        if (stats.length >= 2) blocks.push({ kind: "stats", stats });
        else dropped.push(`block ${i}: stats needs 2+ valid items`);
        break;
      }
      case "note": {
        const text = typeof o["text"] === "string" ? o["text"].trim() : "";
        if (text && text.length <= 400) blocks.push({ kind: "note", text });
        else dropped.push(`block ${i}: note empty or over 400 chars`);
        break;
      }
      case "chart": {
        const title = typeof o["title"] === "string" ? o["title"].trim().slice(0, 80) : "";
        const chartType: VisualChartType = parseChartType(o["chartType"]);
        const rawData = Array.isArray(o["data"])
          ? (o["data"] as unknown[])
              .filter(
                (p): p is Record<string, unknown> =>
                  p !== null && typeof p === "object" &&
                  typeof (p as Record<string, unknown>)["label"] === "string" &&
                  ((p as Record<string, unknown>)["label"] as string).trim().length > 0 &&
                  typeof (p as Record<string, unknown>)["value"] === "number" &&
                  Number.isFinite((p as Record<string, unknown>)["value"] as number),
              )
              .slice(0, MAX_CHART_POINTS)
          : [];
        if (!title || !chartType || rawData.length < 2) {
          dropped.push(`block ${i}: chart needs title, chartType and 2+ points`);
          break;
        }
        const { points: normalized, chartSeries, chartType: normalizedChartType } = normalizeChartData(rawData, o["chartSeries"], chartType);
        if (!normalized || !normalizedChartType) {
          dropped.push(`block ${i}: chart data malformed`);
          break;
        }
        const allValues = normalized.flatMap((p) => (p.values?.length ? p.values : [p.value]));
        const grounded = allValues.filter((v) => isGrounded(v, universe)).length / allValues.length;
        if (grounded < 0.5) {
          dropped.push(
            `block ${i}: chart "${title}" — only ${Math.round(grounded * 100)}% of values match executed numbers (invented data?)`,
          );
          break;
        }
        blocks.push({
          kind: "chart",
          title,
          chartType: normalizedChartType,
          ...(chartSeries ? { chartSeries } : {}),
          data: normalized.map((p) => ({ label: p.label.slice(0, 40), value: p.value, ...(p.values ? { values: p.values } : {}) })),
        });
        break;
      }
      case "table": {
        const title = typeof o["title"] === "string" ? o["title"].trim().slice(0, 80) : "";
        const rows = Array.isArray(o["rows"])
          ? (o["rows"] as unknown[]).filter(isFlatRow).slice(0, MAX_TABLE_ROWS)
          : [];
        if (title && rows.length >= 1) blocks.push({ kind: "table", title, rows });
        else dropped.push(`block ${i}: table needs a title and 1+ flat rows`);
        break;
      }
      default:
        dropped.push(`block ${i}: unknown kind ${JSON.stringify(o["kind"])}`);
    }
  }

  if (blocks.length < MIN_BLOCKS) {
    if (blocks.length) dropped.push(`only ${blocks.length} valid block(s) — below the ${MIN_BLOCKS}-block minimum, report dropped`);
    return { blocks: [], dropped };
  }
  return { blocks, dropped };
}

// ── The contribution waterfall (code-built, never model-emitted) ──────────────

/**
 * The bridge from prior period to current period through the investigation's
 * own contributors — the chart a "who drove the change" question is actually
 * asking for. Built ENTIRELY in code from the RCA's verified numbers (the
 * same current/prior/delta figures the hypotheses rest on), so unlike the
 * model's own chart it cannot chart levels when the question was about
 * change, and it needs no grounding pass.
 *
 * Scan choice skips degenerate dimensions: a scan whose single contributor
 * carries ~the whole delta is the metric's own filter reflected back (e.g.
 * grain_level pinned to "store") and says nothing. The residual the stored
 * top contributors don't cover becomes one honest "N others" step rather
 * than silently vanishing — on real data that residual has been the
 * MAJORITY of the move (60% on the first verified run).
 */
export function buildWaterfallBlock(
  investigation: Investigation,
  nameOf: (key: string) => string = (k) => k,
  // The metric as the owner reads it (its display name); never the internal "table.metric" key.
  metricName: string = humanizeKey(investigation.primaryMetric),
): AskReportBlock | null {
  if (investigation.outcome !== "explained" && investigation.outcome !== "partial") return null;
  // An investigation can legitimately conclude before a comparable period
  // delta is available. It should still ride on the answer; it simply cannot
  // produce a contribution waterfall.
  if (!investigation.totalDelta) return null;
  const { prior, current, delta } = investigation.totalDelta;
  if (!delta || !Number.isFinite(delta)) return null;

  const scan = [...investigation.dimensionsScanned]
    .filter((s) => s.topContributors.length >= 2)
    .sort((a, z) => z.materiality - a.materiality)[0];
  if (!scan) return null;

  const steps: WaterfallStep[] = [{ label: "Prior period", value: prior, kind: "start" }];
  let covered = 0;
  for (const c of scan.topContributors) {
    steps.push({ label: nameOf(c.key), value: c.delta, kind: "delta" });
    covered += c.delta;
  }
  const residual = delta - covered;
  if (Math.abs(residual) > Math.abs(delta) * 0.02) {
    steps.push({ label: `Others (${humanizeKey(scan.dimension).toLowerCase()})`, value: residual, kind: "delta" });
  }
  steps.push({ label: "Current period", value: current, kind: "end" });

  return {
    kind: "waterfall",
    title: `What moved ${metricName} — ${investigation.window}`,
    steps,
  };
}

/** An internal key as words, when no display name is known: "meta_ads.meta_roas" → "Meta roas". */
export function humanizeKey(key: string): string {
  const words = (key.split(".").pop() ?? key).replace(/_/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

const METRIC_KEY = /\b[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\b/g;

/**
 * Saved answers (the public demo's frozen fixtures, captured once by the real pipeline) can
 * carry a chart title built before titles used display names: "What moved
 * meta_ads.meta_spend_below_breakeven — …". At serve time, every `title` whose text holds a
 * registered "table.metric" key reads with that metric's display name instead. Only keys the
 * lookup knows are replaced, and only in titles; no figure is touched, no LLM call is made.
 */
export function readableTitles<T>(answer: T, nameOfMetric: (key: string) => string | undefined): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [
      k,
      k === "title" && typeof x === "string" ? x.replace(METRIC_KEY, (key) => nameOfMetric(key) ?? key) : walk(x),
    ]));
  };
  return walk(answer) as T;
}

// ── Deterministic post-answer promotion ───────────────────────────────────────

interface PromotableResult {
  answerType: "prose" | "table" | "chart";
  chartType: VisualChartType;
  chartSeries?: string[] | null;
  tableData: Record<string, string | number>[] | null;
  chartData: AskChartPoint[] | null;
  blocks?: AskReportBlock[];
  spec?: { component?: string };
  /** The planner's classified intent — "table" means the user asked for one. */
  intent?: string;
}

const labelLooksDated = (label: string): boolean => DATE_VALUE.test(label.trim());

/**
 * The deterministic half of "choose answerType from the shape of the data":
 * prompt rule 6 is advisory text the model can ignore, this is the guarantee.
 * Three promotions, all from numbers that already exist:
 *
 *   table→chart (one measure) — 3+ rows carrying exactly ONE numeric measure
 *   and a label column is a comparison; it renders as a bar (line when the
 *   labels are dates). The two-column table adds nothing the chart doesn't
 *   show.
 *
 *   table→chart (2-3 measures) — a table with ONE label/date column and 2-3
 *   numeric columns becomes a multi-series chart, series names = the column
 *   names, but ONLY when the question actually asked for a chart
 *   (card-rules.ts's `chartAsked`) — unlike the one-measure promotion above,
 *   a multi-column table is a perfectly good table on its own, so this one
 *   promotion needs the ask, not just the shape.
 *
 *   prose→line — the executor returned a dated series of 5+ points but the
 *   answer shipped bare prose; the trend the user asked about is drawn from
 *   the executed rows.
 *
 * Runs after the model-emitted visuals are parsed, so a chart, a component,
 * or a block report the model DID produce is never overridden. shapeChart
 * (visual-answer.ts) is applied to every promoted chart — the same sort/
 * auto-hbar guarantee a model-emitted chart gets.
 */
export function promoteVisual(result: PromotableResult, gathered: MetricResult[], question: string): void {
  if (result.blocks?.length || result.spec?.component) return;

  // A user who ASKED for a table gets the table — the promotion is for
  // answers where the form was the model's own coin-flip, not a request.
  if (result.intent === "table") return;

  if (result.answerType === "table" && (result.tableData?.length ?? 0) >= 3) {
    const rows = result.tableData!;
    const keys = Object.keys(rows[0] ?? {});
    const numericKeys = keys.filter((k) => rows.every((r) => typeof r[k] === "number"));
    const labelKeys = keys.filter((k) => !numericKeys.includes(k));

    if (
      numericKeys.length >= 2 &&
      numericKeys.length <= 3 &&
      labelKeys.length === 1 &&
      keys.length === numericKeys.length + 1 &&
      chartAsked(question)
    ) {
      const labelKey = labelKeys[0]!;
      const points = rows.map((r) => ({
        label: String(r[labelKey]),
        value: r[numericKeys[0]!] as number,
        values: numericKeys.map((k) => r[k] as number),
      }));
      const dated = points.every((p) => labelLooksDated(p.label));
      const chartType: ChartKind = dated && points.length >= 5 ? "line" : "bar";
      const shaped = shapeChart(chartType, points, numericKeys);
      result.answerType = "chart";
      result.chartType = shaped.chartType;
      result.chartSeries = numericKeys;
      result.chartData = shaped.points;
      result.tableData = null;
      logger.info(
        { question, points: points.length, series: numericKeys, chartType: result.chartType },
        "ask-report: promoted a multi-measure table to a chart (deterministic gate, question asked for one)",
      );
      return;
    }

    if (numericKeys.length === 1 && labelKeys.length === 1 && keys.length === 2) {
      const points = rows.map((r) => ({ label: String(r[labelKeys[0]!]), value: r[numericKeys[0]!] as number }));
      const dated = points.every((p) => labelLooksDated(p.label));
      const chartType: ChartKind = dated && points.length >= 5 ? "line" : "bar";
      const shaped = shapeChart(chartType, points, null);
      result.answerType = "chart";
      result.chartType = shaped.chartType;
      result.chartSeries = null;
      result.chartData = shaped.points;
      result.tableData = null;
      logger.info(
        { question, points: points.length, chartType: result.chartType },
        "ask-report: promoted a one-measure table to a chart (deterministic gate)",
      );
      return;
    }
  }

  if (result.answerType === "prose" && !result.chartData?.length && !result.tableData?.length) {
    const dated = gathered.find((r) => isDatedSeries(r) && (r.series?.length ?? 0) >= 5);
    if (!dated?.series) return;
    const first = dated.series[0]!;
    const dateKey = Object.keys(first).find(
      (k) => DATE_KEY.test(k) || (typeof first[k] === "string" && DATE_VALUE.test(first[k] as string)),
    );
    const valueKey = Object.keys(first).find((k) => k !== dateKey && typeof first[k] === "number");
    if (!dateKey || !valueKey) return;
    const points = dated.series
      .filter((row) => typeof row[valueKey] === "number")
      .map((row) => ({ label: String(row[dateKey]), value: row[valueKey] as number }));
    if (points.length < 5) return;
    result.answerType = "chart";
    result.chartType = "line";
    result.chartSeries = null;
    result.chartData = points;
    logger.info(
      { question, points: points.length, series: dated.label },
      "ask-report: promoted bare prose to the executed dated series (deterministic gate)",
    );
  }
}
