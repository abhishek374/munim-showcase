/**
 * Ask Munim — the AGENT engine (x-ask-engine: agent).
 *
 * The workflow engine (graph.ts) plans once, executes once, answers. This
 * engine replaces the plan → execute → rca → deepDive stretch with a bounded
 * tool loop: the model reads a table of contents, opens the tables it needs,
 * runs metrics one call at a time, sees each result, and decides the next
 * call itself — until it judges the contract it wrote at step one is covered,
 * or the budget ends the loop. Everything after that (answer, validate,
 * designReview, finalize) is the same code the workflow runs: the loop's
 * output is the same `gathered` evidence ledger and a PlannerResult-shaped
 * summary, so the answer is written, checked and shaped exactly as before.
 *
 * What is deliberately the same as the workflow:
 *   · numbers come only from the executor (run_metric wraps executeMetricCalls
 *     and returns its result, corrections and error text as the tool reply);
 *   · ad-hoc formulas go through the executor's rawSpec grammar and allowlist;
 *   · the RCA engine, the anomaly gate and the review gate are reused, not
 *     re-implemented.
 * What is different:
 *   · context is just-in-time — a ~5K static prompt plus what the agent asked
 *     for, against the planner's 24K;
 *   · the model decides the next node (Command), not a code rule;
 *   · the stop is a designed combination: the model's own `finish`, a contract
 *     it wrote first, the existing verifier after the answer, and a hard
 *     budget (ASK_AGENT_MAX_TOOL_CALLS / ASK_AGENT_MAX_TURNS).
 *
 * Gemini 3 function calling: the model's turn (its parts, including the
 * opaque thought signatures) is appended to the transcript verbatim and every
 * tool result goes back as a functionResponse part in ONE user turn — several
 * calls in one step are executed in parallel and answered together.
 */

import { brandState, currentBrandId } from "../../lib/brand-context.js";
import { ai } from "@workspace/integrations-gemini-ai";
import { demoKeyInUse } from "@workspace/integrations-gemini-ai/policy";
import { logger } from "../../lib/logger.js";
import { alreadyReadBoard, boardsReadIn, MAX_BOARD_READS, readBoard, renderBoardIndex, type BoardIndexEntry } from "./board-index.js";
import { ASK_AGENT_VERIFY, ASK_BOARD_INDEX, ASK_DERIVED_MAX_REJECTIONS, ASK_DERIVED_QUERIES, ASK_GATE_RCA_POLICY, ASK_GATE_V2, ASK_RCA_STEER, GEMINI_MODEL, NODE_GEN_CONFIG } from "./config.js";
import { CUSTOM_QUERY_TOOL_SCHEMA, DERIVED_MISTAKES, DERIVED_TABLE, MAX_DERIVED_STEPS, type DerivedCallSpec } from "./derived-query.js";
import { ENTITY_PATH_GRAMMAR } from "./semantic-layer/entity-graph.js";
import { checkNodeBudget } from "./node-budget.js";
import { alwaysInvestigate, evaluateGate, localizedSlices, shiftIso, windowLength, type GateOutcome } from "./anomaly-gate.js";
import { latestDataDay, namedDayInQuestion } from "./named-day.js";
import { askDatesLine } from "./date-context.js";
import { getRcaPriors } from "./rca-patterns.js";
import { investigationNoteOf, type CallTraceEntry } from "./call-trace.js";
import { ASK_CORE_GUIDELINES } from "./core-guidelines.js";
import { columnValuesFor, filterValuesFor } from "./column-values.js";
import { resolveDimensionFilter } from "./dimension-resolver.js";
import { extractThoughtSummary, usageFromResponse, withContextSizes, type LlmUsage } from "./llm-usage.js";
import { callInputs, deterministicGen, runPinned, withInputs } from "./ask-determinism.js";
import { executeMetricCalls, inrHint, MAX_CALLS, rawFallbackNote, type ExecuteOptions, type MetricCall, type MetricDateRange, type MetricResult } from "./metric-tool.js";
import { withRawSpecUseSource } from "./rawspec-gap-ledger.js";
import { fetchTableProfile } from "./table-profile-tool.js";
import { capabilityGatedColumnSpec } from "./capability-gate.js";
import { findUploadColumn, findUploadTable, isUploadTableName, searchUploadColumns, uploadTableDescription, uploadTablesBlock, UPLOAD_NOT_THIS_TURN_HINT, type UploadTable } from "./upload-tables.js";
import { searchValues } from "./value-search-tool.js";
import { undeclaredTablesLine } from "./undeclared-tables.js";
import { computeAnomalyCheck, type Investigation } from "./rca-engine.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { registryIndex, shortUnblocker, type ConversationTurn, type Destination, type Intent, type PlannerResult } from "./planner.js";
import { isCausalQuestion, normalizeAnswerCoverage } from "./answer-validator.js";
import { untracedContractItems, type UntracedItem } from "./contract-trace.js";
import { checkFinishType, typeNotEstablishedLine, type CoveredItem, type FinishTypeCheck } from "./finish-types.js";
import type { AnswerContractCoverage } from "./ask-service.js";
import { METRICS_REGISTRY } from "./semantic-layer/metrics-registry.js";
import { SEMANTIC_LAYER, isComputable, rawTableName, NOT_CAPTURED, type TableDef } from "./semantic-layer/schema.js";

/** Closest figure (founder, 19-Nov-2026): planner.ts CLOSEST_FIGURE_PLAN, for the agent loop. */
const CLOSEST_FIGURE_AGENT =
  "For an item that stays not_available, run the ONE nearest real measure over the same window if one speaks to the same worry (visitors: orders or sessions; margin: net sales and discounts) and it is not yet gathered, so the answer can offer it as a stand-in; it never covers the item.";
import { virtualDimensionsBlock } from "./semantic-layer/virtual-dimensions.js";
import type { Emit } from "./pipeline-steps.js";
import type { GraphOptions } from "./graph.js";
import { proposeCard, proposalReply, type AgentProposal, type EditTarget, type SeededTile } from "./propose-card.js";
import type { CardProposalsDeps } from "./card-proposals.js";
import { cardRulesForPrompt } from "./card-rules.js";
import { draftPulse, draftReply } from "./draft-pulse.js";
import { routerPreviousBlock } from "./router-prompt.js";
import { brandPlanningBlock, businessSubject } from "./business-context.js";
import { getBrand } from "../../lib/brand-profile.js";
import type { PreviousAnswer } from "./router.js";

// ── SDK types, derived from the client so this module needs no direct
// dependency on @google/genai (the lib re-exports only the client and the
// thinking enum). Content/Part are what a transcript holds; FunctionCall is
// what the response carries; FunctionDeclaration is what `tools` takes.
type GenParams = Parameters<typeof ai.models.generateContent>[0];
type GenResponse = Awaited<ReturnType<typeof ai.models.generateContent>>;
export type Content = NonNullable<NonNullable<GenResponse["candidates"]>[number]["content"]>;
export type Part = NonNullable<Content["parts"]>[number];
export type FunctionCall = NonNullable<GenResponse["functionCalls"]>[number];
type ToolUnion = NonNullable<NonNullable<GenParams["config"]>["tools"]>[number];
export type FunctionDeclaration = NonNullable<Extract<ToolUnion, { functionDeclarations?: unknown }>["functionDeclarations"]>[number];

// ── Budgets and model ────────────────────────────────────────────────────────

export const AGENT_MODEL = process.env.ASK_AGENT_MODEL ?? GEMINI_MODEL;
/** Tool calls the loop may execute in one run (a parallel step counts each call). */
export const AGENT_MAX_TOOL_CALLS = Math.max(1, Number(process.env.ASK_AGENT_MAX_TOOL_CALLS ?? 14));
/** LLM turns the loop may take (each turn = one generateContent call). 10, not
 *  8: the first why-question run (14-Sep) spent 8 turns on contract, describe,
 *  gate, four metrics and the investigation and was cut one turn before finish. */
export const AGENT_MAX_TURNS = Math.max(1, Number(process.env.ASK_AGENT_MAX_TURNS ?? 10));
/** Rows of a series echoed back to the model per tool reply; the ledger keeps them all. */
const TOOL_SERIES_ROWS = 40;
/**
 * Explicit Gemini caching of the loop's static prefix (system prompt + tool
 * declarations, ~8K tokens). The 14-Sep ledger showed implicit caching hit on
 * fewer than half the turns and never past that prefix, so the prefix was
 * paid in full on most turns. An explicit CachedContent per (model, store
 * list) with a TTL makes every turn of every question read it at the cached
 * rate. Off with ASK_AGENT_CACHE=off; TTL in minutes via ASK_AGENT_CACHE_TTL_MIN.
 */
export const AGENT_CACHE = process.env.ASK_AGENT_CACHE !== "off";
const AGENT_CACHE_TTL_MIN = Math.max(5, Number(process.env.ASK_AGENT_CACHE_TTL_MIN ?? 60));
/**
 * Compaction of EARLIER tool replies in the transcript. Each turn resends the
 * whole loop history; a breakdown's 40 rows or a table description are read
 * once, when the model decides its next step, and only their ids matter after
 * that. The state keeps the full transcript; only the request copy is
 * compacted, deterministically, so a compacted turn is byte-identical on every
 * later request. Off with ASK_AGENT_COMPACT=off.
 */
export const AGENT_COMPACT = process.env.ASK_AGENT_COMPACT !== "off";
/** Rows an earlier breakdown keeps in the compacted transcript. */
const COMPACT_SERIES_ROWS = 3;

export type AgentStop = "finished" | "budget" | "no-tool-call";

export interface AgentContract {
  /** What a complete answer must contain, each item checkable. Empty ONLY with noContractReason. */
  items: string[];
  outputShape: "number" | "table" | "chart" | "prose";
  causal: boolean;
  /**
   * The abstention (T2b, 27-Sep): why this message has no measurable contract
   * — a greeting, a policy or opinion question, a pure command. Present ⟺
   * items is empty and the loop accepted it; finish then passes with empty
   * coverage and the answer is prose with no evidence.
   */
  noContractReason?: string;
}

/**
 * One entry per tool call — now the neutral CallTraceEntry shape (call-trace.ts)
 * shared with the workflow engine's graph.ts. Kept as a named alias so nothing
 * that imports AgentTraceEntry from here has to change.
 */
export type AgentTraceEntry = CallTraceEntry;

// ── Tool declarations (the schema IS the grammar) ───────────────────────────

export const FILTER_SCHEMA = {
  type: "object",
  properties: {
    column: { type: "string" },
    op: { type: "string", enum: ["eq", "gte", "lte", "lt", "gt", "in", "contains", "is_null", "is_not_null"] },
    value: { description: "Omit for is_null / is_not_null. A list for in. Omit when valueFrom is set." },
    valueFrom: {
      type: "object",
      description:
        "Only with op 'in', and only when the first message lists ATTACHED TABLES: take the values from a column of that attached table instead of typing them ('the SKUs in my file'). Never transcribe a list the user attached.",
      properties: { upload: { type: "string", description: "The attached table's name, upload_…" }, column: { type: "string", description: "Its column, as listed" } },
      required: ["upload", "column"],
    },
  },
  required: ["column", "op"],
};

export const DATE_RANGE_SCHEMA = {
  type: "object",
  description:
    "One window form. lastNDays: the latest N days on record ('yesterday' = 1). offsetDays: the SAME window shifted back (same day last week = lastNDays 1 + offsetDays 7). offsetPeriods: shift back whole N-day periods. mtd: the current partial month. calendarMonths: N complete months before the latest day ('last month' = 1); offsetMonths shifts that block back. start/end: an explicit YYYY-MM-DD window (a month named by name). Never mix forms except the offsets with their base.",
  properties: {
    lastNDays: { type: "integer" },
    offsetDays: { type: "integer" },
    offsetPeriods: { type: "integer" },
    mtd: { type: "boolean" },
    calendarMonths: { type: "integer" },
    offsetMonths: { type: "integer" },
    start: { type: "string" },
    end: { type: "string" },
  },
};

/** The moved window for anomaly_check and run_investigation (moveWindow resolves it in code). */
const MOVE_WINDOW_SCHEMA = {
  type: "object",
  description:
    "The window the move happened in — the one the question asks about. A single day is start = end = that YYYY-MM-DD ('on Monday', 'on 3 August', 'yesterday' → that one date). A span is start/end, or lastNDays for the latest N days on record. A day the question names is resolved in code and always wins. Omitted with no day named = the latest 7 days. Never put the date in filters.",
  properties: {
    start: { type: "string", description: "YYYY-MM-DD" },
    end: { type: "string", description: "YYYY-MM-DD; equal to start for a single day" },
    lastNDays: { type: "integer" },
  },
};

export const RAW_SPEC_SCHEMA = {
  type: "object",
  description:
    "An ad-hoc formula when no dictionary metric fits: aggregation over one REAL column of the REAL table (describe_table names both). preAggregate makes it two-stage: groupBy + aggregation for an average-of-groups; groupBy + having for a per-group threshold ('<groups> whose <measure> is above <threshold>'); groupBy + topK for '<measure> of the top <k> <groups> by <ranking measure>'. divideBy computes A ÷ B safely (null, never Infinity, on a zero denominator) — use it for a rate/ratio no dictionary metric covers; not combinable with preAggregate. A grouped result with no topK is capped at a few thousand rows, biggest groups first; the response says so when it happened — add topK or a filter instead of assuming you saw everything. The answer will disclose the formula.",
  properties: {
    table: { type: "string", description: "The REAL table — describe_table's rawSpecTable — not the semantic name." },
    aggregation: { type: "string", description: "SUM | COUNT | AVG | COUNT_DISTINCT | MEDIAN | MAX | MIN | P<n>" },
    column: { type: "string" },
    filters: { type: "array", items: FILTER_SCHEMA },
    divideBy: {
      type: "object",
      description: "Safe division: (aggregation over column) ÷ (this aggregation over this column), same table/filters/groupBy/dateRange. Zero denominator → null. Not combinable with preAggregate.",
      properties: { column: { type: "string" }, aggregation: { type: "string" } },
      required: ["column", "aggregation"],
    },
    preAggregate: {
      type: "object",
      properties: {
        groupBy: { type: "array", items: { type: "string" } },
        aggregation: { type: "string" },
        having: {
          type: "object",
          properties: { column: { type: "string" }, aggregation: { type: "string" }, op: { type: "string" }, value: { type: "number" } },
          required: ["column", "aggregation", "op", "value"],
        },
        topK: {
          type: "object",
          properties: { column: { type: "string" }, aggregation: { type: "string" }, direction: { type: "string", enum: ["asc", "desc"] }, k: { type: "integer" } },
          required: ["column", "aggregation", "direction", "k"],
        },
      },
      required: ["groupBy"],
    },
  },
  required: ["table", "aggregation", "column"],
};

/**
 * A custom formula or free-form join (derived-query.ts, ASK_DERIVED_QUERIES):
 * what run_metric cannot express — a measure the user defines, an order
 * sequence, a fact-to-fact semi-join, a window relative to an entity's own
 * date. Same executor, same evidence ledger; the result is labelled not a
 * verified metric and filed as a proposed metric.
 */
const RUN_CUSTOM_QUERY_TOOL: FunctionDeclaration = {
  name: "run_custom_query",
  description:
    "Compute a CUSTOM FORMULA or FREE-FORM JOIN that run_metric cannot express: a measure the user defines ('define X as …'), a ratio with a conditional numerator, an order sequence (first / second order, days between orders), orders or customers that contain / do not contain something (semi-join / anti-join, no size cap), a join between two facts, a window relative to an entity's own date. " +
    "Steps run in order; each is a named table the next can read: from (a REAL table — describe_table's rawSpecTable — or an earlier step), dateRange (real tables only), joins (the right side must be unique on the key: dim_sku needs where is_current eq true), compute (row-level columns), where, groupBy + measures (agg SUM|AVG|MIN|MAX|COUNT|COUNT_DISTINCT|MEDIAN|P<n>|BOOL_OR|BOOL_AND, optional where = a conditional aggregate), having, window (ROW_NUMBER|RANK|LAG|LEAD|FIRST_VALUE|LAST_VALUE|SUM|COUNT|MIN|MAX|AVG with partitionBy + orderBy), select (columns after grouping — every ratio, share or difference the answer needs is one of these; '/' is safe division). " +
    "A cond is {column|expr, op: eq|ne|gt|gte|lt|lte|in|not_in|contains|is_null|is_not_null|between, value} or {column, op: in|not_in, valueFrom: {step, column}}. An expr is a column, a number, {value: text}, {op: + - * /, args}, {fn, args} with fn date_diff_days(a, b) (= b − a in days, a the EARLIER date) | add_days | day_of_week | is_weekend | month | week | year | date | edge_date() | abs | round | coalesce | least | greatest | lower | eq|ne|gt|gte|lt|lte|and|or|not, or {if: [cond], then, else}. " +
    `At most ${MAX_DERIVED_STEPS} steps. ` +
    DERIVED_MISTAKES +
    ` Prefer a dictionary metric or a rawSpec when one fits. The working section labels the result a custom formula and the app offers to save it as a draft metric — the answer itself never mentions either; a 'plan' error names what to fix. After ${ASK_DERIVED_MAX_REJECTIONS} rejected queries in one turn the tool stops accepting new ones. ` +
    // The executor resolves entity paths and pairs itself (workstream B's
    // entity graph): a path avoids the hand-written joins that cost jn01-ag
    // its three attempts (a later-orders join not unique on customer_id).
    ENTITY_PATH_GRAMMAR,
  parametersJsonSchema: CUSTOM_QUERY_TOOL_SCHEMA,
};

/**
 * ASK_BOARD_INDEX (board-index.ts): one board's current tile figures and open
 * action items, read as the user sees them. Standing context for the answer,
 * not evidence ids: a figure it returns is quoted with its board's name.
 */
const READ_BOARD_TOOL: FunctionDeclaration = {
  name: "read_board",
  description:
    "Read one of the user's boards (a slug from the BOARDS list): every tile's current figures exactly as the board shows them, and the board's open action items. " +
    "Use it first for a general question about the business (how it is doing, what needs attention, what to worry about) and when a tile answers the question directly; then gather with run_metric whatever the question asks that the board does not show. " +
    `At most ${MAX_BOARD_READS} boards a turn. Its figures reach the answer as the board's own (quoted with the board's name); they get no evidence id, so finish's coverage cites them as "board <slug>".`,
  parametersJsonSchema: { type: "object", properties: { board: { type: "string", description: "A board slug from the BOARDS list" } }, required: ["board"] },
};

export const AGENT_TOOLS: FunctionDeclaration[] = [
  {
    name: "set_contract",
    description:
      "ALWAYS the first call. Write down what a complete answer to this question must contain, as checkable items (entity, measure, window, comparison, breakdown). finish() is judged against this list.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "string" }, description:
            "3 to 8 short items, each built ONLY from words in the question or the thread — shaped like '<measure> for <entity or scope named in the question> over <window>', '<the same measure> over <the comparison window the question asks for>', '<the change between them>'. Never an entity, measure or window the question does not name. An EMPTY list is allowed only together with noContractReason, when the message asks for no figure at all." },
        outputShape: { type: "string", enum: ["number", "table", "chart", "prose"] },
        causal: { type: "boolean", description: "true when the user asks why / what drove / what is behind a move" },
        noContractReason: { type: "string", description:
            "ONLY with items: [] — why this message has no measurable contract: a greeting, a thank-you, a policy or opinion question with no number to fetch, a pure command. Never for a question the data could answer. Then call finish at once with empty coverage; the answer is prose with no figures." },
      },
      required: ["items", "outputShape", "causal"],
    },
  },
  {
    name: "describe_table",
    description:
      "Open one semantic table: its always-filter, gotchas and sample questions, its metrics (name, unit, formula, computable or not, metric gotchas), dimensions with their legal values, date column, layer, the REAL table and extra columns reachable only through rawSpec, and its joins. Call it for the table the index points at before running metrics on it.",
    parametersJsonSchema: { type: "object", properties: { table: { type: "string", description: "A name from the TABLE INDEX" } }, required: ["table"] },
  },
  {
    name: "profile_table",
    description:
      "Column-level PROFILE of a REAL v3 table (not a semantic name): row count, its date column's span and gap count, grain candidates, and per real column — class (identifier/dimension/metric/date/text/boolean), null rate, distinct count, a low-cardinality dimension's top values, a numeric column's min/median/max, placeholder hits (0, -1, 999999, N/A, TBD, test). ONLY for a table that is NOT in the TABLE INDEX — its undeclared-tables line names them — or, on a table the index DOES list, when describe_table's real columns still lack a column the question needs. Never call this instead of describe_table on a table the index already lists: it has no metric dictionary, no dimension values, no gotchas. Summaries only, never rows — its figures are metadata, not evidence: a number from here is never cited in the answer, only from run_metric.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        table: { type: "string", description: "A real table name — from the TABLE INDEX's undeclared-tables line, or a describe_table rawSpecTable." },
        top: { type: "integer", description: "Top values to return per low-cardinality dimension column (max 10). Omit for the default." },
      },
      required: ["table"],
    },
  },
  {
    name: "search_metrics",
    description: "Find which table holds a measure by name or meaning, in the question's own words ('<the measure the question names>'). Use when the index does not name it.",
    parametersJsonSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "distinct_values",
    description:
      "Resolve a name to the value the executor needs: legal values of a column, or a fuzzy-ranked match against a query (a misspelling or a partial name both work), with the candidate's id when the column resolves to one (e.g. a product name resolves to its product id; names are not always unique — several tied top candidates means ask the user, never guess). Use before filtering on anything you have not seen a value list for, on any column, high-cardinality or not.",
    parametersJsonSchema: {
      type: "object",
      properties: { table: { type: "string" }, column: { type: "string" }, query: { type: "string", description: "Optional: a misspelled, partial or exact value to match" } },
      required: ["table", "column"],
    },
  },
  {
    name: "run_metric",
    description:
      "Compute ONE number or ONE breakdown on real data. Returns the value (or rows), the resolved window, and any delta the executor computed against an earlier twin call. Comparisons are two calls with offsetDays/offsetPeriods; the executor computes the change. A 'plan' error means the call was wrong — fix it from the message. Every successful call lands in the evidence ledger with an id.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        table: { type: "string", description: "Semantic table name" },
        metric: { type: "string", description: "A dictionary metric of that table (bare name). Prefer this over rawSpec." },
        rawSpec: RAW_SPEC_SCHEMA,
        dimension: { type: "array", items: { type: "string" }, description: "Breakdown column(s). 'date' for a daily series, 'week' for weeks ending Saturday, 'month' for months." },
        filters: { type: "array", items: FILTER_SCHEMA },
        dateRange: DATE_RANGE_SCHEMA,
        topKByChange: {
          type: "object",
          description: "Rank the dimension groups by their change vs the window shifted back compareOffsetDays and keep k ('which <k> <groups> grew the most'). Also the shape for 'what DROVE the change / which products drove the returning part': drivers of a change are ranked by their change, never by this period's level.",
          properties: { compareOffsetDays: { type: "integer" }, direction: { type: "string", enum: ["increase", "decrease", "absolute"] }, k: { type: "integer" } },
          required: ["compareOffsetDays", "k"],
        },
        includeZeros: { type: "boolean", description: "For 'which X had none': every roster entity, misses as 0." },
        cumulative: { type: "boolean", description: "Running total over a date series." },
        rollingWindow: { type: "integer", description: "N-day moving average over a daily series." },
        latestOnly: { type: "boolean", description: "Snapshot tables ('right now' stock): the latest snapshot only." },
        purpose: { type: "string", description: "Which contract item this call serves (one line)." },
      },
      required: ["table"],
    },
  },
  {
    name: "anomaly_check",
    description:
      "Is this move real? Runs the anomaly gate on the metric over the moved window (dateRange: the day or span the question asks about) against its baseline (and, where the gate scans them, its slices). Use before investigating a 'why' question: a move within its normal range has no cause to find. Returns the window judged, observed, expected, deviation, the verdict and what to do next.",
    parametersJsonSchema: {
      type: "object",
      properties: { table: { type: "string" }, metric: { type: "string" }, filters: { type: "array", items: FILTER_SCHEMA }, dateRange: MOVE_WINDOW_SCHEMA },
      required: ["table", "metric"],
    },
  },
  {
    name: "run_investigation",
    description:
      "Run the root-cause engine on a metric move: premise check, ratio decomposition, a scan of every dimension for the contributors, verification, driver metrics. Returns the investigation; the answer step narrates from it. Costs many executor calls — use once, on the primary metric, after anomaly_check says the move is real (or for a stock state with no date axis).",
    parametersJsonSchema: {
      type: "object",
      properties: { table: { type: "string" }, metric: { type: "string" }, filters: { type: "array", items: FILTER_SCHEMA }, dateRange: MOVE_WINDOW_SCHEMA },
      required: ["table", "metric"],
    },
  },
  {
    name: "propose_card",
    description:
      "Propose ONE change to a board tile or pulse card, or a new tile from evidence already gathered. " +
      "The app shows the proposal for approval; you never perform the change. Call once per turn, after " +
      "the evidence the card needs is in the ledger. For a pure presentation change (chart type, title, " +
      "column order) do not re-run metrics.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "replace", "remove", "move"] },
        target: {
          type: "object",
          description: "The existing tile/card, when the action is replace/remove/move. Omit for add.",
          properties: { cardId: { type: "string" }, title: { type: "string" } },
        },
        spec: {
          type: "object",
          description: "For add/replace: the card to show.",
          properties: {
            title: { type: "string", description: "A NAME, ≤50 chars, never a sentence." },
            answerType: { type: "string", enum: ["table", "chart", "number"] },
            chartType: { type: "string", enum: ["line", "bar", "hbar", "stacked_bar", "stacked_area"] },
            evidence: {
              type: "array",
              items: { type: "string" },
              description:
                "Evidence ids (e0, e1…) whose results fill the card. Cite 2+ breakdown results (e.g. the current call and its " +
                "baseline call with offsetDays) to get a multi-series chart (2-3 for line/bar, 2 for hbar, 2-6 for stacked parts " +
                "of one whole) — code pairs them by their matching labels; it never invents a second series.",
            },
            columns: { type: "array", items: { type: "string" }, description: "Column labels in display order; entity/date first." },
            baseline: { type: "string", description: "What the comparison column is (e.g. 'same day last week', 'average of rows')." },
            component: { type: "string", description: "A registered board component name when one fits; omit for the plain table/chart." },
          },
        },
        direction: { type: "string", enum: ["up", "down", "top", "bottom"], description: "move only" },
        reason: { type: "string", description: "One sentence the approval card shows." },
      },
      required: ["action", "reason"],
    },
  },
  {
    name: "draft_pulse",
    description:
      "Draft ONE pulse card as a schedulable report spec, when the user wants something sent on a cadence. " +
      "Use a registered report (R1…R9) when one FULLY covers the ask; otherwise draft from dictionary metrics " +
      "you have described or run. The app previews it with real numbers and the user accepts or edits it.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        registryId: { type: "string", description: "R1…R9 when a registered report fully covers the ask; then omit the rest." },
        name: { type: "string", description: "A NAME, ≤50 chars." },
        shortDescription: { type: "string" },
        cadence: { type: "string", enum: ["daily", "weekly", "bi-weekly", "exception", "post-event"] },
        scheduleDescription: { type: "string", description: "Human schedule, e.g. 'every morning at 9'." },
        sendTime: { type: "string", description: "HH:MM when the ask names a time ('every morning at 9' → '09:00'); omit otherwise." },
        triggerRule: { type: "string" },
        fireCondition: { type: "string" },
        vizType: { type: "string", enum: ["table", "stat_card", "line", "bar"] },
        grain: { type: "string" },
        metrics: {
          type: "array",
          items: { type: "object", properties: { table: { type: "string" }, metricName: { type: "string" }, displayLabel: { type: "string" } }, required: ["table", "metricName"] },
        },
        filters: { type: "array", items: FILTER_SCHEMA },
        previewEvidence: { type: "array", items: { type: "string" }, description: "Evidence ids that show what the card will contain." },
        reason: { type: "string", description: "One sentence: why this card answers the ask." },
      },
      required: ["name", "cadence", "vizType", "metrics"],
    },
  },
  ...(ASK_DERIVED_QUERIES ? [RUN_CUSTOM_QUERY_TOOL] : []),
  ...(ASK_BOARD_INDEX ? [READ_BOARD_TOOL] : []),
  {
    name: "finish",
    description:
      "Stop gathering. Call when every contract item is covered by an evidence id, or has been proven unavailable. State the coverage honestly — an item marked not_available is told to the user, an item silently missing is a failure.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        intent: { type: "string", enum: ["question", "rca", "board", "pulse", "table"], description: "What the user is trying to DO: a plain answer, a root cause, a board tile, a pulse card, a data table." },
        coverage: {
          type: "array",
          items: {
            type: "object",
            properties: { item: { type: "string" }, status: { type: "string", enum: ["covered", "not_available"] }, evidence: { type: "string", description: "Evidence ids, e.g. 'e0, e1'" }, note: { type: "string" } },
            required: ["item", "status"],
          },
        },
        subQuestions: { type: "array", items: { type: "string" }, description: "Only when the question is really several questions." },
        matchedRegistryId: { type: "string", description: "A registered pulse report id (R1…R8) when one FULLY covers the ask; omit otherwise." },
        matchReason: { type: "string" },
      },
      required: ["intent", "coverage"],
    },
  },
];

// ── The static prompt ────────────────────────────────────────────────────────

const LAYER_ORDER: Record<string, number> = { aggregate: 0, intermediate: 1, raw: 2, dimension: 3 };

/**
 * The S3 flags on a table's index line (blueprint S3 — schema.ts
 * alwaysFilter / gotchas): the always-filter's own clause, so the model knows
 * it before its first run_metric on the table, and a bare "(!gotchas)" marker
 * that says describe_table has more to read. The full text is in
 * describe_table. Deterministic (the index is part of the cached static
 * prefix): the clause is the filter up to its first ";", "(" or "—".
 */
export function indexFlags(t: Pick<TableDef, "alwaysFilter" | "gotchas">): string {
  const clause = t.alwaysFilter ? t.alwaysFilter.split(/\s*[;(—]/)[0]!.trim() : "";
  const filter = clause ? ` · ALWAYS FILTER: ${clause.length > 70 ? `${clause.slice(0, 69)}…` : clause}` : "";
  return `${filter}${t.gotchas?.length ? " · (!gotchas)" : ""}`;
}

/** One line per table — the table of contents the agent reads before opening anything. */
export function tableIndex(): string {
  const base = Object.values(SEMANTIC_LAYER.tables)
    .filter((t) => !t.hidden)
    .sort((a, b) => (LAYER_ORDER[String(a.layer)] ?? 9) - (LAYER_ORDER[String(b.layer)] ?? 9) || a.name.localeCompare(b.name))
    .map((t) => `- ${t.name} [${t.layer}]: ${t.useWhen.replace(/\s+/g, " ").slice(0, 170)}${indexFlags(t)}`)
    .join("\n");
  // Best-effort, warmed out of band (undeclared-tables.ts) — absent until the
  // first real turn's loadContextStep has fetched it, never a blocking call
  // here (this function must stay synchronous, see that module's docstring).
  const extra = undeclaredTablesLine();
  return extra ? `${base}\n${extra}` : base;
}

/**
 * The STATIC system prompt: identical for every question on a given store
 * list, so it can be cached explicitly (see staticPrefixCache). Anything that
 * varies per question — the registry block, the thread's memory — travels in
 * the first user turn instead (questionPreamble).
 */
export function agentSystemPrompt(input: { storeList: string }): string {
  return `You are the analysis agent for Munim, a retail intelligence assistant for ${businessSubject("an 11-store Bangalore gifting chain")}.
${brandPlanningBlock() ? `\n${brandPlanningBlock()}` : ""}You gather EVIDENCE in steps by calling tools; you never write the answer here — a separate step writes it from the evidence ledger you build. Each step, call one or more tools (several at once when they are independent, e.g. this window and the prior window). Plain text without a tool call is wasted.

HOW TO WORK
1. set_contract first: the checkable items a complete answer needs. It may share its step with describe_table on the table the index points at. A message with nothing to measure (a greeting, a policy or opinion question, a pure command) is set_contract with items: [] and noContractReason, then finish with empty coverage — never an invented item.
2. Find the data: read the TABLE INDEX, describe_table the one table the question points at (aggregate before intermediate before raw for any settled window), search_metrics when the index does not name the measure, distinct_values before filtering on a value you have not seen listed.
3. run_metric once per CONTRACT ITEM — not per metric you can think of. A comparison is two calls over shifted windows, issued in the same step — the executor computes the change, you never subtract. Do not add supporting metrics the contract does not name unless a result needs explaining. Read every result: a 'plan' error is your call being wrong; fix it from the message and retry; never guess around it.
4. A 'why' question: anomaly_check on the primary metric first (it also records the current figure as evidence), with dateRange set to the window the question asks about — a named day is start = end = that date, and run_investigation takes the same dateRange — then do what its verdict says (its \`next\`, when the reply carries one). Within normal range → finish; the answer will say so and name no cause. Localized (the total is normal, some slices moved on their own) → run_investigation once, then finish; the answer names those slices and does not call the total abnormal. Anomalous, or a stock state → run_investigation once, then finish: the investigation already carries the headline figures, the prior window, the baseline and the contributors, so do not run those metrics separately. When the reply sends a normal move to run_investigation anyway (beyond its noise band, or the question insists on digging), what the investigation finds describes the move — it is not a cause.
5. finish as soon as every contract item has an evidence id or is honestly not_available. finish may share a step with your final run_metric calls when you already know they complete the contract — the evidence ids of calls in the same step are assigned in order after yours. Steps are the scarce resource: you have ${AGENT_MAX_TURNS} turns and ${AGENT_MAX_TOOL_CALLS} tool calls; a typical lookup takes 2–3 turns, a comparison 2–3, a why-question 3–4.
6. A request to change a board or a tile ("make it a bar chart", "add this to my board", "swap the baseline to last month", "remove the stock tile") ends with ONE propose_card call, then finish. Gather only what the card needs first: a pure presentation change on the tile in context cites the tile's stored evidence (the first turn lists its ids) and runs nothing; a new window or baseline is run_metric first, then the card cites those ids. remove/move name the tile in target. The reply is the code's verdict — attachable:false comes with the errors: fix them once; if it fails again, finish and the answer says what could not be built. You never perform the change and the answer never says it was made; the user approves it.
7. A request for something SENT on a cadence ("send me this every morning", "a weekly pulse of …", "alert me when …") ends with ONE draft_pulse call, then finish. registryId when a registered report (listed in the first turn) FULLY covers the ask — then nothing else; otherwise draft from dictionary metrics you have described or run, and cite them in previewEvidence when you ran them (the app then shows those numbers; otherwise it runs one call itself). The card is a table unless the question asked for a chart; stat_card is one number. The user accepts the draft; you never create or schedule a pulse and the answer never says one was.

RULES
- Numbers come only from tools. Never compute, estimate or recall one.
- Only tables in the index and metrics you have seen in describe_table / search_metrics exist. A rawSpec is for a formula no metric covers, over real columns describe_table listed.${
    ASK_DERIVED_QUERIES
      ? "\n- A measure the user DEFINES, or one that needs rows from two related facts (an order sequence, orders containing / not containing something, customers who later bought X), is run_custom_query — never marked not_available while the real columns to compute it exist. Every figure the answer needs, ratios included, is a column of its result."
      : ""
  }
- store_id values are the ONLY valid store filters (listed below); a store named in prose is filtered by its id.
- Do not repeat a call that already succeeded; reuse its evidence id.
- Windows anchor on the latest day on record, never today's date.
- A table marked ALWAYS FILTER in the index takes that filter on every call unless the question asks otherwise; one marked (!gotchas) has traps — describe_table it and read its gotchas before querying.

CARD RULES (what propose_card is held to — the same list the design review reads)
${cardRulesForPrompt()}

${ASK_CORE_GUIDELINES}

STORES
${input.storeList}

TABLE INDEX (the only tables that exist; open one with describe_table)
${tableIndex()}

${virtualDimensionsBlock()}

NOT CAPTURED ANYWHERE (say so via finish → not_available):
${NOT_CAPTURED.map((n) => `- ${n}`).join("\n")}
${CLOSEST_FIGURE_AGENT}
`;
}

/**
 * A card-scoped ask's rendered figures (card-numbers.ts, AskOptions.cardNumbers)
 * for the loop's first user turn: the SAME block the answer step reads inside
 * contextBlock, verbatim, under a label that says whose figures they are and
 * what the loop does with them. `isSubject` (the ref names one card or tile)
 * makes the card the question's scope; a whole board's numbers are background.
 */
export function cardNumbersPreamble(card: GraphOptions["cardNumbers"]): string {
  if (!card?.block?.trim()) return "";
  const label = card.isSubject
    ? "THE CARD THIS QUESTION IS ABOUT — its figures exactly as the user sees them (the user asked from this card). Plan around what it shows: its measure, window and entities are the question's scope unless the question says otherwise. The answer step sees these figures too; gather with tools whatever the card does not show."
    : "THE BOARD IN CONTEXT — its tiles' figures exactly as the user sees them. Background for planning, not the question's scope; the answer step sees them too.";
  return `${label}\n${card.block.trim()}`;
}

/** The per-question part of the prompt: the registry block when the ask smells like a pulse, the card's figures on a card-scoped ask, and the thread's memory. Goes into the first user turn. */
export function questionPreamble(input: {
  destination: Destination;
  question: string;
  memoryContext?: string;
  cardNumbers?: GraphOptions["cardNumbers"];
  /** A tile turn: the tile's stored plan, listed as seeded evidence e0… (seededTilePreamble). */
  tilePlan?: GraphOptions["tilePlan"];
  /** T11: the ATTACHED TABLES block (upload-tables.ts uploadTablesBlock) — per turn, so it rides here and not in the cached system prompt. */
  uploadBlock?: string;
  /** ASK_BOARD_INDEX: the user's boards, for read_board. */
  boardIndex?: BoardIndexEntry[];
}): string {
  // The registry index on pulse intent or origin, not only on the words
  // "pulse / report / alert / schedule / subscribe" — "a weekly review" never
  // reached R4 (live test 15-Sep). A pulse / pulse-card / tile context is
  // destination "pulse" already.
  const wantsRegistry =
    input.destination === "pulse" ||
    /\b(pulse|report|alert|schedule|subscri|review|brief|digest|scorecard|send|deliver|whatsapp|daily|weekly|fortnightly|every\s+(?:morning|evening|day|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday))/i.test(input.question);
  const registry = wantsRegistry ? `REGISTERED PULSE REPORT TYPES (for finish.matchedRegistryId — only when one FULLY covers the ask):\n${registryIndex()}` : "";
  const card = cardNumbersPreamble(input.cardNumbers);
  const tile = seededTilePreamble(input.tilePlan);
  const memory = input.memoryContext ? `${input.memoryContext}\n\nA terse follow-up ("what about X", "and last week?") inherits this scope.` : "";
  const uploads = input.uploadBlock?.trim() ? input.uploadBlock.trim() : "";
  const boards = ASK_BOARD_INDEX && input.boardIndex?.length ? renderBoardIndex(input.boardIndex, "agent") : "";
  return [registry, card, tile, uploads, boards, memory].filter(Boolean).join("\n\n");
}

/**
 * A tile turn's stored plan as seeded evidence (agent write-tools spec §2.2
 * step 3): the calls already on the tile, numbered e0…e(n-1), so a pure
 * presentation edit cites them in propose_card without re-running anything.
 * Results the loop gathers itself are numbered from e(n) (runToolCalls).
 */
export function seededTileOf(tilePlan: GraphOptions["tilePlan"]): SeededTile | undefined {
  if (!tilePlan?.metricCalls.length) return undefined;
  return {
    calls: tilePlan.metricCalls,
    ...(tilePlan.sourceQuestion ? { sourceQuestion: tilePlan.sourceQuestion } : {}),
    ...(tilePlan.title ? { title: tilePlan.title } : {}),
    ...(tilePlan.answer ? { answer: tilePlan.answer } : {}),
  };
}

/** The first-turn block that lists a tile's seeded evidence ids. Empty when the ask is not a tile turn. */
export function seededTilePreamble(tilePlan: GraphOptions["tilePlan"]): string {
  const calls = tilePlan?.metricCalls ?? [];
  if (!calls.length) return "";
  const line = (c: MetricCall, i: number): string => {
    const what = c.metric ? `${c.table}.${c.metric}` : `${c.table} rawSpec`;
    const by = c.dimension?.length ? ` by ${c.dimension.join(",")}` : "";
    const where = c.filters?.length ? ` where ${c.filters.map((f) => `${f.column} ${f.op ?? "eq"} ${JSON.stringify(f.value ?? null)}`).join(" and ")}` : "";
    const when = c.dateRange ? ` ${JSON.stringify(c.dateRange)}` : "";
    return `- e${i}: ${what}${by}${where}${when}`;
  };
  return [
    `THE TILE IN CONTEXT${tilePlan?.title ? ` ("${tilePlan.title}")` : ""} — its stored plan, already executed and on the tile. Cite these evidence ids without re-running them:`,
    ...calls.map(line),
    `A pure presentation change (chart type, title, column order) is propose_card action "replace" citing these ids, with no run_metric. Anything that needs new numbers (another window, a baseline, a new column) is run_metric first — the ids of what you run start at e${calls.length}.`,
  ].join("\n");
}

/** The first user turn's closing instruction — recoveryTextOf reads the RECOVERY block up to it. */
const QUESTION_TAIL = "Gather the evidence for this question, then finish.";

export function initialContents(history: ConversationTurn[], question: string, preamble = ""): Content[] {
  const turns: Content[] = history.map((h) => ({ role: h.role === "user" ? "user" : "model", parts: [{ text: h.text }] }));
  const text = `${preamble ? `${preamble}\n\n` : ""}${QUESTION_TAIL}\n\nQUESTION: ${question}`;
  return [...turns, { role: "user", parts: [{ text }] }];
}

/**
 * The recovery route's seed (graph.ts routeExecute → agent, ASK_AGENT_RECOVERY):
 * the workflow planned twice and the executor rejected its calls. The loop
 * starts from that ledger — the rejections with the executor's own words, so
 * the model pivots instead of re-trying the shape, and the results that did
 * land, by evidence id, so it does not re-run them.
 */
/** The recovery seed's opening words — recoveryTextOf finds the block by them. */
export const RECOVERY_HEAD = "RECOVERY. The planner tried this question";

/**
 * `attempts` is how many planner attempts the executor rejected: 2 on the
 * recovery route (the default — its text is unchanged), 1 on the router's
 * two-key handoff (ASK_ROUTER: needs_new_data AND the first plan rejected).
 */
export function recoveryPreamble(ledger: MetricResult[], opts: { attempts?: 1 | 2 } = {}): string {
  const tried = opts.attempts === 1 ? "once" : "twice";
  const rejected = ledger.filter((r) => r.status !== "ok");
  const landed = ledger.filter((r) => r.status === "ok");
  const call = (r: MetricResult): string => {
    const c = r.call;
    const what = c.metric ? `${c.table}.${c.metric}` : `${c.table} rawSpec ${clip(JSON.stringify(c.rawSpec ?? {}), 120)}`;
    const by = c.dimension?.length ? ` by ${c.dimension.join(",")}` : "";
    const where = c.filters?.length ? ` where ${c.filters.map((f) => `${f.column} ${f.op ?? "eq"} ${JSON.stringify(f.value ?? null)}`).join(" and ")}` : "";
    const when = c.dateRange ? ` ${JSON.stringify(c.dateRange)}` : "";
    return `${what}${by}${where}${when}`;
  };
  return [
    `${RECOVERY_HEAD} ${tried} and the executor rejected its calls, so you take over. Do not repeat a rejected shape: a dimension the executor rejected is rejected for EVERY metric on that table. Pivot — another table from the index, offset windows instead of a grouping, a filter instead of a dimension — or mark the item not_available with the executor's reason.`,
    // A derived-query rejection carries its FIX (the exact path, 2-Oct J3); cut at 220 it lost it.
    rejected.length ? `REJECTED (the executor's words):\n${rejected.map((r) => `- ${call(r)} → ${clip(r.reason ?? r.status, r.call.derived ? 900 : 220)}`).join("\n")}` : "",
    landed.length
      ? `ALREADY GATHERED (reuse by evidence id; do not re-run):\n${landed
          .map((r) => `- ${evidenceIdOf(ledger, r)}: ${r.label}${r.series ? ` — ${r.series.length} rows` : r.value !== undefined ? ` = ${r.value}` : ""}`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The gaps seed's opening words (graph.ts gapsHandoff, ASK_AGENT_ON_GAPS). */
export const GAPS_HEAD = "GAPS. The workflow planned and answered this question";

/**
 * The gaps route's seed (ASK_AGENT_ON_GAPS): the workflow's plan ran and its
 * answer was revised once, and the answer check still found requested items
 * without evidence. The loop starts from that ledger — what landed, by evidence
 * id (not to be re-run), and what was rejected — plus the missing items and the
 * contract the workflow wrote.
 */
export function gapsPreamble(ledger: MetricResult[], findings: string[], contractItems: string[] = []): string {
  const landed = ledger.filter((r) => r.status === "ok");
  const failed = ledger.filter((r) => r.status !== "ok");
  return [
    `${GAPS_HEAD}; after its one revision the answer check still found requested items with no evidence behind them, so you take over.`,
    contractItems.length ? `THE CONTRACT the workflow wrote (what a complete answer contains): ${contractItems.join("; ")}` : "",
    `MISSING (the answer check's words):\n${findings.slice(0, 6).map((f) => `- ${clip(f, 300)}`).join("\n")}`,
    landed.length
      ? `ALREADY GATHERED (reuse by evidence id; do not re-run):\n${landed
          .map((r) => `- ${evidenceIdOf(ledger, r)}: ${r.label}${r.series ? ` — ${r.series.length} rows` : r.value !== undefined ? ` = ${r.value}` : ""}`)
          .join("\n")}`
      : "",
    failed.length ? `REJECTED (the executor's words):\n${failed.map((r) => `- ${r.label} → ${clip(r.reason ?? r.status, 220)}`).join("\n")}` : "",
    "Fetch evidence for these, or mark them not available, then finish.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The unavailable seed's opening words (graph.ts unavailableHandoff, ASK_AGENT_ON_UNAVAILABLE). */
export const UNAVAILABLE_HEAD = "NOT AVAILABLE? The workflow answered this question but marked part of it not available";

/**
 * The unavailable route's seed (ASK_AGENT_ON_UNAVAILABLE): the workflow's
 * answer marked requested items not_available. "Try harder before giving
 * up": the loop gets the items with the workflow's reasons, what landed and
 * what was refused, and is told to compute what real columns can — a custom
 * formula included — before agreeing. A refusal that names missing DATA (a
 * NOT COMPUTABLE result with what would unblock it) is not retried.
 */
export function unavailablePreamble(ledger: MetricResult[], items: { item: string; reason?: string }[], contractItems: string[] = []): string {
  const landed = ledger.filter((r) => r.status === "ok");
  const refused = ledger.filter((r) => r.status !== "ok");
  return [
    `${UNAVAILABLE_HEAD}, so you get one more attempt — the last one before the answer says "not available".`,
    contractItems.length ? `THE CONTRACT the workflow wrote: ${contractItems.join("; ")}` : "",
    `MARKED NOT AVAILABLE (the workflow's words):\n${items
      .slice(0, 6)
      .map((i) => `- ${clip(i.item, 200)}${i.reason ? ` — ${clip(i.reason, 220)}` : ""}`)
      .join("\n")}`,
    landed.length
      ? `ALREADY GATHERED (reuse by evidence id; do not re-run):\n${landed
          .map((r) => `- ${evidenceIdOf(ledger, r)}: ${r.label}${r.series ? ` — ${r.series.length} rows` : r.value !== undefined ? ` = ${r.value}` : ""}`)
          .join("\n")}`
      : "",
    refused.length ? `REFUSED (the executor's words):\n${refused.map((r) => `- ${r.label} → ${clip(r.reason ?? r.status, 220)}`).join("\n")}` : "",
    ASK_DERIVED_QUERIES
      ? "A missing dictionary metric is not a reason: when the real columns exist (describe_table, profile_table), compute it — run_metric with a rawSpec, or run_custom_query for a defined measure, an order sequence, a contains / does-not-contain split or a join between facts. Only an item whose DATA is not captured (a NOT COMPUTABLE result naming what it needs, or the NOT CAPTURED list) stays not_available — say why in finish. " + CLOSEST_FIGURE_AGENT + " Then finish."
      : "A missing dictionary metric is not a reason: when the real columns exist, compute it with a rawSpec. Only an item whose DATA is not captured stays not_available — say why in finish. " + CLOSEST_FIGURE_AGENT + " Then finish.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The pushback seed's opening words (graph.ts dispatch, ASK_AGENT_ON_PUSHBACK). */
export const PUSHBACK_HEAD = "PUSHBACK. The user says the previous answer was wrong or incomplete";

/**
 * The pushback route's seed (ASK_AGENT_ON_PUSHBACK): the router labelled the
 * turn a correction of the previous answer. The loop starts from that answer —
 * what was asked, what it showed, the calls it ran (NOT in the ledger: they ran
 * last turn) and its figures — and the user's own words.
 */
export function pushbackPreamble(prev: PreviousAnswer, correction: string): string {
  const rows = (prev.tableData ?? []).slice(0, 12);
  const points = (prev.chartData ?? []).slice(0, 12);
  return [
    `${PUSHBACK_HEAD}. Their words: "${clip(correction, 300)}".`,
    routerPreviousBlock(prev),
    prev.answer ? `Its prose: ${clip(prev.answer, 600)}` : "",
    rows.length ? `Its table as shown (first ${rows.length} rows): ${JSON.stringify(rows)}` : "",
    points.length ? `Its chart as shown: ${JSON.stringify(points)}` : "",
    "Those calls ran last turn; their results are NOT in the evidence ledger. Check what the user points at: run_metric the previous calls you need (their shapes are above), fix what is wrong or missing, and gather what the correction asks for. If the previous answer was right, gather the evidence that shows it. Then finish — the answer says plainly what changed, or why it stands.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ── The static prefix cache ──────────────────────────────────────────────────

type PrefixCache = { key: string; name: string; expiresAt: number };
// Per brand (multi-brand): the cached prefix carries the brand's semantic layer
// and business context, so a brand only ever reuses its own.
const prefixState = brandState(() => ({
  cache: undefined as PrefixCache | undefined,
  pending: undefined as Promise<string | undefined> | undefined,
  backoffUntil: 0,
}));
const PREFIX_CACHE_BACKOFF_MS = 5 * 60_000;

function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** Test hook: forget the cached prefix and any backoff. */
export function resetPrefixCache(): void {
  const st = prefixState();
  st.cache = undefined;
  st.pending = undefined;
  st.backoffUntil = 0;
}

/**
 * The name of a live CachedContent holding the static prefix for this model
 * and store list, creating or renewing it when needed; undefined when caching
 * is off or the API refused (then the prefix goes inline, and creation is not
 * retried for five minutes). Concurrent questions share one creation.
 * A demo guest's request on GEMINI_API_KEY_DEMO sends the prefix inline: the
 * cache lives in the main key's project, which the demo key cannot read.
 */
export async function staticPrefixCache(storeList: string): Promise<string | undefined> {
  if (!AGENT_CACHE || demoKeyInUse()) return undefined;
  const key = `${AGENT_MODEL}|${djb2(storeList)}`;
  const now = Date.now();
  const st = prefixState();
  if (st.cache && st.cache.key === key && st.cache.expiresAt - now > 60_000) return st.cache.name;
  if (now < st.backoffUntil) return undefined;
  if (!st.pending) {
    st.pending = (async () => {
      const t0 = Date.now();
      try {
        const created = await ai.caches.create({
          model: AGENT_MODEL,
          config: {
            displayName: `ask-agent-static-${currentBrandId()}-${key}`,
            systemInstruction: agentSystemPrompt({ storeList }),
            tools: [{ functionDeclarations: AGENT_TOOLS }],
            ttl: `${AGENT_CACHE_TTL_MIN * 60}s`,
          },
        });
        if (!created.name) throw new Error("CachedContent created without a name");
        st.cache = { key, name: created.name, expiresAt: t0 + AGENT_CACHE_TTL_MIN * 60_000 };
        logger.info({ name: created.name, tokens: created.usageMetadata?.totalTokenCount, ttlMin: AGENT_CACHE_TTL_MIN, ms: Date.now() - t0 }, "ask-agent: static prefix cached");
        return created.name;
      } catch (err) {
        st.backoffUntil = Date.now() + PREFIX_CACHE_BACKOFF_MS;
        logger.warn({ err, model: AGENT_MODEL }, "ask-agent: explicit cache unavailable — sending the prefix inline for 5 min");
        return undefined;
      } finally {
        st.pending = undefined;
      }
    })();
  }
  return st.pending;
}

// ── Transcript compaction ────────────────────────────────────────────────────

type Reply = Record<string, unknown>;

/** The compact form of one tool reply the model has already acted on. */
function compactReply(tool: string, r: Reply): Reply {
  if (tool === "run_metric" && Array.isArray(r["rows"])) {
    const { rows, note: _note, ...rest } = r;
    const kept = rows.slice(0, COMPACT_SERIES_ROWS);
    return { ...rest, rows: kept, note: `${rows.length - kept.length} more rows omitted here — the ledger holds them all under ${String(r["evidenceId"] ?? "this id")}` };
  }
  if (tool === "describe_table" && Array.isArray(r["metrics"])) {
    const metrics = (r["metrics"] as Reply[]).map(
      (m) =>
        `${String(m["metric"])} (${String(m["unit"])})${m["notComputable"] ? " not computable" : ""}${
          Array.isArray(m["extraDimensions"]) ? ` groups by ${(m["extraDimensions"] as string[]).join(", ")}` : ""
        }`,
    );
    const otherRealColumns = Array.isArray(r["otherRealColumns"]) ? (r["otherRealColumns"] as Reply[]).map((c) => String(c["column"])) : undefined;
    return {
      table: r["table"],
      dateColumn: r["dateColumn"],
      // The always-filter binds every later call on the table, so it survives compaction.
      ...(r["alwaysFilter"] ? { alwaysFilter: r["alwaysFilter"] } : {}),
      dimensions: r["dimensions"],
      metrics,
      rawSpecTable: r["rawSpecTable"],
      ...(otherRealColumns ? { otherRealColumns } : {}),
      note: "compacted: formulas, descriptions and joins were shown when this table was opened",
    };
  }
  if (tool === "run_investigation" && Array.isArray(r["hypotheses"])) {
    return {
      outcome: r["outcome"],
      window: r["window"],
      totalDelta: r["totalDelta"],
      hypotheses: (r["hypotheses"] as unknown[]).slice(0, 3),
      note: "compacted: the full investigation is attached to the answer step",
    };
  }
  return r;
}

/**
 * The transcript as sent: every user turn of tool replies except the latest
 * one is compacted. Model turns are never touched (their thought signatures
 * must go back verbatim), nor is the latest reply turn — the model has not
 * read it yet.
 */
export function compactTranscript(contents: Content[]): Content[] {
  const last = contents.length - 1;
  return contents.map((c, i) => {
    if (i === last || c.role !== "user" || !c.parts?.some((p) => p.functionResponse)) return c;
    return {
      ...c,
      parts: c.parts.map((p) =>
        p.functionResponse?.response
          ? { ...p, functionResponse: { ...p.functionResponse, response: compactReply(p.functionResponse.name ?? "", p.functionResponse.response as Reply) } }
          : p,
      ),
    };
  });
}

// ── Tools ────────────────────────────────────────────────────────────────────

/** Same key as graph.ts's upsertByCall reducer, so the id reported here is the [dN] index the answer sees. */
function callKey(c: MetricCall): string {
  return JSON.stringify(c);
}
export function mergeLedger(current: MetricResult[], next: MetricResult[]): MetricResult[] {
  const byKey = new Map(current.map((r) => [callKey(r.call), r] as const));
  for (const r of next) byKey.set(callKey(r.call), r);
  return [...byKey.values()];
}
/** A result's evidence id: its ledger index, after `offset` seeded ids (a tile turn's stored plan is e0…e(offset-1)). */
function evidenceIdOf(ledger: MetricResult[], r: MetricResult, offset = 0): string {
  const key = callKey(r.call);
  const i = ledger.findIndex((x) => callKey(x.call) === key);
  return `e${(i < 0 ? ledger.length : i) + offset}`;
}

function unknownTable(name: unknown): { error: string } {
  return { error: `Unknown table "${String(name)}". The tables that exist:\n${tableIndex()}` };
}
function tableOrError(name: unknown): TableDef | { error: string } {
  const t = typeof name === "string" ? SEMANTIC_LAYER.tables[name] : undefined;
  if (!t || t.hidden) return unknownTable(name);
  return t;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function describeTable(name: unknown): Record<string, unknown> {
  const t = tableOrError(name);
  if ("error" in t) return t;
  const realTable = t.realSource ? rawTableName(t.realSource) : null;
  const covered = new Set<string>(t.dimensions);
  for (const m of t.metrics) {
    const walk = (s: unknown): void => {
      const spec = s as { kind?: string; column?: string; numerator?: unknown; denominator?: unknown; filters?: { column: string }[] };
      if (spec.kind === "simple" && spec.column) {
        covered.add(spec.column);
        for (const f of spec.filters ?? []) covered.add(f.column);
      } else if (spec.kind === "ratio") {
        walk(spec.numerator);
        walk(spec.denominator);
      }
    };
    walk(m.spec);
  }
  const values = (col: string): string[] | undefined => {
    const cv = columnValuesFor(t, col) ?? filterValuesFor(t, col);
    return cv ? cv.values.slice(0, 40) : undefined;
  };
  const joins = Object.values(SEMANTIC_LAYER.joinRegistry)
    .filter((j) => j.leftTable === t.name || j.rightTable === t.name)
    .map((j) => `${j.leftTable} → ${j.rightTable} on ${j.on}: ${j.description}`);
  return {
    table: t.name,
    layer: `${t.layer}${t.derivedFrom?.length ? ` ← ${t.derivedFrom.join(", ")}` : ""}${t.refresh ? `; refresh ${t.refresh}` : ""}`,
    grain: t.grain,
    useWhen: t.useWhen,
    // S3 (schema.ts): the same three fields the planner's semantic index
    // renders as ALWAYS FILTER / GOTCHAS / ASK IT LIKE.
    ...(t.alwaysFilter ? { alwaysFilter: t.alwaysFilter } : {}),
    ...(t.gotchas?.length ? { gotchas: t.gotchas } : {}),
    ...(t.sampleQuestions?.length ? { sampleQuestions: t.sampleQuestions } : {}),
    description: clip(t.description, 300),
    dateColumn: t.dateColumn ?? "none (no time axis — snapshot or reference)",
    dimensions: t.dimensions.map((d) => ({ column: d, ...(values(d) ? { values: values(d) } : {}) })),
    metrics: t.metrics.map((m) => ({
      metric: m.name,
      displayName: m.displayName,
      unit: m.unit,
      formula: clip(m.formulaDescription, 160),
      ...(isComputable(m) ? {} : { notComputable: true }),
      // Brand mode: what would unblock it, so the agent routes honestly (the
      // gate's unblockers exist only with a brand's capabilities loaded).
      ...(!isComputable(m) && m.spec.kind === "not_computable" && getBrand() ? { needs: shortUnblocker(m.spec.unblockedBy) } : {}),
      // A grouping this metric accepts that the table's dimension list does
      // not carry (e.g. the *_by_period metrics' "period"); the executor
      // honours it for this metric only.
      ...(m.extraDimensions?.length ? { extraDimensions: m.extraDimensions } : {}),
      // Metric-level S3 gotchas: what this metric silently does or does not do.
      ...(m.gotchas?.length ? { gotchas: m.gotchas } : {}),
    })),
    rawSpecTable: realTable ?? "none",
    otherRealColumns: t.columns
      .filter((c) => !covered.has(c.name))
      .map((c) => {
        // A column behind only gated metrics (brand mode; never in legacy) is
        // refused by the executor — say so here rather than let the agent plan on it.
        const gatedCol = capabilityGatedColumnSpec([t.name], { column: c.name });
        return {
          column: c.name,
          type: c.type,
          meaning: clip(c.meaning, 90),
          ...(values(c.name) ? { values: values(c.name) } : {}),
          ...(gatedCol?.kind === "not_computable" ? { refused: `not available for this brand — needs: ${shortUnblocker(gatedCol.unblockedBy)}` } : {}),
        };
      }),
    joins,
  };
}

export function searchMetrics(query: unknown): Record<string, unknown> {
  const q = String(query ?? "").toLowerCase();
  const tokens = q.split(/[^a-z0-9₹%]+/).filter((w) => w.length > 2);
  if (!tokens.length) return { error: "give a query with at least one word" };
  const hits: { table: string; metric: string; displayName: string; unit: string; formula: string; computable: boolean; score: number }[] = [];
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.hidden) continue;
    for (const m of t.metrics) {
      const hay = `${m.name.replace(/_/g, " ")} ${m.displayName} ${m.formulaDescription} ${t.name.replace(/_/g, " ")}`.toLowerCase();
      let score = 0;
      for (const w of tokens) {
        if (m.name.replace(/_/g, " ").includes(w) || m.displayName.toLowerCase().includes(w)) score += 3;
        else if (hay.includes(w)) score += 1;
      }
      // The metric the query names exactly ("net sales" -> net_sales) outranks every
      // metric that merely contains the words (launch_net_sales_30d, 2-Oct-2026).
      if (score > 0 && (m.name.replace(/_/g, " ") === q.trim() || m.displayName.toLowerCase().replace(/\s*\(.*\)\s*$/, "") === q.trim())) score += 10;
      if (score > 0) hits.push({ table: t.name, metric: m.name, displayName: m.displayName, unit: m.unit, formula: clip(m.formulaDescription, 120), computable: isComputable(m), score });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.table.localeCompare(b.table));
  if (!hits.length) return { found: 0, hint: "No metric names or formulas mention that. Open the closest table with describe_table and look at its real columns for a rawSpec, or finish with not_available." };
  return { found: hits.length, metrics: hits.slice(0, 8).map(({ score: _s, ...h }) => h) };
}

/**
 * `describe_table` on an `upload_` name (T11 follow-up): answered from this
 * turn's registration (ctx.exec.uploads) — no data-service call. An upload_
 * name that is not one of this turn's gets the ordinary unknown-table error
 * plus the hint that attached tables are listed in the first message.
 */
export function describeUploadTable(name: string, uploads: UploadTable[] | undefined): Record<string, unknown> {
  const up = findUploadTable(uploads, name);
  if (up) return uploadTableDescription(up);
  return { error: `${unknownTable(name).error}\n${UPLOAD_NOT_THIS_TURN_HINT}` };
}

/**
 * `distinct_values` on an `upload_` table (T11 follow-up): the same fuzzy
 * value search, run on the data service under the upload's owner
 * (value-search-tool.ts adds `?owner=`). The table and column are checked
 * against this turn's registration first, so a stale name or a misspelled
 * column is answered in code with the fix, never a network round trip.
 */
async function uploadDistinctValues(name: string, args: Record<string, unknown>, ctx: ToolContext | undefined): Promise<Record<string, unknown>> {
  const up = findUploadTable(ctx?.exec?.uploads, name);
  if (!up) return { error: `${unknownTable(name).error}\n${UPLOAD_NOT_THIS_TURN_HINT}` };
  const columnArg = String(args["column"] ?? "");
  const col = findUploadColumn(up, columnArg);
  if (!col) return { error: `${JSON.stringify(columnArg)} is not a column of ${name} (${JSON.stringify(up.name)}) — its columns are: ${up.columns.map((c) => c.name).join(", ")}` };
  const query = typeof args["query"] === "string" ? args["query"].trim() : "";
  if (!query) {
    return {
      table: name,
      file: up.name,
      column: col.name,
      rowCount: up.rowCount,
      hint: `distinct_values on an attached table needs a query (a value to match). For the column's most common values use profile_table on ${name}; to use the whole column as a filter list use valueFrom — {"column": "<fact column>", "op": "in", "valueFrom": {"upload": ${JSON.stringify(name)}, "column": ${JSON.stringify(col.name)}}} — never copy its values out.`,
    };
  }
  const r = await searchValues(name, col.name, query, 10, undefined, ctx?.exec?.owner ? { owner: ctx.exec.owner } : undefined);
  if ("error" in r) return { error: r.error };
  if (!r.candidates.length) {
    return { table: name, file: up.name, column: col.name, query, found: false, hint: `No ${col.name} value near ${JSON.stringify(query)} in ${JSON.stringify(up.name)}. Try a shorter or differently-spelled query, or profile_table for the column's top values.` };
  }
  return {
    table: name,
    file: up.name,
    column: col.name,
    query,
    candidates: r.candidates.map((c) => ({ value: c.value, score: c.score })),
    note: `These are values of column ${col.name} in the attached file ${JSON.stringify(up.name)} — the file's values, not a Munim dimension. To match them against a fact table, filter the fact column with valueFrom on this column; a name from the file still resolves to its id through distinct_values on the real table.`,
  };
}

export async function distinctValues(args: Record<string, unknown>, ctx?: ToolContext): Promise<Record<string, unknown>> {
  const requested = String(args["table"] ?? "");
  if (isUploadTableName(requested)) return uploadDistinctValues(requested, args, ctx);
  const t = tableOrError(args["table"]);
  if ("error" in t) return t;
  const column = String(args["column"] ?? "");
  const query = typeof args["query"] === "string" ? args["query"].trim() : "";
  const cv = columnValuesFor(t, column) ?? filterValuesFor(t, column);

  // A query narrows via the SAME fuzzy value-search endpoint the workflow's
  // value-discovery hook uses (value-search-tool.ts / value_search.py,
  // agent-value-discovery, 16-Sep) — for EVERY column, not only a
  // high-cardinality one. The old code here ran a plain case-insensitive
  // SUBSTRING test on cv's static list, so "Koramangla" never found
  // "Koramangala" (no "l" before the "a" to substring-match) even though
  // store_name is a perfectly ordinary low-cardinality column, and a
  // high-cardinality column (sku_name) had no list to search at all — this
  // tool used to tell the model to guess a `contains` filter instead. Real
  // ranked results, real ids (sku_name resolves to sku_id — names are not
  // unique, see value_search.py), and the model itself decides what to do
  // with a tie (several candidates = ambiguous; ask the user) since, unlike
  // the workflow's silent code-only substitution, a human-in-the-loop model
  // turn can just say so.
  if (query) {
    const real = t.realSource ? rawTableName(t.realSource) : null;
    if (real) {
      const r = await searchValues(real, column, query, 10);
      if (!("error" in r)) {
        if (!r.candidates.length) {
          return {
            column,
            found: false,
            hint: `No ${column} value near ${JSON.stringify(query)} was found${cv ? ` in the known list (${cv.values.length} values)` : ""}. Try a shorter or differently-spelled query, or describe_table to check the column.`,
          };
        }
        return {
          column,
          query,
          ...(r.idColumn ? { idColumn: r.idColumn } : {}),
          candidates: r.candidates.map((c) => ({ value: c.value, ...(c.id !== undefined ? { id: c.id } : {}), score: c.score })),
          note: r.idColumn
            ? `Filter on ${r.idColumn} = the candidate's id, not ${column} — names here are not guaranteed unique. Several tied top candidates means the value is genuinely ambiguous: ask the user which one, do not guess.`
            : `Filter on ${column} with the candidate's exact value. Several tied top candidates means the value is genuinely ambiguous: ask the user which one, do not guess.`,
        };
      }
      logger.warn({ err: r.error, table: t.name, column, query }, "ask-agent: distinct_values fuzzy search failed — falling back to the static list");
    }
  }

  if (cv) {
    const q = query.toLowerCase();
    const values = q ? cv.values.filter((v) => v.toLowerCase().includes(q)) : cv.values;
    return {
      column,
      source: cv.source,
      ...(cv.asOf ? { asOf: cv.asOf } : {}),
      total: cv.values.length,
      values: values.slice(0, 50),
      ...(values.length > 50 ? { note: `${values.length - 50} more not shown` } : {}),
      ...(q && !values.length ? { hint: `Nothing contains "${query}". The full list is above the cut; pick the closest or use a contains filter.` } : {}),
    };
  }
  if (query) {
    const resolved = await resolveDimensionFilter(column, query);
    if (resolved && resolved !== "unresolved") return { column, resolved, note: "Filter on the resolved column and value exactly as returned." };
    if (resolved === "unresolved") return { column, found: false, hint: `No ${column} matches "${query}". Try a shorter name, or a contains filter on the name column.` };
  }
  return {
    column,
    available: false,
    hint: `No value list for ${t.name}.${column}. It is high-cardinality or free text: filter it with op "contains" on a distinctive word, or describe_table to check the column exists.`,
  };
}

export function metricCallFrom(args: Record<string, unknown>): MetricCall {
  const call: MetricCall = { table: String(args["table"] ?? "") };
  if (typeof args["metric"] === "string" && args["metric"]) call.metric = args["metric"];
  if (args["rawSpec"] && typeof args["rawSpec"] === "object") call.rawSpec = args["rawSpec"] as MetricCall["rawSpec"];
  if (Array.isArray(args["dimension"]) && args["dimension"].length) call.dimension = args["dimension"].map(String);
  if (Array.isArray(args["filters"]) && args["filters"].length) call.filters = args["filters"] as MetricCall["filters"];
  if (args["dateRange"] && typeof args["dateRange"] === "object" && Object.keys(args["dateRange"] as object).length) {
    call.dateRange = args["dateRange"] as MetricCall["dateRange"];
  }
  if (args["topKByChange"] && typeof args["topKByChange"] === "object") call.topKByChange = args["topKByChange"] as MetricCall["topKByChange"];
  if (args["includeZeros"] === true) call.includeZeros = true;
  if (args["cumulative"] === true) call.cumulative = true;
  if (typeof args["rollingWindow"] === "number" && args["rollingWindow"] > 1) call.rollingWindow = args["rollingWindow"];
  if (args["latestOnly"] === true) (call as MetricCall & { latestOnly?: boolean }).latestOnly = true;
  return call;
}

/** The executor's result as the tool reply: everything the model needs to decide the next step, rows capped. */
export function metricResultReply(r: MetricResult, evidenceId: string): Record<string, unknown> {
  const plain = { evidenceId, status: r.status, label: r.label };
  // Guard 3: a raw fallback measured differently from its dictionary metric
  // says so in the reply, so the loop knows before it builds on it.
  const measureNote = r.status === "ok" ? rawFallbackNote(r.call) : undefined;
  const base = measureNote ? { ...plain, measureNote } : plain;
  if (r.status === "ok") {
    if (r.series) {
      return {
        ...base,
        rowCount: r.series.length,
        rows: r.series.slice(0, TOOL_SERIES_ROWS),
        ...(r.series.length > TOOL_SERIES_ROWS ? { note: `${r.series.length - TOOL_SERIES_ROWS} more rows are in the evidence ledger; the answer sees them all` } : {}),
        ...(r.window ? { window: r.window } : {}),
        ...(r.compareWindow ? { compareWindow: r.compareWindow } : {}),
        ...(r.population ? { population: r.population } : {}),
        ...(r.nullDropped ? { nullDropped: r.nullDropped } : {}),
        // The rawSpec row cap (16-Sep-2026) — `label` already spells this out
        // in words; these two fields let the loop act on it (add topK) without
        // re-parsing the label text.
        ...(r.truncated ? { truncated: true, totalRows: r.totalRows } : {}),
      };
    }
    const reads = inrHint(r.label, r.value).replace(/^ \(= /, "").replace(/\)$/, "");
    return {
      ...base,
      value: r.value ?? null,
      ...(reads ? { reads } : {}),
      ...(r.change !== undefined ? { change: r.change, changePct: r.changePct ?? null, comparedTo: r.comparedTo } : {}),
      ...(r.window ? { window: r.window } : {}),
    };
  }
  if (r.status === "NOT_COMPUTABLE") return { ...base, reason: r.reason, ...(r.unblockedBy ? { unblockedBy: r.unblockedBy } : {}) };
  return {
    ...base,
    errorKind: r.errorKind,
    reason: r.reason,
    hint: r.errorKind === "plan" ? "The call was wrong — fix it from the reason and try again." : "The data service is unavailable; do not retry this step, finish with what you have.",
  };
}

export interface ToolContext {
  question: string;
  ledger: MetricResult[];
  emit: Emit;
  /** What a set_contract item may trace to (contractGrounding). Absent → the question alone. */
  grounding?: string[];
  /** The anomaly gate v2 outcome already on state (an earlier anomaly_check, ASK_GATE_V2=on) — run_investigation hands it to the RCA engine as the workflow's rca node does. */
  gate?: GateOutcome | null;
  /** propose_card: the board or tile this ask edits (AskOptions.editTarget). */
  editTarget?: EditTarget;
  /** A tile turn's stored plan, seeded as evidence e0…e(n-1); the ledger's ids start after it. */
  seeded?: SeededTile;
  /** Where a proposed card lands — the column/row caps follow it. */
  destination?: "board" | "pulse" | "none";
  /** propose_card attempts that already failed this turn: one retry, then the attempt ends. */
  proposalFailures?: number;
  /** Board lookups for propose_card — tests inject them; absent = the real stores. */
  proposalDeps?: CardProposalsDeps;
  /** T11: this conversation's attached tables and their owner — run_metric / anomaly_check / profile_table hand them to the executor and the profile fetch, so a valueFrom filter or a rawSpec over upload_… resolves for this user. */
  exec?: ExecuteOptions;
  /**
   * run_custom_query rejections THIS engine has had this turn (graph state
   * agentDerivedRejections). Absent → counted from the ledger, as before.
   * The planner's rejected derived calls are the planner's, not the loop's.
   */
  derivedRejections?: number;
  /** ASK_BOARD_INDEX: read_board's allowed boards, the requesting user, and what this turn already read. */
  boards?: { index: BoardIndexEntry[]; userId?: string; alreadyRead: string };
}

/**
 * The loop's executor call: this turn's uploads and owner ride along only
 * when the context carries them, so a turn with no attached tables issues
 * exactly the pre-T11 call (`executeMetricCalls(calls)`) — the tests that
 * pin that shape, and the executor's default `maxCalls`, are untouched.
 */
function execCalls(ctx: ToolContext, calls: MetricCall[]): Promise<MetricResult[]> {
  // The raw-spec gap ledger reads who ran a formula from the scope (rawspec-gap-ledger.ts).
  return withRawSpecUseSource("agent", () => (ctx.exec ? executeMetricCalls(calls, undefined, ctx.exec) : executeMetricCalls(calls)));
}

/**
 * The RECOVERY block of the loop's first user turn, or undefined when this
 * run was not entered through the recovery route (graph.ts routeExecute).
 */
export function recoveryTextOf(contents: Content[] | undefined): string | undefined {
  for (const c of contents ?? []) {
    if (c.role !== "user") continue;
    for (const p of c.parts ?? []) {
      const at = p.text ? p.text.indexOf(RECOVERY_HEAD) : -1;
      if (at < 0 || !p.text) continue;
      const end = p.text.indexOf(QUESTION_TAIL, at);
      return p.text.slice(at, end < 0 ? undefined : end).trim();
    }
  }
  return undefined;
}

/**
 * Guard 1's grounding: what a contract item may trace to — the question, the
 * thread context the agent was given (history, thread summary, active
 * context, reference block), the figures of the card the question is about
 * (cardNumbers with isSubject — its measure, window and entities are the
 * question's scope) and, on a recovery run, the RECOVERY block. Not the
 * durable user memory, nor a whole board's numbers: both are background, not
 * scope (contract-trace.ts).
 */
export function contractGrounding(
  question: string,
  options: Pick<GraphOptions, "history" | "summary" | "activeContext" | "referenceBlock" | "cardNumbers">,
  contents?: Content[],
): string[] {
  const card = options.cardNumbers?.isSubject ? options.cardNumbers.block : undefined;
  return [question, ...(options.history ?? []).map((h) => h.text), options.summary, options.activeContext, options.referenceBlock, card, recoveryTextOf(contents)].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
}

/** The progress line for an accepted empty contract (T2b): nothing to measure, the answer is prose. */
export const NO_CONTRACT_PROGRESS = "No figures needed — answering directly";
/** The longest "Checking: …" progress line (§2.10); past it the list ends in "…". */
export const CONTRACT_PROGRESS_MAX = 160;

/** §2.10: the accepted contract items as ONE progress line — "Checking: a; b; c", cut at CONTRACT_PROGRESS_MAX with "…". */
export function contractProgressLine(items: string[]): string {
  const line = `Checking: ${items.map((i) => i.replace(/\s+/g, " ").trim()).join("; ")}`;
  return line.length <= CONTRACT_PROGRESS_MAX ? line : `${line.slice(0, CONTRACT_PROGRESS_MAX - 1).trimEnd()}…`;
}

/** The set_contract reply when some items do not trace — which ones and why, and what to do instead. */
function untracedReply(untraced: UntracedItem[], kept: string[]): Record<string, unknown> {
  return {
    error: `${untraced.length} contract item${untraced.length === 1 ? " does" : "s do"} not trace to the question`,
    untraced: untraced.map((u) => `"${u.item}" ${u.why}`),
    recorded: kept,
    hint: "Restate the contract with set_contract: only what THIS question asks for — its measure, its entity, its window. Do not add a store, category, SKU or metric that neither the question nor the thread names. Until you restate it, only the items under `recorded` count.",
  };
}

export interface ToolOutcome {
  /** The functionResponse payload. */
  response: Record<string, unknown>;
  /** Executor results to merge into the ledger. */
  gathered?: MetricResult[];
  /** The one result THIS call is about (its evidence id is assigned after the
   *  step's results are folded into the ledger in order — parallel calls
   *  would otherwise all compute their id against the same pre-step ledger). */
  primary?: MetricResult;
  investigation?: Investigation | null;
  contract?: AgentContract;
  /** anomaly_check under ASK_GATE_V2: the gate outcome for graph state (`gate`), which the answer node's localized contract and fallbacks read exactly as on the workflow path. */
  gate?: GateOutcome | null;
  /** LLM usage the tool spent (the RCA subgraph's steered drill-down) — metered into graph state by agentTools, as the rca node meters it. */
  usage?: LlmUsage[];
  /** The trace row's note for a call that succeeded (run_investigation: the outcome and the gate verdict, as the rca node writes it). */
  note?: string;
  /** read_board: the board's read, folded into graph state boardReads. */
  boardBlock?: string;
  /** anomaly_check's premise verdict (either gate) — graph state's agentPremise, which the finish guard's causal rule reads. */
  premise?: PremiseCheck;
  /** propose_card: the proposal (validated in code) for graph state → planFromLedger → finalizeStep. */
  proposal?: AgentProposal;
  ok: boolean;
}

/**
 * The RCA entry point the workflow's rca node uses (rca-graph.ts
 * invokeRcaGraph): the same compiled subgraph, steering by the same flag
 * (ASK_RCA_STEER — ASK_RCA_STEER_ACTIONS is the Actions background pass's own
 * switch and does not apply to an ask), the gate outcome handed over as is (a
 * "deviation" route marks the findings not cause-eligible there). Stage
 * events stream to the loop's emit; the subgraph's LLM usage comes back for
 * agentTools to meter.
 */
async function investigateLikeWorkflow(
  ctx: ToolContext,
  plan: PlannerResult,
  gate: GateOutcome | null,
  steer: boolean,
): Promise<{ investigation: Investigation | null; usage: LlmUsage[] }> {
  const writer = (chunk: unknown) => {
    const ev = chunk as { stage?: string; detail?: string };
    if (typeof ev?.stage === "string") ctx.emit(ev.stage, ev.detail);
  };
  const out = await invokeRcaGraph({ question: ctx.question, plan, gate, steer }, { writer });
  return { investigation: out?.investigation ?? null, usage: out?.usage ?? [] };
}

function filtersOf(args: Record<string, unknown>): MetricCall["filters"] {
  return Array.isArray(args["filters"]) && args["filters"].length ? (args["filters"] as MetricCall["filters"]) : undefined;
}

/**
 * The RCA engine's own scratch plan for one metric call — not the turn's plan
 * (planFromLedger builds that). `namedDay` is the plan.namedDay the planner
 * sets on the workflow path: rca-graph's headline judges that day.
 */
function rcaPlanFor(table: string, metric: string, call: MetricCall, namedDay?: string | null): PlannerResult {
  return {
    intent: "rca",
    tables: [table],
    metrics: [{ table, metricName: metric }],
    metricCalls: [call],
    invalidRefs: [],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: "agent run_investigation",
    // The turn's contract is attached by planFromLedger when the loop finishes.
    contract: [],
    ...(namedDay ? { namedDay } : {}),
  };
}

// ── The moved window (anomaly_check, run_investigation) ─────────────────────

/** The window anomaly_check and run_investigation judge, resolved in code. */
export interface MoveWindow {
  dateRange: MetricDateRange;
  /** Its length in days — the v1 check's window. */
  n: number;
  /** The single day the question names (named-day.ts) — the gate's and the RCA engine's `namedDay`, as plan.namedDay is on the workflow path. */
  namedDay: string | null;
  /** The call's filters, less any on the date column that became the window. */
  filters: MetricCall["filters"];
  /** Why code set a window other than the one the model sent — echoed in the reply. */
  note?: string;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isoDay = (v: unknown): string | null => (typeof v === "string" && ISO_DAY.test(v) ? v : null);
const positiveInt = (v: unknown): number | null => (typeof v === "number" && v >= 1 ? Math.floor(v) : null);

/**
 * Filters on the table's date column that pin a complete window (eq, or a
 * gte/gt + lte/lt pair) become that window and leave the filters: the gate's
 * baseline days would otherwise all be filtered out (gate-08 sent
 * `date eq 2026-08-02` with no window). Anything else is left as it was.
 */
function dateFilterWindow(filters: MetricCall["filters"], dateColumn: string): { window: { start: string; end: string } | null; rest: MetricCall["filters"] } {
  const isDate = (c: string) => c === dateColumn || c === "date";
  const dated = (filters ?? []).filter((f) => isDate(f.column));
  if (!dated.length) return { window: null, rest: filters };
  let start: string | undefined;
  let end: string | undefined;
  for (const f of dated) {
    const v = isoDay(f.value);
    if (!v) return { window: null, rest: filters };
    if (f.op === "eq") start = end = v;
    else if (f.op === "gte") start = v;
    else if (f.op === "gt") start = shiftIso(v, 1);
    else if (f.op === "lte") end = v;
    else if (f.op === "lt") end = shiftIso(v, -1);
    else return { window: null, rest: filters };
  }
  if (!start || !end || start > end) return { window: null, rest: filters };
  const rest = (filters ?? []).filter((f) => !isDate(f.column));
  return { window: { start, end }, rest: rest.length ? rest : undefined };
}

/**
 * The window a why-question's move is judged in. The day the question names
 * ("on Monday", "on Thursday 6 August", "yesterday") is resolved in code
 * against the data edge — named-day.ts, the workflow planner's normaliser —
 * and wins over whatever the model sent, as plan.namedDay wins in the
 * workflow's gate and headline (anomaly-gate.ts currentWindow). Otherwise:
 * the model's dateRange start/end (one side alone = that single day), a
 * date-column filter that pins a window, its lastNDays, then the latest 7
 * days. A table with no date axis keeps a plain lastNDays: a stock state has
 * no day to judge.
 */
export async function moveWindow(question: string, table: TableDef, args: Record<string, unknown>): Promise<MoveWindow> {
  const dr = (args["dateRange"] && typeof args["dateRange"] === "object" ? args["dateRange"] : {}) as Record<string, unknown>;
  const lastN = positiveInt(dr["lastNDays"]) ?? positiveInt(args["lastNDays"]);
  if (!table.dateColumn) {
    return { dateRange: { lastNDays: lastN ?? 7 }, n: lastN ?? 7, namedDay: null, filters: filtersOf(args) };
  }
  const { window: fromFilter, rest } = dateFilterWindow(filtersOf(args), table.dateColumn);
  const s = isoDay(dr["start"]);
  const e = isoDay(dr["end"]);
  const explicit = s || e ? { start: s ?? e!, end: e ?? s! } : null;
  const sent: MetricDateRange = explicit && explicit.start <= explicit.end ? explicit : fromFilter ?? { lastNDays: lastN ?? 7 };
  const edge = await latestDataDay();
  const named = edge ? namedDayInQuestion(question, edge) : null;
  if (named) {
    const same = sent.start === named.date && sent.end === named.date;
    return {
      dateRange: { start: named.date, end: named.date },
      n: 1,
      namedDay: named.date,
      filters: rest,
      ...(same ? {} : { note: `window set to ${named.date}, the day the question names ("${named.phrase}") — not ${windowText(sent)}` }),
    };
  }
  const n = sent.start && sent.end ? windowLength(sent.start, sent.end) : (sent.lastNDays ?? 7);
  return { dateRange: sent, n, namedDay: null, filters: rest };
}

/** A window as the replies print it. */
function windowText(dr: MetricDateRange): string {
  if (dr.start && dr.end) return dr.start === dr.end ? dr.start : `${dr.start} → ${dr.end}`;
  const n = dr.lastNDays ?? 7;
  return `latest ${n} day${n === 1 ? "" : "s"}`;
}

const round = (v: number | null | undefined, dp: number): number | null => (typeof v === "number" && Number.isFinite(v) ? Number(v.toFixed(dp)) : null);

/**
 * What the loop does after a v2 gate verdict — derived from the gate's own
 * route (routeGate: verdict × ASK_GATE_RCA_POLICY × the always-investigate
 * overrides), so the agent goes where the workflow's routeTriage would.
 */
export function gateNext(o: GateOutcome): string {
  const { verdict } = o.triage;
  const { route, reason } = o.route;
  if (route === "answer") {
    return "Within its normal range — there is no cause to find. finish now; the answer says so and names no cause. Do not run_investigation.";
  }
  if (verdict === "localized") {
    return "The total is within its normal range, but the flaggedSlices moved against their own baselines. run_investigation once on this metric (it starts at those slices), then finish; the answer must name every flagged slice and must not call the total abnormal.";
  }
  if (verdict === "anomaly" || verdict === "severe") return `The move is real (${verdict}). run_investigation once on this metric, then finish.`;
  if (verdict === "not-an-anomaly" && reason === "deviation") {
    return "Not an anomaly, but the deviation sits beyond the metric's noise band under the deviation policy. run_investigation once, then finish; its findings describe what moved and are NOT causes — the answer must not attribute the move.";
  }
  if (verdict === "not-an-anomaly") {
    return `Not an anomaly, but the question asks to look anyway (${reason}). run_investigation once, then finish; report the verdict honestly — the scan describes the move, it does not explain an anomaly.`;
  }
  return `The gate cannot judge this metric (${clip(o.triage.reason, 160)}). run_investigation once if a cause is asked for, then finish.`;
}

/** The v2 gate outcome as anomaly_check's reply: verdict, scope, decision band, flagged slices, route and next step — compact. */
export function gateReply(o: GateOutcome, n: number): Record<string, unknown> {
  const ev = o.evidence;
  const s = ev.scope;
  const slices = localizedSlices(o).slice(0, 5);
  return {
    evidenceId: "pending",
    gate: "v2",
    window: ev.window ? (ev.window.start === ev.window.end ? ev.window.start : `${ev.window.start} → ${ev.window.end}`) : `latest ${n} day${n === 1 ? "" : "s"}`,
    metricKind: ev.profile.kind,
    verdict: o.triage.verdict,
    ...(s
      ? { scope: { observed: round(s.observed, 2), expected: round(s.expected, 2), deviationPct: round(s.deviationPct, 1), noiseBandPct: round(s.baseline.noiseBandPct, 1), baseline: s.baseline.chosen ?? null } }
      : {}),
    ...(ev.status !== "ok" && ev.reason ? { reason: clip(ev.reason, 200) } : {}),
    ...(slices.length
      ? {
          flaggedSlices: slices.map((x) => ({
            slice: `${x.dimension}=${x.key}`,
            ...(x.label !== x.key ? { label: x.label } : {}),
            observed: round(x.observed, 2),
            expected: round(x.expected, 2),
            deviationPct: round(x.deviationPct, 1),
            ...(x.thin ? { thin: true } : {}),
          })),
        }
      : {}),
    route: `${o.route.route} (${o.route.reason}; policy ${o.route.policy})`,
    why: clip(o.triage.reason, 300),
    next: gateNext(o),
  };
}

/**
 * anomaly_check under ASK_GATE_V2=on: the SAME evaluator the workflow's
 * anomalyGate node calls (evaluateGate: profile → slices → evidence → rules
 * triage → route under ASK_GATE_RCA_POLICY and the always-investigate
 * overrides). Rules triage only — no LLM slice ranking and no LLM triage
 * inside the loop (the Actions pass runs the gate the same way). A verdict
 * that routes to the answer builds the not-an-anomaly investigation here,
 * exactly as the workflow's anomalyTriage node does (two headline calls, no
 * scans), so the answer narrates the premise check and the no-cause guard
 * sees the gate on it.
 */
async function anomalyCheckV2(ctx: ToolContext, cur: MetricCall, curR: MetricResult, w: MoveWindow): Promise<ToolOutcome> {
  const table = cur.table;
  const metric = cur.metric ?? "";
  const def = SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metric);
  ctx.emit("gate", `agent: anomaly gate v2 on ${def?.displayName ?? `${table}.${metric}`}`);
  const priors = await getRcaPriors(`${table}.${metric}`)
    .then((p) => p.material)
    .catch(() => [] as string[]);
  const override = alwaysInvestigate(ctx.question, def, { metricCalls: [...ctx.ledger.filter((r) => r.status === "ok").map((r) => r.call), cur] });
  // namedDay as the workflow's anomalyGate node passes plan.namedDay: the gate judges that day.
  const outcome = await evaluateGate({ question: ctx.question, primary: cur, picks: [], priors, policy: ASK_GATE_RCA_POLICY, override, namedDay: w.namedDay });
  if (!outcome) {
    return {
      ok: true,
      gathered: [curR],
      primary: curR,
      gate: null,
      response: {
        evidenceId: "pending",
        gate: "v2",
        verdict: "not-applicable",
        window: windowText(w.dateRange),
        reason: "the anomaly gate has no profile for this metric",
        next: "run_investigation once if a cause is asked for, then finish.",
        ...(w.note ? { windowNote: w.note } : {}),
      },
    };
  }
  ctx.emit("gate", `verdict ${outcome.triage.verdict} → ${outcome.route.route} (${outcome.route.reason})`);
  let investigation: Investigation | null | undefined;
  let usage: LlmUsage[] = [];
  if (outcome.route.route === "answer") {
    try {
      // The workflow's anomalyTriage node builds this with steering off; so does the loop.
      const out = await investigateLikeWorkflow(ctx, rcaPlanFor(table, metric, cur, w.namedDay), outcome, false);
      investigation = out.investigation;
      usage = out.usage;
    } catch (err) {
      logger.warn({ err, metric: `${table}.${metric}` }, "ask-agent: not-an-anomaly investigation failed — the gate verdict stands");
    }
  }
  return {
    ok: true,
    gathered: [curR],
    primary: curR,
    gate: outcome,
    ...(investigation !== undefined ? { investigation } : {}),
    ...(usage.length ? { usage } : {}),
    premise: premiseOf(ctx.question, `${table}.${metric}`, outcome.evidence.scope?.deviationPct, outcome.route.route !== "answer"),
    response: { ...gateReply(outcome, w.n), ...(w.note ? { windowNote: w.note } : {}) },
  };
}

/**
 * run_investigation's own gate (ASK_GATE_V2, no anomaly_check on the metric
 * yet): the current figure with anomaly_check's call shape, then
 * anomalyCheckV2 — the evaluator the workflow's anomalyGate node calls.
 * Undefined when the table has no date axis (a stock state has no move to
 * gate), no metric is named, or the figure cannot be computed; the
 * investigation then runs ungated, as before.
 */
async function gateBeforeInvestigation(ctx: ToolContext, cur: MetricCall, w: MoveWindow): Promise<ToolOutcome | undefined> {
  if (!cur.metric || !SEMANTIC_LAYER.tables[cur.table]?.dateColumn) return undefined;
  const [curR] = await execCalls(ctx, [cur]);
  if (!curR || curR.status !== "ok" || typeof curR.value !== "number") return undefined;
  return anomalyCheckV2(ctx, cur, curR, w);
}

/**
 * Whether an earlier gate outcome judged this window. Only an explicit window
 * can be compared (a relative lastNDays resolves in the data service); an
 * anomaly_check over the trailing week is not the premise for a named day.
 */
function gateJudged(gate: GateOutcome, dr: MetricDateRange): boolean {
  const gw = gate.evidence.window;
  if (!dr.start || !dr.end || !gw) return true;
  return gw.start === dr.start && gw.end === dr.end;
}

export async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  switch (name) {
    case "set_contract": {
      const items = Array.isArray(args["items"]) ? args["items"].map(String).filter(Boolean).slice(0, 10) : [];
      const shape = ["number", "table", "chart", "prose"].includes(String(args["outputShape"])) ? (args["outputShape"] as AgentContract["outputShape"]) : "prose";
      if (!items.length) {
        // The abstention (T2b): an empty contract is accepted ONLY with a
        // reason. It is recorded as prose and non-causal (a why-question with
        // nothing to measure cannot owe an investigation), so finish passes
        // with empty coverage and the answer writes without evidence.
        const noContractReason = typeof args["noContractReason"] === "string" ? args["noContractReason"].trim().slice(0, 200) : "";
        if (!noContractReason) return { ok: false, response: { error: "items must be a non-empty list — or [] together with noContractReason when the message asks for no figure (a greeting, a policy or opinion question, a pure command)" } };
        ctx.emit("agent", NO_CONTRACT_PROGRESS);
        return {
          ok: true,
          contract: { items: [], outputShape: "prose", causal: false, noContractReason },
          response: { recorded: 0, items: [], noContractReason, hint: "Call finish now with empty coverage. The answer will be prose with no figures." },
        };
      }
      // Guard 1: every item must trace to the question (contract-trace.ts). An
      // untraced item is not recorded — the loop would chase it — and the
      // reply names it so the model restates the contract.
      const untraced = untracedContractItems(items, ctx.grounding ?? [ctx.question]);
      const kept = items.filter((i) => !untraced.some((u) => u.item === i));
      const contract: AgentContract = { items: kept, outputShape: shape, causal: args["causal"] === true };
      if (untraced.length) {
        ctx.emit("agent", `contract: ${untraced.length} item(s) do not trace to the question — asking for a restatement`);
        return { ok: false, ...(kept.length ? { contract } : {}), response: untracedReply(untraced, kept) };
      }
      // §2.10: the accepted items stream as progress, so the user sees what is
      // about to be measured while it runs and can redirect next turn.
      ctx.emit("agent", contractProgressLine(items));
      return { ok: true, contract, response: { recorded: items.length, items } };
    }
    case "describe_table": {
      // An attached table (T11 follow-up) is described from this turn's
      // registration — it is not in SEMANTIC_LAYER and never will be.
      const name = String(args["table"] ?? "");
      const r = isUploadTableName(name) ? describeUploadTable(name, ctx.exec?.uploads) : describeTable(args["table"]);
      return { ok: !("error" in r), response: r };
    }
    case "profile_table": {
      const table = String(args["table"] ?? "");
      if (!table) return { ok: false, response: { error: "table is required" } };
      const top = typeof args["top"] === "number" ? args["top"] : undefined;
      // No `gathered`/`primary` — a profile is metadata, exactly like
      // describe_table above: it never enters ctx.ledger, so it can never
      // become a cited evidence id (runToolCalls only folds `out.gathered`
      // into the ledger).
      // An upload_… table answers only for its owner (T11): the owner rides
      // along when this turn has one; otherwise the pre-T11 positional call.
      const owner = ctx.exec?.owner;
      const r = owner ? await fetchTableProfile(table, { top, owner }) : await fetchTableProfile(table, top);
      return { ok: !("error" in r), response: r as Record<string, unknown> };
    }
    case "search_metrics": {
      const r = searchMetrics(args["query"]);
      // T11 follow-up: a query that names a column of an attached table gets
      // the ATTACHED TABLES hits appended — the file's columns are reachable
      // only through a rawSpec over the upload, never as a metric name.
      const attached = "error" in r ? [] : searchUploadColumns(ctx.exec?.uploads, args["query"]);
      const response = attached.length
        ? { ...r, attachedTables: attached, attachedTablesNote: "Columns of the user's attached file(s), matched by name. Not metrics: aggregate one with the rawSpec shown (the answer names the file, never the upload_ name)." }
        : r;
      return { ok: !("error" in r), response };
    }
    case "read_board": {
      const index = ctx.boards?.index ?? [];
      const slug = String(args["board"] ?? "").trim();
      const entry = index.find((e) => e.slug === slug);
      if (!entry) return { ok: false, response: { error: `unknown board "${slug}" — use a slug from the BOARDS list: ${index.map((e) => e.slug).join(", ") || "(none)"}` } };
      if (alreadyReadBoard(ctx.boards?.alreadyRead, entry)) return { ok: true, response: { board: slug, note: "already read this turn — its figures are in front of the answer" } };
      if (boardsReadIn(ctx.boards?.alreadyRead, index) >= MAX_BOARD_READS) return { ok: false, response: { error: `at most ${MAX_BOARD_READS} boards a turn` } };
      ctx.emit("executing", `agent: reading board ${entry.title}`);
      const block = await readBoard(entry, ctx.boards?.userId);
      return { ok: true, boardBlock: block, response: { board: slug, title: entry.title, figures: block } };
    }
    case "distinct_values": {
      const r = await distinctValues(args, ctx);
      return { ok: !("error" in r), response: r };
    }
    case "run_metric": {
      const call = metricCallFrom(args);
      if (!call.table) return { ok: false, response: { error: "table is required" } };
      ctx.emit("executing", `agent: ${call.table}.${call.metric ?? "raw formula"}${call.dimension?.length ? ` by ${call.dimension.join(",")}` : ""}`);
      // Executed alongside the ledger's successful calls so offset twins (this
      // window vs the prior one) get their change computed by the executor,
      // not by the model. Re-running the ledger calls is cheap reads.
      // Only the most recent ledger calls ride along: the executor caps the
      // batch, and a full ledger (a value-discovery plan alone can fill it)
      // used to push THIS call out, so `mine` below was another call's result.
      const ledgerCalls = ctx.ledger.filter((r) => r.status === "ok").map((r) => r.call);
      const results = await execCalls(ctx, [...ledgerCalls.slice(-(MAX_CALLS - 1)), call]);
      const mine = results[results.length - 1];
      if (!mine) return { ok: false, response: { error: "executor returned nothing" } };
      return { ok: mine.status === "ok", gathered: results, primary: mine, response: metricResultReply(mine, "pending") };
    }
    case "run_custom_query": {
      if (!ASK_DERIVED_QUERIES) return { ok: false, response: { error: "unknown tool run_custom_query" } };
      // Retries are capped (ASK_DERIVED_MAX_REJECTIONS): each rejection names
      // its exact fix, so the Nth one means the formula does not fit the
      // grammar — more turns only spend money (2-Oct jn01-ag: 6.9¢, 4 rejections).
      // The cap is per ENGINE (3-Oct-2026): the loop counts only its own
      // rejections (ctx.derivedRejections, graph state agentDerivedRejections).
      // Counting the shared ledger charged the planner's rejected derived calls
      // to the agent — J3 r1 entered with two and got one attempt.
      const rejected = ctx.derivedRejections ?? ctx.ledger.filter((r) => r.call.derived && r.status === "error" && r.errorKind === "plan").length;
      if (rejected >= ASK_DERIVED_MAX_REJECTIONS) {
        return {
          ok: false,
          response: {
            error: `${rejected} custom queries were already rejected this turn — no more attempts. Answer from the evidence you have; mark what it cannot cover not_available with the last rejection's reason, then finish.`,
          },
        };
      }
      const derived: DerivedCallSpec = {
        name: String(args["name"] ?? ""),
        definition: String(args["definition"] ?? ""),
        query: {
          steps: Array.isArray(args["steps"]) ? (args["steps"] as DerivedCallSpec["query"]["steps"]) : [],
          ...(typeof args["output"] === "string" ? { output: args["output"] } : {}),
        },
      };
      const call: MetricCall = { table: DERIVED_TABLE, derived };
      ctx.emit("executing", `agent: custom formula "${clip(derived.name, 60)}"`);
      const results = await execCalls(ctx, [call]);
      const mine = results[0];
      if (!mine) return { ok: false, response: { error: "executor returned nothing" } };
      const reply = metricResultReply(mine, "pending");
      return { ok: mine.status === "ok", gathered: results, primary: mine, response: mine.columns?.length ? { ...reply, columns: mine.columns } : reply };
    }
    case "anomaly_check": {
      const table = String(args["table"] ?? "");
      const metric = String(args["metric"] ?? "");
      const t = SEMANTIC_LAYER.tables[table];
      if (!t) return { ok: false, response: unknownTable(table) };
      if (!t.dateColumn) {
        return { ok: true, response: { verdict: "not applicable", reason: `${table} has no date axis (a stock state, not a movement) — run_investigation directly if a cause is asked for` } };
      }
      // The window is resolved in code: a day the question names wins (moveWindow).
      const w = await moveWindow(ctx.question, t, args);
      const { filters, n } = w;
      ctx.emit("rca-premise", `agent: checking the move over ${windowText(w.dateRange)} against its baseline`);
      const cur: MetricCall = { table, metric, ...(filters ? { filters } : {}), dateRange: w.dateRange };
      const [curR] = await execCalls(ctx, [cur]);
      if (!curR || curR.status !== "ok" || typeof curR.value !== "number") {
        const why = curR?.status === "ok" ? `no single figure for ${windowText(w.dateRange)}` : (curR?.reason ?? curR?.status ?? "no result");
        return { ok: false, gathered: curR ? [curR] : [], response: { error: `could not compute ${table}.${metric}: ${why}` } };
      }
      // One gate per flag setting, whichever engine asks: v2 is the workflow
      // anomalyGate node's evaluator; with the flag off, v1 below.
      if (ASK_GATE_V2) return anomalyCheckV2(ctx, cur, curR, w);
      const baseCall = (dateRange: MetricCall["dateRange"], dimension?: string[], extra?: MetricCall["filters"]): MetricCall => ({
        table,
        metric,
        dimension,
        filters: [...(filters ?? []), ...(extra ?? [])],
        dateRange,
      });
      // An explicit window (a named day, start/end) anchors the v1 check on its
      // own dates, as rca-graph's headline does; a relative lastNDays keeps the
      // executor's anchoring on the latest day.
      const dr = w.dateRange;
      const anchor = dr.start && dr.end ? { start: curR.window?.start ?? dr.start, end: curR.window?.end ?? dr.end } : null;
      const check = await computeAnomalyCheck(baseCall, n, curR.value, anchor);
      return {
        ok: true,
        gathered: [curR],
        primary: curR,
        ...(check ? { premise: premiseOf(ctx.question, `${table}.${metric}`, check.deviationPct, check.isAnomalous) } : {}),
        response: {
          evidenceId: "pending",
          window: windowText(dr),
          ...(w.note ? { windowNote: w.note } : {}),
          ...(check
            ? { ...check, verdict: check.isAnomalous ? "anomalous — a cause is worth investigating" : "within normal range — no cause to find; finish and the answer will say so" }
            : { verdict: "not applicable", reason: "not enough history for a baseline" }),
        },
      };
    }
    case "run_investigation": {
      const table = String(args["table"] ?? "");
      const metric = String(args["metric"] ?? "");
      const t = SEMANTIC_LAYER.tables[table];
      if (!t) return { ok: false, response: unknownTable(table) };
      // The same window anomaly_check judges: a day the question names wins
      // (moveWindow), and rides on the plan as namedDay — the workflow's
      // plan.namedDay, which rca-graph's headline and the gate read.
      const w = await moveWindow(ctx.question, t, args);
      const { filters } = w;
      const call: MetricCall = { table, metric, ...(filters ? { filters } : {}), dateRange: w.dateRange };
      const plan = rcaPlanFor(table, metric, call, w.namedDay);
      // ASK_GATE_V2: the gate outcome for this metric (from anomaly_check) goes
      // to the engine as the workflow's rca node passes it — it is the premise
      // check, seeds the scan at the flagged slices, and a "deviation" route
      // marks the findings not cause-eligible (Investigation.rcaReason). A
      // verdict the gate routed to the answer has no investigation to run,
      // as on the workflow path, where the rca node is never reached.
      let gate = ASK_GATE_V2 && ctx.gate && ctx.gate.evidence.metric === `${table}.${metric}` && gateJudged(ctx.gate, w.dateRange) ? ctx.gate : null;
      // ASK_GATE_V2 and no anomaly_check on this metric yet: the SAME v2 gate
      // runs here first, with anomaly_check's call shape (`call` above) — the
      // workflow always gates a causal question (anomalyGate → anomalyTriage →
      // rca). Its outcome goes on ctx and, via the step result, on graph state
      // (`gate`), so the answer node's localized contract and the no-cause
      // guard apply as on the workflow path; its premise verdict counts for
      // the finish guard's causal rule like anomaly_check's.
      const gated = ASK_GATE_V2 && !gate ? await gateBeforeInvestigation(ctx, call, w) : undefined;
      if (gated?.gate) {
        gate = gated.gate;
        ctx.gate = gated.gate;
      }
      const fromGate = gated
        ? { gathered: gated.gathered ?? [], ...(gated.gate !== undefined ? { gate: gated.gate } : {}), ...(gated.premise ? { premise: gated.premise } : {}) }
        : {};
      const gateUsage = gated?.usage ?? [];
      if (gate && gate.route.route === "answer") {
        return {
          ok: false,
          ...fromGate,
          // The not-an-anomaly investigation the gate built (anomalyCheckV2 — as the workflow's anomalyTriage node builds it).
          ...(gated && gated.investigation !== undefined ? { investigation: gated.investigation } : {}),
          ...(gateUsage.length ? { usage: gateUsage } : {}),
          response: {
            error: `the anomaly gate found ${table}.${metric} within its normal range (verdict ${gate.triage.verdict}, route answer: ${gate.route.reason}) — there is no cause to investigate; finish and the answer will say so`,
          },
        };
      }
      // The workflow rca node's entry point and steering flag (RCA parity):
      // with ASK_RCA_STEER off and no gate this is exactly the call it was.
      const { investigation: inv, usage: rcaUsage } = await investigateLikeWorkflow(ctx, plan, ASK_GATE_V2 ? gate : null, ASK_RCA_STEER);
      const usage = [...gateUsage, ...rcaUsage];
      const metered = usage.length ? { usage } : {};
      if (!inv) return { ok: false, investigation: null, ...fromGate, response: { error: `no investigation possible on ${table}.${metric} (no scannable primary metric)` }, ...metered };
      const trimmed = {
        outcome: inv.outcome,
        window: inv.window,
        totalDelta: inv.totalDelta,
        ...(inv.anomalyCheck ? { anomalyCheck: inv.anomalyCheck } : {}),
        ...(inv.components ? { components: inv.components } : {}),
        hypotheses: inv.hypotheses.slice(0, 6),
        dimensionsScanned: inv.dimensionsScanned.map((d) => d.dimension),
        ...(inv.driverChecks ? { driverChecks: inv.driverChecks } : {}),
        note: "The full investigation is attached to the answer step; narrate from it, do not re-run scans.",
        ...(w.note ? { windowNote: w.note } : {}),
      };
      return { ok: true, investigation: inv, ...fromGate, response: trimmed, note: investigationNoteOf(inv, gate), ...metered };
    }
    case "propose_card": {
      // Agent write-tools spec §2.2: resolve, build and validate in code; the
      // verdict is the reply. A failure goes back to the model once; the
      // second ends the attempt (final) and the answer says what could not be
      // built (finalizeStep → stripUnattachableOffers).
      const failures = ctx.proposalFailures ?? 0;
      if (failures >= 2) {
        return { ok: false, response: { error: "propose_card has already failed twice this turn — finish; the answer will say what could not be built" } };
      }
      ctx.emit("agent", `propose_card: ${String(args["action"] ?? "?")}`);
      const p = await proposeCard(args, {
        question: ctx.question,
        ledger: ctx.ledger,
        ...(ctx.seeded ? { seeded: ctx.seeded } : {}),
        ...(ctx.editTarget ? { editTarget: ctx.editTarget } : {}),
        ...(ctx.destination ? { destination: ctx.destination } : {}),
        ...(ctx.proposalDeps ? { deps: ctx.proposalDeps } : {}),
      });
      const final = !p.attachable && failures >= 1;
      const proposal: AgentProposal = { ...p, final };
      return { ok: p.attachable, proposal, response: proposalReply(proposal, { final }) };
    }
    case "draft_pulse": {
      // Agent write-tools spec §3.2: registry or draft, validated in code, a
      // real preview. Shares propose_card's retry budget: one retry, then final.
      const failures = ctx.proposalFailures ?? 0;
      if (failures >= 2) {
        return { ok: false, response: { error: "the write tools have already failed twice this turn — finish; the answer will say what could not be drafted" } };
      }
      ctx.emit("agent", `draft_pulse: ${String(args["registryId"] ?? args["name"] ?? "?")}`);
      const p = await draftPulse(args, {
        question: ctx.question,
        ledger: ctx.ledger,
        ...(ctx.seeded ? { seeded: ctx.seeded } : {}),
        ...(ctx.editTarget ? { editTarget: ctx.editTarget } : {}),
        ...(ctx.proposalDeps ? { deps: ctx.proposalDeps } : {}),
      });
      const final = !p.attachable && failures >= 1;
      const proposal: AgentProposal = { ...p, final };
      return { ok: p.attachable, proposal, response: draftReply({ ...p, final }, { final }) };
    }
    case "finish":
      return { ok: true, response: { accepted: true } };
    default:
      return { ok: false, response: { error: `unknown tool ${name}; the tools are ${AGENT_TOOLS.map((t) => t.name).join(", ")}` } };
  }
}

// ── Verification (ASK_AGENT_VERIFY) ──────────────────────────────────────────

/** Extra loop turns the validator re-entry grants (graph.ts agentReentry). */
export const AGENT_REENTRY_TURNS = 3;
/** Extra tool calls it grants — room for the missing evidence, not a second run. */
export const AGENT_REENTRY_TOOL_CALLS = 6;

/** A contract item finish's coverage does not establish, and why (the model is shown `why`; the answer sees the item as not established). */
export interface UnestablishedItem {
  item: string;
  why: string;
}

export interface FinishCheck {
  ok: boolean;
  failing: UnestablishedItem[];
  /** A causal contract with no investigation, and no premise check that ended the question (normal, or premise false). */
  noInvestigation: boolean;
  /** A causal contract accepted on its premise check alone: the line that tells the answer to say so and name no cause. */
  premiseNote?: string;
  /** The question type's own rule (finish-types.ts) found the evidence the wrong shape — set only when it has problems. */
  typeCheck?: FinishTypeCheck;
}

/**
 * What a premise check found (anomaly_check, under either gate): the move is
 * within its normal range, it runs against the direction the question
 * presumes (premise false — "why did sales drop" when they rose), or it is
 * anomalous and a cause is worth investigating. Graph state keeps the latest
 * (agentPremise) for the finish guard's causal rule.
 */
export interface PremiseCheck {
  verdict: "normal" | "premise-false" | "anomalous";
  metric: string;
  note: string;
}

const ASKS_DOWN = /\b(drop(?:ped|s|ping)?|fall(?:s|ing|en)?|fell|declin\w*|dip(?:ped|s)?|slump\w*|lower|decreas\w*|shr[ai]nk\w*|shrunk|down|weak\w*|below|slow\w*)\b/i;
const ASKS_UP = /\b(ris(?:e|es|ing|en)|rose|gr[eo]w\w*|increas\w*|jump\w*|spik\w*|surg\w*|higher|up|above|boost\w*|climb\w*)\b/i;

/** The direction a why-question presumes, when it names exactly one. */
export function questionDirection(question: string): "up" | "down" | null {
  const down = ASKS_DOWN.test(question);
  const up = ASKS_UP.test(question);
  return down === up ? null : down ? "down" : "up";
}

/** anomaly_check's verdict as a PremiseCheck — a move against the question's direction is premise false, whatever its size. */
export function premiseOf(question: string, metric: string, deviationPct: number | null | undefined, anomalous: boolean): PremiseCheck {
  const asked = questionDirection(question);
  const moved = typeof deviationPct === "number" && deviationPct !== 0 ? (deviationPct > 0 ? "up" : "down") : null;
  const dev = typeof deviationPct === "number" ? `${deviationPct > 0 ? "+" : ""}${deviationPct}% vs its baseline` : "vs its baseline";
  if (asked && moved && asked !== moved) return { verdict: "premise-false", metric, note: `the question presumes ${metric} went ${asked}, but it is ${moved} (${dev})` };
  if (!anomalous) return { verdict: "normal", metric, note: `${metric} within its normal range (${dev})` };
  return { verdict: "anomalous", metric, note: `${metric} moved beyond its normal range (${dev})` };
}

/** Every comparison the executor computed moved against the question's direction — the premise checked and found false by the loop's own deltas. */
function comparisonsAgainst(question: string, ledger: MetricResult[]): string | undefined {
  const asked = questionDirection(question);
  if (!asked) return undefined;
  const cmp = ledger.filter((r) => r.status === "ok" && typeof r.change === "number" && r.change !== 0);
  if (!cmp.length || !cmp.every((r) => (r.change! > 0 ? "up" : "down") !== asked)) return undefined;
  const first = cmp[0]!;
  const pct = typeof first.changePct === "number" ? `: ${first.changePct > 0 ? "+" : ""}${first.changePct}%` : "";
  return `the question presumes a move ${asked}, but every comparison computed went ${asked === "down" ? "up" : "down"} (${first.label}${pct})`;
}

/** The causal rule's problem line in finish's rejection reply. */
export const NEEDS_INVESTIGATION = "a why-question needs the investigation: call run_investigation on the primary metric (or anomaly_check first); then finish";
/** The second failing finish on a causal contract: the open sub-question that keeps the answer from presenting causes as verified. */
export const NO_INVESTIGATION_LINE =
  "No investigation was run on this why-question — present no cause as verified: name any driver only as unverified, or say the cause was not investigated.";

/** One line for the emit / trace: what the finish guard found. */
export function rejectionSummary(check: FinishCheck): string {
  const n = check.failing.length;
  const t = check.typeCheck;
  return [
    n ? `${n} contract item${n === 1 ? "" : "s"} not established by the ledger` : "",
    check.noInvestigation ? "no investigation on a why-question" : "",
    t ? `${t.type} check: ${t.problems.length} problem${t.problems.length === 1 ? "" : "s"}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

const coverageKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9₹%]+/g, " ").trim();

/** finish's coverage entry for one contract item: the same words, else one containing the other (the model restates items loosely). */
function coverageFor(item: string, coverage: AnswerContractCoverage[]): AnswerContractCoverage | undefined {
  const k = coverageKey(item);
  if (!k) return undefined;
  return (
    coverage.find((c) => coverageKey(c.item) === k) ??
    coverage.find((c) => {
      const n = coverageKey(c.item);
      return n.length > 0 && (n.includes(k) || k.includes(n));
    })
  );
}

/** Ledger indexes a coverage entry cites: eN (the loop's ids) or dN (the answer prompt's tags for the same rows). */
function citedIds(evidence: string | undefined): number[] {
  return [...new Set([...(evidence ?? "").matchAll(/\b[ed](\d+)\b/gi)].map((m) => Number(m[1])))];
}

/**
 * The finish guard: finish's coverage checked in code against the contract and
 * the ledger before it is accepted. Every set_contract item must be covered by
 * evidence ids that exist in the ledger (evidenceIdOf's index) with status ok —
 * or by "investigation" when run_investigation produced one, since its scans
 * never enter the ledger — or be not_available with a reason. No contract, no
 * check — and an ACCEPTED empty contract (items: [] with noContractReason,
 * T2b) is a complete contract with nothing to establish: it passes with empty
 * coverage, and neither the causal rule nor the type rule runs, since the
 * question owes no figure. A non-empty contract is checked exactly as before.
 * Pure: the caller decides what a failure costs (graph.ts agent node,
 * agentTurn).
 */
export function checkFinishCoverage(
  contract: AgentContract | undefined,
  finish: Record<string, unknown> | undefined,
  ledger: MetricResult[],
  investigation: Investigation | null | undefined,
  /**
   * The causal rule's inputs: the latest premise check (agentPremise) and the
   * question, whose direction a comparison can contradict. The type rule's
   * (finish-types.ts): the router's label, the data edge a named day resolves
   * against, and the turn's propose_card / draft_pulse proposal.
   */
  opts: { premise?: PremiseCheck; question?: string; routeLabel?: string; dataEdge?: string | null; proposal?: AgentProposal; boardsRead?: string[] } = {},
): FinishCheck {
  const items = contract?.items ?? [];
  const noContract = !!contract && items.length === 0 && !!contract.noContractReason;
  const coverage = normalizeAnswerCoverage(finish?.["coverage"]);
  const failing: UnestablishedItem[] = [];
  /** Items covered by ok ledger results — what the type rule reads the cited windows and metrics of. */
  const covered: CoveredItem[] = [];
  const span = ledger.length ? `the ledger holds e0–e${ledger.length - 1}` : "the ledger is empty";
  for (const item of items) {
    const c = coverageFor(item, coverage);
    if (!c) {
      failing.push({ item, why: "missing from finish's coverage" });
      continue;
    }
    if (c.status === "not_available") {
      if (!c.reason) failing.push({ item, why: "marked not_available without a reason" });
      continue;
    }
    const ids = citedIds(c.evidence);
    const citesInvestigation = /investigation/i.test(c.evidence ?? "");
    if (!ids.length) {
      if (citesInvestigation && investigation) continue;
      // ASK_BOARD_INDEX: an item read straight off a board read_board fetched this turn.
      if ((opts.boardsRead ?? []).some((slug) => (c.evidence ?? "").toLowerCase().replace(/"/g, "").includes(`board ${slug.toLowerCase()}`))) continue;
      failing.push({ item, why: citesInvestigation ? "cites an investigation, but none ran" : "covered without an evidence id" });
      continue;
    }
    const why: string[] = [];
    const unknown = ids.filter((i) => i >= ledger.length);
    if (unknown.length) why.push(`cites ${unknown.map((i) => `e${i}`).join(", ")}, not in the evidence ledger (${span})`);
    const failed = ids.filter((i) => i < ledger.length && ledger[i]!.status !== "ok");
    if (failed.length) why.push(`cites ${failed.map((i) => `e${i} (${clip(ledger[i]!.reason ?? ledger[i]!.status, 80)})`).join(", ")}, a failed result`);
    if (why.length) failing.push({ item, why: why.join("; ") });
    else covered.push({ item, ids });
  }
  // The causal rule: a why-contract (set_contract causal) needs the
  // investigation — or a premise check that ended the question: the move is
  // within its normal range, or it runs against the question (anomaly_check,
  // or every comparison computed). The note then tells the answer to say so
  // and name no cause.
  let noInvestigation = false;
  let premiseNote: string | undefined;
  if (contract?.causal && !investigation && !noContract) {
    const premise = opts.premise && opts.premise.verdict !== "anomalous" ? opts.premise : undefined;
    const against = premise ? undefined : comparisonsAgainst(opts.question ?? "", ledger);
    if (premise?.verdict === "normal") premiseNote = `The premise check found ${premise.note} — say plainly that the move is normal and name no cause.`;
    else if (premise) premiseNote = `The premise does not hold: ${premise.note} — say so plainly and name no cause.`;
    else if (against) premiseNote = `The premise does not hold: ${against} — say so plainly and name no cause.`;
    else noInvestigation = true;
  }
  // The type rule (finish-types.ts): the evidence has the shape the question
  // type needs — the asked window and metric, both sides of a comparison, a
  // dated series, a full ranking, a proposal. A why-question has none beyond
  // the causal rule above. It shares the one-retry budget: the caller rejects
  // the first failing finish, whichever rule failed.
  const typed = contract && !noContract
    ? checkFinishType({
        question: opts.question ?? "",
        contract,
        ledger,
        covered,
        ...(opts.proposal ? { proposal: opts.proposal } : {}),
        dataEdge: opts.dataEdge ?? null,
        finishIntent: typeof finish?.["intent"] === "string" ? finish["intent"] : undefined,
        routeLabel: opts.routeLabel,
      })
    : undefined;
  const typeCheck = typed?.problems.length ? typed : undefined;
  return {
    ok: failing.length === 0 && !noInvestigation && !typeCheck,
    failing,
    noInvestigation,
    ...(premiseNote ? { premiseNote } : {}),
    ...(typeCheck ? { typeCheck } : {}),
  };
}

/** The tool reply to a rejected finish: each problem by item, and what to do. */
export function finishRejectionReply(check: FinishCheck): Record<string, unknown> {
  const n = check.failing.length;
  const t = check.typeCheck;
  const what = [
    n ? `${n} contract item${n === 1 ? " is" : "s are"} not established by the evidence ledger` : "",
    check.noInvestigation ? "a why-question needs the investigation" : "",
    t ? `this ${t.type} question's evidence is the wrong shape` : "",
  ]
    .filter(Boolean)
    .join(", and ");
  const hints = [
    n
      ? 'For each item: run the call that establishes it and cite the evidence id it returns, cite "investigation" for what run_investigation returned, or mark it not_available with the reason. Then call finish again with coverage for EVERY contract item. The next finish is accepted as it is, and any item it still does not establish is told to the user as not established.'
      : "",
    check.noInvestigation
      ? "Call run_investigation on the primary metric (anomaly_check first when the move may be within its normal range), then finish. A finish without either is accepted next time, and the answer will say no cause was verified."
      : "",
    t ? `${t.hint} The next finish is accepted as it is, and the answer will say plainly what the evidence could not establish.` : "",
  ].filter(Boolean);
  return {
    accepted: false,
    error: `finish rejected: ${what}`,
    problems: [
      ...check.failing.map((f) => `"${f.item}": ${f.why}`),
      ...(check.noInvestigation ? [NEEDS_INVESTIGATION] : []),
      ...(t ? t.problems.map((p) => `${t.type}: ${p}`) : []),
    ],
    hint: hints.join(" "),
  };
}

/** The second failing finish: its failing items become not_available, so the answer states them plainly as not established. */
const NOT_ESTABLISHED = "no gathered result establishes it";
function markUnestablished(coverage: AnswerContractCoverage[], unestablished: UnestablishedItem[] | undefined): AnswerContractCoverage[] {
  if (!unestablished?.length) return coverage;
  const out = [...coverage];
  for (const u of unestablished) {
    const c = coverageFor(u.item, out);
    const marked: AnswerContractCoverage = { item: c?.item ?? u.item, status: "not_available", reason: NOT_ESTABLISHED };
    if (c) out[out.indexOf(c)] = marked;
    else out.push(marked);
  }
  return out;
}

/**
 * Answer the latest model turn's outstanding finish call (Gemini wants a
 * functionResponse for every functionCall; finish is the one call the loop
 * leaves unanswered) and/or add a text part — inside the transcript's last
 * user turn when that is the latest content (a step's tool replies the model
 * has not read yet), else in a new user turn.
 */
export function answerFinish(contents: Content[], response: Record<string, unknown> | undefined, text?: string): Content[] {
  let m = -1;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (contents[i]!.role === "model") {
      m = i;
      break;
    }
  }
  const answered = m >= 0 && contents.slice(m + 1).some((c) => c.parts?.some((p) => p.functionResponse?.name === "finish"));
  const finishCalls = m < 0 || answered || !response ? [] : (contents[m]!.parts ?? []).filter((p) => p.functionCall?.name === "finish");
  const extra: Part[] = [
    ...finishCalls.map((p): Part => ({ functionResponse: { name: "finish", ...(p.functionCall?.id ? { id: p.functionCall.id } : {}), response } })),
    ...(text ? [{ text }] : []),
  ];
  if (!extra.length) return contents;
  const last = contents[contents.length - 1];
  if (last?.role === "user") return [...contents.slice(0, -1), { ...last, parts: [...(last.parts ?? []), ...extra] }];
  return [...contents, { role: "user", parts: extra }];
}

/** The re-entry's reply to the finish the answer check reopened. */
export const REENTRY_FINISH_REPLY: Record<string, unknown> = { accepted: false, reopened: "the answer check found evidence missing — see the ANSWER CHECK message" };

/** The user-role message that re-opens the loop after the answer check (graph.ts agentReentry). */
export function reentryMessage(findings: string[]): string {
  return [
    "ANSWER CHECK. The answer written from your evidence was checked against the ledger. These findings mean evidence is MISSING, not that the wording is wrong:",
    ...findings.slice(0, 6).map((f) => `- ${clip(f, 300)}`),
    `Fetch evidence for these, or mark them not available, then finish. You have at most ${AGENT_REENTRY_TURNS} more turns.`,
  ].join("\n");
}

// ── The turn ─────────────────────────────────────────────────────────────────

export interface AgentTurnInput {
  question: string;
  options: GraphOptions;
  storeList: string;
  contents: Content[] | undefined;
  turns: number;
  toolCalls: number;
  nudged: boolean;
  ledger: MetricResult[];
  investigation: Investigation | null | undefined;
  contract: AgentContract | undefined;
  /** The recovery route's seed (recoveryPreamble): what the planner tried and what the executor said. Only on the first turn. */
  recovery?: string;
  /** ASK_AGENT_VERIFY: the latest premise check (graph state's agentPremise), for the finish guard's causal rule. */
  premise?: PremiseCheck;
  /** ASK_AGENT_VERIFY: finish calls the guard already rejected this run (the first failure is sent back; any later one is accepted). */
  finishRejected?: number;
  /** ASK_AGENT_VERIFY: the router's label when the router ran — one input to the type rule's classification (finish-types.ts). */
  routeLabel?: string;
  /** Absolute budget limits for this run (the validator re-entry's extra turns); absent → AGENT_MAX_TURNS / AGENT_MAX_TOOL_CALLS. */
  maxTurns?: number;
  maxToolCalls?: number;
  /** propose_card's latest proposal this turn (graph state) — planFromLedger carries it onto the plan. */
  proposal?: AgentProposal;
  /** T11: the conversation's attached tables (graph state uploadTables). Listed in the FIRST user message — never in the cached static prefix. */
  uploadTables?: UploadTable[];
  /**
   * Ask determinism (ask-determinism.ts): the model this loop is pinned to — the
   * one that served its first turn. Set → the turn goes to that model only (no
   * per-call fallover), so one loop never mixes models. Unset (the first turn,
   * or ASK_DETERMINISM=off) → AGENT_MODEL with the policy's fallover, as before.
   */
  model?: string;
  emit: Emit;
}

export type AgentTurnOutcome =
  | {
      kind: "tools";
      contents: Content[];
      calls: FunctionCall[];
      /** finish's arguments when the model sent finish in the same step as its
       *  last calls: the tools run, then the loop finishes on the merged ledger
       *  without another model turn (see graph.ts agent node). */
      pendingFinish?: Record<string, unknown>;
      usage?: LlmUsage;
    }
  | {
      kind: "finish";
      contents: Content[];
      plan: PlannerResult;
      causal: boolean;
      stop: AgentStop;
      coverage: AnswerContractCoverage[];
      /** ASK_AGENT_VERIFY: the check a second failing finish was accepted despite (items not established, or no investigation on a why-question). */
      failedCheck?: FinishCheck;
      usage?: LlmUsage;
    }
  | { kind: "nudge"; contents: Content[]; usage?: LlmUsage }
  /** ASK_AGENT_VERIFY: the finish guard sent finish back (the reply is in `contents`); the loop takes another turn. */
  | { kind: "rejected"; contents: Content[]; check: FinishCheck; usage?: LlmUsage };

function memoryContextOf(o: GraphOptions): string | undefined {
  return [o.durableMemory, o.summary, o.activeContext, o.referenceBlock].filter(Boolean).join("\n\n") || undefined;
}

/** Build the PlannerResult the answer step expects from the ledger and the finish arguments. */
export function planFromLedger(
  input: Pick<AgentTurnInput, "question" | "options" | "ledger" | "investigation" | "contract" | "proposal">,
  finish: Record<string, unknown> | undefined,
  stop: AgentStop,
  /**
   * ASK_AGENT_VERIFY: the finish guard's verdict on this finish. Its failing
   * items (a second failing finish) are marked not_available, so they reach
   * `missing` below; a causal contract finished without an investigation adds
   * NO_INVESTIGATION_LINE; one accepted on its premise check adds the note.
   */
  check?: FinishCheck,
): { plan: PlannerResult; causal: boolean; coverage: AnswerContractCoverage[] } {
  const ok = input.ledger.filter((r) => r.status === "ok");
  const dest = input.options.destination ?? "none";
  const asked = String(finish?.["intent"] ?? "");
  const validIntent = (["question", "rca", "board", "pulse", "table"] as Intent[]).find((i) => i === asked);
  const asIntent: Intent = dest === "board" ? "board" : dest === "pulse" ? "pulse" : (validIntent ?? (input.investigation ? "rca" : "question"));
  // A turn that proposed a card IS a board turn (the card takes design
  // review's board/pulse door, spec §2.3), whatever finish called it.
  const plain = asIntent === "question" || asIntent === "table";
  const intent: Intent =
    input.proposal?.kind === "board" && plain ? "board" : input.proposal?.kind === "pulseDraft" && plain ? "pulse" : asIntent;
  const tables = [...new Set([...ok.map((r) => r.call.table), ...(input.investigation ? [input.investigation.primaryMetric.split(".")[0] ?? ""] : [])].filter(Boolean))];
  const metricsSeen = new Set<string>();
  const metrics: { table: string; metricName: string }[] = [];
  for (const r of ok) {
    if (r.call.metric && !metricsSeen.has(`${r.call.table}.${r.call.metric}`)) {
      metricsSeen.add(`${r.call.table}.${r.call.metric}`);
      metrics.push({ table: r.call.table, metricName: r.call.metric });
    }
  }
  // finish's own coverage, normalized into the ONE shape both engines report
  // (AskResult.contract — see ask-service.ts). The agent's finish schema spells
  // its "why not" field `note`; normalizeAnswerCoverage folds that into `reason`.
  const coverage = markUnestablished(normalizeAnswerCoverage(finish?.["coverage"]), check?.failing);
  const missing = coverage
    .filter((c) => c.status === "not_available")
    .map((c) => `${c.item} — could not be established${c.reason ? `: ${c.reason}` : ""}`);
  // Budget exhaustion: the loop ended before the model confirmed coverage.
  // The evidence it did gather is real and the answer writes from it; the
  // contract rides along as the checklist, with one honest note — not a
  // per-item "not established" that would contradict evidence that exists
  // (lat-rca-store, 14-Sep: all three items were in the ledger, the loop
  // ran out of turns one step before finish).
  const open =
    stop === "budget" && input.contract?.items.length
      ? [
          `Checklist (the agent's budget ended before it confirmed coverage — answer each from the evidence, and say plainly which, if any, the evidence does not cover): ${input.contract.items.join("; ")}`,
        ]
      : [];
  const subQuestions = [
    ...(Array.isArray(finish?.["subQuestions"]) ? (finish["subQuestions"] as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0) : []),
    ...missing,
    ...open,
    ...(check?.noInvestigation ? [NO_INVESTIGATION_LINE] : []),
    ...(check?.premiseNote ? [check.premiseNote] : []),
    // A second failing finish on the type rule: the answer says what is missing.
    ...(check?.typeCheck ? [typeNotEstablishedLine(check.typeCheck)] : []),
  ];
  const rawMatch = typeof finish?.["matchedRegistryId"] === "string" ? finish["matchedRegistryId"] : null;
  // draft_pulse's registered report is the match, made explicit before finish (spec §3.2 step 1).
  const toolMatch = input.proposal?.kind === "pulseDraft" && input.proposal.attachable ? input.proposal.registryId : null;
  const matchedRegistryId = toolMatch ?? (rawMatch && rawMatch in METRICS_REGISTRY ? rawMatch : null);
  const plan: PlannerResult = {
    intent,
    tables,
    metrics,
    metricCalls: ok.map((r) => r.call),
    invalidRefs: [],
    closestMetrics: [],
    subQuestions,
    matchedRegistryId,
    matchReason: typeof finish?.["matchReason"] === "string" ? finish["matchReason"] : stop === "finished" ? "agent finish" : `agent stopped: ${stop}`,
    // The loop's own set_contract items ARE the plan's contract, so the answer
    // step, the validator and AskResult.contract see one shape whichever engine
    // gathered the evidence (PlannerResult.contract).
    contract: input.contract?.items ?? [],
    // propose_card's proposal rides to finalizeStep, which writes
    // result.boardProposal / result.boardCard from it (spec §2.2 step 5).
    ...(input.proposal ? { proposal: input.proposal } : {}),
  };
  return {
    plan,
    causal: intent === "rca" || input.contract?.causal === true || isCausalQuestion(input.question),
    coverage,
  };
}

/**
 * Guard 2 — the agent's hand-off to the answer step. On lat-wf-rca the loop
 * fetched payment-gateway failure data with run_metric beside its
 * investigation, and the answer presented it as a "compounding" cause next to
 * the two drivers the investigation had verified. Every ledger entry is
 * agent-gathered OUTSIDE run_investigation (the investigation's own scans
 * never enter the ledger; on the recovery route the planner's calls are not
 * investigation evidence either), so whenever the turn is causal or an
 * investigation ran, each successful entry is stamped `supporting` and
 * gatheredDataBlock tags it with rule 17's UNVERIFIED wording. Returns only
 * the entries to re-stamp (graph.ts's upsert reducer replaces them in place,
 * so the [dN] ids do not move), or undefined when nothing changes.
 */
export function markSupportingEvidence(
  ledger: MetricResult[],
  turn: { causal: boolean; investigation: Investigation | null | undefined },
): MetricResult[] | undefined {
  if (!turn.causal && !turn.investigation) return undefined;
  const marked = ledger.filter((r) => r.status === "ok" && r.evidenceRole !== "supporting").map((r) => ({ ...r, evidenceRole: "supporting" as const }));
  return marked.length ? marked : undefined;
}

/** Characters one part sends: its text, or the JSON of a function call / reply (contentsCharLength counts text only, and a loop transcript is mostly tool traffic). */
function partChars(p: Part): number {
  if (typeof p.text === "string") return p.text.length;
  if (p.functionCall) return (p.functionCall.name?.length ?? 0) + JSON.stringify(p.functionCall.args ?? {}).length;
  if (p.functionResponse) return JSON.stringify(p.functionResponse.response ?? {}).length;
  return 0;
}
function contentChars(contents: Content[], only?: (p: Part) => boolean): number {
  return contents.reduce((n, c) => n + (c.parts ?? []).reduce((m, p) => m + (!only || only(p) ? partChars(p) : 0), 0), 0);
}

/**
 * C8b/C9 for one agent turn, the same measurement planner/answer record:
 * per-part characters, the whole prompt's characters, and (by the caller)
 * the pre-call budget estimate. Measurement only — nothing sent changes.
 * The parts: the static prefix (system prompt + tool declarations, whether
 * it rides in the explicit cache or inline), the per-question preamble
 * (registry block + thread memory), the recovery seed, the thread history,
 * the question, and everything the loop has added since the first user turn
 * (`transcript`, as sent — compacted), of which `toolReplies` is the tool
 * results. Recomputed from the same deterministic builders, as planner.ts
 * does for semanticIndex.
 */
export function agentContextSizes(
  input: Pick<AgentTurnInput, "question" | "options">,
  sent: Content[],
  systemInstruction: string,
): { contextSizes: Record<string, number>; promptChars: number } {
  const history = input.options.history ?? [];
  const later = sent.slice(history.length + 1);
  const contextSizes = {
    staticPrefix: systemInstruction.length + JSON.stringify(AGENT_TOOLS).length,
    // The preamble without the card, so the two parts do not overlap.
    preamble: questionPreamble({ destination: input.options.destination ?? "none", question: input.question, memoryContext: memoryContextOf(input.options), tilePlan: input.options.tilePlan }).length,
    cardNumbers: cardNumbersPreamble(input.options.cardNumbers).length,
    recovery: (recoveryTextOf(sent) ?? "").length,
    history: history.reduce((n, h) => n + h.text.length, 0),
    question: input.question.length,
    transcript: contentChars(later),
    toolReplies: contentChars(later, (p) => Boolean(p.functionResponse)),
  };
  return { contextSizes, promptChars: contextSizes.staticPrefix + contentChars(sent) };
}

/** One LLM turn of the loop. Pure orchestration: no tool runs here. */
export async function agentTurn(input: AgentTurnInput): Promise<AgentTurnOutcome> {
  const contents =
    input.contents ??
    initialContents(
      input.options.history ?? [],
      input.question,
      [
        questionPreamble({
          destination: input.options.destination ?? "none",
          question: input.question,
          memoryContext: memoryContextOf(input.options),
          // A card-scoped ask: the card's rendered figures, as the answer step gets them.
          cardNumbers: input.options.cardNumbers,
          // T11: the conversation's attached tables, with the two ways to use them.
          ...(input.uploadTables?.length ? { uploadBlock: uploadTablesBlock(input.uploadTables) } : {}),
          // A tile turn: the tile's stored plan as seeded evidence e0….
          tilePlan: input.options.tilePlan,
          // ASK_BOARD_INDEX: the BOARDS list read_board reads from.
          ...(input.options.boardIndex?.length ? { boardIndex: input.options.boardIndex } : {}),
        }),
        // Today in IST and the latest data day (date-context.ts): the first
        // user turn, never the cached static prefix. Before the recovery
        // block, which recoveryTextOf reads up to QUESTION_TAIL.
        await askDatesLine(),
        input.recovery ?? "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
  const overBudget = input.toolCalls >= (input.maxToolCalls ?? AGENT_MAX_TOOL_CALLS) || input.turns >= (input.maxTurns ?? AGENT_MAX_TURNS);
  if (overBudget) {
    input.emit("agent", `budget reached (${input.toolCalls} tool calls, ${input.turns} turns) — finishing with the evidence so far`);
    const { plan, causal, coverage } = planFromLedger(input, undefined, "budget");
    return { kind: "finish", contents, plan, causal, stop: "budget", coverage };
  }
  input.emit("agent", input.turns === 0 ? "reading the question and writing its contract" : `step ${input.turns + 1}: deciding the next call (${input.ledger.length} evidence so far)`);
  // The static prefix rides in an explicit cache when one is live (then it
  // must NOT also be sent inline — the API rejects both); otherwise inline.
  // Ask determinism: a loop pinned to a model other than AGENT_MODEL (its first
  // turn fell over) sends the prefix inline — the explicit cache is AGENT_MODEL's.
  const model = input.model ?? AGENT_MODEL;
  const cacheName = model === AGENT_MODEL ? await staticPrefixCache(input.storeList) : undefined;
  const sent = AGENT_COMPACT ? compactTranscript(contents) : contents;
  const systemInstruction = agentSystemPrompt({ storeList: input.storeList });
  // C8b/C9: per-part context sizes (chars) + a pre-call budget estimate — see
  // node-budget.ts. Measurement only; the request below is unchanged.
  const { contextSizes, promptChars } = agentContextSizes(input, sent, systemInstruction);
  const budgetCheck = checkNodeBudget("agent", promptChars, input.question);
  const send = () =>
    ai.models.generateContent({
      model,
      contents: sent,
      config: {
        ...(cacheName ? { cachedContent: cacheName } : { systemInstruction, tools: [{ functionDeclarations: AGENT_TOOLS }] }),
        // thinkingConfig: see config.ts NODE_GEN_CONFIG.agent — thinking with
        // summaries, no output cap; Ask determinism adds temperature 0 and a
        // fixed thinking level (ask-determinism.ts deterministicGen).
        ...deterministicGen(NODE_GEN_CONFIG.agent),
      },
    });
  // Pinned after the first turn: every later turn on the loop's one model (no per-call fallover).
  const response = input.model ? await runPinned(model, send) : await send();
  const usage = withInputs(
    withContextSizes(usageFromResponse("agent", model, response, extractThoughtSummary(response)), {
      contextSizes,
      promptChars,
      estInputTokens: budgetCheck.estInputTokens,
      overBudget: budgetCheck.overBudget,
    }),
    callInputs(systemInstruction, sent),
  );
  const modelTurn: Content | undefined = response.candidates?.[0]?.content;
  const calls = (response.functionCalls ?? []).filter((c): c is FunctionCall => Boolean(c?.name));
  const nextContents: Content[] = modelTurn ? [...contents, modelTurn] : contents;
  if (!calls.length) {
    // Text where a tool call was expected. One nudge, then the loop ends
    // honestly with whatever the ledger holds.
    if (input.nudged) {
      logger.warn({ question: input.question, text: response.text?.slice(0, 200) }, "ask-agent: no tool call twice — finishing on the ledger");
      const { plan, causal, coverage } = planFromLedger(input, undefined, "no-tool-call");
      return { kind: "finish", contents: nextContents, plan, causal, stop: "no-tool-call", coverage, usage };
    }
    return {
      kind: "nudge",
      contents: [...nextContents, { role: "user", parts: [{ text: "Call a tool. If the contract is covered, call finish with the coverage; otherwise call the tool that gets the next piece of evidence." }] }],
      usage,
    };
  }
  const finish = calls.find((c) => c.name === "finish");
  if (finish && calls.length > 1) {
    // finish beside other calls: run the others first — their evidence is
    // what finish claims — then finish on the merged ledger without another
    // model turn. The finish reply is not sent back (there is no next turn).
    return {
      kind: "tools",
      contents: nextContents,
      calls: calls.filter((c) => c.name !== "finish"),
      pendingFinish: (finish.args ?? {}) as Record<string, unknown>,
      usage,
    };
  }
  if (finish) {
    const args = (finish.args ?? {}) as Record<string, unknown>;
    // The finish guard (ASK_AGENT_VERIFY): the coverage is checked in code
    // before it is accepted. The first failure goes back to the model as
    // finish's reply (the turn is spent); a later one is accepted with the
    // failing items not established.
    let check: FinishCheck | undefined;
    if (ASK_AGENT_VERIFY) {
      // The data edge a named day resolves against (cached; null when the data
      // service is unreachable — the type rule then skips the named-day window).
      const dataEdge = input.contract && !input.contract.causal ? await latestDataDay() : null;
      check = checkFinishCoverage(input.contract, args, input.ledger, input.investigation, {
        premise: input.premise,
        question: input.question,
        ...(input.routeLabel ? { routeLabel: input.routeLabel } : {}),
        dataEdge: dataEdge ?? null,
        ...(input.proposal ? { proposal: input.proposal } : {}),
      });
      if (!check.ok && !input.finishRejected) {
        input.emit("agent", `finish rejected: ${rejectionSummary(check)} — gathering again`);
        return { kind: "rejected", contents: answerFinish(nextContents, finishRejectionReply(check)), check, usage };
      }
      if (!check.ok) input.emit("agent", `finish accepted on the second try — ${rejectionSummary(check)}`);
    }
    const { plan, causal, coverage } = planFromLedger(input, args, "finished", check);
    input.emit("planned", `agent finished: intent ${plan.intent} · ${plan.metricCalls.length} evidence call${plan.metricCalls.length === 1 ? "" : "s"}${plan.subQuestions.length ? ` · ${plan.subQuestions.length} open item(s)` : ""}`);
    return { kind: "finish", contents: nextContents, plan, causal, stop: "finished", coverage, ...(check && !check.ok ? { failedCheck: check } : {}), usage };
  }
  return { kind: "tools", contents: nextContents, calls, usage };
}

export interface ToolsRunResult {
  contents: Content[];
  gathered: MetricResult[];
  investigation?: Investigation | null;
  contract?: AgentContract;
  /** The v2 gate outcome an anomaly_check in this step produced (ASK_GATE_V2=on). */
  gate?: GateOutcome | null;
  /** LLM usage this step's tools spent (the RCA subgraph's steered drill-down); absent when none. */
  usage?: LlmUsage[];
  /** The premise verdict an anomaly_check in this step produced (the last one, when several ran). */
  premise?: PremiseCheck;
  /** The latest propose_card proposal this step made (last one wins). */
  proposal?: AgentProposal;
  /** propose_card calls in this step that failed — added to the turn's retry count. */
  proposalFailures?: number;
  /** run_custom_query calls in this step the executor rejected (plan errors) — added to the loop's own cap count. */
  derivedRejections?: number;
  /** read_board blocks this step read (graph state boardReads). */
  boardBlocks?: string[];
  trace: AgentTraceEntry[];
}

function summarizeArgs(args: Record<string, unknown>): string {
  return clip(
    Object.entries(args)
      .filter(([k]) => k !== "purpose")
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" "),
    160,
  );
}

/** The write tools read the ledger to build their card, so they run after the step's other calls have landed in it. */
const WRITE_TOOLS = new Set(["propose_card", "draft_pulse"]);

/**
 * Execute one step's tool calls and fold the replies into one user turn. The
 * read tools run in parallel against the ledger from before the step; the
 * write tools (propose_card, draft_pulse) run after them, against the ledger
 * with this step's results merged in — so a proposal may cite the evidence id
 * of a run_metric sent in the same step (the prompt encourages that batching).
 * Replies and trace rows keep the model's call order.
 */
export async function runToolCalls(calls: FunctionCall[], contents: Content[], ctx: ToolContext & { stepBase: number }): Promise<ToolsRunResult> {
  const runOne = async (c: FunctionCall, i: number, toolCtx: ToolContext) => {
    const t0 = Date.now();
    const name = c.name ?? "";
    const args = (c.args ?? {}) as Record<string, unknown>;
    let out: ToolOutcome;
    try {
      out = await runTool(name, args, toolCtx);
    } catch (err) {
      logger.warn({ err, tool: name }, "ask-agent: tool threw");
      out = { ok: false, response: { error: `tool failed: ${String((err as Error)?.message ?? err).slice(0, 200)}` } };
    }
    const why = out.ok ? undefined : String(out.response["error"] ?? out.response["reason"] ?? out.response["hint"] ?? "").slice(0, 200) || undefined;
    // A failure's note is its reason; a success may carry its own (run_investigation: outcome + gate, as the rca node writes it).
    const note = why ?? (out.note ? clip(out.note, 300) : undefined);
    const entry: AgentTraceEntry = { step: ctx.stepBase + i + 1, tool: name, args: summarizeArgs(args), ms: Date.now() - t0, ok: out.ok, ...(note ? { note } : {}), engine: "agent" };
    ctx.emit("agent", `${name}(${entry.args}) → ${out.ok ? "ok" : `error: ${why ?? ""}`}`);
    return { call: c, out, entry };
  };
  const isWrite = (c: FunctionCall) => WRITE_TOOLS.has(c.name ?? "");
  const reads = await Promise.all(calls.map((c, i) => (isWrite(c) ? undefined : runOne(c, i, ctx))));
  // The ledger with this step's read results folded in, in call order (the
  // same fold the id assignment below and graph.ts's upsert reducer apply).
  let stepLedger = ctx.ledger;
  for (const r of reads) if (r?.out.gathered?.length) stepLedger = mergeLedger(stepLedger, r.out.gathered);
  const outcomes: Awaited<ReturnType<typeof runOne>>[] = [];
  for (const [i, c] of calls.entries()) {
    // Write tools one at a time, in order: each sees the merged ledger.
    outcomes.push(reads[i] ?? (await runOne(c, i, { ...ctx, ledger: stepLedger })));
  }
  // Evidence ids are assigned HERE, folding each call's results into the
  // ledger in call order — the same order graph.ts's upsert reducer will
  // apply — so parallel calls get distinct, correct [dN] ids.
  let ledger = ctx.ledger;
  // A tile turn's seeded ids come first (e0…e(n-1)); ledger ids follow them.
  const offset = ctx.seeded?.calls.length ?? 0;
  for (const o of outcomes) {
    if (o.out.gathered?.length) ledger = mergeLedger(ledger, o.out.gathered);
    if (o.out.primary && o.out.response["evidenceId"] === "pending") {
      const id = evidenceIdOf(ledger, o.out.primary, offset);
      o.out.response["evidenceId"] = id;
      o.entry.evidence = id;
    }
  }
  const parts: Part[] = outcomes.map(({ call, out }) => ({
    functionResponse: { name: call.name ?? "", ...(call.id ? { id: call.id } : {}), response: out.response },
  }));
  const gathered = outcomes.flatMap(({ out }) => out.gathered ?? []);
  const inv = outcomes.map(({ out }) => out.investigation).find((x) => x !== undefined);
  const contract = outcomes.map(({ out }) => out.contract).find((x) => x !== undefined);
  const gate = outcomes.map(({ out }) => out.gate).find((x) => x !== undefined);
  const usage = outcomes.flatMap(({ out }) => out.usage ?? []);
  const premise = outcomes
    .map(({ out }) => out.premise)
    .filter((p): p is PremiseCheck => p !== undefined)
    .pop();
  const proposals = outcomes.map(({ out }) => out.proposal).filter((p): p is AgentProposal => Boolean(p));
  const proposalFailures = proposals.filter((p) => !p.attachable).length;
  // This step's run_custom_query calls the executor rejected as a plan error —
  // graph.ts adds them to the loop's OWN rejection count (agentDerivedRejections).
  const derivedRejections = outcomes.filter(
    ({ call, out }) => call.name === "run_custom_query" && (out.gathered ?? []).some((r) => r.call.derived && r.status === "error" && r.errorKind === "plan"),
  ).length;
  return {
    contents: [...contents, { role: "user", parts }],
    gathered,
    ...(derivedRejections ? { derivedRejections } : {}),
    ...(proposals.length ? { proposal: proposals[proposals.length - 1]! } : {}),
    ...(proposalFailures ? { proposalFailures } : {}),
    ...(inv !== undefined ? { investigation: inv } : {}),
    ...(contract ? { contract } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(usage.length ? { usage } : {}),
    ...(premise ? { premise } : {}),
    ...(outcomes.some(({ out }) => out.boardBlock) ? { boardBlocks: outcomes.flatMap(({ out }) => (out.boardBlock ? [out.boardBlock] : [])) } : {}),
    trace: outcomes.map((o) => o.entry),
  };
}
