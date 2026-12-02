/**
 * Workflow value discovery (16-Sep-2026, ASK_VALUE_DISCOVERY).
 *
 * The gap (verified in code 16-Sep): the workflow planner is one structured
 * Gemini call with no tools, and its only value knowledge is
 * column-values.generated.ts — string columns under 100 distinct values. A
 * HIGH-cardinality column (dim_sku.sku_name, ~120 current rows, 7 names
 * shared by 2-3 different current sku_ids) has no such list at all, and even
 * a LOW-cardinality column's runtime correction (checkFilterValues /
 * matchColumnValue, at EXECUTION time inside metric-tool.ts) is
 * accent/substring only — "Koramangla" never substring-matches
 * "Koramangala". This module is graph.ts's `plan` node's code-only bridge,
 * the same shape as workflow-profile-table.ts: detect the gap on the
 * PlannerResult itself (findValueGaps), look each one up against the data
 * service's fuzzy value_search.py (ONE call per distinct gap, capped and
 * short-timeout'd), and decide IN CODE — never another LLM call — what to do
 * with the ranking:
 *
 *   - exactly one candidate confidently above ASK_VALUE_DISCOVERY_CONFIDENCE
 *     → substituted straight into the plan's metric call. When the search
 *     result carries an entity id (sku_name → sku_id, the SCD2/duplicate-name
 *     case the gap description calls out by name), the filter is rewritten
 *     to filter on the ID column instead of the name — sidesteps the
 *     duplicate-name hazard entirely for this call, not just this value.
 *   - several candidates confidently above the bar (a partial name matching
 *     several SKUs, an EXACT name shared by several current SKUs — dim_sku's
 *     own duplicates) → ambiguous. Never guessed: every metric call carrying
 *     that filter is dropped from the plan (nothing computes a figure for an
 *     unconfirmed entity) and a clarifying question naming each candidate is
 *     appended to `PlannerResult.valueDiscoveryNotes`, which
 *     `planner.ts plannerContextBlock` folds into the PLANNER block the
 *     answer call already reads — the EXISTING answer path, no new UI, no
 *     extra LLM call.
 *   - no candidate, or the lookup itself fails or times out → the call is
 *     left exactly as the planner wrote it. Today's execution-time checks
 *     (dimension-resolver.ts, checkFilterValues) still run as a safety net,
 *     unchanged. A discovery failure must never break an answer.
 *
 * This module never executes a metric call and never calls the LLM — it only
 * reads a PlannerResult and returns a new one plus trace rows, the same
 * "code decides, LLM narrates" split every other part of Ask keeps.
 *
 * Two fixes from the 16-Sep discovery-5 eval (eval/ask-munim/runs/2026-09-16-discovery-5):
 *
 *   - A string `contains` filter (the shape a partial-name question like
 *     "Belly Pot Candle" naturally produces) used to be skipped entirely —
 *     the bank's one genuine ambiguity case (3 SKUs tied) was silently
 *     summed instead of surfaced. `contains` is now scanned too: `known`
 *     values (when the column is low-cardinality) settle it locally when
 *     they show exactly one substring match; otherwise it goes through the
 *     SAME search + confidence-bucketing as `eq` — one candidate substitutes
 *     an exact `eq` on that value (rewriting `op`, not just `value`),
 *     several confident candidates hit the existing ambiguous/ask-the-user
 *     path, none/failed leaves the `contains` filter exactly as written.
 *   - `findValueGaps` used to build the (realTable, column) pair from the
 *     semantic table's OWN realSource / the rawSpec's table name without
 *     checking the column is actually stored there — `sales_line.category`
 *     and `fact_web_event_item.utm_source` both 400'd from the data service
 *     because those columns only exist on a JOINED table (products/dim_sku,
 *     fact_web_event respectively). `resolveRealTable` now checks the column
 *     is a real `type: "string"` column of the call's own table first, and
 *     otherwise tries exactly the ONE-join redirect schema.ts's
 *     `findJoinPath` already offers (its own doc names "category" as the
 *     canonical case) — landing the lookup on the table that actually has
 *     the column, instead of 400ing on the one that doesn't. A column with
 *     no real backing anywhere reachable (a virtual dimension, a join more
 *     than one hop away) is skipped before any network call, so a 400 from
 *     a column that simply doesn't belong to the table should no longer
 *     happen for a normal plan.
 */
import { SEMANTIC_LAYER, rawTableName, findJoinPath, VALUELESS_FILTER_OPS, type FilterSpec } from "./semantic-layer/schema.js";
import type { PlannerResult } from "./planner.js";
import { describeDateRange, dropCallsKeepingSteps, inrHint, MAX_CALLS_VALUE_DISCOVERY, type MetricCall, type MetricResult } from "./metric-tool.js";
import type { CallTraceEntry } from "./call-trace.js";
import { filterValuesFor } from "./column-values.js";
import { searchValues, describeCandidates, type ValueSearchCandidate, type ValueSearchResult, type DescribeCandidate } from "./value-search-tool.js";
import { aliasesFor, storedAliases } from "./value-aliases.js";
import { ASK_VALUE_DISCOVERY_CONFIDENCE, ASK_VALUE_DISCOVERY_BORDERLINE_MARGIN } from "./config.js";
import { rangeText } from "./window-line.js";

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ── Human-readable candidate wording (17-Sep-2026, ask-value-discovery-wording) ──
//
// The ambiguous case's clarifying question used to name candidates by
// value+id alone — useless when the values are IDENTICAL (disc-02: all 3
// Belly Pot Candle SKUs share the exact sku_name "Belly Pot Candle - Pink").
// For an sku_id-keyed ambiguity, fetchSkuDescriptions below asks the data
// service for each candidate's distinguishing attributes and phrases them
// the way a store owner would recognise a product — "the soy candle
// (₹669)", never "sku-candles-01". Every other ambiguous column keeps
// today's value+id phrasing, but only appends the id when the values
// THEMSELVES don't already tell the candidates apart (genericOptionList).

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six"];
const wordNumber = (n: number): string => NUMBER_WORDS[n] ?? String(n);

/** "wax-melt-set" -> "wax melt set" — the only transform a subcategory value needs to read as English. */
const humanize = (s: string): string => s.replace(/-/g, " ");

/** ₹1,089 — Indian digit grouping, the same toLocaleString("en-IN") pattern metric-tool.ts/working-detail.ts already use. Formatting only — the rupee figure itself is exactly what the data service returned. */
const formatINR = (n: number): string => `₹${Math.round(n).toLocaleString("en-IN")}`;

/**
 * One store-owner-readable phrase per candidate id, in the SAME order as
 * `candidateIds` — "the soy candle (₹669)", "the Hello Kitty wax melt set
 * (₹1,089)", "the votive trio (₹259, discontinued)" for the disc-02 case.
 * Only `character_ip` and `list_price` are gated on actually DIFFERING
 * across the candidates (the task's own rule); `subcategory` is always
 * shown — it is structurally what tells same-named SKUs apart — and
 * "discontinued" is always shown as a flag when true, never gated on
 * whether a sibling is also discontinued. Returns null (never a partial or
 * guessed phrase) when a candidate id is missing from `rows` or has no
 * subcategory — the caller falls back to plain value+id in that case.
 */
function describeSkuCandidates(candidateIds: string[], rows: DescribeCandidate[]): string[] | null {
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (candidateIds.some((id) => !byId.has(id))) return null;
  const picked = candidateIds.map((id) => byId.get(id)!);
  if (picked.some((p) => typeof p.subcategory !== "string" || !p.subcategory)) return null;
  const ipDiffers = new Set(picked.map((p) => p.character_ip ?? null)).size > 1;
  const priceDiffers = new Set(picked.map((p) => p.list_price ?? null)).size > 1;
  return picked.map((p) => {
    const sub = humanize(p.subcategory as string);
    const ip = ipDiffers && typeof p.character_ip === "string" ? p.character_ip : null;
    const noun = ip ? `${ip} ${sub}` : sub;
    const paren: string[] = [];
    if (priceDiffers && typeof p.list_price === "number") paren.push(formatINR(p.list_price));
    if (p.discontinued_date) paren.push("discontinued");
    return `the ${noun}${paren.length ? ` (${paren.join(", ")})` : ""}`;
  });
}

/** Today's value+id phrasing — the fallback for every non-SKU ambiguous column, and for an SKU one when the attribute fetch fails, times out, or comes back incomplete. Drops the id suffix when the candidates' own VALUES already differ from each other (nothing to disambiguate). */
function genericOptionList(shown: ValueSearchCandidate[], idColumn: string | null): string {
  const valuesAlreadyDistinct = new Set(shown.map((c) => c.value)).size === shown.length;
  return shown.map((c) => (idColumn && !valuesAlreadyDistinct ? `"${c.value}" (${idColumn}=${c.id})` : `"${c.value}"`)).join(", ");
}

const normWord = (s: string): string => s.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/**
 * The USER'S own words for the ambiguous phrase (17-Sep review fix) — NOT
 * `filterValue`, which is whatever the PLANNER chose to filter on and can
 * be a shorter fragment of what the user actually typed (live case:
 * question "...the Belly Pot Candle have we sold..." planned as a
 * `contains` filter on just "Belly Pot"). Finds where `filterValue` starts
 * in `question` (case-insensitive, whole words, ignoring surrounding
 * punctuation) and extends forward one word at a time while the question
 * keeps agreeing with the SAME position in one of the real
 * `candidateValues` the search actually matched — "Belly Pot Candle" from a
 * question that continues "...have we sold" and a real candidate value
 * "Belly Pot Candle - Pink", stopping at "have" (the candidate's next token
 * is "-", which does not match). Falls back to `filterValue` itself when
 * the question doesn't contain it at all (e.g. a paraphrased follow-up).
 */
function userPhraseFor(question: string, filterValue: string, candidateValues: string[]): string {
  const qWords = question.split(/\s+/).filter(Boolean);
  const fWords = filterValue.trim().split(/\s+/).filter(Boolean);
  if (!fWords.length) return filterValue;
  const candidateWordLists = candidateValues.map((v) => v.split(/\s+/).filter(Boolean).map(normWord));
  for (let start = 0; start <= qWords.length - fWords.length; start++) {
    if (!fWords.every((w, i) => normWord(qWords[start + i]!) === normWord(w))) continue;
    let end = start + fWords.length;
    extend: while (end < qWords.length) {
      const nextWord = normWord(qWords[end]!);
      for (const cWords of candidateWordLists) {
        if (cWords[end - start] === nextWord) {
          end++;
          continue extend;
        }
      }
      break;
    }
    return qWords
      .slice(start, end)
      .join(" ")
      .replace(/[.,!?;:]+$/, "");
  }
  return filterValue;
}

// ── Answer-first (17-Sep-2026, ask-value-discovery-answer-first) ─────────────
//
// Abhishek's product rule: never just ask without giving numbers unless
// nothing is genuinely computable. (1) exact match — substitute, answer,
// no disclosure (unchanged). (2) one APPROXIMATE match (confident but not
// exact) — substitute AND answer, plus a plain-words line saying what was
// matched and why; only a BORDERLINE score (close to the confidence floor)
// still asks instead. (3) SEVERAL matches on an sku_id-keyed column — never
// drop the call: run the metric for EACH candidate (capped) AND once
// combined, then answer with a real per-candidate table + total (numbers
// from the executor, never LLM arithmetic) and one closing line inviting a
// correction. (4) nothing computable — today's honest gap, unchanged.

/** How many ambiguous SKU candidates get their own metric call — "a sensible number", above which only the top-scored ones run (plus their own combined total) and the answer says so. */
const AMBIGUOUS_SKU_CAP = 5;

/** How many candidates one value search returns (the data service clamps to its own K_MAX). */
const SEARCH_K = 8;

// ── A phrase that names a SET (batch-4 s1, founder, 5-Oct-2026) ─────────────
//
// "How many DIY block sets did we sell this week vs last week?" — the search
// for "DIY Block" returned its 8 best-scoring SKU names (the shortest names
// score highest), the answer-first path ran the top 5 and called 1 unit vs 6
// "DIY block sets"; every one of the 98 SKUs named "DIY Block Set …" sold 681
// vs 716. When EVERY confident match contains the phrase, and there are more
// of them than the per-candidate path shows (or the search may have stopped
// short), the phrase names a set: the call keeps its shape with the filter
// as a `contains` on the name — the executor totals every matching item, not
// a top-k by score — and one more call breaks the total down by the item's
// label column (SKUs that share a product title are one row). The answer says
// what was included, from the executed rows (buildSetDisclosure).

/** The label a set is broken down by: the column that merges the name column's items sharing a label (SKU variants → their product). */
const SET_LABEL_COLUMN: Record<string, string> = { sku_name: "product_title" };

/** A time dimension: a breakdown by it is already per period. */
const SET_TIME_DIM = /(^|_)(date|day|week|week_7d|week_ending|month|period|year|hour)$/i;

const foldText = (v: string): string => v.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** True when the matches are a set the phrase names: every confident value contains it, the values differ, and there are more than the per-candidate path shows (or the search may have stopped short). */
export function namesASet(phrase: string, confident: ValueSearchCandidate[], r: Pick<ValueSearchResult, "candidates" | "truncated">): boolean {
  const q = foldText(phrase);
  if (q.length < 3 || confident.length < 2) return false;
  if (!confident.every((c) => foldText(String(c.value)).includes(q))) return false;
  if (new Set(confident.map((c) => foldText(String(c.value)))).size < 2) return false;
  return confident.length > AMBIGUOUS_SKU_CAP || r.candidates.length >= SEARCH_K || !!r.truncated;
}

/** A short, plain-words noun for a filter column, for the approximate-match disclosure sentence — "store name", "product name", never the raw column identifier. Falls back to a humanized column name for anything not in the curated list. */
const COLUMN_NOUNS: Record<string, string> = {
  store_name: "store name", sku_name: "product name", category: "category", customer_id: "customer",
  utm_source: "UTM source", first_order_utm_source: "first-order UTM source",
};
const friendlyColumnNoun = (column: string): string => COLUMN_NOUNS[column] ?? humanize(column);

/** JSON with object keys sorted and undefined fields dropped — two calls built from differently-ordered planner objects still get one key. */
function stableKey(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === "object") {
      return Object.fromEntries(
        Object.entries(x as Record<string, unknown>)
          .filter(([, y]) => y !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, y]) => [k, norm(y)]),
      );
    }
    return x;
  };
  return JSON.stringify(norm(v));
}

/** "store id, sales channel" — a dimension list in words, for a breakdown label or disclosure. */
const dimensionPhrase = (dims: string[]): string => dims.map((d) => humanize(d.replace(/_/g, "-"))).join(", ");

/** A short, human section header for one metric's block in the multi-metric disclosure — the semantic layer's own registered displayName when this is a dictionary metric ("Units Sold"), else a humanized fallback from the rawSpec shape. */
function metricLabelFor(call: MetricCall): string {
  if (call.metric) {
    const def = SEMANTIC_LAYER.tables[call.table]?.metrics.find((m) => m.name === call.metric);
    if (def?.displayName) return def.displayName;
    return humanize(call.metric.replace(/_/g, "-"));
  }
  if (call.rawSpec) return humanize(`${call.rawSpec.aggregation} ${call.rawSpec.column}`.replace(/_/g, "-"));
  return "Figure";
}

/**
 * Clone `call` (same shallow-then-filters-deep shape `applyValueDiscovery`
 * already uses) with ONE filter — the gap's own — rewritten to an exact
 * match: `eq` on a single value/id, or `in` on several (the combined-total
 * call). Also drops `dimension` (and the dimension-only features riding on
 * it, topKByChange/includeZeros): each of these calls is already narrowed
 * to ONE specific entity (or, for the combined call, the shown set via
 * `in`) — a leftover `dimension: ["sku_id"]` from the ORIGINAL ambiguous
 * call would make the executor return a `series` instead of a plain scalar
 * `.value`, which formatGatheredValue (reading `.value`) would then honestly
 * — but wrongly — report as "not available" (caught live, 17-Sep: every
 * disc-02 row read "not available" despite every run_metric call succeeding,
 * because the planner's own call was dimensioned by sku_id). Never mutates
 * `call`.
 */
function cloneCallWithFilter(call: MetricCall, g: ValueGap, idColumn: string | null, value: string | number | (string | number)[]): MetricCall {
  const clone: MetricCall = {
    ...call,
    filters: call.filters ? [...call.filters] : call.filters,
    rawSpec: call.rawSpec ? { ...call.rawSpec, filters: call.rawSpec.filters ? [...call.rawSpec.filters] : call.rawSpec.filters } : call.rawSpec,
    dimension: undefined,
    topKByChange: undefined,
    includeZeros: undefined,
    populationFilters: undefined,
  };
  const filters = g.onRawSpec ? clone.rawSpec!.filters : clone.filters;
  const f = filters![g.filterIndex]!;
  filters![g.filterIndex] = { ...f, column: idColumn ?? f.column, value, op: Array.isArray(value) ? "in" : "eq" };
  return clone;
}

/**
 * The planner's breakdown dimensions worth keeping over the combined
 * candidates — everything except the product's own name/id columns (a
 * by-SKU breakdown of the candidates would only repeat the per-product rows).
 */
function breakdownDimensions(call: MetricCall, g: ValueGap, idColumn: string | null): string[] {
  const productColumns = new Set([g.column, idColumn ?? g.column, "sku_id", "sku_name"]);
  return (call.dimension ?? []).filter((d) => !productColumns.has(d));
}

/**
 * The combined `in` call with the planner's own breakdown restored
 * (17-Sep, ask-value-discovery-breakdown) — "net sales by store" over every
 * shown candidate together, with the dimension-only features that ride on
 * the dimension (topKByChange, includeZeros, populationFilters) kept too.
 */
function breakdownCallFor(call: MetricCall, g: ValueGap, idColumn: string | null, ids: (string | number)[]): MetricCall {
  return {
    ...cloneCallWithFilter(call, g, idColumn, ids),
    dimension: breakdownDimensions(call, g, idColumn),
    topKByChange: call.topKByChange,
    includeZeros: call.includeZeros,
    populationFilters: call.populationFilters,
  };
}

/**
 * A gathered metric's value in plain words — Indian grouping, the same
 * inrHint() metric-tool.ts's own GATHERED REAL DATA block uses so a rupee
 * figure reads with a ₹ hint and a plain count doesn't.
 *
 * "not available" is decided from the executor's STATUS, never from the
 * value alone (17-Sep review fix — live bug: a discontinued SKU with zero
 * matching rows this month read "not available" even though its call
 * SUCCEEDED). `status: "ok"` with `value: null` is a real, executed query
 * that matched nothing — SQL's `SUM()`/`COUNT()` over zero rows, which
 * every metric this table can carry (a per-candidate SKU units/sales call)
 * is additive — so it reads 0, the honest answer, never a guessed number
 * and never "not available" for a query that actually ran. "not available"
 * is reserved for a call that genuinely could not be computed or errored
 * (`status !== "ok"`) — a real gap, not a zero.
 */
function formatGatheredValue(r: MetricResult): string {
  if (r.status !== "ok") return "not available";
  const v = r.value ?? 0;
  return `${Math.round(v).toLocaleString("en-IN")}${inrHint(r.label, v)}`;
}

/**
 * What sets one row-set apart from its same-label siblings: its period
 * (the resolved dates when the data service echoed them) when the windows
 * differ, else its other filters ("store id = s2"). The product filter itself
 * is never part of it — every row-set shares that.
 */
function groupQualifier(rows: MetricResult[], siblings: MetricResult[][]): string {
  const sample = (rs: MetricResult[]): MetricResult => rs.find((r) => r.call.valueDiscoveryCandidate!.kind === "combined") ?? rs[0]!;
  const mine = sample(rows);
  const windowsDiffer = new Set(siblings.map((s) => stableKey(sample(s).call.dateRange ?? null))).size > 1;
  if (windowsDiffer) {
    const w = mine.window;
    if (w?.start && w.end) return w.start === w.end ? w.end : `${w.start} → ${w.end}`;
    return describeDateRange(mine.call.dateRange) || "whole history";
  }
  const others = (mine.call.filters ?? []).filter((f) => f.column !== "sku_id" && f.column !== "sku_name");
  return others.map((f) => `${humanize(f.column.replace(/_/g, "-"))} ${f.op === "eq" ? "=" : f.op} ${Array.isArray(f.value) ? f.value.join(", ") : String(f.value)}`).join("; ");
}

/**
 * Deterministically build the SKU answer-first table + closing line from
 * REAL executed `state.gathered` results (graph.ts's `answer` node calls
 * this after execution, appending its output to `result.answer`) — never
 * LLM arithmetic, never a number this function invented.
 *
 * Two levels of grouping (17-Sep, ask-value-discovery-multi-metric — fixes
 * a live bug where two different metrics on one ambiguous SKU name merged
 * into one undifferentiated block and silently dropped one combined
 * total): first by `groupId` (unique per (ambiguous value, metric) pair —
 * see `metricSignatureFor`), giving one row-set PER METRIC; those are then
 * re-grouped by `originalQuery` (the ambiguous value itself), since several
 * metrics asked about the SAME value belong under ONE closing line, never
 * one each. A single metric still renders as a single, unlabelled list —
 * a per-metric sub-heading only appears when there is more than one.
 * Returns null when nothing is tagged (every ordinary question).
 */
export function buildAmbiguousSkuDisclosure(gathered: MetricResult[]): string | null {
  const set = buildSetDisclosure(gathered);
  const per = buildCandidateDisclosure(gathered);
  return [per, set].filter(Boolean).join("\n\n") || null;
}

/** The plain-words window of a result ("25 Sep – 1 Oct 2026"), else its dateRange in words. */
function windowWords(r: MetricResult): string {
  const w = r.window;
  if (w?.start && w.end) return rangeText(w.start, w.end);
  return describeDateRange(r.call.dateRange) || "all history";
}

/**
 * batch-4 s1: what a SET answer included, from the executed rows — the total
 * per metric and period, and how many labels (products) it spans, named.
 * "Included: every product whose name contains "DIY Block" — SKU Units Sold
 * 681 (25 Sep – 1 Oct 2026; 5 products: …) and 716 (18 – 24 Sep 2026; 6 …)."
 */
export function buildSetDisclosure(gathered: MetricResult[]): string | null {
  const totals = gathered.filter((r) => r.call.valueDiscoveryCandidate?.kind === "set");
  if (!totals.length) return null;
  const byQuery = new Map<string, MetricResult[]>();
  for (const r of totals) {
    const q = r.call.valueDiscoveryCandidate!.originalQuery;
    byQuery.set(q, [...(byQuery.get(q) ?? []), r]);
  }
  const out: string[] = [];
  for (const [query, rs] of byQuery) {
    const byMetric = new Map<string, MetricResult[]>();
    for (const r of rs) {
      const m = r.call.valueDiscoveryCandidate!.metricLabel ?? "Figure";
      byMetric.set(m, [...(byMetric.get(m) ?? []), r]);
    }
    const parts: string[] = [];
    for (const [metric, list] of byMetric) {
      const items = list.map((r) => {
        const b = gathered.find((x) => x.call.valueDiscoveryCandidate?.kind === "set-breakdown" && x.call.valueDiscoveryCandidate.groupId === r.call.valueDiscoveryCandidate!.groupId);
        const dim = b?.call.dimension?.[0];
        const labels = b?.status === "ok" && dim ? (b.series ?? []).filter((row) => typeof row["value"] === "number" && row["value"] !== 0).map((row) => String(row[dim] ?? "")).filter(Boolean) : [];
        const uniq = [...new Set(labels)];
        const noun = dim ? humanize(dim.replace(/_(title|name|id)$/, "").replace(/_/g, " ")) : "item";
        const named = uniq.length ? `; ${uniq.length} ${noun}${uniq.length === 1 ? "" : "s"}: ${uniq.slice(0, 6).join(", ")}${uniq.length > 6 ? ` and ${uniq.length - 6} more` : ""}` : "";
        return `${formatGatheredValue(r)} (${windowWords(r)}${named})`;
      });
      parts.push(`${metric} ${items.join(" vs ")}`);
    }
    out.push(`Included: every product whose name contains "${query}" — all of them, not the closest matches by name. ${parts.join("; ")}.`);
  }
  return out.join("\n\n");
}

function buildCandidateDisclosure(gathered: MetricResult[]): string | null {
  const tagged = gathered.filter((r) => r.call.valueDiscoveryCandidate && r.call.valueDiscoveryCandidate.kind !== "set" && r.call.valueDiscoveryCandidate.kind !== "set-breakdown");
  if (!tagged.length) return null;
  const byGroup = new Map<string, MetricResult[]>();
  for (const r of tagged) {
    const g = r.call.valueDiscoveryCandidate!.groupId;
    const list = byGroup.get(g);
    if (list) list.push(r);
    else byGroup.set(g, [r]);
  }
  const byQuery = new Map<string, MetricResult[][]>();
  for (const rows of byGroup.values()) {
    const oq = rows[0]!.call.valueDiscoveryCandidate!.originalQuery;
    const list = byQuery.get(oq);
    if (list) list.push(rows);
    else byQuery.set(oq, [rows]);
  }
  const blocks: string[] = [];
  for (const metricGroups of byQuery.values()) {
    let matchedCount = 0;
    let shownCount = 0;
    const metricBlocks: string[] = [];
    // Two groups can share a metric label — the same metric over two periods,
    // or under two different extra filters — so the header also names what
    // differs, never two identical "Units Sold:" headings.
    const labelCounts = new Map<string, number>();
    for (const rows of metricGroups) {
      const l = rows[0]!.call.valueDiscoveryCandidate!.metricLabel ?? "Figure";
      labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1);
    }
    for (const rows of metricGroups) {
      const tag0 = rows[0]!.call.valueDiscoveryCandidate!;
      matchedCount = tag0.matchedCount;
      shownCount = tag0.shownCount;
      const candidateRows = rows.filter((r) => r.call.valueDiscoveryCandidate!.kind === "candidate");
      const combinedRow = rows.find((r) => r.call.valueDiscoveryCandidate!.kind === "combined");
      if (!candidateRows.length) continue;
      const lines = candidateRows.map((r) => `- ${r.call.valueDiscoveryCandidate!.label}: ${formatGatheredValue(r)}`);
      if (combinedRow) lines.push(`- Combined total: ${formatGatheredValue(combinedRow)}`);
      const label = tag0.metricLabel ?? "Figure";
      const qualifier = (labelCounts.get(label) ?? 0) > 1 ? groupQualifier(rows, metricGroups.filter((other) => (other[0]!.call.valueDiscoveryCandidate!.metricLabel ?? "Figure") === label)) : "";
      const header = metricGroups.length > 1 ? `${label}${qualifier ? ` (${qualifier})` : ""}:\n` : "";
      metricBlocks.push(`${header}${lines.join("\n")}`);
    }
    if (!metricBlocks.length) continue;
    const originalQuery = metricGroups[0]![0]!.call.valueDiscoveryCandidate!.originalQuery;
    const capNote = matchedCount > shownCount ? ` — showing the top ${shownCount} of ${matchedCount} by match score, plus their combined total` : "";
    blocks.push(`${metricBlocks.join("\n\n")}\n\n'${originalQuery}' matched ${wordNumber(matchedCount)} products${capNote}, so I've shown each and the total — tell me if you meant just one.`);
  }
  return blocks.length ? blocks.join("\n\n") : null;
}

/**
 * Deterministic final guard (17-Sep review fix) — the answer model's OWN
 * prose sometimes still names a candidate by its literal sku_id ("driven by
 * sku-candles-01") despite the plan-time PRODUCT NAMES hint
 * (`applyValueDiscovery`'s `notes.push` above). Replaces every occurrence of
 * an id THIS run's tagged candidates actually cover — a known, exact set
 * from real gathered results, never a generic "anything id-shaped" regex
 * that could mangle an unrelated sentence — with its bare owner-words
 * description ("the soy candle", the label with its trailing "(...)"
 * parenthetical stripped, since that price/discontinued detail already
 * appears in `buildAmbiguousSkuDisclosure`'s own table and would read as
 * a duplicate mid-sentence). Call BEFORE appending that table. A no-op
 * (returns `text` unchanged) when nothing is tagged.
 */
export function redactCandidateIds(text: string, gathered: MetricResult[]): string {
  let out = text;
  const seen = new Set<string>();
  for (const r of gathered) {
    const tag = r.call.valueDiscoveryCandidate;
    if (!tag || tag.kind !== "candidate" || !tag.id || seen.has(tag.id)) continue;
    seen.add(tag.id);
    if (!out.includes(tag.id)) continue;
    const bare = tag.label.replace(/\s*\([^)]*\)$/, "");
    out = out.split(tag.id).join(bare);
  }
  return out;
}

/**
 * redactCandidateIds over every string inside an answer's table or chart rows
 * (17-Sep live check: a two-period answer's table labelled its rows
 * "sku-candles-01"). Same known, exact id set; numbers and structure untouched.
 */
export function redactCandidateIdsDeep<T>(value: T, gathered: MetricResult[]): T {
  if (!gathered.some((r) => r.call.valueDiscoveryCandidate?.kind === "candidate")) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactCandidateIds(v, gathered);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [redactCandidateIds(k, gathered), walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** At most this many alias spellings are searched one by one when the column is too large to list (no allValues). */
const MAX_ALIAS_LOOKUPS = 4;

/**
 * The stored spellings of `gap.value`'s known aliases (value-aliases.ts) —
 * checked against the column's full value list when the data service sent
 * one, else by an exact search per alias. Empty when none is stored.
 */
async function storedAliasHits(gap: ValueGap, r: ValueSearchResult, timeoutMs: number): Promise<string[]> {
  const aliases = aliasesFor(gap.realTable, gap.column, gap.value);
  if (!aliases.length) return [];
  if (r.allValues) return storedAliases(aliases, r.allValues.map((v) => v.value));
  const found: string[] = [];
  for (const a of aliases.slice(0, MAX_ALIAS_LOOKUPS)) {
    const s = await searchValues(gap.realTable, gap.column, a, 3, timeoutMs);
    if ("error" in s) continue;
    for (const c of s.candidates) if (c.score >= 1 && !found.includes(c.value)) found.push(c.value);
  }
  return found;
}

/** Real id-family columns already covered by dimension-resolver.ts's live FK lookup — a lookup on the id itself (not its name) would not be meaningful fuzzy search input. */
const SKIP_COLUMNS = new Set(["store_id", "drop_id", "campaign_id", "sku_id"]);

/**
 * `column`'s declared type on `realTable`, or undefined when nothing
 * declares it there. Two sources, tried in order:
 *  1. A semantic table whose OWN `realSource` resolves to `realTable` — the
 *     common case, its `columns` array is the real physical schema.
 *  2. (17-Sep, fix/sales-line-join-path merge) A `joinSource`-based table
 *     (e.g. "stores" -> dim_store) whose `joinSource.columns` ALLOWLIST
 *     names `column` — `findJoinPath` can now legitimately land here (its
 *     dimension-only fallback), but a joinSource table's own `columns`
 *     array describes the CONFIG COPY, not the real join target, and can
 *     use a different field name for the same real column ("name" there vs
 *     dim_store.parquet's real "store_name" — a pre-existing inconsistency,
 *     not fixed here). Prefer the config copy's own declared type when the
 *     name happens to match (zone/sqft/staff_count/open_date all do, so a
 *     non-string one is still correctly excluded); when it doesn't (only
 *     store_name today), trust the allowlist itself — every entry in a
 *     `joinSource.columns` array is a real, hand-verified column name.
 */
function columnTypeOn(realTable: string, column: string): string | undefined {
  const direct = Object.values(SEMANTIC_LAYER.tables).find((x) => !x.hidden && x.realSource && rawTableName(x.realSource) === realTable);
  const declared = direct?.columns.find((c) => c.name === column)?.type;
  if (declared) return declared;
  const viaJoinSource = Object.values(SEMANTIC_LAYER.tables).find((x) => !x.hidden && x.joinSource?.table === realTable && x.joinSource.columns.includes(column));
  if (!viaJoinSource) return undefined;
  return viaJoinSource.columns.find((c) => c.name === column)?.type ?? "string";
}

/**
 * Resolve the REAL (table, column) a value lookup should actually run
 * against, or undefined when there is none — the bug-2 fix (16-Sep discovery-5
 * eval): `findValueGaps` used to hand `searchValues` whatever `realTable` the
 * CALL's own table resolves to, even when the filter's column is not
 * physically stored there. `sales_line.category` and
 * `fact_web_event_item.utm_source` both 400'd this way — category lives on
 * products (dim_sku), utm_source on fact_web_event, both reached from the
 * call's table by exactly ONE join (schema.ts's `findJoinPath`, whose own
 * doc names "category on a sku/store-grain table" as the canonical case this
 * is for).
 *
 * Order: (1) the column is a real string column of `initialRealTable`
 * itself — no join needed, the common case. (2) `findJoinPath(callTable,
 * column)` finds one other real table that both HAS the column and shares an
 * FK with this call's table — used only when its target column is ALSO a
 * declared `string` (findJoinPath itself only checks the column NAME is
 * present, not its type). (3) neither — a virtual dimension, a column no
 * declared table carries, or a join that needs more than one hop (dim_store/
 * store_name, 16-Sep: `stores`'s joinSource intentionally exposes only
 * zone/sqft/staff_count/open_date, not name, since low-cardinality store
 * names already reach the planner via column-values.generated.ts) — no
 * lookup is attempted; the filter is left exactly as the planner wrote it,
 * the same safe fallback an unresolved lookup already gets.
 */
function resolveRealTable(callTable: string, initialRealTable: string, column: string): string | undefined {
  if (columnTypeOn(initialRealTable, column) === "string") return initialRealTable;
  const joined = findJoinPath(callTable, column);
  if (joined && columnTypeOn(joined.table, column) === "string") return joined.table;
  return undefined;
}

/** Case-insensitive "does any known value contain this substring" count — settles a `contains` filter locally (no network call) when the column is low-cardinality enough to have a known value list. */
function containsMatchCount(knownValues: string[], substring: string): number {
  const needle = substring.toLowerCase();
  return knownValues.filter((v) => v.toLowerCase().includes(needle)).length;
}

export interface ValueGap {
  /** Index into plan.metricCalls — which call(s) carry this exact gap. Several calls (a metric and its offset twin) can share one gap. */
  callIndexes: number[];
  /** true when the gap is on call.rawSpec.filters rather than call.filters — both are fixed up the same way, on the right side. */
  onRawSpec: boolean;
  filterIndex: number;
  column: string;
  /** The single guessed value to look up (an `in` filter contributes one ValueGap per array entry it doesn't already resolve). */
  value: string;
  /** Position of `value` within an `in` filter's array — undefined for `eq`. */
  inIndex?: number;
  /** REAL v3 table to search — rawTableName(semantic table's realSource), or call.rawSpec.table directly. */
  realTable: string;
}

/**
 * Scan every metric call's filters for a string eq/in/contains value that is
 * not KNOWN to hold — see module docstring. Dedupes nothing itself (the same
 * (realTable, column, value) can appear from several calls); the caller
 * (applyValueDiscovery) dedupes lookups, not gaps, so every affected call
 * index is still recorded here.
 */
export function findValueGaps(plan: PlannerResult): ValueGap[] {
  const gaps: ValueGap[] = [];

  function scan(call: MetricCall, callIndex: number, filters: FilterSpec[] | undefined, onRawSpec: boolean, realTableForRawSpec: string | undefined): void {
    if (!filters?.length) return;
    const semanticTable = SEMANTIC_LAYER.tables[call.table];
    filters.forEach((f, filterIndex) => {
      if (VALUELESS_FILTER_OPS.has(f.op) || typeof f.value === "boolean") return;
      const isContains = f.op === "contains";
      if (!isContains && f.op !== "eq" && f.op !== "in") return;
      if (SKIP_COLUMNS.has(f.column)) return;
      const initialRealTable = onRawSpec ? realTableForRawSpec : semanticTable?.realSource ? (rawTableName(semanticTable.realSource) ?? undefined) : undefined;
      if (!initialRealTable) return;
      // Resolve to wherever the column is REALLY, physically stored (directly,
      // or one join away) — never look up a column that isn't stored anywhere
      // reachable (a virtual dimension, a >1-hop join). See resolveRealTable's
      // doc. This is what keeps a lookup from 400ing on a mismatched column.
      const realTable = resolveRealTable(call.table, initialRealTable, f.column);
      if (!realTable) return;
      const known = semanticTable ? filterValuesFor(semanticTable, f.column) : null;

      if (isContains) {
        const v = f.value;
        if (typeof v !== "string" || !v) return;
        // Low-cardinality column with a known value list: settle it locally.
        // Exactly one real value contains the substring — already resolves
        // to a single entity, leave the `contains` filter exactly as
        // written. Otherwise (0 = a typo/wrong fragment, 2+ = the SAME
        // ambiguity the eq/in path detects) fall through to a real lookup —
        // ambiguity is decided by score there, not by this local count, so
        // the clarifying question gets real candidates/ids, not just names.
        if (known && containsMatchCount(known.values, v) === 1) return;
        gaps.push({ callIndexes: [callIndex], onRawSpec, filterIndex, column: f.column, value: v, inIndex: undefined, realTable });
        return;
      }

      const values = Array.isArray(f.value) ? f.value : [f.value];
      values.forEach((v, i) => {
        if (typeof v !== "string" || !v) return;
        if (known && known.values.includes(v)) return; // exact match — nothing to do
        gaps.push({
          callIndexes: [callIndex],
          onRawSpec,
          filterIndex,
          column: f.column,
          value: v,
          inIndex: Array.isArray(f.value) ? i : undefined,
          realTable,
        });
      });
    });
  }

  plan.metricCalls.forEach((call, i) => {
    scan(call, i, call.filters, false, undefined);
    if (call.rawSpec) scan(call, i, call.rawSpec.filters, true, call.rawSpec.table);
  });
  return gaps;
}

interface LookupKey {
  realTable: string;
  column: string;
  value: string;
}
function keyOf(g: LookupKey): string {
  return `${g.realTable}\u0000${g.column}\u0000${g.value}`;
}

export type ValueGapOutcome =
  | { kind: "substituted"; column: string; value: string; note: string }
  | { kind: "ambiguous"; note: string; affectedCallIndexes: number[] }
  | { kind: "unresolved"; reason: string };

export interface ApplyValueDiscoveryResult {
  plan: PlannerResult;
  trace: CallTraceEntry[];
}

/**
 * Look up every distinct gap `findValueGaps` found (capped at `maxLookups`,
 * each bounded by `timeoutMs`, run in parallel) and apply the decision to a
 * COPY of `plan` — the original is never mutated. `step` is the plan-attempt
 * number the trace rows belong to (call-trace.ts convention). `question` is
 * the user's raw question text — the SKU ambiguous case's closing line uses
 * it (userPhraseFor, 17-Sep review fix) so it quotes the user's own words,
 * never the planner's own (possibly shorter) filter value.
 */
export async function applyValueDiscovery(plan: PlannerResult, maxLookups: number, timeoutMs: number, step: number, question: string): Promise<ApplyValueDiscoveryResult> {
  const gaps = findValueGaps(plan);
  const trace: CallTraceEntry[] = [];
  if (!gaps.length) return { plan, trace };

  // Dedupe by (realTable, column, value): the same misspelling on a metric
  // call and its offset twin is ONE lookup, applied to every call that
  // shares it — this is what keeps the cap meaningful (a comparison question
  // never spends 2x its budget on the same typo).
  const byKey = new Map<string, ValueGap[]>();
  for (const g of gaps) {
    const k = keyOf(g);
    const list = byKey.get(k);
    if (list) list.push(g);
    else byKey.set(k, [g]);
  }
  const uniqueGaps = [...byKey.entries()].slice(0, maxLookups);
  const skipped = [...byKey.keys()].length - uniqueGaps.length;
  if (skipped > 0) {
    trace.push({ step, tool: "value_discovery", args: `${skipped} more gap(s) over the cap`, ms: 0, ok: false, note: "not looked up — over ASK_VALUE_DISCOVERY_MAX_LOOKUPS" });
  }

  const attempts = await Promise.all(
    uniqueGaps.map(async ([key, occurrences]) => {
      const [first] = occurrences;
      const t0 = Date.now();
      const r = await searchValues(first!.realTable, first!.column, first!.value, SEARCH_K, timeoutMs);
      return { key, occurrences, ms: Date.now() - t0, r };
    }),
  );

  // metricCalls is copied shallow-then-deep only where touched, keyed by
  // index so several gaps on the same call compose (rare but possible: two
  // ambiguous columns on one call both drop it; that's still correct).
  // Explicit MetricCall[] (not inferred): the answer-first ambiguous path
  // below PUSHES newly-built candidate/combined calls onto this array
  // (cloneCallWithFilter returns MetricCall, whose `filters`/`rawSpec` are
  // optional) — an inferred element type from this map's own object
  // literal would require the key present, which cloneCallWithFilter's
  // return type does not guarantee, and TS would reject the push.
  const calls: MetricCall[] = plan.metricCalls.map((c) => ({ ...c, filters: c.filters ? [...c.filters] : c.filters, rawSpec: c.rawSpec ? { ...c.rawSpec, filters: c.rawSpec.filters ? [...c.rawSpec.filters] : c.rawSpec.filters } : c.rawSpec }));
  const dropCallIndexes = new Set<number>();
  const notes: string[] = [];
  const disclosures: string[] = [];

  for (const { key, occurrences, ms, r } of attempts) {
    const [first] = occurrences;
    const args = `${first!.realTable}.${first!.column} = ${JSON.stringify(first!.value)}`;
    if ("error" in r) {
      trace.push({ step, tool: "value_discovery", args, ms, ok: false, note: clip(r.error, 300) });
      continue; // fall through — every occurrence's call is left untouched
    }
    const confident = r.candidates.filter((c) => c.score >= ASK_VALUE_DISCOVERY_CONFIDENCE);
    if (confident.length === 0) {
      // 2-Oct J6: an abbreviation is not a typo — "instagram" scores far below
      // the bar against a stored `ig`. A known alias that the column really
      // stores is substituted (and disclosed); otherwise the answer is told
      // the value was NOT FOUND and which values exist, never left to read an
      // empty result as zero.
      const hits = await storedAliasHits(first!, r, timeoutMs);
      if (hits.length) {
        for (const g of occurrences) {
          for (const ci of g.callIndexes) {
            const call = calls[ci]!;
            const filters = g.onRawSpec ? call.rawSpec!.filters : call.filters;
            const f = filters![g.filterIndex]!;
            if (g.inIndex === undefined) {
              filters![g.filterIndex] = hits.length === 1 ? { ...f, value: hits[0]!, ...(f.op === "contains" ? { op: "eq" as const } : {}) } : { ...f, op: "in" as const, value: hits };
            } else {
              // Replace in place, append any further spellings at the end, so
              // another gap's inIndex on this same filter still points right.
              const arr = [...(f.value as (string | number)[])];
              arr[g.inIndex] = hits[0]!;
              for (const h of hits.slice(1)) if (!arr.includes(h)) arr.push(h);
              filters![g.filterIndex] = { ...f, value: arr };
            }
          }
        }
        const quoted = hits.map((h) => `'${h}'`).join(" and ");
        disclosures.push(`I read '${first!.value}' as ${quoted}, the ${friendlyColumnNoun(first!.column)} value${hits.length > 1 ? "s" : ""} the data stores for it.`);
        trace.push({ step, tool: "value_discovery", args, ms, ok: true, note: `alias: ${first!.column} ${JSON.stringify(first!.value)} → ${hits.join(", ")} — disclosed` });
        continue;
      }
      const stored = (r.allValues ?? []).map((v) => v.value);
      const listed = stored.length ? stored : r.candidates.map((c) => c.value);
      notes.push(
        `The ${first!.column} value ${JSON.stringify(first!.value)} in the question was NOT FOUND in the data — no stored value matches it confidently` +
          (listed.length
            ? ` (${stored.length ? "the values it stores, most rows first" : "the closest stored values"}: ${listed.slice(0, 15).map((v) => JSON.stringify(v)).join(", ")}${listed.length > 15 ? `, and ${listed.length - 15} more` : ""})`
            : "") +
          `. Never report zero, "no customers" or "no sales" for it — an empty result here means the value was not matched, not that nothing happened. Say it was not found, name the stored values, and answer for the values that were found.`,
      );
      trace.push({ step, tool: "value_discovery", args, ms, ok: true, note: `${r.candidates.length ? `${r.candidates.length} candidate(s), none confident` : "no candidate"} — not found, the answer is told` });
      continue; // the call itself is left unchanged
    }
    if (confident.length === 1) {
      const winner = confident[0]!;
      const exact = winner.score >= 1;
      // Borderline (answer-first, 17-Sep): close enough to the confidence
      // floor that guessing silently is not warranted, but it's the ONE
      // candidate above the bar — never "several", so this is NOT the
      // ambiguous path either. Drop the call and ask, same shape as
      // ambiguous but a single-candidate question.
      const borderline = !exact && winner.score < ASK_VALUE_DISCOVERY_CONFIDENCE + ASK_VALUE_DISCOVERY_BORDERLINE_MARGIN;
      if (borderline) {
        notes.push(
          `The ${first!.column} value ${JSON.stringify(first!.value)} in the question is a possible but not confident match for "${winner.value}" (score ${winner.score}) — confirm before computing a figure for it.`,
        );
        const affected = [...new Set(occurrences.flatMap((g) => g.callIndexes))];
        for (const ci of affected) dropCallIndexes.add(ci);
        trace.push({ step, tool: "value_discovery", args, ms, ok: true, note: `borderline: ${winner.value} (score ${winner.score}) — call(s) ${affected.join(",")} dropped, asked instead of guessed` });
        continue;
      }
      // Column-rewrite-to-id only for a scalar `eq` filter. An `in` filter's
      // value array can have OTHER positions this same pass leaves as plain
      // names (already-exact, so never flagged as a gap) — rewriting the
      // filter's column to the id column would then mix ids and names under
      // one column. Safer and still correct: an `in` position always keeps
      // its original column and gets only its spelling corrected; the
      // existing execution-time dimension-resolver.ts still translates a
      // known family's `in` filter to ids afterward, consistently, for every
      // position at once.
      for (const g of occurrences) {
        for (const ci of g.callIndexes) {
          const call = calls[ci]!;
          const filters = g.onRawSpec ? call.rawSpec!.filters : call.filters;
          const f = filters![g.filterIndex]!;
          if (g.inIndex === undefined) {
            const newColumn = r.idColumn ?? f.column;
            const newValue: string | number = r.idColumn ? (winner.id ?? winner.value) : winner.value;
            // A `contains` filter that resolved to one confident candidate
            // becomes an exact `eq` on that value/id — "Belly Pot Candle"
            // (contains) -> sku_id eq "sku-candles-01", never a `contains`
            // still scanning for a substring that already won.
            filters![g.filterIndex] = { ...f, column: newColumn, value: newValue, ...(f.op === "contains" ? { op: "eq" as const } : {}) };
          } else {
            const arr = [...(f.value as (string | number)[])];
            arr[g.inIndex] = winner.value;
            filters![g.filterIndex] = { ...f, value: arr };
          }
        }
      }
      const newColumn = r.idColumn ?? first!.column;
      const newValue: string | number = r.idColumn ? (winner.id ?? winner.value) : winner.value;
      const display = r.idColumn && first!.inIndex === undefined ? `${winner.value} (${newColumn}=${newValue})` : winner.value;
      // Answer-first (17-Sep): an APPROXIMATE (non-exact) substitution gets a
      // deterministic disclosure line — "I read 'Koramangla' as Koramangala
      // — the closest store name match." — pushed to `valueDiscoveryDisclosures`
      // for graph.ts's `answer` node to APPEND to `result.answer` verbatim,
      // never left to the LLM to remember or reword. An EXACT match (score 1)
      // still gets none — nothing to disclose, exactly as before.
      if (!exact) {
        disclosures.push(`I read '${first!.value}' as ${winner.value} — the closest ${friendlyColumnNoun(first!.column)} match.`);
      }
      trace.push({ step, tool: "value_discovery", args, ms, ok: true, note: `substituted: ${first!.column} ${JSON.stringify(first!.value)} → ${display} (score ${winner.score})${exact ? "" : " — approximate, disclosed"}` });
      continue;
    }
    // confident.length >= 2 — ambiguous.
    // batch-4 s1: a phrase every match contains names a SET — total every matching item (a `contains` on the
    // name), broken down by its label column, never the top-k by score. Fix 2 (6-Oct-2026): it failed live in
    // batch 5 and round 6 because the planner's calls carried a breakdown (week_ending in b5; sku_name in r6)
    // and only plain scalar calls took this path; a breakdown now keeps its non-product dimensions over the set,
    // and a by-product breakdown becomes the by-label breakdown (SKUs that share a product title are one row).
    // A plural phrase matches through its singular (value_search.py matchedPhrase: "DIY block sets" → "DIY block set").
    const phrase = r.matchedPhrase ?? first!.value;

    if (namesASet(phrase, confident, r) && occurrences.every((g) => g.inIndex === undefined)) {
      const labelColumn = SET_LABEL_COLUMN[first!.column] ?? first!.column;
      // Only a product NAME set has product-grain columns to fold into its label column; a set on another
      // column (category contains "Tumbler") keeps a by-product breakdown as the planner wrote it (fix-2 live s5).
      const isName = first!.column in SET_LABEL_COLUMN;
      const productColumns = new Set(isName ? [first!.column, r.idColumn ?? first!.column, "sku_id", "sku_name", "product_id", "product_title", labelColumn] : []);
      const userQuery = userPhraseFor(question, first!.value, confident.map((c) => String(c.value)));
      const totalKeys = new Set<string>();
      for (const g of occurrences) {
        for (const ci of g.callIndexes) {
          const call = calls[ci]!;
          const filters = g.onRawSpec ? call.rawSpec!.filters : call.filters;
          const f = filters![g.filterIndex]!;
          filters![g.filterIndex] = { ...f, op: "contains", value: phrase };
          const dims = call.dimension ?? [];
          if (!isName && dims.length) continue; // its own breakdown over the whole set, exactly as planned
          const otherDims = dims.filter((d) => !productColumns.has(d));
          // A breakdown over time (by week, by day) already gives the set per period: a total over its whole
          // window would pool the periods (fix-2 live s1: "1,397 (18 Sep – 1 Oct) vs 681").
          if (otherDims.length && otherDims.every((d) => SET_TIME_DIM.test(d))) {
            call.dimension = otherDims;
            continue;
          }
          // The set's total over this call's window and other filters: the scalar form of the call.
          const total: MetricCall = {
            ...call,
            filters: call.filters ? [...call.filters] : call.filters,
            rawSpec: call.rawSpec ? { ...call.rawSpec, filters: call.rawSpec.filters ? [...call.rawSpec.filters] : call.rawSpec.filters } : call.rawSpec,
            dimension: undefined,
            topKByChange: undefined,
            includeZeros: undefined,
            populationFilters: undefined,
            valueDiscoveryCandidate: undefined,
          };
          const groupKey = stableKey(total);
          const groupId = `${key}::set::${groupKey}`;
          const metricLabel = metricLabelFor(call);
          const tag = { groupId, originalQuery: userQuery, matchedCount: confident.length, shownCount: 0, metricLabel };
          if (!dims.length) {
            // The planner's own scalar call IS the total.
            call.valueDiscoveryCandidate = { ...tag, label: "Total", kind: "set" };
          } else if (otherDims.length) {
            // The planner's own breakdown (by week, by store) over the whole set.
            call.dimension = otherDims;
            if (dims.some((d) => productColumns.has(d))) call.topKByChange = undefined;
          } else {
            // A by-product breakdown: replaced by the set's by-label breakdown below.
            dropCallIndexes.add(ci);
          }
          if (totalKeys.has(groupKey)) continue;
          totalKeys.add(groupKey);
          if (dims.length && !calls.some((c, i) => !dropCallIndexes.has(i) && c.valueDiscoveryCandidate?.groupId === groupId && c.valueDiscoveryCandidate.kind === "set")) {
            calls.push({ ...total, valueDiscoveryCandidate: { ...tag, label: "Total", kind: "set" } });
          }
          calls.push({
            ...total,
            filters: total.filters ? [...total.filters] : total.filters,
            dimension: [labelColumn],
            valueDiscoveryCandidate: { ...tag, label: `${metricLabel} by ${dimensionPhrase([labelColumn])}`, kind: "set-breakdown" },
          });
        }
      }
      // A planner scalar that shares a group with one handled earlier is still the total: drop the pushed twin.
      const seenSet = new Set<string>();
      calls.forEach((c, i) => {
        const t = c.valueDiscoveryCandidate;
        if (!t || t.kind !== "set" || dropCallIndexes.has(i)) return;
        if (seenSet.has(t.groupId)) dropCallIndexes.add(i);
        else seenSet.add(t.groupId);
      });
      notes.push(
        `"${userQuery}" names a SET of products: the figures gathered for it are the TOTAL over every product whose name contains "${phrase}" (all of them, not a sample), with a breakdown by ${dimensionPhrase([labelColumn])} (SKUs of one product are one row). Answer with the total, and say what it includes.`,
      );
      trace.push({ step, tool: "value_discovery", args, ms, ok: true, note: `set: every one of ${confident.length}${r.candidates.length >= SEARCH_K || r.truncated ? "+" : ""} matches contains ${JSON.stringify(phrase)} — totalled with a contains filter, broken down by ${labelColumn}` });
      continue;
    }
    const shown = confident.slice(0, AMBIGUOUS_SKU_CAP);
    if (r.idColumn === "sku_id" && shown.every((c) => c.id)) {
      // Answer-first (17-Sep): never just ask. Fetch each candidate's
      // distinguishing attributes, and — if that succeeds — run the metric
      // for EACH candidate plus once combined (an `in` filter on all shown
      // ids), tagged so graph.ts's `answer` node can build a real,
      // executor-computed table + total after execution
      // (buildAmbiguousSkuDisclosure). The call carrying the ambiguous
      // filter is dropped — replaced by these new ones, never left running
      // with an unconfirmed value.
      //
      // Group the affected calls by the per-product call they turn into
      // (17-Sep, ask-value-discovery-breakdown): the call with the ambiguous
      // filter replaced and its dimension stripped, date window and every
      // other filter kept. Two metrics get two groups (units vs net sales);
      // so do two periods of one metric (this month vs last month used to
      // merge into one list with duplicate labels and one total); a call and
      // its by-store twin collapse into one group, since their per-product
      // figures are the same query.
      const groups = new Map<string, { base: MetricCall; g: ValueGap }>();
      // A call the planner broke down ("net sales by store") keeps that
      // breakdown as one extra call over every shown candidate combined —
      // stripping the dimension for the per-product rows used to discard it.
      const breakdowns = new Map<string, { base: MetricCall; g: ValueGap; groupKey: string }>();
      for (const g of occurrences) {
        for (const ci of g.callIndexes) {
          const base = calls[ci]!;
          const groupKey = stableKey(cloneCallWithFilter(base, g, r.idColumn, "*"));
          if (!groups.has(groupKey)) groups.set(groupKey, { base, g });
          if (breakdownDimensions(base, g, r.idColumn).length) {
            const bKey = stableKey(breakdownCallFor(base, g, r.idColumn, ["*"]));
            if (!breakdowns.has(bKey)) breakdowns.set(bKey, { base, g, groupKey });
          }
        }
      }
      const groupCount = Math.max(1, groups.size);
      // Budget, counted in executor calls (MAX_CALLS_VALUE_DISCOVERY, shared
      // with whatever else survives in this plan): each group costs
      // (shown + 1) calls, each kept breakdown one more. Per-product rows come
      // first — they answer the question — and breakdowns fill what is left;
      // a breakdown that does not fit is disclosed, never dropped silently.
      // Only when even the rows do not fit does the candidate count shrink,
      // and the capNote in buildAmbiguousSkuDisclosure says so.
      const survivingOtherCalls = Math.max(0, plan.metricCalls.length - new Set(occurrences.flatMap((g) => g.callIndexes)).size);
      const callBudget = Math.max(groupCount, MAX_CALLS_VALUE_DISCOVERY - survivingOtherCalls);
      const fullShown = Math.min(AMBIGUOUS_SKU_CAP, confident.length);
      const shownCount = groupCount * (fullShown + 1) <= callBudget ? fullShown : Math.max(1, Math.floor(callBudget / groupCount) - 1);
      const breakdownRoom = Math.max(0, callBudget - groupCount * (shownCount + 1));
      const keptBreakdowns = [...breakdowns.values()].slice(0, breakdownRoom);
      const skippedBreakdowns = [...breakdowns.values()].slice(breakdownRoom);
      const skuShown = confident.slice(0, shownCount);
      const t0 = Date.now();
      const described = await describeCandidates("dim_sku", "sku_id", skuShown.map((c) => c.id!), timeoutMs);
      const describeMs = Date.now() - t0;
      const phrases = "error" in described ? null : describeSkuCandidates(skuShown.map((c) => c.id!), described.candidates);
      if (phrases) {
        trace.push({ step, tool: "value_discovery", args: `describe(dim_sku, ${skuShown.map((c) => c.id).join(",")})`, ms: describeMs, ok: true, note: "candidate descriptions fetched" });
        // The USER's own words (17-Sep review fix), never the planner's own
        // possibly-shorter filter value — see userPhraseFor's doc.
        const userQuery = userPhraseFor(question, first!.value, skuShown.map((c) => c.value));
        // Tell the answer model each candidate's NAME now, at plan time
        // (17-Sep review fix) — reduces how often finalize()'s deterministic
        // redaction guard below even needs to fire, though that guard is the
        // one thing this never RELIES on for correctness.
        notes.push(
          `PRODUCT NAMES for the figures you are about to gather on "${userQuery}" — refer to each by name, NEVER by id: ${skuShown.map((c, i) => `${c.id} = ${phrases[i]}`).join("; ")}.`,
        );
        const allIds = skuShown.map((c) => c.id!);
        for (const [groupKey, { base, g }] of groups) {
          const groupId = `${key}::${groupKey}`;
          const metricLabel = metricLabelFor(base);
          skuShown.forEach((c, idx) => {
            const cloned = cloneCallWithFilter(base, g, r.idColumn, c.id!);
            cloned.valueDiscoveryCandidate = { groupId, label: phrases[idx]!, kind: "candidate", originalQuery: userQuery, matchedCount: confident.length, shownCount: skuShown.length, id: c.id!, metricLabel };
            calls.push(cloned);
          });
          const combined = cloneCallWithFilter(base, g, r.idColumn, allIds);
          combined.valueDiscoveryCandidate = { groupId, label: "Combined total", kind: "combined", originalQuery: userQuery, matchedCount: confident.length, shownCount: skuShown.length, metricLabel };
          calls.push(combined);
        }
        const productsPhrase = `the ${wordNumber(skuShown.length)} products matching "${userQuery}"`;
        for (const { base, g, groupKey } of keptBreakdowns) {
          const metricLabel = metricLabelFor(base);
          const by = dimensionPhrase(breakdownDimensions(base, g, r.idColumn));
          const breakdown = breakdownCallFor(base, g, r.idColumn, allIds);
          breakdown.valueDiscoveryCandidate = { groupId: `${key}::${groupKey}`, label: `${metricLabel} by ${by}`, kind: "breakdown", originalQuery: userQuery, matchedCount: confident.length, shownCount: skuShown.length, metricLabel };
          calls.push(breakdown);
          notes.push(`The ${metricLabel} by ${by} figures gathered for "${userQuery}" are ${productsPhrase} COMBINED, not any one of them — say so when you use them.`);
        }
        for (const { base, g } of skippedBreakdowns) {
          disclosures.push(`I haven't split ${metricLabelFor(base)} by ${dimensionPhrase(breakdownDimensions(base, g, r.idColumn))} for ${productsPhrase} — ask about one of them and I'll break it down.`);
        }
        const affected = [...new Set(occurrences.flatMap((g) => g.callIndexes))];
        for (const ci of affected) dropCallIndexes.add(ci);
        const degradeNote = skuShown.length < fullShown ? ` (reduced from the usual top ${AMBIGUOUS_SKU_CAP} to stay within the executor's ${MAX_CALLS_VALUE_DISCOVERY}-call budget across ${groupCount} group${groupCount === 1 ? "" : "s"})` : "";
        const breakdownNote = breakdowns.size ? `; ${keptBreakdowns.length} of ${breakdowns.size} breakdown(s) kept${skippedBreakdowns.length ? ", the rest disclosed as over budget" : ""}` : "";
        trace.push({
          step,
          tool: "value_discovery",
          args,
          ms,
          ok: true,
          note: `ambiguous: ${confident.length} candidates — running ${skuShown.length}${confident.length > skuShown.length ? ` (top ${skuShown.length} by score)` : ""} plus their combined total per group (${groupCount}) instead of asking${degradeNote}${breakdownNote}`,
        });
        continue;
      }
      trace.push({ step, tool: "value_discovery", args: `describe(dim_sku, ${skuShown.map((c) => c.id).join(",")})`, ms: describeMs, ok: false, note: "error" in described ? clip(described.error, 200) : "incomplete description rows — fell back to asking" });
      // Falls through to the generic ask-with-a-question path below — the
      // description fetch is the ONE thing that can still fail here (a
      // failed/timed-out/incomplete data-service call), and per the
      // "never breaks an answer" rule this degrades to the pre-answer-first
      // behaviour rather than running calls with unlabelled candidates.
    }
    const tail = confident.length > shown.length ? `, and ${confident.length - shown.length} more` : "";
    const clarifyingQuestion = `The ${first!.column} value ${JSON.stringify(first!.value)} in the question matches several real values: ${genericOptionList(shown, r.idColumn)}${tail} — ask which one was meant instead of picking one; do not compute a figure for any of them yet.`;
    notes.push(clarifyingQuestion);
    const affected = [...new Set(occurrences.flatMap((g) => g.callIndexes))];
    for (const ci of affected) dropCallIndexes.add(ci);
    trace.push({ step, tool: "value_discovery", args, ms, ok: true, note: `ambiguous: ${confident.length} candidates — call(s) ${affected.join(",")} dropped` });
  }

  // A plain filter here would shift every later call up and leave a dependent
  // step ({"call": n}) pointing at the wrong one — see dropCallsKeepingSteps.
  const { calls: metricCalls, orphaned } = dropCallsKeepingSteps(calls, dropCallIndexes);
  if (orphaned.length) {
    disclosures.push(
      "I haven't run the follow-on step that depended on that match — tell me which one you meant and I'll run it for that one.",
    );
    trace.push({
      step,
      tool: "value_discovery",
      args: `dependent step(s) ${orphaned.join(",")}`,
      ms: 0,
      ok: true,
      note: `step(s) ${orphaned.join(",")} depended on a call that was replaced — not run, disclosed`,
    });
  }
  const valueDiscoveryNotes = [...(plan.valueDiscoveryNotes ?? []), ...notes];
  const valueDiscoveryDisclosures = [...(plan.valueDiscoveryDisclosures ?? []), ...disclosures];
  return {
    plan: {
      ...plan,
      metricCalls,
      ...(valueDiscoveryNotes.length ? { valueDiscoveryNotes } : {}),
      ...(valueDiscoveryDisclosures.length ? { valueDiscoveryDisclosures } : {}),
    },
    trace,
  };
}
