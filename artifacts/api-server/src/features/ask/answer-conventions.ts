/**
 * Ask v2 (workstream C, ASK_ROLES) — the answer's conventions, drivers and
 * rate bases: rule 20 of the answer prompt, after every existing rule (the
 * static head before it is unchanged; flag off → the prompt is byte-identical).
 *
 * From the PilotStore join bank (ask-workflow-diagnosis.md §1 and §5): J1 / J14
 * differed from the truth only by the "as of" anchor and calendar vs elapsed
 * days; J9 / J13 / g09 used a 30- or 90-day window nobody asked for; J18 r2
 * invented a "base ≥ 50" that dropped exactly the three 0% categories; g07 /
 * g10 printed an all-customer count beside a matured-cohort rate; J17 r1
 * named September levels as the drivers of a change.
 *
 * 4-Oct-2026 (founder): day counts are CALENDAR days (rule (b), was elapsed),
 * Munim's conventions (h) and the low-volume ranking rule (i); plus the code
 * halves — the material-convention line and the custom-formula definition
 * finding (below).
 */
import { logger } from "../../lib/logger.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { callConventions, conventionLine, type ConventionId } from "./semantic-layer/conventions.js";
import { LOW_VOLUME_MIN, TIME_DIMENSION, lowVolumeRows, volumeOf, type MetricCall, type MetricResult } from "./metric-tool.js";
import type { RolesReading } from "./router-roles.js";
import { legacyPatchesOn } from "./rulebook-config.js";
import { storeNameById } from "./stores.js";

export const ROLES_ANSWER_RULE = `20. CONVENTIONS, BASES AND DRIVERS — the READING OF THE QUESTION in the PLANNER block is what this answer answers:
    (a) AS OF: the figures run to the latest day on record (the data's last day, never today's date) — name it once ("as of 1 Oct 2026") whenever a window, a recency ("not ordered in the last 30 days") or a maturity ("within 60 days") is involved.
    (b) DAYS: a day count is CALENDAR days between the two dates (Munim's convention: 1 Oct → 3 Oct = 2 days; "within 60 days" = the second order's date at most 60 calendar days after the first's); say "calendar days" when the count is the point of the question.
    (c) DEFAULT WINDOW: when the reading's window is a DEFAULT (the question named none), say which window the figures cover ("across all history to 1 Oct 2026", "over the latest 30 days").
    (d) RATES CARRY THEIR BASE: every rate is printed with the count it is a share of — "5.6% (29 of 519 customers)", "repeat rate 3.8% of 1,320 customers whose first order was it". A count shown beside a rate is that rate's denominator, never a different population.
    (e) NO INVENTED THRESHOLDS: never cut, filter or rank by a minimum the question, the plan or a SMALL BASE line did not set. A row with a small base stays in the list with a caveat; never drop rows from a highest / lowest list.
    (f) OPEN CHOICES: state each convention the READING lists (the unit, the base, net vs incl. tax). A per-X figure with X = 0 ("cost per repeat customer" of a code with none) is infinite — rank it worst and say why; never drop it.
    (g) DRIVERS: name the reading in one line ("Drivers = change in net sales by product, Aug → Sep"). A driver of a CHANGE ranks by Δ value (unless the reading says share of change, Δ share in pp, or own growth) and shows BOTH periods' levels beside each Δ; if the total moved by less than 1%, say it is flat before naming any driver. A driver of a LEVEL is each member's value and its share of the total. Never present one period's levels as the drivers of a change.
    (h) MUNIM'S CONVENTIONS (how every figure is computed — never contradict them): discounts and sales are EXCLUDING GST (never call them "incl. tax" or compare them with Shopify's order total as like-for-like); day gaps are calendar days; new vs returning, first-order and repeat figures count IDENTIFIED customers only (guest orders are in neither side); categories are the standard category (spellings merged across case and plural). The definition shown under the answer lists them; one short line in the answer is added in code when one changes the figure materially — do not write that line yourself.
    (i) LOW VOLUME: when a LOW VOLUME line sits under a ranked result, keep the ranking as given but highlight only its top rows (5–10) and say in one clause that the rest are low volume (the line gives the count and the threshold) — never present the low-volume tail's order as meaningful.
    (j) RANKED TABLES: rows run by the measure the question asks about, in the direction it asks (fastest = fewest days first, highest = largest first, lowest = smallest first) — never by name, never grouped by a tier you invent. At most 10 qualifying rows, then the low-volume rows (base under ${LOW_VOLUME_MIN}) marked "low volume", then ONE line for the rest with its count and range ("103 other categories: 2–55 days, median 12"). A "fastest / highest / lowest / most" claim is judged against EVERY row of the result, shown or not, and never crowns a low-volume row. When a result carries an ANSWER TABLE, code attaches it: set "tableData" to null and take the winner from its FACTS.`;

/** The base thresholds the executor itself applies (metric-tool.ts SMALL BASE: under 30 in the denominator, under 20 counted). */
const EXECUTOR_THRESHOLDS = new Set([20, 30]);

const THRESHOLD = /\b(?:base|minimum|min\.?|threshold|cut-?off|at\s+least|only\s+(?:categories|products|codes|sources|groups|rows)\s+with)\s*(?:of\s*)?(?:≥|>=|>|=|:)?\s*(\d{2,5})(?![\d.,%]|\s*(?:%|percent|days?|weeks?|months?|years?|times?|₹|rs|inr|lakh|k\b))\s*\+?(?:\s*(?:customers|orders|buyers|units|rows))?|\((?:base|n)\s*(?:≥|>=|>)\s*(\d{2,5})\)|(?:≥|>=)\s*(\d{2,5})\s+(?:customers|orders|buyers|units)/gi;

/**
 * A stated minimum base the question, the plan and the executor never set
 * (J18 r2: "Lowest Repeat Rate (Base >= 50)" dropped exactly the three 0%
 * categories with bases of 35–48). Each becomes a validator finding, so the
 * one revision pass removes it. Numbers the question says, any number in the
 * plan's calls (a having or a filter value) and the executor's own SMALL BASE
 * thresholds are allowed.
 */
export function inventedThresholdFindings(answer: string, question: string, planCalls: unknown[]): string[] {
  // ASK_RULEBOOK_LEGACY_PATCHES: the THRESHOLD regex → rule minimum_base (the prompt's rule 20 (e) / (j) stays)
  if (!legacyPatchesOn()) return [];
  const allowed = new Set<number>(EXECUTOR_THRESHOLDS);
  for (const m of question.matchAll(/\d+/g)) allowed.add(Number(m[0]));
  for (const m of JSON.stringify(planCalls ?? []).matchAll(/"value"\s*:\s*(\d+(?:\.\d+)?)/g)) allowed.add(Number(m[1]));
  const out: string[] = [];
  for (const m of answer.matchAll(THRESHOLD)) {
    const n = Number(m[1] ?? m[2] ?? m[3]);
    if (!Number.isFinite(n) || allowed.has(n)) continue;
    out.push(
      `[threshold] the answer applies a minimum of ${n} ("${m[0].trim()}") that neither the question nor the plan set — keep every row (caveat a small base instead), never drop rows on an invented minimum`,
    );
  }
  return [...new Set(out)];
}

// ── Conventions and custom-formula definitions (founder, 4-Oct-2026) ─────────


/** The conventions every executed (ok) call of this answer carries, in the fixed order. */
export function gatheredConventions(gathered: Pick<MetricResult, "call" | "status">[]): ConventionId[] {
  const ids = new Set<ConventionId>();
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    const def = r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
    for (const id of callConventions(r.call, def)) ids.add(id);
  }
  return [...ids];
}

/**
 * Decision 3: the ONE short line the answer text carries when a convention
 * changes the figures materially (ex-GST, identified-only, merged
 * categories) — added in code at finalize, after the last validate pass, like
 * the custom-formula disclosure. Null when nothing material ran, the answer
 * already says it, or in legacy mode.
 */
export function materialConventionLine(gathered: Pick<MetricResult, "call" | "status">[], answer: string): string | null {
  return conventionLine(gatheredConventions(gathered), answer);
}

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "each", "every", "their", "they", "them", "over", "into", "per", "who", "which", "when", "than", "then", "were", "have", "has", "had", "are", "was", "not", "all", "any", "its", "of", "in", "on", "by", "to", "a", "an", "or", "is", "as", "at", "be", "it"]);

function contentWords(s: string): string[] {
  return [...new Set(s.toLowerCase().split(/[^a-z0-9₹%]+/).filter((w) => w.length >= 4 && !STOP.has(w)))];
}

/** True when the answer states the custom formula's definition: "defined as" / "definition" beside it, or most of its words. */
export function statesDefinition(answer: string, name: string, definition: string): boolean {
  const a = answer.toLowerCase();
  if (/\b(defined as|definition|calculated as|computed as|formula:)/i.test(answer) && (a.includes(name.toLowerCase()) || /custom formula/i.test(answer))) return true;
  const words = contentWords(definition);
  if (!words.length) return true;
  const hits = words.filter((w) => a.includes(w)).length;
  return hits / words.length >= 0.6;
}

/** The custom formulas this answer used whose definition it does not state. */
function undefinedFormulas(answer: string, gathered: Pick<MetricResult, "call" | "status">[]): { name: string; definition: string }[] {
  const seen = new Set<string>();
  const out: { name: string; definition: string }[] = [];
  for (const r of gathered) {
    const d = r.status === "ok" ? r.call.derived : undefined;
    if (!d || seen.has(d.name)) continue;
    seen.add(d.name);
    const definition = d.definition.replace(/\s+/g, " ").trim().replace(/\.$/, "");
    if (!statesDefinition(answer, d.name, definition)) out.push({ name: d.name, definition });
  }
  return out;
}

/**
 * Decision 3, the validator half: an answer built on a custom formula must
 * carry its definition line. Each formula whose definition the answer does
 * not state is a finding, so the one revision pass adds it.
 */
export function customDefinitionFindings(answer: string, gathered: Pick<MetricResult, "call" | "status">[]): string[] {
  return undefinedFormulas(answer, gathered).map(
    (f) => `[definition] the answer uses the custom formula "${f.name}" but does not state its definition — add one line: "${f.name}" is defined as ${f.definition}`,
  );
}

/** The definition line finalize adds when the answer still lacks it (after the revision pass). Null otherwise. */
export function customDefinitionLine(answer: string, gathered: Pick<MetricResult, "call" | "status">[]): string | null {
  const missing = undefinedFormulas(answer, gathered);
  if (!missing.length) return null;
  return `Definition: ${missing.map((f) => `"${f.name}" = ${f.definition}`).join("; ")}.`;
}

// ── Answer shaping in code (4-Oct-2026 conventions round, PilotStore join bank) ─
// Each check below is a validator finding on the first pass (the one revision
// pass fixes it) and, when the revised answer still misses, a code repair at
// finalize. All ASK_ROLES only (graph.ts), so legacy answers read as before.

type Row = Record<string, unknown>;
export type Gathered = Pick<MetricResult, "call" | "status" | "series" | "ranked" | "ratioBasis" | "nullDropped" | "label" | "truncated">;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A store_id as the owner knows it: this brand's store name, "Online" for web, else the id. */
function storeLabel(v: unknown): unknown {
  if (typeof v !== "string") return v;
  return storeNameById.get(v) ?? (v === "web" ? "Online" : v);
}

/** What a row is called in an answer: its dimension value(s), its _name, or (a custom formula) its first text column. */
export function rowLabel(r: Pick<MetricResult, "call">, row: Row): string | null {
  if (typeof row["_name"] === "string" && row["_name"]) return row["_name"];
  const dims = r.call.dimension ?? [];
  if (dims.length) {
    // A store is called by its name, never its id (prod, 5-Oct: "s10" in a table).
    const parts = dims
      .map((d) => (d === "store_id" ? storeLabel(row[d]) : row[d]))
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return parts.length === dims.length ? parts.join(" / ") : null;
  }
  const k = Object.keys(row).find((key) => !key.startsWith("_") && typeof row[key] === "string" && (row[key] as string).trim());
  return k ? (row[k] as string) : null;
}

/** Where a label is first named in the text (whole word; exact case preferred over any case), or -1. */
function firstMention(text: string, label: string): { at: number; exact: boolean } {
  if (label.length < 2 || /^\d+(\.\d+)?$/.test(label)) return { at: -1, exact: false };
  const re = (flags: string) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(label)}(?![A-Za-z0-9])`, flags);
  const exact = re("").exec(text);
  if (exact) return { at: exact.index, exact: true };
  const any = re("i").exec(text);
  return { at: any ? any.index : -1, exact: false };
}

/** The row index the answer names FIRST among these labels (earliest; exact case, then the longer label, wins a tie). */
function leadIndex(text: string, labels: (string | null)[]): number {
  let best = -1;
  let bestAt = Infinity;
  let bestExact = false;
  labels.forEach((l, i) => {
    if (!l) return;
    const m = firstMention(text, l);
    if (m.at < 0) return;
    const better = m.at < bestAt || (m.at === bestAt && ((m.exact && !bestExact) || (m.exact === bestExact && l.length > (labels[best]?.length ?? 0))));
    if (better) {
      best = i;
      bestAt = m.at;
      bestExact = m.exact;
    }
  });
  return best;
}

function sentenceAt(text: string, at: number): string {
  const start = Math.max(text.lastIndexOf(". ", at), text.lastIndexOf("\n", at)) + 1;
  const end = text.slice(at).search(/\.(\s|$)|\n/);
  return text.slice(start, end < 0 ? undefined : at + end);
}

/** A sentence that names a row only to set it aside as low volume. */
const LOW_VOLUME_ASIDE = /low[- ]volume|too (?:few|small)|small base|only \d+ (?:order|customer|buyer|unit|bill)s?\b|excluding|except|set aside|leaving out/i;

export const fmtNum = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });

interface LowVolumeLead {
  label: string;
  volume: number;
  leader: string | null;
  what: string;
  /** The result's floor (metric-tool volumeFloor): LOW_VOLUME_MIN, or a rate's (batch-4 j3: 30). */
  min: number;
  /** Set when the lead is a superlative ("MUSKAAN100 was the highest cost"): the word, and the leader's figure. */
  superlative?: { word: string; leaderValue: number | null; sentence: string; finite: boolean; rupees?: boolean };
}

/**
 * The figures a sentence can cite for row `i` of a result: the ranked figure
 * (when the row has one) and its base or volume (when it is not 0). Never a
 * rate's numerator — "0 of 35" states the base 35, not a base of 0.
 */
function citedFigures(r: Gathered, i: number): number[] {
  const row = r.series?.[i];
  if (!row) return [];
  const out: number[] = [];
  const col = rankColumn(r);
  const v = col ? row[col] : undefined;
  if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  const vol = volumeOf(r as MetricResult);
  const b = vol && vol.column !== col ? row[vol.column] : undefined;
  if (typeof b === "number" && Number.isFinite(b) && b !== 0) out.push(b);
  return out;
}

/**
 * Retest-b9 J18 (7-Oct-2026): a row label held by several results (lifetime
 * repeat rate, customers and 30-day repeat rate, all by first-order category)
 * is read from the result whose figures for that row the text states. "fur
 * slipper at 0% (0 of 35 customers)" reads the lifetime rate (base 35), not the
 * 30-day one, where fur slipper has no figure and a base of 0 — that result
 * marked it low volume, and the repair rewrote a true headline into the false
 * "Stationary is the lowest (0)". True when THIS result's figures for the row
 * are not stated but another result's figures for the same label are.
 */
function readsOtherResult(text: string, r: Gathered, i: number, gathered: Gathered[]): boolean {
  const label = r.series?.[i] ? rowLabel(r, r.series[i]!) : null;
  if (!label) return false;
  const nums = clauseNumbers(text);
  if (!nums.length) return false;
  if (citedFigures(r, i).some((f) => statesFigure(nums, f))) return false;
  const key = label.trim().toLowerCase();
  return gathered.some(
    (o) =>
      o !== r &&
      o.status === "ok" &&
      !!o.series?.some((row, j) => rowLabel(o, row)?.trim().toLowerCase() === key && citedFigures(o, j).some((f) => statesFigure(nums, f))),
  );
}

function lowVolumeLeads(answer: string, gathered: Gathered[]): LowVolumeLead[] {
  const out: LowVolumeLead[] = [];
  for (const r of gathered) {
    const lv = lowVolumeRows(r as MetricResult);
    if (!lv) continue;
    const rows = r.series!;
    const labels = rows.map((row) => rowLabel(r, row));
    const lead = leadIndex(answer, labels);
    if (lead < 0 || !lv.low.has(lead)) continue;
    const label = labels[lead]!;
    const sentence = sentenceAt(answer, firstMention(answer, label).at);
    if (LOW_VOLUME_ASIDE.test(sentence)) continue;
    // retest-b9 J18: the sentence reads another result's figures for this row (where it has a base)
    if (readsOtherResult(sentence, r, lead, gathered)) continue;
    // Round 4 (fix3 J18): "Among qualifying categories (≥5 customers),
    // impulse fashion items like fur slipper …" — a sentence restricted to the
    // qualifying rows does not lead with a low-volume one; the label is a word
    // ("fashion") inside it, not a row the answer ranks. (A minimum stated
    // under the result's floor is understatedMinimumRepair's, batch-4.)
    if (VOLUME_QUALIFIER.test(sentence)) continue;
    const q = rows.findIndex((_, i) => !lv.low.has(i) && labels[i] && typeof rows[i]![lv.column] === "number");
    out.push({ label, volume: rows[lead]![lv.column] as number, leader: q >= 0 ? labels[q]! : null, what: lv.what, min: lv.min });
  }
  // Round 2 (4-Oct-2026 re-judge, J20): "Among codes that produced repeat
  // buyers, MUSKAAN100 was the highest cost … (low volume, 2 orders)" — the
  // answer led with a qualifying row, then crowned a low-volume one. A
  // superlative whose subject is a low-volume row is a lead too, aside or
  // not: the costliest QUALIFYING row (GG100) must be the one named.
  for (const claim of superlativeClaims(answer, gathered)) {
    if (out.some((l) => l.label === claim.subject)) continue;
    const lv = lowVolumeRows(claim.r as MetricResult);
    if (!lv || !lv.low.has(claim.index)) continue;
    const rows = claim.r.series!;
    const col = rankColumn(claim.r);
    // retest-b9 J18: a superlative crowns a row only in a result where the row has a figure, and only in the
    // result whose figures the clause states — never a sibling result where the same label sits on a base of 0
    const own = col ? rows[claim.index]![col] : undefined;
    if (typeof own !== "number" || !Number.isFinite(own)) continue;
    if (readsOtherResult(claim.clause, claim.r, claim.index, gathered) || readsOtherResult(claim.sentence, claim.r, claim.index, gathered)) continue;
    let best = -1;
    if (col) {
      rows.forEach((row, i) => {
        const v = row[col];
        if (lv.low.has(i) || typeof v !== "number" || !rowLabel(claim.r, row)) return;
        const b = best >= 0 ? (rows[best]![col] as number) : null;
        if (b === null || (claim.dir === "max" ? v > b : v < b)) best = i;
      });
    }
    out.push({
      label: claim.subject,
      volume: rows[claim.index]![lv.column] as number,
      leader: best >= 0 ? rowLabel(claim.r, rows[best]!) : null,
      what: lv.what,
      min: lv.min,
      superlative: {
        word: claim.word,
        leaderValue: best >= 0 && col ? (rows[best]![col] as number) : null,
        sentence: claim.sentence,
        finite: !!col && claim.dir === "max" && infiniteRows(claim.r, col).length > 0,
        // a division of rupees reads in rupees (fix5 J20: "gg100 … (₹1,041.61)")
        rupees: !!col && (col.endsWith("_inr") || !!divisorOf(claim.r, col)?.num?.endsWith("_inr")),
      },
    });
  }
  return out;
}

/**
 * Fix 1 (J20): the answer led "cost per repeat customer" with MUSKAAN100 —
 * one order — although the ranked result marks it low volume. A finding
 * when the first row the answer names is below the minimum volume (and the
 * sentence does not set it aside as low volume), or when a superlative
 * ("the highest", "the most") crowns a row below it.
 */
export function lowVolumeLeadFindings(answer: string, gathered: Gathered[]): string[] {
  return lowVolumeLeads(answer, gathered).map((l) =>
    l.superlative
      ? `[low-volume lead] the answer calls ${l.label} the ${l.superlative.word}, but it rests on ${fmtNum(l.volume)} ${l.what} — under the minimum volume of ${l.min}. ` +
        `${l.leader ? `Name ${l.leader}${l.superlative.leaderValue !== null ? ` (${fmtNum(l.superlative.leaderValue)})` : ""} as the ${l.superlative.word} among the rows that qualify, ` : "Name the qualifying row instead, "}and ${l.label} only as low volume (below the qualifying rows in the table).`
      : `[low-volume lead] the answer leads with ${l.label}, which rests on ${fmtNum(l.volume)} ${l.what} — under the minimum volume of ${l.min}. ` +
        `${l.leader ? `Lead with ${l.leader}, the first row that qualifies, ` : "Lead with a row that qualifies "}and name ${l.label} only as low volume (keep it in the table).`,
  );
}

/** The repair finalize puts FIRST when the revised answer still leads with a low-volume row. Null otherwise. */
export function lowVolumeLeadLine(answer: string, gathered: Gathered[]): string | null {
  const l = lowVolumeLeads(answer, gathered).find((x) => x.leader);
  if (!l) return null;
  if (l.superlative) {
    const v = l.superlative.leaderValue !== null ? ` (${fmtNum(l.superlative.leaderValue)})` : "";
    return `Among the rows with at least ${l.min} ${l.what}, ${l.leader} is the ${l.superlative.word}${v}; ${l.label} rests on ${fmtNum(l.volume)} (low volume).`;
  }
  return `${l.leader} leads among the rows with at least ${l.min} ${l.what}; ${l.label} rests on ${fmtNum(l.volume)} (low volume).`;
}

/**
 * Round 4 (fix3 J20): the repair REPLACES the sentence that crowns a
 * low-volume row — round 3 put a correct line first and left "Low-volume code
 * MUSKAAN100 had the highest …" standing two sentences later. A lead that is
 * only named first (no superlative) still gets the line put first. The answer
 * unchanged when nothing applies.
 */
export function lowVolumeLeadRepair(text: string, gathered: Gathered[]): string {
  const answer = understatedMinimumRepair(text, gathered);
  const l = lowVolumeLeads(answer, gathered).find((x) => x.leader);
  if (!l) return answer;
  const s = l.superlative;
  if (s) {
    const at = answer.indexOf(s.sentence.trim());
    if (at >= 0) {
      const v = s.leaderValue !== null ? ` (${s.rupees ? "₹" : ""}${fmtNum(s.leaderValue)})` : "";
      const end = /[.!?]$/.test(s.sentence.trim()) ? "." : "";
      const text =
        `${l.label} rests on ${fmtNum(l.volume)} ${l.what} (low volume), so it is not ranked; among the rows with at least ${l.min} ${l.what}, ` +
        `${l.leader} is the ${s.word}${s.finite ? " finite figure" : ""}${v}${end}`;
      return `${answer.slice(0, at)}${text}${answer.slice(at + s.sentence.trim().length)}`;
    }
  }
  const line = lowVolumeLeadLine(answer, gathered);
  return line ? `${line} ${answer}`.trim() : answer;
}

// ── Fix 3 (J2): shown groups reconcile to the total; Uncategorised is kept ──

const UNCATEGORISED = /^\(?\s*(?:uncategori[sz]ed|unknown|none|null|not set|blank|n\/a|no category|unassigned)\s*\)?$/i;
/** The catch-all groups of a breakdown: Uncategorised / a blank key, and the founder's own "Deleted product" row. */
export const CATCH_ALL = new RegExp(`${UNCATEGORISED.source}|^deleted products?$`, "i");

/** "; median days to second order 55.5" — the group's figure on the other results of the same one-dimension breakdown. */
function catchAllFigures(label: string, dim: string, own: Gathered, gathered: Gathered[], ownColumn: "count" | "value"): string {
  const out: string[] = [];
  for (const r of gathered) {
    // the breakdown's own result adds its value only when its additive column is the count (a median's, an average's)
    if ((r === own && ownColumn !== "count") || r.status !== "ok" || !r.series || (r.call.dimension ?? []).length !== 1 || r.call.dimension![0] !== dim) continue;
    const row = r.series.find((x) => String(x[dim]).trim().toLowerCase() === label.toLowerCase());
    if (!row || typeof row["value"] !== "number") continue;
    const name = (r.call.metric ?? r.call.derived?.name ?? "value").replace(/^.*\./, "").replace(/_/g, " ");
    out.push(`${name} ${fmtNum(row["value"] as number)}`);
  }
  return out.length ? `; ${out.join("; ")}` : "";
}
/** A question that asks for a ranked subset (top / most / lowest …): showing part of the list is the answer. */
const RANKING_QUESTION = /\b(top|bottom|best|worst|most|least|highest|lowest|biggest|smallest|largest|rank\w*|which)\b/i;
/** The answer (or a table row) accounts for the groups it does not show. */
const REMAINDER_NOTED = /\b(?:the\s+)?(?:\d+\s+)?other\s+(?:\d+\s+)?[a-z]+s\b|\bothers\b|\bremaining\b|\bthe rest\b|\bnot shown\b|\ball other\b|\btop \d+ of\s+(?:the\s+)?\d+|\b\d+ more\b/i;
const REMAINDER_ROW = /^(?:all\s+)?(?:other|others|rest|remaining)\b/i;

const ADDITIVE = new Set(["SUM", "COUNT", "COUNT_DISTINCT"]);

/** The column whose values add up across the groups: an average's / median's "count", else an additive metric's value. */
function additiveColumn(r: Gathered): "count" | "value" | null {
  const rows = r.series ?? [];
  if (rows.some((row) => typeof row["count"] === "number")) return "count";
  if (r.ratioBasis || rows.some((row) => "denominator" in row)) return null;
  const def = r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
  const agg = def?.spec.kind === "simple" ? def.spec.aggregation : !r.call.metric ? r.call.rawSpec?.aggregation : undefined;
  return agg && ADDITIVE.has(agg) && !(def?.spec.kind === "simple" && def.spec.preAggregate) ? "value" : null;
}

interface BreakdownGap {
  dimension: string;
  label: string;
  column: "count" | "value";
  shown: number;
  groups: number;
  shownSum: number;
  total: number;
  /**
   * The catch-all groups not shown — Uncategorised / a blank key (a NULL key
   * the grouping dropped included) and "Deleted product" — each with its own
   * figure on the other results of the same breakdown (round 3, J2: the
   * qualifying Deleted product, 11 repeaters at a 7-day median, was hidden in
   * the remainder; Uncategorised's 55.5-day median was not stated).
   */
  catchAll: { label: string; amount: number; extra: string }[];
  remainderMissing: boolean;
}

function tableLabels(tableData: Row[] | null | undefined): string[] {
  const out: string[] = [];
  for (const row of tableData ?? []) for (const v of Object.values(row)) if (typeof v === "string" && v.trim()) out.push(v.trim().toLowerCase());
  return out;
}

function breakdownGaps(answer: string, tableData: Row[] | null | undefined, question: string, gathered: Gathered[]): BreakdownGap[] {
  const cells = new Set(tableLabels(tableData));
  const useTable = cells.size > 0;
  const ranking = RANKING_QUESTION.test(question);
  const remainderRow = [...cells].some((c) => REMAINDER_ROW.test(c));
  const out: BreakdownGap[] = [];
  const seen = new Set<string>();
  // An additive value first: its total is the figure a reader reconciles against.
  const ordered = [...gathered].sort((a, b) => (additiveColumn(a) === "value" ? 0 : 1) - (additiveColumn(b) === "value" ? 0 : 1));
  for (const r of ordered) {
    const dims = r.call.dimension ?? [];
    if (r.status !== "ok" || !r.series?.length || dims.length !== 1 || r.call.derived || r.call.topKByChange || r.truncated) continue;
    const dim = dims[0]!;
    if (TIME_DIMENSION.test(dim) || seen.has(dim)) continue;
    const col = additiveColumn(r);
    if (!col) continue;
    const rows = r.series.filter((row) => typeof row[col] === "number" && typeof row[dim] === "string");
    const nd = r.nullDropped;
    const nullAmount = nd ? (col === "count" ? nd.rows : nd.value) : null;
    const shownIdx = rows
      .map((row, i) => ({ row, i }))
      .filter(({ row }) => {
        const l = String(row[dim]).trim();
        return useTable ? cells.has(l.toLowerCase()) : firstMention(answer, l).at >= 0;
      });
    const groups = rows.length + (nullAmount !== null ? 1 : 0);
    if (shownIdx.length < 2 || shownIdx.length >= groups) continue;
    seen.add(dim);
    const amount = (row: Row) => row[col] as number;
    const shownSum = shownIdx.reduce((s, { row }) => s + amount(row), 0);
    const total = rows.reduce((s, row) => s + amount(row), 0) + (nullAmount ?? 0);
    const minShown = Math.min(...shownIdx.map(({ row }) => amount(row)));
    const shownSet = new Set(shownIdx.map(({ i }) => i));
    const catchAll: BreakdownGap["catchAll"] = rows
      .filter((row, i) => !shownSet.has(i) && CATCH_ALL.test(String(row[dim]).trim()))
      .map((row) => ({ label: String(row[dim]).trim(), amount: amount(row), extra: catchAllFigures(String(row[dim]).trim(), dim, r, gathered, col) }));
    if (nullAmount !== null && !catchAll.some((c) => UNCATEGORISED.test(c.label))) catchAll.push({ label: "Uncategorised", amount: nullAmount, extra: "" });
    // A hidden catch-all the answer does not name is a gap at ANY size (one it
    // names is not); a question that asks for a ranked few only owes the ones
    // as big as a group it shows (J18's lowest rates need not name a mid-table
    // Deleted product).
    const unnamed = catchAll.filter((c) => !ranking || c.amount >= minShown).filter((c) => firstMention(answer, c.label).at < 0 && !(UNCATEGORISED.test(c.label) && /uncategori[sz]ed|no category|not set/i.test(answer)));
    const remainderMissing = !ranking && shownSum < total * 0.98 && !remainderRow && !REMAINDER_NOTED.test(answer);
    if (!unnamed.length && !remainderMissing) continue;
    out.push({ dimension: dim, label: r.label, column: col, shown: shownIdx.length, groups, shownSum, total, catchAll, remainderMissing });
  }
  return out;
}

/**
 * Fix 3 (J2: the Uncategorised group vanished from "days to second order by
 * first category"). A finding when an Uncategorised / blank-key group at
 * least as big as a shown group is left out, or when the groups shown do not
 * reconcile to the breakdown's total and the answer neither shows nor notes
 * the remainder (a ranking question may show a top few without one).
 */
export function breakdownFindings(answer: string, tableData: Row[] | null | undefined, question: string, gathered: Gathered[]): string[] {
  return breakdownGaps(answer, tableData, question, gathered).map((g) => {
    const parts: string[] = [];
    for (const c of g.catchAll) parts.push(`the ${c.label} group (${fmtNum(c.amount)}${c.extra}) is left out — keep it, as a row or named in the remainder`);
    if (g.remainderMissing) parts.push(`the ${g.shown} groups shown add up to ${fmtNum(g.shownSum)} of the ${fmtNum(g.total)} total — show the other ${g.groups - g.shown} as a remainder row or say in one clause what they hold`);
    return `[breakdown] ${g.dimension} (${g.label}): ${parts.join("; ")}.`;
  });
}

/** The repair finalize appends when the revised answer still drops the remainder or the Uncategorised group. Null otherwise. */
export function breakdownRemainderLine(answer: string, tableData: Row[] | null | undefined, question: string, gathered: Gathered[]): string | null {
  const g = breakdownGaps(answer, tableData, question, gathered)[0];
  if (!g) return null;
  const rest = g.total - g.shownSum;
  const what = g.column === "count" ? "counted" : "total";
  const uncat = g.catchAll.length ? `, incl. ${g.catchAll.map((c) => `${c.label} (${fmtNum(c.amount)}${c.extra})`).join(" and ")}` : "";
  return `Not shown: ${g.groups - g.shown} other ${g.dimension.replace(/_/g, " ")} groups, with ${fmtNum(rest)} of the ${fmtNum(g.total)} ${what}${uncat}.`;
}

// ── Fix 2 (J17, J18): the reading taken, when more than one is plausible ─────

interface ReadingChoice {
  applies: (call: MetricCall, words: Set<string>) => boolean;
  clause: string;
  said: RegExp;
}

/**
 * Structures with more than one plausible reading, detected on what RAN (code,
 * not the model): each says which reading the figures took.
 */
const READING_CHOICES: ReadingChoice[] = [
  {
    // J18: "categories that lose customers" — one category per customer (the
    // first order's) vs every category in the first order.
    applies: (_c, w) => w.has("first_order_category"),
    clause: "one category per customer — the category of their first order's largest line, so a first order with several categories counts once",
    said: /one category per customer|first order's (?:largest|main|top)|counts? (?:only )?once/i,
  },
  {
    // J17: new vs returning sales — a customer-DAY reading (v4_customer_day,
    // new on the first day, returning after) vs an order-level one.
    applies: (c, w) => (c.table === "v4_customer_day" || w.has("v4_customer_day")) && (w.has("customer_type") || w.has("seg")),
    clause: "new vs returning by customer-day — a customer's sales on a day are new on their first day of buying and returning on any later day (two orders on one day are one visit)",
    said: /customer[- ]days?|visit[- ]days?|first day of buying/i,
  },
  {
    // J17 round 3 (founder, 4 Oct): new vs returning by ORDER — the reading
    // driver-population.ts moves the headline to — stated in one clause.
    applies: (c) => (c.dimension ?? []).includes("is_first_order"),
    clause: "new vs returning by order — a customer's first order is new, every later order is returning (identified customers)",
    said: /first order is new|by order\b|order[- ]level|(?:2nd|second)\+? (?:and later )?orders? (?:are|is|=) returning/i,
  },
];

/** True when most of a clause's content words are already in the answer. */
function statesClause(answer: string, clause: string): boolean {
  const words = contentWords(clause);
  if (!words.length) return true;
  const a = answer.toLowerCase();
  return words.filter((w) => a.includes(w)).length / words.length >= 0.6;
}

function callWords(c: MetricCall): Set<string> {
  const words = new Set<string>([...(c.dimension ?? []), ...(c.filters ?? []).map((f) => f.column)]);
  if (c.derived) for (const w of JSON.stringify(c.derived.query).split(/[^A-Za-z0-9_]+/)) if (w) words.add(w);
  return words;
}

/**
 * Fix 2: the "Counted as: …" line, from the router's reading, when the
 * question has more than one plausible reading — a structure in the executed
 * calls that is read one way of two (READING_CHOICES), or an open choice the
 * router named (its conventions) that the answer does not state. Null when
 * there is no reading, nothing is open, or the answer already says it.
 */
export function countedAsLine(reading: RolesReading | undefined, gathered: Pick<MetricResult, "call" | "status">[], answer: string): string | null {
  if (!reading) return null;
  if (/\bcounted as\b/i.test(answer)) return null;
  const clauses: string[] = [];
  for (const choice of READING_CHOICES) {
    if (choice.said.test(answer)) continue;
    if (gathered.some((r) => r.status === "ok" && choice.applies(r.call, callWords(r.call)))) clauses.push(choice.clause);
  }
  // Batch-2 (founder, 5-Oct-2026; a11, a12): the router's own convention phrases are model text —
  // "Aggregated across all stores and days in the window" came out garbled after the brand wording
  // pass, and "Discounts include all line-level and order-level discounts" was an unchecked claim.
  // The line is built only from the code's plain-language readings above, or not at all.
  if (!clauses.length) return null;
  // "order count by hour per hour of day" → "order count by hour": the grain only when the measure does not name it
  const grainWords = contentWords(reading.grain ?? "");
  const measure = (reading.measure ?? "").toLowerCase();
  const measureSaysGrain = grainWords.some((w) => measure.includes(w.replace(/s$/, "")));
  // Batch-3 (f08): a measure that is a sentence of the router's ("count of customers who came back and
  // spend per identified customer") is model text, not a measure's name: the line then carries the
  // code's readings only. A plain measure name ("net sales", "Repeat Rate (%)") still leads it.
  const plainMeasure = !!reading.measure && reading.measure.replace(/\([^)]*\)/g, " ").trim().split(/\s+/).length <= 4 && !/\b(?:and|or|who|which|that|per)\b/i.test(reading.measure);
  const head = plainMeasure ? [reading.measure, reading.grain && !measureSaysGrain && `per ${reading.grain}`].filter(Boolean).join(" ").trim() : "";
  return `Counted as: ${head && head.length <= 90 ? `${head} — ` : ""}${clauses.join("; ")}.`;
}

// ── Fix 4 (J2): "calendar days" in the answer line itself ────────────────────

const WINDOW_WORDS = /(?:last|past|latest|next|within|over the|in the|for the|trailing|rolling)\s+$/i;

/** The figures of every executed call that counts a day gap (the calendar_days convention). */
function dayGapFigures(gathered: Pick<MetricResult, "call" | "status" | "value" | "series">[]): Set<number> {
  const out = new Set<number>();
  for (const r of gathered) {
    if (r.status !== "ok" || !gatheredConventions([r]).includes("calendar_days")) continue;
    if (typeof r.value === "number") out.add(Math.round(r.value * 10) / 10);
    for (const row of r.series ?? []) {
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === "number" && (k === "value" || /day/i.test(k))) out.add(Math.round(v * 10) / 10);
      }
    }
  }
  return out;
}

/**
 * Fix 4: a day-gap figure in the answer reads "N calendar days" — the
 * convention in the answer line itself, not only under "How this was
 * calculated". Rewrites each "N days" whose N is a figure of a day-gap call
 * (never a window: "last 30 days"); unchanged when the answer already says
 * "calendar days" or names no such figure (the convention line then says it).
 */
export function calendarDaysInline(answer: string, gathered: Pick<MetricResult, "call" | "status" | "value" | "series">[]): string {
  if (/calendar days?/i.test(answer)) return answer;
  const figures = dayGapFigures(gathered);
  if (!figures.size) return answer;
  return answer.replace(/(\d+(?:\.\d+)?)(\s+)(days?)\b/g, (m, n: string, sp: string, unit: string, offset: number) => {
    if (WINDOW_WORDS.test(answer.slice(Math.max(0, offset - 24), offset))) return m;
    return figures.has(Math.round(Number(n) * 10) / 10) ? `${n}${sp}calendar ${unit}` : m;
  });
}

// ── Round 2 (4-Oct-2026 Sonnet re-judge): rank order, dropped rows, superlatives ─
// J20: the table was still headed by a low-volume row and PILOTSTORE100 (a
// qualifying 0-repeat code, level with DIY100 and BTS100) was silently left
// out; J18: "slipper" (1.7% of 58) fell out of the lowest five; J2: "DIY kit
// buyers return fastest (10 days)" beside Bag Charm and glass bottle at 6 in
// its own table. Each is a validator finding on the first pass and a code
// repair at finalize when the revision still misses. ASK_ROLES only (graph.ts).

/** The column a ranked result is ordered by: "value", else a custom formula's last step's first orderBy. */
export function rankColumn(r: Pick<MetricResult, "call" | "series">): string | null {
  const rows = r.series ?? [];
  if (rows.some((row) => typeof row["value"] === "number")) return "value";
  const steps = (r.call.derived?.query as { steps?: { orderBy?: unknown }[] } | undefined)?.steps;
  const ob = steps?.length ? steps[steps.length - 1]!.orderBy : undefined;
  const first = Array.isArray(ob) && typeof ob[0] === "string" ? ob[0].replace(/^[-+]/, "") : null;
  return first && rows.some((row) => first in row) ? first : null;
}

/** The table row that shows this label: a cell equal to it (any case), else a cell that is it plus a note ("MUSKAAN100 (Low Vol)"). */
function tableRowIndex(tableData: Row[], label: string): number {
  const l = label.trim().toLowerCase();
  const cells = (row: Row) => Object.values(row).filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase());
  const exact = tableData.findIndex((row) => cells(row).includes(l));
  if (exact >= 0) return exact;
  const starts = new RegExp(String.raw`^${escapeRe(l)}\s*[(\[]`);
  const head = tableData.findIndex((row) => cells(row).some((c) => starts.test(c)));
  if (head >= 0) return head;
  // batch-3 f10: the model wrote "Instagram (ig)" for the row "ig" — the label in brackets is the row
  const alias = new RegExp(String.raw`[(\[]\s*${escapeRe(l)}\s*[)\]]\s*$`);
  return tableData.findIndex((row) => cells(row).some((c) => alias.test(c)));
}

/** A minimum the answer states for the rows it ranks ("at least 30 acquired customers", "≥ 20 orders"), or null. */
export function statedMinimum(text: string): number | null {
  const m = /(?:at\s+least|a\s+minimum\s+of|minimum\s+of|min\.?|≥|>=)\s*(\d[\d,]*)\s+(?:[a-z-]+\s+){0,2}?(?:customers|orders|buyers|units|repeaters|bills|people|shoppers)\b/i.exec(text);
  const n = m ? Number(m[1]!.replace(/,/g, "")) : NaN;
  return Number.isFinite(n) && n > LOW_VOLUME_MIN ? n : null;
}

/** The minimum a sentence states for the rows it ranks, whatever its size (statedMinimum ignores one at or under LOW_VOLUME_MIN). */
export function statedMinimumRaw(text: string): number | null {
  const m = /(?:at\s+least|a\s+minimum\s+of|minimum\s+of|min\.?|≥|>=)\s*(\d[\d,]*)\s+(?:[a-z-]+\s+){0,2}?(?:customers|orders|buyers|units|repeaters|bills|people|shoppers)\b/i.exec(text);
  const n = m ? Number(m[1]!.replace(/,/g, "")) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * batch-4 j3 / j18: a sentence that ranks "with at least N" (or "≥ N") for an
 * N under the result's floor, and names a row below the floor with its own
 * figure ("EDP Perfume … at least 5 first-time buyers … (3 of 6)", "Among
 * qualifying categories (≥5 customers) … Fur bag (0% of 27)"), is replaced
 * whole by the lead written from the rows that qualify (qualifyingLead).
 */
export function understatedMinimumRepair(answer: string, gathered: Gathered[]): string {
  let out = answer;
  for (const r of gathered) {
    const lv = lowVolumeRows(r as MetricResult);
    if (!lv) continue;
    const rows = r.series!;
    const labels = rows.map((row) => rowLabel(r, row));
    const keys = [...new Set(labels.filter((l): l is string => !!l))];
    for (const raw of out.split(/(?<=[.!?])\s+(?=[A-Z"'(•])/)) {
      const sentence = raw.trim();
      const stated = statedMinimumRaw(sentence);
      if (stated === null || stated >= lv.min) continue;
      const said = new Set(mentions(sentence, keys).map((m) => m.key.toLowerCase()));
      const smallNamed = [...lv.low].some((i) => !!labels[i] && said.has(labels[i]!.toLowerCase()) && statesOwnFigure(sentence, r, i, lv.column));
      if (!smallNamed) continue;
      const lead = qualifyingLead(r, lv);
      if (!lead) continue;
      const at = out.indexOf(sentence);
      if (at < 0) continue;
      const end = /[.!?]$/.test(sentence) ? "." : "";
      out = `${out.slice(0, at)}${lead}${end}${out.slice(at + sentence.length)}`;
    }
  }
  return out;
}

/** The sentence states the row's own base or ranked figure (a 1 in "after order 1" is no figure of a row with 1 repeater). */
function statesOwnFigure(sentence: string, r: Gathered, i: number, base: string): boolean {
  const row = r.series?.[i];
  if (!row) return false;
  const col = rankColumn(r);
  const figures = [row[base], col ? row[col] : undefined].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v !== 0);
  const nums = clauseNumbers(sentence);
  return figures.some((f) => statesFigure(nums, f));
}

/** The count among the base a rate counts ("repeat_customers" of "first_order_customers"), for "7 of 39". */
function outcomeColumn(r: Gathered, base: string, col: string): string | null {
  const rows = r.series ?? [];
  const keys = Object.keys(rows[0] ?? {}).filter((k) => k !== base && k !== col && !k.startsWith("_") && rows.some((row) => typeof row[k] === "number"));
  return (
    keys.find(
      (k) =>
        /(^|_)(customers?|orders?|buyers?|units?|count)$/i.test(k) &&
        rows.every((row) => typeof row[k] !== "number" || typeof row[base] !== "number" || (row[k] as number) <= (row[base] as number)),
    ) ?? null
  );
}

/**
 * batch-4 j3: the lead written from the rows that qualify — the top five by
 * the ranked measure, each with its own figure and "N of base" — in place of a
 * sentence that ranked under a minimum below the result's floor.
 */
function qualifyingLead(r: Gathered, lv: { column: string; what: string; low: Set<number>; min: number }): string | null {
  const col = rankColumn(r);
  if (!col || col === lv.column) return null;
  const rows = r.series ?? [];
  const steps = (r.call.derived?.query as { steps?: { orderBy?: unknown }[] } | undefined)?.steps;
  const ob = steps?.length ? steps[steps.length - 1]!.orderBy : undefined;
  const asc = Array.isArray(ob) && typeof ob[0] === "string" ? !ob[0].startsWith("-") : false;
  const idx = rows
    .map((_, i) => i)
    .filter((i) => !lv.low.has(i) && rowLabel(r, rows[i]!) && typeof rows[i]![col] === "number" && typeof rows[i]![lv.column] === "number")
    .sort((a, b) => (asc ? (rows[a]![col] as number) - (rows[b]![col] as number) : (rows[b]![col] as number) - (rows[a]![col] as number)) || (rows[b]![lv.column] as number) - (rows[a]![lv.column] as number));
  if (!idx.length) return null;
  const pct = /(^|_)(pct|percent|share|rate)(_|$)/i.test(col);
  const fmt = (v: number) => (pct ? `${fmtNum(Math.round(v * 100) / 100)}%` : fmtNum(Math.round(v * 100) / 100));
  const outcome = outcomeColumn(r, lv.column, col);
  const item = (i: number) => {
    const row = rows[i]!;
    const of = outcome && typeof row[outcome] === "number" ? `${fmtNum(row[outcome] as number)} of ${fmtNum(row[lv.column] as number)}` : `${fmtNum(row[lv.column] as number)} ${lv.what}`;
    return `${rowLabel(r, row)} (${fmt(row[col] as number)}; ${of})`;
  };
  const top = idx.slice(0, 5).map(item);
  const list = top.length > 1 ? `${top.slice(0, -1).join(", ")} and ${top.at(-1)}` : top[0]!;
  const measure = col.replace(/_(pct|percent)$/i, "").replace(/_/g, " ");
  // the comparison side: the largest qualifying row, when it is not among them (j3: Marine Life 6.39% on 955)
  const largest = [...idx].sort((a, b) => (rows[b]![lv.column] as number) - (rows[a]![lv.column] as number))[0]!;
  const big = idx.slice(0, 5).includes(largest) ? "" : `; the largest, ${item(largest)}`;
  return `Among the rows with at least ${lv.min} ${lv.what}, the ${asc ? "lowest" : "highest"} by ${measure}: ${list}${big}`;
}

/**
 * batch-4 j3 / j18: a sentence that cites a low-volume row's own figures
 * ("Sketch Book (8/8, 100%)", "DIY Block Set Vehicle … (4 of 11 customers)")
 * without setting it aside gets one sentence after it saying so, with the
 * floor — the figures stay, never read as a ranking.
 */
export function lowVolumeMentionRepair(answer: string, gathered: Gathered[]): string {
  const marks: { sentence: string; labels: string[]; min: number; what: string }[] = [];
  const sentences = answer.split(/(?<=[.!?])\s+/);
  for (const r of gathered) {
    const lv = lowVolumeRows(r as MetricResult);
    if (!lv) continue;
    const rows = r.series!;
    const labels = rows.map((row) => rowLabel(r, row));
    const keys = [...new Set(labels.filter((l): l is string => !!l))];
    for (const sentence of sentences) {
      if (LOW_VOLUME_ASIDE.test(sentence) || /\(low volume\)/i.test(sentence)) continue;
      // a label inside a longer one ("Hair" in "Hair Accessories") is not a mention of its own
      const said = new Set(mentions(sentence, keys).map((m) => m.key.toLowerCase()));
      const named = [...lv.low]
        .filter((i) => {
          const label = labels[i];
          return !!label && said.has(label.toLowerCase()) && statesOwnFigure(sentence, r, i, lv.column);
        })
        .map((i) => labels[i]!);
      if (!named.length) continue;
      const had = marks.find((m) => m.sentence === sentence);
      if (had) had.labels.push(...named.filter((n) => !had.labels.includes(n)));
      else marks.push({ sentence, labels: [...new Set(named)], min: lv.min, what: lv.what });
    }
  }
  let out = answer;
  for (const m of marks) {
    const at = out.indexOf(m.sentence);
    if (at < 0) continue;
    // in the order the sentence names them
    const lower = m.sentence.toLowerCase();
    m.labels.sort((a, b) => lower.indexOf(a.toLowerCase()) - lower.indexOf(b.toLowerCase()));
    const names = m.labels.length > 1 ? `${m.labels.slice(0, -1).join(", ")} and ${m.labels.at(-1)}` : m.labels[0]!;
    const note = ` ${names} ${m.labels.length > 1 ? "rest" : "rests"} on under ${m.min} ${m.what}${m.labels.length > 1 ? " each" : ""} (low volume).`;
    const endAt = at + m.sentence.length;
    out = `${out.slice(0, endAt)}${note}${out.slice(endAt)}`;
  }
  return out;
}

/** A row the volume rules keep: not marked low volume, and at or above a minimum the answer itself states. */
function qualifies(r: Gathered, i: number, lv: ReturnType<typeof lowVolumeRows>, min: number | null): boolean {
  if (lv?.low.has(i)) return false;
  if (min === null) return true;
  const vol = volumeOf(r as MetricResult);
  const v = vol ? r.series![i]![vol.column] : undefined;
  return typeof v !== "number" || v >= min;
}

const sameRank = (a: unknown, b: unknown) =>
  (a === null || a === undefined) && (b === null || b === undefined) ? true : typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-9;

function rowFigure(r: Gathered, row: Row, col: string): string {
  const v = row[col];
  const base = typeof row["numerator"] === "number" && typeof row["denominator"] === "number" ? `; ${fmtNum(row["numerator"] as number)} of ${fmtNum(row["denominator"] as number)}` : "";
  const vol = volumeOf(r as MetricResult);
  const volText = !base && vol && vol.column !== col && typeof row[vol.column] === "number" ? `; ${vol.column.replace(/_/g, " ")}: ${fmtNum(row[vol.column] as number)}` : "";
  const name = col === "value" ? "" : `${col.replace(/_/g, " ")}: `;
  return `${name}${typeof v === "number" ? fmtNum(v) : "none"}${base}${volText}`;
}

interface DroppedRow {
  label: string;
  figure: string;
  tieWith?: string;
  between?: [string, string];
  /** Round 4: ranks AHEAD of the table's leading row (J2: bookmark, Bag Charm and glass bottle before DIY kit). */
  ahead?: string;
}

/** A ranking question's direction: "lowest …" reads ascending, "the most …" descending (fastest / slowest by whether the measure is a time). */
const ASC_QUESTION = /\b(lowest|least|fewest|smallest|bottom|cheapest)\b/i;
const DESC_QUESTION = /\b(highest|most|top|biggest|largest|greatest|costliest)\b/i;
const FAST_QUESTION = /\b(fastest|quickest|soonest|shortest)\b/i;
const SLOW_QUESTION = /\b(slowest|longest)\b/i;

export function questionDirection(question: string, timeish: boolean): "asc" | "desc" | null {
  const asc = ASC_QUESTION.test(question) || (FAST_QUESTION.test(question) ? timeish : SLOW_QUESTION.test(question) ? !timeish : false);
  const desc = DESC_QUESTION.test(question) || (SLOW_QUESTION.test(question) ? timeish : FAST_QUESTION.test(question) ? !timeish : false);
  return asc && !desc ? "asc" : desc && !asc ? "desc" : null;
}

const MEASURE_STOP = new Set(["pct", "value", "the", "and", "with", "which", "what", "how", "does", "did"]);
const measureWords = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length > 2 && !MEASURE_STOP.has(w))
      .map((w) => w.replace(/s$/, "")),
  );

/** How well a result's ranked measure matches the question's words (the share of the measure's words the question says). */
export function measureScore(r: Gathered, col: string, question: string): number {
  const name = col === "value" ? (r.call.metric ?? r.call.derived?.name ?? r.label ?? "") : col;
  const m = measureWords(name.replace(/^.*\./, ""));
  if (!m.size) return 0;
  const q = measureWords(question);
  return [...m].filter((w) => q.has(w)).length / m.size;
}

/** The ranked block may skip this many left-out rows before the shown rows past them count as context (J18's "core anchors"). */
const MAX_BLOCK_GAP = 3;

interface RankingCheck {
  r: Gathered;
  col: string;
  dir: "asc" | "desc";
  labels: (string | null)[];
  /** The table lists its ranked rows in ranking order. */
  sorted: boolean;
  dropped: (DroppedRow & { i: number; kind: "ahead" | "between" | "tie" })[];
  /** The rows right after the ranked block, before the context rows the table shows past it — named, not inserted. */
  next: number[];
}

/**
 * The ranking each table follows, and the qualifying rows it drops. Round 2
 * checked only rows BETWEEN or LEVEL with the shown ones, only when the table
 * ran one way through the result, and let a remainder clause excuse them.
 * Round 4 (fix3 J2 and J18):
 *   - a row that ranks AHEAD of the table's leading row is dropped too (J2:
 *     bookmark 2, Bag Charm and glass bottle 6 ahead of DIY kit 10);
 *   - on a ranking question ("the lowest repeat rate") the direction is the
 *     question's, for the result whose measure the question names, so a table
 *     grouped some other way (J18: by "tier") is still checked — and flagged
 *     unsorted;
 *   - a remainder clause ("103 other groups") excuses only ties, never a row
 *     ahead of or between the rows shown;
 *   - shown rows far past the block (more than MAX_BLOCK_GAP left-out rows
 *     before them) are context, not the ranking: the rows in that gap are
 *     named as "next", not inserted.
 */
function rankingChecks(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[], question = ""): RankingCheck[] {
  if (!tableData?.length) return [];
  const cells = tableLabels(tableData);
  const remainder = cells.some((c) => REMAINDER_ROW.test(c)) || REMAINDER_NOTED.test(answer);
  const min = statedMinimum(answer);
  const candidates = gathered
    .filter((r) => r.status === "ok" && r.series && r.series.length >= 2 && !r.truncated && (r.ranked || r.call.derived || r.call.topKByChange))
    .map((r) => ({ r, col: rankColumn(r) }))
    .filter((x): x is { r: Gathered; col: string } => !!x.col)
    .map((x) => {
      const labels = x.r.series!.map((row) => rowLabel(x.r, row));
      return { ...x, labels, shown: labels.map((l, i) => (l && tableRowIndex(tableData, l) >= 0 ? i : -1)).filter((i) => i >= 0) };
    })
    .filter((x) => x.shown.length >= 2);
  // The result a ranking question reads: per set of row labels, the one whose measure the question names best.
  const groupKey = (labels: (string | null)[]) => JSON.stringify([...new Set(labels.filter(Boolean).map((l) => l!.toLowerCase()))].sort());
  const best = new Map<string, { score: number; at: number }>();
  candidates.forEach((x, at) => {
    const s = measureScore(x.r, x.col, question);
    const k = groupKey(x.labels);
    if (s > 0 && (!best.has(k) || s > best.get(k)!.score)) best.set(k, { score: s, at });
  });
  const out: RankingCheck[] = [];
  const seen = new Set<string>();
  candidates.forEach((x, at) => {
    const { r, col, labels, shown } = x;
    const rows = r.series!;
    const lv = lowVolumeRows(r as MetricResult);
    const qual = (i: number) => !!labels[i] && qualifies(r, i, lv, min);
    const num = (i: number) => typeof rows[i]![col] === "number" && Number.isFinite(rows[i]![col] as number);
    const val = (i: number) => rows[i]![col] as number;
    const shownQ = shown.filter(qual);
    const tablePos = (i: number) => tableRowIndex(tableData, labels[i]!);
    const inTable = shownQ.filter(num).sort((a, b) => tablePos(a) - tablePos(b));
    if (!inTable.length) return;
    const vals = inTable.map(val);
    const nonDec = vals.every((v, k) => k === 0 || v >= vals[k - 1]! - 1e-9);
    const nonInc = vals.every((v, k) => k === 0 || v <= vals[k - 1]! + 1e-9);
    const timeish = TIMEISH.test(`${r.label ?? ""} ${col}`);
    const asked = best.get(groupKey(labels))?.at === at ? questionDirection(question, timeish) : null;
    // Without a direction from the question, only the ranking the table FOLLOWS
    // (its rows run one way through the result) is checked — J18's supporting
    // customer counts, shown in rate order, are not a ranking of their own.
    const dir = asked ?? (vals.length >= 3 && nonDec !== nonInc ? (nonDec ? "asc" : "desc") : null);
    if (!dir) return;
    const ranked = rows
      .map((_, i) => i)
      .filter((i) => qual(i) && num(i))
      .sort((a, b) => (dir === "asc" ? val(a) - val(b) : val(b) - val(a)) || a - b);
    const shownSet = new Set(shown);
    const tieOf = (i: number) => shownQ.find((j) => sameRank(rows[i]![col], rows[j]![col]));
    const pos = ranked.map((i) => shownSet.has(i));
    const first = pos.indexOf(true);
    if (first < 0) return;
    const lead = labels[ranked[first]!]!;
    const dropped: RankingCheck["dropped"] = [];
    const flagged = new Set<number>();
    const add = (i: number, kind: "ahead" | "between" | "tie") => {
      const label = labels[i]!;
      if (flagged.has(i) || seen.has(label.toLowerCase())) return;
      // a remainder clause may account for a level row — never for one ahead of or between the rows shown
      if (kind === "tie" && remainder && !(CATCH_ALL.test(label.trim()) && firstMention(answer, label).at < 0)) return;
      flagged.add(i);
      seen.add(label.toLowerCase());
      const before = shownQ.filter((j) => j < i);
      const after = shownQ.filter((j) => j > i);
      const tie = tieOf(i);
      dropped.push({
        i,
        kind,
        label,
        figure: rowFigure(r, rows[i]!, col),
        ...(kind === "tie" && tie !== undefined
          ? { tieWith: labels[tie]! }
          : kind === "between" && before.length && after.length
            ? { between: [labels[Math.max(...before)]!, labels[Math.min(...after)]!] as [string, string] }
            : { ahead: lead }),
      });
    };
    for (let k = 0; k < first; k++) add(ranked[k]!, tieOf(ranked[k]!) !== undefined ? "tie" : "ahead");
    let gap: number[] = [];
    let next: number[] = [];
    const last = pos.lastIndexOf(true);
    for (let k = first + 1; k <= last; k++) {
      const i = ranked[k]!;
      if (pos[k]) {
        if (gap.length > MAX_BLOCK_GAP) {
          next = gap;
          break;
        }
        for (const g of gap) add(g, "between");
        gap = [];
      } else if (tieOf(i) !== undefined) add(i, "tie");
      else gap.push(i);
    }
    // a level row anywhere (a 0-repeat "infinite" code beside a shown one included)
    rows.forEach((_, i) => {
      if (!shownSet.has(i) && qual(i) && tieOf(i) !== undefined) add(i, "tie");
    });
    out.push({ r, col, dir, labels, sorted: dir === "asc" ? nonDec : nonInc, dropped, next: next.filter((i) => !flagged.has(i)) });
  });
  return out;
}

function droppedRows(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[], question = ""): DroppedRow[] {
  return rankingChecks(answer, tableData, gathered, question).flatMap((c) => c.dropped);
}

/**
 * Round 2 (J20, J18): a ranked table never silently drops a qualifying row
 * that ranks BETWEEN the rows it shows or LEVEL with one of them (a tie, an
 * "infinite" 0-repeat code included). Round 4: nor one that ranks AHEAD of
 * its leading row, whatever a remainder clause says. Rows under the minimum
 * volume — or under a minimum the answer itself states — may go.
 */
export function droppedRowFindings(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[], question = ""): string[] {
  return droppedRows(answer, tableData, gathered, question).map(
    (d) =>
      `[dropped row] ${d.label} (${d.figure}) ${d.tieWith ? `ties with ${d.tieWith}` : d.between ? `ranks between ${d.between[0]} and ${d.between[1]}` : `ranks ahead of ${d.ahead}`} in the ranking, but is not in the table — ` +
      "keep every qualifying row that ranks ahead of, between or level with the rows shown (or say in one clause why it is left out).",
  );
}

const NAMED_MAX = 6;
const namedList = (items: string[], more: string) => `${items.slice(0, NAMED_MAX).join("; ")}${items.length > NAMED_MAX ? `; and ${items.length - NAMED_MAX} more${more}` : ""}`;

/** The line finalize appends for what the (repaired) table still leaves out: level rows, and on a ranking question the rows right after its block. Null otherwise. */
export function droppedRowLine(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[], question = ""): string | null {
  const checks = rankingChecks(answer, tableData, gathered, question);
  const d = checks.flatMap((c) => c.dropped);
  const parts: string[] = [];
  if (d.length) parts.push(`Also in this ranking, not in the table: ${namedList(d.map((x) => `${x.label} (${x.figure})`), "")}.`);
  for (const c of checks) {
    if (!c.next.length || !questionDirection(question, TIMEISH.test(`${c.r.label ?? ""} ${c.col}`))) continue;
    parts.push(`Next in this ranking, not in the table: ${namedList(c.next.map((i) => `${c.labels[i]} (${rowFigure(c.r, c.r.series![i]!, c.col)})`), "")}.`);
  }
  return parts.length ? parts.join(" ") : null;
}

// ── Round 4: the ranked table is completed and sorted in code (J2, J18) ──────

interface CellFormat {
  str: boolean;
  prefix: string;
  suffix: string;
  comma: boolean;
  decimals: number;
}

function parseCell(v: unknown): { n: number; fmt: CellFormat } | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    const d = (String(v).split(".")[1] ?? "").length;
    return { n: v, fmt: { str: false, prefix: "", suffix: "", comma: false, decimals: d } };
  }
  if (typeof v !== "string") return null;
  const m = /^\s*(₹\s?|Rs\.?\s?)?(-?\d[\d,]*(?:\.(\d+))?)\s*(%)?\s*$/.exec(v);
  if (!m) return null;
  const n = Number(m[2]!.replace(/,/g, ""));
  return Number.isFinite(n) ? { n, fmt: { str: true, prefix: m[1] ?? "", suffix: m[4] ?? "", comma: m[2]!.includes(","), decimals: (m[3] ?? "").length } } : null;
}

function formatCell(n: number, f: CellFormat): string | number {
  if (!f.str) return Number(n.toFixed(f.decimals));
  const body = f.comma ? n.toLocaleString("en-IN", { minimumFractionDigits: f.decimals, maximumFractionDigits: f.decimals }) : n.toFixed(f.decimals);
  return `${f.prefix}${body}${f.suffix}`;
}

/** A result row's figures plus, by name, what the other results of the same breakdown give that group (J2's "Total First Buyers"). */
function sourceFigures(r: Gathered, i: number, gathered: Gathered[]): Record<string, number> {
  const row = r.series![i]!;
  const label = rowLabel(r, row)?.toLowerCase();
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(row)) if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  for (const s of gathered) {
    if (s === r || s.status !== "ok" || !s.series) continue;
    const other = s.series.find((x) => rowLabel(s, x)?.toLowerCase() === label);
    if (!other) continue;
    const name = (s.call.metric ?? s.call.derived?.name ?? s.label ?? "other").replace(/^.*\./, "");
    for (const [k, v] of Object.entries(other)) if (typeof v === "number" && Number.isFinite(v)) out[`${name}.${k}`] = v;
  }
  return out;
}

type ColumnMap = Map<string, { kind: "label" } | { kind: "num"; src: string; fmt: CellFormat }>;

/** Which result figure each table column shows, read off the rows the table already shows. Null when no column holds the row labels. */
function mapColumns(tableData: Row[], c: RankingCheck, gathered: Gathered[]): ColumnMap | null {
  const pairs = c.labels
    .map((l, i) => ({ i, at: l ? tableRowIndex(tableData, l) : -1 }))
    .filter((p) => p.at >= 0)
    .map((p) => ({ ...p, row: tableData[p.at]!, src: sourceFigures(c.r, p.i, gathered) }));
  if (pairs.length < 2) return null;
  const keys = [...new Set(tableData.flatMap((row) => Object.keys(row)))];
  const map: ColumnMap = new Map();
  for (const key of keys) {
    const isLabel = pairs.every((p) => typeof p.row[key] === "string" && tableRowIndex([{ [key]: p.row[key] }], c.labels[p.i]!) === 0);
    if (isLabel) {
      map.set(key, { kind: "label" });
      continue;
    }
    const parsed = pairs.map((p) => ({ p, cell: parseCell(p.row[key]) })).filter((x): x is { p: (typeof pairs)[number]; cell: NonNullable<ReturnType<typeof parseCell>> } => !!x.cell);
    if (parsed.length < 2) continue;
    const src = Object.keys(parsed[0]!.p.src).find((k) =>
      parsed.every(({ p, cell }) => typeof p.src[k] === "number" && Math.abs(cell.n - p.src[k]!) <= 0.5 * 10 ** -cell.fmt.decimals + 1e-9),
    );
    if (src) map.set(key, { kind: "num", src, fmt: parsed[0]!.cell.fmt });
  }
  return [...map.values()].some((v) => v.kind === "label") ? map : null;
}

/** At most this many rows are inserted per ranking; the rest stay named in the line. */
const MAX_INSERTED = 8;

/**
 * Round 4 (fix3 J18, J2): the ranked table, completed and sorted in code. The
 * qualifying rows it dropped AHEAD of or BETWEEN its rows are inserted (each
 * figure formatted like the column it lands in, "—" where no result figure
 * maps), and the ranked rows are put in the ranking's order — J18's table
 * grouped by "tier" becomes lowest first. Rows the ranking does not cover
 * (low volume, a remainder row, an "infinite" row with no figure) keep their
 * order after the ranked ones. Null when nothing changes.
 */
export function rankedTableRepair<T extends Row>(
  tableData: T[] | null | undefined,
  gathered: Gathered[],
  question: string,
  answer: string,
): { table: T[]; added: string[] } | null {
  if (!tableData?.length) return null;
  let table: Row[] = [...tableData];
  const added: string[] = [];
  let changed = false;
  for (const c of rankingChecks(answer, tableData, gathered, question)) {
    const ins = c.dropped.filter((d) => d.kind !== "tie").slice(0, MAX_INSERTED);
    if (!ins.length && c.sorted) continue;
    const map = ins.length ? mapColumns(table, c, gathered) : null;
    if (map) {
      const keys = [...new Set(table.flatMap((row) => Object.keys(row)))];
      for (const d of ins) {
        const src = sourceFigures(c.r, d.i, gathered);
        const row: Row = {};
        for (const k of keys) {
          const m = map.get(k);
          row[k] = !m ? "—" : m.kind === "label" ? d.label : typeof src[m.src] === "number" ? formatCell(src[m.src]!, m.fmt) : "—";
        }
        table.push(row);
        added.push(`${d.label} (${d.figure})`);
      }
    }
    // the ranked rows in ranking order; everything else after them, as it was
    const rankOf = (row: Row) => {
      const i = c.labels.findIndex((l) => l && tableRowIndex([row], l) === 0);
      if (i < 0) return null;
      const v = c.r.series![i]![c.col];
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    };
    const ranked = table.map((row, at) => ({ row, at, v: rankOf(row) }));
    const sorted = [
      ...ranked.filter((x) => x.v !== null).sort((a, b) => (c.dir === "asc" ? a.v! - b.v! : b.v! - a.v!) || a.at - b.at),
      ...ranked.filter((x) => x.v === null),
    ].map((x) => x.row);
    if (map || sorted.some((row, k) => row !== table[k])) changed = true;
    table = sorted;
  }
  return changed ? { table: table as T[], added } : null;
}

/**
 * Round 2 (J20): the ranked TABLE is never headed by a low-volume row — the
 * rows under the minimum volume move below the last qualifying row, each
 * group in its own order. Null when nothing moves.
 */
export function lowVolumeLast<T extends Row>(tableData: T[] | null | undefined, gathered: Gathered[]): T[] | null {
  if (!tableData || tableData.length < 2) return null;
  const low = new Set<string>();
  const ok = new Set<string>();
  for (const r of gathered) {
    const lv = lowVolumeRows(r as MetricResult);
    if (!lv) continue;
    r.series!.forEach((row, i) => {
      const l = rowLabel(r, row);
      if (l) (lv.low.has(i) ? low : ok).add(l);
    });
  }
  if (!low.size) return null;
  const matches = (row: Row, labels: Set<string>) => [...labels].some((l) => tableRowIndex([row], l) === 0);
  const isOk = tableData.map((row) => matches(row, ok));
  const isLow = tableData.map((row, i) => !isOk[i] && matches(row, low));
  const lastOk = isOk.lastIndexOf(true);
  if (lastOk < 0 || !isLow.some((x, i) => x && i < lastOk)) return null;
  const moved = tableData.filter((_, i) => isLow[i]);
  const out: T[] = [];
  tableData.forEach((row, i) => {
    if (isLow[i]) return;
    out.push(row);
    if (i === lastOk) out.push(...moved);
  });
  return out;
}

// ── Superlatives agree with the rows shown (J2) ─────────────────────────────

type Dir = "max" | "min";
const SUPERLATIVE = /\b(fastest|quickest|soonest|slowest|shortest|longest|highest|lowest|largest|smallest|biggest|greatest|fewest|the most|the least)\b(?!\s+of\b)/gi;
export const TIMEISH = /day|gap|time|hour|lag|duration|wait|week/i;
/** The sentence restricts the comparison to the rows with enough volume. */
const VOLUME_QUALIFIER = /high(?:er)?[- ]volume|(?:main|major|meaningful|significant|sizeable|real)[- ]volume|\bscaled\b|at least \d|\d+ or more|≥\s*\d|>=\s*\d|qualif|excluding low|enough (?:orders|customers|buyers|volume)|minimum|larger (?:groups|categories)|major (?:groups|categories)/i;

function directionOf(word: string, timeish: boolean): Dir {
  const w = word.toLowerCase().replace(/^the /, "");
  if (w === "fastest" || w === "quickest" || w === "soonest") return timeish ? "min" : "max";
  if (w === "slowest") return timeish ? "max" : "min";
  return ["highest", "largest", "biggest", "greatest", "most", "longest"].includes(w) ? "max" : "min";
}

interface Mention {
  key: string;
  at: number;
  end: number;
}

/** Every row label named in the text, whole word, any case — a label inside a longer one ("Bottle" in "glass bottle") is not a mention. */
function mentions(text: string, keys: string[]): Mention[] {
  const all: Mention[] = [];
  for (const key of keys) {
    if (key.length < 2 || /^\d+(\.\d+)?$/.test(key)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(key)}(?![A-Za-z0-9])`, "gi");
    for (const m of text.matchAll(re)) all.push({ key, at: m.index!, end: m.index! + m[0].length });
  }
  return all.filter((m) => !all.some((o) => o !== m && o.end - o.at > m.end - m.at && o.at <= m.at && o.end >= m.end));
}

export interface Claim {
  r: Gathered;
  index: number;
  subject: string;
  word: string;
  dir: Dir;
  clause: string;
  sentence: string;
}

/** Each superlative in the answer, with the row it crowns (the label named nearest before it in its clause). */
export function superlativeClaims(answer: string, gathered: Gathered[]): Claim[] {
  const byKey = new Map<string, { r: Gathered; index: number; label: string }[]>();
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series) continue;
    r.series.forEach((row, index) => {
      const label = rowLabel(r, row);
      if (!label) return;
      const k = label.trim().toLowerCase();
      byKey.set(k, [...(byKey.get(k) ?? []), { r, index, label }]);
    });
  }
  if (!byKey.size) return [];
  const keys = [...byKey.keys()];
  const out: Claim[] = [];
  for (const sentence of answer.split(/(?<=[.!?])\s+|\n+/)) {
    for (const clause of sentence.split(/;\s+|,\s+|\s+(?:while|whereas|but)\s+|\s+[—–]\s+/)) {
      for (const w of clause.matchAll(SUPERLATIVE)) {
        const ms = mentions(clause, keys);
        const before = ms.filter((m) => m.end <= w.index!).sort((a, b) => b.at - a.at)[0];
        const subject = before ?? ms.filter((m) => m.at >= w.index!).sort((a, b) => a.at - b.at)[0];
        if (!subject) continue;
        for (const ref of byKey.get(subject.key)!) {
          const timeish = TIMEISH.test(`${ref.r.label} ${rankColumn(ref.r) ?? ""}`);
          out.push({ r: ref.r, index: ref.index, subject: ref.label, word: w[0], dir: directionOf(w[0], timeish), clause, sentence });
        }
      }
    }
  }
  return out;
}

/** The numbers a clause states ("2,298.00", "10", "51"). */
export function clauseNumbers(clause: string): number[] {
  return [...clause.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ""))).filter(Number.isFinite);
}

export const statesFigure = (nums: number[], v: number) =>
  nums.some((n) => Math.abs(n - v) < 0.005 * Math.max(1, Math.abs(v)) || Math.round(v) === n || Math.round(v * 10) / 10 === n);

interface Contradiction {
  subject: string;
  word: string;
  clause: string;
  subjectValue: number;
  winners: string[];
  winnerValue: number;
  /** The winners' volumes, as "6 counted" / "17 total orders" (round 4 repair text). */
  winnerVolumes: string[];
  /** True when a winner is a row the answer does not show (folded into "N other groups"). */
  hidden: boolean;
}

function contradictions(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[]): Contradiction[] {
  const groups = new Map<string, Claim[]>();
  for (const c of superlativeClaims(answer, gathered)) {
    const k = `${c.sentence}\u0000${c.clause}\u0000${c.word}\u0000${c.subject}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const out: Contradiction[] = [];
  for (const claims of groups.values()) {
    const nums = clauseNumbers(claims[0]!.clause);
    const speed = /fastest|quickest|soonest|slowest/i.test(claims[0]!.word);
    let verdict: Contradiction | null = null;
    let supported = false;
    let candidates = 0;
    for (const c of claims) {
      const rows = c.r.series!;
      const subj = rows[c.index]!;
      const vol = volumeOf(c.r as MetricResult);
      const rc = rankColumn(c.r);
      const cols = [rc, ...Object.keys(subj).filter((k) => k !== rc && !k.startsWith("_") && k !== vol?.column && !/^(count|numerator|denominator|share_|prior|change)/.test(k))].filter(
        (k): k is string => !!k && typeof subj[k] === "number",
      );
      const col = cols.find((k) => statesFigure(nums, subj[k] as number) && (!speed || TIMEISH.test(`${c.r.label} ${k}`)));
      if (!col) continue;
      candidates++;
      const lv = lowVolumeRows(c.r as MetricResult);
      const restricted = VOLUME_QUALIFIER.test(c.sentence);
      const min = restricted ? statedMinimum(c.sentence) : null;
      const isShown = (label: string) => (tableData?.length ? tableRowIndex(tableData, label) >= 0 : firstMention(answer, label).at >= 0);
      // Round 4 (fix3 J2): the claim is checked against EVERY group of the
      // result, not only the rows shown — "DIY kit return fastest (10)" was
      // "true" of the table while bookmark (2), Bag Charm and glass bottle (6)
      // sat in "103 other groups". A hidden row competes when it qualifies
      // (not low volume); a shown row competes unless the sentence restricts
      // the claim to the rows with volume.
      const shown = rows
        .map((row, i) => ({ row, i, label: rowLabel(c.r, row) }))
        .filter(({ label, i }) => label && i !== c.index)
        // a sentence that restricts the claim to the rows with volume but states
        // no minimum ("among main volume categories") is held to the rows shown
        .filter(({ label, i }) => (isShown(label!) ? !restricted || qualifies(c.r, i, lv, min) : (!restricted || min !== null) && qualifies(c.r, i, lv, min)))
        .filter(({ row }) => typeof row[col] === "number" && Number.isFinite(row[col] as number));
      const sv = subj[col] as number;
      const better = shown.filter(({ row }) => (c.dir === "max" ? (row[col] as number) > sv + 1e-9 : (row[col] as number) < sv - 1e-9));
      if (!better.length) {
        supported = true;
        break;
      }
      const best = better.reduce((b, x) => (c.dir === "max" ? Math.max(b, x.row[col] as number) : Math.min(b, x.row[col] as number)), c.dir === "max" ? -Infinity : Infinity);
      const top = better.filter(({ row }) => sameRank(row[col], best));
      verdict ??= {
        subject: c.subject,
        word: c.word.replace(/^the /i, ""),
        clause: c.clause.trim(),
        subjectValue: sv,
        winners: top.map(({ label }) => label!),
        winnerValue: best,
        winnerVolumes: top.map(({ row }) => (vol && typeof row[vol.column] === "number" ? `${fmtNum(row[vol.column] as number)} ${vol.column === "count" ? "counted" : vol.what}` : "")).filter(Boolean),
        hidden: top.some(({ label }) => !isShown(label!)),
      };
    }
    if (!supported && candidates && verdict) out.push(verdict);
  }
  return out;
}

/**
 * Round 2 (J2): a superlative in the prose ("DIY kit buyers return fastest",
 * "the highest", "the most") agrees with the rows the answer shows — the
 * table, or the rows the prose names when there is none. Low-volume rows
 * leave the comparison only when the sentence says so ("high-volume", "at
 * least 30 …"). The claim is checked on the result whose figure the clause
 * states; a superlative it cannot tie to a figure is left alone.
 */
export function superlativeFindings(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[]): string[] {
  return contradictions(answer, tableData, gathered).map(
    (c) =>
      `[superlative] "${c.clause}" — ${c.subject} (${fmtNum(c.subjectValue)}) is not the ${c.word} of the ${c.hidden ? "groups (including those not shown)" : "rows the answer shows"}: ${c.winners.join(" and ")} ${c.winners.length > 1 ? "are" : "is"} at ${fmtNum(c.winnerValue)}. ` +
      `Name the row that is the ${c.word}, or say which rows the claim covers (e.g. "of the categories with at least N …").`,
  );
}

/**
 * Round 4 (fix3 J2): the false superlative's CLAUSE is replaced with the true
 * one — round 3 appended "Correction: …" (and before that checked only the
 * rows shown), so the wrong claim stood. "DIY kit buyers return fastest at a
 * median of 10 days (223 repeat buyers)" → "bookmark is the fastest (2; 6
 * counted); DIY kit is at 10". A clause not found verbatim gets the old
 * correction line appended. The answer unchanged when nothing is false.
 */
export function superlativeRepair(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[]): string {
  let out = answer;
  for (const c of contradictions(answer, tableData, gathered)) {
    const winners = c.winners.join(" and ");
    const vols = c.winnerVolumes.length ? `; ${c.winnerVolumes.join(" and ")}` : "";
    const text = `${winners} ${c.winners.length > 1 ? "are" : "is"} the ${c.word} (${fmtNum(c.winnerValue)}${vols}); ${c.subject} is at ${fmtNum(c.subjectValue)}`;
    const at = out.indexOf(c.clause);
    if (at >= 0) {
      const tail = /[.!?]$/.test(c.clause) ? c.clause.slice(-1) : "";
      out = `${out.slice(0, at)}${text}${tail}${out.slice(at + c.clause.length)}`;
    } else {
      out = `${out} Correction: ${winners} ${c.winners.length > 1 ? "are" : "is"} the ${c.word} (${fmtNum(c.winnerValue)}), not ${c.subject} (${fmtNum(c.subjectValue)}).`;
    }
  }
  return out;
}

/**
 * Round 4 (fix3 J2): a stats tile that crowns a row ("Fastest Key Category:
 * DIY kit (10 days)") is checked like a sentence; a false one names the true
 * winner. Null when no tile changes.
 */
export function superlativeTileRepair<B extends { kind: string }>(blocks: B[] | null | undefined, gathered: Gathered[]): B[] | null {
  if (!blocks?.length) return null;
  let changed = false;
  const out = blocks.map((b) => {
    const stats = (b as unknown as { stats?: { label: string; value: string }[] }).stats;
    if (b.kind !== "stats" || !Array.isArray(stats)) return b;
    const next = stats.map((s) => {
      if (typeof s.label !== "string" || typeof s.value !== "string" || !new RegExp(SUPERLATIVE.source, "i").test(s.label)) return s;
      // the tile read as one clause: "DIY kit (10 days) fastest key category"
      const [c] = contradictions(`${s.value} ${s.label.toLowerCase()}`, null, gathered);
      if (!c) return s;
      changed = true;
      return { ...s, value: `${c.winners.join(" and ")} (${fmtNum(c.winnerValue)})` };
    });
    return { ...b, stats: next } as B;
  });
  return changed ? out : null;
}

/** The correction finalize appends when the revised answer still makes a superlative its own rows contradict. Null otherwise. */
export function superlativeLine(answer: string, tableData: Row[] | null | undefined, gathered: Gathered[]): string | null {
  const c = contradictions(answer, tableData, gathered);
  if (!c.length) return null;
  return c
    .map((x) => `Correction: of the rows shown, ${x.winners.join(" and ")} ${x.winners.length > 1 ? "are" : "is"} the ${x.word} (${fmtNum(x.winnerValue)}), not ${x.subject} (${fmtNum(x.subjectValue)}).`)
    .join(" ");
}

// ── Round 3 (4-Oct-2026 fix2 re-judge): the lead measure is the question's reading (J20) ─
// The composer returned two per-repeat-customer columns — first-order discount
// ÷ repeaters (981.08) and all the code's discount ÷ repeaters (1,041.61) — and
// ordered by the first-order one, which the question never asked for; the
// answer then led with 981.08 and called 1,041.61 "total discount".

const PER_COLUMN = /^(.+)_per_(.+)$/;
/** A restriction in a per-X column's numerator ("first_order_discount") the question must name for it to be the reading. */
const RESTRICTION = /(?:^|_)(first|initial|second|new|returning|last)(?=_|$)/gi;

function unaskedRestriction(prefix: string, question: string): boolean {
  const q = question.toLowerCase();
  return [...prefix.matchAll(RESTRICTION)].some((m) => !new RegExp(`\\b${m[1]!.toLowerCase()}\\b`).test(q));
}

/** The per-X columns of these rows that share `col`'s denominator (siblings), `col` included. */
function perSiblings(rows: Row[], col: string): string[] {
  const m = PER_COLUMN.exec(col);
  if (!m) return [];
  return Object.keys(rows[0] ?? {}).filter((k) => {
    const s = PER_COLUMN.exec(k);
    return !!s && s[2] === m[2] && rows.some((row) => typeof row[k] === "number");
  });
}

/**
 * The per-X column that answers the question when the result is ordered by a
 * restricted one: "first_order_discount_per_repeat_customer" when the
 * question never says "first" → its unrestricted sibling
 * ("total_discount_per_repeat_customer"). Null when the order already is the
 * reading, or there is no unrestricted sibling.
 */
export function readingPerColumn(rows: Row[], current: string, question: string): string | null {
  const m = PER_COLUMN.exec(current);
  if (!m || !unaskedRestriction(m[1]!, question)) return null;
  return perSiblings(rows, current).find((k) => k !== current && !unaskedRestriction(PER_COLUMN.exec(k)![1]!, question)) ?? null;
}

type Step = { orderBy?: unknown };

/**
 * Round 3 (J20): a custom formula's result is ordered by the per-X column the
 * QUESTION reads, in code, before the answer sees it — its rows re-sorted
 * (same direction, no value last) and its last step's orderBy rewritten, so
 * the ranking, the lead and every check below read the right measure.
 */
export function readingOrder<T extends Pick<MetricResult, "call" | "status" | "series">>(results: T[], question: string): T[] {
  return results.map((r) => {
    const q = r.call.derived?.query as unknown as { steps?: Step[] } | undefined;
    const steps = q?.steps;
    if (r.status !== "ok" || !r.series?.length || !steps?.length) return r;
    const last = steps[steps.length - 1]!;
    const ob = Array.isArray(last.orderBy) && typeof last.orderBy[0] === "string" ? (last.orderBy as string[]) : null;
    if (!ob) return r;
    const desc = ob[0]!.startsWith("-");
    const reading = readingPerColumn(r.series, ob[0]!.replace(/^[-+]/, ""), question);
    if (!reading) return r;
    const val = (row: Row) => (typeof row[reading] === "number" && Number.isFinite(row[reading] as number) ? (row[reading] as number) : null);
    const series = r.series
      .map((row, i) => ({ row, i }))
      .sort((a, b) => {
        const va = val(a.row);
        const vb = val(b.row);
        if (va === null || vb === null) return va === null && vb === null ? a.i - b.i : va === null ? 1 : -1;
        return (desc ? vb - va : va - vb) || a.i - b.i;
      })
      .map(({ row }) => row);
    const orderBy = [`${desc ? "-" : ""}${reading}`, ...ob.filter((o) => o.replace(/^[-+]/, "") !== reading)];
    const derived = { ...r.call.derived!, query: { ...q, steps: [...steps.slice(0, -1), { ...last, orderBy }] } };
    return { ...r, call: { ...r.call, derived } as unknown as MetricCall, series };
  });
}

/**
 * Round 3 (J20): the lead row's FIRST figure is the reading measure, with its
 * own label. When the answer opens the lead row on a sibling (partial)
 * measure — "GG100 cost the most at ₹981.08 in first-order discount
 * (₹1,041.61 total discount)" — finalize puts the reading first, each number
 * with its own name. Null when the lead is already right or nothing applies.
 */
export function measureLeadLine(answer: string, gathered: Gathered[]): string | null {
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series?.length || !r.call.derived) continue;
    const col = rankColumn(r);
    if (!col) continue;
    const sibs = perSiblings(r.series, col).filter((k) => k !== col);
    if (!sibs.length) continue;
    const rows = r.series;
    const lv = lowVolumeRows(r as MetricResult);
    const steps = (r.call.derived.query as unknown as { steps?: Step[] }).steps ?? [];
    const ob = steps[steps.length - 1]?.orderBy;
    const desc = !(Array.isArray(ob) && typeof ob[0] === "string" && !ob[0].startsWith("-"));
    let lead = -1;
    rows.forEach((row, i) => {
      const v = row[col];
      if (lv?.low.has(i) || typeof v !== "number" || !rowLabel(r, row)) return;
      const b = lead >= 0 ? (rows[lead]![col] as number) : null;
      if (b === null || (desc ? v > b : v < b)) lead = i;
    });
    if (lead < 0) continue;
    const row = rows[lead]!;
    const label = rowLabel(r, row)!;
    const at = firstMention(answer, label).at;
    if (at < 0) continue;
    const rest = sentenceAt(answer, at).slice(sentenceAt(answer, at).toLowerCase().indexOf(label.toLowerCase()) + label.length);
    const first = clauseNumbers(rest).find((n) => [col, ...sibs].some((k) => statesFigure([n], row[k] as number)));
    if (first === undefined || statesFigure([first], row[col] as number)) continue;
    const words = (k: string) => k.replace(/_inr$/, "").replace(/_/g, " ");
    const [, prefix, denom] = PER_COLUMN.exec(col)!;
    const numKey = Object.keys(row).find((k) => k !== col && !PER_COLUMN.test(k) && k.startsWith(prefix!) && typeof row[k] === "number");
    const denKey = Object.keys(row).find((k) => k !== col && !PER_COLUMN.test(k) && k.startsWith(denom!) && typeof row[k] === "number");
    // rupees when the numerator is (its column ends _inr); the per-X figure is then rupees too
    const cur = numKey?.endsWith("_inr") ? "₹" : "";
    const parts = numKey && denKey ? ` (${words(numKey)} ${cur}${fmtNum(row[numKey] as number)} ÷ ${fmtNum(row[denKey] as number)} ${words(denKey)})` : "";
    const others = sibs.filter((k) => typeof row[k] === "number").map((k) => `${words(k)} ${cur}${fmtNum(row[k] as number)}`);
    return `${label}: ${words(col)} ${cur}${fmtNum(row[col] as number)}${parts}${others.length ? `; ${others.join("; ")} is a partial reading` : ""}.`;
  }
  return null;
}

// ── Round 4 (4-Oct-2026 fix3 re-judge): finite superlatives, replaced claims, the waterfall ─

/**
 * The qualifying rows of a per-X result whose X is 0 — the figure is
 * infinite, not missing (J20: DIY100, BTS100 and PILOTSTORE100 created no
 * repeat customer). Empty when the column is not a per-X measure.
 */
export function infiniteRows(r: Gathered, col: string): number[] {
  const rows = r.series ?? [];
  const div = divisorOf(r, col);
  if (!div || !rows.length) return [];
  const lv = lowVolumeRows(r as MetricResult);
  return rows
    .map((row, i) => ({ row, i }))
    .filter(({ row, i }) => !lv?.low.has(i) && !!rowLabel(r, row) && !(typeof row[col] === "number" && Number.isFinite(row[col] as number)) && row[div.den] === 0)
    .map(({ i }) => i);
}

/**
 * The numerator and denominator columns of a per-X measure: from the custom
 * formula itself (a compute / select whose expression divides two columns —
 * fix5 J20: cost_per_repeat_customer = total_discount_inr / repeat_cust), else
 * from the column's name ("<num>_per_<den>" with a "<den>…" column on the
 * rows). Null when the column is not a division.
 */
export function divisorOf(r: Gathered, col: string): { num: string | null; den: string; denWords: string } | null {
  const rows = r.series ?? [];
  const first = rows[0] ?? {};
  const per = PER_COLUMN.exec(col);
  const denWords = (den: string) => (per ? per[2]! : den).replace(/_/g, " ");
  const steps = (r.call.derived?.query as { steps?: { compute?: unknown[]; select?: unknown[] }[] } | undefined)?.steps ?? [];
  for (const st of steps) {
    for (const e of [...(st.compute ?? []), ...(st.select ?? [])] as { name?: string; expr?: { op?: string; args?: unknown[] } }[]) {
      if (e?.name !== col || e.expr?.op !== "/" || !Array.isArray(e.expr.args)) continue;
      const [n, d] = e.expr.args;
      if (typeof d === "string" && d in first) return { num: typeof n === "string" && n in first ? n : null, den: d, denWords: denWords(d) };
    }
  }
  if (!per) return null;
  const den = Object.keys(first).find((k) => k !== col && !PER_COLUMN.test(k) && k.startsWith(per[2]!) && rows.some((row) => typeof row[k] === "number"));
  return den ? { num: Object.keys(first).find((k) => k !== col && !PER_COLUMN.test(k) && k.startsWith(per[1]!)) ?? null, den, denWords: denWords(den) } : null;
}

/**
 * Round 4 (fix3 J20): "GG100 costs the most" is true only of the FINITE
 * figures when qualifying rows divide by zero. The superlative is qualified in
 * place ("the most of the finite figures") and one sentence after it names
 * the infinite rows, which rank worst (rule 20(f)). Unchanged when the
 * sentence already says finite / infinite or nothing divides by zero.
 */
export function finiteRepair(answer: string, gathered: Gathered[]): string {
  let out = answer;
  const done = new Set<Gathered>();
  for (const claim of superlativeClaims(answer, gathered)) {
    if (claim.dir !== "max" || done.has(claim.r) || /\b(?:in)?finite\b/i.test(claim.sentence)) continue;
    const col = rankColumn(claim.r);
    if (!col) continue;
    const inf = infiniteRows(claim.r, col);
    const subj = claim.r.series![claim.index]!;
    if (!inf.length || typeof subj[col] !== "number" || !statesFigure(clauseNumbers(claim.clause), subj[col] as number)) continue;
    if (lowVolumeRows(claim.r as MetricResult)?.low.has(claim.index)) continue;
    const sAt = out.indexOf(claim.sentence);
    if (sAt < 0) continue;
    const wAt = claim.sentence.indexOf(claim.word);
    if (wAt < 0) continue;
    done.add(claim.r);
    const names = inf.map((i) => rowLabel(claim.r, claim.r.series![i]!)!);
    const den = divisorOf(claim.r, col)!.denWords;
    const words = col.replace(/_inr$/, "").replace(/_/g, " ");
    const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!;
    // the infinite rows are named once — not again when the answer already says it
    const note = /\binfinite\b/i.test(out)
      ? ""
      : ` ${list} ${names.length > 1 ? "have" : "has"} no ${den}, so ${names.length > 1 ? "their" : "its"} ${words} is infinite — ${names.length > 1 ? "they rank" : "it ranks"} worst.`;
    const sentence = `${claim.sentence.slice(0, wAt + claim.word.length)} of the finite figures${claim.sentence.slice(wAt + claim.word.length)}${note}`;
    out = `${out.slice(0, sAt)}${sentence}${out.slice(sAt + claim.sentence.length)}`;
  }
  return out;
}

const WATERFALL_WINDOWS = /(\d{4}-\d{2}-\d{2})\s*→\s*(\d{4}-\d{2}-\d{2})\s+vs\s+(\d{4}-\d{2}-\d{2})\s*→\s*(\d{4}-\d{2}-\d{2})/;
const dayNum = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
const overlapShare = (a: [string, string], b: [string, string]) => {
  const lo = Math.max(dayNum(a[0]), dayNum(b[0]));
  const hi = Math.min(dayNum(a[1]), dayNum(b[1]));
  return hi < lo ? 0 : (hi - lo + 1) / (dayNum(a[1]) - dayNum(a[0]) + 1);
};
/** A step label that is a bare id (a SKU or variant number), never a name an owner reads. */
const RAW_ID = /^\d{6,}$/;

/**
 * Round 4 (fix3 J17): the investigation's contribution waterfall rides on the
 * answer only when it agrees with it. Dropped when its prior window is a
 * different cut of the period the answer compares against (the RCA's
 * same-length "2 Aug → 31 Aug" beside an answer on the whole of August, a
 * second, unlabelled August figure), or when its steps are bare ids (SKU
 * numbers) with no names. Null when nothing is dropped; else the blocks
 * without it and why.
 */
export function waterfallRepair<B extends { kind: string }>(blocks: B[] | null | undefined, gathered: Pick<MetricResult, "call" | "status">[]): { blocks: B[]; dropped: string[] } | null {
  if (!blocks?.some((b) => b.kind === "waterfall")) return null;
  const windows: [string, string][] = [];
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    const dr = r.call.dateRange;
    if (dr?.start && dr.end) windows.push([dr.start, dr.end]);
    const cw = (r.call.topKByChange as { compareWindow?: { start?: string; end?: string } } | undefined)?.compareWindow;
    if (cw?.start && cw.end) windows.push([cw.start, cw.end]);
  }
  const dropped: string[] = [];
  const kept = blocks.filter((b) => {
    if (b.kind !== "waterfall") return true;
    const w = b as unknown as { title?: string; steps?: { label: string; kind: string }[] };
    const m = WATERFALL_WINDOWS.exec(w.title ?? "");
    if (m) {
      const cur: [string, string] = [m[1]!, m[2]!];
      const prior: [string, string] = [m[3]!, m[4]!];
      const answersCur = windows.some((x) => x[0] === cur[0] && x[1] === cur[1]);
      const other = windows.find((x) => !(x[0] === prior[0] && x[1] === prior[1]) && !(x[0] === cur[0] && x[1] === cur[1]) && overlapShare(prior, x) >= 0.5);
      if (answersCur && other) {
        dropped.push(`waterfall "${w.title}": its prior period ${prior[0]} → ${prior[1]} is not the answer's ${other[0]} → ${other[1]}`);
        return false;
      }
    }
    const raw = (w.steps ?? []).filter((s) => s.kind === "delta" && RAW_ID.test(String(s.label).trim()));
    if (raw.length) {
      dropped.push(`waterfall "${w.title}": ${raw.length} step${raw.length > 1 ? "s are" : " is"} a bare id (${raw.map((s) => s.label).join(", ")})`);
      return false;
    }
    return true;
  });
  return dropped.length ? { blocks: kept, dropped } : null;
}

// ── The answer-shaping chain finalize runs (ASK_ROLES), in one place ─────────
// graph.ts finalize calls these two; the round-4 replay tests call the same
// functions on the saved transcripts (answer-checks-r4.test.ts).

interface Shapeable {
  answer?: string | null;
  tableData?: Row[] | null;
  blocks?: { kind: string }[] | null;
}

/** answer-table.ts: the turn's table is built in code; `superlative` is its winner check, in place of superlativeRepair. */
export interface ShapeOptions {
  builtTable?: boolean;
  superlative?: (answer: string) => string;
}

/**
 * Before the card is cut (finalize, ahead of finalizeStep): a low-volume lead
 * is repaired (a crowning sentence replaced, round 4), the lead row opens on
 * the reading measure (J20 round 3), low-volume rows move below the
 * qualifying ones in the table (J20 round 2). Mutates `result`.
 */
export function shapeDraftAnswer(result: Shapeable, gathered: Gathered[], opts: ShapeOptions = {}): void {
  result.answer = lowVolumeLeadRepair(result.answer ?? "", gathered);
  const measureNote = measureLeadLine(result.answer ?? "", gathered);
  if (measureNote) result.answer = `${measureNote} ${result.answer ?? ""}`.trim();
  if (opts.builtTable) return; // the table is built in code (answer-table.ts) — nothing to reorder
  const reordered = lowVolumeLast(result.tableData, gathered);
  if (reordered) result.tableData = reordered;
}

/**
 * After the last validate pass (finalize, after finalizeStep): calendar days
 * in the line (J2); the ranked table completed and sorted, before the
 * remainder line reads it (round 4, J18 / J2); the remainder and what the
 * table still leaves out (round 2-3); a false superlative replaced in its
 * clause and in a tile, checked against every group (round 4, J2); "finite"
 * on a superlative over rows that divide by zero (round 4, J20); a waterfall
 * that disagrees with the answer removed (round 4, J17). Mutates `finalized`;
 * returns what it removed, for the log.
 */
export function shapeFinalAnswer(finalized: Shapeable & { answer: string }, question: string, gathered: Gathered[], opts: ShapeOptions = {}): { removed: string[] } {
  finalized.answer = calendarDaysInline(finalized.answer, gathered);
  if (opts.builtTable) {
    // answer-table.ts: the table is built in code, complete and in order, so
    // the table repairs and the dropped-row / remainder lines have nothing to
    // do; the one prose check left is the superlative against the computed winner.
    if (opts.superlative) finalized.answer = opts.superlative(finalized.answer);
    return finishShape(finalized, gathered, question);
  }
  const before = finalized.tableData;
  const completed = rankedTableRepair(before, gathered, question, finalized.answer);
  if (completed) {
    finalized.tableData = completed.table;
    if (finalized.blocks?.length) {
      const same = JSON.stringify(before);
      finalized.blocks = finalized.blocks.map((b) =>
        b.kind === "table" && JSON.stringify((b as { rows?: unknown }).rows) === same ? { ...b, rows: completed.table } : b,
      );
    }
    // batch-3 f10: the rows put back are the table's business, never a sentence in the owner's text
    // ("Added to the table, in ranking order: ig (37,336.07)."); the review log keeps them
    if (completed.added.length) logger.info({ added: completed.added }, "ask: ranked rows the draft's table left out — added to the table");
  }
  const remainderNote = breakdownRemainderLine(finalized.answer, finalized.tableData, question, gathered);
  if (remainderNote) finalized.answer = `${finalized.answer} ${remainderNote}`.trim();
  const droppedNote = droppedRowLine(finalized.answer, finalized.tableData, gathered, question);
  if (droppedNote) finalized.answer = `${finalized.answer} ${droppedNote}`.trim();
  finalized.answer = superlativeRepair(finalized.answer, finalized.tableData, gathered);
  return finishShape(finalized, gathered, question);
}

/** The steps both paths share: a crowning tile, "finite", a waterfall that disagrees with the answer. */
function finishShape(finalized: Shapeable & { answer: string }, gathered: Gathered[], question: string): { removed: string[] } {
  finalized.answer = gateLeadRepair(finalized.answer, question);
  finalized.answer = lowVolumeMentionRepair(finalized.answer, gathered);
  finalized.answer = unsupportedCauseRepair(finalized.answer);
  finalized.answer = repeatedClaimRepair(finalized.answer, gathered);
  const tiles = superlativeTileRepair(finalized.blocks, gathered);
  if (tiles) finalized.blocks = tiles;
  finalized.answer = finiteRepair(finalized.answer, gathered);
  const waterfall = waterfallRepair(finalized.blocks, gathered);
  if (waterfall) finalized.blocks = waterfall.blocks;
  return { removed: waterfall?.dropped ?? [] };
}

// ── Round 5 (fix5 re-judge): the gate's verdict does not lead; a cause cites a figure ─

/** The anomaly gate's verdict sentence ("… was WITHIN its normal range: ₹14.6L vs expected ₹12.0L"). */
const GATE_VERDICT = /\b(?:within|outside|beyond) (?:its|the) normal range\b/i;
/** A question about normality, an anomaly or a cause — the gate's verdict IS its answer then. */
const ASKS_NORMALITY = /\b(?:why|normal|unusual|abnormal|anomal\w*|expected|spike[sd]?|crash(?:ed)?|plunge[sd]?|surge[sd]?|worr(?:y|ied)|concern(?:ed|ing)?|alarm(?:ing)?|strange|odd)\b/i;
const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z₹"(•])/;

export function asksAboutNormality(question: string): boolean {
  return ASKS_NORMALITY.test(question);
}

/**
 * Round 5 (fix5 J17): the answer opened with the anomaly gate's verdict
 * ("Net Sales … was WITHIN its normal range: ₹14.6L vs expected ₹12.0L
 * (+21.6%)") on a question that asked how September compared with August —
 * beside "down 1.7%" it reads as a contradiction. When the question does not
 * ask about normality, a verdict sentence that LEADS the answer moves after
 * the answer's last sentence. Unchanged otherwise.
 */
export function gateLeadRepair(answer: string, question: string): string {
  // ASK_RULEBOOK_LEGACY_PATCHES: GATE_VERDICT / ASKS_NORMALITY → rules answer_first / internal_jargon
  if (!legacyPatchesOn() || asksAboutNormality(question)) return answer;
  const [para, ...restParas] = answer.split("\n\n");
  const sentences = (para ?? "").split(SENTENCE_SPLIT);
  if (sentences.length < 2 || !GATE_VERDICT.test(sentences[0]!)) return answer;
  const moved = [...sentences.slice(1), sentences[0]!].join(" ");
  return [moved, ...restParas].join("\n\n");
}

/** A causal connective — what follows it is the claimed cause. */
const CAUSE = /\s*,?\s*\b(?:because(?: of)?|due to|owing to|as a result of|caused by|thanks to|driven (?:\w+ )?by|stem(?:s|med)? from|attribut(?:able|ed) to)\b\s+/i;
/** An adverb left hanging before a cut causal connective ("was primarily"). */
const DANGLING_ADVERB = /\s*,?\s*\b(?:primarily|mainly|largely|mostly|partly|partially|chiefly|probably|likely|possibly|in part|in large part|especially|heavily)\s*$/i;
/** A head that ends on its verb ("The overall monthly drop was"). */
const COPULA_END = /\s+(?:was|were|is|are|has been|have been|had been|seems? to (?:be|have been)|appears? to (?:be|have been))$/i;
/** A figure: a number that is not a year, with or without ₹, %, K, L. */
const FIGURE = /(?<![\d.])(?!(?:19|20)\d\d\b)\d[\d,]*(?:\.\d+)?/;

/**
 * Round 5 (fix5 J18): "Jigsaw Puzzle … lag at 3.75% because single-item gift
 * shoppers receive no post-purchase cross-sell" — a cause no executed call
 * measured. A causal clause must cite a figure (every figure in the answer is
 * checked against the executed results by the review gate); one that cites
 * none is reworded as a suggestion to test, the fact before it kept. General:
 * the connective and a figure, no phrase list of causes.
 */
export function unsupportedCauseRepair(answer: string): string {
  // ASK_RULEBOOK_LEGACY_PATCHES: CAUSE, DANGLING_ADVERB, COPULA_END → rule unsupported_cause
  if (!legacyPatchesOn()) return answer;
  return answer
    .split("\n\n")
    .map((para) =>
      para
        .split(SENTENCE_SPLIT)
        .map((sentence) => {
          const m = CAUSE.exec(sentence);
          if (!m || m.index === 0) return sentence;
          const head = sentence.slice(0, m.index).trim();
          const end = sentence.slice(m.index + m[0].length);
          // the cause runs to the end of its clause (a ";" or the sentence end)
          const semi = end.search(/;\s/);
          const cause = (semi < 0 ? end : end.slice(0, semi)).trim().replace(/[.!?]$/, "");
          const after = semi < 0 ? "" : end.slice(semi + 1).trim().replace(/[.!?]$/, "");
          if (!cause || FIGURE.test(cause) || !/[a-z]/i.test(head)) return sentence;
          // batch-3 f06: "The overall monthly drop was primarily driven by …" left "… was primarily." —
          // a head that is only a subject and its verb is no statement: the reason names the subject
          const bare = head.replace(DANGLING_ADVERB, "").trim();
          const copula = COPULA_END.exec(bare);
          if (copula) {
            const subject = bare.slice(0, copula.index).trim();
            const lead = subject ? `A possible reason for ${subject.charAt(0).toLowerCase()}${subject.slice(1)}` : "A possible reason";
            return `${lead}, worth testing (these figures do not show it): ${cause}${after ? `; ${after}` : ""}.`;
          }
          return `${bare}${after ? `; ${after}` : ""}. A possible reason, worth testing (these figures do not show it): ${cause}.`;
        })
        .join(" "),
    )
    .join("\n\n");
}

// ── Round 7 (fix7 J20): no sentence repeats the next one's claim ─────────────

/** The row labels of every gathered breakdown (for matching claims across sentences). */
function gatheredLabels(gathered: Gathered[]): string[] {
  const out = new Set<string>();
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series) continue;
    for (const row of r.series) {
      const l = rowLabel(r, row);
      if (l) out.add(l.trim().toLowerCase());
    }
  }
  return [...out];
}

/**
 * fix7 J20: the low-volume repair's "…; among the rows with at least 5 total
 * orders, gg100 is the highest finite figure (₹1,041.61)." sat right before
 * the model's own "… gg100 costs the most of the finite figures at ₹1,041.61
 * …". A clause (a ";"-part of a sentence) that names rows and figures the
 * NEXT sentence also states — every row, every number — and makes a ranking
 * claim is dropped; a sentence left with nothing goes. The sentence that says
 * more stays.
 */
export function repeatedClaimRepair(answer: string, gathered: Gathered[]): string {
  const keys = gatheredLabels(gathered);
  if (!keys.length) return answer;
  return answer
    .split("\n\n")
    .map((para) => {
      const sentences = para.split(/(?<=[.!?])\s+(?=[A-Za-z₹"(•])/);
      const out: string[] = [];
      sentences.forEach((sentence, k) => {
        const next = sentences[k + 1];
        if (!next) return void out.push(sentence);
        const nextLabels = new Set(mentions(next, keys).map((m) => m.key));
        const nextNums = clauseNumbers(next);
        const parts = sentence.split(/;\s+/);
        const kept = parts.filter((part) => {
          const labels = mentions(part, keys).map((m) => m.key);
          const nums = clauseNumbers(part);
          const claims = new RegExp(SUPERLATIVE.source, "i").test(part);
          const covered = labels.length > 0 && nums.length > 0 && labels.every((l) => nextLabels.has(l)) && nums.every((n) => statesFigure(nextNums, n));
          return !(claims && covered);
        });
        if (!kept.length) return;
        const text = kept.join("; ");
        out.push(kept.length === parts.length ? sentence : /[.!?]$/.test(text) ? text : `${text}.`);
      });
      return out.join(" ");
    })
    .join("\n\n");
}

// ── Round 7: the contract the composer wrote carries no figures into the answer ─

/**
 * fix7 J20: the composer's contract item "Identify the code with the highest
 * cost … (muskaan100 at ₹2,298.00 per repeat customer)" crowned a low-volume
 * row before the answer was written, and the answer followed it. A contract is
 * a checklist of what the answer must cover, never a result: parentheticals
 * and "e.g." examples that carry figures are removed from each item.
 */
export function contractWithoutFigures(items: string[]): string[] {
  return items
    .map((i) =>
      i
        .replace(/\s*\((?:[^()]*\d[^()]*)\)/g, "")
        .replace(/[,;]?\s*\b(?:e\.g\.|for example|such as|like)\s+[^,;.]*\d[^,;.]*/gi, "")
        .replace(/\s{2,}/g, " ")
        .trim(),
    )
    .filter(Boolean);
}
