/**
 * Ask Munim — the router step (ASK_ROUTER=on; config.ts). Blueprint B3 as a
 * route: a small flash-lite call labels the question while loadContext runs,
 * and the label changes what happens only where it pays
 * (eval/ask-munim/checks/results/router-probe-2026-09-14.md §4 — routing is
 * not a cost lever by itself):
 *
 *   1. edit_previous — skip the planner. TWO keys: the label AND editGuard
 *      below, a code check that the previous answer's executed calls already
 *      cover everything the message names. Both pass → the previous answer's
 *      lastMetricCalls are re-executed (fresh data, no LLM) and the answer
 *      reshapes them. A miss (the answer says it needs data it does not have,
 *      or ungrounded figures survive the revision) re-enters planQuestion once.
 *   2. needs_new_data — when the FIRST plan is also rejected by the executor,
 *      straight to the agent loop (entry "router"), no replan. The label alone
 *      never sends a question to the agent.
 *   3. why / comparison — OR-ed into the causal / comparison decisions.
 *   4. board_edit / pulse — the workflow proposal / board handoff (graph.ts).
 *   5. pushback (ASK_AGENT_ON_PUSHBACK=on only) — with a previous answer, the
 *      agent loop re-checks it (graph.ts pushbackToAgent).
 *   6. ranking / trend — no routing; with every other type label, the agent's
 *      finish check reads it FIRST (finish-types.ts).
 *
 * The label is ONE field; question-type.ts reads it as a question type (the
 * seven: lookup, comparison, why, ranking, trend, board_edit, pulse) or a
 * routing intent (needs_new_data, edit_previous, pushback) — never both.
 *
 * Every failure of the router is the normal path (label "unknown").
 */
import { brandProxy, brandState } from "../../lib/brand-context.js";
import { ai, type ServiceTier } from "@workspace/integrations-gemini-ai";
import { logger } from "../../lib/logger.js";
import { requestTier } from "./request-tier.js";
import { ASK_AGENT_ON_PUSHBACK, ASK_ROLES, ASK_ROUTER_TIMEOUT_MS, ASK_SCORECARD, NODE_GEN_CONFIG, ROUTER_MODEL } from "./config.js";
import { applyDeclaredDimensionGuard, dropUnaskedFirstOrder, parseRolesReading, retrievalHints, rolesCandidates, rolesUserBlock, type RolesReading } from "./router-roles.js";
import { prepareRetrieval, prepareRetrievalOutcome } from "./knowledge-graph.js";
import { callInputs, defaultRouteReading, determinismOn, refs, routerSamplingConfig, withInputs } from "./ask-determinism.js";
import { checkNodeBudget } from "./node-budget.js";
import { usageFromResponse, withContextSizes, type LlmUsage } from "./llm-usage.js";
import { isTransient } from "./transient.js";
import type { MetricCall } from "./metric-tool.js";
import type { Intent, PlannerResult } from "./planner.js";
import { parseChartType, type VisualChartType } from "./visual-answer.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { COLUMN_VALUES } from "./semantic-layer/column-values-source.js";
import { VIRTUAL_DIMENSIONS } from "./semantic-layer/virtual-dimensions.js";
import { storeNameById } from "./stores.js";
import {
  routerLabels,
  routerPreviousBlock,
  routerSchema,
  routerSystemPrompt,
  routerUserTurn,
  type RouterLabel,
  type RouterPromptOptions,
} from "./router-prompt.js";

export type RouteLabel = RouterLabel | "unknown";

/** What the router decided. by "off" = the node ran but did not consult the model (a tile turn, the agent header). */
export interface RouteDecision {
  label: RouteLabel;
  reason: string;
  by: "llm" | "off";
  /** ASK_ROLES: the reading, the registered fit and the difficulty from the same call (router-roles.ts). */
  roles?: RolesReading;
  /**
   * Ask determinism (ask-determinism.ts): "retried" — the first call timed out
   * and the one retry answered; "default-route" — the model did not answer, and
   * the turn takes the stable default route (a code reading, roles on only).
   */
  fallback?: "retried" | "default-route";
  /** ASK_SCORECARD: the question is about the business as a whole ("business") or not ("specific"); absent when the router did not say. */
  scope?: "business" | "specific";
}

/**
 * The previous Munim answer in the thread — the same stored record
 * buildAnswerLines (ask-service.ts) reads, parsed defensively. Set by the
 * route only with ASK_ROUTER=on, and only when that answer is the thread's
 * last message (never for a reply-to-older-message turn).
 */
export interface PreviousAnswer {
  /** The user's question that answer replied to. */
  question?: string;
  lastMetricCalls: MetricCall[];
  intent?: string;
  answerType?: "prose" | "table" | "chart";
  chartType?: VisualChartType;
  chartSeries?: string[] | null;
  tableData?: Record<string, string | number>[] | null;
  chartData?: { label: string; value: number; values?: number[] }[] | null;
  /** Its prose, capped. */
  answer?: string;
  matchedRegistryId?: string | null;
  /** It carried an RCA investigation — an edit of it is never skipped (the skip plan has no investigation). */
  hadInvestigation?: boolean;
  /** Its board card was attachable — with a board_edit label, the turn goes to the agent's propose_card (graph.ts boardEditHandoff, spec §8). */
  boardCardAttachable?: boolean;
}

const MAX_PREV_ROWS = 60;

/**
 * The thread's previous ANSWERED Munim turn and the question it answered —
 * skipping questions that got no reply after it (a failed or cancelled turn
 * persists the user's question and no answer). Live dev test 15-Sep: "Add this
 * to my board." failed with a 503, so the thread's last message was that
 * unanswered question, the route required the answer to be the LAST message,
 * and the next turn's "That's not what I asked…" had no previous answer — the
 * pushback handoff silently declined. A Munim message without an answer
 * object (a skill-save reply) stops the search, as before.
 */
export function previousAnsweredTurn<M extends { role: string; text: string; answer?: unknown }>(
  prior: readonly M[],
): { answer: unknown; question?: string } | undefined {
  for (let i = prior.length - 1; i >= 0; i--) {
    const m = prior[i]!;
    if (m.role === "user") continue;
    if (m.role !== "munim" || !m.answer) return undefined;
    const question = [...prior.slice(0, i)].reverse().find((x) => x.role === "user")?.text;
    return { answer: m.answer, ...(question ? { question } : {}) };
  }
  return undefined;
}

export function previousAnswerFrom(stored: unknown, question?: string): PreviousAnswer | undefined {
  if (!stored || typeof stored !== "object") return undefined;
  const a = stored as Record<string, unknown>;
  const calls = Array.isArray(a["lastMetricCalls"])
    ? (a["lastMetricCalls"] as unknown[]).filter(
        (c): c is MetricCall => !!c && typeof c === "object" && typeof (c as { table?: unknown }).table === "string",
      )
    : [];
  if (!calls.length) return undefined;
  const rows = Array.isArray(a["tableData"])
    ? (a["tableData"] as unknown[]).filter((r): r is Record<string, string | number> => !!r && typeof r === "object" && !Array.isArray(r)).slice(0, MAX_PREV_ROWS)
    : [];
  const points = Array.isArray(a["chartData"])
    ? (a["chartData"] as unknown[])
        .filter(
          (p): p is { label: string; value: number; values?: number[] } =>
            !!p && typeof (p as { label?: unknown }).label === "string" && typeof (p as { value?: unknown }).value === "number",
        )
        .slice(0, MAX_PREV_ROWS)
    : [];
  const answerType = a["answerType"];
  const chartType = parseChartType(a["chartType"]);
  const chartSeries = Array.isArray(a["chartSeries"]) ? (a["chartSeries"] as unknown[]).filter((s): s is string => typeof s === "string") : null;
  return {
    ...(question ? { question } : {}),
    lastMetricCalls: calls,
    ...(typeof a["intent"] === "string" ? { intent: a["intent"] } : {}),
    ...(answerType === "prose" || answerType === "table" || answerType === "chart" ? { answerType } : {}),
    ...(chartType ? { chartType } : {}),
    ...(chartSeries?.length ? { chartSeries } : {}),
    tableData: rows.length ? rows : null,
    chartData: points.length ? points : null,
    ...(typeof a["answer"] === "string" ? { answer: a["answer"].slice(0, 2000) } : {}),
    ...(typeof a["matchedRegistryId"] === "string" ? { matchedRegistryId: a["matchedRegistryId"] } : {}),
    hadInvestigation: Boolean(a["investigation"]),
    ...((a["boardCard"] as { attachable?: unknown } | undefined)?.attachable === true ? { boardCardAttachable: true } : {}),
  };
}

// ── The router call ──────────────────────────────────────────────────────────

/** A hung router must not hold the join: past this, the run takes the normal path (config.ts ASK_ROUTER_TIMEOUT_MS, 12 s). */
const ROUTER_TIMEOUT_MS = ASK_ROUTER_TIMEOUT_MS;

const systemPromptMemo = brandProxy(() => new Map<string, string>(), new Map<string, string>()); // per brand (multi-brand)
/** The system prompt is static (the full table index) — built once per process, per label set. */
function systemPrompt(opts: RouterPromptOptions): string {
  const key = `${opts.pushback ? "pushback" : "v2"}${opts.roles ? "+roles" : ""}${opts.scope ? "+scope" : ""}`;
  let p = systemPromptMemo.get(key);
  if (p === undefined) {
    p = routerSystemPrompt(undefined, opts);
    systemPromptMemo.set(key, p);
  }
  return p;
}

type GenResponse = Awaited<ReturnType<typeof ai.models.generateContent>>;

/**
 * The call, with the same transient budget the gate calls use (3 attempts,
 * 400 ms · 2^n) and the probe's fallback: a model that rejects the thinking
 * setting (INVALID_ARGUMENT) is asked once more without it.
 */
async function callRouterModel(system: string, user: string, schema: ReturnType<typeof routerSchema>, roles = false): Promise<GenResponse> {
  const { thinkingConfig, ...base } = NODE_GEN_CONFIG.router;
  // ASK_ROLES: the reply carries the reading and the fit too — room for them.
  const sized = roles ? { ...base, maxOutputTokens: 2048 } : base;
  // A request running on Flex (the visitor demo's guest questions,
  // request-tier.ts) pins STANDARD here too, for the reason config.ts gives
  // for GEMINI_SERVICE_TIER=flex: the router's short timeout is its design.
  const rest = requestTier() === "flex" && !("serviceTier" in sized) ? { ...sized, serviceTier: "standard" as ServiceTier } : sized;
  const send = (withThinking: boolean) =>
    ai.models.generateContent({
      model: ROUTER_MODEL,
      contents: [{ role: "user", parts: [{ text: user }] }],
      config: {
        systemInstruction: system,
        responseMimeType: "application/json",
        responseSchema: schema,
        ...rest,
        // Ask determinism: temperature 0 and a fixed seed — the same prompt reads the same way (ask-determinism.ts).
        ...routerSamplingConfig(),
        ...(withThinking ? { thinkingConfig } : {}),
      },
    });
  let withThinking = true;
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await send(withThinking);
    } catch (err) {
      last = err;
      const msg = String((err as { message?: unknown })?.message ?? err);
      if (withThinking && /INVALID_ARGUMENT|thinking/i.test(msg)) {
        withThinking = false;
        continue;
      }
      if (!isTransient(err) || attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  throw last;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`router timed out after ${ms} ms`)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/**
 * Label one question. Never throws: any failure (network, timeout, a reply
 * that does not parse, a label outside the set) is label "unknown" — the
 * normal path. The usage row is written under node "router". `opts.pushback`
 * (default: ASK_AGENT_ON_PUSHBACK) offers the eighth label; off, a "pushback"
 * reply is outside the set and reads as "unknown".
 */
export async function classifyRoute(
  question: string,
  previous?: PreviousAnswer,
  opts: RouterPromptOptions = { pushback: ASK_AGENT_ON_PUSHBACK, roles: ASK_ROLES, scope: ASK_SCORECARD },
  attachments?: { name: string; mimeType: string }[],
): Promise<{ decision: RouteDecision; usage?: LlmUsage }> {
  const system = systemPrompt(opts);
  // ASK_ROLES: the candidates are found by CODE (knowledge-graph search) and
  // judged by the model in the same call — no extra LLM call. Hybrid search
  // embeds the question first (once, bounded; full text when it cannot).
  // The outcome is recorded: "timeout" means the candidates came from keyword search only.
  const embedding = opts.roles ? await prepareRetrievalOutcome(question) : undefined;
  const candidates = opts.roles ? rolesCandidates(question) : [];
  const rolesBlock = opts.roles ? rolesUserBlock(candidates, previous?.lastMetricCalls) : undefined;
  const user = routerUserTurn(question, previous, attachments, rolesBlock);
  const promptChars = system.length + user.length;
  const budget = checkNodeBudget("router", promptChars, question);
  const inputsFor = (attempt: number, note?: string) =>
    callInputs(system, user, {
      ...(opts.roles ? { candidates: refs(candidates) } : {}),
      ...(embedding ? { embedding } : {}),
      ...(attempt > 1 ? { attempt } : {}),
      ...(note ? { note } : {}),
    });
  const schema = routerSchema(opts);
  const call = () => withTimeout(callRouterModel(system, user, schema, opts.roles === true), ROUTER_TIMEOUT_MS);
  let response: GenResponse;
  let fallback: RouteDecision["fallback"];
  try {
    try {
      response = await call();
    } catch (err) {
      // Ask determinism: a timeout is retried ONCE (temperature 0, the same prompt) before any fallback.
      if (!determinismOn() || !isRouterTimeout(err)) throw err;
      logger.warn({ question }, "ask-router: router timed out — retrying once");
      response = await call();
      fallback = "retried";
    }
  } catch (err) {
    const msg = String((err as { message?: unknown })?.message ?? err);
    logger.warn({ err, question }, "ask-router: router call failed — the normal path");
    // Ask determinism: with roles on, "unknown" with no reading would hand the
    // planner the full legacy index (99k chars) — a different input on a slow
    // day. The stable default route keeps the roles prompt instead: the code
    // candidates in order, fit near, no driver (ask-determinism.ts).
    if (determinismOn() && opts.roles) {
      const reason = `router did not answer (${clip(msg, 100)}) — the stable default route`;
      return { decision: { label: "unknown", reason, by: "llm", roles: defaultRouteReading(candidates), fallback: "default-route" } };
    }
    return { decision: { label: "unknown", reason: `router failed: ${clip(msg, 120)}`, by: "llm" } };
  }
  const usage = withInputs(
    withContextSizes(usageFromResponse("router", ROUTER_MODEL, response), {
      contextSizes: { system: system.length, previous: routerPreviousBlock(previous).length, question: question.length, ...(rolesBlock ? { candidates: rolesBlock.length } : {}) },
      promptChars,
      estInputTokens: budget.estInputTokens,
      overBudget: budget.overBudget,
    }),
    inputsFor(fallback === "retried" ? 2 : 1, fallback === "retried" ? "the first call timed out; this is the one retry" : undefined),
  );
  let parsed: { label?: unknown; why?: unknown } & Record<string, unknown> = {};
  try {
    parsed = JSON.parse(response.text ?? "{}") as { label?: unknown; why?: unknown } & Record<string, unknown>;
  } catch {
    // unreadable → unknown, below
  }
  const known = (routerLabels(opts) as readonly string[]).includes(parsed.label as string);
  const why = typeof parsed.why === "string" ? parsed.why.trim().slice(0, 160) : "";
  // ASK_ROLES: validated in code (router-roles.ts); absent = plan as before.
  const parsedRoles = opts.roles ? parseRolesReading(parsed, { previousCalls: previous?.lastMetricCalls }) : undefined;
  // fix5: a registered metric over a dimension its table declares is an exact fit, whatever the model judged (router-roles.ts).
  const roles = parsedRoles ? applyDeclaredDimensionGuard(dropUnaskedFirstOrder(parsedRoles, question), question) : undefined;
  // The later roles search with the router's rewrite: embed it now, once.
  if (roles?.searchTerms) await prepareRetrieval(question, retrievalHints(roles));
  const scope = opts.scope && (parsed["scope"] === "business" || parsed["scope"] === "specific") ? (parsed["scope"] as "business" | "specific") : undefined;
  const decision: RouteDecision = known
    ? { label: parsed.label as RouterLabel, reason: why || String(parsed.label), by: "llm", ...(roles ? { roles } : {}), ...(fallback ? { fallback } : {}), ...(scope ? { scope } : {}) }
    : { label: "unknown", reason: `router reply unreadable${why ? `: ${why}` : ""}`, by: "llm", ...(fallback ? { fallback } : {}) };
  return { decision, ...(usage ? { usage } : {}) };
}

/** The router's own timeout (withTimeout above), not an upstream error. */
function isRouterTimeout(err: unknown): boolean {
  return /router timed out after/.test(String((err as { message?: unknown })?.message ?? err));
}

// ── The code guard (key 2 of the edit short-circuit) ─────────────────────────

/** "Home Décor" → "home decor". */
function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Crude singular, applied to BOTH sides so "stores"/"store", "categories"/"category" meet. */
function singular(t: string): string {
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 3 && t.endsWith("s") && !/(ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}

function tokensOf(s: string): string[] {
  return norm(s).split(" ").filter(Boolean).map(singular);
}

function phraseOf(s: string): string {
  return tokensOf(s).join(" ");
}

/**
 * Words that describe HOW something is shown, never WHAT is computed — a
 * semantic-layer term that is also one of these ("drop" is a table, "turns"
 * a metric, "share" half a dozen metric names) is not treated as a hit.
 */
const PRESENTATIONAL = new Set(
  (
    "chart bar line pie graph table column col row sort sorted order rank ranking top bottom first second third " +
    "round rounded lakh crore thousand percent percentage pct share total sum average avg mean explain headline " +
    "short shorter drop remove hide delete show only just biggest largest smallest highest lowest most least " +
    "ascending descending format label title value number figure name change difference different new same " +
    "instead turn into view result entry other"
  )
    .split(" ")
    .map(singular),
);

/**
 * Plain English that happens to sit inside a metric or value name ("Sessions
 * THAT Reached Checkout", "Stock-OUT Rate") — never a hit on its own, or
 * "explain that" would fail the guard.
 */
const COMMON_WORDS = new Set(
  (
    "a an the and or of for by on in at to from as per vs with without into onto over under up down out off that this " +
    "these those it its is are was were be been being not no yes all any each every what which who how why when where " +
    "than then so far now more less most least very just also too here there their them they we you i me my our us can " +
    "could would should will do does did done has have had get got make made put show see let"
  )
    .split(" ")
    .map(singular),
);

/** Words inside metric names that name no measure on their own ("net", "per", "rate"…). */
const GENERIC_METRIC_WORDS = new Set(
  (
    "net gross total avg average per of the by rate pct percent percentage value inr count number sku store " +
    "network daily day week weekly month estimated est actual vs and a an in on to from with s ms x pp index " +
    "level current today so far now right up all term terms stage impact share last since only new group table " +
    "top first based"
  )
    .split(" ")
    .map(singular),
);

/** Words inside dimension column names that name no dimension on their own. */
const GENERIC_DIM_WORDS = new Set(
  "id name code type level is grain key attempt number had ending current sent shown clicked changed at tag status action source link munim value window"
    .split(" ")
    .map(singular),
);

/** The COLUMN_VALUES columns whose values are entities a user names (stores, categories, SKUs, occasions…). */
const VALUE_COLUMNS = new Set([
  "store_name", "store_id", "home_store_id", "counterparty_store_id", "locality", "category", "category_id",
  "subcategory", "character_ip", "drop_name", "occasion_name", "occasion_code", "occasion_tag", "holiday_name",
  "zone", "catchment", "store_format", "store_type", "vendor_name", "campaign_name", "channel", "sales_channel",
  "acquisition_channel", "sku_name", "seg", "loyalty_tier", "payment_method", "payment_gateway", "device_type",
  "utm_source", "os", "browser", "reason_code", "disposition", "event_type", "offer_type",
]);

/** Filler words inside store names/localities that name no store on their own. */
const STORE_FILLERS = new Set(
  "nagar city layout road store online main phase block stage sector town cross feet palace new 100 2nd 4th 5th 7th 11th"
    .split(" ")
    .map(singular),
);

const vocabMemo_st = brandState(() => ({ v: undefined as Map<string, string> | undefined })); // per brand (multi-brand)

/**
 * phrase → what it is ("metric", "dimension", "store", "category", …): every
 * metric name and display name, every dimension column, and the entity
 * values the layer lists (column-values.generated.ts). Built once.
 */
function vocab(): Map<string, string> {
  const hit_vocabMemo = vocabMemo_st().v;
  if (hit_vocabMemo) return hit_vocabMemo;
  const v = new Map<string, string>();
  const put = (phrase: string, kind: string) => {
    if (!phrase || /^\d+$/.test(phrase)) return;
    if (!phrase.includes(" ") && (PRESENTATIONAL.has(phrase) || COMMON_WORDS.has(phrase) || phrase.length < 2)) return;
    if (!v.has(phrase)) v.set(phrase, kind);
  };
  // Dimensions and values first, metrics last: a word that is both ("category"
  // in category_sales, "date" in Month-to-Date Sales) reads as the dimension
  // in the guard's reason. The verdict is the same either way.
  // The DECLARED dimensions (what a call can group or filter by), not every
  // string column — business_targets' "unit" column is not a dimension a
  // user asks for, and would mislabel "units" (a metric) in the reason.
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    for (const d of t.dimensions) for (const w of tokensOf(d.replace(/_/g, " "))) if (!GENERIC_DIM_WORDS.has(w)) put(w, "dimension");
  }
  for (const d of VIRTUAL_DIMENSIONS) for (const w of tokensOf(d.name.replace(/_/g, " "))) if (!GENERIC_DIM_WORDS.has(w)) put(w, "dimension");
  for (const [key, values] of Object.entries(COLUMN_VALUES)) {
    const col = key.split(".").pop() ?? "";
    if (!VALUE_COLUMNS.has(col)) continue;
    const kind = col.includes("store") || col === "locality" ? "store" : col.startsWith("sku") ? "SKU" : col.startsWith("categor") || col === "subcategory" ? "category" : "dimension value";
    for (const val of values) {
      const ph = phraseOf(val);
      put(ph, kind);
      // "HSR", "Koramangala" — a store is named by its distinctive word.
      if (col === "store_name" || col === "locality") {
        for (const w of ph.split(" ")) if (w.length >= 3 && !STORE_FILLERS.has(w)) put(w, "store");
      }
    }
  }
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    for (const m of t.metrics) {
      for (const w of [...tokensOf(m.name.replace(/_/g, " ")), ...tokensOf(m.displayName)]) {
        if (!GENERIC_METRIC_WORDS.has(w)) put(w, "metric");
      }
      const display = phraseOf(m.displayName.replace(/\(.*?\)/g, " "));
      if (display.includes(" ")) put(display, "metric");
    }
  }
  return (vocabMemo_st().v = v);
}

interface Allowed {
  tokens: Set<string>;
  phrases: Set<string>;
}

/** Everything the previous answer already covers: its calls (tables, metrics, dimensions, filter values) and what it showed (column headers, row labels, chart labels). */
function allowedFrom(prev: PreviousAnswer): Allowed {
  const tokens = new Set<string>();
  const phrases = new Set<string>();
  const add = (s: unknown) => {
    if (typeof s !== "string" && typeof s !== "number") return;
    const p = phraseOf(String(s).replace(/_/g, " "));
    if (!p) return;
    phrases.add(p);
    for (const t of p.split(" ")) tokens.add(t);
  };
  for (const c of prev.lastMetricCalls) {
    add(c.table);
    if (c.metric) {
      add(c.metric);
      const def = SEMANTIC_LAYER.tables[c.table]?.metrics.find((m) => m.name === c.metric);
      if (def) add(def.displayName);
    }
    for (const d of c.dimension ?? []) add(d);
    for (const f of (c.filters ?? []) as { column?: unknown; value?: unknown }[]) {
      add(f.column);
      for (const v of Array.isArray(f.value) ? f.value : [f.value]) {
        add(v);
        if (typeof v === "string") add(storeNameById.get(v));
      }
    }
  }
  for (const row of prev.tableData ?? []) {
    for (const [k, v] of Object.entries(row)) {
      add(k);
      if (typeof v === "string") add(v);
    }
  }
  for (const p of prev.chartData ?? []) add(p.label);
  return { tokens, phrases };
}

function covered(phrase: string, allowed: Allowed): boolean {
  return allowed.phrases.has(phrase) || phrase.split(" ").every((t) => allowed.tokens.has(t));
}

const MONTHS = "january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec";
const PERIOD = "days?|weeks?|weekends?|months?|years?|yrs?|quarters?|fortnights?|periods?|seasons?";

/**
 * The date-window grammar a message may not introduce (docs/features/ask.md
 * "Metric-call date windows"): named days, relative and prior windows, N-period
 * windows, to-date windows, grains, weekdays, months, explicit dates, occasions.
 * Checked on the lowercased message.
 */
const WINDOW_PATTERNS: [RegExp, string][] = [
  [/\b(yesterday|today|tonight|tomorrow)\b/, "a named day"],
  [new RegExp(`\\b(this|last|next|previous|prior|preceding|past|same|coming|current)\\s+(\\d+\\s+)?(${PERIOD}|financial year|fy)\\b`), "a relative window"],
  [new RegExp(`\\b(${PERIOD})\\s+(before|after|earlier|prior|ago)\\b`), "a prior window"],
  [/\b\d+\s*(days?|d|weeks?|wks?|months?|mos?|years?|yrs?|quarters?|hours?|hrs?)\b/, "an N-period window"],
  [/\b(daily|weekly|monthly|quarterly|yearly|annual|annually|hourly|fortnightly)\b/, "a grain"],
  [/\b(mtd|ytd|qtd|wtd|lfl|yoy|wow|mom|lw|lm|ly)\b/, "a to-date or period-over-period window"],
  [/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/, "a weekday"],
  [new RegExp(`\\b(${MONTHS})\\b`), "a month"],
  [/\bmay\s+\d|\b\d+(st|nd|rd|th)?\s+may\b|\b(in|of|since|until|during)\s+may\b/, "a month"],
  [/\b(19|20)\d{2}\b|\b\d{4}-\d{2}(-\d{2})?\b|\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/, "a date"],
  [/\b(since|until|till|thru|onwards?|so far|to date)\b/, "a date range"],
  [/\b(morning|afternoon|evening|night|noon|midday|hours?)\b/, "a time of day"],
  [/\b(diwali|deepavali|rakhi|raksha bandhan|christmas|xmas|new year|ugadi|sankranti|ganesh|dussehra|navami|onam|eid|holi|valentine'?s?|festive|festival|holiday|payday)\b/, "an occasion window"],
];

/** A period noun on its own ("the week before", "weeks") — unless the previous answer itself used it (a "days of cover" metric). */
const PERIOD_WORD = new RegExp(`\\b(${PERIOD})\\b`);

/** Idioms that widen the scope whatever they name. */
const SCOPE_PATTERNS: [RegExp, string][] = [
  [/\b(compare|compared|comparing|comparison|versus|vs\.?|against|relative to)\b/, "a comparison"],
  [/\b(what|how) about\b/, "a new scope (\"what about\")"],
  [/\b(and|same|also|now|then)\s+(for|at|in)\b|^\s*for\s+\w/, "a new scope (\"and for\")"],
  [/\b(add|adding|include|including|plus|as well|also|additionally|extra)\b/, "an added measure or scope"],
  [/\bbreak(ing)?\s*(it|this|that|them)?\s*(down|up|out)\b|\bbreakdown\b|\bsplit\b|\bdrill|\bgroup(ed)?\s+by\b/, "a new breakdown"],
];

/** A long message is rarely only a reformat. */
const MAX_EDIT_CHARS = 160;
const MAX_EDIT_WORDS = 24;

export interface GuardContext {
  tilePlan?: { metricCalls: MetricCall[] };
  engine?: "graph" | "agent";
  attachments?: unknown[];
  referenceBlock?: string;
  cardNumbers?: { isSubject: boolean };
}

export interface GuardVerdict {
  pass: boolean;
  /** Why it failed, or what it checked when it passed — logged on the trace and AskResult.route.guard. */
  reason: string;
}

/**
 * Key 2 of the edit short-circuit: may this turn skip the planner and
 * re-execute the previous answer's calls? CONSERVATIVE — anything the
 * previous answer's calls do not already cover fails, and so does anything
 * this check cannot read with confidence. Rules, in order:
 *   1. there is a previous answer with executed calls (lastMetricCalls);
 *   2. not a tile turn (tilePlan: the dock's proposal path owns it), not the
 *      agent header, no attachment, no named reference tile, not a card-
 *      scoped ask whose card is the subject, and the previous answer was not
 *      an RCA investigation (the skip plan carries none);
 *   3. short (≤ 160 characters, ≤ 24 words);
 *   4. no date-window word (WINDOW_PATTERNS; a bare period noun only when the
 *      previous answer used it);
 *   5. no scope-widening idiom (compare, "what about", "and for", add/also/
 *      as well, break down);
 *   6. every semantic-layer term in it — metric name or display name,
 *      dimension, store / category / SKU / occasion / channel value — is
 *      already covered by the previous answer's calls or what it showed.
 */
export function editGuard(message: string, previous: PreviousAnswer | undefined, ctx: GuardContext = {}): GuardVerdict {
  if (!previous?.lastMetricCalls.length) return { pass: false, reason: "no previous answer with executed metric calls" };
  if (ctx.tilePlan?.metricCalls.length) return { pass: false, reason: "a tile turn — the tile's stored plan and the dock's proposal path own it" };
  if (ctx.engine === "agent") return { pass: false, reason: "the request asked for the agent engine" };
  if (ctx.attachments?.length) return { pass: false, reason: "the message carries an attachment" };
  if (ctx.referenceBlock) return { pass: false, reason: "the message names a reference tile" };
  if (ctx.cardNumbers?.isSubject) return { pass: false, reason: "a card-scoped ask — the card, not the previous answer, is the subject" };
  if (previous.intent === "rca" || previous.hadInvestigation) return { pass: false, reason: "the previous answer was an RCA investigation" };
  const words = message.trim().split(/\s+/).filter(Boolean);
  if (message.length > MAX_EDIT_CHARS || words.length > MAX_EDIT_WORDS) return { pass: false, reason: "too long to be only a reformat" };

  const lower = message.toLowerCase();
  const allowed = allowedFrom(previous);
  for (const [re, what] of WINDOW_PATTERNS) {
    const m = re.exec(lower);
    if (m) return { pass: false, reason: `new window: ${what} ("${m[0].trim()}")` };
  }
  const period = PERIOD_WORD.exec(lower);
  if (period && !allowed.tokens.has(singular(period[1]!))) return { pass: false, reason: `new window: a period ("${period[0]}")` };
  for (const [re, what] of SCOPE_PATTERNS) {
    const m = re.exec(lower);
    if (m) return { pass: false, reason: `${what} ("${m[0].trim()}")` };
  }

  const toks = tokensOf(message);
  const terms = vocab();
  for (let n = Math.min(5, toks.length); n >= 1; n--) {
    for (let i = 0; i + n <= toks.length; i++) {
      const ph = toks.slice(i, i + n).join(" ");
      const kind = terms.get(ph);
      if (kind && !covered(ph, allowed)) return { pass: false, reason: `new ${kind}: "${ph}" is not in the previous answer` };
    }
  }
  // The live store list (the data service's, loaded by loadContext) — in case
  // it names a store the generated values file has not caught up with.
  const joined = ` ${toks.join(" ")} `;
  for (const [id, name] of storeNameById) {
    for (const cand of [id, name]) {
      const ph = phraseOf(cand);
      if (ph && joined.includes(` ${ph} `) && !covered(ph, allowed)) return { pass: false, reason: `new store: "${ph}" is not in the previous answer` };
    }
  }
  return { pass: true, reason: `every term is covered by the previous answer's ${previous.lastMetricCalls.length} call${previous.lastMetricCalls.length === 1 ? "" : "s"}` };
}

// ── The skip route's plan and answer context ─────────────────────────────────

const INTENTS: Intent[] = ["question", "rca", "board", "pulse", "table"];

/**
 * The plan a skipped turn executes: the previous answer's own calls, its
 * tables, and its intent carried through (so a board/pulse card still gets
 * design review when it is attachable). No contract — there is no new
 * question to write one for, exactly as for a tile edit.
 */
export function planFromPrevious(prev: PreviousAnswer): PlannerResult {
  const calls = prev.lastMetricCalls;
  return {
    intent: INTENTS.includes(prev.intent as Intent) ? (prev.intent as Intent) : "question",
    tables: [...new Set(calls.map((c) => c.table))],
    metrics: calls.filter((c): c is MetricCall & { metric: string } => typeof c.metric === "string").map((c) => ({ table: c.table, metricName: c.metric })),
    metricCalls: calls,
    invalidRefs: [],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: prev.matchedRegistryId ?? null,
    matchReason: `edit of the previous answer: re-executing its ${calls.length} metric call${calls.length === 1 ? "" : "s"}`,
    contract: [],
  };
}

/**
 * What the answer model is told on a skipped turn (folded into contextBlock):
 * the edit instruction, and the previous answer's own table and chart — "sort
 * by X" and "as a chart" reshape what was shown. Every figure still comes from
 * this turn's re-executed calls; the validator grounds against those.
 */
export function editAnswerBlock(question: string, prev: PreviousAnswer): string {
  const rows = (prev.tableData ?? []).slice(0, 40);
  const points = (prev.chartData ?? []).slice(0, 40);
  return [
    `EDIT OF THE PREVIOUS ANSWER. This message changes only how the previous answer is shown or explained: "${question}". ` +
      `The previous answer's own metric calls were re-executed on fresh data — the GATHERED REAL DATA block is this turn's ` +
      `source for every figure. Apply the instruction to that answer and keep its scope (metric, entities, window).\n` +
      `If the gathered data CANNOT answer the instruction — it needs a metric, a dimension, an entity or a date window the ` +
      `previous answer did not compute ("the week before as well", growth against a period that was not fetched, a share of ` +
      `a total the data does not hold) — do not estimate: set the top-level JSON key "needsNewData" to ` +
      `{"reason": "<what is missing, one line>"} and keep "answer" to one sentence. Otherwise set "needsNewData": null.`,
    prev.question ? `It answered: "${prev.question}"` : "",
    prev.answer ? `Its prose: ${prev.answer.slice(0, 600)}` : "",
    rows.length ? `Its table as shown then (reshape it; take every figure from GATHERED): ${JSON.stringify(rows)}` : "",
    points.length ? `Its ${prev.chartType ?? ""} chart as shown then: ${JSON.stringify(points)}`.replace("  ", " ") : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// ── The escape hatch: a wrong skip still reaches the planner (once) ──────────

/** Who overturned a skipped turn: the answer's own self-report, or the validator's net. */
export type SkipOverturn = "answer" | "validator";

/**
 * The validator findings that mean the DATA is missing, not that the wording
 * is wrong (answer-validator.ts): a figure that traces to nothing gathered,
 * a per-store attribution no call computed, a contract item "covered" by
 * evidence that is not in this turn's results. On a skipped turn these send
 * the run to the planner instead of an answer rewrite.
 */
export const DATA_MISSING_FINDING = /which does not trace to any gathered|attribution is not computed|\[contract:evidence\]/;

/** The findings DATA_MISSING_FINDING classifies as missing data — shared by the skip's escape hatch and the agent loop's re-entry (graph.ts, ASK_AGENT_VERIFY). */
export function dataMissingFindings(findings: string[]): string[] {
  return findings.filter((f) => DATA_MISSING_FINDING.test(f));
}

/**
 * The findings that mean the answer still lacks evidence for something the
 * question asked for (graph.ts gapsHandoff, ASK_AGENT_ON_GAPS): the
 * data-missing classes above, plus a contract item the answer marked
 * not_available and never told the reader about ([contract:unacknowledged]).
 */
export const GAP_FINDING = /which does not trace to any gathered|attribution is not computed|\[contract:evidence\]|\[contract:unacknowledged\]/;

export function gapFindings(findings: string[]): string[] {
  return findings.filter((f) => GAP_FINDING.test(f));
}

/**
 * An untraceable figure in a table cell or chart point (answer-validator's
 * "tableData row 3 \"Sales\"", "card 2 tableData row 1 …", "chartData …"
 * labels). validate's pass 2 has already cleared these (pipeline-steps
 * stripResidualFabrications), so they are not a requested item the answer
 * still lacks.
 */
const CELL_FINDING = /^(?:card \d+ )?(?:tableData row \d+ |chartData )/;

/**
 * The gap findings worth a whole agent re-run (graph.ts gapsHandoff): every
 * gap except stripped cells. 24-Nov-2026 prod: six rounded cells in a
 * 327-row product table sent "top products last month" through the agent —
 * 4 more model calls, ~55 s and most of a 19¢ turn — and the agent's answer
 * had the same cells cleared anyway.
 */
export function handoffGapFindings(findings: string[]): string[] {
  return gapFindings(findings).filter((f) => !CELL_FINDING.test(f));
}

export function validatorOverturnReason(findings: string[]): string | null {
  const hits = dataMissingFindings(findings);
  if (!hits.length) return null;
  return `${hits.length} finding${hits.length === 1 ? "" : "s"} with no source in the reused data — ${clip(hits[0]!, 160)}`;
}

/**
 * The answer's own verdict on a skipped turn: the `needsNewData` key the
 * edit block asks for (editAnswerBlock), or — when the model skipped the key
 * but wrote the same thing in prose — the NEEDS_DATA phrases below.
 */
export function answerOverturnReason(needsNewData: { reason: string } | null | undefined, answer: string): string | null {
  if (needsNewData) return needsNewData.reason ? `the answer asked for new data: ${clip(needsNewData.reason, 200)}` : "the answer asked for new data";
  if (answerNeedsData(answer)) return "the answer says the reused data cannot answer this";
  return null;
}

/** Parse the answer JSON's `needsNewData` key: {reason} → set; null / absent / malformed → undefined. */
export function parseNeedsNewData(raw: unknown): { reason: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const reason = (raw as { reason?: unknown }).reason;
  return { reason: typeof reason === "string" ? reason.trim() : "" };
}

/** The answer saying it lacks the data the edit needs. */
const NEEDS_DATA: RegExp[] = [
  /\b(?:do(?:es)?n['’]?t|do(?:es)? not|did(?:n['’]?t| not)) (?:have|include|contain|cover)\b[^.]{0,40}\b(?:data|figures?|numbers?|information|breakdown|column|metric|results?|values?)\b/i,
  /\b(?:data|figures?|numbers?|information|breakdown|metric|results?)\b[^.]{0,40}\b(?:(?:is|are|was|were)n['’]?t|(?:is|are|was|were) not) (?:available|included|gathered|computed|part of)\b/i,
  /\b(?:would|will|i['’]?d|we['’]?d) (?:need|have) to (?:run|pull|fetch|compute|query|look up|re-?run|calculate)\b/i,
  /\bnot (?:available|included|gathered|computed) in (?:the|this|these) (?:data|results?|gathered|table|answer)\b/i,
];

export function answerNeedsData(answer: string): boolean {
  return NEEDS_DATA.some((re) => re.test(answer));
}
