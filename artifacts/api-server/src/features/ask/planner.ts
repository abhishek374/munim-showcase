/**
 * Ask Munim — planner.
 *
 * Runs BEFORE the answer call. Its job is narrow on purpose: resolve the
 * question against the real semantic layer (so the answer call isn't the
 * first and only place a metric name gets invented), decide whether it's
 * really several sub-questions, and — when the user is heading toward a
 * pulse — match it to an EXISTING registered report type rather than let the
 * answer call improvise a spec that can never actually render (pulse cards
 * are registry-driven; see report-meta.ts / report-renderer.ts).
 *
 * What this is deliberately NOT: a query-decomposition engine that issues
 * its own Data Service calls per sub-question. That's a bigger rewrite than
 * this pass calls for. Sub-questions are surfaced as guidance for the answer
 * call's single data snapshot, not executed independently.
 */
import { ai } from "@workspace/integrations-gemini-ai";
import { NOT_CAPTURED, SEMANTIC_LAYER, isComputable, rawTableName, type MetricDef, type MetricSpec } from "./semantic-layer/schema.js";
import { METRICS_REGISTRY } from "./semantic-layer/metrics-registry.js";
import { columnValuesFor, renderColumnValues } from "./column-values.js";
import { virtualDimensionsBlock } from "./semantic-layer/virtual-dimensions.js";
import { entityPopulationsBlock } from "./semantic-layer/entity-populations.js";
import { ASK_CORE_GUIDELINES } from "./core-guidelines.js";
import { logger } from "../../lib/logger.js";
import { boardSlugsToRead, renderBoardIndex, type BoardIndexEntry } from "./board-index.js";
import { metricOwnGotchas, type MetricCall } from "./metric-tool.js";
import { withPulseCardBaseline } from "./pulse-card-baseline.js";
import { normalizeNamedDayWindows, latestDataDay } from "./named-day.js";
import { askDatesLine } from "./date-context.js";
import { GEMINI_MODEL, PLANNER_MODEL, PLANNER_MODEL_TOUGH, NODE_GEN_CONFIG, ASK_PLAN_DEPENDENT_STEPS, ASK_DERIVED_QUERIES, ASK_DEFAULT_COMPARISON, ASK_METRIC_GOTCHAS } from "./config.js";
import { comparisonIntent, withDefaultComparison, type ComparisonIntent } from "./default-comparison.js";
import { DERIVED_EXAMPLE, DERIVED_GRAMMAR, DERIVED_TABLE } from "./derived-query.js";
import { isCausalQuestion } from "./answer-validator.js";
import { usageFromResponse, extractThoughtSummary, withContextSizes, contentsCharLength, type LlmUsage } from "./llm-usage.js";
import { callInputs, deterministicGen, flagSetDigest, withInputs } from "./ask-determinism.js";
import { checkNodeBudget } from "./node-budget.js";
import { planCacheEnabled, planCacheGet, planCacheKey, planCacheSet } from "./plan-cache.js";
import { isTransient } from "./transient.js";
import { brandPlanningBlock } from "./business-context.js";
import { contextHygieneOn, ownerWords } from "./close-context.js";
import { getBrand } from "../../lib/brand-profile.js";
import { legacyOr } from "./semantic-layer/brand-overlay.js";
// Subpath, not the package root: tests mock the root down to `{ ai }`.
import { modelsTriedBy } from "@workspace/integrations-gemini-ai/errors";
import type { AgentProposal } from "./propose-card.js";
import { buildRolesPlannerPrompt } from "./planner-roles.js";
import { readingBlock, type Difficulty, type RolesReading } from "./router-roles.js";
import { FOLLOW_UP_ACTIONS, type FollowUpAction, type FollowUpKind } from "./follow-up.js";

export interface ConversationTurn {
  role: "user" | "munim";
  text: string;
  /**
   * Attachment metadata persisted with this turn — replayed from object
   * storage when a resumed thread reaches the model again. The planner only
   * reads `text`; ask-service loads these into multimodal parts.
   */
  attachments?: { objectPath: string; name: string; mimeType: string; size: number }[];
}

export type Destination = "board" | "pulse" | "none";

/** What the user is actually trying to DO, inferred from the question text. */
export type Intent = "question" | "rca" | "board" | "pulse" | "table";

export interface PlannerResult {
  /** What the user wants: a plain answer, a board, a pulse, or a data table. */
  intent: Intent;
  /** Semantic-layer tables the question actually needs. */
  tables: string[];
  /** table.metricName refs, validated against the real schema — invented ones are dropped. */
  metrics: { table: string; metricName: string }[];
  /**
   * The typed metric calls to EXECUTE for this question — dimension, filters,
   * dateRange resolved. Code runs these against the data service; the answer
   * call narrates the results. This is where numbers come from now.
   */
  metricCalls: MetricCall[];
  /** table.metricName refs the model named that DON'T exist — kept for logging/eval, never shown to the user as fact. */
  invalidRefs: string[];
  /** On a dictionary miss: the closest existing metrics, for the best-effort path. */
  closestMetrics: string[];
  /** If this is really more than one question, the parts. Empty for a single-part question. */
  subQuestions: string[];
  /** Registry id (e.g. "R6") this question maps to, when a registered report
   *  fits. Computed for EVERY ask (not just pulse-context ones) — "Create a
   *  pulse from this answer" is offered on every answer card, so gating the
   *  match on arrival context made that action a guaranteed dead-end for the
   *  primary ask-from-landing journey. Null when nothing registered fits. */
  matchedRegistryId: string | null;
  /** One sentence: why this registry entry matched, or why none did. */
  matchReason: string;
  /** ASK_BOARD_INDEX: board slugs (from the BOARDS index) whose current figures the answer reads. */
  boards?: string[];
  /**
   * The ANSWER CONTRACT (15-Sep): 3–8 short, checkable items a complete answer
   * to this question must contain — entity, measure, window, comparison,
   * breakdown ("net sales, Koramangala, last 7 days", "same 7 days the week
   * before", "the change between them").
   *
   * It is a CHECKLIST, not a plan: metricCalls say what to execute, this says
   * what the finished answer has to say. The answer call self-reports coverage
   * against it (pipeline-steps.ts rule 18) and the validator checks that
   * self-report (answer-validator.ts). Costs no extra LLM call — it rides on
   * the planner's existing JSON, which is why it is worth having at all.
   *
   * The agent engine fills this from its own `set_contract` call
   * (agent-engine.ts planFromLedger), so both engines reach the answer step
   * with one shape. `[]` when the planner omitted it or the plan came from
   * anywhere but a planner call (tile edit, an empty/failed plan) — the whole
   * mechanism is then inert and the pipeline behaves exactly as it did before.
   */
  contract: string[];
  /**
   * ASK_DEFAULT_COMPARISON (default-comparison.ts): the comparison the question
   * asks for — "named" (it names its own: use exactly that), "none" (it asked
   * for none) or "default" — and the comparison calls code appended for it.
   */
  comparison?: { intent: ComparisonIntent; added: number; calls?: MetricCall[] };
  /** Token usage of the planner call — telemetry only (see llm-usage.ts). Absent when the call failed. */
  usage?: LlmUsage;
  /** The single day the question named ("on Monday" → 2026-08-03), resolved
   *  in code against the data edge (named-day.ts). The RCA engine and the
   *  anomaly gate judge this day whichever call is the primary — a planner
   *  that adds a 14-day series for the trend chart no longer widens the
   *  investigation to a fortnight. */
  namedDay?: string;
  /**
   * The agent engine's write-tool proposal (propose_card, agent-engine.ts
   * planFromLedger), carried to finalizeStep. Never set by the planner, so a
   * workflow-engine plan never has one.
   */
  proposal?: AgentProposal;
  /**
   * Value-discovery prompt-time instructions (16-Sep, workflow-value-discovery.ts,
   * ASK_VALUE_DISCOVERY), one self-contained line each, rendered verbatim
   * into the PLANNER block (plannerContextBlock). Two shapes:
   *  - a clarifying question for a filter value that is AMBIGUOUS on a
   *    non-SKU column, or BORDERLINE-scored anywhere: several plausible real
   *    values, or one too-close-to-confident-to-guess — the metric call
   *    that carried it is dropped from `metricCalls` by the same hook, so
   *    nothing computes a figure for a value nobody confirmed.
   *  - (17-Sep, answer-first) for the SKU multi-candidate case, the real
   *    product NAME behind each sku_id the answer is about to gather real
   *    figures for ("sku-candles-01 = the soy candle... refer to each by
   *    name, NEVER by id") — metric calls ARE run here, this line exists
   *    only to keep ids out of the model's own prose (finalize()'s
   *    deterministic redaction guard, buildAmbiguousSkuDisclosure's own
   *    caller, is the guarantee; this line is the first line of defence).
   * `undefined`/`[]` — the normal case — is inert, exactly as an absent
   * `contract` was before 15-Sep.
   */
  valueDiscoveryNotes?: string[];
  /**
   * Deterministic answer-first disclosures (17-Sep-2026,
   * ask-value-discovery-answer-first): sentences graph.ts's `answer` node
   * APPENDS verbatim to `result.answer`, after the LLM writes it — never
   * left to the model to remember or reword. The one producer today
   * (workflow-value-discovery.ts) is a single APPROXIMATE (non-exact)
   * confident match — substituted and answered normally, plus a plain-words
   * line saying what was matched and why ("I read 'Koramangla' as
   * Koramangala — the closest store name match."). The SKU multi-candidate
   * table is a SEPARATE mechanism (buildAmbiguousSkuDisclosure, called
   * straight from `state.gathered` in graph.ts's `answer` node) because it
   * needs EXECUTED figures this plan-time array doesn't have yet.
   * `undefined`/`[]` is inert, same convention as `valueDiscoveryNotes`.
   */
  valueDiscoveryDisclosures?: string[];
  /**
   * ASK_ROLES (router-roles.ts): the router's reading of the question —
   * window, grain, measure, driver, registered fit. Rendered into the PLANNER
   * block of the answer prompt so the answer states the reading it answers.
   */
  reading?: RolesReading;
  /** ASK_ROLES: the planner found no registered metric that answers the question as read — what is missing (routes to the metric composer). */
  needsComposer?: string;
  /**
   * ASK_ROLES, 4-Oct-2026 (decision 4): this turn follows up on the previous
   * answer — the router's kind, the planner's decision (followUpAction) and,
   * for a check, the data and value checks code ran (follow-up.ts). Rendered
   * into the PLANNER block the answer reads.
   */
  followUp?: { kind: FollowUpKind; action?: FollowUpAction; checks?: string[] };
}

/** ASK_ROLES: what the roles planner reads after its static prompt, and the difficulty the router judged. */
export interface PlannerRoles {
  block: string;
  difficulty?: Difficulty;
  /** 4-Oct-2026: the router's follow-up kind, when the block carries a FOLLOW-UP section. */
  followUpKind?: FollowUpKind;
  /** Ask determinism: the retrieval the block was built from (candidates in order, the retrieval mode) — recorded on the plan's usage row. */
  record?: { candidates: string[]; embedding: string };
}

function emptyResult(matchReason = "planner unavailable"): PlannerResult {
  return {
    intent: "question",
    tables: [],
    metrics: [],
    metricCalls: [],
    invalidRefs: [],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason,
    contract: [],
  };
}

/**
 * Real column names of `t` already visible to the planner some OTHER way —
 * a declared dimension, or named by one of the table's own metric specs
 * (walking ratio numerator/denominator, preAggregate.groupBy, standing
 * filters). Anything in `t.columns` NOT in this set is a column the planner
 * could only reach by guessing its name from prose — see semanticIndex().
 */
function coveredColumns(t: (typeof SEMANTIC_LAYER.tables)[string]): Set<string> {
  const covered = new Set<string>(t.dimensions);
  const walk = (s: MetricSpec): void => {
    if (s.kind === "simple") {
      covered.add(s.column);
      for (const c of s.preAggregate?.groupBy ?? []) covered.add(c);
      for (const f of s.filters ?? []) covered.add(f.column);
    } else if (s.kind === "ratio") {
      walk(s.numerator);
      walk(s.denominator);
    }
  };
  for (const m of t.metrics) walk(m.spec);
  return covered;
}

/**
 * The metric list's tag for a metric the executor will refuse. Legacy: the
 * bare "[NOT COMPUTABLE]" it always was. Brand mode: the unblocker too, in
 * short ("[NOT COMPUTABLE — needs: Unit costs are entered for 71% of sales;
 * needs 95%]"), so the planner can route the question honestly up front —
 * the 2-Oct brand eval saw it plan around a gated margin with raw cost
 * columns because the list said only that the metric was missing, not why.
 */
export function notComputableTag(m: MetricDef): string {
  if (!getBrand() || m.spec.kind !== "not_computable") return " [NOT COMPUTABLE]";
  const why = shortUnblocker(m.spec.unblockedBy);
  return why ? ` [NOT COMPUTABLE — needs: ${why}]` : " [NOT COMPUTABLE]";
}

/** An unblocker cut to one short clause (≤ 90 chars, at a word boundary). */
export function shortUnblocker(text: string | undefined, max = 90): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > 40 ? cut.slice(0, at) : cut).replace(/[;,.:\s—-]+$/, "")}…`;
}

/** Exported so the prompt block can be inspected/diffed without a Gemini call. */
export function semanticIndex(): string {
  // The complete summary layer, passed WHOLE — table use_when rules, declared
  // dimensions, date columns, and every metric name with computability. At 12
  // tables this is small enough that full-scan-in-prompt beats any retrieval
  // machinery; only column-level detail is selectively injected later.
  // Dedup across the WHOLE block: the same value list belongs to several
  // semantic tables (the 8 PilotStore categories are a column of five of them),
  // and printing it once per table roughly doubled this block's token cost for
  // zero new information. First occurrence prints the values; every later one
  // points at it by name, which the model reads just as well. Keyed on the
  // exact rendered list, so two columns that merely share a NAME but not the
  // values (`reason` on stock_movement vs fact_price_change) each print their
  // own. Deliberately local to this call, never module-level: a cache that
  // survived between calls would make the SECOND planning prompt differ from
  // the first and defeat the prefix caching the prompt is ordered for.
  const shownAs = new Map<string, string>();
  const tables = Object.values(SEMANTIC_LAYER.tables)
    .filter((t) => !t.hidden)
    .map((t) => {
      const metrics = t.metrics
        .map(
          (m) =>
            `${t.name}.${m.name} — ${m.displayName}${isComputable(m) ? "" : notComputableTag(m)}${
              // A dimension only THIS metric's registry function understands
              // (e.g. "period" on the *_by_period web-flow metrics) — not in
              // the table's own dimensions list above because no other
              // metric on the table accepts it. See MetricDef.extraDimensions.
              m.extraDimensions?.length
                ? ` (dimension=[${m.extraDimensions.map((d) => `'${d}'`).join(", ")}] only on this metric)`
                : ""
            }${ASK_METRIC_GOTCHAS ? metricOwnGotchas(t, m) : ""}`,
        )
        .join("\n    ");
      // A column's legal values, inline wherever that column is named. A
      // filter value is guessed from prose exactly the way a column name is
      // — "price changes due to a promotion" became reason = "promotion"
      // against real values seasonal_markdown/promotional/cost_increase/
      // correction (9-Sep). That used to come back as `value: null`, i.e. a
      // legitimate-looking "no data"; it is now a plan error
      // (metric-tool.ts checkFilterValues), but an error the planner never
      // has to hit is worth more than one it can retry out of, and the whole
      // list costs a few dozen tokens.
      //
      // The list is a DECLARED enumValues contract where someone typed one,
      // and otherwise the values auto-discovered from the real data for any
      // low-cardinality plain string column (column-values.ts) — same
      // treatment either way, since from the planner's side "these are the
      // values that exist" is the same fact. Virtual dimensions are NOT
      // rendered here; virtualDimensionsBlock() already lists their values.
      const enumOf = (name: string): string => {
        const cv = columnValuesFor(t, name);
        if (!cv) return "";
        const key = `${cv.source}:${JSON.stringify(cv.values)}`;
        const seen = shownAs.get(key);
        if (seen) return renderColumnValues(cv, seen);
        shownAs.set(key, `${t.name}.${name}`);
        return renderColumnValues(cv);
      };
      const dims = t.dimensions.length
        ? `dimensions: ${t.dimensions.map((d) => `${d}${enumOf(d)}`).join(", ")}`
        : "no dimensions";
      const dateCol = t.dateColumn ? `date column: ${t.dateColumn}` : "no time axis";
      // A column not named by ANY declared dimension or metric is one the
      // planner can only reach by guessing from prose (9-Sep, found live:
      // "average unit cost of SKUs" guessed both the semantic name
      // "products" as the rawSpec table AND, before this fix, the wrong
      // column). First cut of this fix only covered tables with ZERO
      // metrics — wrong scope: fact_order_line has plenty of metrics but
      // still 400'd on `mrp`/`list_price` (join-target columns no metric
      // ever names) before that was fixed elsewhere. The real boundary is
      // per-COLUMN, not per-table — a table can have both well-covered
      // columns (safe to reference by metric name) and gap columns (only
      // reachable via a guessed rawSpec). List only the gap, since most
      // tables' important columns are already named by a metric or
      // dimension and repeating those here would be a full per-table dump
      // on every table, every call.
      const covered = coveredColumns(t);
      const gapCols = t.columns.filter((c) => !covered.has(c.name));
      const realTable = t.realSource ? rawTableName(t.realSource) : null;
      const realCols = gapCols.length
        ? `\n    real table for rawSpec "table" (NOT "${t.name}"): ${realTable ?? "none"}\n    other real columns (not named by any metric/dimension above — only reachable via rawSpec): ${gapCols.map((c) => `${c.name} (${c.type})${enumOf(c.name)}`).join(", ")}`
        : "";
      // The data layer, one bracket per table: which layer this is, what it is
      // built from and how often it moves — so the planner can pick the
      // aggregate for cost and know which lower layer holds the same measure
      // when freshness matters (DataLayer, schema.ts).
      const layerTag = `[${t.layer}${t.derivedFrom?.length ? ` ← ${t.derivedFrom.join(", ")}` : ""}${t.refresh ? `; refresh ${t.refresh}` : ""}]`;
      // S3 (15-Sep): the interview fields, when a table declares them — the
      // always-on filter, the traps, and two or three questions phrased the way
      // an owner asks them (a phrasing anchor for this table).
      const context =
        (t.alwaysFilter ? `\n    ALWAYS FILTER: ${t.alwaysFilter}` : "") +
        (t.gotchas?.length ? `\n    GOTCHAS: ${t.gotchas.join(" · ")}` : "") +
        (t.sampleQuestions?.length ? `\n    ASK IT LIKE: ${t.sampleQuestions.map((q) => `"${q}"`).join(" · ")}` : "");
      return `  ${t.name} ${layerTag} (${dims}; ${dateCol})\n    USE WHEN: ${t.useWhen}${context}${metrics ? "\n    " + metrics : ""}${realCols}`;
    })
    .join("\n");
  return `${tables}\n\n  NOT CAPTURED ANYWHERE (say so plainly if asked):\n${NOT_CAPTURED.map((n) => `    - ${n}`).join("\n")}\n\n  ${CLOSEST_FIGURE_PLAN}`;
}

/**
 * Closest figure (founder, 19-Nov-2026): "has my visitor count changed?" with no
 * visitor data should still answer with what IS recorded. When the question asks
 * for something no table holds, the plan also fetches the one nearest real
 * measure over the same window, so the answer has a figure to offer as a stand-in.
 */
/** ASK_BOARD_INDEX: the plan field for board reads; appended to the system prompt only when the turn carries the BOARDS index. */
export const BOARDS_PLAN_FIELD =
  'BOARD READS: the question turn lists the user\'s BOARDS. Add "boards": ["<slug from that list>", ...] to the JSON: at most 3, [] when none. For a general question about how the business is doing, what needs attention or what to worry about, list the boards that cover it (sales first, then products and stock) AND still plan the headline metric calls the answer needs for the latest period and its comparison. For a question one tile answers directly, list that board. A question about one specific measure, window or entity needs no board.';

export const CLOSEST_FIGURE_PLAN =
  "WHEN THE ASKED-FOR THING IS NOT RECORDED (the list above, or no table or column holds it): keep it in the contract (the answer says it is not available), and ALSO plan the ONE nearest real measure over the same window and comparison the question used: the figure that speaks to the same worry (visitors not recorded: orders or sessions; margin with no cost data: net sales and discounts; follower growth: nothing close, plan none). One extra call at most. Never plan it as the thing asked.";

/** Exported (with buildPlannerPrompt) for scripts/prompt-anatomy.ts — the per-section token ledger of what the planner sees. */
export function registryIndex(): string {
  return Object.values(METRICS_REGISTRY)
    .map((r) => {
      const metrics = r.metrics.map((m) => `${m.table}.${m.metricName}`).join(", ");
      return `  ${r.id} "${r.name}" (${r.vizType}, ${r.cadence}): ${r.shortDescription} — metrics: ${metrics}`;
    })
    .join("\n");
}

/**
 * ASK_DEFAULT_COMPARISON (default-comparison.ts): the planner READS whether
 * the question names a comparison; code builds the default one. Spliced into
 * the static prompt only with the flag on.
 */
export const DEFAULT_COMPARISON_RULE = `ALSO RETURN "comparison": "named" | "none" | "default" — what the question asks of a comparison.
"named": the question names what to compare with ("vs last week", "compared with September", "than the same day last week", a target, a baseline, growth or change since a date) — plan exactly that comparison and nothing more.
"none": the question asks for no comparison ("no comparison", "just the number"), OR it names no period at all ("what are the main reasons customers return products", "which two products sell together") — a window you choose yourself is not a period the owner asked about.
"default": anything else, e.g. "net sales yesterday", "orders last week", "net sales last month" (a window is not a comparison). Do NOT plan a comparison call yourself for "default": code adds the same-units one (a per-day average or the same ratio over the trailing 7 or 30 days, or the previous period).`;

/**
 * T7 (ASK_PLAN_DEPENDENT_STEPS): the one rule that lets a plan filter a step
 * by an earlier step's rows — the smallest slice of query decomposition that
 * keeps every id substitution and every number in the executor (the header
 * above still holds: the planner emits calls, it never executes or copies
 * results). Spliced into the static prompt ONLY when the flag is on, right
 * after the RANKING BY CHANGE rule it builds on, so the prompt everyone runs
 * today is byte-identical with the flag off (planner-dependent-steps.test.ts).
 */
export const DEPENDENT_STEPS_RULE =
  '- DEPENDENT STEPS ("the X of the top/bottom/those N Y" — "days of cover of the 5 SKUs whose sales grew the most", "average bill value at the 3 stores with the most bills", "which categories do the top 10 customers buy") are TWO calls, and the second is filtered by the FIRST\'s rows IN THE EXECUTOR — never by ids you copy into an "in" list, however few. Step 0 is the ranking call and must bound its own rows: "topKByChange" with k, or a rawSpec with "preAggregate": {"groupBy": ["<entity id column>"], "topK": {...}} plus "dimension": ["<the same entity id column>"] (a plain breakdown returns EVERY entity, so step 1 would then cover all of them). Step 1 is the measure call with "filters": [{"column": "<entity id column>", "op": "in", "valueFrom": {"call": 0, "column": "<the same column>"}}] and NO "value" — "call" is the 0-based index of the earlier call in THIS metricCalls list (it must come first), "column" the dimension column of that call\'s rows. The executor runs step 0, reads the ids off its rows (at most 500), substitutes them and only then runs step 1; if step 0 returns no rows, step 1 returns empty rather than the whole table. The two calls may be on different tables, and EACH STEP CARRIES ITS OWN dateRange: step 0 the window the ranking is stated over, step 1 the window the measure is asked for — "yesterday\'s net sales at the 3 stores that sold the least over the last 7 days" ranks on {"lastNDays": 7} and measures on {"lastNDays": 1}; never give both steps the measure\'s window. Worked example, "days of cover of the 5 SKUs whose net sales grew the most in the last 30 days": [{"table": "sales_sku_day", "metric": "sku_net_sales", "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}, "topKByChange": {"compareOffsetDays": 30, "direction": "increase", "k": 5}}, {"table": "v4_inventory_snapshot", "metric": "days_of_cover", "dimension": ["sku_id"], "filters": [{"column": "sku_id", "op": "in", "valueFrom": {"call": 0, "column": "sku_id"}}]}].';

/**
 * ASK_DERIVED_QUERIES (2-Oct-2026, derived-query.ts): the custom-formula /
 * free-join rule. Spliced in after the dependent-steps rule; with the flag
 * `off` the prompt is byte-identical to before (planner-derived.test.ts).
 */
export const DERIVED_RULE =
  '- A CUSTOM FORMULA OR FREE-FORM JOIN — a measure the user DEFINES ("define X as …", "\'X\' = A ÷ B"), a ratio whose numerator is a condition on rows ("net sales from discounted lines ÷ net sales"), a daily-then-monthly two-stage figure, an ORDER SEQUENCE (first / second order, days between orders, what customers bought later), orders or customers that CONTAIN or DO NOT CONTAIN something, or a join between two facts — is ONE call with "derived" instead of "metric"/"rawSpec". Filtering LINES by a category is a different number from "orders that contain the category": it keeps only those lines, not the whole orders — use derived for the order-level question. ' +
  `Grammar: ${DERIVED_GRAMMAR} ` +
  `Worked example, "how much bigger is an order that contains <a category> than one without": ${DERIVED_EXAMPLE}. ` +
  'Every ratio, share or difference the answer states is a "select" column of the result, never left to the answer. Never answer "not available", and never approximate with line-level filters, while the real columns to compute it exist. The working section says it is a custom formula, not a verified metric (the answer does not); the app offers to save it as a draft metric.';

// The STORES block's worked example: a legacy store in legacy mode, the brand's
// first store with a brand folder, so another brand never reads a PilotStore name.
const STORE_EXAMPLE = (): string => {
  const s = getBrand()?.brand.stores[0];
  return s ? `"${s.name}", still filters on its store_id, e.g. "${s.id}"` : `"Malleshwaram", still filters on its store_id, e.g. "s6"`;
};

export function buildPlannerPrompt(
  destination: Destination,
  storeList: string,
  memoryContext?: string,
  retryContext?: string,
  /**
   * T11 (ASK_UPLOAD_TABLES): the ATTACHED TABLES block for a turn whose
   * conversation carries a registered CSV/XLSX (upload-tables.ts
   * uploadTablesBlock). Placed right after STORES so the planner reads the
   * user's own tables beside the fixed ones; a turn with uploads is
   * context-bearing and never served from the plan cache, and the prompt
   * without one is byte-identical to before this parameter existed.
   */
  uploadBlock?: string,
): string {
  return `You are the planning step for Munim, a retail-analytics WhatsApp assistant.
Given the user's question and conversation so far, resolve it against the real
data model BEFORE anyone writes an answer.

${ASK_CORE_GUIDELINES}

${brandPlanningBlock()}STORES (the ONLY valid store_id values — a question naming a store by its
display name, e.g. ${STORE_EXAMPLE()}.
Never guess a store_id from the name — every real one is listed here):
${storeList}
${uploadBlock ? `\n${uploadBlock}\n` : ""}
SEMANTIC LAYER (the only tables/metrics that exist):
${semanticIndex()}

${virtualDimensionsBlock()}

${entityPopulationsBlock()}

SUMMARY ROWS ARE EXTRA CALLS, NOT STORED ROLLUPS. When the user wants a
total, running average, MTD/QTD callout, or "add a total row" on a breakdown,
plan ADDITIONAL metric calls on the same slice — nothing needs to be
pre-computed, every call executes fresh:
- window TOTAL: the same metric call with NO time dimension over the window
  (e.g. dateRange {"lastNDays": 365}, dimension ["channel"] for per-channel
  L12M totals);
- average of buckets (e.g. monthly running average): a rawSpec call that
  sums each bucket first, then averages the buckets. Worked example — the
  L12M average monthly net sales per channel:
  {"table": "v4_trading_day",
   "rawSpec": {"table": "agg_trading_day", "aggregation": "AVG",
               "column": "net_sales_inr",
               "preAggregate": {"groupBy": ["month"], "aggregation": "SUM"}},
   "dimension": ["channel"], "dateRange": {"lastNDays": 365}}
Never skip these calls on the assumption a rollup row must already exist —
if the user asked for a summary row and you don't plan its call, the answer
cannot show it.

REGISTERED PULSE REPORT TYPES (the ONLY cards a pulse can send — match against these):
${registryIndex()}

Respond with exactly this JSON shape, no extra keys:
{
  "intent": "<question | rca | board | pulse | table — what the user is trying to DO, from THIS question's text alone, never inherited from earlier turns (a follow-up that asks to SHOW/list/compare data is 'question' even when the previous turn was a root-cause investigation). 'rca' = root-cause: why did X change, what's driving Y, what's behind Z, how much did X contribute (triggers a real dimension-scan investigation). 'make me a board of X' is board intent even in a plain chat. Default: question>",
  "tables": ["<semantic layer table name>", ...],
  "metrics": [{"table": "<table>", "metricName": "<metric>"}, ...],
  "metricCalls": [
    {"table": "<semantic table>", "metric": "<BARE dictionary metric name only, e.g. daily_sales — never prefix it with the table name, the table field above already carries that. ALWAYS prefer this over rawSpec>",
     "dimension": ["<valid dimension column, only if a breakdown is needed>"],
     "includeZeros": <true ONLY for a "which X had none/never/zero" question — see the ENTITIES WITH NO ROWS block. Omit otherwise.>,
     "populationFilters": [{"column": "<col on the dimension table>", "op": "eq|in", "value": "<val>"}],
     "filters": [{"column": "<col>", "op": "eq|gte|lte|lt|gt|in|contains|is_null|is_not_null", "value": "<val — OMIT for is_null/is_not_null>"}],
     "dateRange": {"lastNDays": 1} | {"lastNDays": 1, "offsetDays": 7} | {"mtd": true} | {"calendarMonths": 1} | {"calendarMonths": 1, "offsetMonths": 1} | {"start": "YYYY-MM-DD", "end": "YYYY-MM-DD"} | {"start": "YYYY-MM-DD", "end": "YYYY-MM-DD", "offsetDays": 7} | null,
     "topKByChange": {"compareOffsetDays": <days to shift the comparison window back>, "direction": "increase|decrease|absolute", "k": <how many>} — ONLY for "which N grew/fell the most" questions, see the rule below},
    ...
  ],
  "closestMetrics": ["<table.metric — ONLY when no dictionary metric fits: the nearest existing ones>", ...],
  "subQuestions": ["<if this is really N questions, the parts. [] if it's one question>", ...],
  "matchedRegistryId": "<registry id like R6, or null if none of the registered report types fit. A report only fits if its scope FULLY covers what was asked — a single-store report does NOT fit a question naming or implying multiple stores, even if one of those stores matches. Partial coverage is not a match: use null and explain the gap in matchReason.>",
  "matchReason": "<one sentence>"
}

metricCalls rules:
- These get EXECUTED against real data; the answer is written from their results. Emit one call per number the answer needs (1-6 calls typical).
- Use dictionary metrics. Only if genuinely nothing fits, COMPOSE a formula: emit a call with "rawSpec": {"table": "<REAL csv table>", "aggregation": "SUM|COUNT|AVG|COUNT_DISTINCT|MEDIAN|MAX|P<n>", "column": "<real column>"} instead of "metric", and list the gap in closestMetrics. A missing dictionary metric is NEVER a reason to answer "not available" when a rawSpec over real columns can compute it — the answer will disclose the formula.
- A RATE OR RATIO no dictionary metric covers ("returns per order", "discount per unit") is "divideBy": {"column": "<real column>", "aggregation": "SUM|COUNT|AVG|..."} added to the rawSpec — the numerator's own aggregation/column over the denominator's, same filters/groupBy/dateRange, computed safely in the executor (a zero denominator returns null, never an error you have to guard against). Not combinable with preAggregate. A grouped rawSpec with no topK is capped to a few thousand rows, biggest first, and the result says so when it happens — add a topK or a filter rather than assume a capped result is the whole breakdown.
- SNAPSHOT TABLES ("right now", "currently", stock on hand) are a series of daily snapshots, so a windowed SUM adds several snapshots together. For inventory_snapshot (v4_inventory_snapshot) add "latestOnly": true to the rawSpec — it keeps only the latest snapshot inside the window (as of the window end, or the latest the table has when there is no dateRange). Worked example, capital in stock aged over 60 days by store right now: {"table": "v4_inventory_snapshot", "rawSpec": {"table": "inventory_snapshot", "aggregation": "SUM", "column": "stock_value_inr", "latestOnly": true, "filters": [{"column": "days_since_last_sale", "op": "gt", "value": 60}]}, "dimension": ["store_id"]}. The pre-shaped v4_inventory_current already IS the latest snapshot rolled up — prefer its metrics when they fit.
- PERCENTILES are a real aggregation, not something to approximate or refuse: "P<n>" for any n from 1 to 99 — P50 (identical to MEDIAN), P75, P90, P95, P99 — interpolated, the same convention MEDIAN uses, and usable as the outer OR the preAggregate stage. Use it whenever the question names a percentile, a "top/bottom X%" cut, or a tail ("the biggest 10% of bills"). Worked example, the 90th-percentile ONLINE order value over the last 30 days (per-bill total first, then the percentile across bills — exactly how median_bill_value is defined, with P90 in place of MEDIAN): {"table": "sales_line", "rawSpec": {"table": "sales_line", "aggregation": "P90", "column": "net_sales_inr", "preAggregate": {"groupBy": ["txn_id"], "aggregation": "SUM"}}, "filters": [{"column": "store_id", "op": "eq", "value": "web"}], "dateRange": {"lastNDays": 30}}. Never answer "percentiles aren't available", and never substitute an average or a median for a percentile that was actually asked for.
- TEXT MATCHING is a real filter op: "contains" is a case-insensitive SUBSTRING test, applied server-side, so a "with X in the name/title/query" ask is ONE filtered call — never pull every row and sift them yourself. Worked example, how many SKUs have "gift" in the name: {"table": "products", "rawSpec": {"table": "dim_sku", "aggregation": "COUNT_DISTINCT", "column": "sku_id"}, "filters": [{"column": "sku_name", "op": "contains", "value": "gift"}, {"column": "is_current", "op": "eq", "value": true}]}. It is a plain substring — no wildcards, no regex — so pass the bare word, not "%gift%" or ".*gift.*". For an EXACT value use "eq"; for a set of exact values use "in".
- MISSING VALUES are a real filter op: "is_null" and "is_not_null" take NO "value" field at all (any value you send is ignored). Worked example, how many current SKUs have no licensed character tie-in: {"table": "products", "rawSpec": {"table": "dim_sku", "aggregation": "COUNT_DISTINCT", "column": "sku_id"}, "filters": [{"column": "character_ip", "op": "is_null"}, {"column": "is_current", "op": "eq", "value": true}]}. Use these for "unassigned", "missing", "blank", "not set", "has no X" — never an "eq" against "", "null", "none" or 0, which are different things and will silently match nothing.
- A filter or dimension column that lives on a DIFFERENT but related table (e.g. filtering fact_order_line by products.list_price, or v4_inventory_snapshot by dim_sku.mrp) is NOT a reason to give up. The executor resolves a one-hop join for you automatically — ALWAYS attempt the call (named metric or rawSpec) with that filter/dimension column exactly as if it belonged to the base table. Never reason "this join hasn't been executed yet" or "this requires a join that isn't available" as grounds to emit zero metricCalls — that join capability already exists; the only way to find out it's insufficient is to try the call and read back the executor's own error.
- An aggregate ACROSS entities ("average of the stores", "median store sales", "best store's total", "average category's sales") needs TWO stages: add "preAggregate": {"groupBy": ["<entity column>"], "aggregation": "SUM"} to the rawSpec and put the outer step in "aggregation" — e.g. average store sales = per-store SUM first, then AVG. A single-stage AVG(sales column) would average raw rows, which is a DIFFERENT number. The rawSpec "column" may be a DICTIONARY METRIC NAME of that table when you mean that metric per entity — the executor expands it to the metric's own real column and standing filters, so the inner stage IS that metric. Worked example, average category's sales yesterday: {"table": "order_lines", "rawSpec": {"table": "order_lines", "aggregation": "AVG", "column": "category_sales", "preAggregate": {"groupBy": ["category"], "aggregation": "SUM"}}, "dateRange": {"lastNDays": 1}}. Only a plain simple metric can be named this way — a ratio or registry metric has no single column; call those with "metric" instead.
- A condition on a PER-GROUP TOTAL, not a raw row ("orders above ₹2000", "customers who spent over ₹5000", "SKUs that sold more than 50 units") is a HAVING, a THIRD distinct shape — never approximate it by filtering raw rows on the final column (that filters lines, not orders/customers, and is a different, wrong number), and never refuse for lack of a grammar primitive — it exists: add "preAggregate": {"groupBy": ["<entity id column, e.g. order_id>"], "having": {"column": "<column the condition is really about>", "aggregation": "SUM|COUNT|AVG|MAX", "op": "gt|gte|lt|lte|eq", "value": <number>}}. The outer "aggregation"/"column" on the rawSpec then runs over every ROW belonging to a qualifying group — it does NOT have to be the same column the having condition checked. Do not also send "aggregation" inside preAggregate; it is unused here. Worked example, total discount on orders above ₹2000 online, last 7 days: {"table": "fact_order_line", "rawSpec": {"table": "fact_order_line", "aggregation": "SUM", "column": "discount_inr", "preAggregate": {"groupBy": ["order_id"], "having": {"column": "net_sales_inr", "aggregation": "SUM", "op": "gt", "value": 2000}}}, "dateRange": {"lastNDays": 7}}.
- TOP-K FEEDING A FURTHER AGGREGATE ("total sales of the top 5 SKUs by units sold", "total spend of the top 10 customers by order count", "how much do the worst 3 categories cost us") is a FOURTH shape, and the ranking must happen in the executor — do NOT plan a plain dimensioned call and sort the entities yourself in the answer. That only works for a handful of entities (${legacyOr("11 stores", "a few categories")}); for ~120 SKUs or thousands of customers it returns every entity's row and the ranking becomes unreliable. Add "preAggregate": {"groupBy": ["<entity id column>"], "topK": {"column": "<column the RANKING is by>", "aggregation": "SUM|COUNT|AVG|COUNT_DISTINCT|MEDIAN|MAX", "direction": "desc", "k": <N>}} to the rawSpec. The groups are ranked by topK's aggregate, the best k survive ("asc" for the worst k), and the rawSpec's OWN "aggregation"/"column" then runs over every ROW belonging to a surviving group — it is normally a DIFFERENT column from the one that ranked them, which is the whole point. Do not also send "aggregation" inside preAggregate; it is unused here. Worked example, total sales of the top 5 SKUs by units sold over the last 30 days: {"table": "fact_order_line", "rawSpec": {"table": "fact_order_line", "aggregation": "SUM", "column": "net_sales_inr", "preAggregate": {"groupBy": ["sku_id"], "topK": {"column": "ordered_quantity", "aggregation": "SUM", "direction": "desc", "k": 5}}}, "dateRange": {"lastNDays": 30}}. Second worked example, total spend of the top 10 customers by order count: {"table": "fact_order_line", "rawSpec": {"table": "fact_order_line", "aggregation": "SUM", "column": "net_sales_inr", "preAggregate": {"groupBy": ["customer_id"], "topK": {"column": "order_id", "aggregation": "COUNT_DISTINCT", "direction": "desc", "k": 10}}}}. The groupBy/topK/having columns are REAL COLUMNS of the rawSpec table, so use the "other real columns" list for that table, not only its curated dimensions. When the question also wants to SEE which entities those were, plan a SECOND call with the same rawSpec plus "dimension": ["<the same entity id column>"] — that returns the surviving entities one row each. Never answer "not available" for a top-K question: this grammar computes it.
- A RUNNING TOTAL ("cumulative", "running total", "to date, day by day", "how it built up") is "cumulative": true on a call that ALREADY has the time dimension — it is not a different metric and never needs a rawSpec. The executor running-sums the series it returns, so each row's "value" becomes the total UP TO that row and "period_value" keeps that row's own figure. Worked example, cumulative online net sales over the last 10 days: {"table": "v4_trading_day", "metric": "net_sales", "dimension": ["date"], "filters": [{"column": "channel", "op": "eq", "value": "online"}], "dateRange": {"lastNDays": 10}, "cumulative": true}. Needs exactly ONE dimension.
- A MOVING / ROLLING AVERAGE ("7-day moving average", "rolling 4-week average", "smoothed trend") is "rollingWindow": N on a call that already has the DAY dimension — N is the window length in days, NOT the number of days to show, which stays in dateRange. Do not try to fake it by widening dateRange yourself: the executor fetches the N-1 days of history before your window so the FIRST day shown already has a full window behind it, then trims back to exactly the window you asked for. Each row's "value" becomes the N-day average ending that day; "period_value" keeps the raw daily figure. Worked example, the 7-day moving average of network daily sales over the last 14 days: {"table": "v4_trading_day", "metric": "net_sales", "dimension": ["date"], "dateRange": {"lastNDays": 14}, "rollingWindow": 7}. Needs exactly ONE dimension, and it must be that table's own day-grain date column (never "month" or "week_ending").
- WEEKLY / "by week" / "week on week" → dimension ["week"] (week ending Saturday), never a day series rolled up by hand. "week" is a virtual dimension on EVERY dated table: the executor labels each row with the Saturday its week ends on ("YYYY-MM-DD", so the series sorts), groups in SQL, and returns one row per week — the same week boundary the published weekly tables use. Fetching dimension ["date"] and adding the days into weeks in your head is the failure this replaces: the arithmetic is untraceable, so the answer cannot be verified and the result cannot become a board tile. It composes like any other dimension — put it FIRST, then the entity. Worked example, "weekly net sales by store for the last 8 weeks with the weekday baseline": {"table": "v4_trading_day", "metric": "net_sales", "dimension": ["week", "store_id"], "dateRange": {"lastNDays": 56}} plus its baseline twin {"table": "v4_trading_day", "metric": "net_sales", "dimension": ["week", "store_id"], "dateRange": {"lastNDays": 56, "offsetDays": 56}}. 8 weeks = {"lastNDays": 56}, 12 weeks = {"lastNDays": 84}. A week cut by the window edge is still returned, with only the days it has — so a window that does not start on a Sunday gives 9 rows for "8 weeks", the first and last partial; say which weeks are partial rather than reading them as full weeks.
- ABSENCE questions need "includeZeros", never a substitute metric. "Which SKUs sold nothing", "which stores had no returns", "products that never sold", "categories with zero online orders", "who hasn't ordered since X" — the entities being asked about have NO ROW in an ordinary grouped result, so a plain dimensioned call CANNOT answer them and its row count is not the catalogue. Plan ONE call on the metric that would have counted the activity, with that entity as the single dimension and "includeZeros": true; the zero (or _noRows) rows ARE the answer. Worked example — "which active SKUs sold nothing at all in the last 30 days?": {"table": "sales_sku_day", "metric": "sku_units", "dimension": ["sku_id"], "includeZeros": true, "dateRange": {"lastNDays": 30}} — the WHOLE catalogue comes back, the rows carrying "_noRows": true are the answer, and the answer states how many of the full population they are. Never answer an absence question from a DIFFERENT metric that happens to have few rows (9-Sep: dead_stock_value's 3 rows were reported as "the 3 SKUs with zero sales"; the real answer was 7, and 4 were never mentioned). If the entity has no declared population, say plainly that the full list of that entity is not available rather than approximating it.
- "yesterday"/"latest day" → {"lastNDays": 1}. "this month"/"this month so far"/"month to date" → {"mtd": true}. Trends → {"lastNDays": 14} with dimension ["date"].
- CALENDAR MONTHS are their own form — "last month", "the previous month", "last quarter", "the last 3 months", "month on month" → {"calendarMonths": N}, and the month-before comparison → {"calendarMonths": N, "offsetMonths": N}. It means the N COMPLETE calendar months ending with the last complete month before the latest day on record, resolved by the executor against the data edge. Never write your own start/end for a relative month, and never use {"lastNDays": 30} for "last month" (30 days is not a month) or {"mtd": true} (that is the CURRENT, unfinished month). This matters because the data usually ends mid-month, and you do not know where: ${legacyOr(
    'if the latest day on record were 2026-08-08, "last month" would be JULY (2026-07-01 → 2026-07-31), and an explicit {"start": "2026-08-01", "end": "2026-08-31"} would name a month that has barely started',
    'if the latest day on record were the 8th of a month, "last month" would be the month BEFORE it, and an explicit start/end for the current month would name a month that has barely started',
  )}, which the answer would then narrate as if it were finished. {"calendarMonths": 1} is right whatever the data edge turns out to be. Worked example, network net sales last month vs the month before: [{"table": "v4_trading_day", "metric": "net_sales", "dateRange": {"calendarMonths": 1}}, {"table": "v4_trading_day", "metric": "net_sales", "dateRange": {"calendarMonths": 1, "offsetMonths": 1}}].
- A month named by NAME or by number ("in July", "July 2026", "what did we do in March?") is an explicit window — {"start": "2026-07-01", "end": "2026-07-31"} — not calendarMonths, which is always relative to the data edge. If a named month runs past the latest day on record, still ask for the whole month: the executor reports how far the data actually reaches and the answer discloses it.
- The SAME window shifted back in time is "offsetDays" on that window: "same day last week" → {"lastNDays": 1, "offsetDays": 7}; "the week before last week" → {"lastNDays": 7, "offsetDays": 7}; a named day's same weekday one week earlier → {"start": "<day>", "end": "<day>", "offsetDays": 7}. It is the same metric call over an earlier window, so it works on EVERY table, dimension and filter — a SKU, category or store breakdown included — and the executor labels it "same day last week" / "<date>, 7 days earlier" with the real date. Never approximate a shifted window with start/end dates you computed yourself.
- RANKING BY CHANGE ("which 5 SKUs GREW the most", "top stores by decline", "biggest movers", "which categories changed most week on week") is ONE call with "topKByChange", never two calls you diff yourself. Two dimensioned calls would hand the answer ~200 raw numbers and leave the subtraction and the sort to prose — the answer may not compute derived figures, so it would have nothing legitimate to rank on. topKByChange makes the executor compute both windows, the delta and the order, and return only the winners, each row carrying value (this window), prior (the comparison window) and change.
  WHAT DROVE A CHANGE is the same call: "which products drove the increase", "which products drove the returning part", "what is behind the drop vs last month" rank the breakdown by its CHANGE between the two periods — topKByChange, direction "increase" when the total rose, "decrease" when it fell, "absolute" when the question does not say — never a plain breakdown of the current period: a product's level this month is not its share of the change. A filter on an order's own facts works on line tables (sales_line with is_first_order = 0 for repeat/returning orders: the executor joins order_facts).
  Shape: add "topKByChange": {"compareOffsetDays": <days back>, "direction": "increase"|"decrease"|"absolute", "k": <N>} to a call that ALREADY has a "dimension" (the entity being ranked) and a "dateRange" (the current window). compareOffsetDays is normally the same length as the window — "last 30 days vs the prior 30 days" is a 30-day window compared 30 days back. direction: "increase" = biggest risers (the default), "decrease" = biggest fallers, "absolute" = biggest movers either way.
  Worked example — "which 5 SKUs grew the most in units sold, last 30 days vs the prior 30 days":
  {"table": "sales_sku_day", "metric": "sku_units", "dimension": ["sku_id"],
   "dateRange": {"lastNDays": 30},
   "topKByChange": {"compareOffsetDays": 30, "direction": "increase", "k": 5}}
  Notes: it works on any dimension (store_id, category, sku_id) and any single-column metric (a SUM/COUNT metric or a rawSpec), but NOT on ratio metrics (avg_bill_value, discount_rate…) — for those, rank on the underlying count/sum instead. For SUM/COUNT metrics an entity missing from one window counts as 0 there (a SKU that only started selling this window is a real riser); for AVG/MEDIAN/MAX metrics an entity must be present in both windows or it is excluded. If the user wants the whole ranked list rather than a top N, use a plain dimensioned call plus its "offsetDays" twin instead.${ASK_PLAN_DEPENDENT_STEPS ? `\n${DEPENDENT_STEPS_RULE}` : ""}${ASK_DERIVED_QUERIES ? `\n${DERIVED_RULE}` : ""}
- When the question names or implies MULTIPLE entities of the same kind (e.g. ${legacyOr('"all 11 stores", "each store", "every category", "compare zones"', '"every category", "each product", "all price bands", "compare vendors"')}), prefer ONE metric call with "dimension": ["<entity column>"] that returns every entity's value in one shot, over matching a registered report scoped to a single entity. A registry match covering only one of the named entities is not a fit for this question — see the matchedRegistryId rule above.
- RELATED-TABLE COLUMNS: a fact table's dimensions list only its OWN columns, but you may still dimension or filter on an attribute that lives on the SKU catalogue (products: category, subcategory, character_ip, price_band, is_evergreen, lifecycle_archetype, occasion_tag, mrp, list_price, vendor_id) or the store master (stores: zone, sqft, staff_count) whenever the fact table carries the matching key — sku_id for products, store_id for stores. Name the column plainly in "dimension"/"filters" and the executor attaches the join and verifies it before any number is returned. TWO attributes from TWO different related tables in the SAME call is fine and is the normal shape for a question that scopes by product AND by store — the two joins are independent, neither is a chain through the other. Worked example, ${legacyOr(
    '"net sales of Disney-licensed SKUs in North zone stores, last 30 days": {"table": "sales_sku_day", "metric": "sku_net_sales", "filters": [{"column": "character_ip", "op": "eq", "value": "Disney"}, {"column": "zone", "op": "eq", "value": "North"}], "dateRange": {"lastNDays": 30}}',
    '"net sales of the SKUs of one category in one price band, last 30 days": {"table": "sales_sku_day", "metric": "sku_net_sales", "filters": [{"column": "category", "op": "eq", "value": "<a category from the list>"}, {"column": "price_band", "op": "eq", "value": "<a price band>"}], "dateRange": {"lastNDays": 30}}',
  )}. Limits: at most TWO different related tables per call, one hop each — an attribute that would need a third, or that sits on a table sharing no key with the fact, is not reachable and the executor says so rather than guessing. A rawSpec call gets the same treatment ONLY when its "table" is the semantic table's own underlying table (e.g. rawSpec.table "inventory_snapshot" under "table": "v4_inventory_snapshot") — otherwise prefer a dictionary "metric".
- ATTACHED TABLES (only when that block appears above — the user attached a CSV/XLSX this conversation and it was registered as a session table): a list the user attached is a FILTER SOURCE, never something to transcribe. Filter with "valueFrom" on the upload's key column — {"column": "sku_id", "op": "in", "valueFrom": {"upload": "upload_x", "column": "SKU"}} with NO "value" — and the executor resolves the list in SQL; never copy the ids into an "in" list yourself, however short it looks. Names in the sheet (a store name, a product name) still resolve through distinct_values / value discovery as before. To aggregate the file itself, use "rawSpec": {"table": "upload_x", ...} with "table": "upload_x" on the call; such a rawSpec has NO dateRange unless the block says the upload has a date column. Without the block, no upload_ table exists and valueFrom is not available.
- JOIN TO AN ATTACHED TABLE (a column of the file as a dimension or filter of a metric — "sales by the Region in my sheet"): not available in this version. The executor attaches one-hop joins only to the catalogue tables named under RELATED-TABLE COLUMNS; a column of the file is not one, and a metricCall has no "join" key — never emit one, and never put a file column in "dimension" or "filters" of a metric call. Break a metric down by the file's column in TWO calls the answer lines up by key: the metric by the fact's own key restricted to the file — {"table": "sales_sku_day", "metric": "sku_net_sales", "dimension": ["sku_id"], "filters": [{"column": "sku_id", "op": "in", "valueFrom": {"upload": "upload_x", "column": "SKU"}}], "dateRange": {"lastNDays": 7}} — and the file's column per key as a rawSpec over the upload — {"table": "upload_x", "rawSpec": {"table": "upload_x", "aggregation": "MAX", "column": "Region"}, "dimension": ["SKU"]} (no dateRange; a numeric file column takes SUM). The file's value is the file's, never a Munim metric.
- A [NOT COMPUTABLE] metric can still be called — the executor returns why, and the answer says so honestly.
- PULSE CARD asks (destination "pulse", or the context is a pulse / pulse card) need their SUPPORTING calls planned — even when a registered report matches (matchedRegistryId is about saving, not about what to gather) — because the answer may only derive from gathered numbers (Abhishek, 3-Sep standard): (1) the WINDOW TOTAL of the same metric with no entity dimension whenever a share/percentage is asked or implied by "top N"; (2) units (and bills where relevant) on the same slice whenever a unit price / per-bill figure is asked; (3) a BASELINE unless the user named one or said "no baseline" — for a date-scoped ask (yesterday, a given day) the SAME DAY LAST WEEK: repeat the main call EXACTLY (same table, metric or rawSpec, dimension and filters) with "offsetDays": 7 added to its dateRange, e.g. {"lastNDays": 1, "offsetDays": 7}. It exists at whatever grain the ask is (SKU, category, store, network), so never substitute orders.baseline for this default and never skip it as "not computable at this grain". If the user named a baseline (target, weekday baseline, average, a specific date), plan that one instead; otherwise nothing extra (the answer will add an average row over the rows shown). Never leave a requested column with nothing to derive it from.
- One definition per comparison: any EXPLICIT above/below-baseline question ("which stores are below baseline", "vs baseline") means the WEEKDAY-MATCHED baseline — emit orders.baseline with the same dimension as the sales call. That rule is for questions that ask about the baseline; the pulse-card DEFAULT comparison above is the same-day-last-week call. Never use the flat store planning baseline (stores config) as the basis of a performance comparison; if both baselines would appear in one answer, they must be separately labeled.

${ASK_DEFAULT_COMPARISON ? `${DEFAULT_COMPARISON_RULE}

` : ""}ALSO RETURN "contract": ["<item>", ...] — 3 to 8 SHORT checkable items a
complete answer to this question must contain: the entity, the measure, the
window, any comparison, any breakdown. One line each, in the question's own
terms, e.g. ${legacyOr(`["net sales, Koramangala, last 7 days", "same 7 days the week
before", "the change between them"]`, `["net sales, one category, last 7 days", "same 7 days the week
before", "the change between them"]`)}. It is the CHECKLIST the finished answer
is judged against, not a plan — never a metric name, never a table name,
never a metric call. Include an item the data may not be able to cover: the
answer has to say so out loud rather than leave it out.
${
  // memoryContext and retryContext are pushed to the very END, deliberately —
  // everything above this point is byte-identical across EVERY planning call
  // (first attempt or retry, any conversation), which is what lets Gemini's
  // implicit context caching actually apply to it (9-Sep: previously
  // retryContext was spliced in right after the guidelines and memoryContext
  // just before the JSON shape, both near the MIDDLE, which shifted every
  // following byte out of alignment with a plain call's prompt and defeated
  // prefix caching for the entire static block on every call that had either
  // — including the retry, the one call that most needs to be cheap and fast,
  // since it is already the slow path). A prefix cache only helps up to the
  // first byte that differs; putting both dynamic blocks last maximizes how
  // much of the prompt that first differing byte can come after. Measured
  // live: 0 cached tokens → ~12K of 18K cached on a repeat call.
  memoryContext ? `\n${memoryContext}\n\nA terse follow-up ("what about X", "and last week?") inherits this scope.\n` : ""
}${
  // Distinct from memoryContext, not folded into it — memoryContext's own
  // framing ("a follow-up inherits this scope") would tell the model to KEEP
  // a mistake described there, not avoid repeating it. This one is explicit:
  // something in the LAST metricCalls this exact question emitted was
  // rejected before ever reaching the data service; fix it, don't retry the
  // same value.
  retryContext
    ? `\nPREVIOUS ATTEMPT AT THIS QUESTION FAILED — fix this before re-emitting metricCalls, do not repeat the same mistake:\n${retryContext}\n`
    : ""
}`;
}

function toContents(history: ConversationTurn[], question: string, systemQuestion: string) {
  const turns = history.map((h) => ({
    role: h.role === "user" ? ("user" as const) : ("model" as const),
    parts: [{ text: h.text }],
  }));
  return [...turns, { role: "user" as const, parts: [{ text: `${systemQuestion}\n\nQUESTION: ${question}` }] }];
}

/** True if `table.metricName` is a real semantic-layer metric. */
export function isRealMetric(table: string, metricName: string): boolean {
  return SEMANTIC_LAYER.tables[table]?.metrics.some((m) => m.name === metricName) ?? false;
}

/**
 * The deterministic plan for a TILE-EDIT turn: re-execute the tile's STORED
 * metric calls instead of asking the planner to re-derive them from a
 * presentational question ("turn this into a chart" plans to nothing). The
 * answer stage then reshapes REAL executed numbers, so the review gate's
 * grounding checks pass instead of stripping context-transcribed values —
 * which is how the 24-Aug accuracy work silently broke tile edits (found by
 * the 30-Aug live dock E2E).
 */
export function tileEditPlan(metricCalls: MetricCall[], sourceQuestion?: string | null): PlannerResult {
  return {
    intent: "table",
    tables: [],
    metrics: [],
    metricCalls,
    invalidRefs: [],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: sourceQuestion
      ? `tile edit: re-executing the tile's stored plan (source: ${sourceQuestion.slice(0, 80)})`
      : "tile edit: re-executing the tile's stored plan",
    // A tile refresh re-runs a stored plan; there is no question to write a
    // contract for, and an empty contract keeps the answer/validate path
    // byte-identical to what a tile edit did before this existed.
    contract: [],
  };
}

/**
 * Which model plans THIS question. The default planner model, unless a
 * tougher one is configured (PLANNER_MODEL_TOUGH) and the question earns it:
 * it is causal (the plan feeds an RCA investigation, the most expensive
 * thing a wrong plan can waste), or this is a re-plan (the first plan came
 * back empty/invalid — the executor's own verdict that the question was
 * harder than it looked). Everything else plans at the default model's price.
 */
export function plannerModelFor(question: string, opts: { retry: boolean }): string {
  if (!PLANNER_MODEL_TOUGH) return PLANNER_MODEL;
  return opts.retry || isCausalQuestion(question) ? PLANNER_MODEL_TOUGH : PLANNER_MODEL;
}

/**
 * The model to fall over to when `model`'s planner call itself fails — the
 * other configured planner model, else the answer model when it differs.
 * Measured 10-Sep on dev: gemini-pro-latest returned 503 "high demand" for
 * minutes; the pipeline retried, then answered WITHOUT a plan after 285 s
 * with a 33K-token prompt and no data. A different model behind a different
 * alias is a different capacity pool, and any plan beats no plan.
 */
export function plannerFallbackFor(model: string): string | undefined {
  const candidates = [PLANNER_MODEL_TOUGH, PLANNER_MODEL, GEMINI_MODEL].filter(
    (m): m is string => Boolean(m) && m !== model,
  );
  return candidates[0];
}

const PLANNER_CALL_FAILED = "planner call failed";

/** Hard cap on PlannerResult.contract — the prompt asks for 3-8. */
export const MAX_CONTRACT_ITEMS = 8;

export async function planQuestion(
  question: string,
  history: ConversationTurn[],
  destination: Destination,
  storeList: string,
  memoryContext?: string,
  retryContext?: string,
  onEvent?: (stage: string, detail?: string) => void,
  /** T11: the ATTACHED TABLES block (upload-tables.ts) — a context-bearing turn, never cached. */
  uploadBlock?: string,
  /** ASK_ROLES: the shorter prompt, with the router's reading and the retrieval as its tail. Absent = the legacy prompt, byte for byte. */
  roles?: PlannerRoles,
  /** ASK_BOARD_INDEX: the user's boards (board-index.ts). Absent = no index, no "boards" field. */
  boardIndex?: BoardIndexEntry[],
): Promise<PlannerResult> {
  const model = roles?.difficulty === "hard" && PLANNER_MODEL_TOUGH ? PLANNER_MODEL_TOUGH : plannerModelFor(question, { retry: Boolean(retryContext) });
  // The plan cache (plan-cache.ts): a context-free question — no history,
  // no memory block, not a retry — gets the same plan every time, so within
  // the TTL it is served from memory and the planner call is skipped. The key
  // includes a digest of the full static prompt, so a schema or prompt change
  // invalidates every entry on its own.
  const cacheable = planCacheEnabled() && history.length === 0 && !memoryContext && !retryContext && !uploadBlock && !roles && !boardIndex?.length;
  // The DATES line (date-context.ts) is part of the key: a plan made before
  // the data day moved resolved its months against the old one.
  // Ask determinism (7-Oct-2026): the flag set and the latest data day are in
  // the key too — a flag flip that leaves the prompt bytes alone, or a data-day
  // rollover, never reuses an old plan. The cache stays OFF on the roles path
  // (`!roles` above) and is not turned on anywhere by this change.
  const key = cacheable
    ? planCacheKey({ model, destination, question,
                     prompt: `${buildPlannerPrompt(destination, storeList)}\n${await askDatesLine()}`,
                     flags: flagSetDigest(),
                     dataDay: (await latestDataDay()) ?? null })
    : null;
  if (key) {
    const hit = planCacheGet<PlannerResult>(key);
    if (hit) {
      logger.info({ question, destination }, "planner: plan served from cache");
      onEvent?.("planning", "reused the plan for this question");
      return {
        ...hit,
        // Zero tokens, but a row in the ledger: how often the planner was skipped.
        usage: { node: "plan-cache", model, promptTokens: 0, outputTokens: 0,
                 thoughtTokens: 0, cachedTokens: 0, totalTokens: 0 },
      };
    }
  }
  // A TRANSIENT failure (429 / 5xx / timeout) is thrown, not swallowed: the
  // fallback model gets one try here, and if that throws too the error
  // reaches the caller's retry — the graph's planQuestion RetryPolicy (3
  // attempts, 400ms·2^n). Before 10-Sep-2026 the
  // planner caught everything and "continued without a plan", so the node
  // succeeded, no retry ever fired, and the answer went out with zero metric
  // calls (two of eight in the layers-8 run), recorded in the ledger as ok.
  let planned: PlannerResult;
  try {
    planned = await planQuestionUncached(model, question, history, destination, storeList, memoryContext, retryContext, onEvent, uploadBlock, roles, boardIndex);
  } catch (err) {
    const fallback = plannerFallbackFor(model);
    // GEMINI_MODEL_FALLBACKS (lib policy.ts) may already have walked this
    // request down the model chain; re-sending it to a model the chain just
    // watched fail would only double the retries. The node RetryPolicy still
    // gets the error either way.
    if (!fallback || modelsTriedBy(err).includes(fallback)) throw err;
    logger.warn({ err, question, model, fallback }, "planner: transient failure — falling over to the other planner model");
    onEvent?.("planning", `planner unavailable on ${model}, retrying on ${fallback}`);
    planned = await planQuestionUncached(fallback, question, history, destination, storeList, memoryContext, retryContext, onEvent, uploadBlock, roles, boardIndex);
  }
  if (planned.matchReason === PLANNER_CALL_FAILED) {
    // A non-transient failure (the model returned something unparseable):
    // the other planner model gets one try, then the answer proceeds unplanned.
    const fallback = plannerFallbackFor(model);
    if (fallback) {
      logger.warn({ question, model, fallback }, "planner: call failed — falling over to the other planner model");
      onEvent?.("planning", `planner unavailable on ${model}, retrying on ${fallback}`);
      planned = await planQuestionUncached(fallback, question, history, destination, storeList, memoryContext, retryContext, onEvent, uploadBlock, roles, boardIndex);
    }
  }
  // Only a plan that actually planned something is worth keeping — an empty
  // plan (the planner failed, or judged the question unanswerable) must be
  // retried next time, not remembered.
  if (key && planned.metricCalls.length > 0) {
    const { usage: _spent, ...plan } = planned;
    planCacheSet(key, plan);
  }
  return planned;
}

async function planQuestionUncached(
  model: string,
  question: string,
  history: ConversationTurn[],
  destination: Destination,
  storeList: string,
  memoryContext?: string,
  retryContext?: string,
  onEvent?: (stage: string, detail?: string) => void,
  uploadBlock?: string,
  roles?: PlannerRoles,
  boardIndex?: BoardIndexEntry[],
): Promise<PlannerResult> {
  try {
    // buildPlannerPrompt was defined but never passed in here — the model
    // was getting the bare question with zero schema/registry guidance, so
    // it free-styled its own generic query-planning JSON shape instead of
    // the one this module parses. Caught by manually inspecting the raw
    // response text (debug-planner.ts), since a differently-shaped-but-valid
    // JSON object throws no exception. storeList: also missing until 24-Aug
    // — a fresh "what about Malleshwaram" question then filtered on a
    // guessed, wrong store_id and every store-scoped call silently came back
    // empty.
    // The DATES line (today in IST, the latest data day — date-context.ts)
    // rides in the per-question turn, never the system instruction, so the
    // static prompt stays byte-identical across days and keeps caching.
    const datesLine = await askDatesLine();
    // ASK_BOARD_INDEX: the index is per user, so it rides in the question turn
    // with the DATES line; the system prompt gains only the fixed field rule.
    const indexBlock = boardIndex?.length ? renderBoardIndex(boardIndex, "plan") : "";
    const contents = toContents(history, question, `${datesLine}\n\n${indexBlock ? `${indexBlock}\n\n` : ""}Plan this question.`);
    const systemInstruction =
      (roles
        ? buildRolesPlannerPrompt(destination, storeList, roles.block, memoryContext, retryContext, uploadBlock)
        : buildPlannerPrompt(destination, storeList, memoryContext, retryContext, uploadBlock)) + (indexBlock ? `\n\n${BOARDS_PLAN_FIELD}` : "");
    // C8b/C9: per-question context sizes (chars) + a pre-call budget estimate
    // — see node-budget.ts. Measurement only; the prompt above is unchanged.
    // semanticIndex() is recomputed here purely to size it (buildPlannerPrompt
    // already builds the same string internally, deterministically) — the
    // same side-effect-free pattern scripts/prompt-anatomy.ts already uses.
    const contextSizes = {
      semanticIndex: roles ? 0 : semanticIndex().length,
      ...(roles ? { roles: roles.block.length } : {}),
      memory: (memoryContext ?? "").length,
      retryFeedback: (retryContext ?? "").length,
      uploads: (uploadBlock ?? "").length,
      history: history.reduce((n, h) => n + h.text.length, 0),
      question: question.length,
    };
    const promptChars = systemInstruction.length + contentsCharLength(contents);
    const budgetCheck = checkNodeBudget("plan", promptChars, question);

    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction,
        responseMimeType: "application/json",
        // maxOutputTokens/thinkingConfig: see config.ts NODE_GEN_CONFIG.planner
        // — deliberately no thinkingBudget (a numeric budget switches Gemini 3
        // thinking OFF rather than capping it) and a generous 8192 output
        // ceiling (a plan's JSON + thinking otherwise truncates mid-string on
        // a hard question, degrading to an empty, honest "not computed" plan).
        // Ask determinism: the thinking LEVEL is pinned too (ask-determinism.ts deterministicGen).
        ...deterministicGen(NODE_GEN_CONFIG.planner),
        // Resolution must be repeatable: same question → same plan → same
        // metric calls → same numbers. Determinism is a product requirement.
        temperature: 0,
      },
    });

    // Full thought summary, kept (untruncated) on the usage record below for
    // later RCA/debugging — the live progress UI only ever needed a plain-text
    // preview, so that truncation/markdown-stripping stays local to onEvent.
    const thoughtSummary = extractThoughtSummary(response);
    if (onEvent && thoughtSummary) {
      const preview = thoughtSummary.replace(/[*_`#]+/g, "").slice(0, 280);
      onEvent("thinking", preview);
    }

    const text = response.text ?? "";
    // A truncated plan degrades honestly (empty plan → "I haven't computed
    // this"), which is why it went unnoticed for so long: nothing in the log
    // distinguished "the model had nothing to plan" from "the response was
    // cut off mid-JSON". Name it when it happens.
    const finishReason = response.candidates?.[0]?.finishReason;
    if (finishReason && String(finishReason) !== "STOP") {
      logger.warn(
        { question, finishReason, chars: text.length, usage: response.usageMetadata },
        "ask-planner: plan response did not finish cleanly — the JSON is probably truncated",
      );
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;

    const rawMetrics = Array.isArray(parsed["metrics"]) ? (parsed["metrics"] as unknown[]) : [];
    const metrics: { table: string; metricName: string }[] = [];
    const invalidRefs: string[] = [];
    for (const m of rawMetrics) {
      if (m && typeof m === "object" && "table" in m && "metricName" in m) {
        const table = String((m as Record<string, unknown>)["table"]);
        const metricName = String((m as Record<string, unknown>)["metricName"]);
        if (isRealMetric(table, metricName)) {
          metrics.push({ table, metricName });
        } else {
          invalidRefs.push(`${table}.${metricName}`);
        }
      }
    }
    if (invalidRefs.length) {
      logger.warn({ question, invalidRefs }, "ask-planner: model referenced non-existent metrics — dropped");
    }

    const rawMatch = parsed["matchedRegistryId"];
    const matchedRegistryId =
      typeof rawMatch === "string" && METRICS_REGISTRY[rawMatch] ? rawMatch : null;
    if (typeof rawMatch === "string" && rawMatch && !matchedRegistryId) {
      logger.warn({ question, rawMatch }, "ask-planner: model matched a non-existent registry id — dropped");
    }

    const tables = Array.isArray(parsed["tables"])
      ? (parsed["tables"] as unknown[]).filter((t): t is string => typeof t === "string" && t in SEMANTIC_LAYER.tables)
      : [];

    const subQuestions = Array.isArray(parsed["subQuestions"])
      ? (parsed["subQuestions"] as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];

    // Intent from the question text itself. UI context wins when present —
    // an explicit destination is a stronger signal than inference.
    const rawIntent = parsed["intent"];
    const inferredIntent: Intent =
      rawIntent === "rca" || rawIntent === "board" || rawIntent === "pulse" || rawIntent === "table"
        ? rawIntent
        : "question";
    const intent: Intent = destination === "board" ? "board" : destination === "pulse" ? "pulse" : inferredIntent;

    // Metric calls — kept loose here (metric-tool.ts validates metric names
    // and dimensions in code; the executor's allowlist validates raw specs).
    const plannedCalls: MetricCall[] = Array.isArray(parsed["metricCalls"])
      ? (parsed["metricCalls"] as unknown[])
          .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
          // A derived call (ASK_DERIVED_QUERIES) carries its tables inside
          // its steps; "table" is filled in when the model left it out.
          .map((c) => (ASK_DERIVED_QUERIES && c["derived"] && typeof c["derived"] === "object" && typeof c["table"] !== "string" ? { ...c, table: DERIVED_TABLE } : c))
          .filter((c) => typeof c["table"] === "string" && (typeof c["metric"] === "string" || !!c["rawSpec"] || (ASK_DERIVED_QUERIES && !!c["derived"])))
          .map((c) => c as unknown as MetricCall)
      : [];
    // The pulse card standard's default baseline (same day last week) is
    // guaranteed here, not left to the prompt — see pulse-card-baseline.ts.
    let metricCalls = withPulseCardBaseline(plannedCalls, question, destination);
    if (metricCalls.length > plannedCalls.length) {
      logger.info({ question, call: metricCalls[metricCalls.length - 1] }, "ask-planner: added the same-day-last-week baseline call the pulse card standard defaults to");
    }
    // A named single day ("on Monday", "on 3 Aug", "yesterday") is a code
    // rule, not only a prompt rule — named-day.ts. Resolved against the data
    // edge; the plan is left alone when the edge cannot be read.
    const edge = await latestDataDay();
    let namedDay: string | undefined;
    if (edge) {
      const normalized = normalizeNamedDayWindows(question, metricCalls, edge);
      if (normalized.note) {
        logger.info({ question, note: normalized.note }, "ask-planner: named-day window normalised");
        metricCalls = normalized.calls;
      }
      if (normalized.day) namedDay = normalized.day;
    }
    // ASK_DEFAULT_COMPARISON: a period answer with no comparison named gets the
    // default one (same units) — appended in code after the windows are final.
    let comparison: PlannerResult["comparison"];
    if (ASK_DEFAULT_COMPARISON) {
      const planned = typeof parsed["comparison"] === "string" ? (parsed["comparison"] as ComparisonIntent) : undefined;
      const intent = comparisonIntent(question, planned);
      const out = withDefaultComparison(metricCalls, intent);
      if (out.added.length) {
        logger.info({ question, intent, added: out.added }, "ask-planner: added the default comparison calls");
        metricCalls = out.calls;
      }
      comparison = { intent, added: out.added.length, ...(out.added.length ? { calls: out.added } : {}) };
    }

    const closestMetrics = Array.isArray(parsed["closestMetrics"])
      ? (parsed["closestMetrics"] as unknown[]).filter((s): s is string => typeof s === "string")
      : [];

    // The answer contract — same defensive treatment as subQuestions: strings
    // only, trimmed, blanks dropped, and capped at 8 (the prompt asks for 3–8;
    // a model that returns twenty would turn the coverage self-report into a
    // second answer). A missing or malformed key is simply [] — the contract
    // mechanism is opt-in per plan and inert without it.
    const contract = Array.isArray(parsed["contract"])
      ? (parsed["contract"] as unknown[])
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .slice(0, MAX_CONTRACT_ITEMS)
          // ASK_CONTEXT_HYGIENE (fix 5): a metric id in an item reads as its display name, at the source,
          // so the answer's coverage echoes the same words the validator matches.
          .map((s) => (contextHygieneOn() ? ownerWords(s) : s))
      : [];

    const needsComposer = roles && typeof parsed["needsComposer"] === "string" && parsed["needsComposer"].trim() ? parsed["needsComposer"].trim().slice(0, 300) : undefined;
    // A follow-up's decision (follow-up.ts): only read with the roles prompt.
    const followUpAction = roles ? FOLLOW_UP_ACTIONS.find((a) => a === parsed["followUpAction"]) : undefined;
    return {
      intent,
      tables,
      metrics,
      metricCalls,
      invalidRefs,
      closestMetrics,
      subQuestions,
      matchedRegistryId,
      matchReason: typeof parsed["matchReason"] === "string" ? parsed["matchReason"] : "",
      ...(boardIndex?.length && boardSlugsToRead(parsed["boards"], boardIndex.map((b) => b.slug)).length
        ? { boards: boardSlugsToRead(parsed["boards"], boardIndex.map((b) => b.slug)) }
        : {}),
      contract,
      ...(needsComposer ? { needsComposer } : {}),
      ...(comparison ? { comparison } : {}),
      ...(followUpAction && roles?.followUpKind ? { followUp: { kind: roles.followUpKind, action: followUpAction } } : roles?.followUpKind ? { followUp: { kind: roles.followUpKind } } : {}),
      usage: withInputs(
        withContextSizes(usageFromResponse("plan", model, response, thoughtSummary), {
          contextSizes,
          promptChars,
          estInputTokens: budgetCheck.estInputTokens,
          overBudget: budgetCheck.overBudget,
        }),
        callInputs(systemInstruction, contents, { ...(roles?.record ? { candidates: roles.record.candidates, embedding: roles.record.embedding } : {}), datesLine }),
      ),
      ...(namedDay ? { namedDay } : {}),
    };
  } catch (err) {
    // Upstream trouble (429 / 5xx / timeout) is surfaced so the caller's retry
    // policy can re-run this node — see planQuestion above.
    if (isTransient(err)) {
      logger.warn({ err, question, model }, "ask-planner: transient failure — surfacing for retry");
      throw err;
    }
    // Anything else (an unparseable plan, a bad request) is the planner's own
    // problem: it is an aid, not a gate — an answer with no planning context
    // is still better than no answer. Log and let the answer call proceed
    // with an empty PlannerResult (destination-matching just won't fire).
    logger.warn({ err, question, model }, "ask-planner: failed, continuing without a plan");
    return emptyResult(PLANNER_CALL_FAILED);
  }
}

/**
 * Deep-dive pass for root-cause questions: given what the FIRST pass already
 * gathered and the sub-questions it decomposed but never executed, emit the
 * ADDITIONAL metric calls that would let the answer actually attribute a
 * cause instead of restating aggregates. Returns [] when nothing computable
 * would add attribution — an honest "the data can't attribute this" is then
 * the right answer. Temperature 0, bounded to one supplementary pass by the
 * caller (graph.ts's review gate — validate/routeReview), never an open loop.
 */
export async function planDeepDive(
  question: string,
  subQuestions: string[],
  gatheredSummary: string,
): Promise<{ calls: MetricCall[]; usage?: LlmUsage }> {
  try {
    const prompt = `You are the deep-dive planning step for Munim, a retail-analytics assistant.

A root-cause question was answered with a first pass of real data, but its
sub-questions were not individually executed. Decide which ADDITIONAL metric
calls (if any) would let the final answer attribute causes with real numbers.

${ASK_CORE_GUIDELINES}

${brandPlanningBlock()}SEMANTIC LAYER (the only tables/metrics that exist):
${semanticIndex()}

${await askDatesLine()}

THE QUESTION: ${question}

ITS UNEXECUTED SUB-QUESTIONS:
${subQuestions.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}

WHAT THE FIRST PASS ALREADY GATHERED:
${gatheredSummary}

Respond with exactly: {"metricCalls": [ ...same shape as planning metricCalls:
{"table", "metric" (or "rawSpec"), "dimension"?, "filters"?, "dateRange"?, "topKByChange"?}... ]}
Rules: only calls that add ATTRIBUTION the first pass lacks (a breakdown by
dimension, a comparison cohort, a different metric) — never repeat a call
already gathered. 0-4 calls. [] when no computable metric would actually help
attribute the cause.
"Which entities moved the most" is the executor's job, not yours: add
"topKByChange": {"compareOffsetDays": <days back>, "direction": "increase"|"decrease"|"absolute",
"k": <N>} to a dimensioned call with a dateRange, and it returns the top N
groups with value / prior / change already computed. Never plan two windows
and expect the answer to subtract and sort them.`;

    // C8b/C9: per-question context sizes (chars) + a pre-call budget estimate
    // — see node-budget.ts. Measurement only; the prompt above is unchanged.
    const contextSizes = {
      question: question.length,
      subQuestions: subQuestions.join("\n").length,
      gathered: gatheredSummary.length,
    };
    const promptChars = prompt.length;
    const budgetCheck = checkNodeBudget("deep-dive", promptChars, question);

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user" as const, parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        temperature: 0,
        // maxOutputTokens/thinkingConfig: see config.ts NODE_GEN_CONFIG.deepDive
        // — bumped to 8192 9-Sep after four of fifteen live runs blew a
        // tighter budget on thinking alone and threw "Unterminated string in
        // JSON" (same fix, same reason as the planner call's own ceiling).
        ...NODE_GEN_CONFIG.deepDive,
      },
    });
    const thoughtSummary = extractThoughtSummary(response);
    const parsed = JSON.parse(response.text ?? "{}") as Record<string, unknown>;
    const calls: MetricCall[] = Array.isArray(parsed["metricCalls"])
      ? (parsed["metricCalls"] as unknown[])
          .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
          .filter((c) => typeof c["table"] === "string" && (typeof c["metric"] === "string" || !!c["rawSpec"]))
          .map((c) => c as unknown as MetricCall)
          .slice(0, 4)
      : [];
    return {
      calls,
      usage: withContextSizes(usageFromResponse("deep-dive", GEMINI_MODEL, response, thoughtSummary), {
        contextSizes,
        promptChars,
        estInputTokens: budgetCheck.estInputTokens,
        overBudget: budgetCheck.overBudget,
      }),
    };
  } catch (err) {
    logger.warn({ err, question }, "ask-planner: deep-dive planning failed, continuing without");
    return { calls: [] };
  }
}

/** Compact prose block the answer prompt includes, so the model writes from what the planner already resolved. */
export function plannerContextBlock(plan: PlannerResult): string {
  const lines: string[] = [];
  // ASK_ROLES: the router's reading — the answer names the window, the base and the driver it answers.
  if (plan.reading) lines.push(readingBlock(plan.reading));
  // The answer contract rides in the PLANNER block, which already sits in the
  // prompt's dynamic tail (everything after dataSnapshot) — so the answer
  // prompt's static head is untouched and nothing that used to cache stops
  // caching. Rule 18, the last rule of buildSystemPrompt's static head, tells the
  // model to report coverage against these lines.
  if (plan.contract.length) {
    lines.push("CONTRACT — a complete answer must contain each of these; report coverage per rule 18:");
    plan.contract.forEach((item, i) => lines.push(`  ${i + 1}. ${item}`));
  }
  // ASK_VALUE_DISCOVERY (16-Sep, workflow-value-discovery.ts): each line is a
  // self-contained instruction — either an ambiguous/borderline filter value
  // that needs a clarifying question instead of a guess (the metric call was
  // dropped), or (17-Sep, answer-first) the real product names behind SKU
  // ids the answer is about to gather figures for. Follow each exactly.
  // ASK_ROLES follow-ups (follow-up.ts): what kind, what the planner decided,
  // and the code's data / value checks — the answer says whether the figure
  // stands and what explains it.
  if (plan.followUp) {
    lines.push(`FOLLOW-UP of the previous answer: ${plan.followUp.kind}${plan.followUp.action ? ` → the planner chose to ${plan.followUp.action}` : ""}. Say plainly what changed from the previous answer, or that it stands and why.`);
    for (const c of plan.followUp.checks ?? []) lines.push(`  ${c}`);
  }
  if (plan.valueDiscoveryNotes?.length) {
    lines.push("VALUE DISCOVERY:");
    plan.valueDiscoveryNotes.forEach((note, i) => lines.push(`  ${i + 1}. ${note}`));
  }
  // ASK_CONTEXT_HYGIENE (fix 5, po): the answer names figures by display name; table and metric ids
  // are the planner's (code fills the card's spec.metrics from the executed calls — fillSpecMetrics).
  const hygiene = contextHygieneOn();
  if (plan.tables.length && !hygiene) lines.push(`Relevant tables: ${plan.tables.join(", ")}`);
  if (plan.metrics.length && !hygiene) {
    lines.push(`Relevant metrics: ${plan.metrics.map((m) => `${m.table}.${m.metricName}`).join(", ")}`);
  }
  if (plan.subQuestions.length) {
    lines.push(`This question has ${plan.subQuestions.length} parts — address each:`);
    plan.subQuestions.forEach((q, i) => lines.push(`  ${i + 1}. ${q}`));
  }
  if (plan.matchedRegistryId) {
    const entry = METRICS_REGISTRY[plan.matchedRegistryId];
    lines.push(
      `If asked to save this as a pulse: it matches registered report "${plan.matchedRegistryId}" (${entry?.name}) — ${plan.matchReason}. This is a match, not a completed action. Say only that it CAN become this pulse and that you can create it now if they confirm — never claim it is already scheduled, configured, or set up, and never describe a settings page, dashboard, or any other place to "confirm" it. Ask Munim itself is the only place that action happens.`,
    );
  } else if (plan.matchReason) {
    lines.push(
      `If asked to save this as a pulse: no single registered report type covers this — ${plan.matchReason}. Never invent a workaround location (settings, dashboard, etc.) to "confirm" or "activate" anything — say plainly that it doesn't match an existing report type, and if the question breaks down across multiple entities (e.g. several stores), say it can still be saved as one pulse card covering all of them.`,
    );
  }
  return lines.length ? `PLANNER\n${lines.join("\n")}` : "";
}
