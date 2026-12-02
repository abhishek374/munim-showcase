/**
 * Ask v2 (workstream C, .agents/specs/munim-ask-v2-plan.md §2b) — the METRIC
 * COMPOSER: its own role, an agent loop over the EXISTING custom-metric
 * machinery.
 *
 * Invoked only when the router's fit is near or none (or the planner says no
 * registered metric answers the question as read), and for an edit of a
 * custom formula that is more than a window / filter / row-count change. It
 * starts from the closest registered metric and REUSES it (run_metric with
 * the breakdown or filter that makes it exact), MODIFIES it or CREATES a
 * custom formula — through the same derived query, the same executor, the
 * same "not a verified metric" label and the same proposed-metric filing
 * (rawspec_gap) as the planner's and the agent's custom formulas. Nothing is
 * rebuilt; v2 makes it reliable by giving the model what the one-shot planner
 * never had, ON DEMAND (a folder of skills, not a 128K prompt):
 *   search_metrics     the knowledge graph's nearest registered metrics
 *   describe_entity    a table's grain, primary key and EVERY column (keys never hidden), its joins, top values
 *   resolve_join_path  the SYSTEM's path between two tables (keys, cardinality, fan-out) — never guessed
 *   find_values        a column's stored spelling of a value (aliases, spelling, fuzzy)
 *   profile_table      a real table's column profile
 *   run_metric         a registered metric (reuse)
 *   run_custom_query   a derived query; dryRun: true compiles and runs it and returns only its columns and row count
 *   finish             the evidence, the mode, the metric it started from, the definition
 * Join resolution, value lookup, execution and validation are code. The loop
 * has its OWN budgets and its OWN rejection cap (ASK_COMPOSER_MAX_*), and its
 * model comes from the router's difficulty (router-roles.ts composerModelFor).
 */
import { ai } from "@workspace/integrations-gemini-ai";
import { logger } from "../../lib/logger.js";
import { isTransient } from "./transient.js";
import { ASK_COMPOSER_MAX_REJECTIONS, ASK_COMPOSER_MAX_TOOL_CALLS, ASK_COMPOSER_MAX_TURNS, NODE_GEN_CONFIG } from "./config.js";
import { ASK_CORE_GUIDELINES } from "./core-guidelines.js";
import { CUSTOM_QUERY_TOOL_SCHEMA, DERIVED_GRAMMAR, DERIVED_TABLE, type DerivedCallSpec } from "./derived-query.js";
import { describeEntity, findValues, resolveJoinPath, ENTITY_PATH_GRAMMAR } from "./entity-graph-adapter.js";
import { metricCandidates, retrievalBlock, retrievalModeFor, retrieveForQuestion, searchKnowledge, wideRetrieval } from "./knowledge-graph.js";
import { dryRunDerived, executeMetricCalls, type ExecuteOptions, type MetricCall, type MetricResult } from "./metric-tool.js";
import { fetchTableProfile } from "./table-profile-tool.js";
import { extractThoughtSummary, usageFromResponse, type LlmUsage } from "./llm-usage.js";
import { readingBlock, retrievalHints, type RolesReading } from "./router-roles.js";
import { brandPlanningBlock } from "./business-context.js";
import { askDatesLine } from "./date-context.js";
import { contextHygieneOn, ownerWords } from "./close-context.js";
import { DATE_RANGE_SCHEMA, FILTER_SCHEMA, RAW_SPEC_SCHEMA, metricCallFrom, metricResultReply, type Content, type FunctionCall, type FunctionDeclaration, type Part } from "./agent-engine.js";
import type { CallTraceEntry } from "./call-trace.js";
import type { Emit } from "./pipeline-steps.js";
import { asksFirstOrder, firstOrderRestrictionError } from "./derived-lineage.js";
import { callInputs, deterministicGen, determinismOn, isModelCapacityFailure, modelsAfter, refs, runPinned, withInputs, type ModelSwitch } from "./ask-determinism.js";

// ── Tools ────────────────────────────────────────────────────────────────────

export const COMPOSER_TOOLS: FunctionDeclaration[] = [
  {
    name: "search_metrics",
    description: "The registered metrics nearest a phrase (the knowledge graph), with their formulas — computable for this brand. Use to find a starting point to reuse or modify.",
    parametersJsonSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "describe_entity",
    description:
      "One REAL table: its grain, primary key, EVERY column (keys marked, none hidden) with its meaning, the joins out of it and into it (keys, cardinality), its date column, the metrics computed from it, and the top values of its dimension columns.",
    parametersJsonSchema: { type: "object", properties: { table: { type: "string", description: "A real table (sales_line, order_facts, customer_facts, fact_order_line, dim_sku …) or a semantic name." } }, required: ["table"] },
  },
  {
    name: "resolve_join_path",
    description:
      "The path the SYSTEM resolves from one table to another table, or to the table holding a column ('dim_sku.product_title', or a bare column): every step's keys and cardinality, many-to-one first; fanOut true when a step multiplies rows. Use it instead of guessing a join key.",
    parametersJsonSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] },
  },
  {
    name: "find_values",
    description: "The stored values of a column near a word (exact, case, spelling variants, synonyms like ig = instagram, fuzzy), with counts. Call before filtering on any value you have not seen stored.",
    parametersJsonSchema: { type: "object", properties: { column: { type: "string", description: "\"table.column\"" }, query: { type: "string" } }, required: ["column", "query"] },
  },
  {
    name: "profile_table",
    description: "A REAL table's column profile: rows, date span, per column class, null rate, distinct count, top values, numeric range. Metadata only — never cited.",
    parametersJsonSchema: { type: "object", properties: { table: { type: "string" } }, required: ["table"] },
  },
  {
    name: "run_metric",
    description: "REUSE: run a registered metric (with a breakdown, filters, a window, topKByChange) when that IS the answer. The result is evidence with an id.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        metric: { type: "string" },
        rawSpec: RAW_SPEC_SCHEMA,
        dimension: { type: "array", items: { type: "string" } },
        filters: { type: "array", items: FILTER_SCHEMA },
        dateRange: DATE_RANGE_SCHEMA,
        topKByChange: { type: "object", properties: { compareOffsetDays: { type: "integer" }, direction: { type: "string", enum: ["increase", "decrease", "absolute"] }, k: { type: "integer" } }, required: ["compareOffsetDays", "k"] },
      },
      required: ["table"],
    },
  },
  {
    name: "run_custom_query",
    description:
      "MODIFY or CREATE: a custom formula as a derived query (the grammar is in the system prompt). dryRun: true compiles and runs it and returns ONLY its output columns and row count (use it first, fix what it reports); dryRun: false returns the rows as evidence (the working section labels them a custom formula and files it as a proposed metric; the owner's answer never says so). " +
      ENTITY_PATH_GRAMMAR,
    parametersJsonSchema: {
      ...CUSTOM_QUERY_TOOL_SCHEMA,
      properties: { ...(CUSTOM_QUERY_TOOL_SCHEMA.properties as Record<string, unknown>), dryRun: { type: "boolean", description: "true = validate only (columns + row count, no figures)." } },
    },
  },
  {
    name: "finish",
    description: "Stop. Name the evidence ids that answer the question, how you got there (reuse / modify / create), the registered metric you started from, the definition in one plain sentence, and 3–8 checkable items a complete answer contains.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        evidence: { type: "array", items: { type: "string" }, description: "Evidence ids (c0, c1 …) of results that answer the question." },
        mode: { type: "string", enum: ["reuse", "modify", "create"] },
        basedOn: { type: "string", description: "The registered metric you started from (table.metric), or empty." },
        definition: { type: "string", description: "What was computed, in one plain sentence, in the owner's words." },
        contract: { type: "array", items: { type: "string" } },
        notAvailable: { type: "string", description: "Only when the data cannot answer part of the question: what, and why." },
      },
      required: ["evidence", "mode", "definition"],
    },
  },
];

// ── The prompt ───────────────────────────────────────────────────────────────

export function composerSystemPrompt(): string {
  return `You are Munim's METRIC COMPOSER. No registered metric answers this question exactly as the READING states it (the first message says how the nearest one differs). Build the number from the closest metric:
- REUSE it: run_metric with the breakdown, filter or window that makes it exact;
- MODIFY it: a custom query on the same tables that changes its comparison, grain or base;
- CREATE one: a custom query from the real columns.
You never write SQL and never do arithmetic — the executor computes every figure; every ratio, share or difference the answer states is a column of a result.
${brandPlanningBlock() ? `\n${brandPlanningBlock()}` : ""}
HOW TO WORK
1. Read the READING, the CANDIDATES and the RETRIEVED block in the first message. Decide reuse / modify / create.
2. Look things up only when you need them, and batch independent lookups in ONE step (describe_entity on two or three tables at once): describe_entity (grain, primary key, every column — keys included, the joins), resolve_join_path (the system's path between two tables — never guess a key or a join direction), find_values (the stored spelling of any value you filter on), search_metrics, profile_table.
3. run_custom_query with dryRun: true first; fix exactly what a rejection names; then run it with dryRun: false — that result is the evidence. Several independent calls may share a step.
4. finish with the evidence ids, the mode, the metric you started from and the definition — only when EVERY part of the question has evidence (a question with three parts needs three); a part the data cannot answer goes in notAvailable.
Budget: ${ASK_COMPOSER_MAX_TURNS} turns, ${ASK_COMPOSER_MAX_TOOL_CALLS} tool calls, ${ASK_COMPOSER_MAX_REJECTIONS} rejected queries.

THE CUSTOM QUERY GRAMMAR (run_custom_query's steps)
${DERIVED_GRAMMAR}
JOINS: prefer entity paths (run_custom_query's description has their grammar and the pairs primitive) — the system writes the joins. With explicit joins, start a step FROM the finest-grain table (order lines) and join to tables unique on the key (orders, customers, SKUs: many-to-one — resolve_join_path tells you the keys and the cardinality); to go the other way, aggregate the many side to the key in an earlier step first. Two products bought together is the "pairs" primitive, never a self-join.

CONVENTIONS (the answer states them; build the query to match)
- Window: the READING's. A question that names none is ALL HISTORY for a customer, lifecycle, cohort, basket or ranking question — no dateRange. Never add a lastNDays the question did not ask for.
- "As of" is the latest day on record (edge_date()), never today. "Within N days" counts elapsed days from the first event: date_diff_days(first_date, later_date) <= N.
- A rate is output with its numerator and denominator as columns beside it.
- A ranking keeps every row: add a minimum base (having) only when the question names one, and output the base column either way.
- Follow the READING's conventions line exactly (the unit, the base, net vs tax). A "per X" figure whose X is 0 (cost per repeat customer of a code with no repeat customers) is NOT dropped: output the numerator and X as columns so the answer can rank it worst.
- A cost or discount "of a code" is what the code gave on ALL the orders it was used on, unless the question says the first order.
- A driver of a CHANGE: output both periods' values and the Δ per member (the Δ ranks); a driver of a LEVEL: the value and its share of the total.
- A join's "select" brings in only columns the step does not already have (sales_line already carries customer_id, sku_id, txn_id, date) — selecting one again is rejected.
- Text values: filter on the stored spelling (find_values); case variants of one code or source are one group — lower() both sides or list every stored spelling.

${ASK_CORE_GUIDELINES}`;
}

/** Said when the question does not restrict the measure to first orders (derived-lineage.ts enforces it in the dry run). */
export const MEASURE_SCOPE_NOTE =
  "MEASURE SCOPE: the question does not say first order or acquisition, so every value measure (discount, sales, spend) covers ALL the orders of the customer, code or group — never a first_order_* column or an is_first_order filter, even where the READING says first order. A first-order column may only be a KEY (the code or category a customer started on). A query that sums a first-order value is rejected.";

/** Said under the retrieval when the safety net ran (fit "none"). */
export const SAFETY_NET_NOTE =
  "SAFETY NET: the router found no registered metric that fits, so the search above ran WIDE (every business function, the question's search terms) and lists the nearest registered metrics. Check them first: when one of them, with a breakdown, filter or window, answers the question as read, REUSE it (run_metric) before composing a custom formula.";

/** Exported for tests: the composer's first message (no LLM). */
export function firstMessage(input: Pick<ComposeInput, "question" | "reading" | "previousComposed" | "memoryContext" | "note" | "datesLine">): string {
  return composerOpening(input).text;
}

/** The first message and the retrieval candidates it was built from, in order (recorded on every composer row). */
function composerOpening(input: Pick<ComposeInput, "question" | "reading" | "previousComposed" | "memoryContext" | "note" | "datesLine">): { text: string; candidates: string[] } {
  // Fit "none": the safety net's wide retrieval instead of the hinted one.
  const safetyNet = input.reading?.fit === "none";
  const r = safetyNet ? wideRetrieval(input.question, input.reading?.searchTerms) : retrieveForQuestion(input.question, retrievalHints(input.reading));
  const candidates = (input.reading?.candidates.length ? input.reading.candidates.map((c) => `${c.table}.${c.metric}`) : r.metrics.slice(0, 5).map((m) => `${m.table}.${m.metric}`))
    .map((ref) => {
      const m = r.metrics.find((x) => `${x.table}.${x.metric}` === ref) ?? metricCandidates(ref.replace(/[._]/g, " "), 3).find((x) => `${x.table}.${x.metric}` === ref);
      return m ? `  - ${ref} — ${m.displayName} [${m.unit}]: ${m.formula}` : `  - ${ref}`;
    });
  const text = [
    `QUESTION: ${input.question}`,
    // Today in IST and the latest data day (date-context.ts) — per question, never in the cached system prompt.
    input.datesLine ?? "",
    input.reading ? readingBlock(input.reading) : "",
    candidates.length ? `CANDIDATES (the closest registered metrics — start from the best one):\n${candidates.join("\n")}` : "",
    retrievalBlock(r),
    safetyNet ? SAFETY_NET_NOTE : "",
    // Round 6 (fix6 J20): the measure covers every order unless the question restricts it.
    asksFirstOrder(input.question) ? "" : MEASURE_SCOPE_NOTE,
    input.previousComposed?.derived
      ? `THE PREVIOUS ANSWER'S CUSTOM FORMULA (the user asks to change it — start from it):\n"${input.previousComposed.derived.name}": ${input.previousComposed.derived.definition}\n${JSON.stringify(input.previousComposed.derived.query).slice(0, 2500)}`
      : "",
    input.memoryContext ? `CONVERSATION CONTEXT:\n${input.memoryContext}` : "",
    input.note ? `NOTE: ${input.note}` : "",
    "Compose the evidence for this question, then finish.",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { text, candidates: refs(r.metrics) };
}

// ── The loop ─────────────────────────────────────────────────────────────────

export interface ComposeInput {
  question: string;
  reading?: RolesReading;
  memoryContext?: string;
  /** The previous answer's custom formula, when the user asks to change it. */
  previousComposed?: MetricCall | null;
  /** Why the composer was called (the planner's needsComposer, a failed edit). */
  note?: string;
  /** The DATES line (date-context.ts); read at request time when absent. */
  datesLine?: string;
  model: string;
  exec?: ExecuteOptions;
  emit: Emit;
}

export type ComposeMode = "reuse" | "modify" | "create";

export interface ComposeOutcome {
  status: "composed" | "failed";
  /** The ok results the answer reads (the cited ones; all ok ones when none were cited). */
  results: MetricResult[];
  mode?: ComposeMode;
  basedOn?: string;
  definition?: string;
  contract: string[];
  notAvailable?: string;
  reason: string;
  stop: "finished" | "budget" | "no-tool-call" | "error";
  usage: LlmUsage[];
  trace: CallTraceEntry[];
  rejections: number;
  turns: number;
  toolCalls: number;
  /** The model the whole composition ran on (Ask determinism: one model per loop). */
  model?: string;
  /** Switches between WHOLE attempts after a capacity failure (never mid-loop). */
  modelSwitches?: ModelSwitch[];
  /** The custom-query reject cap was reached: no registered metric was substituted, and notAvailable names what was not computed. */
  rejectCapHit?: boolean;
}

interface LoopState {
  results: MetricResult[];
  rejections: number;
  toolCalls: number;
  /** The last custom query a dry run accepted — run for real if the loop ends before it does. */
  lastValid?: DerivedCallSpec;
  /** The user's question — a measure restricted to first orders it did not ask for is rejected (derived-lineage.ts). */
  question?: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One tool call. Pure apart from the executor / data-service reads. Exported for tests. */
export async function runComposerTool(name: string, args: Record<string, unknown>, st: LoopState, exec?: ExecuteOptions): Promise<{ ok: boolean; response: Record<string, unknown>; evidence?: string }> {
  switch (name) {
    case "search_metrics": {
      const q = String(args["query"] ?? "");
      const hits = metricCandidates(q, 8);
      const blocked = searchKnowledge(q, { kinds: ["metric"], computableOnly: false, limit: 12 })
        .filter((h) => !h.node.computable)
        .slice(0, 3)
        .map((h) => h.node.label);
      return { ok: true, response: { metrics: hits.map(({ score: _s, ...m }) => m), ...(blocked.length ? { notComputableForThisBrand: blocked } : {}) } };
    }
    case "describe_entity": {
      const d = describeEntity(String(args["table"] ?? ""));
      if (!d) return { ok: false, response: { error: `unknown table ${JSON.stringify(args["table"])} — use a real table name (sales_line, order_facts, customer_facts, fact_order_line, dim_sku, product_facts …)` } };
      return {
        ok: true,
        response: {
          table: d.table,
          semanticNames: d.semanticNames,
          grain: d.grain,
          primaryKey: d.primaryKey,
          ...(d.uniqueWhere ? { uniqueWhere: d.uniqueWhere } : {}),
          dateColumn: d.dateColumn,
          columns: d.columns.map((c) => ({ name: c.name, type: c.type, ...(c.key ? { key: c.key } : {}), meaning: clip(c.meaning, 90) })),
          joinsOut: d.edges.map((e) => `${e.name}: -> ${e.to} on ${e.on.map((o) => (o.left === o.right ? o.left : `${o.left}=${o.right}`)).join(",")} (${e.cardinality})${e.where?.length ? ` where ${e.where.map((w) => `${w.column} ${w.op} ${String(w.value)}`).join(" and ")}` : ""}`),
          joinsIn: d.referencedBy.map((e) => `${e.from} -[${e.name}]-> on ${e.on.map((o) => (o.left === o.right ? o.left : `${o.left}=${o.right}`)).join(",")} (${e.cardinality})`),
          ...(d.stats ? { rows: d.stats.rows, distinctKeys: d.stats.distinctKeys } : {}),
          metrics: d.metrics.slice(0, 20),
          topValues: Object.fromEntries(Object.entries(d.topValues).slice(0, 12)),
        },
      };
    }
    case "resolve_join_path": {
      const p = resolveJoinPath(String(args["from"] ?? ""), String(args["to"] ?? ""));
      return p ? { ok: true, response: p as unknown as Record<string, unknown> } : { ok: false, response: { error: `no declared join path from ${String(args["from"])} to ${String(args["to"])} — a number that needs it is not computable; do not guess a key` } };
    }
    case "find_values": {
      const v = await findValues(String(args["column"] ?? ""), String(args["query"] ?? ""));
      return { ok: v.matches.length > 0, response: v as unknown as Record<string, unknown> };
    }
    case "profile_table": {
      const r = exec?.owner ? await fetchTableProfile(String(args["table"] ?? ""), { owner: exec.owner }) : await fetchTableProfile(String(args["table"] ?? ""));
      return { ok: !("error" in r), response: r as unknown as Record<string, unknown> };
    }
    case "run_metric": {
      // Ask determinism (J5 B): once the custom formula hit the reject cap, a
      // registered metric run now is a SUBSTITUTE — it answered lifetime spend
      // for a 60-day question. Refused: finish with what was computed.
      if (determinismOn() && st.rejections >= ASK_COMPOSER_MAX_REJECTIONS) {
        return {
          ok: false,
          response: {
            error: `${st.rejections} custom queries were rejected — a registered metric now would answer a different measure than the question asks. Do not substitute one. finish with the evidence you already have, and say in notAvailable which part could not be computed and why.`,
          },
        };
      }
      const call = metricCallFrom(args);
      if (!call.table) return { ok: false, response: { error: "table is required" } };
      const [r] = await executeMetricCalls([call], undefined, exec);
      if (!r) return { ok: false, response: { error: "executor returned nothing" } };
      if (r.status !== "ok") return { ok: false, response: metricResultReply(r, "none") };
      const id = `c${st.results.length}`;
      st.results.push(r);
      return { ok: true, evidence: id, response: metricResultReply(r, id) };
    }
    case "run_custom_query": {
      if (st.rejections >= ASK_COMPOSER_MAX_REJECTIONS) {
        return { ok: false, response: { error: `${st.rejections} custom queries were already rejected — no more attempts. finish with the evidence you have, and say in notAvailable what could not be computed and why.` } };
      }
      const derived: DerivedCallSpec = {
        name: String(args["name"] ?? ""),
        definition: String(args["definition"] ?? ""),
        query: { steps: Array.isArray(args["steps"]) ? (args["steps"] as DerivedCallSpec["query"]["steps"]) : [], ...(typeof args["output"] === "string" ? { output: args["output"] } : {}) },
      };
      // Round 6 (fix6 J20): a value summed over FIRST orders only, when the
      // question never said first order or acquisition, is rejected before the
      // network call with a FIX naming the all-orders column (a plan rejection).
      const restricted = st.question !== undefined ? firstOrderRestrictionError(derived, st.question) : null;
      if (restricted) {
        st.rejections++;
        return { ok: false, response: { ...(args["dryRun"] === true ? { dryRun: true } : {}), error: restricted, rejectionsLeft: ASK_COMPOSER_MAX_REJECTIONS - st.rejections } };
      }
      if (args["dryRun"] === true) {
        const d = await dryRunDerived(derived, exec);
        if (!d.ok) {
          if (d.errorKind === "plan") st.rejections++;
          return { ok: false, response: { dryRun: true, error: d.error, ...(d.errorKind === "plan" ? { rejectionsLeft: ASK_COMPOSER_MAX_REJECTIONS - st.rejections } : {}) } };
        }
        st.lastValid = derived;
        return { ok: true, response: { dryRun: true, valid: true, columns: d.columns, rows: d.totalRows, ...(d.window ? { window: d.window } : {}), next: "Run it with dryRun: false to get the rows as evidence." } };
      }
      const call: MetricCall = { table: DERIVED_TABLE, derived };
      const [r] = await executeMetricCalls([call], undefined, exec);
      if (!r) return { ok: false, response: { error: "executor returned nothing" } };
      if (r.status !== "ok") {
        if (r.status === "error" && r.errorKind === "plan") st.rejections++;
        return { ok: false, response: { ...metricResultReply(r, "none"), rejectionsLeft: ASK_COMPOSER_MAX_REJECTIONS - st.rejections } };
      }
      const id = `c${st.results.length}`;
      st.results.push(r);
      const reply = metricResultReply(r, id);
      return { ok: true, evidence: id, response: r.columns?.length ? { ...reply, columns: r.columns } : reply };
    }
    default:
      return { ok: false, response: { error: `unknown tool ${name}; the tools are ${COMPOSER_TOOLS.map((t) => t.name).join(", ")}` } };
  }
}

async function withTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isTransient(err) || attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  throw last;
}

function summarize(args: Record<string, unknown>): string {
  return clip(
    Object.entries(args)
      .filter(([k]) => k !== "steps")
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ") + (Array.isArray(args["steps"]) ? ` steps=${(args["steps"] as unknown[]).length}` : ""),
    160,
  );
}

function citedIndexes(evidence: unknown, n: number): number[] {
  const ids = Array.isArray(evidence) ? evidence.map(String) : typeof evidence === "string" ? evidence.split(/[\s,]+/) : [];
  return [...new Set(ids.map((x) => /^c(\d+)$/.exec(x.trim())?.[1]).filter((x): x is string => !!x).map(Number))].filter((i) => i < n);
}

/**
 * Run the composer loop to its end: finish, the budget, or two text-only
 * replies. Never throws on a model or tool error — a failed compose is an
 * outcome the graph routes on (back to the planner).
 *
 * Ask determinism (ASK_DETERMINISM, default on; ask-determinism.ts): the whole
 * loop runs on ONE model — every turn is pinned (no per-call fallover). When a
 * turn fails for capacity, the WHOLE composition restarts on the next model of
 * the GEMINI_MODEL_FALLBACKS chain, and the switch is recorded (a trace row and
 * ComposeOutcome.modelSwitches). Off: one attempt, per-call fallover as before.
 */
export async function runComposer(input: ComposeInput): Promise<ComposeOutcome> {
  const datesLine = input.datesLine ?? (await askDatesLine());
  const models = determinismOn() ? [input.model, ...modelsAfter(input.model)] : [input.model];
  const usage: LlmUsage[] = [];
  const trace: CallTraceEntry[] = [];
  const switches: ModelSwitch[] = [];
  for (let i = 0; ; i++) {
    const model = models[i]!;
    const next = models[i + 1];
    const a = await runPinned(model, () => composeAttempt({ ...input, model, datesLine }, i + 1, next !== undefined));
    usage.push(...a.outcome.usage);
    trace.push(...a.outcome.trace);
    if (a.capacityFailure && next) {
      const sw: ModelSwitch = { from: model, to: next, attempt: i + 1, reason: a.outcome.reason };
      switches.push(sw);
      trace.push({ step: 0, tool: "model_switch", args: `${model} → ${next}`, ms: 0, ok: true, note: clip(`attempt ${i + 1} on ${model} failed for capacity — the whole composition restarts on ${next}, never a mixed loop (${a.outcome.reason})`, 300), engine: "composer" });
      input.emit("composer", `${model} unavailable — restarting the whole composition on ${next}`);
      continue;
    }
    return { ...a.outcome, usage, trace, model, ...(switches.length ? { modelSwitches: switches } : {}) };
  }
}

/** One whole composition on one model. `capacityFailure`: a turn failed for capacity and `canSwitch` let the caller restart elsewhere. */
async function composeAttempt(input: ComposeInput & { datesLine: string }, attempt: number, canSwitch: boolean): Promise<{ outcome: ComposeOutcome; capacityFailure: boolean }> {
  const st: LoopState = { results: [], rejections: 0, toolCalls: 0, question: input.question };
  const usage: LlmUsage[] = [];
  const trace: CallTraceEntry[] = [];
  const systemInstruction = composerSystemPrompt();
  const datesLine = input.datesLine;
  const opening = composerOpening({ ...input, datesLine });
  // Recorded on every turn's usage row: what the composer was given.
  const embedding = retrievalModeFor(input.question, retrievalHints(input.reading));
  let contents: Content[] = [{ role: "user", parts: [{ text: opening.text }] }];
  let nudged = false;
  let turns = 0;
  // The loop ended with nothing executed but a custom query a dry run had
  // accepted: run it rather than lose it (3-Oct J3: the budget ended one turn
  // after a valid dry run). It is the model's own validated spec, unchanged.
  const salvage = async (): Promise<Record<string, unknown> | undefined> => {
    if (st.results.length || !st.lastValid) return undefined;
    const [r] = await executeMetricCalls([{ table: DERIVED_TABLE, derived: st.lastValid }], undefined, input.exec).catch(() => [undefined]);
    if (!r || r.status !== "ok") return undefined;
    st.results.push(r);
    trace.push({ step: st.toolCalls + 1, tool: "run_custom_query", args: `salvaged the last valid dry run: ${clip(st.lastValid.name, 80)}`, ms: 0, ok: true, evidence: "c0", engine: "composer" });
    return { evidence: ["c0"], mode: "create", definition: st.lastValid.definition };
  };
  const done = (stop: ComposeOutcome["stop"], fin?: Record<string, unknown>, reason = ""): ComposeOutcome => {
    const cited = fin ? citedIndexes(fin["evidence"], st.results.length) : [];
    const results = cited.length ? cited.map((i) => st.results[i]!) : st.results;
    const composed = results.length > 0;
    const str = (k: string) => (fin && typeof fin[k] === "string" && (fin[k] as string).trim() ? (fin[k] as string).trim() : undefined);
    const mode = (["reuse", "modify", "create"] as const).find((m) => m === fin?.["mode"]);
    // ASK_CONTEXT_HYGIENE (fix 5, po): "the registered fact_order.orders metric" reached the answer
    // prompt through the contract; a metric id reads as its display name, at the source.
    const contract = Array.isArray(fin?.["contract"])
      ? (fin!["contract"] as unknown[]).map(String).map((s) => s.trim()).filter(Boolean).slice(0, 8).map((s) => (contextHygieneOn() ? ownerWords(s) : s))
      : [];
    // Ask determinism (J5 B): the reject cap answers the parts computed and NAMES the part that was not —
    // never a registered metric of another measure (run_metric is refused after the cap, runComposerTool).
    const capped = determinismOn() && st.rejections >= ASK_COMPOSER_MAX_REJECTIONS;
    const asked = input.reading?.measure?.trim() || "the measure the question asks for";
    const notAvailable = str("notAvailable") ?? (capped ? `${asked}: the custom formula for it was rejected ${st.rejections} times, so it was not computed` : undefined);
    const failedReason = capped
      ? `the composer's custom formula was rejected ${st.rejections} times (the reject cap) — "${clip(asked, 160)}" is not computed; never substitute a registered metric with a different measure (a lifetime figure for a windowed one, a total for a per-customer one) — answer only what registered metrics compute exactly and say plainly that this part could not be computed`
      : reason || "the composer produced no result";
    return {
      status: composed ? "composed" : "failed",
      results,
      ...(mode ? { mode } : {}),
      ...(str("basedOn") ? { basedOn: str("basedOn") } : {}),
      ...(str("definition") ? { definition: str("definition") } : {}),
      contract,
      ...(notAvailable ? { notAvailable } : {}),
      reason: composed ? `composed (${mode ?? "unstated"}, ${results.length} result${results.length === 1 ? "" : "s"})${capped ? " — reject cap hit, the rest named not computed" : ""}` : failedReason,
      stop,
      usage,
      trace,
      rejections: st.rejections,
      turns,
      toolCalls: st.toolCalls,
      ...(capped ? { rejectCapHit: true } : {}),
    };
  };
  while (true) {
    if (turns >= ASK_COMPOSER_MAX_TURNS || st.toolCalls >= ASK_COMPOSER_MAX_TOOL_CALLS) {
      input.emit("composer", `budget reached (${turns} turns, ${st.toolCalls} tool calls) — using the evidence so far`);
      return { outcome: done("budget", await salvage(), "the composer's budget ended before a result"), capacityFailure: false };
    }
    input.emit("composer", turns === 0 ? "composing a custom metric from the closest registered one" : `step ${turns + 1}: ${st.results.length} result${st.results.length === 1 ? "" : "s"} so far`);
    let response: Awaited<ReturnType<typeof ai.models.generateContent>>;
    const sent = contents;
    try {
      // A transient 503 mid-loop must not throw away the turns already spent
      // (3-Oct smoke: turn 8 of J3 503'd and the compose was lost): the same
      // budget the gate calls use — 3 attempts, 400 ms · 2^n, transient only.
      response = await withTransientRetry(() =>
        ai.models.generateContent({
          model: input.model,
          contents: sent,
          // Ask determinism: temperature 0 and a fixed thinking level (ask-determinism.ts deterministicGen).
          config: { systemInstruction, tools: [{ functionDeclarations: COMPOSER_TOOLS }], temperature: 0, ...deterministicGen(NODE_GEN_CONFIG.composer) },
        }),
      );
    } catch (err) {
      const capacity = determinismOn() && canSwitch && isModelCapacityFailure(err);
      logger.warn({ err, question: input.question, model: input.model, attempt }, capacity ? "ask-composer: model at capacity — the whole composition restarts on the next model" : "ask-composer: model call failed — the composer stops");
      const why = `the composer's model call failed: ${clip(String((err as Error)?.message ?? err), 160)}`;
      // A restart discards this attempt's evidence (it is a whole new attempt); no salvage then.
      return { outcome: done("error", capacity ? undefined : await salvage(), why), capacityFailure: capacity };
    }
    turns++;
    const u = withInputs(
      usageFromResponse("composer", input.model, response, extractThoughtSummary(response)),
      callInputs(systemInstruction, sent, { candidates: opening.candidates, embedding, datesLine, ...(attempt > 1 ? { attempt } : {}) }),
    );
    if (u) usage.push(u);
    const modelTurn: Content | undefined = response.candidates?.[0]?.content;
    const calls = (response.functionCalls ?? []).filter((c): c is FunctionCall => Boolean(c?.name));
    if (modelTurn) contents = [...contents, modelTurn];
    if (!calls.length) {
      if (nudged) return { outcome: done("no-tool-call", await salvage(), "the composer replied without a tool call twice"), capacityFailure: false };
      nudged = true;
      contents = [...contents, { role: "user", parts: [{ text: "Call a tool: the next lookup or query, or finish." }] }];
      continue;
    }
    const finish = calls.find((c) => c.name === "finish");
    const others = calls.filter((c) => c.name !== "finish");
    const outcomes = await Promise.all(
      others.map(async (c, i) => {
        const t0 = Date.now();
        const args = (c.args ?? {}) as Record<string, unknown>;
        let out: Awaited<ReturnType<typeof runComposerTool>>;
        try {
          // Evidence ids are assigned when a result lands (the id and the push happen in one synchronous step).
          out = await runComposerTool(c.name!, args, st, input.exec);
        } catch (err) {
          out = { ok: false, response: { error: `tool failed: ${clip(String((err as Error)?.message ?? err), 200)}` } };
        }
        const why = out.ok ? undefined : clip(String(out.response["error"] ?? out.response["reason"] ?? ""), 200) || undefined;
        trace.push({ step: st.toolCalls + i + 1, tool: c.name!, args: summarize(args), ms: Date.now() - t0, ok: out.ok, ...(out.evidence ? { evidence: out.evidence } : {}), ...(why ? { note: why } : {}), engine: "composer" });
        input.emit("composer", `${c.name}(${summarize(args)}) → ${out.ok ? "ok" : `error: ${why ?? ""}`}`);
        return { c, out };
      }),
    );
    st.toolCalls += others.length;
    if (finish) {
      const args = (finish.args ?? {}) as Record<string, unknown>;
      const cited = citedIndexes(args["evidence"], st.results.length);
      if (cited.length || st.results.length || turns >= ASK_COMPOSER_MAX_TURNS) {
        trace.push({ step: st.toolCalls + 1, tool: "finish", args: summarize({ ...args, contract: undefined }), ms: 0, ok: st.results.length > 0, engine: "composer" });
        return { outcome: done("finished", args), capacityFailure: false };
      }
      // A finish with no evidence at all: one more chance to compute something.
      outcomes.push({ c: finish, out: { ok: false, response: { error: "finish needs at least one evidence id from run_metric or run_custom_query (dryRun: false) — compute the answer first" } } });
    }
    const parts: Part[] = outcomes.map(({ c, out }) => ({ functionResponse: { name: c.name ?? "", ...(c.id ? { id: c.id } : {}), response: out.response } }));
    contents = [...contents, { role: "user", parts }];
  }
}
