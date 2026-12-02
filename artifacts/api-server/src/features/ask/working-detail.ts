/**
 * The working drawer's data — "show me the math behind this answer".
 *
 * The free-text `working` field is the answer model's own recap of what it
 * thinks was run; this is the CODE's account, built from the executed calls
 * themselves, so it can't drift from what actually happened. One entry per
 * distinct metric (the drawer shows one row per metric, per the owner's
 * spec), carrying the semantic layer's human definition — the answer to
 * "how do you define dead stock value?" — the real table, the conditions
 * actually applied, and the window resolved from the returned rows where
 * possible rather than echoed from the request.
 */
import { SEMANTIC_LAYER, type FilterSpec } from "./semantic-layer/schema.js";
import { describeDateRange, isCallRef, shiftDaysOf, type MetricCall, type MetricResult, type ResolvedWindow } from "./metric-tool.js";
import type { AskWorking } from "./ask-service.js";
import { findUploadTable, isUploadTableName, type UploadTable } from "./upload-tables.js";
import { isPercentUnit, percentPoints, type MetricDef, type MetricSpec } from "./semantic-layer/schema.js";
import { callConventions, conventionTexts, CONVENTIONS, type ConventionId } from "./semantic-layer/conventions.js";

/**
 * "How this was calculated" (founder, 4-Oct-2026, decision 2): generated in
 * CODE from the metric's definition — or the custom formula's — never by the
 * answer model. The web shows it collapsed under every answer that ran a
 * calculation; the user expands it.
 */
export interface AskCalculation {
  /** What is measured, from the executed spec: "SUM(discount_inr) on order_facts", or a custom formula's steps. */
  measure: string;
  /** The window actually covered. */
  window: string;
  /** Munim's conventions this figure is computed under, as full sentences (conventions.ts). */
  conventions: string[];
  /** Short labels of the same conventions ("ex-GST", "calendar days"). */
  conventionLabels: string[];
  /** Filters and grouping actually applied. */
  filters: string;
  /** What a rate or average is OF — its denominator or the rows it summarises; absent for a plain sum or count. */
  base?: string;
}

export interface AskWorkingEntry {
  /** Human name of the metric, e.g. "Dead stock value". */
  metric: string;
  /** The semantic layer's formulaDescription — how the number is defined. */
  definition: string;
  /** The real table it ran against. */
  table: string;
  /** Filters + grouping actually applied, in words. "None" when unfiltered. */
  conditions: string;
  /** The date window — resolved from the returned rows when they carry dates. */
  window: string;
  /** What came back: the value (with unit), a row count, or why it refused. */
  result: string;
  /** "How this was calculated" — measure, window, conventions, filters, base (code-built). */
  calculation?: AskCalculation;
}

const DATE_VALUE = /^\d{4}-\d{2}-\d{2}$/;

/** A session upload (T11) reads as its FILE in the drawer — `"promo-list.xlsx" (attached table)` — never as upload_x. */
function tableLabel(table: string, uploads?: UploadTable[]): string {
  const up = findUploadTable(uploads, table);
  if (up) return `${JSON.stringify(up.name)} (attached table)`;
  return isUploadTableName(table) ? `${table} (attached table)` : table;
}

/** A `having` threshold in words — "whose SUM(net_sales_inr) is above 2000". */
const HAVING_WORDS: Record<string, string> = { gt: "above", gte: "at least", lt: "below", lte: "at most", eq: "equal to", neq: "not equal to" };

function metricDef(call: MetricCall, uploads?: UploadTable[]): { display: string; definition: string; unit: string; def?: MetricDef } {
  if (call.derived) {
    // A custom formula (derived-query.ts): its own name and definition, never "no dictionary definition".
    return {
      display: call.derived.name,
      definition: `Custom formula, not a verified metric: ${call.derived.definition.replace(/\s+/g, " ").trim()}`,
      unit: "",
    };
  }
  if (call.rawSpec) {
    const pre = call.rawSpec.preAggregate;
    const measured = `${call.rawSpec.aggregation}(${call.rawSpec.column})`;
    // A group FILTER (topK / having) has no `preAggregate.aggregation` — it
    // picks which groups count and then measures their rows. Worded as the
    // two-stage average below it read "SUM across per-store_id
    // undefined(bills)" (prod, 28-Sep-2026); metric-tool.ts rawSpecLabel
    // already words these two shapes for the label.
    if (pre?.topK || pre?.having) {
      const groups = pre.groupBy.join(" + ");
      const threshold = pre.having ? `whose ${pre.having.aggregation}(${pre.having.column}) is ${HAVING_WORDS[pre.having.op] ?? pre.having.op} ${pre.having.value}` : "";
      const side = pre.topK?.direction === "asc" ? "bottom" : "top";
      const rankedBy = pre.topK ? `${pre.topK.aggregation}(${pre.topK.column})` : "";
      const steps = [
        threshold ? `keeps the ${groups} ${threshold}` : "",
        pre.topK ? `ranks ${threshold ? "them" : groups} by ${rankedBy} and keeps the ${side} ${pre.topK.k}` : "",
        `takes ${call.rawSpec.aggregation} of ${call.rawSpec.column} over their rows`,
      ].filter(Boolean);
      return {
        display: pre.topK ? `${measured} of the ${side} ${pre.topK.k} ${groups} by ${rankedBy}` : `${measured} of the ${groups} ${threshold}`,
        definition: `Ad-hoc formula: ${steps.join(", then ")} — composed for this question, not a dictionary metric.`,
        unit: "",
      };
    }
    return pre
      ? {
          display: `${call.rawSpec.aggregation} across per-${pre.groupBy.join("+")} ${pre.aggregation}(${call.rawSpec.column})`,
          definition: `Ad-hoc formula: ${pre.aggregation} of ${call.rawSpec.column} per ${pre.groupBy.join(" + ")} first, then ${call.rawSpec.aggregation} across those — composed for this question, not a dictionary metric.`,
          unit: "",
        }
      : {
          display: `${call.rawSpec.aggregation}(${call.rawSpec.column})`,
          definition: `Ad-hoc ${call.rawSpec.aggregation} of ${call.rawSpec.column} on ${tableLabel(call.rawSpec.table, uploads)} — not a dictionary metric.`,
          unit: "",
        };
  }
  const table = Object.values(SEMANTIC_LAYER.tables).find((t) => t.name === call.table);
  const def = table?.metrics.find((m) => m.name === call.metric);
  return {
    display: def?.displayName ?? call.metric ?? "unknown metric",
    definition: def?.formulaDescription ?? "No dictionary definition recorded for this metric.",
    unit: def?.unit ?? "",
    def,
  };
}

const fmtValue = (v: FilterSpec["value"]): string =>
  Array.isArray(v) ? v.map(String).join(", ") : String(v);

/**
 * How a plan step chose its rows, in words, for a dependent step's condition
 * (T7) — "top 5 by Net Sales (₹) growth", "top 3 by SUM(bills)", or just the
 * metric and its breakdown. Read from the step's own executed call, so it
 * cannot describe a ranking that never ran.
 */
function describeStep(call: MetricCall | undefined, uploads?: UploadTable[]): string {
  if (!call) return "";
  const { display } = metricDef(call, uploads);
  const t = call.topKByChange;
  if (t) {
    const how = t.direction === "decrease" ? "decline" : t.direction === "absolute" ? "change" : "growth";
    return `top ${t.k} by ${display} ${how}`;
  }
  const topK = call.rawSpec?.preAggregate?.topK;
  if (topK) return `${topK.direction === "asc" ? "bottom" : "top"} ${topK.k} by ${topK.aggregation}(${topK.column})`;
  return call.dimension?.length ? `${display} by ${call.dimension.join(", ")}` : display;
}

/** What a dependent filter's condition needs beyond the filter itself: the count the executor substituted and the plan's steps. */
interface StepContext {
  resolvedFrom?: MetricResult["resolvedFrom"];
  steps?: MetricCall[];
}

/** One filter in plain words for the drawer. */
function conditionText(f: FilterSpec, uploads?: UploadTable[], ctx?: StepContext): string {
  // is_null/is_not_null carry no value — read them as prose rather than
  // printing "vendor_id is_null undefined".
  if (f.op === "is_null") return `${f.column} is empty`;
  if (f.op === "is_not_null") return `${f.column} is set`;
  // A dependent step (T7): the list came from an earlier step's rows, so the
  // drawer names the step, the count and how that step chose its rows —
  // "sku_id in the 5 values step 1 returned (top 5 by Net Sales growth)".
  if (isCallRef(f.valueFrom)) {
    const at = f.valueFrom.call;
    const count = ctx?.resolvedFrom?.call === at ? ctx.resolvedFrom.count : undefined;
    const how = describeStep(ctx?.steps?.[at], uploads);
    const n = count === undefined ? "the values" : `the ${count} value${count === 1 ? "" : "s"}`;
    return `${f.column} in ${n} step ${at + 1} returned${how ? ` (${how})` : ""}`;
  }
  // A valueFrom filter (T11): the list came from a column of the user's file,
  // so the drawer names the file and the count — never the ids themselves.
  if (f.valueFrom) {
    const up = findUploadTable(uploads, f.valueFrom.upload);
    return up
      ? `${f.column} in the ${up.rowCount} values of column ${f.valueFrom.column} of ${JSON.stringify(up.name)}`
      : `${f.column} in the values of column ${f.valueFrom.column} of ${f.valueFrom.upload}`;
  }
  if (f.op === "contains") return `${f.column} contains "${fmtValue(f.value)}"`;
  return `${f.column} ${f.op === "eq" ? "=" : f.op} ${fmtValue(f.value)}`;
}

/**
 * The conditions the executed calls ACTUALLY carried.
 *
 * The "no filters" wording is deliberate and load-bearing. Asked "how many
 * SKUs have 'bottle' in the name?", a planner with no substring filter to
 * reach for pulls every SKU and the answer model counts the matches while
 * writing — and then described the run as `sku_name contains "Bottle"`, a
 * filter that never executed. The drawer must not leave room for that
 * reading: when nothing was filtered it says every row came back, so a
 * narrowing the reader saw in the prose was done by inspecting rows, not by
 * the query.
 */
function conditionsOf(results: Pick<MetricResult, "call" | "resolvedFrom">[], uploads?: UploadTable[], steps?: MetricCall[]): string {
  const parts = new Set<string>();
  let filtered = false;
  for (const r of results) {
    const c = r.call;
    const ctx: StepContext = { resolvedFrom: r.resolvedFrom, steps };
    for (const f of c.filters ?? []) {
      parts.add(conditionText(f, uploads, ctx));
      filtered = true;
    }
    for (const f of c.rawSpec?.filters ?? []) {
      parts.add(conditionText(f, uploads, ctx));
      filtered = true;
    }
    if (c.dimension?.length) parts.add(`grouped by ${c.dimension.join(", ")}`);
  }
  if (!parts.size) return "No filter — every row in the window was returned";
  if (!filtered) return `${[...parts].join(" · ")} · no filter — every row was returned`;
  return [...parts].join(" · ");
}

/** The one-hop join(s) that actually ran, in words. "n/a" when there was none.
 *  A call may carry two parallel joins (a product attribute and a store one),
 *  and the drawer names both — a half-reported join path is the same kind of
 *  false account as an invented filter. */
function joinPathOf(results: MetricResult[]): string {
  const paths = new Set<string>();
  for (const r of results) {
    for (const j of r.joins ?? []) {
      paths.add(`${r.call.table} → ${j.table} on ${j.on} (for ${j.select.join(", ")})`);
    }
  }
  return paths.size ? [...paths].join(" · ") : "n/a";
}

/** The requested window in words — the fallback when no rows carry dates. */
function requestedWindow(dr: MetricCall["dateRange"], window?: ResolvedWindow): string {
  if (!dr) return "Latest available data";
  if (dr.mtd) return "Month to date";
  if (shiftDaysOf(dr) || dr.calendarMonths) {
    // A shifted window (the same-day-last-week baseline, a prior period) or a
    // calendar-month one: the executor's own wording, with the resolved dates
    // when it has them. A calendar window MUST name its months here — "last
    // month" in the drawer is the ambiguity this grammar exists to remove.
    const text = describeDateRange(dr, window);
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  // A window that overruns the data edge says where the data really stops —
  // the drawer is where a reader checks a figure they doubt.
  const truncated = window?.truncatedToLatest && window.latest ? ` (data only to ${window.latest})` : "";
  // Brand mode: a window clamped to the days Shopify sessions cover names those days.
  if (window?.clampedToCoverage && window.start && window.end) return `${window.start} → ${window.end} (the days sessions cover)`;
  if (dr.start || dr.end) return `${dr.start ?? "…"} → ${dr.end ?? "latest"}${truncated}`;
  if (dr.lastNDays === 1) return "Latest day on record";
  if (dr.lastNDays) return `Last ${dr.lastNDays} days`;
  return "Latest available data";
}

/**
 * Prefer the dates the executor actually returned over echoing the request —
 * "last 1 day" reads as a mystery, "2026-08-08" reads as an answer. Scans all
 * the group's rows for ISO-date values.
 */
function resolvedWindow(results: MetricResult[]): string {
  const dates: string[] = [];
  for (const r of results) {
    for (const row of r.series ?? []) {
      for (const v of Object.values(row)) {
        if (typeof v === "string" && DATE_VALUE.test(v)) dates.push(v);
      }
    }
  }
  if (dates.length) {
    dates.sort();
    const lo = dates[0]!;
    const hi = dates[dates.length - 1]!;
    return lo === hi ? lo : `${lo} → ${hi}`;
  }
  return requestedWindow(results[0]?.call.dateRange, results[0]?.window);
}

/**
 * What a breakdown left out, for the drawer's Result cell — the same
 * meta.nullDropped the answer prompt is told to disclose (metric-tool.ts).
 * The drawer is where a reader checks a number they doubt, so the hole in the
 * total belongs here too, not only in the prose.
 */
function excludedNote(results: MetricResult[]): string {
  const dropped = results.filter((r) => r.nullDropped);
  if (!dropped.length) return "";
  const first = dropped[0]!.nullDropped!;
  const cols = Object.keys(first.byDimension);
  const where = cols.length ? cols.join(" / ") : (dropped[0]!.call.dimension ?? []).join(" / ");
  const amount = first.value !== null ? `${first.value}` : `${first.rows} rows`;
  return ` · ${amount} excluded — no ${where} on record`;
}

function resultOf(results: MetricResult[], unit: string, def?: MetricDef): string {
  const ok = results.filter((r) => r.status === "ok");
  if (!ok.length) {
    const reason = results.find((r) => r.reason)?.reason;
    return reason ? `Not computable — ${reason}` : "Failed to compute";
  }
  const excluded = excludedNote(ok);
  const scalar = ok.find((r) => typeof r.value === "number" && !r.series?.length);
  if (scalar && ok.length === 1) {
    // A "%" metric reads in percent points, as the answer states it ("35.7%"):
    // a ratio metric comes back as a 0–1 fraction, and printing that beside a
    // "%" read Gross Margin as "0.36 %" (27-Sep-2026). The scale comes from
    // the metric's spec (percentPoints), never from the value's size.
    const percent = def !== undefined && isPercentUnit(unit);
    const v = percent ? percentPoints(def, scalar.value as number) : (scalar.value as number);
    const formatted = Math.abs(v) >= 1000 ? v.toLocaleString("en-IN", { maximumFractionDigits: 0 }) : v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
    if (percent) return `${formatted}%${excluded}`;
    return (unit ? `${formatted} ${unit}` : formatted) + excluded;
  }
  const rows = ok.reduce((n, r) => n + (r.series?.length ?? (typeof r.value === "number" ? 1 : 0)), 0);
  return `${rows} row${rows === 1 ? "" : "s"} across ${ok.length} quer${ok.length === 1 ? "y" : "ies"}${excluded}`;
}

/**
 * One entry per distinct metric. An RCA that scanned the same metric across
 * five dimensions is still ONE row — its conditions column says what was
 * scanned; five near-identical rows was exactly the "database log" the first
 * drawer mockup got rejected for.
 */
export function buildWorkingDetail(gathered: MetricResult[], uploads?: UploadTable[]): AskWorkingEntry[] {
  const groups = new Map<string, MetricResult[]>();
  for (const r of gathered) {
    const key = r.call.derived
      ? `derived:${r.call.derived.name}`
      : r.call.rawSpec
      ? `raw:${r.call.rawSpec.table}.${r.call.rawSpec.aggregation}.${r.call.rawSpec.column}${
          r.call.rawSpec.preAggregate
            ? `.per-${r.call.rawSpec.preAggregate.groupBy.join("+")}-${r.call.rawSpec.preAggregate.aggregation}`
            : ""
        }`
      : `${r.call.table}.${r.call.metric}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }

  const steps = gathered.map((r) => r.call);
  const entries: AskWorkingEntry[] = [];
  for (const results of groups.values()) {
    const call = results[0]!.call;
    const { display, definition, unit, def } = metricDef(call, uploads);
    entries.push({
      metric: display,
      definition,
      table: tableLabel(call.rawSpec?.table ?? call.table, uploads),
      // The plan's steps ride along so a dependent step's condition can say
      // how its dependency chose the rows (T7).
      conditions: conditionsOf(results, uploads, steps),
      window: resolvedWindow(results),
      result: resultOf(results, unit, def),
      calculation: calculationOf(results, def, uploads, steps),
    });
  }
  return entries;
}

/** A spec in words: "SUM(discount_inr) on order_facts where … " — what the data service computes. */
export function specInWords(spec: MetricSpec): string {
  if (spec.kind === "simple") {
    const where = spec.filters?.length ? ` where ${spec.filters.map((f) => conditionText(f)).join(" and ")}` : "";
    const pre = spec.preAggregate ? `${spec.preAggregate.aggregation} per ${spec.preAggregate.groupBy.join(" + ")}, then ` : "";
    return `${pre}${spec.aggregation}(${spec.column}) on ${spec.table}${where}`;
  }
  if (spec.kind === "ratio") return `${specInWords(spec.numerator)} ÷ ${specInWords(spec.denominator)}${spec.scale && spec.scale !== 1 ? ` × ${spec.scale}` : ""}`;
  if (spec.kind === "registry") return `the registered calculation ${spec.fn}()`;
  if (spec.kind === "store_attr") return `the store attribute ${spec.attr}`;
  return "not computable from this brand's data";
}

/** What a figure is OF: a rate's denominator, an average's rows. Undefined for a plain total. */
function baseOf(call: MetricCall, def: MetricDef | undefined, results: MetricResult[]): string | undefined {
  const basis = results.find((r) => r.ratioBasis)?.ratioBasis;
  if (basis) return `${basis.denominator} — the count each rate is a share of, within the same window and filters`;
  if (def?.spec.kind === "ratio") return specInWords(def.spec.denominator);
  const agg = def?.spec.kind === "simple" ? def.spec.aggregation : call.rawSpec?.aggregation;
  if (agg && /^(AVG|MEDIAN)$/i.test(agg)) {
    const counted = results.some((r) => r.series?.some((row) => typeof row["count"] === "number"));
    return `the rows the ${agg.toLowerCase() === "avg" ? "average" : "median"} is taken over${counted ? " (each group's \"count\")" : ""}`;
  }
  return undefined;
}

function calculationOf(results: MetricResult[], def: MetricDef | undefined, uploads: UploadTable[] | undefined, steps: MetricCall[]): AskCalculation {
  const call = results[0]!.call;
  const ids = new Set<ConventionId>();
  for (const r of results) for (const id of callConventions(r.call, def)) ids.add(id);
  const conv = [...ids];
  let measure: string;
  if (call.derived) {
    const s = call.derived.query.steps.map((st) => `${st.name} from ${st.from}`).join(" → ");
    measure = `${call.derived.definition.replace(/\s+/g, " ").trim()} (steps: ${s})`;
  } else if (def) {
    measure = specInWords(def.spec);
  } else if (call.rawSpec) {
    measure = `${call.rawSpec.aggregation}(${call.rawSpec.column}) on ${tableLabel(call.rawSpec.table, uploads)}`;
  } else {
    measure = call.metric ?? "unknown";
  }
  const base = baseOf(call, def, results);
  return {
    measure,
    window: resolvedWindow(results),
    conventions: conventionTexts(conv),
    conventionLabels: conv.map((id) => CONVENTIONS[id].label),
    filters: conditionsOf(results, uploads, steps),
    ...(base ? { base } : {}),
  };
}

/**
 * The `working` summary (metric / date range / filters / join path), rebuilt
 * from the EXECUTED calls.
 *
 * This field used to be pure answer-model narration, and narration drifts
 * towards what the model wishes had happened. Live, 8-Sep: "how many SKUs
 * have 'bottle' in their name?" was answered correctly — the planner had no
 * substring filter then, so it pulled all 120 SKUs and the model counted the
 * matches itself — but `working.filters` came back as
 * `sku_name contains "Bottle"`, describing a server-side filter that never
 * ran. The answer was right and its account of itself was false, which is the
 * worse of the two failures: it is the account the reader checks, and it is
 * what the next turn's context block replays as "the real scope"
 * (ask-service.ts buildAnswerLines).
 *
 * So the same rule `workingDetail` has always followed applies to `working`
 * too: code writes it from `MetricResult`s. The model's version is kept only
 * when nothing executed at all (a snapshot- or context-only answer), where
 * there are no calls to describe and its prose is the only account there is.
 */
export function groundedWorking(gathered: MetricResult[], modelWorking: AskWorking, uploads?: UploadTable[]): AskWorking {
  const ran = gathered.filter((r) => r.status === "ok" || r.status === "NOT_COMPUTABLE");
  if (!ran.length) return modelWorking;
  const names = new Set<string>();
  for (const r of ran) names.add(metricDef(r.call, uploads).display);
  const windows = new Set<string>();
  for (const r of ran) windows.add(requestedWindow(r.call.dateRange, r.window));
  return {
    metricName: [...names].join(", "),
    dateRange: [...windows].join(" · "),
    filters: conditionsOf(ran, uploads, gathered.map((r) => r.call)),
    joinPath: joinPathOf(ran),
  };
}
