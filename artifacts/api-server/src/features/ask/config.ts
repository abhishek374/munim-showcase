// Type-only: config.ts is imported very widely (nearly every ask feature
// file), several of which mock @workspace/integrations-gemini-ai down to just
// `{ ai }` in tests. A type-only import is erased at compile time, so unlike
// a value import it never needs that mock to also provide ThinkingLevel.
import type { ServiceTier, ThinkingLevel } from "@workspace/integrations-gemini-ai";

/**
 * Ask Munim — shared feature config. One declaration per constant; before
 * Phase 0 of the LangGraph migration these were re-declared per file and
 * could silently drift apart.
 *
 * Which model answers. Overridable because the right answer differs by account.
 *
 * Unset falls back to gemini-3.6-flash, the first link of the default
 * fallback chain that stays up (lib/integrations-gemini-ai policy.ts
 * DEFAULT_GEMINI_MODEL — keep the two equal). Until 4-Oct-2026 the default was
 * gemini-2.5-flash, what the earlier managed proxy served; Google has since closed it to
 * new projects (`404 ... no longer available to new users`), so every process
 * without GEMINI_MODEL set — a laptop, an eval server, a background pass —
 * failed every call. munim-intelligence and munim-dev both set GEMINI_MODEL as
 * a Fly secret, so this default does not decide what they run.
 */
export const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";

/**
 * GEMINI_SERVICE_TIER — flex | standard | priority. Unset = no tier is sent
 * (today's behaviour, byte for byte). Applied centrally by the shared client
 * (lib/integrations-gemini-ai/src/policy.ts) to every request that does not
 * pick its own tier. Flex is Gemini's half-price, synchronous, best-effort
 * tier: 1–15 min target latency, 503/429 when preempted, no server-side
 * fallback — meant for eval servers, not for prod traffic. Its 503/429 are
 * ordinary transient errors, so the node retries (graph.ts TRANSIENT_RETRY),
 * the gate/steer/router loops and the planner fallover all see them. Under
 * flex the client also raises Node fetch's 300 s header timeout to 20 min.
 * Calls whose short timeout is their design pin STANDARD (the router, below
 * in NODE_GEN_CONFIG.router). Read here only for that pin; the lib parses
 * the variable itself (and throws on a value outside the three).
 */
// Default: no tier sent = standard, for live users (Abhishek, 15-Sep-2026). Evals set
// GEMINI_SERVICE_TIER=flex; background jobs pin flex per call. Mirrors lib policy.ts.
const TIER_RAW = (process.env.GEMINI_SERVICE_TIER ?? "off").trim().toLowerCase();
export const GEMINI_SERVICE_TIER = TIER_RAW && TIER_RAW !== "off" ? TIER_RAW : undefined;

/**
 * GEMINI_MODEL_FALLBACKS — comma list, e.g. "gemini-3.7-flash,gemini-3.6-flash".
 * Unset = no model fallover. The chain is [GEMINI_MODEL, ...fallbacks]: a
 * request for a chain model that fails on capacity (503 UNAVAILABLE / high
 * demand, 500 INTERNAL, 429 rate limit — never a spending-cap / credits /
 * billing 429) is re-sent once to each LATER chain model, and the first
 * success is returned; if all fail the original error is rethrown, so the
 * retries above run unchanged. A model outside the chain (the router's
 * flash-lite, a separate PLANNER_MODEL) never falls over. The usage ledger
 * records the model that SERVED the call (llm-usage.ts). Applied in the lib
 * (policy.ts); parsed here for reference and diagnostics only.
 */
// Default chain on (Abhishek, 15-Sep-2026); "none" = off. Mirrors lib policy.ts.
const FALLBACKS_RAW = (process.env.GEMINI_MODEL_FALLBACKS ?? "gemini-3.7-flash,gemini-3.6-flash,gemini-3.8-flash").trim();
export const GEMINI_MODEL_FALLBACKS: string[] = (/^(none|off)$/i.test(FALLBACKS_RAW) ? "" : FALLBACKS_RAW)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

/**
 * Planner-only override, for the pro-vs-flash planning experiment
 * (26-Aug eval). Falls back to GEMINI_MODEL when unset, so every existing
 * deployment is unaffected. answer/deepDive stay on GEMINI_MODEL always —
 * they're the highest-volume, lowest-judgment calls, the wrong place to
 * spend a pricier model's latency+cost on every single ask.
 */
export const PLANNER_MODEL = process.env.PLANNER_MODEL ?? GEMINI_MODEL;

/**
 * Optional second planner model for the questions that earn it: a causal
 * ("why did …") question, whose plan drives an RCA investigation, and any
 * RE-plan — the first plan came back empty or invalid, which is the signal
 * the question was harder than the default model could carry. Unset = one
 * planner model for everything (the pre-10-Sep behaviour). The point is the
 * cost shape: PLANNER_MODEL=flash + PLANNER_MODEL_TOUGH=pro plans the
 * ordinary question at Flash prices and spends Pro only where a wrong plan
 * costs more than the model does. See planner.ts plannerModelFor.
 */
export const PLANNER_MODEL_TOUGH = process.env.PLANNER_MODEL_TOUGH || undefined;

/**
 * Design-review node (readability/duplicates/baseline critique on
 * board+pulse+RCA+comparison answers). ON unless ASK_DESIGN_REVIEW=off.
 *
 * It was born opt-in (27-Aug, "on" only) as the control variable of the
 * model-tiering experiment, and nothing ever promoted it: the flag was in no
 * Fly config, no .env.example and no doc, so prod and dev ran without the
 * node for seven weeks while every eval since 3-Sep (the card-shape
 * standard, the 10-Sep card-prose guard, the LOW-thinking decision) ran with
 * it on — the evals measured a harness prod never ran. Found 14-Sep. The
 * default is now the state every environment silently gets, and "off" is
 * the explicit ablation switch. DESIGN_REVIEW_MODEL picks which model powers
 * it, independent of this flag, so step-vs-model effects stay separable.
 */
export const ASK_DESIGN_REVIEW = process.env.ASK_DESIGN_REVIEW !== "off";
export const DESIGN_REVIEW_MODEL = process.env.DESIGN_REVIEW_MODEL ?? GEMINI_MODEL;

/**
 * Anomaly gate v2 (.agents/specs/anomaly-gate-v2.md) — OFF unless
 * ASK_GATE_V2=on. Off = today's v1 premise check inside the RCA engine,
 * byte for byte. On = the metric-typed, multi-level gate (anomalyGate +
 * anomalyTriage nodes in graph.ts) in front of RCA.
 */
export const ASK_GATE_V2 = process.env.ASK_GATE_V2 === "on";

/**
 * When the gate is on: what a "not an anomaly" verdict does (Abhishek wants
 * to test both before deciding, 14-Sep).
 *   strict     → answer straight away (the premise does not hold, no cause).
 *                Default since 15-Sep: judged 4/4 on the premise-false
 *                questions, while deviation let three answers name a cause
 *                after a "not an anomaly" verdict (6.0 vs 8.0 on the bank).
 *   deviation  → answer only when the deviation sits inside the metric's own
 *                noise band (the chosen baseline's backtest error); beyond
 *                it RCA still runs and the answer labels the move "within
 *                normal range, but here is what moved" (and the no-cause
 *                guard strips attributions).
 * Ignored when ASK_GATE_V2 is off.
 */
export type GateRcaPolicy = "strict" | "deviation";
export const ASK_GATE_RCA_POLICY: GateRcaPolicy = process.env.ASK_GATE_RCA_POLICY === "deviation" ? "deviation" : "strict";

/**
 * Durable user memory (persona-memory.ts) rides on every ask unless
 * ASK_DURABLE_MEMORY=off — the eval servers set it, because a remembered
 * previous question leaked into unrelated answers during the 14-Sep bank
 * (gate-01's "network sales did not crash" opened gate-02's Whitefield
 * answer). Product default unchanged: on.
 */
export const ASK_DURABLE_MEMORY = process.env.ASK_DURABLE_MEMORY !== "off";

/**
 * B5 — LLM-steered RCA drill-down (.agents/specs/rca-subgraph-steer.md):
 * after the fixed investigation pass, up to 3 small model calls each pick ONE
 * next probe from a code-built allowlist (drill a material contributor into
 * another dimension, check a declared driver, compare a contributor to its
 * own baseline) and the engine runs and judges it. OFF unless
 * ASK_RCA_STEER=on. The Actions background pass has its own switch so no LLM
 * runs in the background loop by default: ASK_RCA_STEER_ACTIONS=on.
 */
export const ASK_RCA_STEER = process.env.ASK_RCA_STEER === "on";
export const ASK_RCA_STEER_ACTIONS = process.env.ASK_RCA_STEER_ACTIONS === "on";

/**
 * RCA key drivers and change points (.agents/specs/rca-augmented-analytics.md).
 * Both OFF unless set to "on"; off = the investigation exactly as before
 * (rca-parity.test.ts).
 *
 * ASK_RCA_KEY_DRIVERS (§2): on an additive metric each scan contributor also
 * carries how far it moved against the REST of the scope (the unexpected
 * difference), the scan keeps the top unexpected mover beside the top two by
 * size, and a contributor that only moved with the scope is labelled so.
 *
 * ASK_RCA_CHANGE_POINTS (§3): a `locate` step asks the data service where the
 * primary metric's level shifted; a shift inside the question's window moves
 * the driver scan to either side of it and puts the dates in the evidence.
 */
export const ASK_RCA_KEY_DRIVERS = process.env.ASK_RCA_KEY_DRIVERS === "on";

/**
 * ASK_GATE_REGIMES (.agents/specs/rca-augmented-analytics.md §15): the anomaly
 * gate measures "normal" inside the regime the window sits in. The data
 * service locates the latest level shift on the metric's own daily series;
 * once that level has run 14 days, no baseline pool or backtest window
 * reaches back past it, and a trend-following baseline joins the candidates
 * the backtest chooses among. Recomputed on every call, so a new shift moves
 * the regime by itself. OFF unless "on": off = the gate exactly as before.
 */
export const ASK_GATE_REGIMES = process.env.ASK_GATE_REGIMES === "on";

/**
 * ASK_RCA_DRIVER_PROFILE (.agents/specs/rca-augmented-analytics.md §14): before
 * scanning, RCA asks the data service how each candidate dimension has behaved
 * on this brand's own recent weeks, and uses the answer in place of declared
 * order: a dimension where one value is nearly everything, or whose values
 * only begin inside the comparison, is not scanned (and the evidence says
 * why); the rest are scanned most-informative first. Measured on every
 * investigation, so it follows the brand. OFF unless "on".
 */
export const ASK_RCA_DRIVER_PROFILE = process.env.ASK_RCA_DRIVER_PROFILE === "on";

/**
 * ASK_RCA_LEVERS (.agents/specs/rca-augmented-analytics.md §16): once RCA has
 * named the member that carried a move (the product inside the category), it
 * measures that member's three levers over the two windows — price per unit,
 * availability (days it sold, a run of days with no sale) and demand by
 * source — plus stock and landing sessions where the brand has them. Each
 * gets a verdict in code; a lever with no data is said to be not on record.
 * Needs ASK_RCA_KEY_DRIVERS (the product drill). OFF unless "on".
 */
export const ASK_RCA_LEVERS = process.env.ASK_RCA_LEVERS === "on";

/**
 * ASK_RCA_EVENTS (.agents/specs/rca-augmented-analytics.md §4): what a dated
 * event did to the metric. A question that asks the effect of a named
 * occasion, or of something that began on a date it gives, is investigated
 * whatever the gate says, and the data service measures the event against
 * the days around it (never across a level shift or another occasion): above,
 * below or inside what was expected, with the band and what else was near it.
 * The scan then compares the event's days with its clean reference days. On
 * any other investigation the occasions that fall near the window are
 * measured the same way, so "it was the festival" is a number, not a guess.
 * OFF unless "on".
 */
export const ASK_RCA_EVENTS = process.env.ASK_RCA_EVENTS === "on";
export const ASK_RCA_CHANGE_POINTS = process.env.ASK_RCA_CHANGE_POINTS === "on";

/**
 * Agent recovery (15-Sep, blueprint B4 as a route): when the workflow's one
 * bounded replan is spent and the executor still rejects the plan's calls,
 * routeExecute hands the run to the agent loop (agent-engine.ts) seeded with
 * the ledger and the executor's reasons, instead of answering "could not be
 * computed". Never for a tile's persisted plan. ON unless
 * ASK_AGENT_RECOVERY=off — the off value is the ablation. The loop's own
 * budgets and flags (ASK_AGENT_*) apply unchanged.
 */
export const ASK_AGENT_RECOVERY = process.env.ASK_AGENT_RECOVERY !== "off";

/**
 * ASK_AGENT_RECOVERY_AFTER = 1 | 2 (15-Sep): how many plan-level executor
 * rejections the recovery route waits for before it hands the run to the agent
 * loop. 2 (the default) is today's behaviour: the first rejection takes the one
 * bounded replan, the second goes to the agent. 1: the first rejection of a
 * PLANNER plan goes straight to the agent, no replan (entry "recovery", a
 * one-attempt RECOVERY seed). Any other value is 2. Needs ASK_AGENT_RECOVERY on;
 * never for a tile plan, and an edit skip's reused calls still take the replan.
 */
export const ASK_AGENT_RECOVERY_AFTER: 1 | 2 = process.env.ASK_AGENT_RECOVERY_AFTER?.trim() === "1" ? 1 : 2;

/**
 * ASK_AGENT_ON_GAPS=on (15-Sep): a workflow plan that RAN can still leave
 * requested items unestablished. After the answer's one revise pass, when the
 * residual findings still name ANSWER CONTRACT items with no evidence
 * ([contract:evidence], [contract:unacknowledged]) or figures that trace to
 * nothing, the run goes to the agent loop ONCE (entry "gaps"), seeded with the
 * gathered ledger and the missing items ("fetch evidence for these or mark them
 * not available"), then answer → validate as usual. Never for a tile plan, never
 * on a turn the agent already answered, never twice. OFF unless set: off = the
 * residual findings are logged and the answer ships, as before.
 */
export const ASK_AGENT_ON_GAPS = process.env.ASK_AGENT_ON_GAPS === "on";

/**
 * ASK_DERIVED_QUERIES (2-Oct-2026; derived-query.ts, SEMANTIC.md "Derived
 * queries"): the planner may emit a `derived` call and the agent loop gains
 * the run_custom_query tool — a custom formula or free-form join (several
 * steps, fact-to-fact joins, semi/anti-joins, order sequence, windows
 * relative to an entity's own date) the data service compiles to one
 * guarded, read-only statement. Its result is labelled "not a verified
 * metric" and filed as a proposed metric. ON unless `off` (the founder wants
 * it in both modes); `off` is the ablation: the planner prompt and the agent's
 * tool list are byte-identical to before.
 */
export const ASK_DERIVED_QUERIES = process.env.ASK_DERIVED_QUERIES !== "off";

/**
 * ASK_DERIVED_MAX_STEPS (2-Oct-2026): the most steps one derived query may
 * hold. The data service reads the same variable (derived_query.py
 * MAX_STEPS) and is the authority; this copy lets the planner prompt, the
 * agent tool and the pre-network check say the same number. Default 12. The
 * first cut used 8, the executor's per-plan call cap borrowed as a round
 * number: each step is one CTE of one statement that runs under the rawSpec
 * wall clock, so the count bounds what the model may write, not what running
 * it costs, and first-order / later-order questions already need 6-8 steps.
 */
export const ASK_DERIVED_MAX_STEPS = Math.max(1, Math.min(30, Number(process.env.ASK_DERIVED_MAX_STEPS) || 12));

/**
 * ASK_DERIVED_MAX_REJECTIONS (2-Oct-2026): how many derived queries the data
 * service may reject in one turn before run_custom_query stops accepting new
 * ones and tells the agent to answer from what it has. The 2-Oct jn01 agent
 * run spent 6.9¢ on four rejected queries before the fifth ran; each rejection
 * now names its exact fix, so a third failure is a sign the formula does not
 * fit the grammar, not a typo. Default 3.
 */
export const ASK_DERIVED_MAX_REJECTIONS = Math.max(1, Number(process.env.ASK_DERIVED_MAX_REJECTIONS) || 3);

/**
 * ASK_ROLES (3-Oct-2026, .agents/specs/munim-ask-v2-plan.md §2b, workstream C)
 * — Ask split into roles. OFF unless `on` until the PilotStore join bank is
 * judged (the repo's rule: a harness change ships on by default only after it
 * is measured). On:
 *   - the ROUTER's one call also returns the reading (window, grain, measure,
 *     driver), the fit of the registered metrics (candidates found by code
 *     search over the knowledge graph) and the difficulty (router-roles.ts);
 *   - the PLANNER gets a shorter static prompt (the brand's computable metric
 *     index, keys shown, no custom-formula grammar) plus the reading and the
 *     retrieved nodes in its dynamic tail (planner.ts buildRolesPlannerPrompt);
 *   - a near / none fit goes to the METRIC COMPOSER (composer.ts), an agent
 *     loop over the existing custom-metric machinery with on-demand tools;
 *   - a minor edit of the previous custom formula is applied in code and sent
 *     straight to the executor (spec-edit.ts);
 *   - the answer prompt gains the conventions / driver / rate-base rule.
 * Needs ASK_ROUTER=on (the reading rides on the router's call). Off → the
 * router prompt and schema, the planner prompt and the answer prompt are
 * byte-identical to before (ask-v2-roles.test.ts).
 */
export const ASK_ROLES = process.env.ASK_ROLES === "on";

/**
 * ASK_ANSWER_TABLE (5-Oct-2026, founder decisions of 4 Oct) — under ASK_ROLES,
 * a ranking / breakdown result's answer table is BUILT IN CODE
 * (answer-table.ts): sorted by the measure in the asked direction, the volume
 * rule on its base, up to 10 qualifying rows, low-volume rows marked, one
 * remainder line, and the facts (winner, runner-up, the other end). The answer
 * model reads that table and its FACTS instead of the raw rows and writes no
 * tableData for it; finalize attaches it and checks only that a superlative
 * names the computed winner. On with ASK_ROLES; `off` restores round 4.
 */
export const ASK_ANSWER_TABLE = ASK_ROLES && process.env.ASK_ANSWER_TABLE !== "off";

/**
 * The metric composer's models (ASK_ROLES). The router's difficulty picks
 * one: ASK_COMPOSER_MODEL for a standard question, ASK_COMPOSER_MODEL_HARD for
 * a hard one. Both default to GEMINI_MODEL (Flash) until workstream A's
 * Pro-vs-Flash measurement says which difficulty earns Pro.
 */
export const ASK_COMPOSER_MODEL = process.env.ASK_COMPOSER_MODEL || GEMINI_MODEL;
export const ASK_COMPOSER_MODEL_HARD = process.env.ASK_COMPOSER_MODEL_HARD || ASK_COMPOSER_MODEL;
/** The composer loop's budgets: LLM turns, tool calls, and its OWN custom-query rejection cap. */
export const ASK_COMPOSER_MAX_TURNS = Math.max(1, Number(process.env.ASK_COMPOSER_MAX_TURNS) || 10);
export const ASK_COMPOSER_MAX_TOOL_CALLS = Math.max(1, Number(process.env.ASK_COMPOSER_MAX_TOOL_CALLS) || 16);
export const ASK_COMPOSER_MAX_REJECTIONS = Math.max(1, Number(process.env.ASK_COMPOSER_MAX_REJECTIONS) || 3);

/**
 * ASK_AGENT_ON_UNAVAILABLE (2-Oct-2026): "try harder before giving up". A
 * workflow answer that marks a requested item not_available (its own
 * contract coverage) goes to the agent loop ONCE (entry "unavailable"),
 * seeded with what was gathered, what was refused and why, and told to try a
 * custom formula before agreeing — two attempts in all; the agent's answer is
 * the last word, with the honest reason when it still cannot. Never for a
 * tile plan, never on a turn the agent already took part in. ON unless `off`.
 */
export const ASK_AGENT_ON_UNAVAILABLE = process.env.ASK_AGENT_ON_UNAVAILABLE !== "off";

/**
 * ASK_STANDING_CONTEXT_MARKER=on (27-Sep): the answer prompt gains rule 19
 * (standing-context.ts STANDING_CONTEXT_RULE) — a figure or claim the answer
 * takes from the data snapshot or the STORES list, and that no gathered
 * result carries, is marked in the prose ("as of the latest snapshot (date)",
 * "per the store list") and never worded as something this question
 * computed. From the 27-Sep targeted eval: ctrl-01 stated "all 11 physical
 * stores traded above baseline" and abs-05 a store's planning baseline with
 * no call behind either. OFF unless set, because it is a prompt change that
 * has not had its before/after run yet: off = the answer prompt is
 * byte-identical to before. Once measured it becomes on-by-default with
 * `off` as the ablation (docs/features/ask.md, "Harness flags").
 */
export const ASK_STANDING_CONTEXT_MARKER = process.env.ASK_STANDING_CONTEXT_MARKER === "on";

/**
 * ASK_WORKFLOW_PROPOSALS=on (15-Sep; hybrid: the workflow first, the agent as
 * fallback). Board and pulse proposals are made IN THE WORKFLOW, by the same
 * propose-card.ts / draft-pulse.ts code the agent's tools run (card-rules,
 * buildBoardCardSpec, design review), instead of the route's heuristics.
 * Triggers (workflow-proposals.ts decideWorkflowProposal): the router's
 * board_edit / pulse label, or the request's context — a board or tile page
 * (always), a pulse page when the ask is a delivery ("send me this every
 * morning"). Minor edits skip the planner: a presentation-only or structural
 * change reuses the tile's stored plan or the previous answer's calls (the
 * router's edit guard, on the message with its pin / schedule phrasing
 * removed) and goes straight to the proposal node, with the same escape hatch
 * (overturnSkip, once); anything needing new data goes planner → execute →
 * proposal node. The skip rides on the router's dispatch (ASK_ROUTER=on);
 * without the router a tile turn keeps its stored plan unless it needs new
 * data. The route's heuristics run only when no proposal node ran. OFF unless
 * set: off = the proposal nodes are in the graph but never routed to.
 */
export const ASK_WORKFLOW_PROPOSALS = process.env.ASK_WORKFLOW_PROPOSALS === "on";

/**
 * Workflow profile_table (16-Sep-2026, workflow-profile-table.ts): when the
 * FIRST plan of a real planner call (never a tile edit, never an
 * already-overturned skip) shows a code-detected semantic-layer gap — a
 * rawSpec naming a table with no TableDef, invalidRefs naming a table not in
 * SEMANTIC_LAYER, or closestMetrics with no dictionary metric actually
 * named — the plan node profiles the 1-2 most likely undeclared v3 tables
 * (name overlap with the question / the gap's own table names, from
 * undeclared-tables.ts's list) through the SAME data-service endpoint the
 * agent's profile_table tool calls, then replans ONCE with a compact,
 * figures-free profile (columns + class, grain, date axis — no rows, no
 * numbers) folded into retryContext. Bounded: at most
 * ASK_WORKFLOW_PROFILE_TABLE_MAX_TABLES tables, one replan, a short per-call
 * timeout — any failure (no gap, no candidate, the data service down, a
 * slow response) falls through to today's behaviour, the original
 * unprofiled plan. The profile is metadata, never evidence: it is added to
 * the PROMPT, not to `gathered`, so it can never be cited as a number in the
 * answer — the same rule the agent tool's profile_table follows. OFF unless
 * set: off = the plan node runs exactly as it did before this existed.
 */
export const ASK_WORKFLOW_PROFILE_TABLE = process.env.ASK_WORKFLOW_PROFILE_TABLE === "on";
export const ASK_WORKFLOW_PROFILE_TABLE_MAX_TABLES = 2;
/** Per-table profile fetch timeout, ms — short: a miss here must not hold up a turn. */
export const ASK_WORKFLOW_PROFILE_TABLE_TIMEOUT_MS = Math.max(500, Number(process.env.ASK_WORKFLOW_PROFILE_TABLE_TIMEOUT_MS ?? 4000));

/**
 * Workflow value discovery (16-Sep-2026, workflow-value-discovery.ts): the
 * planner's only value knowledge is column-values.generated.ts — string
 * columns under 100 distinct values. A HIGH-cardinality string column (SKU
 * names, ~120 current + historical rows in dim_sku, 7 names shared by
 * several current SKUs) has no such list, and even a low-cardinality
 * column's runtime correction (checkFilterValues/matchColumnValue) is
 * accent/substring-only — "Koramangla" never finds "Koramangala" by
 * substring. After the FIRST plan of a real planner call (same guards as
 * ASK_WORKFLOW_PROFILE_TABLE: never a tile edit, never an already-overturned
 * skip), the plan node finds metric-call filters on string columns whose
 * value is not KNOWN to hold — see workflow-value-discovery.ts
 * `findValueGaps` — and, capped at ASK_VALUE_DISCOVERY_MAX_LOOKUPS distinct
 * (table, column, value) lookups per plan, each bounded by
 * ASK_VALUE_DISCOVERY_TIMEOUT_MS, asks the data service's
 * `/data/v3/values/search` (value_search.py) to rank the real values. Three
 * outcomes, entirely in CODE:
 *   - exactly one candidate scores at or above ASK_VALUE_DISCOVERY_CONFIDENCE
 *     → substituted directly into the plan's metric call (the filter's
 *     column becomes the entity id column when one exists, e.g. sku_id, so a
 *     later ambiguous name never matters again for this call) — NO LLM
 *     replan, cheaper and deterministic. The corrected value then shows up
 *     in the metric's own label the normal way (metric-tool.ts labelFor), so
 *     the answer just narrates "Koramangala" — nothing extra to plumb.
 *   - several candidates score at or above the bar (a partial name matching
 *     multiple SKUs, an exact name shared by several current SKUs) →
 *     ambiguous: the metric call(s) carrying that filter are DROPPED (never
 *     executed with a guessed value) and a clarifying question naming every
 *     candidate is written to `PlannerResult.valueDiscoveryNotes`, which
 *     `plannerContextBlock` folds into the PLANNER block the answer already
 *     reads — the existing answer path, no new UI, no extra LLM call at plan
 *     time.
 *   - no candidate, or the lookup fails/times out → the call is left exactly
 *     as the planner wrote it; today's execution-time checks
 *     (dimension-resolver.ts, checkFilterValues) run as before. A discovery
 *     failure must never break an answer.
 * OFF unless set: off = the plan node runs exactly as it did before this
 * existed, byte for byte.
 */
export const ASK_VALUE_DISCOVERY = process.env.ASK_VALUE_DISCOVERY === "on";
/** Distinct (table, column, value) lookups per plan — bounds worst-case added latency/cost to a handful of cheap data-service calls. */
export const ASK_VALUE_DISCOVERY_MAX_LOOKUPS = 3;
/** Per-lookup fetch timeout, ms — short: a miss here must not hold up a turn. */
export const ASK_VALUE_DISCOVERY_TIMEOUT_MS = Math.max(200, Number(process.env.ASK_VALUE_DISCOVERY_TIMEOUT_MS ?? 1500));
/**
 * The score (0..1, value_search.py's Jaro-Winkler / substring-coverage
 * scale) above which a SINGLE candidate is trusted enough to substitute with
 * no human confirmation and no LLM replan. Measured against the data service
 * endpoint on 16-Sep: every realistic single-edit misspelling of a real
 * store/SKU name 8+ characters (Koramangla→Koramangala, Whitfield→
 * Whitefield, indranagar→Indiranagar, malleswaram→Malleshwaram) scored
 * 0.96-0.99; the same names scored against a NONSENSE query topped out
 * around 0.50-0.55 (value_search.py MIN_SCORE, 0.55, already drops those).
 * 0.90 sits well clear of both real noise ceilings measured so far and well
 * below the realistic-typo floor, so it substitutes confidently on the
 * misspelling shape this feature exists for without needing to be tuned
 * per-column. It is deliberately a plain constant, not a knob callers pass —
 * the data service's own MIN_SCORE is the "is this worth returning at all"
 * bar; this is the separate, stricter "is this worth acting on without
 * asking" bar, and conflating the two would let a future caller silently
 * loosen auto-substitution by raising the wrong constant.
 */
export const ASK_VALUE_DISCOVERY_CONFIDENCE = 0.9;

/**
 * Answer-first (17-Sep-2026, ask-value-discovery-answer-first): a single
 * confident-but-not-exact match (score in
 * [ASK_VALUE_DISCOVERY_CONFIDENCE, ASK_VALUE_DISCOVERY_CONFIDENCE +
 * ASK_VALUE_DISCOVERY_BORDERLINE_MARGIN)) is treated as BORDERLINE — still
 * asked about, never silently substituted — because it is close enough to
 * the "not confident at all" floor that the answer-first product rule's own
 * carve-out ("no question needed unless score is borderline") applies. A
 * score at or above the margin substitutes AND discloses the approximate
 * match in plain words instead of asking. Koramangla -> Koramangala scores
 * 0.9618, comfortably clear of this band.
 */
export const ASK_VALUE_DISCOVERY_BORDERLINE_MARGIN = 0.03;

/**
 * The router step (15-Sep, blueprint B3 as a route; router.ts). A small
 * flash-lite call labels the question (lookup · comparison · why ·
 * board_edit · pulse · needs_new_data · edit_previous) IN PARALLEL with
 * loadContext, and the label changes what happens only where it pays:
 *   - edit_previous AND a code guard (the previous answer's calls cover the
 *     message — no new metric, value, entity or window) → skip the planner
 *     and re-execute the previous answer's calls;
 *   - needs_new_data AND the first plan rejected by the executor → straight
 *     to the agent loop (entry "router"), no replan;
 *   - why / comparison are OR-ed into the causal / comparison decisions.
 * OFF unless ASK_ROUTER=on. Off = the router node is not in the graph and
 * every edge is today's. ROUTER_MODEL picks the model (gemini-2.5-* 404s
 * for new keys).
 */
export const ASK_ROUTER = process.env.ASK_ROUTER === "on";
export const ROUTER_MODEL = process.env.ROUTER_MODEL ?? "gemini-3.5-flash-lite";

/**
 * The router call's budget, in ms, counted from the call's own start
 * (classifyRoute, every retry included): past it the run takes the normal path
 * (label "unknown") so a hung label never holds the join. 12 s since 15-Sep —
 * the live test saw 8 s expire on both graph turns while the router shared
 * the event loop with loadContext and a concurrent run's design review.
 * ASK_ROUTER_TIMEOUT_MS overrides (a positive number).
 */
const ROUTER_TIMEOUT_RAW = Number(process.env.ASK_ROUTER_TIMEOUT_MS);
export const ASK_ROUTER_TIMEOUT_MS = Number.isFinite(ROUTER_TIMEOUT_RAW) && ROUTER_TIMEOUT_RAW > 0 ? ROUTER_TIMEOUT_RAW : 12_000;

/**
 * ASK_ROUTER_WHY_AGENT=on (needs ASK_ROUTER=on): a turn the router labels
 * "why" goes straight to the agent loop (agent.entry "router-why") instead of
 * the planner and the workflow RCA. The 15-Sep three-way test
 * (eval/ask-munim/runs/2026-09-15-threeway) scored agent-only 4.86 vs 4.0 on
 * the router's "why" turns, at lower cost. OFF until the root-cause test
 * measures it on the hybrid.
 */
export const ASK_ROUTER_WHY_AGENT = process.env.ASK_ROUTER_WHY_AGENT === "on";

/**
 * ASK_AGENT_ON_PUSHBACK=on (needs ASK_ROUTER=on; 15-Sep): the router gains an
 * eighth label, `pushback` — the user corrects the previous answer ("that's
 * not what I asked", "you missed X", "that number looks wrong"). With a code
 * guard (there IS a previous answer with executed calls; not a tile turn, no
 * attachment, not the agent header) such a turn goes to the agent loop (entry
 * "pushback"), seeded with the previous answer's calls and figures and the
 * user's correction. OFF unless set: off = the router's prompt, schema and
 * label set are exactly prompt v2 + edit_previous, and nothing routes on it.
 */
export const ASK_AGENT_ON_PUSHBACK = process.env.ASK_AGENT_ON_PUSHBACK === "on";

/**
 * ASK_AGENT_VERIFY=on: two code checks on any turn the agent loop answered
 * (every entry — header, recovery, router, router-why). The 15-Sep three-way
 * test (eval/ask-munim/runs/2026-09-15-threeway/report.md) found the loop
 * stops when the MODEL calls finish, its per-item coverage taken as is, and a
 * validator finding after the loop only ever rewrote the answer.
 *   - Finish guard: every set_contract item must be covered by evidence ids
 *     that exist in the ledger with status ok (or by the investigation), or be
 *     not_available with a reason. The first failing finish is sent back to the
 *     model naming each problem; a second is accepted with the failing items
 *     marked not established (planFromLedger's open sub-questions). A causal
 *     contract also needs run_investigation to have produced an investigation,
 *     or a premise check that ended the question (anomaly_check within range,
 *     or the move against the question's direction); otherwise the same one
 *     rejection, then an open sub-question saying no investigation ran.
 *   - Validator re-entry: a data-missing finding on the first review pass (the
 *     router's DATA_MISSING_FINDING classes) sends the run back to the loop
 *     ONCE, with the findings and at most 3 more turns, instead of a rewrite.
 * OFF unless set: off = today's loop and review gate, byte for byte.
 */
export const ASK_AGENT_VERIFY = process.env.ASK_AGENT_VERIFY === "on";

/**
 * ASK_REQUEST_DEADLINE_MS — per-request idleness budget in ms for the
 * graph's node retries (fix/ask-request-deadline, 16-Sep-2026;
 * request-deadline.ts, graph.ts TRANSIENT_RETRY). Default 180000 (3 min):
 * this is what prod should already be running, since the bug it fixes was
 * observed live (a 391 s hang, every Gemini flash model 503ing, the
 * per-node RetryPolicy re-walking the whole fallback chain three times with
 * no ceiling over the request).
 *
 * NOT a flat cap on request duration — a node's own in-flight call, however
 * slow, is never touched. It only gates whether the NEXT retry of a failed
 * node is allowed to start: once no node has completed for this long, no
 * further retry fires and the run ends with the existing retryable
 * "upstream-unavailable" failure instead of re-walking an already-exhausted
 * chain again. See request-deadline.ts's module doc for why "idle" is
 * measured from the last node to actually finish, not from stage events.
 */
export const ASK_REQUEST_DEADLINE_MS = Number(process.env.ASK_REQUEST_DEADLINE_MS) || 180_000;

/**
 * The one exception to "an in-flight call is never touched" above
 * (fix/ask-stream-drop-and-agent-hang, 18-Nov-2026): a single standard-tier
 * Gemini call inside an Ask request that has sent no response for this long is
 * cut (lib policy.ts setCallTimeoutResolver, installed in request-deadline.ts)
 * and fails as a transient error, so its node's retry runs while the idleness
 * budget above still has room. Prod, 18-Nov: one agent call hung ~4 minutes,
 * then ECONNRESET, after the budget was gone. Flex calls and streams are never
 * cut. 90 s leaves one retry inside the 180 s budget. `0` turns it off.
 */
export const ASK_LLM_CALL_TIMEOUT_MS = parseCallTimeout(process.env.ASK_LLM_CALL_TIMEOUT_MS);

/** ASK_LLM_CALL_TIMEOUT_MS from its env value: unset or invalid → 90 s, `0` → off. */
export function parseCallTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 90_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 90_000;
}

/**
 * Patient retries for the planner and answer nodes (founder, 5-Oct-2026,
 * batch-1 a07: Flex 503'd on every chain model and the run gave up in ~50 s
 * of 400 / 800 ms backoffs). Three tries over about 20 s: the first retry
 * waits ASK_PATIENT_RETRY_MS, the second three times that (5 s + 15 s). Still
 * gated by the idleness deadline above. Tests set it small (vitest.config.ts).
 */
export const ASK_PATIENT_RETRY_MS = Number(process.env.ASK_PATIENT_RETRY_MS) || 5_000;

/**
 * Flex → standard, once per call (batch-1 a07): when Flex stays busy through
 * the whole model chain, the call is re-sent once on the STANDARD tier (about
 * twice Flex's price) if the question's spend so far plus this call's estimate
 * stays within ASK_QUESTION_BUDGET_CENTS, at most ASK_STANDARD_ESCALATIONS_MAX
 * times per question. `off` disables it. The ledger records the tier that
 * answered (`tier: standard`, `escalatedFrom: flex`).
 */
export const ASK_FLEX_STANDARD_RETRY = process.env.ASK_FLEX_STANDARD_RETRY !== "off";
/** A question's LLM cost budget, US cents (batch-1 questions cost 1.4–6.6¢ on Flex). */
export const ASK_QUESTION_BUDGET_CENTS = Number(process.env.ASK_QUESTION_BUDGET_CENTS) || 15;
export const ASK_STANDARD_ESCALATIONS_MAX = Number(process.env.ASK_STANDARD_ESCALATIONS_MAX) || 2;

/**
 * ASK_UPLOAD_TABLES=on (T11, 27-Sep-2026; upload-tables.ts): a CSV/XLSX the
 * user attaches is ALSO registered on the data service as a session table
 * (`POST /data/v3/uploads` → `upload_<12hex>`, owned by the user, TTL on the
 * data service, nothing written to data/v3). The planner then sees an
 * ATTACHED TABLES block and may filter a metric by a column of the file
 * (FilterSpec.valueFrom, resolved in SQL — never transcribed) or aggregate the
 * file itself (rawSpec.table = upload_x). Any failure to register falls
 * through to today's behaviour: the file still reaches the model as text.
 * OFF unless set: off = attachments are text only, byte for byte as before.
 */
export const ASK_UPLOAD_TABLES = process.env.ASK_UPLOAD_TABLES === "on";
/**
 * ASK_DATA_INCIDENT_NOTE=on (9-Oct-2026, data-incident-note.ts): the brand's
 * data incidents (d2c's register, data_incidents.json via GET /data/incidents)
 * join the standing context one line each, and an answer whose executed window
 * and tables overlap one ends with a code-built "Data note:" line. OFF unless
 * set: off = no fetch, no context line, no note — answers byte for byte as before.
 */
export const ASK_DATA_INCIDENT_NOTE = process.env.ASK_DATA_INCIDENT_NOTE === "on";
/** Rows kept from a sheet when registering it — the data service's own cap (413 beyond it). */
export const ASK_UPLOAD_TABLES_MAX_ROWS = Math.max(1, Number(process.env.ASK_UPLOAD_TABLES_MAX_ROWS) || 50_000);
/** Registration fetch timeout, ms — a slow data service must not hold up the turn; the upload is then skipped. */
export const ASK_UPLOAD_TABLES_TIMEOUT_MS = 6_000;

/**
 * ASK_PLAN_DEPENDENT_STEPS=on (T7, 27-Sep-2026; metric-tool.ts
 * executeMetricCalls): a planned call may filter by a column of an EARLIER
 * call's result rows — `{"column": "sku_id", "op": "in", "valueFrom":
 * {"call": 0, "column": "sku_id"}}` — the smallest slice of a step DAG that
 * keeps every number in code ("top 5 SKUs by growth, then their days of
 * cover"). ON: the planner prompt carries the DEPENDENT STEPS rule and the
 * executor runs such calls after their dependency, substituting the ids
 * itself. OFF unless set: the rule is absent (the static planner prompt is
 * byte-identical to before) and a `call` valueFrom in a plan is a plan
 * error naming the flag.
 */
export const ASK_PLAN_DEPENDENT_STEPS = process.env.ASK_PLAN_DEPENDENT_STEPS === "on";

/**
 * ASK_DEFAULT_COMPARISON=on (founder spec, 9-Oct-2026; default-comparison.ts):
 * a period answer whose question names no comparison gets one in the same
 * units — an additive metric per day against the trailing 7 days (a 1-day
 * window), the trailing 30 days (2–7 days) or the previous equal period
 * (longer); a ratio as the same ratio over that window. The planner returns
 * "comparison": named | none | default; code appends the comparison calls for
 * the headline metrics and the executor computes the per-day figures, shares
 * and changes (metric-tool.ts attachOffsetComparisons). OFF unless set: the
 * planner prompt, the plan and the gathered block are as before.
 */
export const ASK_DEFAULT_COMPARISON = process.env.ASK_DEFAULT_COMPARISON === "on";

/**
 * ASK_METRIC_GOTCHAS=on (9-Oct-2026): a metric's own gotchas
 * (MetricDef.gotchas — "under-reports checkout sessions, read orders") reach
 * the prompts: the planner's semantic index prints the ones only that metric
 * carries, and the answer's gathered block prints them under each result that
 * used the metric. OFF unless set: only table-level gotchas are printed, as
 * before.
 */
export const ASK_METRIC_GOTCHAS = process.env.ASK_METRIC_GOTCHAS === "on";

/**
 * The Python data service (executor + snapshot endpoints). The 8099 default
 * is the service's standard port; a local run on another port (8091) must set DATA_SERVICE_URL.
 */
export const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://localhost:8099";

/**
 * Per-node Gemini call settings (blueprint C9), centralised at EXACTLY the
 * values each node already sent before this constant existed: planner
 * (plan/replan) and deepDive never cap thinking (a numeric thinkingBudget
 * switches Gemini 3 thinking off rather than capping it — see planner.ts);
 * answer/revise raised maxOutputTokens to 16384 on 1-Sep after a wide table +
 * revision pass overflowed 8192; designReview runs thinkingLevel LOW unless
 * DESIGN_REVIEW_THINKING=on (graph.ts, 8-Sep). Import this instead of
 * hardcoding these at the call site, so a future change is one deliberate diff.
 */
export const NODE_GEN_CONFIG = {
  planner: { maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true } },
  answer: { maxOutputTokens: 16384, thinkingConfig: { includeThoughts: true } },
  revise: { maxOutputTokens: 16384, thinkingConfig: { includeThoughts: true } },
  deepDive: { maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true } },
  designReview:
    process.env.DESIGN_REVIEW_THINKING === "on"
      ? {}
      : { thinkingConfig: { thinkingLevel: "LOW" as ThinkingLevel } },
  // The agent loop's model turn (agent-engine.ts agentTurn), at exactly what it
  // sent inline before 15-Sep: dynamic thinking with summaries, no output cap.
  agent: { thinkingConfig: { includeThoughts: true } },
  // The metric composer's turns (composer.ts, ASK_ROLES): the agent loop's setting.
  composer: { thinkingConfig: { includeThoughts: true } },
  // The router (router.ts, ASK_ROUTER=on): a label and a short reason, so LOW
  // thinking (the probe's setting) and a small output cap. The cap counts
  // thought tokens on Gemini 3; a truncated reply parses as nothing and the
  // run takes the normal path (label "unknown"), never an error.
  // Under GEMINI_SERVICE_TIER=flex the router pins STANDARD: its 8 s
  // timeout (router.ts ROUTER_TIMEOUT_MS) is the design — a hung label must
  // not hold the join — and Flex's minutes of latency would turn every label
  // into "unknown". Any other tier (or none) leaves the request untouched.
  router: {
    maxOutputTokens: 1024,
    thinkingConfig: { thinkingLevel: "LOW" as ThinkingLevel },
    ...(GEMINI_SERVICE_TIER === "flex" ? { serviceTier: "standard" as ServiceTier } : {}),
  },
} as const;

/**
 * Per-node input-token budgets (blueprint C9), log-only: generous, well
 * above today's observed sizes (planner ~26.5K static + dynamic; answer
 * 10-35K), so nothing here is expected to fire under normal traffic — see
 * node-budget.ts for the pre-call estimate and the warn it logs when one
 * does. Override per node with ASK_BUDGET_<NODE> (e.g. ASK_BUDGET_PLANNER,
 * ASK_BUDGET_DESIGN_REVIEW). Any node not listed here (e.g. rca, if it ever
 * starts calling the LLM) falls back to ASK_BUDGET_DEFAULT.
 */
export const NODE_BUDGET_DEFAULTS = {
  planner: 60_000,
  answer: 80_000,
  revise: 80_000,
  designReview: 30_000,
  deepDive: 40_000,
  // Per agent-loop TURN (each turn resends the prefix + transcript): observed
  // ~11–20K prompt tokens, 11.3K on average, so 24K flags only the unusual turn.
  agent: 24_000,
  // The router's prompt is the full table index (~5K tokens, probe 14-Sep)
  // plus a short PREVIOUS ANSWER block; 12K flags only a runaway block.
  router: 12_000,
} as const;
export const ASK_BUDGET_DEFAULT = Number(process.env.ASK_BUDGET_DEFAULT) || 40_000;

function budgetEnvVar(node: string): string {
  // "designReview" -> ASK_BUDGET_DESIGN_REVIEW, "planner" -> ASK_BUDGET_PLANNER.
  return `ASK_BUDGET_${node.replace(/([A-Z])/g, "_$1").toUpperCase()}`;
}

export const ASK_NODE_INPUT_BUDGET: Record<keyof typeof NODE_BUDGET_DEFAULTS, number> = Object.fromEntries(
  (Object.keys(NODE_BUDGET_DEFAULTS) as (keyof typeof NODE_BUDGET_DEFAULTS)[]).map((node) => {
    const raw = Number(process.env[budgetEnvVar(node)]);
    return [node, Number.isFinite(raw) && raw > 0 ? raw : NODE_BUDGET_DEFAULTS[node]];
  }),
) as Record<keyof typeof NODE_BUDGET_DEFAULTS, number>;

/**
 * Trimming order for an over-budget prompt (blueprint C9) — OFF unless
 * ASK_BUDGET_TRIM=on. See context-trim.ts for the pure function this gates;
 * as of this change nothing calls it yet even when "on", so flipping this
 * flag today has no effect — it exists for the wiring that follows once the
 * ledger has enough real over-budget rows to justify it.
 */
export const ASK_BUDGET_TRIM = process.env.ASK_BUDGET_TRIM === "on";

/**
 * ASK_BOARD_INDEX=on (19-Nov-2026, board-index.ts): every turn carries the
 * BOARDS index (each board's description and tiles), the planner may name
 * boards to read in its plan, and the agent loop gains read_board. A read is
 * the board's current tile figures plus its open action items, given to the
 * answer as standing context. Off (the default until the eval says so) = no
 * index, no plan field, no tool: every prompt is byte-identical to before.
 */
export const ASK_BOARD_INDEX = process.env.ASK_BOARD_INDEX === "on";

/**
 * ASK_ANSWER_LAYOUT=on (founder, 20-Nov-2026): the answer is written as a
 * pyramid — line 1 is the verdict and what to do, then 2–4 "• " insight
 * lines, each a figure with its comparisons; the table below is the data.
 * A model table is also put label-column-first in code (answer-layout.ts).
 * Off = the prose rules as before.
 */
export const ASK_ANSWER_LAYOUT = process.env.ASK_ANSWER_LAYOUT === "on";

/**
 * ASK_SCORECARD=on (founder, 20-Nov-2026): a question about the business as a
 * whole gets the code-built scorecard (scorecard.ts): the latest day vs the
 * same weekday last week, month to date vs the same days last month, and the
 * target pace — and its table replaces the model's. Off = as before.
 */
export const ASK_SCORECARD = process.env.ASK_SCORECARD === "on";
