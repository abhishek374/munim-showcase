/**
 * kind:"answer" pulse cards — pulses created from an Ask Munim answer ("Add
 * to a pulse…"). Unlike report cards, which name a registry report, an answer
 * card carries its own recipe: the cardSpec snapshot stores the metric calls
 * the ask pipeline executed (`lastMetricCalls`), so every delivery surface
 * (WhatsApp render, digest refresh) re-runs those calls for fresh numbers.
 * When a re-run isn't possible (no saved calls, executor failure, empty
 * series) the surfaces fall back to the snapshot's display-formatted
 * tableData with an "as of" note rather than fabricating anything.
 *
 * This module is the single resolution point both surfaces share.
 */
import { logger } from "../../lib/logger.js";
import { generateLowThinking, replyDiagnostics, type GenResponse } from "../../lib/gemini-reply.js";
import {
  executeMetricCalls,
  findBreakdown,
  type MetricCall,
} from "../ask/metric-tool.js";
import { SEMANTIC_LAYER, isPercentUnit, percentPoints } from "../ask/semantic-layer/schema.js";
import { formatCurrency, formatNumber, getAllStorePulsesData } from "./report-builder.js";
import {
  fallbackAnswerNote,
  formatPercent,
  joinBreakdownColumns,
  type BreakdownColumn,
  type ColumnFormat,
  type JoinedTable,
  relativeWindowLabel,
  relativizeCalls,
  windowSpanDays,
} from "./answer-table-join.js";
import type { DigestCardDraft, DriverRow } from "../digest/digest-service.js";
import { describeUnbacked, narrationVerifyEnabled, unbackedFigures } from "./narration-verify.js";

// The one configured model (GEMINI_MODEL, ask/config.ts) — not a pinned literal: the old
// default, gemini-2.5-flash, 404s for keys created after Google closed it to new projects.
import { GEMINI_MODEL } from "../ask/config.js";

interface SavedAnswer {
  answer?: string;
  tableData?: Record<string, unknown>[];
  entityDimension?: string | null;
  lastMetricCalls?: MetricCall[];
  spec?: {
    name?: string;
    shortDescription?: string;
    metrics?: { metricName?: string; displayLabel?: string }[];
  };
}

interface AnswerCardSpec {
  kind?: string;
  question?: string;
  answer?: SavedAnswer;
  entityRow?: Record<string, unknown> | null;
}

/** Both surfaces render from this: a titled label/value table. */
export interface ResolvedAnswerTable {
  source: "fresh" | "snapshot";
  title: string;
  /** shortDescription for fresh data; an "as of" caveat for snapshots. */
  note: string | null;
  rows: { label: string; value: string }[];
  /**
   * The card's ORIGINAL multi-column shape, rebuilt from the re-executed
   * calls (one column per breakdown metric, joined on the dimension). Set on
   * the fresh path when the recipe carries breakdowns; the flat `rows` above
   * stay filled for callers that only draw label/value.
   */
  table?: JoinedTable | null;
  /**
   * The primary metric as chart-ready numeric points (same order as the
   * table rows). Lets a card whose saved view is "chart" (preferredViz)
   * render as bars on WhatsApp and in the digest instead of a table.
   */
  chartPoints?: { label: string; value: number }[] | null;
  /** Sum of the fresh breakdown (display-formatted); null on snapshots and scalars. */
  totalValue: string | null;
  /** Fresh path: the last day the numbers cover ("2026-11-23") — the card's
   *  one date, since its column headers are relative ("Last 7 days"). */
  dataAsOf?: string | null;
  /**
   * The prose that ships WITH these numbers. On the snapshot path it is the
   * saved creation-day narrative (trustworthy only beside snapshot numbers);
   * on the fresh path it is a regenerated 1–2 line note describing TODAY's
   * table (Gemini, deterministic fallback) — stale prose above fresh numbers
   * was the defect (tracker row 238).
   */
  narrative: string | null;
}

const NOTE_SCHEMA = {
  type: "object",
  properties: { note: { type: "string" } },
  required: ["note"],
};

/**
 * The note is at most ~300 characters; 2,048 is a cap it cannot reach. The cap
 * counts thought tokens (lib/gemini-reply.ts): measured 27-Sep-2026 on
 * gemini-3.6-flash, the old 512 with no thinking setting went 490 on thinking,
 * finished MAX_TOKENS with the JSON cut, read as "Gemini call failed", and the
 * deterministic note shipped.
 */
const NOTE_MAX_OUTPUT_TOKENS = 2048;

/** 1–2 lines about the fresh table — regenerated every refresh so the prose
 *  can never describe numbers the table no longer shows. Same contract as
 *  digest-service's narrateCard: given numbers only, deterministic fallback. */
async function narrateAnswerNote(title: string, table: JoinedTable, dateLabel: string): Promise<string> {
  const rowLines = table.rows
    .slice(0, 10)
    .map((r) => table.columns.map((c) => `${c}: ${r[c] ?? "—"}`).join(" · "))
    .join("\n");
  const prompt = `You are writing the short note under a daily retail digest card titled "${title}".
You are given already-computed, real numbers for ${dateLabel}. Do not invent, adjust, or
restate any number differently than given.

TABLE (top rows, do not change these numbers):
${rowLines}

Return JSON with exactly this key:
{ "note": "1-2 plain sentences (max ~220 chars) naming what stands out — the leader, the laggard, or the actionable gap. No process talk, no 'this table shows'." }`;
  // Kept for the catch: a reply that does not parse is logged with its finish
  // reason and thought tokens, which is what tells truncation from bad JSON.
  let response: GenResponse | undefined;
  try {
    response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: NOTE_SCHEMA,
        maxOutputTokens: NOTE_MAX_OUTPUT_TOKENS,
      },
    });
    const parsed = JSON.parse(response.text ?? "") as { note?: unknown };
    const note = typeof parsed.note === "string" ? parsed.note.trim().slice(0, 300) : "";
    if (note) {
      if (!narrationVerifyEnabled()) return note;
      // Every figure in the note must bind to a cell of the table it
      // describes (or the title / date label it was given) — otherwise the
      // deterministic note below ships instead, and the log names the figure.
      const sources = [title, dateLabel, ...table.rows.flatMap((r) => table.columns.map((c) => r[c] ?? ""))];
      const unbacked = unbackedFigures({ note }, sources);
      if (!unbacked.length) return note;
      logger.warn(
        { title, unbacked: describeUnbacked(unbacked) },
        "narrateAnswerNote: model note stated a figure the table does not hold — using deterministic fallback",
      );
    }
  } catch (err) {
    logger.warn(
      { err, title, ...replyDiagnostics(response) },
      response
        ? "narrateAnswerNote: the reply was not a JSON note — using deterministic fallback"
        : "narrateAnswerNote: Gemini call failed — using deterministic fallback",
    );
  }
  return fallbackAnswerNote(table, dateLabel);
}

/** True when this cardSpec carries enough to ever produce output. */
export function answerCardBuildable(cardSpec: unknown): boolean {
  if (!cardSpec || typeof cardSpec !== "object") return false;
  const spec = cardSpec as AnswerCardSpec;
  return Boolean(spec.answer?.lastMetricCalls?.length || spec.answer?.tableData?.length);
}

/**
 * Display format from the metric's OWN declared `unit` in the semantic layer
 * (schema.ts) — "INR"/"₹/sqft" → currency, "%" → percent, else plain.
 * Replaced a keyword-on-the-metric-name regex (sales|revenue|...) that
 * shipped raw digit-grouped numbers: `frozen_capital`/`transfer_freeable`
 * (2026-08-30, "21,31,803" on WhatsApp), `target` (2026-09-01,
 * "3,84,29,000" instead of "₹3.84Cr") — a keyword list is always one metric
 * name behind. Same story for percentages: `vs_target` had no formatting
 * case at all and shipped raw "37.045" (2026-09-02). The schema already
 * knows the unit, so ask it instead of re-guessing per caller. Raw calls (no
 * `table`, a computed expression) have no semantic entry and read as plain.
 */
function metricFormat(table: string | undefined, metricName: string | undefined): ColumnFormat {
  if (!table || !metricName) return "plain";
  const unit = SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metricName)?.unit;
  if (unit == null) return "plain";
  if (unit.startsWith("INR") || unit.includes("₹")) return "currency";
  if (unit === "%" || unit.startsWith("%")) return "percent";
  return "plain";
}

/**
 * A "%" metric's value in percent points, whichever scale the data service
 * returned it on (schema.ts percentPoints: a ratio spec arrives as a 0–1
 * fraction, a registry or simple one already in points). Every other value
 * passes through. Applied where the executor's value is READ, so the cell,
 * the chart point and the total all carry the same number.
 */
function inDisplayScale(table: string | undefined, metricName: string | undefined, value: number): number {
  if (!table || !metricName) return value;
  const def = SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metricName);
  return def && isPercentUnit(def.unit) ? percentPoints(def, value) : value;
}

function fmtValue(n: number, format: ColumnFormat): string {
  switch (format) {
    case "currency":
      return formatCurrency(n);
    case "percent":
      return formatPercent(n);
    case "plain":
      return formatNumber(n);
  }
}

/** First numeric column of a row, for values and the total. */
function firstNumeric(row: Record<string, string | number>): number | null {
  for (const v of Object.values(row)) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function titleFor(spec: AnswerCardSpec, cardTitle: string): string {
  return spec.answer?.spec?.name || spec.question || cardTitle;
}

/** Fresh path: re-run the saved metric calls and rebuild the table. */
async function freshTable(spec: AnswerCardSpec, cardTitle: string): Promise<ResolvedAnswerTable | null> {
  const saved = spec.answer;
  const calls = saved?.lastMetricCalls;
  if (!saved || !Array.isArray(calls) || calls.length === 0) return null;

  // A fixed window ending on the card's own data date means "latest N days"
  // (relativizeCalls) — re-run it as such, not as that date forever.
  const lastDay = (saved as { dataAsOf?: { lastDay?: unknown } }).dataAsOf?.lastDay;
  const recipe = relativizeCalls(calls, typeof lastDay === "string" ? lastDay : null);

  let results;
  try {
    results = await executeMetricCalls(recipe);
  } catch (err) {
    logger.warn({ err }, "answer-card: metric re-run threw — using snapshot");
    return null;
  }
  const breakdown = findBreakdown(results);

  if (breakdown) {
    // Raw dimension values can be internal ids (store_id "S01") — map the
    // known case to display names so the card reads like the original answer.
    let labelFor = (v: string): string => v;
    if (breakdown.dimension === "store_id") {
      const stores = await getAllStorePulsesData();
      if (stores) {
        const byId = new Map(stores.map((s) => [s.storeId, s.storeName]));
        labelFor = (v: string) => byId.get(v) ?? v;
      }
    }

    // EVERY breakdown sharing the join dimension becomes a column — the old
    // single-breakdown flatten shipped a 3-column card as label + one value
    // (2026-08-30 WhatsApp test-send). Joined into the original table shape,
    // headers reused from the snapshot when they still line up.
    const dim = breakdown.dimension;
    const columns: BreakdownColumn[] = results
      .filter((r) => r.status === "ok" && r.call.dimension?.[0] === dim && r.series?.length)
      .map((r) => ({
        metric: r.call.metric ?? r.call.rawSpec?.column ?? "value",
        format: metricFormat(r.call.table, r.call.metric),
        window: relativeWindowLabel(r.call.dateRange),
        spanDays: windowSpanDays(r.call.dateRange),
        values: (r.series ?? [])
          .map((row) => ({
            label: labelFor(String((row as Record<string, unknown>)[dim] ?? "—")),
            value: firstNumeric(row as Record<string, string | number>),
          }))
          .filter((v): v is { label: string; value: number } => v.value !== null)
          .map((v) => ({ ...v, value: inDisplayScale(r.call.table, r.call.metric, v.value) })),
      }));
    const origCols =
      saved.tableData?.[0] && typeof saved.tableData[0] === "object"
        ? Object.keys(saved.tableData[0])
        : [];
    const table = joinBreakdownColumns(dim, columns, origCols);
    if (!table || table.rows.length === 0) return null;

    // The note names the day the numbers run to, not today (24-Nov-2026: a
    // card with data to 23 Nov said "on 24 Nov").
    const ends = results
      .map((r) => (r as { window?: { end?: string | null } | null }).window?.end)
      .filter((e): e is string => typeof e === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e))
      .sort();
    const dataAsOf = ends.length ? ends[ends.length - 1]! : null;
    const dateLabel = (dataAsOf ? new Date(`${dataAsOf}T12:00:00+05:30`) : new Date()).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      timeZone: "Asia/Kolkata",
    });
    const firstCol = table.columns[1];
    const rows = table.rows.map((r) => ({
      label: r[table.columns[0]!] ?? "—",
      value: (firstCol ? r[firstCol] : undefined) ?? "—",
    }));
    const total = columns[0]!.values.reduce((sum, v) => sum + v.value, 0);
    // The one date on the card: the last day the numbers cover (the latest
    // resolved window end), not the refresh time.
    return {
      source: "fresh",
      title: titleFor(spec, cardTitle),
      note: saved.spec?.shortDescription ?? null,
      dataAsOf,
      rows,
      table,
      chartPoints: [...columns[0]!.values].sort((a, b) => b.value - a.value),
      totalValue: fmtValue(total, columns[0]!.format),
      narrative: await narrateAnswerNote(titleFor(spec, cardTitle), table, dateLabel),
    };
  }

  // Scalar answer → a one-row table.
  const scalar = results.find((r) => r.status === "ok" && typeof r.value === "number");
  if (!scalar || typeof scalar.value !== "number") return null;
  const scalarFormat = metricFormat(scalar.call.table, scalar.call.metric);
  return {
    source: "fresh",
    title: titleFor(spec, cardTitle),
    note: saved.spec?.shortDescription ?? null,
    rows: [{ label: scalar.label, value: fmtValue(inDisplayScale(scalar.call.table, scalar.call.metric, scalar.value), scalarFormat) }],
    totalValue: null,
    narrative: null,
  };
}

/**
 * Snapshot path: the tableData rows were display-formatted by the answer
 * pipeline ({"Store":"Koramangala","Net Sales":"₹1.05Cr"}), so they are used
 * verbatim — label from the first column, value from the first other column.
 */
function snapshotTable(
  spec: AnswerCardSpec,
  cardTitle: string,
  savedAt: Date | null,
): ResolvedAnswerTable | null {
  const saved = spec.answer;
  const rows = saved?.tableData;
  if (!saved || !Array.isArray(rows) || rows.length === 0) return null;

  const display = rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const entries = Object.entries(row);
    if (entries.length === 0) return [];
    const label = String(entries[0]![1] ?? "—");
    const value = entries.length > 1 ? String(entries[1]![1] ?? "—") : "—";
    return [{ label, value }];
  });
  if (display.length === 0) return null;

  const asOf = savedAt ? savedAt.toISOString().slice(0, 10) : null;
  const savedChart = Array.isArray((saved as { chartData?: unknown }).chartData)
    ? ((saved as { chartData?: unknown }).chartData as unknown[])
        .filter(
          (p): p is { label: string; value: number } =>
            p !== null &&
            typeof p === "object" &&
            typeof (p as Record<string, unknown>).label === "string" &&
            typeof (p as Record<string, unknown>).value === "number",
        )
    : [];
  return {
    source: "snapshot",
    title: titleFor(spec, cardTitle),
    note: asOf ? `snapshot as of ${asOf} — couldn't refresh` : "snapshot — couldn't refresh",
    rows: display,
    chartPoints: savedChart.length ? savedChart : null,
    totalValue: null,
    narrative: saved.answer ? saved.answer.slice(0, 280) : null,
  };
}

/** Fresh numbers when the recipe re-runs, the snapshot otherwise, null when
 *  the cardSpec holds neither. */
export async function resolveAnswerTable(
  cardSpec: unknown,
  cardTitle: string,
  savedAt: Date | null = null,
): Promise<ResolvedAnswerTable | null> {
  if (!cardSpec || typeof cardSpec !== "object") return null;
  const spec = cardSpec as AnswerCardSpec;
  const fresh = await freshTable(spec, cardTitle);
  if (fresh) return fresh;
  return snapshotTable(spec, cardTitle, savedAt);
}

const MAX_DRIVERS = 4;

/** The digest projection of a resolved answer table. */
export async function buildAnswerCardDraft(
  cardSpec: unknown,
  cardTitle: string,
  savedAt: Date | null = null,
): Promise<DigestCardDraft | null> {
  const resolved = await resolveAnswerTable(cardSpec, cardTitle, savedAt);
  if (!resolved) return null;

  const drivers: DriverRow[] = resolved.rows
    .slice(0, MAX_DRIVERS)
    .map((r) => ({ label: r.label, value: r.value, delta: "" }));
  const top = resolved.rows[0]!;
  return {
    severity: "on_track",
    title: resolved.title,
    value: resolved.totalValue ?? top.value,
    deltaPrior: null,
    deltaTarget: null,
    deltaPriorDirection: 0,
    deltaTargetDirection: 0,
    comparisonNote: resolved.note,
    driverSummary: resolved.rows.length > 1 ? `${top.label} leads at ${top.value}` : null,
    why: resolved.narrative,
    drivers,
    sparkSeries: [],
  };
}
