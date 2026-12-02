/**
 * Workflow profile_table (16-Sep-2026, ASK_WORKFLOW_PROFILE_TABLE).
 *
 * The agent engine's profile_table tool (table-profile-tool.ts) helps a
 * MODEL that can decide, turn by turn, to open a table the semantic layer
 * hasn't declared. The workflow planner has no such loop — one plan call,
 * one bounded replan — so a semantic-layer gap (a rawSpec naming an
 * undeclared table, invalidRefs naming one, or no dictionary metric fitting
 * at all) otherwise just produces a thin or empty plan with nothing to fix
 * it. This module is graph.ts's `plan` node's code-only bridge: detect the
 * gap on the PlannerResult itself (detectSemanticGap), pick 1-2 real v3
 * tables worth profiling (pickCandidateTables, from undeclared-tables.ts's
 * list, ranked by name overlap with the question and the gap), and render a
 * compact, figures-free profile block (profileForRetry) to fold into
 * retryContext for ONE replan — the same data-service endpoint and the same
 * "metadata, not evidence" contract the agent tool follows: no row counts,
 * no null rates, no numeric min/median/max, nothing that could read as a
 * business figure if the answer step ever saw it. It never does — this text
 * only ever reaches the NEXT planQuestion call's prompt, never `gathered`.
 */
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import type { PlannerResult } from "./planner.js";
import type { CallTraceEntry } from "./call-trace.js";
import { declaredTableNames } from "./undeclared-tables.js";
import { fetchTableProfile, type TableProfile, type TableProfileColumn } from "./table-profile-tool.js";

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface SemanticGap {
  /** One-line, human-readable reason — the trace note and the retryContext header. */
  reason: string;
  /** Real table names the gap itself named (a rawSpec.table, an invalidRef's table part) — ranked first by pickCandidateTables. */
  namedTables: string[];
}

/**
 * Code-only: true exactly when the FIRST plan is unusable because of a
 * semantic-layer gap, never a model's own opinion. Checked in this order —
 * the first that fires wins, since each is a stronger signal than the next:
 *   1. A rawSpec whose `table` is not any TableDef's real table — the model
 *      tried to compute a formula on a table describe_table never showed it.
 *   2. An invalidRef whose table part is not a SEMANTIC_LAYER table at all
 *      (as opposed to a real table with a made-up metric name — that's a
 *      dictionary miss, not a missing table, and profiling it would not help).
 *   3. closestMetrics named (the model's own "nothing fits") with no actual
 *      metric call to show for it — every call it emitted, if any, is a
 *      rawSpec workaround or nothing at all.
 */
export function detectSemanticGap(p: PlannerResult): SemanticGap | undefined {
  const declared = declaredTableNames();

  const badRawSpecTables = [
    ...new Set(p.metricCalls.map((c) => c.rawSpec?.table).filter((t): t is string => !!t && !declared.has(t))),
  ];
  if (badRawSpecTables.length) {
    return { reason: `rawSpec named a table with no TableDef (${badRawSpecTables.join(", ")})`, namedTables: badRawSpecTables };
  }

  const badRefTables = [
    ...new Set(p.invalidRefs.map((ref) => ref.split(".")[0]).filter((t): t is string => !!t && !(t in SEMANTIC_LAYER.tables))),
  ];
  if (badRefTables.length) {
    return { reason: `invalidRefs named a table not in the semantic layer (${badRefTables.join(", ")})`, namedTables: badRefTables };
  }

  const hasNamedMetricCall = p.metricCalls.some((c) => typeof c.metric === "string" && c.metric.length > 0);
  if (p.closestMetrics.length && !hasNamedMetricCall) {
    return { reason: `no fitting dictionary metric — closest: ${p.closestMetrics.slice(0, 3).join(", ")}`, namedTables: [] };
  }

  return undefined;
}

const WORD = /[a-z0-9]+/g;
/**
 * Words that say what KIND of table it is, not what it is about: the layer
 * prefixes, the grains and the entity nouns nearly every table name carries.
 * A match on one of these alone is no evidence (live 16-Sep: a question about
 * channel availability profiled bridge_drop_sku, matched only on "sku").
 */
const GENERIC_TABLE_WORDS = new Set([
  "dim", "fact", "agg", "bridge", "native", "raw", "map", "table",
  "day", "daily", "hour", "hourly", "week", "weekly", "month", "monthly",
  "sku", "skus", "store", "stores", "item", "items", "line", "lines",
]);
function words(s: string): string[] {
  const matches: string[] = s.toLowerCase().match(WORD) ?? [];
  return matches.filter((w) => w.length > 2 && !GENERIC_TABLE_WORDS.has(w));
}

/**
 * From `undeclared` (undeclared-tables.ts's list), the `max` tables most
 * likely to be the gap's real table: an exact name the gap itself mentioned
 * always wins; otherwise ranked by word overlap with the gap's table names
 * and the question text. [] when nothing overlaps at all — the caller must
 * not guess a table name with no textual basis.
 */
export function pickCandidateTables(question: string, gap: SemanticGap, undeclared: string[], max: number): string[] {
  if (!undeclared.length) return [];
  const qWords = new Set(words(question));
  const namedWords = new Set(gap.namedTables.flatMap(words));
  const named = new Set(gap.namedTables);
  const scored = undeclared
    .map((t) => {
      let score = named.has(t) ? 100 : 0;
      for (const w of words(t)) {
        if (namedWords.has(w)) score += 5;
        if (qWords.has(w)) score += 1;
      }
      return { t, score };
    })
    .filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.t.localeCompare(b.t));
  return scored.slice(0, max).map((x) => x.t);
}

/** One column, rendered with NO figures — class, grain candidacy is carried by the caller, dimension value NAMES (not counts), a placeholder flag (not a count). */
function renderColumn(c: TableProfileColumn): string {
  const bits: string[] = [c.class];
  if (c.class === "dimension" && c.topValues?.length) bits.push(`values: ${c.topValues.map((v) => v.value).slice(0, 8).join(", ")}`);
  const placeholderCount = Array.isArray(c.placeholders) ? c.placeholders.length : c.placeholders ? Object.keys(c.placeholders).length : 0;
  if (placeholderCount) bits.push("has placeholder values");
  return `  - ${c.name} (${c.type}): ${bits.join("; ")}`;
}

/** One table's profile as retryContext text — structure only: grain, date axis (a range, not a count), per-column class/values/placeholder-flag. No row count, no null rate, no distinct count, no numeric min/median/max. */
function renderProfile(p: TableProfile): string {
  const grain = p.grainCandidates.length ? p.grainCandidates.join(", ") : "a combination (no single-column grain)";
  const dateAxis = p.dateColumn ? `${p.dateColumn}, ${p.dateMin ?? "?"} → ${p.dateMax ?? "?"}` : "none";
  const header = `${p.table} — grain: ${grain}; date axis: ${dateAxis}${p.sampled ? " (profiled over a recent sample)" : ""}`;
  return [header, ...p.columns.map(renderColumn)].join("\n");
}

export interface ProfileForRetryResult {
  /** Figures-free profile text for retryContext, "" when every table failed. */
  block: string;
  /** One row per table attempted — merged into the graph's `trace` state, never into `gathered`. */
  trace: CallTraceEntry[];
}

/**
 * Profiles `tables` (already capped by the caller) in parallel, each bounded
 * by `timeoutMs` — a table that fails or times out just contributes a
 * failed trace row and no text, never throws. `step` is the plan-attempt
 * number the trace rows belong to (call-trace.ts: every call under one plan
 * attempt shares its step).
 */
export async function profileForRetry(tables: string[], top: number, timeoutMs: number, step: number): Promise<ProfileForRetryResult> {
  const attempts = await Promise.all(
    tables.map(async (table) => {
      const t0 = Date.now();
      const r = await fetchTableProfile(table, top, timeoutMs);
      return { table, ms: Date.now() - t0, r };
    }),
  );
  const trace: CallTraceEntry[] = [];
  const blocks: string[] = [];
  for (const { table, ms, r } of attempts) {
    if ("error" in r) {
      trace.push({ step, tool: "profile_table", args: table, ms, ok: false, note: clip(r.error, 300), engine: "graph" });
      continue;
    }
    trace.push({ step, tool: "profile_table", args: table, ms, ok: true, engine: "graph" });
    blocks.push(renderProfile(r));
  }
  return { block: blocks.join("\n\n"), trace };
}

/** The retryContext block planQuestion receives when a profile-guided replan runs — the gap's own reason, then the figures-free profile(s). */
export function retryContextFor(gap: SemanticGap, block: string): string {
  return (
    `A semantic-layer gap was found in the first plan (${gap.reason}). Below is a STRUCTURE-ONLY profile of the ` +
    `real table(s) most likely to cover it — columns, their kind, low-cardinality values and grain. It is metadata, ` +
    `not a data source: never cite a number from it, only use it to pick a real column/table for a rawSpec or to ` +
    `recognise which dictionary metric actually applies.\n\n${block}`
  );
}
