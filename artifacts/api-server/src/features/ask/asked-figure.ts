/**
 * B8 (7-Oct-2026, Munim Ask accuracy run, J14): the figure the question asks
 * for is stated in the prose, not only in the table.
 *
 * "How many customers bought 3 or more times but have not ordered in the last
 * 30 days, and what did they spend in total?" — the first draft said ₹67.1K;
 * the revision pass (for an unrelated table cell) dropped it, and the shipped
 * prose gave the 3+ group's ₹1.21L instead. The dormant group's spend was only
 * in the table.
 *
 * Structural, in code, no words judged: the ASKED result is the one the
 * router's reading fits (an exact registered candidate) or else the plan's
 * first executed call — the composer's and the planner's first call is the
 * question's own measure. When that result is a single number (a scalar, or a
 * one-row formula), each of its figures must appear in "answer" at its shown
 * precision. A figure that does not is a review finding (repaired in code,
 * no paid revision pass) and finalize states it in one code-built sentence.
 * Rankings and breakdowns are the table's job and are left alone.
 */
import { displayTolerance, extractNumbers } from "./answer-validator.js";
import { rupeesShort } from "./reading-lines.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import type { MetricResult } from "./metric-tool.js";
import type { RolesReading } from "./router-roles.js";

type Result = Pick<MetricResult, "call" | "status" | "value" | "series" | "label">;

export interface AskedFigure {
  /** Index of the result in gathered ([dN]). */
  index: number;
  /** What the figure is, in plain words ("total spend", "Average Order Value"). */
  name: string;
  value: number;
  /** The figure as the line writes it (₹67.1K, 29, 5.4%). */
  shown: string;
}

const isRupeeColumn = (k: string) => /_inr$/i.test(k);
const isPctColumn = (k: string) => /(^|_)(pct|percent)$/i.test(k);
/** Executor bookkeeping on a row, not a figure the question asked for. */
const BOOKKEEPING = /^(share_of_distinct_pct|_.*)$/;

function metricDef(r: Result) {
  return r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
}

function show(value: number, rupees: boolean, pct: boolean): string {
  if (rupees) return rupeesShort(value);
  if (pct) return `${Math.round(value * 10) / 10}%`;
  return Number.isInteger(value) ? value.toLocaleString("en-IN") : (Math.round(value * 100) / 100).toLocaleString("en-IN");
}

/** The result the question asks for: the reading's exact registered fit, else the first executed call. */
export function askedResultIndex(gathered: Result[], reading?: Pick<RolesReading, "fit" | "candidates"> | null): number {
  if (reading?.fit === "exact") {
    const i = gathered.findIndex((r) => r.status === "ok" && reading.candidates.some((c) => c.table === r.call.table && c.metric === r.call.metric));
    if (i >= 0) return i;
  }
  return gathered.findIndex((r) => r.status === "ok");
}

/** The asked result's figures when it is a single number or a one-row formula; [] otherwise. */
export function askedFigures(gathered: Result[], reading?: Pick<RolesReading, "fit" | "candidates"> | null): AskedFigure[] {
  const index = askedResultIndex(gathered, reading);
  const r = gathered[index];
  if (!r || r.status !== "ok") return [];
  if (!r.series && typeof r.value === "number" && Number.isFinite(r.value)) {
    const def = metricDef(r);
    const rupees = /₹|inr/i.test(def?.unit ?? "");
    const pct = /%/.test(def?.unit ?? "");
    const name = (def?.displayName ?? r.call.metric ?? "the figure").replace(/\s*\([^)]*\)\s*$/, "");
    return [{ index, name, value: r.value, shown: show(r.value, rupees, pct) }];
  }
  if (r.series?.length !== 1 || (r.call.dimension ?? []).length) return [];
  const row = r.series[0]!;
  return Object.entries(row)
    .filter(([k, v]) => !BOOKKEEPING.test(k) && typeof v === "number" && Number.isFinite(v))
    .map(([k, v]) => ({
      index,
      name: k === "value" ? (metricDef(r)?.displayName ?? "the figure").replace(/\s*\([^)]*\)\s*$/, "") : k.replace(/_(inr|pct)$/i, "").replace(/_/g, " "),
      value: v as number,
      shown: show(v as number, isRupeeColumn(k), isPctColumn(k)),
    }));
}

const FIGURE = /₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]*\d(?:\.\d+)?\s*%?/g;

/** True when the prose states `v` at the precision it shows it. */
export function proseStates(prose: string, v: number): boolean {
  for (const m of prose.matchAll(FIGURE)) {
    const token = m[0].trim();
    if (!token) continue;
    const n = extractNumbers(token)[0] ?? parseFloat(token.replace(/[₹,%\s]/g, ""));
    if (!Number.isFinite(n)) continue;
    if (Math.abs(Math.abs(n) - Math.abs(v)) <= displayTolerance(token, v)) return true;
  }
  return false;
}

/** The prose: the answer up to its first code-built line ("Window:", "Read as:" …), which are not the owner's sentences. */
export function proseOf(answer: string): string {
  const paras = answer.split(/\n{2,}/);
  const end = paras.findIndex((p, i) => i > 0 && /^(?:Window|Read as|Counted as|Convention|Baseline|Offsets|Returns|_Data as of)\b/.test(p.trim()));
  return (end > 0 ? paras.slice(0, end) : paras).join("\n\n");
}

/** The asked figures the prose leaves out. */
export function missingAskedFigures(gathered: Result[], answer: string, reading?: Pick<RolesReading, "fit" | "candidates"> | null): AskedFigure[] {
  const prose = proseOf(answer);
  return askedFigures(gathered, reading).filter((f) => !proseStates(prose, f.value));
}

/** The review finding, one per missing figure (recorded; repaired in code at finalize). */
export function askedFigureFindings(gathered: Result[], answer: string, reading?: Pick<RolesReading, "fit" | "candidates"> | null): string[] {
  return missingAskedFigures(gathered, answer, reading).map(
    (f) => `[asked:prose] the question's figure ${f.name} = ${f.shown} ([d${f.index}]) is not stated in "answer" — the prose must state it, not only the table`,
  );
}

/**
 * The answer with each missing asked figure stated, in one code-built
 * sentence at the end of its first paragraph ("Total spend: ₹67.1K.").
 * Unchanged when nothing is missing.
 */
export function stateAskedFigures(answer: string, gathered: Result[], reading?: Pick<RolesReading, "fit" | "candidates"> | null): { answer: string; added: string[] } {
  const missing = missingAskedFigures(gathered, answer, reading);
  if (!missing.length) return { answer, added: [] };
  // a custom formula's figures are named under the formula's own name ("Dormant repeat customers: total spend ₹67.1K")
  const subject = gathered[missing[0]!.index]?.call.derived?.name?.replace(/_/g, " ").trim();
  const parts = missing.map((f) => `${f.name} ${f.shown}`);
  const cap = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;
  const sentence = subject ? `${cap(subject)}: ${parts.join("; ")}.` : `${cap(parts.join("; "))}.`;
  const paras = answer.split(/\n{2,}/);
  paras[0] = `${paras[0]!.trimEnd()} ${sentence}`.trim();
  return { answer: paras.join("\n\n"), added: parts };
}
