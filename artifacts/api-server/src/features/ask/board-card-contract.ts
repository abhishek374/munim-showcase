/**
 * Ask Munim — board-card emission contract (versioned).
 *
 * The LLM never authors the board format; it fills THIS contract, and code
 * decides whether the one-click "Add to board" action is offered. Same
 * principle that already guarantees pulses (a pulse card can only be a
 * registry entry): validated → one click attaches; invalid → the UI degrades
 * to "open composer prefilled", never a silently broken tile.
 *
 * Versioned so stored cards can be migrated knowingly if the shape evolves —
 * bump CONTRACT_VERSION on any breaking change, never mutate silently.
 *
 * AlertSpec (future) follows this exact pattern: dictionary metric ref +
 * operator condition + threshold + cadence, validated against MetricSpec
 * computability, so an alert can never be created on a metric the executor
 * can't evaluate.
 */

import type { AskResult } from "./ask-service.js";
import type { MetricCall } from "./metric-tool.js";
import { isRealMetric } from "./planner.js";
import { COMPONENT_REGISTRY } from "../boards/component-registry.js";
import type { VisualChartType } from "./visual-answer.js";

/**
 * Validate a planner-emitted `{component, slots}` against the component registry
 * + the executed rows. Returns the pair to store when it's a real, renderable
 * component tile, or `{}` to DROP it — the card then degrades to its table/chart
 * form (still attachable) rather than shipping a broken component tile. Same
 * gate philosophy as the rest of this contract: code decides, never the LLM.
 *
 * Wired end-to-end today: sectioned_table, ranked_action_list, scorecard_table
 * (tabular, rows from tableData) + stat_band, summary_queue (non-tabular, values
 * authored in the slots) + dual_table (Fix A — each table binds to an executed
 * result set `dN`). Other registered components degrade to the table fallback
 * until their slots→props adapter lands on the frontend (renderers/fromSlots.tsx).
 */
export interface CardDataset {
  /** dN — matches the [dN] tag in the gathered-data block (Fix A). */
  name: string;
  rows: Record<string, string | number>[];
}

/** A columns[] is valid if every column has key+label and every key is a real
 *  key in the given row-key set (no invented columns). */
function columnsValidAgainst(cols: unknown, keys: Set<string> | null): boolean {
  return (
    Array.isArray(cols) &&
    cols.length > 0 &&
    cols.every(
      (c) => c && typeof c === "object" && typeof (c as { key?: unknown }).key === "string" && typeof (c as { label?: unknown }).label === "string",
    ) &&
    (!keys || cols.every((c) => keys.has((c as { key: string }).key)))
  );
}

export function validateComponentEmission(
  component: string | undefined,
  slots: Record<string, unknown> | undefined,
  tableData: Record<string, string | number>[] | null,
  datasets?: CardDataset[],
): { component?: string; slots?: Record<string, unknown>; datasets?: CardDataset[] } {
  if (!component) return {};
  if (!COMPONENT_REGISTRY[component]) return {}; // not a real component type
  if (!slots || typeof slots !== "object") return {};

  const S = slots as Record<string, unknown>;
  const rowKeys = tableData?.length ? new Set(Object.keys(tableData[0]!)) : null;
  const columnsValid = (cols: unknown): boolean => columnsValidAgainst(cols, rowKeys);

  // Shared by dual_table (exactly 2) + faceted_table (2+): each table binds to a
  // real executed dataset (dN) with columns that are real keys in it. Returns the
  // referenced datasets to store, or null if invalid.
  const multiTableDatasets = (exactlyTwo: boolean): CardDataset[] | null => {
    const tables = S.tables;
    if (!Array.isArray(tables) || tables.length < 2) return null;
    if (exactlyTwo && tables.length !== 2) return null;
    const used: CardDataset[] = [];
    for (const t of tables) {
      if (!t || typeof t !== "object") return null;
      const dsName = (t as { dataset?: unknown }).dataset;
      const ds = typeof dsName === "string" ? datasets?.find((d) => d.name === dsName) : undefined;
      if (!ds) return null;
      const keys = ds.rows.length ? new Set(Object.keys(ds.rows[0]!)) : new Set<string>();
      if (!columnsValidAgainst((t as { columns?: unknown }).columns, keys)) return null;
      if (!used.some((u) => u.name === ds.name)) used.push(ds);
    }
    return used;
  };

  switch (component) {
    case "sectioned_table": {
      if (!columnsValid(S.columns)) return {};
      const secs = S.sections;
      if (secs != null) {
        if (!Array.isArray(secs)) return {};
        const secsOk = secs.every((s) => {
          if (!s || typeof s !== "object") return false;
          const fk = (s as { filterKey?: unknown }).filterKey;
          return fk == null || (typeof fk === "string" && (!rowKeys || rowKeys.has(fk)));
        });
        if (!secsOk) return {};
      }
      return { component, slots };
    }

    case "ranked_action_list": {
      if (!columnsValid(S.columns)) return {};
      const total = S.total;
      if (total != null && (typeof total !== "object" || typeof (total as { label?: unknown }).label !== "string")) return {};
      return { component, slots };
    }

    case "scorecard_table": {
      // Rows are the periods (from tableData); columns are the KPIs with a
      // target + colour rule. periodKey / runningKey must be real row keys.
      if (!columnsValid(S.columns)) return {};
      const pk = S.periodKey;
      if (typeof pk !== "string" || (rowKeys && !rowKeys.has(pk))) return {};
      const rk = S.runningKey;
      if (rk != null && (typeof rk !== "string" || (rowKeys && !rowKeys.has(rk)))) return {};
      return { component, slots };
    }

    case "dual_table": {
      // Two differently-shaped tables (Fix A): each binds to an EXECUTED result
      // set (dN), so its numbers are code-computed, not authored.
      const used = multiTableDatasets(true);
      return used ? { component, slots, datasets: used } : {};
    }

    case "faceted_table": {
      // One sub-table per facet/dimension — the N-table generalisation.
      const used = multiTableDatasets(false);
      return used ? { component, slots, datasets: used } : {};
    }

    case "monthly_snapshot": {
      // Rows are the MONTHS (from tableData); each metric is one grid ROW. The
      // renderer transposes (metrics down, months across). monthKey/runningKey +
      // every metric.key must be real row keys.
      const metrics = S.metrics;
      if (!Array.isArray(metrics) || metrics.length === 0) return {};
      const ok = metrics.every(
        (m) =>
          m && typeof m === "object" &&
          typeof (m as { key?: unknown }).key === "string" &&
          typeof (m as { label?: unknown }).label === "string" &&
          (!rowKeys || rowKeys.has((m as { key: string }).key)),
      );
      if (!ok) return {};
      const mk = S.monthKey;
      if (typeof mk !== "string" || (rowKeys && !rowKeys.has(mk))) return {};
      const rk = S.runningKey;
      if (rk != null && (typeof rk !== "string" || (rowKeys && !rowKeys.has(rk)))) return {};
      return { component, slots };
    }

    case "row_drill_panel": {
      // A row list (columns from tableData); each row taps to a detail panel of
      // its other fields. detailColumns, if given, must be real row keys.
      if (!columnsValid(S.columns)) return {};
      const dc = S.detailColumns;
      if (dc != null) {
        if (!Array.isArray(dc)) return {};
        const dcOk = dc.every(
          (c) => c && typeof c === "object" && typeof (c as { key?: unknown }).key === "string" && (!rowKeys || rowKeys.has((c as { key: string }).key)),
        );
        if (!dcOk) return {};
      }
      return { component, slots };
    }

    case "stat_band": {
      // 3–4 KPIs (a glance, not a table); values authored in the slots.
      const stats = S.stats;
      if (!Array.isArray(stats) || stats.length === 0 || stats.length > 6) return {};
      const ok = stats.every(
        (s) => s && typeof s === "object" && typeof (s as { label?: unknown }).label === "string" && (s as { value?: unknown }).value != null,
      );
      return ok ? { component, slots } : {};
    }

    case "summary_queue": {
      const items = S.items;
      if (!Array.isArray(items) || items.length === 0) return {};
      const ok = items.every((it) => it && typeof it === "object" && typeof (it as { headline?: unknown }).headline === "string");
      return ok ? { component, slots } : {};
    }

    // Charts author their series in the slots FOR NOW (the forecast band /
    // cumulative data isn't a queryable metric yet — see forecast_model.py's
    // lower_80/upper_80; surfacing it as an executed dataset is the TODO). So
    // validation is structural: a non-empty series of the right shape.
    case "band_columns_chart": {
      const channels = S.channels;
      if (!Array.isArray(channels) || channels.length === 0) return {};
      const ok = channels.every(
        (c) =>
          c && typeof c === "object" &&
          typeof (c as { label?: unknown }).label === "string" &&
          Array.isArray((c as { hours?: unknown }).hours) &&
          (c as { hours: unknown[] }).hours.length > 0,
      );
      return ok ? { component, slots } : {};
    }

    case "cumulative_line_chart": {
      const panels = S.panels;
      if (!Array.isArray(panels) || panels.length === 0) return {};
      if (typeof S.latest !== "string") return {};
      const ok = panels.every(
        (p) =>
          p && typeof p === "object" &&
          typeof (p as { title?: unknown }).title === "string" &&
          typeof (p as { from?: unknown }).from === "string" &&
          typeof (p as { to?: unknown }).to === "string",
      );
      return ok ? { component, slots } : {};
    }

    default:
      // Registered but not yet emittable — degrade to the table fallback.
      return {};
  }
}

// v2 (2026-08-20): added optional `component` + `slots` so a generated tile can
// BE a real board component (drawn by the generic renderer), not a table/chart
// approximation. `table|chart` stays for back-compat — a v1 card, or a v2 card
// with no component, renders exactly as before. See the Phase B handoff.
export const BOARD_CARD_CONTRACT_VERSION = 2;

export interface BoardCardSpec {
  contractVersion: number;
  title: string;
  answerType: "table" | "chart";
  chartType: VisualChartType;
  /** Series names, first = the primary measure. Absent/null for a one-series chart. */
  chartSeries?: string[] | null;
  /** Uniform-keyed rows — the tile renders columns from row keys. */
  tableData: Record<string, string | number>[] | null;
  chartData: { label: string; value: number; values?: number[] }[] | null;
  /** Dictionary refs only — validated against the semantic layer. */
  metrics: { table: string; metricName: string; displayLabel: string }[];
  sourceQuestion: string;
  /**
   * Component-vocabulary emission (Phase B). When set, the tile is drawn by the
   * generic renderer for `component` (a component-registry id) reading `slots`,
   * so it is byte-identical to the built-in tile of that type rather than an
   * AnswerTile approximation. Absent → the table/chart path above (back-compat).
   * `slots` is validated against the registry contract before a card is marked
   * attachable; an invalid slot set degrades to composer-prefill, never a broken
   * tile — same gate the pulse registry uses.
   */
  component?: string;
  slots?: Record<string, unknown>;
  /**
   * Executed result sets a multi-table component (dual_table) binds to by name
   * (Fix A). Only the datasets the component references are stored; each row set
   * is real executor output, so the extra tables carry code-computed numbers.
   */
  datasets?: CardDataset[];
  /**
   * The planner's executed calls — the tile's EXECUTABLE PLAN, stored so a
   * tile is a re-runnable spec rather than a frozen snapshot. Optional on
   * contract v1 (cards stored before this field simply lack it); a future
   * deterministic refresh path re-executes these without an LLM call.
   */
  metricCalls?: MetricCall[];
}

export interface BoardCardVerdict {
  attachable: boolean;
  /** Present when attachable — the exact object the app persists. */
  spec?: BoardCardSpec;
  /** Present when not attachable — why, for the composer-prefill fallback and the eval. */
  errors: string[];
}

/** Validate an answer as a board card. Pure code — same checks the evaluator's rubric names. */
export function buildBoardCardSpec(
  result: AskResult,
  sourceQuestion: string,
  metricCalls?: MetricCall[],
  datasets?: CardDataset[],
): BoardCardVerdict {
  const errors: string[] = [];

  // Component-vocabulary emission (Phase B): validate any named component+slots
  // FIRST. A valid component renders the tile on its own — stat_band and
  // summary_queue carry their values in the slots and have no table/chart — so
  // when one is present we relax the table/chart requirement. Invalid/absent →
  // dropped, and the card must stand on its table/chart as before.
  const componentSlots = validateComponentEmission(result.spec?.component, result.spec?.slots, result.tableData, datasets);
  const hasComponent = !!componentSlots.component;

  if (!hasComponent) {
    if (result.answerType !== "table" && result.answerType !== "chart") {
      errors.push(`answerType "${result.answerType}" — a board card needs table or chart data, prose has nothing to render`);
    }
    if (result.answerType === "table") {
      if (!result.tableData?.length) {
        errors.push("answerType is table but tableData is empty");
      } else {
        const keys = JSON.stringify(Object.keys(result.tableData[0]!).sort());
        if (result.tableData.some((r) => JSON.stringify(Object.keys(r).sort()) !== keys)) {
          errors.push("tableData rows do not share one key set — the tile renders columns from row keys");
        }
      }
    }
    if (result.answerType === "chart") {
      if (!result.chartData?.length) {
        errors.push("answerType is chart but chartData is empty");
      } else if (result.chartData.some((p) => typeof p.value !== "number" || Number.isNaN(p.value))) {
        errors.push("chartData contains non-numeric values");
      }
    }
  }

  const title = result.spec?.name?.trim();
  if (!title) errors.push("spec.name is empty — a card needs a title");

  // Metric refs must be real dictionary entries (the spec parser upstream
  // already drops invented ones, so this is a belt-and-braces recheck).
  const metrics = (result.spec?.metrics ?? []).filter((m) => isRealMetric(m.table, m.metricName));
  if (!metrics.length) errors.push("no valid dictionary metric refs in spec.metrics");

  if (errors.length) return { attachable: false, errors };

  return {
    attachable: true,
    errors: [],
    spec: {
      contractVersion: BOARD_CARD_CONTRACT_VERSION,
      title: title!,
      // A non-tabular component card (stat_band / summary_queue, answerType
      // "prose") still needs a valid marker; default it to "table".
      answerType: (result.answerType === "chart" ? "chart" : "table") as "table" | "chart",
      chartType: result.chartType,
      ...(result.chartSeries ? { chartSeries: result.chartSeries } : {}),
      tableData: result.tableData,
      chartData: result.chartData,
      metrics,
      sourceQuestion,
      ...(metricCalls?.length ? { metricCalls } : {}),
      ...componentSlots,
    },
  };
}
