/**
 * Preset questions — every ready-made question Munim offers a brand user,
 * from ONE helper: `presetQuestions(surface)`.
 *
 * Founder, 5-Oct-2026 (first prod sign-in as PilotStore): the Ask landing
 * offered "How did the network trade on the latest day?", "Which stores have
 * the most cash frozen in ageing stock…" to an online-only brand with no
 * reliable stock and no costs. Every preset list must be based on the data
 * the brand actually has: the Ask landing cards and ghost text, the board /
 * tile / pulse starters, the new-board seed, the actions dock, the app tour,
 * the board and pulse dock examples, and WhatsApp's greeting list.
 *
 * REVIEWED FIRST (5-Oct-2026, batch-4 eval: none of PilotStore's 7 generated
 * presets was safe as worded). A brand with a reviewed list
 * (`brand.json` `reviewed_questions`, from d2c `presets.reviewed.json`;
 * else `semantic_overlay.json` `reviewed_questions`) gets ONLY those on the
 * data-question surfaces (REVIEWED_SURFACES): each entry names its surfaces,
 * and must carry an eval verdict that starts with "exact". Neither the
 * generated `sample_questions` nor the built-in set is shown there. They keep
 * the wording check (a capability can change after review), not the metric
 * check: the eval answered them, which outranks retrieval. Other surfaces
 * (contextual, board edits) are unchanged.
 *
 * Without a reviewed list, sources in order: the brand's own `semantic_overlay.json`
 * `sample_questions` (data-driven, written by d2c's context builder), then a
 * small built-in set below. Each candidate is kept only when
 *
 *   1. its wording names nothing the brand does not have
 *      (`presetWordingProblem`: stores / network for an online-only brand,
 *      stock, margin, sessions, targets, ads — capability-honesty's topics
 *      plus a stricter list for presets), and
 *   2. it maps to a COMPUTABLE metric of this brand's gated semantic layer
 *      (capability-gate.ts has already turned every metric the brand cannot
 *      feed into not_computable): a built-in question names the metrics that
 *      answer it, and one of them must be computable AND among the knowledge
 *      graph's `metricCandidates` for the question (retrieval finds it); an
 *      overlay question has no declared metric, so the nearest metric of the
 *      whole graph (computable or not) must be computable — a question whose
 *      best match is a gated metric is one the brand cannot answer.
 *
 * Contextual presets ("What should I do about it?", "Change this to weekly")
 * ask about the tile / pulse / action they sit on and carry no metric of
 * their own; they pass the wording check only.
 *
 * LEGACY (no brand folder: live Munim, the demo, a demo guest) returns null:
 * every caller keeps its own legacy list, byte for byte.
 *
 * Deterministic (full-text retrieval, no embeddings, no LLM) and cached per
 * brand until that brand's state is reset (a d2c refresh).
 */
import type { BrandCapabilities } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import { getBrand, type ReviewedQuestion } from "../../lib/brand-profile.js";
import { brandState } from "../../lib/brand-context.js";
import { costsReliable, unsupportedTopics } from "./capability-honesty.js";
import { knowledgeGraph, metricCandidates, searchKnowledge } from "./knowledge-graph.js";

export const PRESET_SURFACES = [
  /** Ask landing cards, the composer's ghost text, the "none" follow-up set. */
  "landing",
  /** Ask about a board. */
  "board",
  /** Ask about one tile (contextual). */
  "tile",
  /** The pulse studio's starters (mostly contextual). */
  "pulse",
  /** "Add a new board" seeds and the new-board starters. */
  "newBoard",
  /** The board dock's change examples. */
  "boardEdit",
  /** "Actions across boards" dock (contextual). */
  "actions",
  /** The app tour's example question. */
  "tour",
  /** The "data questions work here too" example in the board / pulse docks. */
  "dockExample",
  /** WhatsApp's greeting / "what can you see" tappable list. */
  "whatsapp",
] as const;
export type PresetSurface = (typeof PRESET_SURFACES)[number];

export interface Preset {
  q: string;
  /**
   * "table.metric"s that answer the question — ANY one computable and found
   * by retrieval is enough (the same number lives on more than one table:
   * daily net sales on v4_trading_day and on the order lines). Absent =
   * contextual (no metric of its own).
   */
  metrics?: string[];
}

/** How many each surface shows at most. */
const LIMIT: Record<PresetSurface, number> = {
  landing: 7,
  board: 6,
  tile: 5,
  pulse: 7,
  newBoard: 6,
  boardEdit: 3,
  actions: 3,
  tour: 1,
  dockExample: 1,
  whatsapp: 5,
};

// ── The built-in brand set ────────────────────────────────────────────────────
// Brand-neutral on purpose: no store names, no "network", no category or SKU
// names. Richer brands (stores, stock, costs, sessions) get the gated entries;
// the filter drops them for a brand without that data.

/** Net sales, wherever the brand's tables carry it. */
const NET_SALES = ["v4_trading_day.net_sales", "fact_order_line.online_net_sales", "sales_sku_day.sku_net_sales", "fact_order_line.sku_net_sales"];
const Q_LATEST_DAY: Preset = { q: "What were net sales on the latest day, and how do they compare with a week earlier?", metrics: NET_SALES };
const Q_CATEGORIES: Preset = { q: "Which categories led net sales over the last two weeks?", metrics: ["order_lines.category_sales"] };
const Q_TOP_PRODUCTS: Preset = { q: "What were the top 10 products by net sales this month?", metrics: ["sales_sku_day.sku_net_sales"] };
const Q_AOV: Preset = { q: "How has the average order value moved over the last 8 weeks?", metrics: ["order_facts.avg_order_value"] };
const Q_REPEAT: Preset = { q: "What share of customers this month were repeat customers?", metrics: ["v4_input_metrics.repeat_customer_share"] };
const Q_DISCOUNT: Preset = { q: "Which products had the most discount last month?", metrics: ["sales_sku_day.sku_discount"] };
const Q_RETURNS: Preset = { q: "What was the return rate last month?", metrics: ["fact_returns.return_rate"] };
const Q_ORDERS: Preset = { q: "What was the daily order count over the last two weeks?", metrics: ["fact_order_line.orders", "order_facts.order_count", "v4_trading_day.bills"] };
const Q_FORECAST: Preset = { q: "What is the net sales forecast for this month?", metrics: ["forecast_outlook.forecast_month_net_sales"] };
// Gated: only a brand with the data keeps these.
const Q_STORES: Preset = { q: "Which stores are below their baseline this week?", metrics: ["v4_trading_day.net_sales", "v4_trading_day.baseline"] };
const Q_DEAD_STOCK: Preset = { q: "How much stock value has not sold in 90 days or more?", metrics: ["v4_inventory_snapshot.dead_stock_value"] };
const Q_MARGIN: Preset = { q: "What was the gross margin last month?", metrics: ["v4_trading_day.gross_margin_pct"] };
const Q_CONVERSION: Preset = { q: "What was the website conversion rate last week?", metrics: ["fact_web_event.website_conversion_rate"] };

const DATA_QUESTIONS: Preset[] = [
  Q_LATEST_DAY,
  Q_CATEGORIES,
  Q_TOP_PRODUCTS,
  Q_AOV,
  Q_REPEAT,
  Q_DISCOUNT,
  Q_RETURNS,
  Q_ORDERS,
  Q_FORECAST,
  Q_STORES,
  Q_DEAD_STOCK,
  Q_MARGIN,
  Q_CONVERSION,
];

const BUILT_IN: Record<PresetSurface, Preset[]> = {
  landing: DATA_QUESTIONS,
  board: [Q_CATEGORIES, Q_LATEST_DAY, Q_TOP_PRODUCTS, Q_AOV, Q_STORES, Q_DEAD_STOCK, Q_REPEAT],
  tile: [
    { q: "What does this number mean for the business?" },
    { q: "Which store looks worst on this measure?" },
    { q: "How has this trended over the last two weeks?" },
    { q: "What should I do about it?" },
    { q: "Turn this into a pulse" },
  ],
  pulse: [
    { q: "What else should this report include?" },
    { q: "Add a card with net sales by category to this pulse", metrics: ["order_lines.category_sales"] },
    { q: "Change this to weekly" },
    { q: "Who should be receiving this?" },
    { q: "Summarise what this pulse currently sends" },
    { q: "Add a store league table to this pulse", metrics: ["v4_trading_day.net_sales"] },
    { q: "Should this fire on exception instead?" },
  ],
  newBoard: [
    { q: "Create a board of category net sales for the last two weeks", metrics: ["order_lines.category_sales"] },
    { q: "Build a board of the top products by net sales this month", metrics: ["sales_sku_day.sku_net_sales"] },
    { q: "Make a board tracking daily orders and average order value", metrics: ["fact_order_line.orders", "order_facts.order_count", "order_facts.avg_order_value"] },
    { q: "Build a board of repeat customer share by week", metrics: ["v4_input_metrics.repeat_customer_share"] },
    { q: "Make a board of discounts by product", metrics: ["sales_sku_day.sku_discount"] },
    { q: "Build me a board comparing sales per square foot across all stores", metrics: ["stores.sales_per_sqft"] },
  ],
  boardEdit: [
    { q: "add a tile with this week's top categories by net sales", metrics: ["order_lines.category_sales"] },
    { q: "show only the top 10 products by net sales", metrics: ["sales_sku_day.sku_net_sales"] },
    { q: "turn the daily net sales tile into a chart", metrics: NET_SALES },
  ],
  actions: [
    { q: "What should I do first today?" },
    { q: "Which of these are one problem?" },
    { q: "Which of these should I do first?" },
  ],
  tour: [Q_CATEGORIES, Q_LATEST_DAY, Q_TOP_PRODUCTS],
  dockExample: [{ q: "Why did net sales drop?", metrics: NET_SALES }],
  whatsapp: [{ q: "What were net sales yesterday?", metrics: NET_SALES }, Q_CATEGORIES, Q_REPEAT, Q_DISCOUNT, Q_RETURNS, Q_TOP_PRODUCTS],
};

/** Surfaces that lead with the brand's own overlay sample questions. */
const OVERLAY_FIRST: ReadonlySet<PresetSurface> = new Set(["landing", "board", "tour", "whatsapp"]);

/** Data-question surfaces that show ONLY the reviewed list when a brand has one. */
export const REVIEWED_SURFACES: ReadonlySet<PresetSurface> = OVERLAY_FIRST;

/** An eval verdict that lets a question be shown: EXACT (incl. "exact-as-original; …"). */
export function isExactVerdict(verdict: unknown): boolean {
  return typeof verdict === "string" && /^exact\b/i.test(verdict.trim());
}

/**
 * The brand's reviewed list (brand.json first, then the overlay), or null when
 * it has none — then today's behaviour applies. An empty list counts as none.
 */
export function reviewedQuestions(): ReviewedQuestion[] | null {
  const brand = getBrand();
  if (!brand) return null;
  for (const list of [brand.brand.reviewed_questions, brand.overlay?.reviewed_questions]) {
    if (Array.isArray(list) && list.length) return list.filter((r) => r && typeof r.question === "string" && r.question.trim());
  }
  return null;
}

// ── The checks ────────────────────────────────────────────────────────────────

/** Words a preset may not use when the brand lacks the thing — stricter than answers' action filter. */
function presetTopics(caps: BrandCapabilities): { name: string; re: RegExp }[] {
  const flag = (f: string) => (caps.flags as Record<string, boolean | undefined>)[f] === true;
  const out = [...unsupportedTopics(caps)];
  if (!flag("has_physical_stores")) {
    out.push({
      name: "stores",
      re: /\b(?:stores?|network|branch(?:es)?|outlets?|floor space|sales per (?:sq|square)|sq\.? ?ft|square f(?:oo|ee)t|footfall|walk-?ins?)\b/i,
    });
  }
  if (!flag("stock_reliable")) {
    out.push({
      name: "stock",
      re: /\b(?:stock|inventory|ageing|aging|frozen|cash (?:trapped|tied up|stuck)|dead stock|days of cover|sell[- ]through|rebalance|transfers?|stock-?outs?)\b/i,
    });
  }
  if (!costsReliable(caps)) out.push({ name: "margin", re: /\b(?:margins?|profit\w*|cogs|unit costs?|gmroi)\b/i });
  if (!flag("has_targets")) out.push({ name: "targets", re: /\b(?:targets?|on pace|behind pace)\b/i });
  return out;
}

/** The topic a preset names that the brand does not have, or null. Legacy (no caps): null. */
export function presetWordingProblem(question: string, caps: BrandCapabilities | null | undefined): string | null {
  if (!caps) return null;
  return presetTopics(caps).find((t) => t.re.test(question))?.name ?? null;
}

/** How deep a declared metric may sit in the question's retrieved candidates. */
export const CANDIDATE_DEPTH = 8;

/** Is "table.metric" a computable metric of this brand's (gated) semantic layer? */
function computable(key: string): boolean {
  return knowledgeGraph().nodes.get(`metric:${key}`)?.computable === true;
}

/**
 * Why a question does not map to a computable metric for this brand, or null
 * when it does. `declared` = the metrics a built-in preset names; without
 * them the nearest metric of the whole graph decides.
 */
export function presetMetricProblem(question: string, declared?: readonly string[]): string | null {
  const hits = metricCandidates(question, CANDIDATE_DEPTH, { mode: "bm25" }).map((m) => `${m.table}.${m.metric}`);
  if (declared?.length) {
    const usable = declared.filter((k) => computable(k));
    if (!usable.length) return `needs ${declared.join(" / ")}, not computable for this brand`;
    if (!usable.some((k) => hits.includes(k))) return `retrieval does not find ${usable.join(" / ")} (top: ${hits.slice(0, 3).join(", ") || "none"})`;
    return null;
  }
  const nearest = searchKnowledge(question, { kinds: ["metric"], limit: 1, computableOnly: false, mode: "bm25" })[0];
  if (!nearest) return "matches no metric";
  if (!nearest.node.computable) return `nearest metric ${nearest.node.label} is not computable for this brand`;
  return hits.length ? null : "matches no computable metric";
}

export interface PresetVerdict {
  q: string;
  source: "reviewed" | "overlay" | "built-in";
  kept: boolean;
  reason: string | null;
}

/** Every candidate for a surface with its verdict — the test and the log read this. Null in legacy mode. */
export function presetVerdicts(surface: PresetSurface): PresetVerdict[] | null {
  const brand = getBrand();
  const caps = getCapabilities();
  if (!brand) return null;
  const reviewed = reviewedQuestions();
  if (reviewed && REVIEWED_SURFACES.has(surface)) {
    // Only eval-judged EXACT questions; nothing generated, nothing built-in.
    const out: PresetVerdict[] = [];
    const seen = new Set<string>();
    for (const r of reviewed) {
      const q = r.question.trim();
      if (!Array.isArray(r.surfaces) || !r.surfaces.includes(surface) || seen.has(q.toLowerCase())) continue;
      seen.add(q.toLowerCase());
      const wording = presetWordingProblem(q, caps);
      const reason = !isExactVerdict(r.eval?.verdict)
        ? `eval verdict ${JSON.stringify(r.eval?.verdict ?? null)} is not EXACT`
        : wording
          ? `names ${wording}, which this brand's data does not have`
          : null;
      out.push({ q, source: "reviewed", kept: reason === null, reason });
    }
    return out;
  }
  const overlay = !reviewed && OVERLAY_FIRST.has(surface)
    ? (brand.overlay?.sample_questions ?? []).filter((q): q is string => typeof q === "string" && q.trim().length > 0).map((q) => ({ q: q.trim() }) as Preset)
    : [];
  const out: PresetVerdict[] = [];
  const seen = new Set<string>();
  const judge = (p: Preset, source: PresetVerdict["source"]) => {
    const key = p.q.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const wording = presetWordingProblem(p.q, caps);
    if (wording) {
      out.push({ q: p.q, source, kept: false, reason: `names ${wording}, which this brand's data does not have` });
      return;
    }
    // Overlay questions always get the metric check; built-in contextual ones carry no metric.
    const metric = source === "overlay" || p.metrics?.length ? presetMetricProblem(p.q, p.metrics) : null;
    out.push({ q: p.q, source, kept: metric === null, reason: metric });
  };
  for (const p of overlay) judge(p, "overlay");
  for (const p of BUILT_IN[surface]) judge(p, "built-in");
  return out;
}

const cache = brandState(() => ({ sets: null as Record<PresetSurface, string[]> | null }));

/**
 * The questions a surface offers this brand, best first; null in legacy mode
 * (the caller keeps its legacy list). Never empty for a data surface while
 * the brand has net sales; may be empty when nothing qualifies.
 */
export function presetQuestions(surface: PresetSurface): string[] | null {
  const all = allPresetQuestions();
  return all ? all[surface] : null;
}

/** Every surface at once (GET /api/ask/presets). Null in legacy mode. */
export function allPresetQuestions(): Record<PresetSurface, string[]> | null {
  if (!getBrand()) return null;
  const st = cache();
  if (st.sets) return st.sets;
  const sets = {} as Record<PresetSurface, string[]>;
  for (const s of PRESET_SURFACES) {
    sets[s] = (presetVerdicts(s) ?? []).filter((v) => v.kept).map((v) => v.q).slice(0, LIMIT[s]);
  }
  st.sets = sets;
  return sets;
}

/** Test hook: forget the cached sets for the current brand. */
export function resetPresetQuestions(): void {
  cache().sets = null;
}
