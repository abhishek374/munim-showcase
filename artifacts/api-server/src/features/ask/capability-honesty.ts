/**
 * Capability honesty — what Munim says it can see, what it tells the owner to
 * do, and how it names the total, all driven by the brand's capabilities.json.
 *
 * Three jobs, each pure (capabilities in, text out; no I/O, no LLM):
 *
 *   1. describeCapabilities / capabilitySentence / dataAccessLine — the
 *      "what can you see / do you have access" answer and the answer prompt's
 *      data-access line. 4-Oct: the PilotStore bot claimed "store, order,
 *      inventory, and web session data" — the prompt's brand line hardcoded
 *      sessions and inventory, which this brand does not have.
 *   2. stripUnsupportedActions — a closing action that tells the owner to act
 *      on data the brand does not have ("Review stock levels for top-selling
 *      DIY kit SKUs" with stock_reliable false) is removed in code, not only
 *      discouraged in the prompt. Follow-ups that ask for such data go too.
 *      A CHECK the owner can make themselves ("Review ad spend and stock
 *      listing availability for Jigsaw Puzzles", kn-02) stays when it quotes
 *      no such figure and asserts no such state (isCheckOnlyAdvice).
 *   3. neutralizeNetworkWording — a brand with one online store
 *      (has_physical_stores false) has no "network" and no "stores": the
 *      total is "net sales" / "total".
 *
 * Legacy mode (no capabilities.json) changes nothing: every function returns
 * its input or null.
 */
import { salesVocabulary, type BrandCapabilities, type SalesVocabulary } from "@workspace/board-grammar";
import type { AskResult } from "./ask-service.js";
import type { LeverReading } from "./rca-engine.js";
import { getEntityGraph, tableColumns } from "./semantic-layer/entity-graph.js";
import { legacyPatchesOn } from "./rulebook-config.js";
import { contextHygieneOn, evidenceCloseForResult, evidenceCloseOn } from "./close-context.js";

type Caps = BrandCapabilities | null | undefined;

/**
 * Unit costs must cover at least this share of sales before margin is something
 * to act on. 0.95 matches the d2c exporter's own gate ("needs 95%") — founder
 * decision, 4-Oct-2026.
 */
export const COST_COVERAGE_RELIABLE = 0.95;

function status(caps: BrandCapabilities, key: string): "yes" | "partial" | "no" | null {
  return caps.metrics?.[key]?.status ?? null;
}
const has = (caps: BrandCapabilities, key: string) => {
  const s = status(caps, key);
  return s === "yes" || s === "partial";
};
const flag = (caps: BrandCapabilities, name: string) =>
  (caps.flags as Record<string, boolean | undefined> | undefined)?.[name] === true;

/** Unit costs good enough to talk about margin: cost_coverage when given, else the margin metric's own status. */
export function costsReliable(caps: BrandCapabilities): boolean {
  if (typeof caps.cost_coverage === "number") return caps.cost_coverage >= COST_COVERAGE_RELIABLE;
  return status(caps, "v4_trading_day.gross_margin_pct") === "yes";
}

export interface CapabilityView {
  /** Plain-words list of what the brand's data feeds. */
  can: string[];
  /** Plain-words list of what it does not, each with its reason in brackets where useful. */
  cannot: string[];
  hasPhysicalStores: boolean;
}

/** What the brand's data can and cannot feed, in plain words. Null in legacy mode. */
export function describeCapabilities(caps: Caps): CapabilityView | null {
  if (!caps) return null;
  const can: string[] = [];
  const cannot: string[] = [];
  if (has(caps, "fact_order_line.orders") || has(caps, "v4_trading_day.net_sales")) can.push("orders and net sales");
  if (has(caps, "sales_sku_day.sku_net_sales") || has(caps, "order_lines.category_sales")) can.push("products and categories");
  if (flag(caps, "has_customer_ids")) can.push("customers (new and repeat)");
  if (has(caps, "sales_sku_day.sku_discount")) can.push("discounts");
  if (has(caps, "fact_returns.return_rate")) can.push("returns");
  if (flag(caps, "has_forecast")) can.push("the sales forecast");

  if (flag(caps, "stock_reliable")) can.push("stock levels");
  else cannot.push("stock levels (the stock counts are not reliable yet)");
  if (flag(caps, "has_sessions")) can.push("website sessions and conversion");
  else cannot.push("website sessions or conversion");
  if (costsReliable(caps)) can.push("product costs and margin");
  else {
    // The brand's own cost_coverage, read as written: 0 on the real PilotStore
    // export (the repo's older fixture says 0.4, which is where an earlier
    // "about 40%" came from).
    const cov = caps.cost_coverage;
    const pct = typeof cov === "number" ? Math.round(cov * 100) : null;
    cannot.push(
      pct === null
        ? "product costs or margin"
        : pct === 0
          ? "product costs or margin (no unit costs are recorded)"
          : `a reliable margin (unit costs cover only about ${pct}% of sales)`,
    );
  }
  const stores = flag(caps, "has_physical_stores");
  if (stores) can.push("physical store sales");
  else cannot.push("physical store sales");
  if (has(caps, "meta_ads.meta_spend")) can.push("Meta ads spend and return");
  else cannot.push("Meta ads");
  if (flag(caps, "has_targets")) can.push("sales targets");
  else cannot.push("sales targets");
  return { can, cannot, hasPhysicalStores: stores };
}

/**
 * The short "ask me about …" list for the WhatsApp greeting (8-Oct-2026): one
 * word per area the brand's data can answer, nothing it cannot (no "traffic"
 * without sessions, no "stock" while counts are unreliable). Null in legacy
 * mode or when the brand's data feeds nothing.
 */
export function capabilityAreas(caps: Caps): string[] | null {
  if (!caps) return null;
  const out: string[] = [];
  if (has(caps, "fact_order_line.orders") || has(caps, "v4_trading_day.net_sales")) out.push("sales");
  if (has(caps, "sales_sku_day.sku_net_sales") || has(caps, "order_lines.category_sales")) out.push("products");
  if (flag(caps, "has_customer_ids")) out.push("customers");
  if (has(caps, "sales_sku_day.sku_discount")) out.push("discounts");
  if (has(caps, "fact_returns.return_rate")) out.push("returns");
  if (flag(caps, "has_sessions")) out.push("traffic");
  if (flag(caps, "stock_reliable")) out.push("stock");
  if (costsReliable(caps)) out.push("margins");
  if (has(caps, "meta_ads.meta_spend")) out.push("Meta ads");
  return out.length ? out : null;
}

/** "a, b and c" */
export function joinList(items: string[], last = "and"): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;
}

/**
 * The owner-facing answer to "what can you see / do you have access to X".
 * Null in legacy mode (the caller keeps its legacy wording).
 */
export function capabilitySentence(caps: Caps, brandName: string | null | undefined): string | null {
  const view = describeCapabilities(caps);
  if (!view) return null;
  const who = brandName?.trim() || "your store";
  const yes = view.can.length
    ? `I have ${who}'s online store data: ${joinList(view.can)}.`
    : `I am connected to ${who}, but its data does not feed any figures yet.`;
  const no = view.cannot.length ? ` I can't see ${joinList(view.cannot, "or")}.` : "";
  return `${yes}${no}`;
}

/**
 * The answer prompt's data-access line in brand mode. Null in legacy mode
 * (the caller keeps its own line).
 */
export function dataAccessLine(caps: Caps): string | null {
  const view = describeCapabilities(caps);
  if (!view) return null;
  const lines = [
    `You have access to the business's ${joinList(view.can)}, as far as the tables below hold them.`,
  ];
  if (view.cannot.length) {
    lines.push(
      `You do NOT have ${joinList(view.cannot, "or")}. Never claim them when asked what you can see, and never tell the owner to check, review or act on them.`,
    );
  }
  if (!view.hasPhysicalStores) {
    lines.push(
      `This business sells through one online store and has no physical stores: call the total "net sales" or "total", never "network" or "stores".`,
    );
  }
  return lines.join(" ");
}

/** Suggested first questions the brand's data can answer (greeting / capabilities replies). */
export function capabilitySuggestions(caps: Caps): string[] {
  if (!caps) return [];
  const out = ["How did we do yesterday?"];
  if (has(caps, "order_lines.category_sales")) out.push("What were the top categories by net sales over the last 7 days?");
  if (flag(caps, "has_customer_ids")) out.push("How many new vs repeat customers did we have this month?");
  if (has(caps, "sales_sku_day.sku_discount")) out.push("Which products had the most discount last month?");
  if (has(caps, "fact_returns.return_rate")) out.push("What was our return rate last month?");
  return out;
}

// ── 2. Actions on data the brand does not have ───────────────────────────────

interface Topic {
  name: string;
  re: RegExp;
}

/** The topics this brand cannot act on. Empty in legacy mode. */
export function unsupportedTopics(caps: Caps): Topic[] {
  if (!caps) return [];
  const out: Topic[] = [];
  if (!flag(caps, "stock_reliable")) {
    out.push({
      name: "stock",
      // batch-1 f03 (5-Oct-2026): "lock in reorders … before inventory runs out" — runs out / running
      // low / sold out / sell-outs join the vocabulary
      re: /\b(?:stock(?:[- ]?outs?| levels?| counts?|ed)?|in[- ]stock|out[- ]of[- ]stock|inventory|restock\w*|re-?order\w*|replenish\w*|days? of cover|cover days|sell[- ]?through|on[- ]hand|overstock\w*|runs? (?:out|low|dry)|running (?:out|low|dry)|ran out|sold[- ]out|sells? out|sell[- ]?outs?|stock(?:ing)? up)\b/i,
    });
  }
  if (!flag(caps, "has_sessions")) {
    out.push({
      name: "sessions",
      re: /\b(?:sessions?|site traffic|web traffic|traffic|visitors?|conversions?(?: rates?)?|convert(?:s|ed|ing)|(?:top|best|highest|high|low|lowest|worst)[- ]converting|funnel|bounce rates?|add[- ]to[- ]carts?|cart abandon\w*|footfall)\b/i,
    });
  }
  if (!costsReliable(caps)) {
    out.push({ name: "margin", re: /\b(?:margins?|gross profit|profitab\w*|cogs|unit costs?|mark-?ups?)\b/i });
  }
  if (!flag(caps, "has_physical_stores")) {
    out.push({ name: "stores", re: /\b(?:store (?:staff|leads?|managers?|teams?|floors?)|in[- ]store|shop floors?|footfall|high[- ]traffic stores)\b/i });
  }
  if (!has(caps, "meta_ads.meta_spend")) {
    out.push({ name: "ads", re: /\b(?:ROAS|ad spend|meta ads?|facebook ads?|instagram ads?|ad sets?)\b/i });
  }
  return out;
}

// batch-2 a10 (5-Oct-2026): "Operational advice: scale up ad spend and prep inventory …" — a short
// label before the verb ("Operational advice:", "Next step:", "Recommendation —") still opens an action
const ACTION_LABEL = String.raw`(?:(?:\*\*)?(?:[A-Z][a-z]+ )?(?:advice|action|actions|next steps?|recommendations?|suggestions?|to ?do|what to do)(?:\*\*)?\s*[:—–-]\s*(?:\*\*)?)?`;
const ACTION_LEAD = String.raw`${ACTION_LABEL}(?:(?:this week|today|tomorrow|next|going forward|over the next \w+(?: \w+)?)[,:]?\s+)?`;
const ACTION_VERBS =
  "schedule|prep|prepare|launch|introduce|review|check|re-?check|ensure|make sure|monitor|track|watch|keep|restock|re-?order|replenish|top up|stock up|lock in|consider|look at|look into|compare|focus|prioriti[sz]e|plan|push|boost|increase|raise|cut|reduce|lower|move|shift|audit|investigate|dig into|verify|confirm|use|run|test|promote|feature|bundle|optimi[sz]e|improve|protect|hold|secure|allocate|ask|analy[sz]e|examine|drive|double down|scale|target";
const IMPERATIVE_RE = new RegExp(String.raw`^${ACTION_LEAD}(?:${ACTION_VERBS})\b`, "i");
const ADVICE_RE =
  /\b(?:you should|you could|you may want|you might want|i(?:'d| would) (?:suggest|recommend)|we recommend|i recommend|it(?:'s| is) worth|worth (?:checking|reviewing|looking)|make sure|to prevent|to avoid)\b/i;
/** A sentence about the data gap itself ("needs reliable stock counts", "connect Meta Ads") is honest, never stripped. */
const GAP_RE =
  /\b(?:not (?:available|reliable|connected|captured|pulled)|unavailable|isn't|aren't|can't|cannot|don't have|do not have|no (?:reliable|data)|needs? |once (?:stock|inventory)|connect|count (?:your|the) (?:stock|inventory))/i;

/** Sentences, keeping decimals ("₹4.15L") and abbreviations intact. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when this sentence tells the owner to act. */
export function isActionSentence(sentence: string): boolean {
  const s = sentence.replace(/^[*_\s]+/, "");
  return IMPERATIVE_RE.test(s) || ADVICE_RE.test(s);
}

/** A clause that opens with a connector ("so restock …", "and lock in …") is read from its verb. */
const CONNECTOR = /^(?:so|and|then|but|thus|hence|therefore|now)\s*,?\s+/i;

/**
 * The clauses of a sentence an action can hide in after a statement of fact
 * (batch-1 f03: "Super Hero's growth was driven by volume …; lock in reorders
 * for the top DIY kits now … before inventory runs out."): split on ";", a
 * spaced dash, and ", so" / ", and then".
 */
function clauses(sentence: string): { text: string; sep: string }[] {
  const out: { text: string; sep: string }[] = [];
  const re = /;\s+|\s+[—–]\s+|,\s+(?=(?:so|and then|then)\s)/g;
  let at = 0;
  let sep = "";
  for (const m of sentence.matchAll(re)) {
    out.push({ text: sentence.slice(at, m.index), sep });
    sep = m[0];
    at = m.index! + m[0].length;
  }
  out.push({ text: sentence.slice(at), sep });
  return out;
}

/**
 * A sentence without its action clauses (the pyramid's insight lines, 20-Nov-2026
 * prod: "• … ₹95.7K; protect Gokwik UPI checkout stability to preserve daily
 * throughput."). Read with the same clause split and action reading as
 * stripUnsupportedActions — no new word list. Null when the sentence itself is
 * an action.
 */
export function factPart(sentence: string): string | null {
  const parts = clauses(sentence.trim());
  if (isActionSentence(parts[0]!.text.replace(CONNECTOR, ""))) return null;
  const kept = parts.filter((p, i) => i === 0 || !isActionSentence(p.text.replace(CONNECTOR, "")));
  if (kept.length === parts.length) return sentence.trim();
  const body = kept.map((p, i) => (i === 0 ? p.text : p.sep + p.text)).join("").replace(/[\s,;:—–-]+$/, "");
  return /[.!?]$/.test(body) ? body : `${body}.`;
}

/** The action a sentence carries: its first action clause (or the whole sentence when it opens with one); null when none. */
export function actionPart(sentence: string): string | null {
  for (const p of clauses(sentence.trim())) {
    const t = p.text.replace(CONNECTOR, "").trim();
    if (isActionSentence(t)) return t.replace(/[.!?]+$/, "");
  }
  return null;
}

const LABEL_RE = new RegExp(String.raw`^${ACTION_LABEL}`, "i");
/** Where an action sentence joins a second action: "; ", a spaced dash, ", and <verb>", ", then <verb>". */
const ACTION_JOIN = new RegExp(String.raw`;\s+|\s+[—–]\s+|,\s+(?:and |then |and then |plus |while |but )?(?=(?:also\s+)?(?:${ACTION_VERBS})\b)`, "gi");

// ── A check is not an action on the data (kn-02, 5-Oct-2026) ─────────────────
//
// "Review ad spend and stock listing availability for Jigsaw Puzzles on Meta
// this week" was removed as "an action on stock data this brand does not
// have" — after the answer showed Jigsaw Puzzle Chibi CP selling on 6 of 7
// days, then nothing from any source for 7 days at an unchanged price. Asking
// the owner to LOOK at their own stock listing or their own ads, because the
// sales pattern points there, needs no data Munim lacks. What does is QUOTING
// a stock / ad / session / cost figure, or RELYING on one: asserting a stock
// state ("…, which ran out on 31 Aug"), acting on it ("restock", "cut ad
// spend"), or a check chained to such an act ("audit and relaunch …").
//
// Read from the sentence's structure, not from more words: the action's verb
// is a check verb (a subset of ACTION_VERBS); no other action verb is
// coordinated with it; every topic word sits in the check's object, before
// any subordinate or purpose clause (which, because, before, to <verb> …);
// and no number is bound to a topic word ("499 on hand", "ROAS of 3.2x").

/** The check / verify verbs of ACTION_VERBS: the owner looks, nothing is acted on. */
const CHECK_VERBS = "review|check|re-?check|verify|confirm|audit|look at|look into|investigate|dig into|examine|compare";
const CHECK_RE = new RegExp(String.raw`^${ACTION_LEAD}(?:${CHECK_VERBS})\b`, "i");
const CHECK_ONLY_RE = new RegExp(String.raw`^(?:${CHECK_VERBS})$`, "i");
/** Another action verb coordinated into the check's object: "audit and relaunch …", "review X and cut Y". */
const COORDINATED_VERB = new RegExp(String.raw`(?:\band\b|\bor\b|,|&|\bthen\b)\s+(?:then\s+)?((?:re-?)?(?:${ACTION_VERBS}))\b`, "gi");
/** Where the check's object ends: a relative, causal, temporal or purpose clause. */
const OBJECT_END = /\s*(?:,\s*)?\b(?:which|who|that|because|since|after|before|when|while|until|unless|so that|due to|given|in order to|to(?=\s+[a-z]+\b))\b/i;
/** A number bound to a topic word: "<n> (units|days)? <topic>" before it, "<topic> (of|at|is …)? <n>" after it. */
const NUMBER_BEFORE = /(?:₹\s*)?\d[\d,]*(?:\.\d+)?\s*(?:%|x|Cr|L|K|k)?\s+(?:[\w-]+\s+){0,2}$/;
const NUMBER_AFTER = /^\s*(?:(?:of|at|is|was|were|are|to|by|around|about|near|below|above|under|over|[:=])\s*)?(?:₹\s*)?\d/i;
/** A measure computed FROM the missing data: checking it means reading a figure the brand does not have. */
const DERIVED_MEASURE = /\b(?:rates?|ratios?|sell[- ]?through|days? of cover|cover days|ROAS|margins?|profitab\w*)\b/i;
const MONTH_AFTER =/^\s*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i;

/** One action part: a check on its own, with every topic word in its object and no topic figure. */
function isCheckPart(part: string, topics: Topic[]): boolean {
  const s = part.replace(/^[*_\s]+/, "").replace(CONNECTOR, "");
  const lead = CHECK_RE.exec(s);
  if (!lead) return false;
  const rest = s.slice(lead[0].length);
  // the object, up to the first clause that asserts or acts; a "whether / if / that" right after the verb is the check's own question
  const question = /^\s*(?:whether|if|that)\b/i.exec(rest);
  const tail = question ? rest.slice(question[0].length) : rest;
  const cut = OBJECT_END.exec(tail);
  const objectEnd = lead[0].length + (question ? question[0].length : 0) + (cut ? cut.index : tail.length);
  const object = s.slice(lead[0].length, objectEnd);
  for (const m of object.matchAll(COORDINATED_VERB)) if (!CHECK_ONLY_RE.test(m[1]!)) return false;
  for (const t of topics) {
    const re = new RegExp(t.re.source, t.re.flags.includes("g") ? t.re.flags : `${t.re.flags}g`);
    for (const m of s.matchAll(re)) {
      const at = m.index!;
      if (at < lead[0].length || at >= objectEnd) return false; // a claim or an act outside the check's object
      // a rate or ratio on the missing data (conversion rate, sell-through, ROAS, margin) is a figure to read, not a listing to look at
      if (DERIVED_MEASURE.test(s.slice(at, at + m[0].length + 12))) return false;
      const after = s.slice(at + m[0].length);
      if (NUMBER_BEFORE.test(s.slice(0, at)) || (NUMBER_AFTER.test(after) && !MONTH_AFTER.test(after.replace(/^\D*\d+/, "")))) return false;
    }
  }
  return true;
}

/**
 * True when every action in the sentence that names a topic the brand lacks
 * is a check the owner can make themselves (isCheckPart), so it stays.
 */
export function isCheckOnlyAdvice(sentence: string, topics: Topic[]): boolean {
  const label = LABEL_RE.exec(sentence)?.[0] ?? "";
  const body = sentence.slice(label.length).replace(/[.!?]["'”)]*$/, "");
  const parts = body.split(ACTION_JOIN).map((p) => p.trim()).filter(Boolean);
  const hits = parts.filter((p) => topics.some((t) => t.re.test(p)));
  return hits.length > 0 && hits.every((p) => isCheckPart(p, topics));
}

/**
 * An action sentence with its clauses on missing data removed, or null when
 * none is left: "Operational advice: scale up ad spend and prep inventory …,
 * and introduce targeted weekend offers to revive Saturday volume." →
 * "Operational advice: introduce targeted weekend offers to revive Saturday volume."
 */
function actionClausesWithout(sentence: string, topics: Topic[]): string | null {
  const label = LABEL_RE.exec(sentence)?.[0] ?? "";
  const body = sentence.slice(label.length);
  const end = /[.!?]["'”)]*$/.exec(body)?.[0] ?? ".";
  const parts = body.replace(/[.!?]["'”)]*$/, "").split(ACTION_JOIN).map((p) => p.replace(CONNECTOR, "").trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const ok = parts.filter((p) => isActionSentence(p) && (!topics.some((t) => t.re.test(p)) || isCheckPart(p, topics)));
  if (!ok.length || ok.length === parts.length) return null;
  const text = ok.join("; ");
  const first = label ? text.charAt(0).toLowerCase() + text.slice(1) : text.charAt(0).toUpperCase() + text.slice(1);
  return `${label}${first}${end}`;
}

/**
 * Remove every action sentence that names a topic the brand cannot act on.
 * Paragraph breaks are kept. Returns the new text and one note per removal.
 */
export function stripUnsupportedActions(text: string, caps: Caps): { text: string; removed: string[] } {
  // ASK_RULEBOOK_LEGACY_PATCHES: unsupportedTopics vocab, ACTION_VERBS / ACTION_LABEL → rule advice_missing_data
  if (!legacyPatchesOn()) return { text, removed: [] };
  const topics = unsupportedTopics(caps);
  if (!topics.length || !text) return { text, removed: [] };
  const removed: string[] = [];
  const paragraphs = text.split(/\n{2,}/).map((p) => {
    const kept = sentences(p).flatMap((s) => {
      if (isActionSentence(s) && !GAP_RE.test(s)) {
        const hit = topics.find((t) => t.re.test(s));
        if (!hit) return [s];
        // kn-02: asking the owner to check their own stock listing or ads, quoting no such figure, stays
        if (isCheckOnlyAdvice(s, topics)) return [s];
        // batch-2 a10: only the clauses that need the missing data go; another action in the same
        // sentence on data the brand has ("…, and introduce weekend offers to revive Saturday") stays
        const kept = actionClausesWithout(s, topics);
        removed.push(`answer: removed an action on ${hit.name} data this brand does not have — "${kept ? s.slice(0, 200) : s}"`);
        return kept ? [kept] : [];
      }
      // an action clause after a statement of fact: only that clause goes (batch-1 f03)
      const parts = clauses(s);
      if (parts.length < 2) return [s];
      let dropped = false;
      const keep = parts.filter((c, k) => {
        if (k === 0) return true;
        const body = c.text.replace(CONNECTOR, "");
        if (!isActionSentence(body) || GAP_RE.test(body)) return true;
        const hit = topics.find((t) => t.re.test(body));
        if (!hit || isCheckOnlyAdvice(body, topics)) return true;
        removed.push(`answer: removed an action on ${hit.name} data this brand does not have — "${c.text.trim()}"`);
        dropped = true;
        return false;
      });
      if (!dropped) return [s];
      const end = /[.!?]["'”)]*$/.exec(s)?.[0] ?? ".";
      const text = keep.map((c, k) => (k === 0 ? c.text : `${c.sep}${c.text}`)).join("").replace(/[\s,;:—–-]+$/, "").replace(/[.!?]["'”)]*$/, "");
      return text.trim() ? [`${text}${end}`] : [];
    });
    return kept.join(" ");
  });
  if (!removed.length) return { text, removed };
  return { text: paragraphs.filter((p) => p.trim()).join("\n\n"), removed };
}

/** Follow-up questions that ask for data the brand does not have. */
export function filterUnsupportedFollowUps(followUps: string[], caps: Caps): { followUps: string[]; removed: string[] } {
  // ASK_RULEBOOK_LEGACY_PATCHES: unsupportedTopics vocab → rule advice_missing_data
  if (!legacyPatchesOn()) return { followUps, removed: [] };
  const topics = unsupportedTopics(caps);
  if (!topics.length) return { followUps, removed: [] };
  const removed: string[] = [];
  const kept = followUps.filter((f) => {
    const hit = topics.find((t) => t.re.test(f));
    if (hit) removed.push(`followUps: removed a follow-up on ${hit.name} data this brand does not have — "${f}"`);
    return !hit;
  });
  return { followUps: kept, removed };
}

/** True when some sentence of `text` tells the owner to act. */
export function hasActionSentence(text: string): boolean {
  return text.split(/\n{2,}/).some((p) => sentences(p).some(isActionSentence));
}

const NUMBER_WORDS = ["", "", "two", "three", "four", "five"];

/** "Category" → "categories", "SKU" → "SKUs", "Product" → "products"; null for a date or an unknown noun. */
function pluralNoun(header: string): string | null {
  const h = header.trim().toLowerCase();
  if (/\b(date|day|week|month|hour|period)\b/.test(h)) return null;
  if (h === "sku" || h === "skus") return "SKUs";
  if (/^categor(y|ies)$/.test(h)) return "categories";
  if (/^(product|item|collection|brand|vendor|channel|city|state|region|customer)s?$/.test(h)) return `${h.replace(/s$/, "")}s`;
  return null;
}

/**
 * 5-Oct-2026 (issue check): the old fallback close, "Next, compare these
 * figures with the same period last month to see whether the pattern holds.",
 * was code writing boilerplate — Jev scored it 0.91 as a generic next step,
 * and it often followed an answer that had just compared periods. The close
 * is now a question the owner can ask about THIS answer: the first follow-up
 * the brand's data can answer (written from the same figures), else, when
 * the answer compared periods, a settle-and-recheck step, else a comparison
 * question about the answer's own subject.
 */
/** batch-2 f03: the next step when the answer already compared two periods and no follow-up fits. */
const SETTLE_CLOSE = "Next, check whether the pattern holds as more days of data come in.";
/** No follow-up and no comparison yet: the comparison, asked about this answer. */
const COMPARE_CLOSE = 'Next, ask: "How does this compare with the same period last month?"';
/** The answer already compares periods: its window line names a comparison, or its prose does. */
const COMPARED_RE =
  /\bcompared (?:with|to)\b|\bvs\.?\s|\bversus\b|\b(?:prior|previous|preceding) (?:\d+[- ])?(?:days?|weeks?|months?|period)\b|\bsame period last\b|\bmonth[- ]over[- ]month\b|\bweek[- ]over[- ]week\b|\b(?:up|down|rose|fell|grew|declined|increased|decreased)\b(?:[^.]|\.\d){0,30}\bfrom\b/i;

/** The first follow-up the brand's data can answer, as a "Next, ask" close; null when none. */
function followUpQuestion(followUps: string[] | undefined, caps: Caps): string | null {
  const topics = unsupportedTopics(caps);
  const next = (followUps ?? []).map((f) => f.trim()).find((f) => f && !topics.some((t) => t.re.test(f)));
  return next ? `Next, ask: "${/[?.!]$/.test(next) ? next : `${next}?`}"` : null;
}

/**
 * The next step when no ranked rows can ground one (batch-2 f03, a03): a
 * follow-up the brand's data can answer first; never the comparison the
 * answer already made.
 */
export function neutralClose(result: Pick<AskResult, "answer" | "followUps">, caps: Caps): string {
  const answer = typeof result.answer === "string" ? result.answer : "";
  const asked = followUpQuestion(result.followUps, caps);
  if (asked) return asked;
  return COMPARED_RE.test(answer) ? SETTLE_CLOSE : COMPARE_CLOSE;
}

/** Code-built lines that close an answer (window, convention, counted-as, data-as-of): the close goes before them. */
const CODE_LINE_RE = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;

/** `close` appended to the answer's prose, before any code-built lines at its end. */
export function withClose(answer: string, close: string): string {
  const paras = answer.split(/\n{2,}/);
  let at = paras.length;
  while (at > 1 && CODE_LINE_RE.test(paras[at - 1]!.trim())) at--;
  paras[at - 1] = `${paras[at - 1]!.trimEnd()} ${close}`.trim();
  return paras.join("\n\n");
}

/**
 * The entities an owner can promote: what a "push these" action may name.
 * Everything else a row can be (a day, a channel, a customer type, a store)
 * gets a follow-up question instead — "push 07-20, 07-27 and 07-24" came from
 * a by-date chart (kn-01, 5-Oct-2026).
 */
const PROMOTABLE_ENTITIES = ["sku", "product"] as const;

/** "Product Title" → "product_title", "SKUs" → "skus". */
function dimensionKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Whether rows keyed by this dimension (a semantic-layer column such as
 * "category", or a table header naming one: "Product Title", "SKU",
 * "Categories") are merchandise the owner can promote. Read from the entity
 * graph, not a word list: the promotable entities' names and key aliases, and
 * the descriptive string / enum columns of their home tables (dim_sku,
 * product_facts: sku_name, product_title, category, subcategory, price_band,
 * …). A date column, another entity's key, or a dimension the semantic layer
 * does not place on a product is not promotable.
 */
export function isPromotableDimension(name: string | null | undefined): boolean {
  if (!name) return false;
  const key = dimensionKey(name);
  if (!key) return false;
  const singular = key.replace(/ies$/, "y").replace(/s$/, "");
  const candidates = new Set([key, singular, `${singular}_id`]);
  const g = getEntityGraph();
  for (const entity of PROMOTABLE_ENTITIES) {
    const home = g.entities[entity];
    if (!home) continue;
    if (candidates.has(entity) || home.aliases.some((a) => candidates.has(a))) return true;
    for (const c of tableColumns(home.table).values()) {
      if (!candidates.has(c.name)) continue;
      if (c.key === "primary") return true;
      if (!c.key && (c.type === "string" || c.type === "enum")) return true;
    }
  }
  return false;
}

/** The one dimension a chart's points are keyed by: the breakdown column, or the only dimension the executed calls grouped by. */
function chartDimension(result: Partial<Pick<AskResult, "entityDimension" | "lastMetricCalls">>): string | null {
  if (result.entityDimension) return result.entityDimension;
  const dims = new Set((result.lastMetricCalls ?? []).flatMap((c) => c.dimension ?? []));
  return dims.size === 1 ? [...dims][0]! : null;
}

/**
 * The next step when the rows are not something to push (a date series, a
 * channel split): the first follow-up the brand's data can answer, asked as a
 * question — it was written from the same figures — else neutralClose.
 */
export function followUpClose(result: Partial<Pick<AskResult, "answer" | "followUps">>, caps: Caps): string {
  return followUpQuestion(result.followUps, caps) ?? neutralClose({ answer: result.answer ?? "", followUps: [] }, caps);
}

const SHORT_MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-09-01" → "1 Sep"; anything else as it is. */
function dayMonth(iso: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${Number(m[2])} ${SHORT_MONTH[Number(m[1]) - 1]}` : iso;
}
/** "1 Sep" … "6 Sep" → "1–6 Sep"; across months "30 Aug–2 Sep". */
function dayRange(a: string, b: string): string {
  const [x, y] = [dayMonth(a), dayMonth(b)];
  if (x === y) return x;
  const [dx, mx] = x.split(" ");
  const [dy, my] = y.split(" ");
  return mx && mx === my ? `${dx}–${dy} ${my}` : `${x}–${y}`;
}
const rupees = (n: number) => `₹${Number.isInteger(n) ? n.toLocaleString("en-IN") : n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/**
 * The next step a definite lever reading points to (RCA LEVERS, kn-02,
 * 5-Oct-2026: "Restock or relist Jigsaw Puzzle Chibi CP immediately." was
 * removed and replaced by a generic follow-up question). Every figure is the
 * block's own. Null for demand-fell-everywhere / no-clear-lever, or when the
 * figures a reading needs are missing: the caller keeps today's close.
 */
export function leverClose(levers: LeverReading[] | null | undefined): string | null {
  for (const l of levers ?? []) {
    const who = l.member.key;
    const v = l.volume;
    switch (l.reading) {
      case "stopped-selling": {
        if (!v.zeroRun) continue;
        const when = v.zeroRunStart && v.zeroRunEnd ? ` on ${dayRange(v.zeroRunStart, v.zeroRunEnd)}` : ` in ${dayRange(l.current.start, l.current.end)}`;
        return `Check whether ${who} was in stock and listed${when}: it sold on ${v.daysSoldPrior} of ${v.daysPrior} days before, then had no sale from any source for ${v.zeroRun} days at an unchanged price.`;
      }
      case "price-moved": {
        if (!l.price) continue;
        const pct = `${l.price.changePct > 0 ? "+" : ""}${l.price.changePct}%`;
        return `Review ${who}'s price change (${rupees(l.price.prior)} → ${rupees(l.price.current)}, ${pct}) against its volume.`;
      }
      case "one-source-fell": {
        const src = l.demand?.fellMost;
        const row = src ? l.demand!.rows.find((r) => r.key === src) : undefined;
        if (!src || !row) continue;
        return `Look at ${src}, the source that fell for ${who} (${row.prior} → ${row.current}).`;
      }
      case "returned": {
        // back on sale after a gap: regained volume, not new (RCA "returned", cause-eligible)
        const since = v.firstSale ?? v.resumedOn;
        if (!since || !v.lastSaleBefore) continue;
        return `${who} is back on sale since ${dayMonth(since)} after no sale since ${dayMonth(v.lastSaleBefore)}, so this volume is regained, not new: keep it in stock and check what else ran out.`;
      }
      case "launched": {
        if (!v.firstSale) continue;
        return `${who} is new (first sale ${dayMonth(v.firstSale)}); judge it on its own volume, not against the prior window.`;
      }
      default:
        continue;
    }
  }
  return null;
}

/**
 * A closing action built only from the answer's own rows — tableData (first
 * text column = the entity, first all-numeric column = the measure) or
 * chartData — which the validator has already traced to executed results.
 * Only when the rows are merchandise the owner can promote
 * (isPromotableDimension: a product, SKU, category …), the top two to five by
 * that measure, named, no new figures:
 *   "This week, push DIY kits, Candles and Bags, the top three categories by net sales here."
 * Rows of any other dimension (dates, channels, customer types, or a chart
 * whose dimension is not known) get a grounded follow-up question instead
 * (followUpClose); no ranked rows, or a sentence naming data the brand lacks,
 * get a neutral next step.
 */
export function groundedClose(
  result: Pick<AskResult, "tableData" | "chartData" | "chartSeries"> &
    Partial<Pick<AskResult, "answer" | "followUps" | "entityDimension" | "lastMetricCalls">> & {
      /** The RCA investigation's lever readings (Investigation.levers), directly or on the result's investigation. */
      investigation?: { levers?: LeverReading[] } | null;
      levers?: LeverReading[];
    },
  caps: Caps,
): string {
  // kn-02 (5-Oct-2026): a definite lever reading is the next step, in the block's own figures
  const lever = leverClose(result.levers ?? result.investigation?.levers);
  if (lever) return lever;
  const NEUTRAL_CLOSE = neutralClose({ answer: result.answer ?? "", followUps: result.followUps ?? [] }, caps);
  let ranked: { label: string; value: number }[] = [];
  let noun: string | null = null;
  let measure: string | null = null;
  let promotable = false;

  const rows = Array.isArray(result.tableData) ? result.tableData : [];
  if (rows.length) {
    const cols = Object.keys(rows[0] ?? {}).filter((k) => !k.startsWith("_"));
    const entity = cols.find((c) => rows.every((r) => typeof r[c] === "string"));
    const metric = cols.find((c) => c !== entity && rows.every((r) => typeof r[c] === "number"));
    if (entity && metric) {
      promotable = isPromotableDimension(entity);
      noun = pluralNoun(entity);
      measure = metric;
      ranked = rows
        .filter((r) => !TOTAL_LABEL_RE.test(String(r[entity])) && !/^total$/i.test(String(r[entity]).trim()))
        // the built table's remainder ("343 other products") and tied rows are not one entity (batch-1 f03)
        .filter((r) => !/^\d[\d,]* other\b/i.test(String(r[entity]).trim()) && !/\btied at\b/i.test(String(r["Note"] ?? "")))
        .map((r) => ({ label: String(r[entity]).trim(), value: r[metric] as number }));
    }
  } else if (Array.isArray(result.chartData) && result.chartData.length) {
    const dimension = chartDimension(result);
    promotable = isPromotableDimension(dimension);
    noun = dimension ? pluralNoun(dimension.replace(/_id$/, "")) : null;
    ranked = result.chartData
      .filter((p) => typeof p.value === "number" && !TOTAL_LABEL_RE.test(String(p.label)))
      .map((p) => ({ label: String(p.label).trim(), value: p.value }));
    measure = result.chartSeries?.[0] ?? null;
  }

  ranked = ranked.filter((r) => r.label && Number.isFinite(r.value));
  // Retest-b9 J11: rows the table already ranks smallest first (days to 100 units, fastest first) are read in
  // the table's order and named as its lowest — "push the top three" named the three SLOWEST launches.
  // Otherwise the largest first, as before. The rank word follows the order the rows were taken in.
  const vals = ranked.map((r) => r.value);
  const ascending = vals.length >= 3 && vals[0]! < vals.at(-1)! && vals.every((v, i) => i === 0 || v >= vals[i - 1]!);
  if (!ascending) ranked = ranked.sort((a, b) => b.value - a.value);
  const n = Math.min(ranked.length, 3);
  if (n < 2) return NEUTRAL_CLOSE;
  if (!promotable) return followUpClose(result, caps);
  const names = ranked.slice(0, n).map((r) => r.label);
  const what = [`the ${ascending ? "lowest" : "top"} ${NUMBER_WORDS[n]}`, noun, measure ? `by ${measure.trim().toLowerCase()}` : null].filter(Boolean).join(" ");
  const sentence = ascending ? `This week, look into ${joinList(names)}, ${what} here.` : `This week, push ${joinList(names)}, ${what} here.`;
  if (unsupportedTopics(caps).some((t) => t.re.test(sentence))) return NEUTRAL_CLOSE;
  return sentence;
}

// ── Dictionary and lineage: only what the brand's data feeds ─────────────────

/**
 * A lineage view (resolveLineage) with every node the brand cannot feed
 * removed. Net Sales was showing stock-out rate, gross profit and capital in
 * stock as its drivers for a brand with none of them. Legacy: isAvailable is
 * always true, so nothing is removed.
 */
export function availableLineage<T extends { table: string; name: string }>(
  lineage: { explainedBy: T[]; explains: T[] },
  isAvailable: (key: string) => boolean,
): { explainedBy: T[]; explains: T[] } {
  const ok = (n: T) => isAvailable(`${n.table}.${n.name}`);
  return { explainedBy: lineage.explainedBy.filter(ok), explains: lineage.explains.filter(ok) };
}

/** Dictionary entries the brand's data feeds (the Ask dictionary context and its count). */
export function availableDictionaryEntries<T extends { metricTable: string; metricName: string }>(
  entries: T[],
  isAvailable: (key: string) => boolean,
): T[] {
  return entries.filter((e) => isAvailable(`${e.metricTable}.${e.metricName}`));
}

/**
 * Whether a semantic-layer table belongs on GET /api/semantic-layer: one with
 * available metrics does; one with no metrics at all (a dimension table) does
 * unless capabilities.json marks the table (or its real source) absent —
 * native_session_funnel_hourly was listed for a brand with no sessions.
 */
export function tableListed(
  table: { name: string; realSource?: string | null; metrics: unknown[] },
  availableMetrics: number,
  caps: Caps,
): boolean {
  if (table.metrics.length > 0) return availableMetrics > 0;
  if (!caps) return true;
  const absent = caps.tables?.[table.name] === false || (table.realSource != null && caps.tables?.[table.realSource] === false);
  return !absent;
}

// Unblocker codes → plain words live in lib/unblocker-words.ts (parseCapabilities applies them).
export { plainUnblocker, UNBLOCKER_CODES } from "../../lib/unblocker-words.js";

// ── 3. "Network" wording for a one-online-store brand ────────────────────────

/** "Network Net Sales" → "Net Sales" (a header stays title case); "Network sales" → "Net sales". */
function keepCase(match: string, replacement: string): string {
  if (!replacement || !/^[A-Z]/.test(match)) return replacement;
  const words = match.split(/[\s-]+/).filter(Boolean);
  if (words.length > 1 && words.every((w) => /^[A-Z]/.test(w))) {
    return replacement.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  return replacement.charAt(0).toUpperCase() + replacement.slice(1);
}

const WORDING: [RegExp, string][] = [
  [/\bnetwork[- ]level (?:net )?sales\b/gi, "net sales"],
  [/\bnetwork(?:[- ]wide)? net sales\b/gi, "net sales"],
  [/\bnetwork(?:[- ]wide)? sales\b/gi, "net sales"],
  [/\bnetwork[- ]level\b/gi, "overall"],
  [/\bnetwork[- ]wide\b/gi, "overall"],
  [/\bnetwork totals?\b/gi, "total"],
  [/\s*\bacross (?:the )?(?:whole |entire )?network\b/gi, ""],
  [/\s*\bacross (?:all |the |your |our |every )?(?:\d+ )?(?:high[- ]traffic |physical |offline )?stores\b/gi, ""],
  [/\s*\bin (?:all |every )(?:the |your |our )?stores\b/gi, ""],
  [/\bfor the network\b/gi, "in total"],
  [/\bthe network's\b/gi, "the store's"],
  [/\bthe network\b/gi, "the business"],
  [/\bnetwork\b/gi, "total"],
];

/** Rewrite "network" / "stores" wording for a brand with no physical stores. Unchanged otherwise. */
export function neutralizeNetworkWording(text: string, caps: Caps): string {
  if (!caps || flag(caps, "has_physical_stores") || !text) return text;
  let out = text;
  for (const [re, rep] of WORDING) out = out.replace(re, (m) => keepCase(m.trimStart(), rep));
  return out.replace(/[ \t]{2,}/g, " ").replace(/\s+([.,;:])/g, "$1");
}

/**
 * The sales words of the brand (lib/board-grammar sales-vocabulary.ts): a
 * brand with no physical stores (`has_physical_stores` false — the same
 * `noStores` condition the boards read) says orders and AOV, never the
 * chain's bills and average bill value. 5-Oct-2026: a PilotStore follow-up
 * read "What is the average bill value by hour of the day?". Legacy and
 * store brands: unchanged.
 */
const BILL_WORDING: [RegExp, (v: SalesVocabulary) => string][] = [
  [/\baverage bill(?: value| size| amount)?\b/gi, (v) => v.avgOrderLower],
  [/\bavg\.? bill(?: value)?\b/gi, (v) => v.avgOrderLower],
  [/\bbill value\b/gi, (v) => v.avgOrderLower],
  [/\bbill counts?\b/gi, (v) => `${v.ordersLower.replace(/s$/, "")} count`],
  [/\bbills\b/gi, (v) => v.ordersLower],
  [/\bbill\b/gi, (v) => v.ordersLower.replace(/s$/, "")],
];

export function salesWording(text: string, caps: Caps): string {
  if (!caps || flag(caps, "has_physical_stores") || !text) return text;
  const v = salesVocabulary(true);
  let out = text;
  for (const [re, to] of BILL_WORDING) {
    const word = to(v);
    // a capitalised word keeps its capital ("Bills" → "Orders"); AOV is always upper case
    out = out.replace(re, (m) => (/^[A-Z]/.test(m) && /^[a-z]/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word));
  }
  return out;
}

/**
 * The data snapshot's headline labels (pipeline-steps.ts v4NetworkSection).
 * Legacy and multi-store brands keep the NETWORK headings byte for byte.
 */
export function snapshotHeadings(caps: Caps): { latest: string; daily: string; salesLabel: string; storeLines: boolean } {
  if (!caps || flag(caps, "has_physical_stores")) {
    return {
      latest: "NETWORK — MOST RECENT DAY (v4 — the same numbers the Sales board shows; includes online)",
      daily: "NETWORK DAILY SALES (most recent last)",
      salesLabel: "Total sales",
      storeLines: true,
    };
  }
  return {
    // ASK_CONTEXT_HYGIENE (fix 5, po): "the online store" read as the whole business beside a context
    // that splits it by channel; the total is every order in the data, all sales channels.
    latest: contextHygieneOn()
      ? "TOTAL — MOST RECENT DAY (every order in the data, all sales channels; the same numbers the Sales board shows)"
      : "TOTAL — MOST RECENT DAY (the online store; the same numbers the Sales board shows)",
    daily: "DAILY NET SALES (most recent last)",
    salesLabel: "Net sales",
    storeLines: false,
  };
}

const TOTAL_LABEL_RE = /^\s*(?:the )?(?:network|all stores)(?: total)?\s*$/i;

/**
 * Apply capability honesty to a finished answer: closing actions, follow-ups,
 * and (no physical stores) the network wording in the prose, the table
 * headers, a total row's label, chart labels and series, and the card text.
 * Mutates `result`; returns notes for result.iterations.stripped. No-op in
 * legacy mode.
 */
export function applyCapabilityHonesty(result: AskResult, caps: Caps): string[] {
  if (!caps || result.failed) return [];
  const notes: string[] = [];
  const word = (s: string) => neutralizeNetworkWording(s, caps);

  if (typeof result.answer === "string" && result.answer) {
    const stripped = stripUnsupportedActions(result.answer, caps);
    notes.push(...stripped.removed);
    // The close was the only action and it went: put back one grounded in the
    // answer's own rows (or a neutral next step) — never end with nothing.
    if (evidenceCloseOn()) {
      // ASK_EVIDENCE_CLOSE (fix 3): decided structurally, never from an advice verb list (the
      // Jev-vs-code eval, 6-Oct: ACTION_VERBS misses "Stock the fast-moving…", "Bump up …").
      // Something was removed → the evidence close goes back, unless the answer already ends with
      // it verbatim; with no evidence in the executed record, nothing goes back.
      if (stripped.removed.length) {
        const close = evidenceCloseForResult({ ...result, answer: stripped.text }, caps);
        if (close && !stripped.text.includes(close)) {
          stripped.text = withClose(stripped.text, close);
          notes.push(`answer: closing action replaced with the evidence close — "${close}"`);
        } else if (!close) {
          notes.push("answer: closing action removed; the executed record holds no evidence for another");
        }
      }
    } else if (stripped.removed.length && !hasActionSentence(stripped.text)) {
      const close = groundedClose({ ...result, answer: stripped.text }, caps);
      stripped.text = withClose(stripped.text, close);
      notes.push(`answer: closing action replaced with one on available data — "${close}"`);
    }
    const worded = word(stripped.text);
    if (worded !== stripped.text) notes.push("answer: network wording replaced for a brand with no physical stores");
    result.answer = worded;
  }
  if (Array.isArray(result.followUps) && result.followUps.length) {
    const f = filterUnsupportedFollowUps(result.followUps, caps);
    notes.push(...f.removed);
    const worded = f.followUps.map((q) => salesWording(word(q), caps));
    if (worded.some((q, i) => q !== word(f.followUps[i]!))) notes.push("followUps: sales words in the brand's vocabulary (AOV, orders)");
    result.followUps = worded;
  }
  if (flag(caps, "has_physical_stores")) return notes;

  if (Array.isArray(result.tableData) && result.tableData.length) {
    result.tableData = result.tableData.map((row) => {
      const out: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(row)) {
        const key = k.startsWith("_") ? k : word(k);
        out[key] = typeof v === "string" && TOTAL_LABEL_RE.test(v) ? "Total" : v;
      }
      return out;
    });
  }
  if (Array.isArray(result.chartData)) {
    for (const p of result.chartData) if (typeof p.label === "string" && TOTAL_LABEL_RE.test(p.label)) p.label = "Total";
  }
  if (Array.isArray(result.chartSeries)) result.chartSeries = result.chartSeries.map(word);
  if (result.card) {
    const card = result.card as unknown as Record<string, unknown>;
    for (const k of ["title", "headline"]) if (typeof card[k] === "string") card[k] = word(card[k] as string);
  }
  return notes;
}
