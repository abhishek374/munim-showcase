/**
 * Ask Munim — derived queries: custom formulas and free-form joins.
 *
 * A dictionary metric is one reviewed computation and a rawSpec is one
 * table, one aggregation. A question that DEFINES its own measure ("gift
 * intensity = units per order on orders over ₹500") or needs rows from two
 * facts related to each other ("customers whose first order had a puzzle and
 * a later one a DIY kit", "orders that contained both a bottle and a key
 * holder") is neither. A derived query is: a short pipeline of named steps —
 * filter, join, group, measure, window, select — that the data service
 * compiles to ONE read-only DuckDB statement (artifacts/data-service/
 * derived_query.py is the grammar and the authority; SEMANTIC.md documents
 * it). The model never writes SQL and never does arithmetic: it names
 * columns, functions and steps; the executor checks every name against the
 * tables it serves, binds every value, and computes every figure.
 *
 * Every derived result is labelled CUSTOM FORMULA — not a verified metric:
 * the answer has to say so and give the definition it used, and finalize
 * adds that line itself if the answer did not (customFormulaDisclosure). Each
 * use is filed in the rawspec_gap ledger under a key over the query's SHAPE
 * (rawspec-gap.ts), which is the proposed-metric flow: recurring formulas
 * surface on /metrics as drafts a person approves. Nothing is ever
 * registered by the model.
 */
import type { MetricCall, MetricResult, ResolvedWindow } from "./metric-tool.js";
import { ASK_DERIVED_MAX_STEPS } from "./config.js";
import { bucketLabelStep } from "./bucket-labels.js";

/** One step of a derived query — mirrors derived_query.py. Loosely typed: the data service validates. */
export interface DerivedStep {
  name: string;
  from: string;
  dateRange?: Record<string, unknown>;
  joins?: { to: string; on: (string | { left: string; right: string })[]; type?: "left" | "inner"; select: (string | { column: string; as?: string })[]; where?: unknown[] }[];
  /** Entity paths the executor joins itself (docs/features/entity-graph.md): "order.is_first_order". */
  paths?: (string | { path: string; as?: string })[];
  /** Basket pairs: rows (group, item_a, item_b), each unordered pair once. Replaces joins/paths. */
  pairs?: { group: string; item: string };
  compute?: { name: string; expr: unknown }[];
  where?: unknown[];
  groupBy?: string[];
  measures?: { name: string; agg: string; column?: string; expr?: unknown; where?: unknown[] }[];
  having?: unknown[];
  window?: { name: string; fn: string; column?: string; offset?: number; partitionBy?: string[]; orderBy?: unknown[] }[];
  select?: { name: string; expr: unknown }[];
  keep?: string[];
  orderBy?: unknown[];
  limit?: number;
}

export interface DerivedQuery {
  steps: DerivedStep[];
  output?: string;
}

/** What a MetricCall carries for a custom formula / free join. */
export interface DerivedCallSpec {
  /** The measure's name in the user's words ("gift intensity") or a short descriptive one. */
  name: string;
  /** The definition being computed, in one plain sentence — what the answer states. */
  definition: string;
  query: DerivedQuery;
}

/** ASK_DERIVED_MAX_STEPS (config.ts; default 12) — the data service reads the same variable and is the authority. */
export const MAX_DERIVED_STEPS = ASK_DERIVED_MAX_STEPS;

/** The tag every derived result's label carries — the answer prompt and finalize read it. */
export const CUSTOM_FORMULA_TAG = "[CUSTOM FORMULA — not a verified metric]";

/** The semantic table a derived call is filed under (MetricCall.table is required). */
export const DERIVED_TABLE = "derived";

/** A structural check before the network call — the data service is the authority on everything else. */
export function checkDerivedCall(call: Pick<MetricCall, "derived">): { error: string } | null {
  const d = call.derived;
  if (!d || typeof d !== "object") return { error: "derived needs {name, definition, query}" };
  if (typeof d.name !== "string" || !d.name.trim()) return { error: "derived.name is required — the measure's name, e.g. the user's own term" };
  if (typeof d.definition !== "string" || !d.definition.trim()) return { error: "derived.definition is required — the formula in one plain sentence" };
  const steps = d.query?.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_DERIVED_STEPS) {
    return { error: `derived.query.steps must hold 1–${MAX_DERIVED_STEPS} steps` };
  }
  for (const [i, s] of steps.entries()) {
    if (!s || typeof s !== "object" || typeof s.name !== "string" || typeof s.from !== "string") {
      return { error: `derived.query.steps[${i}] needs a name and a from (a real table or an earlier step)` };
    }
  }
  return null;
}

/** The real tables a derived query reads (step names excluded), in first-use order. */
export function derivedTables(q: DerivedQuery | undefined): string[] {
  const steps = new Set<string>();
  const out: string[] = [];
  const add = (t: unknown) => {
    if (typeof t === "string" && t && !steps.has(t) && !out.includes(t)) out.push(t);
  };
  for (const s of q?.steps ?? []) {
    add(s.from);
    for (const j of s.joins ?? []) add(j?.to);
    if (typeof s.name === "string") steps.add(s.name);
  }
  return out;
}

/** Every column-ish name a derived query mentions — for the brand capability gate's column check. */
export function derivedColumnNames(q: DerivedQuery | undefined): string[] {
  const out = new Set<string>();
  const visit = (v: unknown, key?: string): void => {
    if (typeof v === "string") {
      if (key !== "name" && key !== "from" && key !== "to" && key !== "fn" && key !== "op" && key !== "agg" && key !== "step" && key !== "as") out.add(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) visit(x, key);
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) if (k !== "value" && k !== "dateRange") visit(x, k);
    }
  };
  visit(q?.steps);
  return [...out];
}

/**
 * Re-shape the orderBy spellings a model writes as SQL would read them into
 * the grammar's own forms (3-Oct-2026, Ask v2): {"column", "direction":
 * "desc"} / {"column", "order": "desc"} → {"column", "desc": true}, and
 * "col desc" → "-col". J3 r3's planner wrote {"direction": "desc"}; the
 * compiler read only `desc`, so its correct result came back ascending and was
 * then thrown away. Applied to what is SENT, never to the call (the ledger key
 * and the proposed-metric shape stay what the model wrote). Pure; returns the
 * same object when nothing needed re-shaping. Batch-4 (j14): a bucketing
 * compute's text labels are rewritten from its edges (bucket-labels.ts).
 */
export function normalizeDerivedQuery(q: DerivedQuery): DerivedQuery {
  let changed = false;
  const fixOrder = (list: unknown): unknown => {
    if (!Array.isArray(list)) return list;
    return list.map((o) => {
      if (typeof o === "string") {
        const m = /^\s*(-?)([A-Za-z_][\w.]*)\s+(asc|desc)\s*$/i.exec(o);
        if (!m) return o;
        changed = true;
        return m[3]!.toLowerCase() === "desc" ? `-${m[2]}` : m[2];
      }
      if (o && typeof o === "object" && !Array.isArray(o)) {
        const rec = o as Record<string, unknown>;
        const dirKey = ["direction", "order", "dir", "sort"].find((k) => typeof rec[k] === "string");
        if (!dirKey || "desc" in rec) return o;
        const dir = String(rec[dirKey]).toLowerCase();
        if (dir !== "asc" && dir !== "desc" && dir !== "descending" && dir !== "ascending") return o;
        changed = true;
        const { [dirKey]: _drop, ...rest } = rec;
        return { ...rest, desc: dir.startsWith("desc") };
      }
      return o;
    });
  };
  const steps = (q.steps ?? []).map((s) => {
    if (!s || typeof s !== "object") return s;
    const out: DerivedStep = { ...s };
    if (s.orderBy !== undefined) out.orderBy = fixOrder(s.orderBy) as unknown[];
    if (Array.isArray(s.window)) out.window = s.window.map((w) => (w && typeof w === "object" && w.orderBy !== undefined ? { ...w, orderBy: fixOrder(w.orderBy) as unknown[] } : w));
    // batch-4 j14: a bucket's label is its edges ("61+ days"), never the label the model typed (bucket-labels.ts)
    const buckets = bucketLabelStep(out);
    if (buckets.changed.length) {
      changed = true;
      return buckets.step;
    }
    return out;
  });
  return changed ? { ...q, steps } : q;
}

/** A short readable name for the gap ledger and drafts. */
export function derivedSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60) || "custom_formula";
}

/**
 * The query's SHAPE — names, columns, functions — with values, windows and
 * limits dropped, so the same formula asked about another month or another
 * category is the same proposed metric (derived_query.py shape_key is the
 * data service's twin).
 */
export function derivedShape(q: DerivedQuery | undefined): unknown {
  const strip = (v: unknown, key?: string): unknown => {
    if (key === "value" || key === "dateRange" || key === "limit" || key === "offset") return "?";
    if (Array.isArray(v)) return v.map((x) => strip(x));
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, strip((v as Record<string, unknown>)[k], k)]));
    }
    return v;
  };
  return strip(q?.steps ?? []);
}

/** One column of a derived result and what it is. */
export interface DerivedColumn {
  name: string;
  definition: string;
}

/** The label a derived result carries in the gathered block, the trace and the working drawer. */
export function derivedLabel(d: DerivedCallSpec, window?: ResolvedWindow | null, rowCap?: { shown: number; total: number } | null): string {
  const win = window?.start && window.end ? ` (${window.start} → ${window.end})` : "";
  const partial = window?.truncatedToLatest && window.latest ? ` — PARTIAL: data only runs to ${window.latest}` : "";
  const cap = rowCap ? ` — result truncated to ${rowCap.shown} of ${rowCap.total} rows` : "";
  return `${CUSTOM_FORMULA_TAG} ${String(d.name ?? "")}: ${String(d.definition ?? "").replace(/\s+/g, " ").trim()}${win}${partial}${cap}`;
}

/** True for a result that came from a derived query. */
export function isDerivedResult(r: Pick<MetricResult, "call">): boolean {
  return !!r.call.derived;
}

/**
 * The gathered-block lines under a derived result's label: each output
 * column and its definition, as the data service traced it. The answer
 * explains a figure from these, and they are what makes a column named
 * "converted" mean one thing.
 */
export function derivedColumnLines(columns: DerivedColumn[] | undefined): string[] {
  if (!columns?.length) return [];
  return [`  COLUMNS: ${columns.map((c) => `${c.name} = ${c.definition}`).join("; ").slice(0, 900)}`];
}

/** The instruction appended to the gathered block when any result is a custom formula. */
export const DERIVED_GATHERED_NOTE =
  `Results tagged ${CUSTOM_FORMULA_TAG} are CUSTOM FORMULAS composed for this question from real rows — the data service executed them, but they are NOT verified metrics. ` +
  // 5-Oct-2026 (issue check, internal_jargon): the "(custom formula)" tag this note used to ask
  // for was code-made jargon that finalize then stripped (batch-2). The note now asks for none.
  `When you state one of their figures, name the measure in the owner's words and say nothing about how it was computed: ` +
  `the "How this was calculated" section shows that it is a custom formula, its definition and its filing, never the answer — do not write "custom formula", "not a verified metric", "proposed metric" or "filed for review" (batch-1 a11). ` +
  `Say nothing about saving, filing, drafts or confirming it as a metric — the app adds that itself when there is something to save. ` +
  `Every figure must be one of its rows or columns exactly as given — a ratio, share or difference the owner asked for is a column of the result; never compute one yourself. ` +
  `A result with several numeric columns can be a table, or a chart when one column is a date/month/week or a category and the others are the figures.`;

/**
 * The mistakes that cost the 2-Oct runs their retries (cm04, jn01-ag, jn02-ag),
 * each with its fix — the data service's rejection names the same fix, so a
 * model that reads either gets it right the first or second time.
 */
export const DERIVED_MISTAKES =
  `COMMON MISTAKES: (1) inside ONE step the parts run joins → compute → where → groupBy/measures → having → window → select → keep/orderBy, so groupBy / where can use only real columns, join selects and compute names — never a measure, window or select name of the same step (group by a month: compute {"name": "m", "expr": {"fn": "month", "args": ["order_date"]}} then groupBy ["m"]); ` +
  `(2) after groupBy only the groupBy columns and the measures exist — carry anything else as a measure (MAX/MIN) or add it to groupBy; ` +
  `(3) a column of another table needs a join (dim_sku's category: joins [{"to": "dim_sku", "on": ["sku_id"], "select": ["category"], "where": [{"column": "is_current", "op": "eq", "value": true}]}]); ` +
  `(4) join keys named differently are ONE entry "left=right" — "on": ["first_order_id=txn_id"], never ["first_order_id", "txn_id"] (a plain list names keys BOTH sides carry); ` +
  `a step reading an earlier step sees only the columns that step output; ` +
  `(5) date_diff_days(a, b) is b − a: the EARLIER date first. A rejection names the exact fix — apply it, do not redesign the query.`;

/**
 * The grammar in words — the planner prompt's rule and the agent tool's
 * description share it, so the two engines are taught one thing.
 */
export const DERIVED_GRAMMAR =
  `"derived": {"name": "<the measure's name, the user's own term if they defined one>", "definition": "<the formula in one plain sentence>", "query": {"steps": [<step>, …]}} with "table": "derived" — ` +
  `steps (1–${MAX_DERIVED_STEPS}) run in order and each is a named table the next can read: {"name", "from": "<REAL table or an earlier step>", "dateRange"?: <the usual grammar, only on a step that reads a REAL table>, ` +
  `"joins"?: [{"to": "<REAL table or earlier step>", "on": ["<key both sides carry>" or "<left column>=<right column>"], "select": ["<column>"], "where"?: [<cond>]}] (the right side must be unique on the key — dim_sku needs where is_current eq true), ` +
  `"compute"?: [{"name", "expr"}] row-level columns, "where"?: [<cond>], "groupBy"?: [...], "measures"?: [{"name", "agg": SUM|AVG|MIN|MAX|COUNT|COUNT_DISTINCT|MEDIAN|P<n>|BOOL_OR|BOOL_AND, "column" or "expr", "where"?: [<cond>] (a conditional aggregate)}], "having"?: [<cond>], ` +
  `"window"?: [{"name", "fn": ROW_NUMBER|RANK|LAG|LEAD|FIRST_VALUE|LAST_VALUE|SUM|COUNT|MIN|MAX|AVG, "column"?, "partitionBy": [...], "orderBy": [...]}] (order sequence: ROW_NUMBER per customer_id ordered by the order date), ` +
  `"select"?: [{"name", "expr"}] columns computed after grouping — every ratio, share or difference the answer needs is one of these, "orderBy"?, "limit"?}. ` +
  `cond = {"column" or "expr", "op": eq|ne|gt|gte|lt|lte|in|not_in|contains|is_null|is_not_null|between, "value"} or {"column", "op": "in"|"not_in", "valueFrom": {"step": "<earlier step>", "column"}} (semi-join / anti-join, no size cap). ` +
  `expr = a column name | a number | {"value": "<text>"} | {"op": "+|-|*|/", "args": [a, b]} (/ is safe: zero → empty) | {"fn": date_diff_days(a, b) (= b − a in days: a the EARLIER date) | add_days | day_of_week | is_weekend | month | week | year | date | edge_date() (the latest day on record) | abs | round | coalesce | least | greatest | lower | eq|ne|gt|gte|lt|lte|and|or|not, "args": [...]} | {"if": [<cond>], "then": e, "else": e}. ` +
  `Columns are REAL columns of the REAL tables (the "other real columns" lists) or names an earlier step made. ` +
  DERIVED_MISTAKES;

/**
 * One worked example — an order-level contains / does-not-contain split, a
 * common free-join shape, and a comparison as ONE row: conditional measures
 * side by side and the difference as a `select` column, so the answer never
 * subtracts (2-Oct re-test, jn04: a two-row split left the difference to the
 * answer, which marked it not available).
 */
export const DERIVED_EXAMPLE =
  `{"table": "derived", "derived": {"name": "AOV with vs without <the category>", "definition": "average order value of orders that contain <the category> vs orders that do not, last 90 days", "query": {"steps": [` +
  `{"name": "orders", "from": "fact_order_line", "dateRange": {"lastNDays": 90}, "joins": [{"to": "dim_sku", "on": ["sku_id"], "select": ["category"], "where": [{"column": "is_current", "op": "eq", "value": true}]}], "groupBy": ["order_id"], ` +
  `"measures": [{"name": "order_value", "agg": "SUM", "column": "net_sales_inr"}, {"name": "has_category", "agg": "BOOL_OR", "expr": {"fn": "eq", "args": ["category", {"value": "<the category named in the question>"}]}}]}, ` +
  `{"name": "split", "from": "orders", "measures": [{"name": "aov_with", "agg": "AVG", "column": "order_value", "where": [{"column": "has_category", "op": "eq", "value": true}]}, ` +
  `{"name": "aov_without", "agg": "AVG", "column": "order_value", "where": [{"column": "has_category", "op": "eq", "value": false}]}, ` +
  `{"name": "orders_with", "agg": "COUNT", "where": [{"column": "has_category", "op": "eq", "value": true}]}, {"name": "orders_without", "agg": "COUNT", "where": [{"column": "has_category", "op": "eq", "value": false}]}], ` +
  `"select": [{"name": "difference", "expr": {"op": "-", "args": ["aov_with", "aov_without"]}}, {"name": "difference_pct", "expr": {"op": "*", "args": [{"op": "/", "args": ["difference", "aov_without"]}, 100]}}]}]}}}`;

const ANY = { description: "a column name, a number, {\"value\": text}, {\"op\", \"args\"}, {\"fn\", \"args\"} or {\"if\", \"then\", \"else\"}" };
const COND_SCHEMA = {
  type: "object",
  properties: {
    column: { type: "string" },
    expr: ANY,
    op: { type: "string", enum: ["eq", "ne", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "is_null", "is_not_null", "between"] },
    value: { description: "One value; a list for in / not_in / between. Omit with valueFrom." },
    valueFrom: { type: "object", description: "in / not_in only: the values of a column of an EARLIER step (semi-join / anti-join).", properties: { step: { type: "string" }, column: { type: "string" } }, required: ["step", "column"] },
  },
  required: ["op"],
};
const NAMED_EXPR = { type: "object", properties: { name: { type: "string" }, expr: ANY }, required: ["name", "expr"] };
const STEP_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    from: { type: "string", description: "A REAL table (describe_table's rawSpecTable) or an earlier step's name." },
    dateRange: { type: "object", description: "Only on a step that reads a REAL table. The usual window grammar (lastNDays, calendarMonths, start/end …)." },
    joins: {
      type: "array",
      items: {
        type: "object",
        properties: {
          to: { type: "string" },
          on: { type: "array", items: { type: "string" }, description: "Key columns both sides carry, or \"left=right\" when the names differ (\"first_order_id=txn_id\")." },
          type: { type: "string", enum: ["left", "inner"] },
          select: { type: "array", items: { type: "string" } },
          where: { type: "array", items: COND_SCHEMA },
        },
        required: ["to", "on", "select"],
      },
    },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Entity paths the executor joins for you, on a step that reads a REAL table: \"order.is_first_order\", \"sku.product_title\", \"customer.first_order.product_title\". The column is named after the last segment.",
    },
    pairs: {
      type: "object",
      description: "Two items bought together: {group: <basket column>, item: <item column>} over a step unique on (group, item). Rows become (group, item_a, item_b), each pair once; then only COUNT / COUNT_DISTINCT of the group.",
      properties: { group: { type: "string" }, item: { type: "string" } },
      required: ["group", "item"],
    },
    compute: { type: "array", items: NAMED_EXPR },
    where: { type: "array", items: COND_SCHEMA },
    groupBy: { type: "array", items: { type: "string" } },
    measures: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, agg: { type: "string" }, column: { type: "string" }, expr: ANY, where: { type: "array", items: COND_SCHEMA } },
        required: ["name", "agg"],
      },
    },
    having: { type: "array", items: COND_SCHEMA },
    window: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          fn: { type: "string" },
          column: { type: "string" },
          offset: { type: "integer" },
          partitionBy: { type: "array", items: { type: "string" } },
          orderBy: { type: "array", items: { type: "string" }, description: "Column names; '-name' sorts descending." },
        },
        required: ["name", "fn"],
      },
    },
    select: { type: "array", items: NAMED_EXPR },
    keep: { type: "array", items: { type: "string" } },
    orderBy: { type: "array", items: { type: "string" }, description: "Column names; '-name' sorts that column descending." },
    limit: { type: "integer" },
  },
  required: ["name", "from"],
};

/** The agent's run_custom_query parameters (agent-engine.ts AGENT_TOOLS). */
export const CUSTOM_QUERY_TOOL_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "The measure's name — the user's own term when they defined one." },
    definition: { type: "string", description: "The formula in one plain sentence, in the owner's words. The answer states it." },
    steps: { type: "array", items: STEP_SCHEMA, description: `1–${MAX_DERIVED_STEPS} steps, in order; each is a named table the next can read.` },
    output: { type: "string", description: "The step whose rows are the result (default: the last)." },
    purpose: { type: "string", description: "Which contract item this serves (one line)." },
  },
  required: ["name", "definition", "steps"],
};

/**
 * The short tag finalize adds when the answer used a custom formula and does
 * not already say so (founder, 5-Oct-2026, batch-1 a11: the owner saw "…is a
 * custom formula, not a verified metric (…definition…); it has been filed as a
 * proposed metric for review" twice in one answer). The definition and the
 * filing live in the working section ("How this was calculated"), not here.
 */
export function customFormulaDisclosure(results: MetricResult[], answer: string): string | null {
  const used = results.filter((r) => r.status === "ok" && r.call.derived);
  if (!used.length) return null;
  if (/custom formula|verified (?:\w+ )?metric/i.test(answer)) return null;
  return "(custom formula)";
}

// The owner-facing boilerplate a model still writes about a custom formula:
// the filing ("…and has been filed as a proposed metric for review"), the
// "not a verified metric" label, and a whole "Note that this uses a custom
// formula (…definition…)" sentence. Each is removed; the short tag stays.
const FILED_CLAUSE =
  /,?\s*(?:and\s+|which\s+|that\s+|it\s+|this\s+)?(?:has|have|had)\s+(?:also\s+)?been\s+filed\s+(?:as\s+(?:a\s+)?proposed\s+metric(?:s)?|for\s+review)(?:\s+for\s+review)?|,?\s*(?:and\s+)?(?:is|are|was|were)\s+(?:being\s+)?filed\s+(?:as\s+(?:a\s+)?proposed\s+metric(?:s)?|for\s+review)(?:\s+for\s+review)?/gi;
const NOT_VERIFIED = /,?\s*(?:[—–-]\s*)?(?:which is\s+|it is\s+)?(?:rather than|not|isn't|is not)\s+a\s+verified\s+metric\s*([—–-]\s*)?/gi;
const NOTE_SENTENCE = /^(?:\*?note:?\*?|note that|please note(?: that)?|this (?:analysis|answer|figure|ranking|view) (?:uses|is based on|relies on))\b[^.!?]*\bcustom formulas?\b/i;

/**
 * The answer with the custom-formula boilerplate and tag taken out (batch-2:
 * the owner's text carries neither; the working section says it).
 * Unchanged on a turn with no custom formula.
 */
export function stripFormulaBoilerplate(results: MetricResult[], answer: string): { answer: string; removed: string[] } {
  if (!results.some((r) => r.status === "ok" && r.call.derived)) return { answer, removed: [] };
  const removed: string[] = [];
  const paragraphs = answer.split(/\n{2,}/).map((para) =>
    para
      .split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/)
      .map((sentence) => {
        const named = (/"[a-z0-9_]+"(?:, "[a-z0-9_]+")* (?:is|are) (?:a )?custom formulas?/i.test(sentence) && /proposed metric|verified metric/i.test(sentence)) || NOTE_SENTENCE.test(sentence.trim());
        if (named) {
          removed.push(sentence.trim());
          return "";
        }
        const cleaned = sentence.replace(FILED_CLAUSE, "").replace(NOT_VERIFIED, (_m: string, dash?: string) => (dash ? " — " : " ")).replace(/\s{2,}/g, " ").replace(/\s+([,.;])/g, "$1");
        if (cleaned !== sentence) removed.push(sentence.trim());
        return cleaned;
      })
      .filter((x) => x.trim())
      .join(" "),
  );
  // Batch-2 (founder, 5-Oct-2026; a10, a11, a12, f03): no "(custom formula)" in the owner's text
  // at all. The working section ("How this was calculated") says the measure is a custom formula,
  // with its definition and the proposed-metric filing; any tag or phrase the model wrote goes.
  const joined = paragraphs.filter((p) => p.trim()).join("\n\n");
  const out = withoutFormulaTag(joined);
  if (out !== joined) removed.push("the custom-formula tag (the working section shows it)");
  return { answer: out.trim(), removed };
}

/** "net sales (custom formula) by day", "Hourly orders, a custom formula, peak", "… using a custom formula" → the words without it. */
export function withoutFormulaTag(text: string): string {
  return text
    .replace(/\s*\((?:as |using |via )?(?:a |an )?custom formulas?\)/gi, "")
    .replace(/,\s*(?:as\s+)?(?:a|an)\s+custom formulas?\s*,/gi, ",")
    .replace(/,\s*(?:as\s+)?(?:a|an)\s+custom formulas?(?=\s*(?:[.!?;)]|$))/gim, "")
    .replace(/\s*[—–]\s*(?:a|an)\s+custom formulas?\s*[—–]\s*/gi, " ")
    .replace(/\s+(?:calculated |computed |measured |built )?(?:using|via|with|from|by|as) (?:a|an|this|the) (?:ad[- ]hoc )?custom formulas?\b/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.;:])/g, "$1");
}
