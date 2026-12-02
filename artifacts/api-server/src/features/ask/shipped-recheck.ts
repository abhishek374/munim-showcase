/**
 * The shipped text, re-checked (Fix 1 of the PilotStore Ask root-cause trace,
 * 6-Oct-2026: "our own post-processing breaks correct answers, and nothing
 * re-checks it" — 44 of 140 judged defects were class P).
 *
 * Finalize runs ~27 code steps after the last validate pass. Some rewrite a
 * figure the model had right (p2: "2.82% of all orders" → "62.59%"; r6 j18:
 * "fur slipper … (0 of 35)" → "mugs is the most"; b5 j18: "deskbin (94.4%)"
 * → "Tumbler at 46"), and a check that forced a model rewrite can cost a
 * correct lead (r1, r2: the gate's verdict ordered into the first sentence).
 * Three structural rules, all code, no model call, no word lists.
 *
 * FIGURE edits vs CLAIM edits (6-Oct, coordinator): draft-wins applies only
 * to a FIGURE edit — a step that recomputes or substitutes figures
 * (repairDerivedFigures, the superlative / runner-up repairs, seriesTotalRepair,
 * a rewrite bought by the validator's figure findings). A CLAIM edit — an
 * anomaly label or a cause removed, advice the brand has no data for, jargon,
 * the gate's verdict, a design-review or rulebook rewrite — is never undone:
 * judging what a sentence claims is the rulebook's (Jev) job. finalize calls
 * keepTracedDraft around each figure step only (graph.ts figureEdit).
 *
 *
 *   1. keepTracedDraft — draft-wins for code repairs. A draft sentence whose
 *      every figure traces to the executed rows, and that a code step replaced
 *      with a sentence that no longer states one of those figures (or that
 *      states a figure that does not trace), comes back. The repair is logged
 *      as rejected.
 *   2. keepTracedPrior — the same across a rewrite our own checks forced:
 *      after a validator revision (figure findings) a fully traced sentence the
 *      rewrite lost comes back next to the sentence that replaced it (instead
 *      of it, when that sentence does not trace); after the gate's localized
 *      contract (a claim) only the order changes — its verdict sentence stays,
 *      but it never displaces a fully traced lead. Design revisions: untouched.
 *   3. recheckShipped — code-built lines must agree with the executed rows:
 *      the Window line is rebuilt from the calls and the final prose, an
 *      Offsets line over a metric that does not add up goes, a code table
 *      that is mostly empty cells (a pivot of a long table) gives way to the
 *      draft's table, and every prose figure is traced once more (logged).
 *
 * "Traces" is strict (traceFigure): a figure equals an executed value (a
 * result, a row cell bound to a row the sentence names, a column total, a
 * run of consecutive days, the investigation's numbers), a difference of two
 * values of one row or two results, or a share / change over a base the
 * sentence states or a total that ran. No arbitrary pair search: that is the
 * validator's looser job.
 */
import type { MetricResult } from "./metric-tool.js";
import type { Investigation } from "./rca-engine.js";
import { displayTolerance } from "./answer-validator.js";
import { executedDimensionValues, maskDimensionValues } from "./dimension-values.js";
import { CODE_LINE_RE } from "./owner-text.js";
import { windowLine } from "./window-line.js";
import { additiveResult } from "./answer-table.js";

type Row = Record<string, unknown>;
type Gathered = Pick<MetricResult, "call" | "status" | "series" | "value"> & Partial<Pick<MetricResult, "distinctTotal" | "window" | "label" | "change" | "compareWindow">>;

const INR: Record<string, number> = { Cr: 1e7, L: 1e5, K: 1e3, k: 1e3 };

// ── figures ──────────────────────────────────────────────────────────────────

export interface Fig {
  token: string;
  value: number;
  pct: boolean;
  at: number;
}

const MONTH = String.raw`(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*`;
const FIG_RE = /₹\s*-?[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[+−-]?\d[\d,]*(?:\.\d+)?\s*%|(?<![\w.,₹-])\d[\d,]*(?:\.\d+)?(?![\w%])/g;

/** A token's value and kind: "₹3.65L" → 365000, "62.59%" → 62.59 (pct), "1,284" → 1284. */
function parseFig(token: string): { value: number; pct: boolean } | null {
  const pct = token.includes("%");
  const m = /([\d,]+(?:\.\d+)?)\s*(Cr|L|K|k)?/.exec(token);
  if (!m) return null;
  const v = parseFloat(m[1]!.replace(/,/g, "")) * (m[2] ? INR[m[2]]! : 1);
  return Number.isFinite(v) ? { value: v, pct } : null;
}

/**
 * The material figures of a sentence: rupee amounts, percentages and plain
 * numbers of 10 or more — not dates ("25 Sep", "2026-09-25", a year), not a
 * number inside a row label ("₹300–699" band), not a small bare count.
 */
export function figuresOf(sentence: string, labelValues: string[] = []): Fig[] {
  const text = labelValues.length ? maskDimensionValues(sentence, labelValues) : sentence;
  const out: Fig[] = [];
  for (const m of text.matchAll(FIG_RE)) {
    const token = m[0].trim();
    const at = m.index!;
    const p = parseFig(token);
    if (!p) continue;
    const isMoney = token.startsWith("₹");
    if (!p.pct && !isMoney) {
      if (/^\d{4}-\d{2}/.test(text.slice(at, at + 10)) || /-\d{2}$/.test(text.slice(Math.max(0, at - 8), at))) continue;
      if (Number.isInteger(p.value) && p.value >= 1990 && p.value <= 2100 && !token.includes(",")) continue;
      const after = text.slice(at + m[0].length, at + m[0].length + 6);
      const before = text.slice(Math.max(0, at - 6), at);
      const range = text.slice(at + m[0].length, at + m[0].length + 14);
      // "25 Sep", "Sep 25", and the first day of a range of days ("18–24 Sep", "19–25 August")
      if (new RegExp(`^\\s*${MONTH}`).test(after) || new RegExp(`${MONTH}\\s*$`).test(before) || new RegExp(`^\\s*[–-]\\s*\\d{1,2}\\s*${MONTH}`).test(range)) continue;
      if (p.value < 10) continue;
    }
    out.push({ token, value: p.value, pct: p.pct, at });
  }
  return out;
}

const tolOf = (f: Fig) => displayTolerance(f.token, f.value);
const near = (a: number, f: Fig) => Number.isFinite(a) && Math.abs(Math.abs(a) - f.value) <= tolOf(f);

/** Does sentence `s` state figure `f` (same kind, within either token's rounding)? */
function states(figs: Fig[], f: Fig): boolean {
  return figs.some((g) => g.pct === f.pct && (Math.abs(g.value - f.value) <= Math.max(tolOf(f), tolOf(g))));
}

// ── the executed numbers ─────────────────────────────────────────────────────

interface Cell {
  v: number;
  /** The row's labels (its string cells), lowercased; empty for a result value or a total. */
  labels: string[];
  /** Index of the result the cell came from. */
  r: number;
}

interface Pool {
  cells: Cell[];
  /** Results' values, distinct totals, column sums, row counts, the investigation's numbers. */
  totals: number[];
  /** Sums of 7 consecutive rows of a date-keyed series (a week inside a month). */
  runs: number[];
  /** The investigation's numbers: direct matches only (thousands of them; never paired). */
  inv: number[];
  /** Pairs of numbers of ONE row (a row's value and its prior) — differences and changes. */
  rowPairs: [number, number][];
  /** Every row label, per result, lowercased. */
  labelsByResult: string[][];
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RUN_ROWS = 62;
/** A run is one week of days: every run length would let almost any figure match some run by coincidence. */
const RUN_DAYS = 7;

function collectNumbers(x: unknown, out: number[], depth = 0): void {
  if (out.length > 5000 || depth > 8 || x === null || x === undefined) return;
  if (typeof x === "number") {
    if (Number.isFinite(x)) out.push(x);
    return;
  }
  if (Array.isArray(x)) for (const y of x) collectNumbers(y, out, depth + 1);
  else if (typeof x === "object") for (const y of Object.values(x as Record<string, unknown>)) collectNumbers(y, out, depth + 1);
}

function poolOf(gathered: Gathered[], investigation?: Investigation | null): Pool {
  const cells: Cell[] = [];
  const totals: number[] = [];
  const runs: number[] = [];
  const rowPairs: [number, number][] = [];
  const labelsByResult: string[][] = [];
  gathered.forEach((g, r) => {
    labelsByResult.push([]);
    if (g.status !== "ok") return;
    if (typeof g.value === "number") totals.push(g.value);
    if (typeof g.distinctTotal === "number") totals.push(g.distinctTotal);
    if (typeof g.change === "number") totals.push(g.change);
    const days = g.call.dateRange?.lastNDays;
    if (typeof days === "number") totals.push(days);
    const rows = (g.series ?? []) as Row[];
    if (!rows.length) return;
    totals.push(rows.length);
    const sums = new Map<string, number>();
    for (const row of rows) {
      const labels = Object.entries(row)
        .filter(([k, v]) => !k.startsWith("_") && typeof v === "string" && v.trim())
        .map(([, v]) => (v as string).trim().toLowerCase());
      labelsByResult[r]!.push(...labels);
      const nums = Object.entries(row).filter(([k, v]) => !k.startsWith("_") && typeof v === "number" && Number.isFinite(v)) as [string, number][];
      for (const [k, v] of nums) {
        cells.push({ v, labels, r });
        sums.set(k, (sums.get(k) ?? 0) + v);
      }
      for (let i = 0; i < nums.length; i++) for (let j = 0; j < nums.length; j++) if (i !== j) rowPairs.push([nums[i]![1], nums[j]![1]]);
    }
    totals.push(...sums.values());
    // a run of consecutive days of a daily series: "₹3.65L across 19–25 Aug" over August's rows
    const dated = rows.length <= MAX_RUN_ROWS && rows.every((row) => Object.values(row).some((v) => typeof v === "string" && DATE_KEY.test(v)));
    if (dated) {
      for (const k of sums.keys()) {
        const col = rows.map((row) => (typeof row[k] === "number" ? (row[k] as number) : 0));
        for (let a = 0; a < col.length; a++) {
          let s = col[a]!;
          for (let b = a + 1; b < Math.min(col.length, a + RUN_DAYS); b++) s += col[b]!;
          if (a + RUN_DAYS <= col.length) runs.push(s);
        }
      }
    }
  });
  const inv: number[] = [];
  if (investigation) collectNumbers(investigation, inv);
  return { cells, totals, runs, inv, rowPairs, labelsByResult };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (sentence: string, label: string) => label.length >= 2 && new RegExp(`(?<![A-Za-z0-9])${escapeRe(label)}(?![A-Za-z0-9])`, "i").test(sentence);

/**
 * True when a cell-only match is bound to a row the sentence names, or the
 * sentence names no row of that result (a figure read off an unnamed row).
 */
function boundCell(c: Cell, sentence: string, pool: Pool): boolean {
  if (!c.labels.length) return true;
  if (c.labels.some((l) => mentions(sentence, l))) return true;
  return !pool.labelsByResult[c.r]!.some((l) => mentions(sentence, l));
}

/**
 * Strict trace of one figure (see the module note). `stated` are the other
 * figures of the same sentence — a share or a change may be taken over them.
 */
export function traceFigure(f: Fig, sentence: string, stated: Fig[], pool: Pool): boolean {
  const pctOf = (a: number, b: number) => (b ? (a / b) * 100 : NaN);
  const direct = (t: number) => near(t, f) || (f.pct && Math.abs(t) <= 1 && near(t * 100, f));
  if (pool.totals.some(direct) || pool.inv.some(direct)) return true;
  if (pool.cells.some((c) => (near(c.v, f) || (f.pct && Math.abs(c.v) <= 1 && near(c.v * 100, f))) && boundCell(c, sentence, pool))) return true;
  if (!f.pct && pool.runs.some((s) => near(s, f))) return true;
  const named = pool.cells.filter((c) => c.labels.some((l) => mentions(sentence, l)));
  const others = stated.filter((g) => g !== f && !g.pct).map((g) => g.value);
  const scal = [...pool.totals, ...others];
  if (f.pct) {
    // a share over a stated base or a total that ran; its part a named row's cell, a total, or a stated figure
    const parts = [...named.map((c) => c.v), ...scal];
    const bases = [...others, ...pool.totals, ...pool.runs];
    for (const a of parts) for (const b of bases) if (b && a !== b && (near(pctOf(a, b), f) || near(100 - pctOf(a, b), f))) return true;
    // a change between two results, two stated figures, two runs, or two numbers of one row
    const pairs: [number, number][] = [...pool.rowPairs];
    const sides = [...scal, ...(pool.runs.length <= 1000 ? pool.runs : [])];
    for (const a of sides) for (const b of sides) if (a !== b) pairs.push([a, b]);
    if (pairs.some(([a, b]) => b && near(pctOf(a - b, b), f))) return true;
    return false;
  }
  // a difference of two numbers of one row, of two results, or of two stated figures
  if (pool.rowPairs.some(([a, b]) => near(a - b, f))) return true;
  for (const a of scal) for (const b of scal) if (a !== b && near(a - b, f)) return true;
  return false;
}

export interface SentenceTrace {
  figs: Fig[];
  traced: Fig[];
  untraced: Fig[];
}

export function traceSentence(sentence: string, pool: Pool, labelValues: string[]): SentenceTrace {
  const figs = figuresOf(sentence, labelValues);
  const traced: Fig[] = [];
  const untraced: Fig[] = [];
  for (const f of figs) (traceFigure(f, sentence, figs, pool) ? traced : untraced).push(f);
  return { figs, traced, untraced };
}

// ── sentences ────────────────────────────────────────────────────────────────

/** Sentences of the prose paragraphs (code-built paragraphs skipped), decimals kept intact. */
function proseParas(text: string): { para: string; code: boolean }[] {
  return text.split(/\n{2,}/).map((para) => ({ para, code: CODE_LINE_RE.test(para.trim()) }));
}

export function sentencesOf(para: string): string[] {
  return para.split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_'•])/).filter((s) => s.trim());
}

const words = (s: string) => new Set((s.toLowerCase().match(/[a-z]{3,}/g) ?? []));

/** Share of B's words that A carries. */
function overlap(b: string, a: string): number {
  const wb = words(b);
  if (!wb.size) return 0;
  const wa = words(a);
  let n = 0;
  for (const w of wb) if (wa.has(w)) n++;
  return n / wb.size;
}

const ALIGN_MIN = 0.35;

function align(b: string, candidates: string[]): string | null {
  let best: { s: string; o: number } | null = null;
  for (const s of candidates) {
    // either way round: a repair may shorten the sentence ("fur slipper is at 0% by repeat rate")
    const o = Math.max(overlap(b, s), overlap(s, b));
    if (o >= ALIGN_MIN && (!best || o > best.o)) best = { s, o };
  }
  return best?.s ?? null;
}

export interface Ctx {
  gathered: Gathered[];
  investigation?: Investigation | null;
}

function context(ctx: Ctx) {
  return { pool: poolOf(ctx.gathered, ctx.investigation), labels: executedDimensionValues(ctx.gathered as never, ctx.investigation ?? null) };
}

// ── 1. draft-wins for code repairs ───────────────────────────────────────────

export interface DraftWins {
  answer: string;
  /** One note per repair rejected: the draft's sentence, what the code had made of it, and why. */
  rejected: string[];
}

/**
 * `before` is the draft as finalize received it, `after` the text the code
 * steps made of it. A draft sentence that is gone from `after`, whose every
 * figure traces, and whose closest replacement in `after` drops one of those
 * figures or states one that does not trace, replaces that replacement.
 * Sentences the code removed outright (no replacement) stay removed: those
 * are claim checks, not figure repairs.
 */
export function keepTracedDraft(before: string, after: string, ctx: Ctx): DraftWins {
  const rejected: string[] = [];
  if (!before || !after || before === after) return { answer: after, rejected };
  const { pool, labels } = context(ctx);
  const draftSentences = proseParas(before).filter((p) => !p.code).flatMap((p) => sentencesOf(p.para));
  const paras = proseParas(after);
  const shipped = paras.filter((p) => !p.code).flatMap((p) => sentencesOf(p.para));
  const draftSet = new Set(draftSentences.map((s) => s.trim()));
  const replaced = new Map<string, string>();
  const pool2 = shipped.filter((s) => !draftSet.has(s.trim()));
  for (const b of draftSentences) {
    if (shipped.some((s) => s.trim() === b.trim())) continue;
    const t = traceSentence(b, pool, labels);
    if (!t.figs.length || t.untraced.length) continue;
    const a = align(b, pool2.filter((s) => !replaced.has(s)));
    if (!a) continue;
    const ta = traceSentence(a, pool, labels);
    const lost = t.traced.filter((f) => !states(ta.figs, f));
    if (!lost.length && !ta.untraced.length) continue;
    // a repair keeps part of the sentence it repairs: a new sentence that shares none of its figures
    // (a close written after advice was removed) is not its replacement
    if (lost.length === t.traced.length) continue;
    replaced.set(a, b);
    rejected.push(
      `repair rejected — the draft's "${b.trim()}" traces to the executed rows; the code had written "${a.trim()}" (${lost.length ? `dropped ${lost.map((f) => f.token).join(", ")}` : `untraced ${ta.untraced.map((f) => f.token).join(", ")}`})`,
    );
  }
  if (!replaced.size) return { answer: after, rejected };
  const out = paras.map((p) => (p.code ? p.para : sentencesOf(p.para).map((s) => replaced.get(s) ?? s).join(" ")));
  return { answer: out.join("\n\n"), rejected };
}

// ── 2. draft-wins across a rewrite our checks forced ─────────────────────────

export interface PriorWins {
  answer: string;
  restored: string[];
}

/**
 * `prior` is the draft before a rewrite our own check bought (a validator or
 * design finding, the gate's localized contract), `revised` the rewrite. A
 * prior sentence whose every figure traces and that the rewrite lost (one of
 * its figures is stated nowhere in the rewrite) comes back: in place of the
 * rewrite's closest sentence when that one carries a figure that does not
 * trace, else just before it, else where it stood. With `forcedLead` (the
 * rewrite's first sentence was ordered by a code contract), a prior lead that
 * fully traces stays first and the forced sentence follows it.
 */
export function keepTracedPrior(prior: string, revised: string, ctx: Ctx, opts: { forcedLead?: boolean; restoreLost?: boolean } = {}): PriorWins {
  const restored: string[] = [];
  if (!prior || !revised || prior === revised) return { answer: revised, restored };
  const { pool, labels } = context(ctx);
  const priorS = proseParas(prior).filter((p) => !p.code).flatMap((p) => sentencesOf(p.para));
  const paras = proseParas(revised);
  const firstProse = paras.findIndex((p) => !p.code);
  if (firstProse < 0) return { answer: revised, restored };
  let out = paras.map((p) => (p.code ? [p.para] : sentencesOf(p.para)));
  const all = () => out.filter((_, i) => !paras[i]!.code).flat();
  const allFigs = () => figuresOf(all().join(" "), labels);
  /** A pyramid answer (ASK_ANSWER_LAYOUT): "• " insight lines under line 1. */
  const pyramid = /(^|\n)\s*• /.test(revised);
  const bullet = (s: string) => (s.trimStart().startsWith("•") ? s : `• ${s.trim()}`);
  const fully = (s: string) => {
    const t = traceSentence(s, pool, labels);
    return t.figs.length > 0 && t.untraced.length === 0;
  };
  // the lead — only an ORDER change: the forced first sentence restates every figure of the draft's
  // traced lead (it re-framed the same numbers as a verdict, it corrected none), so the lead goes first
  // and the verdict stays right after it. A forced sentence that drops or changes a lead figure is a
  // claim edit (the check disagreed with the lead) and is left as it is.
  const leadFigs = priorS[0] ? traceSentence(priorS[0], pool, labels) : null;
  const forcedFirst = out[firstProse]![0] ?? "";
  const restates = !!leadFigs && leadFigs.traced.every((f) => states(figuresOf(forcedFirst, labels), f));
  if (opts.forcedLead && priorS[0] && fully(priorS[0]) && restates && !all().some((s) => s.trim() === priorS[0]!.trim())) {
    const first = out[firstProse]!;
    out[firstProse] = [priorS[0]!, ...first];
    restored.push(`lead kept — the forced rewrite had put "${first[0]?.trim() ?? ""}" first; the draft's lead "${priorS[0]!.trim()}" traces and leads`);
  }
  priorS.forEach((p, k) => {
    if (!opts.restoreLost) return;
    if (opts.forcedLead && k === 0) return;
    if (all().some((s) => s.trim() === p.trim())) return;
    const t = traceSentence(p, pool, labels);
    if (!t.figs.length || t.untraced.length) return;
    const have = allFigs();
    const lost = t.traced.filter((f) => !states(have, f));
    if (!lost.length) return;
    const fresh = all().filter((s) => !priorS.some((q) => q.trim() === s.trim()));
    const a = align(p, fresh);
    const note = `kept "${p.trim()}" — the rewrite lost ${lost.map((f) => f.token).join(", ")}, which trace to the executed rows`;
    if (a) {
      const ta = traceSentence(a, pool, labels);
      const bad = ta.untraced.length > 0;
      // the rewrite carried the sentence on (it states half or more of its figures): nothing to put back
      if (!bad && t.traced.filter((f) => states(ta.figs, f)).length * 2 >= t.traced.length) return;
      // The pyramid layout (answer-layout.ts): line 1 stays first — a restored sentence follows its
      // match as an insight line instead of going before it.
      out = out.map((ss, i) => (paras[i]!.code ? ss : ss.flatMap((s) => (s === a ? (bad ? [p] : pyramid ? [s, bullet(p)] : [p, s]) : [s]))));
      restored.push(bad ? `${note}, in place of "${a.trim()}" (untraced)` : note);
    } else {
      const body = out[firstProse]!;
      if (pyramid) body.splice(Math.max(1, Math.min(k, body.length)), 0, bullet(p));
      else body.splice(Math.min(k, body.length), 0, p);
      restored.push(note);
    }
  });
  if (!restored.length) return { answer: revised, restored };
  return { answer: out.map((ss, i) => (paras[i]!.code ? ss[0] : ss.join(" "))).join("\n\n"), restored };
}

// ── 3. code-built lines and the shipped table ───────────────────────────────

export interface RecheckInput extends Ctx {
  answer: string;
  tableData?: Row[] | null;
  /** The draft's own table (the model's, as finalize received it). */
  draftTable?: Row[] | null;
  question: string;
  edge: string | null;
}

export interface RecheckOutcome {
  answer: string;
  tableData: Row[] | null | undefined;
  /** What the re-check changed: lines rebuilt or dropped, a table restored. */
  changed: string[];
  /** Prose figures that still do not trace on the shipped text (logged, not acted on). */
  untraced: string[];
}

/** Share of a table's cells that are empty. */
function blankShare(rows: Row[]): number {
  let n = 0;
  let blank = 0;
  for (const row of rows) for (const v of Object.values(row)) {
    n++;
    if (v === "" || v === null || v === undefined) blank++;
  }
  return n ? blank / n : 0;
}

/** A metric "table.metric" whose value adds up across groups (a SUM / COUNT). */
function addsUp(primary: string | undefined): boolean {
  if (!primary) return true;
  const [table, metric] = primary.split(".");
  if (!table || !metric) return true;
  return additiveResult({ call: { table, metric }, status: "ok" } as never);
}

/**
 * The last check before send. Every rule acts on code-built output only:
 *   - the Window line is rebuilt from the executed calls and the final prose
 *     (window-line.ts) — a line built before later steps changed the prose, or
 *     from the wrong call, is replaced; dropped when nothing gives a window;
 *   - an Offsets line over a metric that does not add up (an average, a rate:
 *     its groups' changes are not parts of the total's change) is dropped;
 *   - a code table whose cells are mostly empty (a long table pivoted into a
 *     date × date grid) gives way to the draft's table when the draft had one;
 *   - every prose figure is traced once more; what does not trace is returned
 *     for the log (the validator already ran on the draft — this is the record
 *     of what the code steps shipped).
 */
export function recheckShipped(input: RecheckInput): RecheckOutcome {
  const changed: string[] = [];
  const paras = proseParas(input.answer);
  const prose = paras.filter((p) => !p.code).map((p) => p.para).join("\n\n");
  const out: string[] = [];
  for (const p of paras) {
    const line = p.para.trim();
    if (p.code && /^Window:/.test(line)) {
      const rebuilt = windowLine(input.gathered as never, { question: input.question, edge: input.edge }, prose);
      if (rebuilt && rebuilt !== line) {
        changed.push(`window line rebuilt from the executed calls: "${line}" → "${rebuilt}"`);
        out.push(rebuilt);
        continue;
      }
      if (!rebuilt) {
        changed.push(`window line dropped — no executed call gives it: "${line}"`);
        continue;
      }
    }
    if (p.code && /^Offsets:/.test(line) && !addsUp(input.investigation?.primaryMetric)) {
      changed.push(`offsets line dropped — ${input.investigation?.primaryMetric} does not add up across groups, so a group's change is no offset: "${line}"`);
      continue;
    }
    out.push(p.para);
  }
  let tableData = input.tableData;
  if (tableData?.length && input.draftTable?.length && JSON.stringify(tableData) !== JSON.stringify(input.draftTable)) {
    const cols = Object.keys(tableData[0] ?? {}).length;
    if (cols >= 3 && blankShare(tableData) >= 0.6 && blankShare(input.draftTable) < 0.3) {
      changed.push(`code table restored to the draft's — ${Math.round(blankShare(tableData) * 100)}% of its cells were empty (${tableData.length} rows × ${cols} columns)`);
      tableData = input.draftTable.map((r) => ({ ...r }));
    }
  }
  const { pool, labels } = context(input);
  const untraced: string[] = [];
  for (const s of sentencesOf(prose.replace(/\n{2,}/g, " "))) {
    const t = traceSentence(s, pool, labels);
    if (t.untraced.length) untraced.push(`${t.untraced.map((f) => f.token).join(", ")} in "${s.trim()}"`);
  }
  return { answer: out.join("\n\n"), tableData, changed, untraced };
}
