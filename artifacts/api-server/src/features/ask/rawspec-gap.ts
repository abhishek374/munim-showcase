/**
 * Ask Munim — the rawSpec gap ledger, PURE half (T5, 27-Sep-2026).
 *
 * A dictionary-miss `rawSpec` (metric-tool.ts) is a formula the planner
 * composed because no named metric fit. metric-tool.ts's header has said
 * since the escape hatch landed that "recurring raw specs are the metrics to
 * promote next" — but the only record was a warn line. This module is the
 * durable, reviewable version: it turns each raw-spec use into a stable key
 * over the FORMULA shape, aggregates uses into a ranked list of gaps, and
 * renders each gap as a DRAFT definition in the shape the `munim-add-metric`
 * skill expects a human to review.
 *
 * Approve-first, deliberately: nothing here registers a metric. The draft is
 * a pre-filled change request; a person approves it, and the skill turns it
 * into a schema.ts entry + registry function + golden. The model never
 * promotes anything on its own (metric_registry.py's header rule stands).
 *
 * No database import in this file — key derivation, aggregation and draft
 * rendering are pure so they are testable without Postgres. The thin DB
 * layer is rawspec-gap-ledger.ts.
 */
import { createHash } from "node:crypto";
import { SEMANTIC_LAYER, rawTableName } from "./semantic-layer/schema.js";
import type { MetricCall } from "./metric-tool.js";
import { derivedShape, derivedSlug, derivedTables } from "./derived-query.js";

export type RawSpec = NonNullable<MetricCall["rawSpec"]>;

/** A full MetricCall, or just the two fields the key reads. */
export type GapCall = MetricCall | Pick<MetricCall, "rawSpec" | "latestOnly" | "derived">;

/** Who ran the call. "workflow" is the LangGraph engine, "agent" the agent loop, "tile" a board-tile refresh. */
export type RawSpecUseSource = "workflow" | "agent" | "tile";

/** The FORMULA shape a key is derived from — no filter values, no dates, no dimension. */
export interface RawSpecShape {
  table: string;
  aggregation: string;
  column: string;
  preAggregate?: {
    groupBy: string[];
    aggregation?: string;
    /** Shape only: which aggregate decides the group filter — never its threshold. */
    having?: { column: string; aggregation: string; op: string };
    /** Shape only: which aggregate ranks the groups — never `k`. */
    topK?: { column: string; aggregation: string; direction: "asc" | "desc" };
  };
  divideBy?: { column: string; aggregation: string };
  latestOnly?: boolean;
  /**
   * A custom formula (derived-query.ts): its name and definition as asked,
   * the hash of its shape (values, windows and limits dropped) and the shape
   * itself for the reviewer. `aggregation` is "DERIVED", `column` the slug.
   */
  derived?: { name: string; definition: string; hash: string; shape: unknown };
}

/** One ledger row — what recordRawSpecUse writes. */
export interface RawSpecUseRow {
  key: string;
  table: string;
  aggregation: string;
  column: string;
  spec: RawSpecShape;
  questionHash: string | null;
  questionHead: string | null;
  userId: string | null;
  source: RawSpecUseSource;
  at: Date;
}

export const QUESTION_HEAD_MAX = 200;

/**
 * The real Parquet table a rawSpec addresses. The planner may name a semantic
 * table ("orders") or the file itself ("sales_sku_day"); the key is on the
 * REAL table so both spellings of the same formula land on one gap. Mirrors
 * metric-tool.ts's resolveRawSpecTable (not exported; kept private there).
 */
export function realTableOf(table: string): string {
  const t = SEMANTIC_LAYER.tables[table];
  if (!t?.realSource) return table;
  return rawTableName(t.realSource) ?? table;
}

/**
 * The formula shape of a call's rawSpec: real table, aggregation, column,
 * the preAggregate SHAPE (groupBy columns, sorted; which aggregate a
 * having/topK decides on — never the threshold or k), divideBy, latestOnly.
 * Filters, dateRange, dimension and topKByChange are dropped: they vary per
 * question, and two questions that differ only in "which store" or "which
 * week" are the SAME missing metric.
 */
export function shapeOf(call: GapCall): RawSpecShape | null {
  const d = "derived" in call ? call.derived : undefined;
  if (d && typeof d.name === "string") {
    const shape = derivedShape(d.query);
    return {
      table: realTableOf(derivedTables(d.query)[0] ?? "derived"),
      aggregation: "DERIVED",
      column: derivedSlug(d.name),
      derived: {
        name: d.name,
        definition: String(d.definition ?? ""),
        hash: createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 12),
        shape,
      },
    };
  }
  const raw = call.rawSpec;
  if (!raw) return null;
  const shape: RawSpecShape = {
    table: realTableOf(raw.table),
    aggregation: String(raw.aggregation ?? "").toUpperCase(),
    column: raw.column,
  };
  if (raw.preAggregate) {
    const pre = raw.preAggregate;
    shape.preAggregate = { groupBy: [...(pre.groupBy ?? [])].sort() };
    if (pre.aggregation) shape.preAggregate.aggregation = String(pre.aggregation).toUpperCase();
    if (pre.having) {
      shape.preAggregate.having = { column: pre.having.column, aggregation: String(pre.having.aggregation).toUpperCase(), op: pre.having.op };
    }
    if (pre.topK) {
      shape.preAggregate.topK = { column: pre.topK.column, aggregation: String(pre.topK.aggregation).toUpperCase(), direction: pre.topK.direction };
    }
  }
  if (raw.divideBy) shape.divideBy = { column: raw.divideBy.column, aggregation: String(raw.divideBy.aggregation).toUpperCase() };
  if (raw.latestOnly || call.latestOnly) shape.latestOnly = true;
  return shape;
}

/**
 * The stable key of a call's formula shape — readable on purpose (a person
 * scanning the table should see the formula, not a hash):
 *   sales_sku_day|SUM(discount_inr)|pre[store_id]:AVG|div:SUM(net_sales_inr)|latest
 * Same shape with different filters / dateRange / dimension → same key.
 * Different divideBy, groupBy, having/topK shape or aggregation → different key.
 * Null for a call without a rawSpec (a named metric is not a gap).
 */
export function gapKeyOf(call: GapCall): string | null {
  const s = shapeOf(call);
  if (!s) return null;
  // A custom formula: the same shape asked about another month or category
  // is the same proposed metric.
  if (s.derived) return `derived|${s.column}|${s.derived.hash}`;
  const parts = [s.table, `${s.aggregation}(${s.column})`];
  if (s.preAggregate) {
    const p = s.preAggregate;
    let pre = `pre[${p.groupBy.join(",")}]`;
    if (p.aggregation) pre += `:${p.aggregation}`;
    if (p.having) pre += `:having(${p.having.aggregation}(${p.having.column})${p.having.op})`;
    if (p.topK) pre += `:top(${p.topK.direction} ${p.topK.aggregation}(${p.topK.column}))`;
    parts.push(pre);
  }
  if (s.divideBy) parts.push(`div:${s.divideBy.aggregation}(${s.divideBy.column})`);
  if (s.latestOnly) parts.push("latest");
  return parts.join("|");
}

/** sha256 of the trimmed, case-folded question — distinct-question counting without storing the question. */
export function questionHashOf(question: string | undefined | null): string | null {
  const q = (question ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!q) return null;
  return createHash("sha256").update(q).digest("hex").slice(0, 32);
}

export interface RawSpecUseInput {
  call: GapCall;
  question?: string | null;
  userId?: string | null;
  source?: RawSpecUseSource;
  at?: Date;
}

/** The row a use becomes, or null when the call carries no rawSpec. */
export function rowForUse(input: RawSpecUseInput): RawSpecUseRow | null {
  const spec = shapeOf(input.call);
  const key = gapKeyOf(input.call);
  if (!spec || !key) return null;
  const head = (input.question ?? "").trim().replace(/\s+/g, " ").slice(0, QUESTION_HEAD_MAX);
  return {
    key,
    table: spec.table,
    aggregation: spec.aggregation,
    column: spec.column,
    spec,
    questionHash: questionHashOf(input.question),
    questionHead: head || null,
    userId: input.userId ?? null,
    source: input.source ?? "workflow",
    at: input.at ?? new Date(),
  };
}

export type RawSpecUseWriter = (row: RawSpecUseRow) => Promise<void>;

/**
 * Build a fire-and-forget recorder over any writer. The returned function
 * never throws and never rejects: a ledger write must not delay or fail an
 * answer. `onError` receives the failure (the DB layer logs it).
 */
export function makeRecordRawSpecUse(
  writer: RawSpecUseWriter,
  onError: (err: unknown, row: RawSpecUseRow) => void = () => undefined,
): (input: RawSpecUseInput) => Promise<void> {
  return async (input) => {
    let row: RawSpecUseRow | null = null;
    try {
      row = rowForUse(input);
      if (!row) return;
      await writer(row);
    } catch (err) {
      try {
        if (row) onError(err, row);
      } catch {
        // the error hook itself failing must not surface either
      }
    }
  };
}

// ── Aggregation ───────────────────────────────────────────────────────────────

export interface GapAggregate {
  key: string;
  table: string;
  aggregation: string;
  column: string;
  spec: RawSpecShape;
  /** Distinct questions (by hash; rows with no question count as one anonymous question). */
  questions: number;
  /** Distinct known users. */
  users: number;
  /** Raw-spec executions. */
  uses: number;
  firstSeen: Date;
  lastSeen: Date;
  /** The most recent stored question head, if any. */
  exampleQuestion: string | null;
}

export interface AggregateOptions {
  /** Keep gaps asked in at least this many distinct questions. Default 2. */
  minQuestions?: number;
  /** Keep the top N. Default 20. */
  limit?: number;
}

/**
 * Group rows by key, count distinct questions and users, and rank: distinct
 * questions desc, then distinct users desc, then most recently seen. Pure.
 */
export function aggregateRawSpecUses(rows: readonly RawSpecUseRow[], opts: AggregateOptions = {}): GapAggregate[] {
  const minQuestions = Math.max(1, Math.floor(opts.minQuestions ?? 2));
  const limit = Math.max(1, Math.floor(opts.limit ?? 20));
  const byKey = new Map<string, { agg: GapAggregate; q: Set<string>; u: Set<string>; exampleAt: number; anonymous: boolean }>();
  for (const r of rows) {
    const at = r.at instanceof Date ? r.at : new Date(r.at);
    let g = byKey.get(r.key);
    if (!g) {
      g = {
        agg: {
          key: r.key,
          table: r.table,
          aggregation: r.aggregation,
          column: r.column,
          spec: r.spec,
          questions: 0,
          users: 0,
          uses: 0,
          firstSeen: at,
          lastSeen: at,
          exampleQuestion: null,
        },
        q: new Set(),
        u: new Set(),
        exampleAt: -Infinity,
        anonymous: false,
      };
      byKey.set(r.key, g);
    }
    g.agg.uses += 1;
    if (r.questionHash) g.q.add(r.questionHash);
    else g.anonymous = true;
    if (r.userId) g.u.add(r.userId);
    if (at < g.agg.firstSeen) g.agg.firstSeen = at;
    if (at > g.agg.lastSeen) g.agg.lastSeen = at;
    if (r.questionHead && at.getTime() >= g.exampleAt) {
      g.exampleAt = at.getTime();
      g.agg.exampleQuestion = r.questionHead;
    }
  }
  const out: GapAggregate[] = [];
  for (const g of byKey.values()) {
    g.agg.questions = g.q.size + (g.anonymous ? 1 : 0);
    g.agg.users = g.u.size;
    if (g.agg.questions >= minQuestions) out.push(g.agg);
  }
  out.sort(
    (a, b) =>
      b.questions - a.questions ||
      b.users - a.users ||
      b.lastSeen.getTime() - a.lastSeen.getTime() ||
      a.key.localeCompare(b.key),
  );
  return out.slice(0, limit);
}

// ── Draft rendering (the munim-add-metric shape) ──────────────────────────────

export interface DraftMetric {
  /** Suggested `name` for schema.ts — snake_case from table + aggregation + column. */
  name: string;
  /** Suggested `displayName` — "Total Discount (INR)". */
  displayName: string;
  /** The formula in words — what a reviewer reads before approving. */
  formulaDescription: string;
  /** "INR" | "%" | "count" | "days" | "ms" | "ratio" — a guess from the column name, for the reviewer to confirm. */
  unit: string;
  /** Which MetricSpec kind the skill's Step 0 would pick. */
  kind: "simple" | "ratio" | "registry";
  /** The executable shape, as the planner ran it (no filter values). */
  spec: RawSpecShape;
}

const INR_RE = /(^|_)(inr|amount|revenue|sales|price|cost|value|discount|gmv|spend|mrp|margin_inr)(_|$)/i;
const PCT_RE = /(^|_)(pct|percent|percentage|rate|share)(_|$)/i;
const DAYS_RE = /(^|_)(days|age)(_|$)/i;
const MS_RE = /(^|_)ms$/i;

/** Unit from the column name: INR-looking → INR, *_pct / rate → %, days/age → days, *_ms → ms, else count. */
export function guessUnit(column: string, shape?: Pick<RawSpecShape, "divideBy" | "aggregation">): string {
  if (shape?.divideBy) {
    // A ratio of two like-unit columns is unitless; a share of a total reads as %.
    return PCT_RE.test(column) ? "%" : "ratio";
  }
  if (shape?.aggregation === "COUNT" || shape?.aggregation === "COUNT_DISTINCT") return "count";
  if (PCT_RE.test(column)) return "%";
  if (INR_RE.test(column)) return "INR";
  if (MS_RE.test(column)) return "ms";
  if (DAYS_RE.test(column)) return "days";
  return "count";
}

const AGG_PREFIX: Record<string, string> = {
  SUM: "total",
  AVG: "avg",
  MEDIAN: "median",
  MAX: "max",
  MIN: "min",
  COUNT: "count",
  COUNT_DISTINCT: "distinct",
};

function aggWord(agg: string): string {
  const m = /^P(\d+)$/i.exec(agg);
  if (m) return `p${m[1]}`;
  return AGG_PREFIX[agg] ?? agg.toLowerCase();
}

function snake(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

const JOINERS = new Set(["per", "of", "by", "on", "in", "to", "and", "vs", "the", "a"]);

/** Title case for a reader: "avg_discount_per_bill" → "Avg Discount per Bill". */
function titleWords(s: string): string {
  return s
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w, i) => {
      const lw = w.toLowerCase();
      if (lw === "inr" || lw === "pct") return "";
      if (i > 0 && JOINERS.has(lw)) return lw;
      return lw.charAt(0).toUpperCase() + lw.slice(1);
    })
    .filter(Boolean)
    .join(" ");
}

/** "Bills" → "Bill", "Categories" → "Category"; leaves "Sales"-style mass nouns alone. */
function singular(word: string): string {
  if (/ies$/i.test(word)) return word.slice(0, -3) + "y";
  if (/(ss|us|sales)$/i.test(word)) return word;
  return word.replace(/s$/i, "");
}

/** The unit as the dictionary's labels write it: "(₹)", "(%)", nothing for a count or a plain ratio. */
function unitTag(unit: string): string {
  if (unit === "INR") return " (₹)";
  if (unit === "%") return " (%)";
  if (unit === "count" || unit === "ratio") return "";
  return ` (${unit})`;
}

/**
 * The name a reader sees first (5-Oct: "Units Per Bills (ratio)" read like
 * code). A ratio reads "Avg Units per Bill", a custom formula keeps its own
 * name with small words lower-case, money is "₹" as across the dictionary.
 */
export function displayNameFor(shape: RawSpecShape, name: string, unit: string): string {
  if (shape.derived) return titleWords(shape.derived.name || shape.column);
  if (shape.divideBy) {
    const money = INR_RE.test(shape.column) && !INR_RE.test(shape.divideBy.column) ? " (₹)" : unitTag(unit);
    return `Avg ${titleWords(shape.column)} per ${singular(titleWords(shape.divideBy.column))}${money}`;
  }
  return `${titleWords(name)}${unitTag(unit)}`;
}

/** Suggested schema.ts name: total_discount_inr, avg_per_store_total_net_sales_inr, discount_inr_per_net_sales_inr. */
export function suggestName(shape: RawSpecShape): string {
  const base = `${aggWord(shape.aggregation)}_${shape.column}`;
  let name = base;
  const pre = shape.preAggregate;
  if (pre?.aggregation) {
    // Two-stage average: outer(inner per group) — "avg_per_store_total_net_sales_inr".
    name = `${aggWord(shape.aggregation)}_per_${pre.groupBy.map((g) => g.replace(/_id$/, "")).join("_")}_${aggWord(pre.aggregation)}_${shape.column}`;
  } else if (pre?.topK) {
    name = `${base}_top_${pre.groupBy.map((g) => g.replace(/_id$/, "")).join("_")}_by_${pre.topK.column}`;
  } else if (pre?.having) {
    name = `${base}_where_${pre.groupBy.map((g) => g.replace(/_id$/, "")).join("_")}_${pre.having.column}_${pre.having.op}`;
  }
  if (shape.divideBy) name = `${shape.column}_per_${shape.divideBy.column}`;
  if (shape.latestOnly) name = `${name}_latest`;
  return snake(name);
}

/** The formula in words, in the register the dictionary's formulaDescription uses. */
export function describeShape(shape: RawSpecShape): string {
  const measured = `${shape.aggregation}(${shape.column}) on ${shape.table}`;
  const pre = shape.preAggregate;
  let text = measured;
  if (pre?.having) {
    text = `${measured}, over the ${pre.groupBy.join("+")} groups whose ${pre.having.aggregation}(${pre.having.column}) is ${opWord(pre.having.op)} a threshold`;
  } else if (pre?.topK) {
    const side = pre.topK.direction === "asc" ? "lowest" : "highest";
    text = `${measured}, over the K ${pre.groupBy.join("+")} groups with the ${side} ${pre.topK.aggregation}(${pre.topK.column})`;
  } else if (pre?.aggregation) {
    text = `${pre.aggregation}(${shape.column}) per ${pre.groupBy.join("+")} on ${shape.table}, then ${shape.aggregation} across the ${pre.groupBy.join("+")} groups`;
  }
  if (shape.divideBy) text += `, divided by ${shape.divideBy.aggregation}(${shape.divideBy.column}) over the same rows (null when the denominator is 0)`;
  if (shape.latestOnly) text += ", latest snapshot day only";
  return text;
}

function opWord(op: string): string {
  switch (op) {
    case "gt":
      return "above";
    case "gte":
      return "at or above";
    case "lt":
      return "below";
    case "lte":
      return "at or below";
    case "eq":
      return "equal to";
    case "neq":
      return "other than";
    default:
      return op;
  }
}

/** The draft definition a reviewer sees — never registered by code. */
export function draftMetricFor(shape: RawSpecShape): DraftMetric {
  if (shape.derived) {
    // A custom formula is drafted as a registry metric: its steps are the
    // spec a person turns into a reviewed Python function (munim-add-metric).
    return {
      name: shape.column,
      displayName: displayNameFor(shape, shape.column, guessUnit(shape.column)),
      formulaDescription: `${shape.derived.definition} — custom formula composed in Ask over ${shape.table} (a derived query; its steps are in spec.derived.shape)`,
      unit: guessUnit(shape.column),
      kind: "registry",
      spec: shape,
    };
  }
  const unit = guessUnit(shape.column, shape);
  const name = suggestName(shape);
  const kind: DraftMetric["kind"] = shape.divideBy
    ? "ratio"
    : shape.preAggregate?.having || shape.preAggregate?.topK
      ? "registry"
      : "simple";
  return {
    name,
    displayName: displayNameFor(shape, name, unit),
    formulaDescription: describeShape(shape),
    unit,
    kind,
    spec: shape,
  };
}

// ── The suggestion, as the API returns it ─────────────────────────────────────

export interface SuggestedMetric {
  key: string;
  table: string;
  aggregation: string;
  column: string;
  questions: number;
  users: number;
  uses: number;
  firstSeen: string;
  lastSeen: string;
  exampleQuestion: string | null;
  draft: DraftMetric;
  /** An open metric request already cites this key. */
  alreadyRequested: boolean;
}

/** Aggregates → suggestions, flagging the keys an open request already covers. Pure. */
export function suggestionsFrom(aggregates: readonly GapAggregate[], requestedKeys: ReadonlySet<string> = new Set()): SuggestedMetric[] {
  return aggregates.map((a) => ({
    key: a.key,
    table: a.table,
    aggregation: a.aggregation,
    column: a.column,
    questions: a.questions,
    users: a.users,
    uses: a.uses,
    firstSeen: a.firstSeen.toISOString(),
    lastSeen: a.lastSeen.toISOString(),
    exampleQuestion: a.exampleQuestion,
    draft: draftMetricFor(a.spec),
    alreadyRequested: requestedKeys.has(a.key),
  }));
}
