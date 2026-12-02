/**
 * Guard 1 on the agent loop (15-Sep): a set_contract item must TRACE to the
 * question. Plain code, no LLM.
 *
 * Why: on lat-wf-recent ("how many payment failures yesterday") the agent's
 * contract invented two items about "Koramangala net sales" and its root
 * cause, and the whole loop chased them — the contract is what finish() is
 * judged against, so an invented item turns into invented work.
 *
 * What traces: an item is checked against the GROUNDING — the question, the
 * thread context the agent was given (history, thread summary, active
 * context, reference block) and, on a recovery run, the RECOVERY block. The
 * durable user memory is deliberately NOT grounding: its own contract says it
 * is "background, not scope" (persona-memory-core.ts renderDurableMemoryBlock).
 *
 * What is rejected — only two shapes, so generic items ("breakdown by day",
 * "comparison to last week", "anomaly check result") always pass:
 *   1. the item names an ENTITY absent from the grounding: a store (by name,
 *      or by id via storeNameById), a product category, a character IP or a
 *      SKU name — the rosters the code already knows (column-values.generated,
 *      stores.ts);
 *   2. the item names a DICTIONARY METRIC and shares no content word with the
 *      grounding at all (no metric, entity or time noun in common). A metric
 *      the question only implies ("trade below baseline" → net sales) still
 *      passes because the item shares the question's other nouns.
 */
import { brandState } from "../../lib/brand-context.js";
import { COLUMN_VALUES } from "./semantic-layer/column-values-source.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { storeNameById } from "./stores.js";

export interface UntracedItem {
  item: string;
  why: string;
}

type EntityKind = "store" | "category" | "character IP" | "SKU";

interface Entity {
  kind: EntityKind;
  name: string;
  /** Lower-case phrases that MENTION it (full name, "&" spelled "and", a store's id). */
  aliases: string[];
}

/** Function words, question words and answer-shape words — never evidence that an item is about the question. */
const STOP = new Set([
  "the", "and", "for", "with", "that", "this", "these", "those", "from", "into", "over", "than", "then",
  "have", "has", "had", "been", "were", "was", "are", "is", "its", "our", "their", "there", "they",
  "what", "which", "who", "how", "why", "when", "where", "much", "many", "did", "does", "doing", "done",
  "any", "all", "each", "every", "per", "via", "vs", "versus", "not", "but", "about", "after", "before",
  "between", "against", "right", "now", "last", "prior", "previous", "current", "latest", "recent", "same",
  "total", "count", "number", "value", "figure", "amount", "list", "result", "results", "status", "check",
  "breakdown", "comparison", "compare", "compared", "change", "delta", "trend", "trending", "analysis",
  "root", "cause", "causes", "driver", "drivers", "why", "metric", "metrics", "dimension", "dimensions",
  "data", "table", "chart", "key", "top", "item", "items", "show", "give", "tell",
]);

/** Words a metric's display name shares with half the dictionary — they do not make a name distinctive. */
const GENERIC_METRIC_WORDS = new Set([
  "rate", "rates", "conversion", "share", "count", "total", "value", "percent", "ratio", "average", "avg",
  "median", "per", "period", "by", "vs", "with", "without", "and", "the", "of", "to", "in", "on", "an", "a",
]);

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** The item's content words, stemmed — what "shares the question's nouns" is measured on. */
function contentWords(text: string): Set<string> {
  return new Set(words(text).filter((w) => w.length >= 3 && !STOP.has(w)).map(stem));
}

/** " a b c " — so a phrase test is a whole-word test. */
function padded(text: string): string {
  return ` ${words(text.replace(/&/g, " and ")).join(" ")} `;
}

function mentions(haystackPadded: string, phrase: string): boolean {
  const p = words(phrase.replace(/&/g, " and ")).join(" ");
  return p.length > 0 && haystackPadded.includes(` ${p} `);
}

/** Every entity the code knows by name. Rebuilt per call: storeNameById fills in at startup. */
function entityRoster(): Entity[] {
  const out: Entity[] = [];
  const stores = new Map<string, Set<string>>();
  const addStore = (name: string, alias: string): void => {
    if (!name || /\bonline\b/i.test(name)) return; // the online channel is not a named place
    const key = name.trim();
    if (!stores.has(key)) stores.set(key, new Set([key.toLowerCase()]));
    stores.get(key)!.add(alias.toLowerCase());
  };
  for (const n of COLUMN_VALUES["dim_store.store_name"] ?? []) addStore(n, n);
  for (const [id, n] of storeNameById) if (id !== "web") addStore(n, id);
  for (const [name, aliases] of stores) out.push({ kind: "store", name, aliases: [...aliases] });
  for (const n of COLUMN_VALUES["dim_sku.category"] ?? []) out.push({ kind: "category", name: n, aliases: [n.toLowerCase()] });
  for (const n of COLUMN_VALUES["dim_sku.character_ip"] ?? []) out.push({ kind: "character IP", name: n, aliases: [n.toLowerCase()] });
  for (const n of COLUMN_VALUES["drop_sellthrough.sku_name"] ?? []) out.push({ kind: "SKU", name: n, aliases: [n.toLowerCase()] });
  return out;
}

/**
 * Is the entity in the grounding? A store needs its full name or its id —
 * "nagar" is half the roster. A category, IP or SKU is grounded by any of its
 * own distinctive words ("greeting card attach" grounds "Greeting Cards"),
 * which errs toward passing, never toward rejecting.
 */
function grounded(e: Entity, groundPadded: string, groundWords: Set<string>): boolean {
  if (e.aliases.some((a) => mentions(groundPadded, a))) return true;
  if (e.kind === "store") return false;
  return [...contentWords(e.name)].some((w) => groundWords.has(w));
}

interface MetricName {
  display: string;
  phrase: string;
}

const metricNamesCache_st = brandState(() => ({ v: undefined as MetricName[] | undefined })); // per brand (multi-brand)
/** Every visible dictionary metric's display name (units stripped) and its snake name, as phrases. */
function metricNames(): MetricName[] {
  const hit_metricNamesCache = metricNamesCache_st().v;
  if (hit_metricNamesCache) return hit_metricNamesCache;
  const out: MetricName[] = [];
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.hidden) continue;
    for (const m of t.metrics) {
      const display = m.displayName.replace(/\([^)]*\)/g, " ").trim();
      for (const phrase of [display, m.name.replace(/_/g, " ")]) {
        const distinctive = words(phrase).filter((w) => !GENERIC_METRIC_WORDS.has(w));
        if (distinctive.length && phrase.length >= 4) out.push({ display: m.displayName, phrase });
      }
    }
  }
  metricNamesCache_st().v = out;
  return out;
}

/**
 * The contract items that do not trace to the grounding, each with a
 * one-line reason the model can act on. Empty = the contract stands.
 */
export function untracedContractItems(items: string[], grounding: string[]): UntracedItem[] {
  const groundText = grounding.filter(Boolean).join("\n");
  const groundPadded = padded(groundText);
  const groundWords = contentWords(groundText);
  const roster = entityRoster();
  const out: UntracedItem[] = [];
  for (const item of items) {
    const itemPadded = padded(item);
    const named = roster.filter((e) => e.aliases.some((a) => mentions(itemPadded, a)));
    const foreign = named.find((e) => !grounded(e, groundPadded, groundWords));
    if (foreign) {
      out.push({ item, why: `names the ${foreign.kind} "${foreign.name}", which neither the question nor the thread mentions` });
      continue;
    }
    // Sharing an entity counts even when the spelling differs: "s5" in the
    // item is the "Whitefield" of the question.
    if (named.length) continue;
    const itemWords = contentWords(item);
    const shares = [...itemWords].some((w) => groundWords.has(w));
    if (shares) continue;
    const metric = metricNames().find((m) => mentions(itemPadded, m.phrase));
    if (metric) out.push({ item, why: `is about the metric "${metric.display}" and shares no measure, entity or time word with the question` });
  }
  return out;
}
