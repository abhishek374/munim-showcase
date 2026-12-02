/**
 * The owner's text carries the business, not the engine (founder, 5-Oct-2026,
 * Munim Ask batch-2 on PilotStore, data to 1 Oct 2026). Pure: text in, text out.
 *
 *   1. stripEngineNotes — how the engine computed a figure ("calculated
 *      directly from raw sales rows via a two-stage rollup, which differs in
 *      scale from the standard SKU dictionary metric", a07; "aggregated from
 *      sales_sku_day line items as an ad-hoc summary") is working-section
 *      material: the clause goes when it carries no figure, the sentence goes
 *      when nothing in it is a figure. "How this was calculated" already shows
 *      the measure, its definition and its steps (working-detail.ts).
 *   2. ownerLabels — data labels the owner should not read as written: the
 *      exporter's return source "GoKwik tag" reads "GoKwik".
 *   3. gokwikReturnsLine — a returns answer for a brand whose refunds GoKwik
 *      makes outside Shopify (capabilities.json says so on the returns
 *      metrics) says what those rows are: the tagged order's value, not a
 *      recorded refund amount, dated when the order was last updated.
 *
 * Code-built lines at the end of an answer (Window:, Convention:, Counted as:,
 * the data-as-of note) are never touched.
 */
import type { BrandCapabilities } from "@workspace/board-grammar";
import type { MetricResult } from "./metric-tool.js";
import { legacyPatchesOn } from "./rulebook-config.js";

/** Engine vocabulary: how a figure was computed, never what it is. */
const ENGINE_WORDS =
  /\b(?:two[- ]stage|roll-?ups?|(?:sku|metric) dictionary|dictionary metrics?|standard metric|registered metrics?|verified metrics?|proposed metrics?|ad[- ]hoc|raw ?spec|pre-?aggregat\w*|derived (?:query|table|formula)|semantic layer|raw (?:sales |order )?rows|line[- ]item rows|raw sums?|(?:order|sales|bill)[- ]line records|computed directly|calculated directly)\b/i;
/** A table or column name (sales_sku_day, net_sales_inr): never owner text. */
const IDENTIFIER = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;
const engineWorded = (s: string) => ENGINE_WORDS.test(s) || IDENTIFIER.test(s);
const hasFigure = (s: string) => /[₹\d]/.test(s);

/** Code-built lines (window, convention, counted-as, definition, data as of): left as they are. */
export const CODE_LINE_RE = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;

/** Sentences, keeping decimals ("₹4.15L") and abbreviations intact. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/).filter((s) => s.trim());
}

/** The clauses an engine note hides in: after a spaced dash, a semicolon, or ", which / calculated / computed …". */
const NOTE_JOIN = /\s+[—–]\s+|;\s+|,\s+(?=(?:which|calculated|computed|aggregated|derived|built|based on|using|via|drawn|pulled|taken)\b)/gi;

/** A sentence about what the data cannot do is the owner's business: never cut. */
const GAP = /\b(?:not available|unavailable|cannot|can't|isn't|aren't|not (?:connected|recorded|synced|pulled|reliable|tracked|captured)|no data|missing)\b/i;

function withoutEngineClauses(sentence: string): { text: string; cut: string[] } {
  if (!engineWorded(sentence) || GAP.test(sentence)) return { text: sentence, cut: [] };
  const end = /[.!?]["'”)]*$/.exec(sentence)?.[0] ?? "";
  const body = end ? sentence.slice(0, -end.length) : sentence;
  const parts: { text: string; sep: string }[] = [];
  let at = 0;
  let sep = "";
  for (const m of body.matchAll(NOTE_JOIN)) {
    parts.push({ text: body.slice(at, m.index), sep });
    sep = m[0];
    at = m.index! + m[0].length;
  }
  parts.push({ text: body.slice(at), sep });
  // a figure-free sentence that is all engine note goes whole
  if (!hasFigure(sentence) && (parts.length === 1 || engineWorded(parts[0]!.text))) return { text: "", cut: [sentence.trim()] };
  const cut: string[] = [];
  const kept = parts.filter((p, k) => {
    if (k === 0 || !engineWorded(p.text) || hasFigure(p.text)) return true;
    cut.push(p.text.trim());
    return false;
  });
  if (!cut.length) return { text: sentence, cut: [] };
  const text = kept.map((p, k) => (k === 0 ? p.text : `${p.sep}${p.text}`)).join("").replace(/[\s,;:—–-]+$/, "");
  return { text: `${text}${end || "."}`, cut };
}

/**
 * Batch-3 f03: how this turn's fetching went ("product-level sales were not gathered in this pass",
 * "Ask again and I will fetch …") is never the owner's text — the sentence goes whole, figure or not.
 */
const FETCH_NOTE =
  /\b(?:(?:not|weren't|wasn't) (?:gathered|fetched|pulled|computed|retrieved|queried) (?:in|during|for) this (?:pass|run|turn|round)|in this pass\b|ask (?:me )?again and I(?:'ll| will)|I (?:will|'ll) (?:fetch|pull|gather|query)\b|(?:were|was) (?:only )?(?:fetched|gathered|pulled) (?:here|so far|this time))/i;

/**
 * The answer with its engine notes removed (batch-2 a07). Paragraphs that are
 * code-built lines are left as they are. Returns what was cut, for the log.
 */
export function stripEngineNotes(answer: string): { answer: string; removed: string[] } {
  // ASK_RULEBOOK_LEGACY_PATCHES: ENGINE_WORDS, IDENTIFIER, FETCH_NOTE, NOTE_JOIN → rule internal_jargon
  if (!answer || !legacyPatchesOn()) return { answer, removed: [] };
  const removed: string[] = [];
  const paras = answer.split(/\n{2,}/).map((para) => {
    if (CODE_LINE_RE.test(para.trim())) return para;
    const out = sentences(para).map((s) => {
      if (FETCH_NOTE.test(s)) {
        removed.push(s.trim());
        return "";
      }
      const r = withoutEngineClauses(s);
      removed.push(...r.cut);
      return r.text;
    });
    return out.filter((s) => s.trim()).join(" ");
  });
  if (!removed.length) return { answer, removed };
  const kept = paras.filter((p) => p.trim()).join("\n\n");
  // Never strip an answer to nothing (release check, 5-Oct-2026): a reply that
  // was all engine wording is better said with a technical word than not said.
  if (!kept.trim()) return { answer, removed: [] };
  return { answer: kept, removed };
}

// ── 2. data labels in owner words ────────────────────────────────────────────

/** Exporter labels → the owner's words (founder, 5-Oct-2026: "GoKwik tag" reads "GoKwik"). */
const LABELS: [RegExp, string][] = [[/\bGoKwik tag\b(?!ged)/g, "GoKwik"]];

export function ownerLabel(text: string): string {
  let out = text;
  for (const [re, to] of LABELS) out = out.replace(re, to);
  return out;
}

/** The labels applied to the answer, its table cells and its chart labels (mutates). */
export function applyOwnerLabels(result: { answer: string; tableData?: Record<string, unknown>[] | null; chartData?: { label: string }[] | null }): void {
  result.answer = ownerLabel(result.answer);
  if (Array.isArray(result.tableData)) {
    for (const row of result.tableData) for (const [k, v] of Object.entries(row)) if (typeof v === "string") row[k] = ownerLabel(v);
  }
  if (Array.isArray(result.chartData)) for (const p of result.chartData) if (typeof p.label === "string") p.label = ownerLabel(p.label);
}

// ── 2b. the anomaly gate's verdict in owner words ────────────────────────────

/** The gate's verdict sentence (anomaly-gate.ts localizedContractLine / evidenceAnswer, or a model copying its prompt). */
const GATE_VERDICT_RE = /\b(?:within|outside|beyond) (?:its|the) normal range\b/i;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const isoWords = (iso: string, withYear = true) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}${withYear ? ` ${iso.slice(0, 4)}` : ""}`;

function plainVerdictSentence(s: string): string {
  return s
    .replace(/\b(WITHIN|OUTSIDE|BEYOND)\b/g, (m) => m.toLowerCase())
    .replace(/\s+from (?:bill|order|sales) lines\b/gi, "")
    .replace(/\s*\((?:₹|INR|%|#)\)/g, "")
    .replace(/(?:\s+overall)?\s+over (\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2})/g, (_m, a: string, b: string) => ` for ${isoWords(a, a.slice(0, 4) !== b.slice(0, 4))} – ${isoWords(b)}`)
    .replace(/(?:\s+overall)?\s+on (\d{4}-\d{2}-\d{2})\b/g, (_m, a: string) => ` on ${isoWords(a)}`)
    .replace(/\bobserved at\s+/gi, "at ")
    .replace(/\bvs\.? expected\b/gi, "against an expected")
    .replace(/\bnoise band ±/gi, "normal range ±");
}

/**
 * 5-Oct-2026 (issue check, internal_jargon — fix3 / fix5 J17): the anomaly
 * gate's verdict reached the owner as the engine writes it, "Net Sales from
 * bill lines (₹) overall over 2026-09-01 → 2026-09-30 was WITHIN its normal
 * range: ₹14.6L vs expected ₹12.0L (+21.6%; noise band ±49.7%)". The
 * sentence is rewritten in owner words — the measure's name without its
 * source and unit tag, the dates in words, no capitals, "normal range" not
 * "noise band" — and every figure kept: "Net Sales for 1 Sep – 30 Sep 2026
 * was within its normal range: ₹14.6L against an expected ₹12.0L (+21.6%;
 * normal range ±49.7%)". The verdict phrase stays, so the localized-contract
 * check and gateLeadRepair still find it. Code-built lines are not touched;
 * text without a verdict comes back unchanged. (anomaly-gate.ts, which
 * builds the line and the prompt the model copies, belongs to another
 * workstream this week; the wording is fixed here, on the way out.)
 */
export function plainGateVerdict(answer: string): string {
  // ASK_RULEBOOK_LEGACY_PATCHES: the anomaly-gate wording → rules internal_jargon / answer_first
  if (!legacyPatchesOn()) return answer;
  if (!answer || !GATE_VERDICT_RE.test(answer)) return answer;
  return answer
    .split(/\n{2,}/)
    .map((para) => (CODE_LINE_RE.test(para.trim()) || !GATE_VERDICT_RE.test(para) ? para : sentences(para).map((s) => (GATE_VERDICT_RE.test(s) ? plainVerdictSentence(s) : s)).join(" ")))
    .join("\n\n");
}

// ── 3. returns GoKwik made outside Shopify ───────────────────────────────────

/** A call that reads returns / refunds (fact_returns, fact_order.returns, a formula over fact_returns). */
function readsReturns(call: MetricResult["call"]): boolean {
  if (call.table === "fact_returns") return true;
  if (call.metric && /return|refund/i.test(call.metric) && !/returning/i.test(call.metric)) return true;
  if (call.rawSpec?.table === "fact_returns") return true;
  if (call.derived) return JSON.stringify(call.derived.query).includes('"fact_returns"');
  return false;
}

/** True when the brand's exporter says some returns are GoKwik refunds Shopify never recorded. */
export function hasGokwikReturns(caps: BrandCapabilities | null | undefined): boolean {
  return Object.entries(caps?.metrics ?? {}).some(([k, m]) => /return|refund/i.test(k) && /gokwik/i.test(m.note ?? ""));
}

export const GOKWIK_RETURNS_LINE =
  "Returns: since checkout moved to GoKwik, refunds are made in GoKwik, outside Shopify, so these returns are the orders GoKwik tagged as refunded — the amount is the tagged order's value, not a recorded refund amount, and the date is when the order was last updated.";

/**
 * The day the brand's GoKwik refunds start (batch-3: the d2c exporter's `since` on its returns
 * metrics — the first GoKwik-gateway order or GoKwik-tagged return; 2026-08-05 for PilotStore).
 * Null when the export does not say (an older folder): the line then reads as in batch 2.
 */
export function gokwikReturnsSince(caps: BrandCapabilities | null | undefined): string | null {
  const days = Object.entries(caps?.metrics ?? {})
    .filter(([k, m]) => /return|refund/i.test(k) && /gokwik/i.test(m.note ?? "") && m.since)
    .map(([, m]) => m.since!)
    .sort();
  return days[0] ?? null;
}

type Span = { start: string; end: string };
type LooseSpan = { start?: string | null; end?: string | null };
type ReturnsResult = Pick<MetricResult, "call" | "status"> & { window?: LooseSpan | null; compareWindow?: LooseSpan | null };

/** Every window a returns figure of this turn covers: the calls' own and compared windows, and the investigation's ("A → B vs C → D"). */
function returnsWindows(gathered: ReturnsResult[], investigation?: { window?: string | null } | null): Span[] {
  const out: Span[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || !readsReturns(r.call)) continue;
    for (const w of [r.window, r.compareWindow]) if (w?.start && w.end) out.push({ start: w.start, end: w.end });
  }
  for (const m of (investigation?.window ?? "").matchAll(/(\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2})/g)) out.push({ start: m[1]!, end: m[2]! });
  return out;
}

/** A returns figure of this turn compares with a period that starts before the GoKwik switch. */
function crossesSwitch(gathered: ReturnsResult[], caps: BrandCapabilities | null | undefined, investigation?: { window?: string | null } | null): boolean {
  if (!hasGokwikReturns(caps)) return false;
  const since = gokwikReturnsSince(caps);
  const spans = returnsWindows(gathered, investigation);
  if (!since) return spans.length > 1;
  return spans.some((w) => w.start < since) && spans.some((w) => w.end >= since);
}

const DAY_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayWords = (iso: string) => `${Number(iso.slice(8, 10))} ${DAY_MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;

/**
 * The one line a returns answer carries for a brand whose refunds GoKwik makes
 * (the coordinator's note, 5-Oct-2026: PilotStore moved its gateway to GoKwik in
 * early Aug 2026; the last Shopify refund is 25 Aug). Batch-3: with the
 * exporter's `since`, the line names the day and is shown only when a returns
 * window ends on or after it; a comparison with a period before it says the
 * change is partly the change of source. Null when no returns call ran, the
 * brand has no GoKwik refunds, every returns window ends before the switch,
 * or the answer already says it.
 */
export function gokwikReturnsLine(
  gathered: ReturnsResult[],
  answer: string,
  caps: BrandCapabilities | null | undefined,
  investigation?: { window?: string | null } | null,
): string | null {
  if (!hasGokwikReturns(caps)) return null;
  if (!gathered.some((r) => r.status === "ok" && readsReturns(r.call))) return null;
  if (/GoKwik[- ]tagged|tagged (?:as )?refunded|tagged order/i.test(answer)) return null;
  const since = gokwikReturnsSince(caps);
  if (!since) return GOKWIK_RETURNS_LINE;
  const spans = returnsWindows(gathered, investigation);
  if (spans.length && !spans.some((w) => w.end >= since)) return null;
  const day = dayWords(since);
  const line = `Returns: from ${day} refunds are made in GoKwik, outside Shopify, so from then on returns are counted from the orders GoKwik tagged as refunded — the amount is the tagged order's value, not a recorded refund amount, and the date is when the order was last updated.`;
  return crossesSwitch(gathered, caps, investigation) ? `${line} A change against a period before ${day} is partly this change of source, not only a change in returns.` : line;
}

/** A causal claim: a connective, or the hedged reason a cause repair writes. */
const CAUSAL = /\b(?:because(?: of)?|due to|owing to|as a result of|caused by|thanks to|driven (?:\w+ )?by|stem(?:s|med)? from|attribut(?:able|ed) to|reflect(?:s|ed|ing)?|explained by|a possible reason|the reason|likely (?:from|reflects?))\b/i;
const FALL = /\b(?:drop(?:s|ped)?|fall(?:s|en)?|fell|declin\w+|decrease[sd]?|lower|down|dip(?:s|ped)?|shr[iu]nk|reduc\w+|less)\b/i;
const WHY_FALL = /\bwhy\b.*\b(?:drop|fall|fell|declin|decrease|lower|down|dip)/i;

/**
 * Batch-3 f06: refunds fell from August to September largely because Shopify's refund rows end
 * (25 Aug) and GoKwik's tagged orders carry the count from then on — "The overall monthly drop was
 * primarily driven by lower return processing volume via GoKwik checkout" explained the switch as a
 * business change. For a returns answer whose comparison crosses the switch, a sentence giving a
 * cause for a fall goes (the returns line says what changed), and a follow-up asking why returns
 * fell goes with it. Mutates nothing; returns the new text, follow-ups and what was cut.
 */
export function returnsCauseRepair(
  answer: string,
  followUps: string[],
  gathered: ReturnsResult[],
  caps: BrandCapabilities | null | undefined,
  investigation?: { window?: string | null } | null,
): { answer: string; followUps: string[]; removed: string[] } {
  // ASK_RULEBOOK_LEGACY_PATCHES: CAUSAL / FALL / WHY_FALL → rule rca_source_change (gokwikReturnsLine stays: it states a fact)
  if (!legacyPatchesOn() || !crossesSwitch(gathered, caps, investigation)) return { answer, followUps, removed: [] };
  const removed: string[] = [];
  const paras = answer.split(/\n{2,}/).map((para) => {
    if (CODE_LINE_RE.test(para.trim())) return para;
    return sentences(para)
      .filter((s) => {
        const cut = CAUSAL.test(s) && (FALL.test(s) || /\b(?:returns?|refunds?)\b/i.test(s));
        if (cut) removed.push(s.trim());
        return !cut;
      })
      .join(" ");
  });
  const kept = followUps.filter((f) => {
    const cut = WHY_FALL.test(f) && /\b(?:returns?|refunds?)\b/i.test(f);
    if (cut) removed.push(`follow-up: ${f}`);
    return !cut;
  });
  if (!removed.length) return { answer, followUps, removed };
  return { answer: paras.filter((p) => p.trim()).join("\n\n"), followUps: kept, removed };
}
