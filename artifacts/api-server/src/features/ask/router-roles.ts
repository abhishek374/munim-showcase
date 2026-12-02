/**
 * Ask v2 (workstream C, .agents/specs/munim-ask-v2-plan.md §2b) — the ROUTER
 * carries the resolver. With ASK_ROLES on, the router's ONE call (it already
 * classifies the work type) also returns:
 *   - the READING of the question: window (and whether the question named
 *     it), grain, measure, driver type (level / change) and driver measure;
 *   - the FIT of the registered metrics: exact / near / none, judged against
 *     candidates found by CODE search over the knowledge graph
 *     (knowledge-graph.ts metricCandidates) and passed in the user turn;
 *   - the DIFFICULTY (standard / hard) → the model each role uses, read from
 *     config (composerModelFor / plannerModelForDifficulty), Flash by default;
 *   - an EDIT of the previous answer's custom formula, when the message only
 *     changes its window, a filter or its row count (spec-edit.ts).
 * No extra LLM call: an ordinary question costs router + planner + answer, as
 * before. Code validates everything the model returns: a candidate that is
 * not a registered, computable metric is dropped; "exact" with no valid
 * candidate becomes "none"; an edit with no previous custom formula is dropped.
 *
 * ASK_ROLES off → none of this is in the router prompt or schema (byte-identical).
 */
import { SEMANTIC_LAYER, isComputable } from "./semantic-layer/schema.js";
import type { MetricCall, MetricDateRange } from "./metric-tool.js";
import { adaptiveCandidateCount, metricCandidates, type MetricCandidate, type RetrievalHints } from "./knowledge-graph.js";
import { BUSINESS_FUNCTIONS, FUNCTION_LABELS, parseFunctions, type BusinessFunction } from "./business-functions.js";
import { previousComposedCall, isEmptyEdit, type SpecEdit } from "./spec-edit.js";
import { ASK_COMPOSER_MODEL, ASK_COMPOSER_MODEL_HARD, PLANNER_MODEL, PLANNER_MODEL_TOUGH } from "./config.js";
import { FOLLOW_UP_KINDS, type FollowUpKind } from "./follow-up.js";
import { asksFirstOrder } from "./derived-lineage.js";

export type Fit = "exact" | "near" | "none";
export type Difficulty = "standard" | "hard";
export type DriverType = "level" | "change" | "none";
export type DriverMeasure = "contribution" | "share" | "delta" | "share_of_change" | "delta_share_pp" | "growth";

/** What the router's call adds with ASK_ROLES on. */
export interface RolesReading {
  fit: Fit;
  /** Registered, computable metrics the router judged (best first, ≤ 3). */
  candidates: { table: string; metric: string }[];
  /** How the nearest registered metric differs from what is asked (near / none). */
  differs?: string;
  /** The window in words ("September vs August 2026", "all history"). */
  window: string;
  /** False when the question named no window and the reading applied the default. */
  windowStated: boolean;
  /** One row per … (customer, order, product, category, discount code, day). */
  grain: string;
  /** The measure in one line, with its base for a rate. */
  measure: string;
  /**
   * B8 (7-Oct-2026, J9): the two sides the question compares, as it names
   * them ("Socks-only orders vs orders with Socks and DIY kit"); absent when
   * it compares nothing. The planner and composer keep it; finalize states
   * the comparison a metric made beside it (reading-lines.ts).
   */
  comparison?: string;
  /**
   * B8 (J18): the question asks what to do (an action, a recommendation, a
   * next step). The close then comes from the executed record when it
   * supports one (close-context.ts), and is required, not optional.
   */
  asksAction?: boolean;
  driver: DriverType;
  driverMeasure?: DriverMeasure;
  difficulty: Difficulty;
  /**
   * The conventions the answer must state where the question leaves a choice
   * (workstream A, J13 / J20): the unit (units vs ₹), the base of a rate or a
   * per-X figure, net vs incl. tax, how an empty denominator ranks.
   */
  conventions?: string[];
  /** A minor edit of the previous answer's custom formula (spec-edit.ts) — only its window or row count (4-Oct-2026). */
  edit?: SpecEdit;
  /** The question's business function(s), best first (≤ 2) — retrieval boosts their nodes. */
  functions?: BusinessFunction[];
  /** The question restated in Munim's words ("loyal" → "repeat") — retrieval adds it to the query. */
  searchTerms?: string;
  /**
   * 4-Oct-2026 (decision 4): what kind of follow-up of the previous answer
   * this message is — present only when there IS a previous answer and the
   * message follows up on it. Everything but trivial_edit goes to the planner
   * (follow-up.ts).
   */
  followUp?: FollowUpKind;
}

// ── The prompt section and the schema ────────────────────────────────────────

/**
 * ASK_RETRIEVAL_REWRITE (default off): the router also restates the question
 * in Munim's words for search. Off because the step-4 retrieval eval measured
 * no gain from it with embeddings (hybrid mean R@5 0.776 → 0.774) — it then
 * costs no prompt or output tokens. The eval sends both lines.
 */
export const ASK_RETRIEVAL_REWRITE = process.env["ASK_RETRIEVAL_REWRITE"] === "on";

/** The functions key (retrieval step 4). */
export const ROLES_FUNCTION_LINE = `- functions: the business function(s) the question is about, best first (1, at most 2): ${BUSINESS_FUNCTIONS.map((f) => `"${f}" = ${FUNCTION_LABELS[f]}`).join("; ")}.`;
/** The searchTerms key (query rewriting into Munim's words). */
export const ROLES_SEARCH_TERMS_LINE = `- searchTerms: the question restated in the data's own words, 4–14 words, for search: measures and columns as a store's data names them ("loyal" → "repeat customers", "bought together" → "same order co-occurrence", "product type" → "category", "came back" → "second order", "spend" → "net sales", "traffic source" → "utm source"), the grain and the filters. No window, no numbers.`;
/** What the router section carries for retrieval (also sent alone by the retrieval eval, with both lines). */
export const ROLES_FUNCTION_SECTION = ASK_RETRIEVAL_REWRITE ? `${ROLES_FUNCTION_LINE}
${ROLES_SEARCH_TERMS_LINE}` : ROLES_FUNCTION_LINE;

/** Appended to the router's system prompt with ASK_ROLES on (static: cacheable). */
export const ROLES_ROUTER_SECTION = `
READING AND FIT (also return these keys — the planner, the metric composer and the answer read them)
- fit: does a REGISTERED metric from the CANDIDATES block (the user turn) compute EXACTLY what is asked — the same measure, at the grain asked, with the comparison asked, over the base asked?
  exact = yes: one or more candidates, with an ordinary breakdown, filter or window, ARE the answer.
  near = a candidate is close but its definition differs: a different comparison (orders with X vs without X is not orders with X+Y vs X only), a different grain (a category for a product, one category per customer for every category in the order), a different base (customers vs repeat customers), a fixed window baked into the metric, a measure of the wrong thing (first-order discount vs all discount given on the code). Say how in "differs".
  none = nothing registered computes it: an order sequence (first / second order, days between them), products bought together, rows of two facts related to each other, a ratio the user defines.
  Never call a metric exact because it shares words with the question — read its formula. A different statistic (a median for an "average", a count for a sum) is near, not exact.
- candidates: the candidates you judged, best first (at most 3, exactly as written in the block, "table.metric"); [] when none applies.
- window: the window the question names, in words. When it names none: "all history" for a customer, lifecycle, cohort, basket ("bought together", "in the same order"), product-mix ("sells mostly to") or ranking ("most often", "which … the most / highest / lowest") question — a recent window there would answer a narrower question than asked; "the latest 30 days" only for a plain level of sales, orders or traffic. windowStated: true only when the question names it.
- grain: what one row of the answer is (customer, order, product, category, discount code, UTM source, day …).
- measure: the measure in one line; for a rate, its base too ("repeat customers ÷ customers whose first order was under ₹300").
- comparison: when the question compares two groups, the two sides exactly as it names them ("orders with Socks only vs orders with Socks and DIY kit", "Instagram-acquired vs Google-acquired customers"); "" when it compares nothing. A registered metric that compares other sides (with X vs without X, for X only vs X+Y) is near, not exact.
- asksAction: true when the question asks what to do (an action, a recommendation, "what should we do"); else false.
- driver: "change" when the question asks what drove / is behind a CHANGE between two periods; "level" when it asks what makes up or drives a total in one period; "none" otherwise. driverMeasure (only with a driver): level → contribution | share; change → delta (the default) | share_of_change | delta_share_pp ("mix", "a bigger part of") | growth ("fastest growing").
- conventions: 1–4 short lines naming each choice the question leaves open, as the answer must state it: the unit ("share of UNITS" — "sells mostly to" / "bought by" reads as units unless the question says sales or revenue), the base of a rate or per-X figure ("discount given on ALL of the code's orders ÷ the first-order customers it brought who came back"), net vs incl. tax, and how an empty denominator ranks ("a code with 0 repeat customers has an infinite cost per repeat customer: it ranks worst, never excluded"). [] when nothing is open.
- difficulty: "hard" when the answer needs a custom formula, a join across facts, an order sequence or several dependent steps; otherwise "standard".
${ROLES_FUNCTION_SECTION}
- followUp: ONLY when a PREVIOUS ANSWER block is given and this message follows up on THAT answer — "trivial_edit" = it changes nothing but the window or how many rows are shown; "modify" = it changes the previous metric (a filter, a breakdown, the measure, the base, a different entity of the same measure); "check" = it doubts a figure or asks why a value is what it is ("is that right?", "why is Tuesday so low?", "why is this 0?", "that looks off"); "recompose" = the previous CUSTOM FORMULA must be rebuilt with a different definition. "none" for a new question, and always "none" without a PREVIOUS ANSWER block.
- edit: ONLY when the PREVIOUS CUSTOM FORMULA block is given and the message changes nothing but its window or how many rows it shows (a filter is NOT an edit — that is followUp "modify") — {"window": <a dateRange like {"lastNDays": 90}, {"calendarMonths": 1}, {"start": "YYYY-MM-DD", "end": "YYYY-MM-DD"}, or {"all": true} for all history>, "limit": <n>, "summary": "<what changed, 6 words>"} with only the keys that change. Otherwise null.`;

/** The keys the schema gains with ASK_ROLES on. */
export function rolesSchemaProperties(): Record<string, unknown> {
  return {
    fit: { type: "string", enum: ["exact", "near", "none"] },
    candidates: { type: "array", items: { type: "string" } },
    differs: { type: "string" },
    window: { type: "string" },
    windowStated: { type: "boolean" },
    grain: { type: "string" },
    measure: { type: "string" },
    comparison: { type: "string" },
    asksAction: { type: "boolean" },
    driver: { type: "string", enum: ["level", "change", "none"] },
    driverMeasure: { type: "string", enum: ["contribution", "share", "delta", "share_of_change", "delta_share_pp", "growth"] },
    difficulty: { type: "string", enum: ["standard", "hard"] },
    functions: { type: "array", items: { type: "string", enum: [...BUSINESS_FUNCTIONS] } },
    ...(ASK_RETRIEVAL_REWRITE ? { searchTerms: { type: "string" } } : {}),
    conventions: { type: "array", items: { type: "string" } },
    followUp: { type: "string", enum: ["none", ...FOLLOW_UP_KINDS] },
    // Every node typed: Gemini's response schema (an OpenAPI subset) refuses an
    // untyped property, and a refused schema would read as router "unknown".
    edit: {
      type: "object",
      nullable: true,
      properties: {
        window: {
          type: "object",
          nullable: true,
          properties: {
            lastNDays: { type: "number" },
            calendarMonths: { type: "number" },
            offsetMonths: { type: "number" },
            start: { type: "string" },
            end: { type: "string" },
            mtd: { type: "boolean" },
            all: { type: "boolean", description: "true = all history (no window)" },
          },
        },
        limit: { type: "number" },
        summary: { type: "string" },
      },
    },
  };
}

export const ROLES_REQUIRED = ["fit", "candidates", "window", "windowStated", "grain", "measure", "driver", "difficulty"] as const;

// ── The user turn's CANDIDATES block (code search, not the model) ────────────

/** How many candidates the router judges. */
export const ROLES_CANDIDATES = 8;

/** How many the router judges when no candidate is clearly ahead (a near or no fit is likely). */
export const ROLES_CANDIDATES_WIDE = 12;

/** The registered metrics nearest the question, by code search over the knowledge graph (deeper when no candidate is clearly ahead). */
export function rolesCandidates(question: string): MetricCandidate[] {
  return metricCandidates(question, adaptiveCandidateCount(question, ROLES_CANDIDATES, ROLES_CANDIDATES_WIDE));
}

/** What the later roles' retrieval takes from the reading: the function, the rewrite, the fit. */
export function retrievalHints(r: RolesReading | undefined): RetrievalHints {
  if (!r) return {};
  return { ...(r.functions?.length ? { functions: r.functions } : {}), ...(r.searchTerms ? { terms: r.searchTerms } : {}), fit: r.fit };
}

function describeComposed(c: MetricCall): string {
  const d = c.derived!;
  const steps = d.query.steps.map((s) => `${s.name} from ${s.from}${s.dateRange ? ` over ${JSON.stringify(s.dateRange)}` : ""}${s.where?.length ? ` where ${JSON.stringify(s.where)}` : ""}`).join("; ");
  return `PREVIOUS CUSTOM FORMULA (the previous answer was computed by it)\n"${d.name}": ${d.definition}\nSteps: ${steps.slice(0, 900)}`;
}

/** CANDIDATES (and the previous custom formula, when there is one) for the router's user turn. */
export function rolesUserBlock(candidates: MetricCandidate[], previousCalls?: MetricCall[]): string {
  const lines = ["CANDIDATES (registered metrics nearest the question, found by search — judge them for fit):"];
  if (!candidates.length) lines.push("  (none found)");
  for (const c of candidates) lines.push(`  - ${c.table}.${c.metric} — ${c.displayName} [${c.unit}]: ${c.formula}`);
  const composed = previousComposedCall(previousCalls);
  return composed ? `${lines.join("\n")}\n\n${describeComposed(composed)}` : lines.join("\n");
}

// ── Parsing (code validates every field) ─────────────────────────────────────

const str = (v: unknown, n = 200): string => (typeof v === "string" ? v.trim().slice(0, n) : "");
const oneOf = <T extends string>(v: unknown, set: readonly T[], dflt: T): T => (set.includes(v as T) ? (v as T) : dflt);

function parseEdit(v: unknown): SpecEdit | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const edit: SpecEdit = {};
  const w = o["window"];
  if (w === "all" || (w && typeof w === "object" && (w as Record<string, unknown>)["all"] === true)) edit.window = "all";
  else if (w && typeof w === "object") {
    // Only the keys the model set (the schema lists every one as optional).
    const dr = Object.fromEntries(Object.entries(w as Record<string, unknown>).filter(([k, v]) => k !== "all" && v !== null && v !== undefined && v !== "" && v !== false));
    if (Object.keys(dr).length) edit.window = dr as MetricDateRange;
  }
  // Filters are not a trivial edit (4-Oct-2026): a follow-up that adds or
  // removes one goes to the planner as "modify" (follow-up.ts), so any
  // addFilters / removeFilters the model still sends are dropped here.
  if (typeof o["limit"] === "number" && o["limit"] >= 1) edit.limit = Math.floor(o["limit"]);
  if (typeof o["summary"] === "string" && o["summary"].trim()) edit.summary = o["summary"].trim().slice(0, 80);
  return isEmptyEdit(edit) ? undefined : edit;
}

function isRegisteredComputable(ref: string): { table: string; metric: string } | null {
  const [table, metric] = ref.split(".", 2) as [string, string | undefined];
  if (!metric) return null;
  const m = SEMANTIC_LAYER.tables[table]?.metrics.find((x) => x.name === metric);
  return m && isComputable(m) ? { table, metric } : null;
}

/**
 * The reading from the router's reply, validated. Undefined when the reply
 * carries no fit (an older model, a truncated reply): the run then plans as
 * it did before ASK_ROLES.
 */
export function parseRolesReading(parsed: Record<string, unknown>, ctx: { previousCalls?: MetricCall[] } = {}): RolesReading | undefined {
  if (!["exact", "near", "none"].includes(parsed["fit"] as string)) return undefined;
  const candidates = (Array.isArray(parsed["candidates"]) ? (parsed["candidates"] as unknown[]) : [])
    .filter((c): c is string => typeof c === "string")
    .map((c) => isRegisteredComputable(c.trim()))
    .filter((c): c is { table: string; metric: string } => !!c)
    .slice(0, 3);
  let fit = parsed["fit"] as Fit;
  // "exact" needs a real candidate to be exact about.
  if (fit === "exact" && !candidates.length) fit = "none";
  const driver = oneOf(parsed["driver"], ["level", "change", "none"] as const, "none");
  const dm = parsed["driverMeasure"];
  const driverMeasure = driver === "none" ? undefined : (["contribution", "share", "delta", "share_of_change", "delta_share_pp", "growth"] as const).find((x) => x === dm) ?? (driver === "change" ? "delta" : "contribution");
  const edit = previousComposedCall(ctx.previousCalls) ? parseEdit(parsed["edit"]) : undefined;
  // A follow-up kind only when there IS a previous answer to follow up on.
  const fu = ctx.previousCalls?.length ? FOLLOW_UP_KINDS.find((k) => k === parsed["followUp"]) : undefined;
  // An edit the code can apply in place is a trivial edit whatever the label;
  // a "trivial_edit" with no applicable edit is a modify (the planner's).
  const followUp: FollowUpKind | undefined = edit ? "trivial_edit" : fu === "trivial_edit" ? "modify" : fu;
  const differs = str(parsed["differs"], 240);
  const comparison = str(parsed["comparison"], 200);
  const functions = parseFunctions(parsed["functions"]);
  const searchTerms = ASK_RETRIEVAL_REWRITE ? str(parsed["searchTerms"], 160) : "";
  const conventions = (Array.isArray(parsed["conventions"]) ? (parsed["conventions"] as unknown[]) : [])
    .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    .map((c) => c.trim().slice(0, 200))
    .slice(0, 4);
  return {
    fit,
    candidates,
    ...(differs && fit !== "exact" ? { differs } : {}),
    window: str(parsed["window"], 120) || "not stated",
    windowStated: parsed["windowStated"] === true,
    grain: str(parsed["grain"], 80),
    measure: str(parsed["measure"], 240),
    ...(comparison ? { comparison } : {}),
    ...(parsed["asksAction"] === true ? { asksAction: true } : {}),
    driver,
    ...(driverMeasure ? { driverMeasure } : {}),
    difficulty: oneOf(parsed["difficulty"], ["standard", "hard"] as const, fit === "exact" ? "standard" : "hard"),
    ...(conventions.length ? { conventions } : {}),
    ...(edit ? { edit } : {}),
    ...(functions.length ? { functions } : {}),
    ...(searchTerms ? { searchTerms } : {}),
    ...(followUp ? { followUp } : {}),
  };
}

// ── Registered-metric guard (fix5, coordinator 5-Oct-2026) ───────────────────
// J18 flipped between runs on LLM variance: round 2 read "lowest repeat rate by
// category" as an exact fit for customer_facts.repeat_rate (planner), round 3
// as near (composer, a custom formula). When a registered metric measures what
// is asked AND its table declares the dimension the question breaks down by,
// code makes the fit exact — the planner path, every run. Driven by the
// semantic layer (TableDef.dimensions, MetricDef.extraDimensions), never by
// a per-question rule.

const GUARD_STOP = new Set([
  "the", "and", "for", "with", "from", "that", "this", "which", "what", "how", "does", "did", "our", "are", "was", "were", "each", "per", "all", "any",
  "across", "over", "into", "after", "before", "their", "they", "them", "who", "has", "have", "by", "of", "in", "on", "to", "a", "an", "or", "is", "it",
  "lowest", "highest", "most", "least", "top", "bottom", "best", "worst", "fastest", "slowest", "rank", "ranking", "lose", "show", "give", "list",
  "history", "lifetime", "total", "value", "number", "figure", "metric", "measure", "should", "we", "us", "do", "about", "then", "than",
]);
const singular = (w: string) => (w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.endsWith("ses") ? w.slice(0, -2) : w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const guardWords = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/(\d+)d\b/g, "$1")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !GUARD_STOP.has(w))
      .map(singular),
  );
/** A dimension's noun: "first_order_category" → "category", "discount_code" → "code", "product_title" → "product". */
const dimensionNoun = (d: string) => singular(d.replace(/_(title|name|id|key|label)$/, "").split("_").filter(Boolean).at(-1) ?? d);

/**
 * The registered metric the reading should use, when the router judged the
 * fit near / none but one measures what is asked over a dimension its table
 * declares. Null when none qualifies (or the reading already is exact, an
 * edit, a follow-up or a change across windows — those stay the router's).
 */
export function declaredDimensionMetric(r: RolesReading, question: string, pool: { table: string; metric: string }[] = []): { table: string; metric: string } | null {
  if (r.fit === "exact" || r.edit || r.followUp || r.driver === "change") return null;
  const asked = guardWords(`${question} ${r.grain}`);
  const measureWords = guardWords(r.measure);
  const nameWords = guardWords(`${question} ${r.measure}`);
  const refs = [...r.candidates, ...pool];
  for (const [table, def] of Object.entries(SEMANTIC_LAYER.tables)) for (const m of def.metrics) refs.push({ table, metric: m.name });
  const seen = new Set<string>();
  let best: { ref: { table: string; metric: string }; score: number } | null = null;
  for (const ref of refs) {
    const key = `${ref.table}.${ref.metric}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = SEMANTIC_LAYER.tables[ref.table];
    const m = t?.metrics.find((x) => x.name === ref.metric);
    if (!t || !m || !isComputable(m)) continue;
    // the dimension the question breaks down by is declared for this metric
    const dimNouns = new Set([...(t.dimensions ?? []), ...(m.extraDimensions ?? [])].map(dimensionNoun));
    if (![...asked].some((w) => dimNouns.has(w))) continue;
    // every word of the metric's name is asked (repeat_rate ⊆ "the lowest repeat rate")…
    const name = guardWords(m.name);
    if (!name.size || ![...name].every((w) => nameWords.has(w))) continue;
    // …and the reading's measure is mostly the metric's own words (not "discount ÷ repeat customers" for "discount")
    const own = new Set([...name, ...guardWords(m.displayName)]);
    const measure = [...measureWords].filter((w) => !dimNouns.has(w));
    if (measure.length && measure.filter((w) => own.has(w)).length / measure.length < 0.6) continue;
    const score = name.size;
    if (!best || score > best.score) best = { ref, score };
  }
  return best?.ref ?? null;
}

/**
 * Round 6 (fix6 J20): the reading's measure said "a code's first-order
 * customers" for "which discount code costs us the most in discount per repeat
 * customer it creates?" and the composer followed it. A first-order /
 * acquisition restriction the question never made leaves the measure, which
 * then says it covers all orders. Unchanged when the question asks for it.
 */
export function dropUnaskedFirstOrder(r: RolesReading, question: string): RolesReading {
  if (asksFirstOrder(question) || !/\b(first[- ]order|acquisition)\b/i.test(r.measure)) return r;
  const measure = r.measure.replace(/\b(first[- ]order|acquisition)\s+/gi, "").replace(/\s{2,}/g, " ").trim();
  return { ...r, measure: `${measure} (over all orders, not first orders only)` };
}

/** The reading with the guard applied: exact on the declared-dimension metric, else unchanged. */
export function applyDeclaredDimensionGuard(r: RolesReading, question: string, pool: { table: string; metric: string }[] = []): RolesReading {
  const ref = declaredDimensionMetric(r, question, pool);
  if (!ref) return r;
  const { differs: _differs, ...rest } = r;
  return { ...rest, fit: "exact", candidates: [ref, ...r.candidates.filter((c) => c.table !== ref.table || c.metric !== ref.metric)].slice(0, 3), difficulty: "standard" };
}

// ── Model choice (config, not hard-coded) ────────────────────────────────────

/** The composer's model for this difficulty: ASK_COMPOSER_MODEL, or ASK_COMPOSER_MODEL_HARD for a hard question. */
export function composerModelFor(difficulty: Difficulty | undefined): string {
  return difficulty === "hard" ? ASK_COMPOSER_MODEL_HARD : ASK_COMPOSER_MODEL;
}

/** The planner's model for this difficulty: PLANNER_MODEL_TOUGH (when configured) for a hard question. */
export function plannerModelForDifficulty(difficulty: Difficulty | undefined): string {
  return difficulty === "hard" && PLANNER_MODEL_TOUGH ? PLANNER_MODEL_TOUGH : PLANNER_MODEL;
}

// ── The reading, as every later role reads it ────────────────────────────────

const DRIVER_WORDS: Record<DriverMeasure, string> = {
  contribution: "contribution (each member's value) and its share of the total",
  share: "share of the total",
  delta: "Δ value between the two periods (the default; the Δs sum to the total's change)",
  share_of_change: "share of the total's change (say 'flat' when the total moved under 1%)",
  delta_share_pp: "Δ share in percentage points (mix shift)",
  growth: "own growth %, only for members with a meaningful base in the earlier period",
};

/** One block: what the question means, as the router read it. Rendered into the planner, composer and answer prompts. */
export function readingBlock(r: RolesReading): string {
  const lines = [
    "READING OF THE QUESTION (the router's — state it in the answer):",
    `  window: ${r.window}${r.windowStated ? "" : " (not named in the question — a DEFAULT; say so)"}`,
    `  grain: ${r.grain || "not stated"}; measure: ${r.measure || "not stated"}`,
  ];
  if (r.comparison) lines.push(`  comparison asked: ${r.comparison} — compute exactly these two sides; a metric comparing other sides answers a different question`);
  if (r.asksAction) lines.push("  asks what to do: yes — the CLOSE line says whether the executed record supports an action");
  if (r.driver !== "none") lines.push(`  driver: ${r.driver} — ${DRIVER_WORDS[r.driverMeasure ?? (r.driver === "change" ? "delta" : "contribution")]}${r.driver === "change" ? "; show BOTH periods' levels beside the change" : ""}`);
  if (r.conventions?.length) lines.push(`  conventions (state them; build to them): ${r.conventions.join(" · ")}`);
  if (r.followUp) lines.push(`  follow-up of the previous answer: ${r.followUp}`);
  lines.push(`  registered fit: ${r.fit}${r.candidates.length ? ` (${r.candidates.map((c) => `${c.table}.${c.metric}`).join(", ")})` : ""}${r.differs ? ` — differs: ${r.differs}` : ""}`);
  return lines.join("\n");
}
