/**
 * Ask Munim — answer validator (the review gate).
 *
 * Pure code, no LLM, runs after every answer call. Two jobs:
 *
 * 1. GROUNDED-VALUE DIFFING — every material number in the answer (prose,
 *    tableData, chartData, supportingData) must appear, within rounding
 *    tolerance, somewhere in what was actually given to the model: the data
 *    snapshot, the store list, or the gathered metric results. A number that
 *    traces to nothing is exactly the failure class the evals caught (an
 *    invented "network average", a baseline bled from another store, a
 *    rate×base that doesn't reconcile — a fabricated derived figure is by
 *    definition absent from the grounded set, so this one check subsumes the
 *    arithmetic-reconciliation cases too).
 *
 * 2. FORMAT CONTRACT — tableData rows must share one key set (the board tile
 *    renders columns from row keys; ragged rows render broken), chartData
 *    points must be {label, value:number}.
 *
 * 3. ANSWER CONTRACT (15-Sep) — the first two check what the answer SAYS
 *    against what was gathered. Neither checks it against what the QUESTION
 *    needed: an answer that quietly drops the comparison it was asked for is
 *    perfectly grounded and perfectly incomplete. The planner now writes a
 *    3-8 item checklist (PlannerResult.contract), the answer call self-reports
 *    coverage against it, and `checkContract` audits that self-report. Inert
 *    on any answer whose plan carried no contract.
 *
 * Findings feed ONE bounded revision pass (see graph.ts's validate/routeReview),
 * never an open-ended loop, and never block the user: after the revision, residual
 * findings are logged, not fatal.
 *
 * DERIVED ARITHMETIC (10-Sep). The 103-turn eval run of 10-Sep revised 53
 * turns, and 83 of the 88 findings were this one message — yet almost every
 * flagged figure was simple, CORRECT arithmetic over gathered values: a
 * difference (₹1.30Cr = ₹2.21Cr − ₹91.1L, route-simple), a share
 * (21.6% = ₹22.0L ÷ ₹1.02Cr, v4par-02), a top-k sum (₹14.50L = the top four
 * SKU rows, pulse-05), a per-unit quotient (net ÷ bills). Flagging those buys
 * no honesty and costs a second Gemini call (~1.5¢, +30s) per turn. So a
 * figure that matches no gathered value directly is now also checked against
 * a BOUNDED set of expressions over the gathered numbers — see
 * `deriveFigure`. A figure matching neither is flagged exactly as before.
 */

import { logger } from "../../lib/logger.js";
import { getBrand } from "../../lib/brand-profile.js";
import type { AnswerContractCoverage, AskResult } from "./ask-service.js";
import { dimensionValueSpans, figureInsideLabel } from "./dimension-values.js";

// Lowercase "k" is what the pulse cards print (card-canvas inr(): "₹4.5k") — a
// CARD NUMBERS figure must extract at its real magnitude or it can never ground.
const INR_MULT: Record<string, number> = { Cr: 1e7, L: 1e5, K: 1e3, k: 1e3 };

/** Extract comparable numeric values from free text: ₹ amounts (Cr/L/K), percentages, large plain numbers. */
export function extractNumbers(text: string): number[] {
  const out: number[] = [];
  // The last alternative catches long bare decimals (ratio metrics execute
  // raw — sell-through comes back as 0.4882798…): without it the fraction
  // never enters the grounded pool and its own percent rendering can't
  // ground against it. ≥3 fractional digits so ordinary prose figures
  // ("up 5.4") don't double-extract.
  const re =
    /₹\s*([\d,]+(?:\.\d+)?)\s*(Cr|L|K|k)?|([\d,]+(?:\.\d+)?)\s*%|(?<![\d.,₹])(\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?(?![\d%])|(?<![\d.,₹])(\d{1,3}\.\d{3,})(?![\d%])/g;
  for (const m of text.matchAll(re)) {
    if (m[1] !== undefined) {
      out.push(parseFloat(m[1].replace(/,/g, "")) * (m[2] ? INR_MULT[m[2]]! : 1));
    } else if (m[3] !== undefined) {
      out.push(parseFloat(m[3].replace(/,/g, "")));
    } else if (m[5] !== undefined) {
      out.push(parseFloat(m[5]));
    } else if (m[4] !== undefined) {
      const v = parseFloat(m[4].replace(/,/g, ""));
      // Years read as data noise, not claims.
      if (v < 2020 || v > 2035) out.push(v);
    }
  }
  return out;
}

/** c is grounded if some g matches within rounding tolerance (₹17.3L vs 1,726,960 must pass).
 * Also accepts the ×100 fraction↔percent equivalence: ratio metrics execute
 * RAW (sell-through returns 0.488) while their unit says "%" — "48.8%" must
 * ground against 0.488, or the revision pass "fixes" the flagged percent by
 * shipping the raw fraction verbatim (rca-02 turn 3, 2026-08-29 sweep). */
/**
 * A stated figure matches a gathered one when it is within HALF A UNIT of the
 * precision it was DISPLAYED at (displayTolerance): "₹17.3L" covers
 * 17,25,000–17,35,000, "6,144" covers 6,143.5–6,144.5, "18.2%" ±0.05.
 * Until 14-Sep this was a flat 2%, which is what let "33,048" ground against
 * 33,173 (0.4% off — a series mean the model computed wrong) in the 10-Sep
 * gap-fixes run: 2% is 200× wider than the rounding it was meant to forgive.
 */
function isGrounded(c: number, grounded: number[], tol: number): boolean {
  return grounded.some((g) => Math.abs(c - g) <= tol || (Math.abs(g) < 1 && Math.abs(c - g * 100) <= tol));
}

/**
 * A percentage is almost always DERIVED (delta vs baseline, share of total) —
 * it won't literally appear as a token in gathered data even when it's
 * correctly computed from two numbers that ARE there. Without this, the
 * this-turn-provenance check for percentages produces exactly the false
 * positive it wasn't meant to (confirmed 2026-08-28, rca-02 in two configs:
 * a genuinely-derived "+5.4%" — (11,708,301−11,112,330)/11,112,330 — got
 * flagged as unsupported because "5.4" itself never appears in gathered
 * data, only its two real inputs do). Checked only against the narrow
 * (this-turn) pool — deriving from broad/standing numbers would reopen the
 * original hole.
 */
/**
 * The value of each single-number result line in a GATHERED REAL DATA block
 * ("[d0] v4_customer_day.identified_customers (…): 394"), however small.
 * extractNumbers skips bare 1–3 digit numbers (prose noise), so a share of
 * two small counts — 394 new of 881 customers, 44.7% — could never trace,
 * and the 2-Oct brand re-run had a correct "44.7%" stripped. Brand mode only
 * for now (validateAnswer): in legacy, adding every small result to the
 * derivation pool is not yet shown to keep fabricated percentages out.
 */
export function resultScalars(texts: string[]): number[] {
  const out: number[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(/^\s*\[d\d+\][^\n]*?:\s*(-?\d[\d,]*(?:\.\d+)?)\s*(?:\(=[^)]*\))?\s*$/gm)) {
      const n = parseFloat(m[1]!.replace(/,/g, ""));
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

function isDerivedPercent(v: number, narrowGrounded: number[], tol: number): boolean {
  // tol = displayTolerance: ±0.05 for "18.2%", ±0.5 for "18%". Until 14-Sep
  // this was max(5%, 0.5), which accepted +123% for a true +205% (week-02,
  // gap-fixes run): with a few dozen gathered numbers, SOME pair is always
  // within 5% of any percentage — the arith-verify agent measured it at
  // ~99.8% of fabricated percentages.
  const candidates = narrowGrounded.filter((n) => Math.abs(n) >= 10);
  for (const a of candidates) {
    for (const b of candidates) {
      if (a === b || b === 0) continue;
      // Magnitude, like matches(): extractNumbers is unsigned ("−36.5%" reads
      // as 36.5), so a signed comparison made every FALL underivable here.
      // 15-Sep threeway week-02: 3 of 7 week-on-week % cells were stripped on
      // all three architectures — each a correct (this − last) ÷ last, each a
      // decrease; the four rises passed.
      if (Math.abs(Math.abs(((a - b) / b) * 100) - v) <= tol) return true;
      if (Math.abs((a / b) * 100 - v) <= tol) return true;
    }
  }
  return false;
}

/** A figure as the answer shows it, and how far its true value can sit from that. */
interface Shown {
  v: number;
  slack: number;
}

/** Half a unit of the place a figure was displayed at — its rounding alone, no relative floor. */
function shownSlack(token: string): number {
  const m = /([\d,]+)(?:\.(\d+))?\s*(Cr|L|K|k)?/.exec(token);
  return 0.5 * Math.pow(10, -(m?.[2]?.length ?? 0)) * (m?.[3] ? INR_MULT[m[3]]! : 1);
}

/**
 * Is the stated percentage `v` the change from `b` to `a` — or, when `share`,
 * `a` as a share of `b` — where both are figures the answer itself shows and
 * the gate traced? Each operand may sit anywhere inside its own display
 * rounding, so "from ₹1,423 to ₹1,371 (−3.6%)" reconciles although the two
 * rounded figures alone give 3.65: the check is at the precision the reader
 * was shown, and no looser. Magnitude, as everywhere (tokens are unsigned).
 */
function percentBetweenShown(v: number, tol: number, a: Shown, b: Shown, share: boolean): boolean {
  if (a.v <= 0 || b.v <= 0 || b.v - b.slack <= 0) return false;
  const lo = Math.max(0, a.v - a.slack) / (b.v + b.slack);
  const hi = (a.v + a.slack) / (b.v - b.slack);
  const within = (x: number, y: number) => v >= Math.min(x, y) - tol && v <= Math.max(x, y) + tol;
  const cLo = (lo - 1) * 100;
  const cHi = (hi - 1) * 100;
  // The change interval straddles zero when a ≈ b: its smallest magnitude is 0.
  const magLo = cLo <= 0 && cHi >= 0 ? 0 : Math.min(Math.abs(cLo), Math.abs(cHi));
  if (within(magLo, Math.max(Math.abs(cLo), Math.abs(cHi)))) return true;
  return share && within(lo * 100, hi * 100);
}

/**
 * Small integers (counts, days, ranks, "5 of 11") generate endless false
 * positives and are rarely the dangerous fabrications — money and large
 * counts are. Percentages are always checked.
 */
function isMaterial(c: number, fromPercent: boolean): boolean {
  return fromPercent || Math.abs(c) >= 100;
}

/**
 * A DERIVED cell reconciles against its inputs (core rule 8, general form —
 * Abhishek, 3-Sep: "derive anything you like from numbers gathered this
 * turn, label the column, every derived cell must reconcile"). The inputs a
 * cell may combine are ROW-LOCAL: the other numbers in its own row, plus
 * gathered scalars (totals, baselines) and the column's own sum/mean. At
 * least one operand must come from the row (or the value must BE a column
 * aggregate), which keeps this tight without a column-name whitelist — a
 * blanket pairwise check over hundreds of gathered numbers would let almost
 * anything pass. Operations: a ÷ b, a − b, a + b, a ÷ b × 100, (a − b) ÷ b × 100.
 */
function reconcilesRowLocal(v: number, rowNums: number[], scalars: number[], columnAgg: number[], tol: number): boolean {
  // tol = displayTolerance of the cell as written (half a displayed unit).
  if (columnAgg.some((g) => Math.abs(v - g) <= tol)) return true;
  const pool = [...rowNums, ...scalars];
  const close = (x: number) => Math.abs(x - v) <= tol;
  for (const a of rowNums) {
    for (const b of pool) {
      if (a === b) continue;
      if (b !== 0 && close(a / b)) return true;
      if (close(a - b) || close(b - a) || close(a + b)) return true;
      if (b !== 0 && (close((a / b) * 100) || close(((a - b) / b) * 100))) return true;
      if (a !== 0 && (close((b / a) * 100) || close(((b - a) / a) * 100) || close(b / a))) return true;
    }
  }
  return false;
}

/** Rows that summarise the table (a labeled total / average row — core-guidelines rule 8). */
const SUMMARY_ROW_RE = /\b(total|average|avg|mean|all\s+\w+)\b/i;

/**
 * Code-computed aggregates of the table's own numeric columns — the sum and
 * the mean — so a labeled "Total" / "Average" row (rule 8) and an average
 * baseline column ground against arithmetic this code did, never the
 * model's. Parses ₹/K/L/Cr cells and plain numbers.
 */
/** One cell → its number, including small plain integers (units, bills)
 *  that extractNumbers deliberately ignores in prose. */
function cellNumber(cell: unknown): number | null {
  if (typeof cell === "number") return Number.isFinite(cell) ? cell : null;
  const t = String(cell ?? "").trim();
  if (/^-?[\d,]+(?:\.\d+)?$/.test(t)) return parseFloat(t.replace(/,/g, ""));
  const n = extractNumbers(t);
  return n.length === 1 ? n[0]! : null;
}

/** Every numeric cell of the table body — denominators for per-unit figures. */
function tableCellNumbers(rows: Record<string, unknown>[] | null | undefined): number[] {
  if (!rows?.length) return [];
  const out: number[] = [];
  for (const r of rows) for (const v of Object.values(r)) {
    const n = cellNumber(v);
    if (n !== null) out.push(n);
  }
  return out;
}

function tableColumnAggregates(rows: Record<string, unknown>[] | null | undefined): number[] {
  if (!rows?.length) return [];
  // The summary row itself is not part of what it summarises.
  const body = rows.filter((r) => !SUMMARY_ROW_RE.test(String(Object.values(r)[0] ?? "")));
  const out: number[] = [];
  for (const key of Object.keys(rows[0]!)) {
    const vals: number[] = [];
    for (const r of body) {
      const n = cellNumber(r[key]);
      if (n !== null) vals.push(n);
    }
    if (vals.length >= 2) {
      const sum = vals.reduce((a, b) => a + b, 0);
      out.push(sum, sum / vals.length);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Derived arithmetic — bounded expression search over the gathered numbers.
// ---------------------------------------------------------------------------

/** One number the search may use, with the words to name it in the debug log. */
interface Operand {
  v: number;
  label: string;
}

/**
 * Caps. Every one of these exists to keep the search BOUNDED — the mechanism
 * trades a sliver of the gate's strictness for the revision passes it saves,
 * and an unstructured pairwise search over a few hundred gathered numbers
 * would trade away all of it: a large enough candidate set contains something
 * within rounding distance of almost anything. Measured against the real
 * implementation on synthetic blocks shaped like the recorded ones, feeding
 * it *fabricated* rupee figures drawn from the plausible range:
 *
 *   shape                     flat pool of all cells    structured (shipped)
 *   11 stores × 2 metrics            28.5%                     2.5%
 *   40 SKUs × 2 metrics              29.5%                     1.5%
 *   102 SKUs × 1 metric               2.3%                     0.2%
 *   6 categories × 1 metric           1.3%                     0.7%
 *
 * Percentages are the loose end, and they were loose before this: a
 * fabricated percentage already derives from some pair of gathered numbers
 * ~99.8% of the time under isDerivedPercent's standing max(5%, 0.5)
 * tolerance, so nothing here can make them meaningfully worse (and this path
 * is ~15× tighter). What actually guards a percentage is the NARROW pool —
 * it must be this turn's own executed numbers.
 *
 * The structure is what buys that: differences and ratios pair only within
 * the small scalars-and-column-totals set, or between a cell and that set, or
 * between two cells of the SAME entity (a store's sales against that store's
 * own baseline). Cross-entity pairs — Jayanagar's sales against Koramangala's
 * baseline — are never searched: nobody claims them, and they are where both
 * the combinatorics and the false accepts live. Top-k prefix sums are
 * narrower still: they match a figure directly, or pair only with their own
 * column's total ("the top 4 of the ₹22.0L").
 */
const MAX_PARSED_ROWS = 400;
const MAX_SCALARS = 120;
const MAX_ENTITIES = 200;
const MAX_CELLS_PER_ENTITY = 8;
const MAX_COLUMNS = 24;
const MAX_COLUMN_ROWS = 120;
/** Longest top-k prefix summed. "The top 4 SKUs account for ₹14.50L" is k=4. */
const MAX_PREFIX_K = 12;
/** Scalars + column totals/means that may act as a general pair operand. */
const PAIR_POOL_CAP = 96;
/** Longest daily series whose weeks of consecutive days are summed (a month and a bit). */
const MAX_RUN_DAYS = 62;
/** The run summed: one week. */
const RUN_DAYS = 7;
/** Hard stop on pair evaluations per figure — a figure that exhausts it stays flagged. */
const MAX_PAIR_EVALS = 200_000;

/**
 * The gathered numbers, with the little structure the prompt block carries.
 *
 * `gatheredDataBlock` prints one `[dN] <label>: <value>` line per scalar
 * result and one `  {json}` line per series row, so the block can be read
 * back into scalars, per-column series values and per-entity groups without
 * the validator's signature having to change (it is handed texts, not
 * MetricResults, from four call sites).
 */
interface GatheredStructure {
  /** Numbers on non-row lines: scalar metric results, labels, population counts. */
  scalars: Operand[];
  /** Sum and mean of each series column — general pair operands. */
  totals: Operand[];
  /** Top-k prefix sums, each carrying its own column's sum and mean. */
  prefixes: { prefix: Operand; total: Operand; mean: Operand }[];
  /**
   * Per-entity, per-column sums and means over a dimensioned result (a store's
   * 8-week total, one week's total across stores). Checked UNARY ONLY — never
   * in the pair pool: with 20+ operands, "some group sum minus some cell"
   * hits a wrong figure by coincidence (measured writing the test: ₹5.26Cr
   * for a true ₹5.06Cr matched 57.8M − 5.2M).
   */
  groupTotals: Operand[];
  /**
   * The parsed series ROWS themselves — numeric cells keyed by bare column
   * name, plus the row's string values. Only the consistency checks below
   * (C6) read these; the derivation search never does. Kept so
   * "average of averages" can test whether a per-entity ratio column really
   * is numerator ÷ denominator ROW BY ROW, which no pool of loose numbers
   * can answer.
   */
  rows: { nums: Record<string, number>; keys: string[] }[];
  /**
   * Distinct values of each STRING column of the series — how many groups a
   * dimensioned result actually returned ("11 stores", "6 categories"), and
   * which entity names this turn genuinely computed something for.
   */
  groupValues: Map<string, Set<string>>;
  /** Numeric cells grouped by every string value in their own row (store, SKU, date). */
  entities: Operand[][];
  /**
   * Fix 1 (round 6 s7): sums over a week of consecutive days of a daily series
   * ("₹3.65L across 19–25 Aug" over August's 31 rows), grouped by the run's
   * dates so a week's net sales pairs only with the SAME week's baseline.
   * Unary or within one run — never in the general pair pool.
   */
  windowRuns: Operand[][];
}

/** Short, readable rendering of an operand value for the debug log. */
function fmtOperand(n: number): string {
  const r = Math.abs(n) >= 1000 ? Math.round(n) : Math.round(n * 1000) / 1000;
  return r.toLocaleString("en-US");
}

/**
 * Read the GATHERED REAL DATA block back into structure. Cheap and
 * defensive: any line that is not parseable JSON is treated as a scalar
 * line, so a format change degrades to "fewer derivations found", never to a
 * wrong one.
 */
export function parseGatheredStructure(texts: string[]): GatheredStructure {
  const scalars: Operand[] = [];
  const columns = new Map<string, number[]>();
  const entities = new Map<string, Operand[]>();
  const parsedRows: GatheredStructure["rows"] = [];
  const groupValues = new Map<string, Set<string>>();
  // Per-entity, per-column running sums, UNCAPPED by MAX_CELLS_PER_ENTITY: a
  // store's 8-week total on a week × store result, or one week's total across
  // stores, is the sum of every cell that names that key — the most common
  // "summary" figure a table carries (15-Sep probe: week-01's "8-Wk Total"
  // column was flagged 8 times because no unary aggregate covered it).
  const groupSums = new Map<string, Map<string, { sum: number; n: number }>>();
  // per column of a daily series, its cells in printed order with their date (Fix 1, s7)
  const dated = new Map<string, { date: string | null; v: number }[]>();
  let tag = "d?";
  let rows = 0;
  for (const text of texts) {
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const tagged = /^\[(d\d+)\]/.exec(line);
      if (tagged) tag = tagged[1]!;
      if (line.startsWith("{") && line.endsWith("}") && rows < MAX_PARSED_ROWS) {
        let row: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) row = parsed as Record<string, unknown>;
        } catch {
          row = null;
        }
        if (row) {
          rows++;
          const cells: Operand[] = [];
          const keys: string[] = [];
          const rowNums: Record<string, number> = {};
          for (const [k, v] of Object.entries(row)) {
            const n = typeof v === "number" ? (Number.isFinite(v) ? v : null) : typeof v === "string" ? cellNumber(v) : null;
            if (n !== null) {
              cells.push({ v: n, label: `${tag}.${k}` });
              rowNums[k] = n;
              const col = `${tag}.${k}`;
              if (!columns.has(col) && columns.size < MAX_COLUMNS) columns.set(col, []);
              const bucket = columns.get(col);
              if (bucket && bucket.length < MAX_COLUMN_ROWS) bucket.push(n);
            } else if (typeof v === "string" && v.trim()) {
              keys.push(v.trim());
              let seen = groupValues.get(`${tag}.${k}`);
              if (!seen) {
                seen = new Set();
                groupValues.set(`${tag}.${k}`, seen);
              }
              seen.add(v.trim());
            }
          }
          parsedRows.push({ nums: rowNums, keys });
          const day = keys.find((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)) ?? null;
          for (const [k, n] of Object.entries(rowNums)) {
            const col = `${tag}.${k}`;
            const list = dated.get(col) ?? [];
            if (list.length <= MAX_RUN_DAYS) list.push({ date: day, v: n });
            dated.set(col, list);
          }
          // A cell joins every entity its own row names — the store column and
          // the date column both key it — so "Jayanagar's net sales" and
          // "Jayanagar's weekday baseline", executed as two separate calls,
          // land in one group and their difference is derivable.
          for (const key of keys) {
            let group = entities.get(key);
            if (!group) {
              if (entities.size >= MAX_ENTITIES) continue;
              group = [];
              entities.set(key, group);
            }
            for (const c of cells) if (group.length < MAX_CELLS_PER_ENTITY) group.push(c);
            let sums = groupSums.get(key);
            if (!sums) {
              sums = new Map();
              groupSums.set(key, sums);
            }
            for (const c of cells) {
              const acc = sums.get(c.label) ?? { sum: 0, n: 0 };
              acc.sum += c.v;
              acc.n += 1;
              sums.set(c.label, acc);
            }
          }
          continue;
        }
      }
      if (scalars.length < MAX_SCALARS) {
        const label = line.slice(0, 60).replace(/:\s*[-\d,. ]*$/, "");
        for (const n of extractNumbers(line)) {
          if (scalars.length < MAX_SCALARS) scalars.push({ v: n, label: `${fmtOperand(n)} (${label})` });
        }
      }
    }
  }

  const totals: Operand[] = [];
  const prefixes: GatheredStructure["prefixes"] = [];
  for (const [col, vals] of columns) {
    if (vals.length < 2) continue;
    const sum = vals.reduce((a, b) => a + b, 0);
    const total = { v: sum, label: `sum of ${col}` };
    const mean = { v: sum / vals.length, label: `mean of ${col}` };
    totals.push(total, mean);
    // Top-k of the column as printed AND of the column sorted high→low: an
    // answer's "top 4 SKUs" is a prefix either way, whichever order the
    // series arrived in.
    const desc = [...vals].sort((a, b) => b - a);
    for (const [order, series] of [["first", vals] as const, ["top", desc] as const]) {
      let running = 0;
      for (let k = 0; k < Math.min(series.length - 1, MAX_PREFIX_K); k++) {
        running += series[k]!;
        if (k >= 1) prefixes.push({ prefix: { v: running, label: `sum of the ${order} ${k + 1} rows of ${col}` }, total, mean });
      }
    }
  }
  const groupTotals: Operand[] = [];
  for (const [key, sums] of groupSums) {
    for (const [col, { sum, n }] of sums) {
      if (n < 2) continue;
      groupTotals.push({ v: sum, label: `sum of ${col} for ${key}` }, { v: sum / n, label: `mean of ${col} for ${key}` });
    }
  }
  const runGroups = new Map<string, Operand[]>();
  for (const [col, cells] of dated) {
    if (cells.length < 3 || cells.length > MAX_RUN_DAYS || cells.some((c) => c.date === null)) continue;
    // one week of consecutive days only: every run length would let almost any figure match some run
    for (let a = 0; a + RUN_DAYS <= cells.length; a++) {
      if (a === 0 && cells.length === RUN_DAYS) continue; // the whole column is already a total
      const b = a + RUN_DAYS - 1;
      const sum = cells.slice(a, b + 1).reduce((x, c) => x + c.v, 0);
      const key = `${cells[a]!.date}|${cells[b]!.date}`;
      const group = runGroups.get(key) ?? [];
      group.push({ v: sum, label: `sum of ${col} over ${cells[a]!.date} → ${cells[b]!.date}` });
      runGroups.set(key, group);
    }
  }
  return {
    scalars,
    totals,
    prefixes,
    groupTotals,
    rows: parsedRows,
    groupValues,
    entities: [...entities.values()].filter((g) => g.length > 1),
    windowRuns: [...runGroups.values()],
  };
}

/**
 * How far a stated figure may sit from the arithmetic and still BE that
 * arithmetic: half a unit in its own last displayed place (₹1.30Cr covers
 * 12,950,000–13,050,000; "18.2%" covers 18.15–18.25), widened by a relative
 * floor so a model that rounded its INPUTS before combining them still
 * reconciles — "₹14.51L" for a true 14.5036L (pulse-05), or "50.0%" for
 * 3.68L ÷ 7.35L where both operands were read off at two decimals in lakhs
 * (root-01). A quotient carries both operands' rounding, so the floor is
 * 0.3% for a percentage against 0.1% for a plain figure; even so a
 * percentage is checked ~15× tighter here than isDerivedPercent's standing
 * max(5%, 0.5). Deliberately tighter than isGrounded's flat 2% throughout:
 * every extra bit of slack multiplies the coincidental matches.
 */
export function displayTolerance(token: string, value: number): number {
  const m = /([\d,]+)(?:\.(\d+))?\s*(Cr|L|K|k)?/.exec(token);
  const decimals = m?.[2]?.length ?? 0;
  const scale = m?.[3] ? INR_MULT[m[3]]! : 1;
  const relative = token.includes("%") ? 0.003 : 0.001;
  return Math.max(0.5 * Math.pow(10, -decimals) * scale, Math.abs(value) * relative);
}

/** extractNumbers is unsigned ("−58.8%" tokenizes as 58.8), so compare magnitudes. */
function matches(candidate: number, v: number, tol: number): boolean {
  return Number.isFinite(candidate) && Math.abs(Math.abs(candidate) - v) <= tol;
}

/**
 * The ENTIRE accepted expression set, per pair (a, b) of gathered numbers:
 *
 *   a − b                    difference / percentage-point gap  (|a − b| via the reversed pair)
 *   a ÷ b                    ratio, per-unit value              (non-percent figures only)
 *   a ÷ b × 100              share of a total                   (percent figures only)
 *   (a − b) ÷ b × 100        change against a baseline          (percent figures only)
 *
 * plus, unary, any column aggregate: its sum, its mean, and the sum of its
 * top k rows (k ≤ 12) — that is the "sum of a few rows" case, and it is what
 * makes a share-of-top-k derivable as prefixSum ÷ sum.
 *
 * No triples: every expression takes exactly two operands (a top-k sum counts
 * as one, already computed). Restricting the ×100 families to percent
 * figures and the plain ratio to non-percent ones halves the candidate set
 * for free — a rupee figure is never a share-of-total ×100.
 */
function tryPair(v: number, tol: number, a: Operand, b: Operand, isPercent: boolean): string | null {
  if (matches(a.v - b.v, v, tol)) return `${a.label} − ${b.label}`;
  if (b.v === 0) return null;
  if (isPercent) {
    if (matches((a.v / b.v) * 100, v, tol)) return `${a.label} ÷ ${b.label} × 100`;
    if (matches(((a.v - b.v) / b.v) * 100, v, tol)) return `(${a.label} − ${b.label}) ÷ ${b.label} × 100`;
  } else if (matches(a.v / b.v, v, tol)) {
    return `${a.label} ÷ ${b.label}`;
  }
  return null;
}

/**
 * Is `v` one of the bounded expressions above over the gathered numbers?
 * Returns the expression in words (for the debug log) or null.
 *
 * COMPLEXITY. Let S = scalars + column totals/means (capped at
 * PAIR_POOL_CAP = 96), P = the top-k prefix sums (≤ 24 per column) and E =
 * the per-entity groups (≤ 200 groups of ≤ 8 cells). The search evaluates
 * ordered pairs from S×S, then each prefix against its OWN column's total
 * and mean, then, per entity group G, G×G and G×S ∪ S×G — that is
 * |S|² + 4|P| + Σ(|G|² + 2|G||S|) ≤ 9,216 + 2,304 + 200·(64 + 1,536) ≈
 * 3.3×10⁵ pairs worst case, ≤ 3 arithmetic tests each, and MAX_PAIR_EVALS
 * stops it at 2×10⁵ regardless. Typical real pools are two orders smaller:
 * an 11-store breakdown against a network total is ~7 scalars/totals and 11
 * groups of 2, i.e. ~350 pairs and ~0.01 ms.
 */
export function deriveFigure(v: number, tol: number, isPercent: boolean, s: GatheredStructure): string | null {
  const pool = [...s.scalars, ...s.totals].slice(0, PAIR_POOL_CAP);
  let evals = 0;
  // Unary first: a column total or a top-k sum is the single most common
  // derivation and needs no pair at all.
  for (const t of s.totals) if (matches(t.v, v, tol)) return t.label;
  for (const t of s.groupTotals) if (matches(t.v, v, tol)) return t.label;
  for (const { prefix } of s.prefixes) if (matches(prefix.v, v, tol)) return prefix.label;
  for (const a of pool) {
    for (const b of pool) {
      if (a === b) continue;
      if (++evals > MAX_PAIR_EVALS) return null;
      const hit = tryPair(v, tol, a, b, isPercent);
      if (hit) return hit;
    }
  }
  // A top-k sum pairs only with a WHOLE it could be part of. For a rupee
  // figure that is its own column's total or mean ("the remaining SKUs hold
  // ₹7.5L") and nothing else — letting prefix sums subtract from everything
  // is what took the fabricated-rupee acceptance from 3% to 28% in the
  // measurements above. For a share it may also be measured against a total
  // gathered as its own scalar call ("the top 3 categories are 50.0% of the
  // store's ₹7.35L", root-01), which costs little: isDerivedPercent already
  // admits every scalar pair at a far looser tolerance.
  for (const { prefix, total, mean } of s.prefixes) {
    for (const other of isPercent ? [total, mean, ...pool] : [total, mean]) {
      if (++evals > MAX_PAIR_EVALS) return null;
      const hit = tryPair(v, tol, prefix, other, isPercent) ?? tryPair(v, tol, other, prefix, isPercent);
      if (hit) return hit;
    }
  }
  for (const group of s.entities) {
    for (const a of group) {
      for (const b of group) {
        if (a === b) continue;
        if (++evals > MAX_PAIR_EVALS) return null;
        const hit = tryPair(v, tol, a, b, isPercent);
        if (hit) return hit;
      }
      for (const b of pool) {
        if (++evals > MAX_PAIR_EVALS) return null;
        const hit = tryPair(v, tol, a, b, isPercent) ?? tryPair(v, tol, b, a, isPercent);
        if (hit) return hit;
      }
    }
  }
  // Fix 1 (round 6 s7): a run of consecutive days, alone or against the same run of another column
  for (const run of s.windowRuns ?? []) {
    for (const a of run) {
      if (!isPercent && matches(a.v, v, tol)) return a.label;
      for (const b of run) {
        if (a === b) continue;
        if (++evals > MAX_PAIR_EVALS) return null;
        const hit = tryPair(v, tol, a, b, isPercent);
        if (hit) return hit;
      }
    }
  }
  return null;
}

/**
 * "EntityName (value)" — the common inline shape for a per-entity breakdown
 * folded into prose ("Yelahanka (₹21.3L)"). A value attributed to a named
 * entity this way is a per-entity claim, same standard as a tableData row —
 * it needs THIS turn's own computation, not just value-presence somewhere
 * broad (confirmed root cause of ds-net's fabricated per-store breakdown:
 * real store names, invented rupee figures, no store-dimensioned metric call
 * anywhere in that turn's lastMetricCalls — only percentages were being
 * checked strictly before, so a rupee figure sailed through).
 */
const ENTITY_VALUE_RE =
  /\b[A-Z][\w&'-]*(?:\s+[A-Z][\w&'-]*){0,3}\s*\(\s*(₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]+(?:\.\d+)?\s*%)\s*\)/g;

/**
 * @param groundingTexts Everything a number is allowed to trace to — includes
 *   dataSnapshot/storeList, standing context rebuilt fresh every turn (e.g. a
 *   "yesterday vs weekday baseline" headline figure) that's real but NOT
 *   necessarily what this turn actually computed.
 * @param narrowGroundingTexts THIS turn's own executed results only (typically
 *   gatheredDataBlock(gathered)). When provided, percentages AND per-entity
 *   figures ("Yelahanka (₹21.3L)" — see ENTITY_VALUE_RE) must trace here —
 *   value-presence in the broad pool isn't enough, because a real standing
 *   figure can satisfy it while being misapplied to a claim this turn never
 *   ran (confirmed root cause of two 2026-08-27 fabrications: rca-date-ambiguous's
 *   "+5.4% vs weekday baseline" reused from dataSnapshot's yesterday summary
 *   to describe an unrelated weekend delta, and ds-net's invented per-store
 *   breakdown using real store names with rupee figures no call computed).
 *   Omitted = old lenient behavior (these checks fall back to the broad pool
 *   too), kept only so existing callers/tests don't have to opt in explicitly.
 */

/**
 * Deterministic repair for the ONE provable ragged-tableData shape: a row
 * whose key set differs from the majority by exactly one stray key + one
 * missing key (the rca-date-ambiguous defect — {"Saturday": "Saturday"}
 * where every other row has {"Day": …}). The swap is structurally
 * unambiguous, so fix it in code instead of hoping the revision LLM does.
 * Anything messier (multiple strays, no majority, extra/dropped columns)
 * is left alone for the validator finding — a wrong guess there would put
 * values under wrong headers, which is worse than a visibly ragged table.
 * Mutates result.tableData in place; returns one note per repaired row.
 */
export function repairTableKeys(result: AskResult): string[] {
  const rows = result.tableData;
  if (!rows || rows.length < 2) return [];
  const sig = (r: Record<string, unknown>) => JSON.stringify(Object.keys(r).sort());
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(sig(r), (counts.get(sig(r)) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, z) => z[1] - a[1]);
  // Majority must be strict — a 2×2 split has no ground truth to repair toward.
  if (ranked.length < 2 || ranked[0]![1] <= rows.length / 2) return [];
  const canonicalKeys = new Set<string>(JSON.parse(ranked[0]![0]));
  const notes: string[] = [];
  for (const [i, r] of rows.entries()) {
    if (sig(r) === ranked[0]![0]) continue;
    const rowKeys = Object.keys(r);
    const stray = rowKeys.filter((k) => !canonicalKeys.has(k));
    const missing = [...canonicalKeys].filter((k) => !rowKeys.includes(k));
    if (stray.length !== 1 || missing.length !== 1) continue;
    r[missing[0]!] = r[stray[0]!];
    delete r[stray[0]!];
    notes.push(`tableData row ${i + 1}: renamed stray key "${stray[0]}" to "${missing[0]}"`);
  }
  return notes;
}

// ---------------------------------------------------------------------------
// The ANSWER CONTRACT (15-Sep) — checking the answer's own coverage report.
// ---------------------------------------------------------------------------

/**
 * Normalize whatever the model returned as `coverage` into the typed shape.
 * Shared by both engines: the workflow's answer call (pipeline-steps.ts rule
 * 17) and the agent loop's `finish` arguments (agent-engine.ts), which spells
 * its "why not" field `note` rather than `reason`. Defensive throughout — a
 * malformed entry is dropped, never guessed at, and `[]` means "the answer
 * reported nothing", which is an advisory, not a failure.
 */
export function normalizeAnswerCoverage(raw: unknown): AnswerContractCoverage[] {
  if (!Array.isArray(raw)) return [];
  const out: AnswerContractCoverage[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const r = e as Record<string, unknown>;
    const item = typeof r["item"] === "string" ? r["item"].trim() : "";
    if (!item) continue;
    const status = r["status"] === "not_available" ? "not_available" : "covered";
    const evidence = typeof r["evidence"] === "string" ? r["evidence"].trim() : "";
    // `note` is the agent's finish schema; `reason` is the answer call's.
    const rawReason = typeof r["reason"] === "string" ? r["reason"] : typeof r["note"] === "string" ? r["note"] : "";
    const reason = rawReason.trim();
    out.push({ item, status, ...(evidence ? { evidence } : {}), ...(reason ? { reason } : {}) });
    if (out.length >= 12) break;
  }
  return out;
}

// Internal-consistency checks (C6, 15-Sep; extended 16-Sep with checks 5-8,
// the data-plugin validate-data skill's red flags) — the answer against
// ITSELF and against the plan that produced it.
//
// The grounding checks above ask "does this number exist in what we
// computed". These ask a different question: "do the numbers the answer
// SHOWS agree with each other, and is this number being said about something
// this turn actually measured". Both failures are invisible to a
// value-presence test — every figure in a table whose Total is wrong is
// individually grounded.
//
// Every trigger here is deliberately narrow. A finding costs a Gemini revise
// pass (~1.5¢, +30s), so the rule throughout is: when the evidence for the
// error is not conclusive from the data at hand, DO NOT FIRE. Each check
// below lists what it skips and why; the skips are the design, not caveats.
// The 16-Sep extension kept that rule and added one more option for a defect
// that's real but not conclusively WRONG — see checkLargeSwings: ADVISORY,
// logged, never a `findings` entry, never a revision pass.
// ---------------------------------------------------------------------------

/**
 * A row that summarises the whole table. Deliberately a WHOLE-CELL match, not
 * a prefix: "Total Discount" is a metric name in a two-column
 * metric/value table, and treating it as a summary row makes every such
 * table fail (the other rows "don't sum to it" because they were never meant
 * to). "Total", "Overall", "Network Total", "All Stores", "Total (11 stores)"
 * are summary rows; "Total Discount" is not. "Subtotal" (16-Sep) joined the
 * keyword set for the same reason "Total" is one and "Network Total" is not
 * a miss: a bare "Subtotal" row is exactly as common a summary label and was
 * previously invisible here (findIndex below found nothing, so the whole
 * check silently stood down). An entity-prefixed subtotal ("East Zone
 * Total") is a harder, different shape — a genuine hierarchy, which
 * rowsPartitionTheTotal below already has to reason about for a single
 * grand total — and generalising to validate every subtotal row
 * independently is out of scope here.
 */
const TOTAL_ROW_RE =
  /^\s*(?:grand\s+)?(?:total|overall|combined|network|all|sub[-\s]?total)(?:\s+(?:total|stores?|skus?|categories|items|products|channels|zones|days|weeks|months))?(?:\s*\([^)]*\))?\s*:?\s*$/i;

/** The top-N tell: a row that absorbs everything the table chose not to list. */
const REMAINDER_ROW_RE = /^\s*(?:all\s+)?(?:others?|rest|remaining|other\s+\w+)\b/i;

/**
 * Column headers whose values do not add DOWN the column, so a "Total" row
 * over them is not a sum and comparing it to one is a false positive. Rates,
 * ratios and averages are the obvious family; the less obvious members are
 * distinct counts (a network customer count is not the sum of per-store
 * customer counts) and per-unit prices. Deltas and vs-baseline columns are
 * excluded too — technically additive, but they arrive as "-37.5% (-₹47.1L)"
 * compound strings often enough that parsing one number out of them and
 * summing it is guesswork.
 */
const NON_ADDITIVE_COL_RE =
  /%|\bpct\b|percent|share|\brate\b|ratio|margin|\bavg\b|average|mean|median|\bper\b|index|score|conversion|aov|abv|price|yield|density|unique|distinct|customers?|\bdays?\b|rank|position|change|growth|delta|\bvs\b|target|baseline|contribution|sell[-\s]?through|turn|cover/i;

/** Share-of-total columns — the only ones with a reason to add to 100. */
const SHARE_COL_RE = /share|%\s*of/i;

/**
 * ENTITY_VALUE_RE with the NAME captured as well — "Yelahanka (₹21.3L)" →
 * ["Yelahanka", "₹21.3L"]. A separate constant rather than a capture group
 * added to ENTITY_VALUE_RE, so the grounding check's group numbering is
 * untouched. Keep the two patterns identical apart from that group.
 */
const NAMED_ENTITY_VALUE_RE =
  /\b([A-Z][\w&'-]*(?:\s+[A-Z][\w&'-]*){0,3})\s*\(\s*(₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]+(?:\.\d+)?\s*%)\s*\)/g;

/** The label of a table row: its first non-numeric string cell. */
function rowLabel(row: Record<string, unknown>): string {
  for (const v of Object.values(row)) {
    if (typeof v === "string" && v.trim() && cellNumber(v) === null) return v.trim();
  }
  return String(Object.values(row)[0] ?? "").trim();
}

/**
 * How far a SUM of displayed cells may sit from a displayed total and still
 * be the same number: each addend was rounded to its own printed precision
 * before being added, so the errors accumulate. Eleven stores printed at
 * "₹12.3L" carry ±₹0.55L between them — a flat tolerance on the total alone
 * would flag every correctly-totalled table with more than a few rows.
 */
function summedTolerance(tokens: string[], values: number[], totalToken: string, total: number): number {
  let tol = displayTolerance(totalToken, total);
  for (const [i, t] of tokens.entries()) tol += displayTolerance(t, values[i]!);
  return tol;
}

/**
 * Do the body rows form ONE partition of the total, or does the table mix
 * grains? Answered by asking whether a leading or trailing RUN of the rows
 * already adds up to the total on its own — the signature of a hierarchy
 * (root-05, 10-Sep winner-B run: "Physical Stores ₹79.5L / Web ₹11.6L" — a
 * complete channel split, total ₹91.1L — followed by five individual stores
 * that sit INSIDE Physical Stores; summing all seven double-counts and the
 * table is perfectly correct). A prefix/suffix family is 2(n−1) candidates,
 * not 2ⁿ: it catches the parents-then-children layout answers actually
 * produce without the coincidental hits an arbitrary-subset search would
 * bring, which would suppress the real findings too.
 *
 * Table-level, not column-level: a table that double-counts in one column
 * double-counts in all of them.
 */
function rowsPartitionTheTotal(
  body: Record<string, unknown>[],
  total: Record<string, unknown>,
  keys: string[],
): boolean {
  for (const key of keys) {
    const totalVal = cellNumber(total[key]);
    if (totalVal === null) continue;
    const vals = body.map((r) => cellNumber(r[key]));
    if (vals.some((n) => n === null)) continue;
    const nums = vals as number[];
    const tokens = body.map((r) => String(r[key] ?? "").trim());
    for (let k = 1; k < nums.length; k++) {
      for (const slice of [
        { v: nums.slice(0, k), t: tokens.slice(0, k) },
        { v: nums.slice(nums.length - k), t: tokens.slice(nums.length - k) },
      ]) {
        const sum = slice.v.reduce((a, b) => a + b, 0);
        if (Math.abs(sum - totalVal) <= summedTolerance(slice.t, slice.v, String(total[key] ?? ""), totalVal)) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * CHECK 1 — a labelled Total row that is not the total of the rows shown.
 *
 * Skipped, in order: tables without a whole-cell Total/Overall/Network/All
 * row; tables with fewer than two body rows; TOP-N tables, told by an
 * Others/Rest row or by the gathered result having more groups of some
 * dimension than the table has rows; non-additive columns (see
 * NON_ADDITIVE_COL_RE); any column where one body cell doesn't parse to a
 * number, because a partly-parsed column's sum means nothing.
 */
export function checkTotalRow(
  rows: Record<string, unknown>[] | null | undefined,
  label: string,
  groupCounts: number[] = [],
): string[] {
  if (!rows || rows.length < 3) return [];
  const totalIdx = rows.findIndex((r) => TOTAL_ROW_RE.test(rowLabel(r)));
  if (totalIdx < 0) return [];
  const total = rows[totalIdx]!;
  const body = rows.filter((r, i) => i !== totalIdx && !TOTAL_ROW_RE.test(rowLabel(r)));
  if (body.length < 2) return [];
  if (body.some((r) => REMAINDER_ROW_RE.test(rowLabel(r)))) return [];
  // Visibly a top-N slice of something wider: some dimension of this turn's
  // own gathered result has more groups than the table has rows.
  if (groupCounts.some((c) => c > body.length)) return [];
  // Mixed-grain / hierarchical tables are not a partition of their own total.
  const additive = Object.keys(total).filter((k) => !NON_ADDITIVE_COL_RE.test(k));
  if (!rowsPartitionTheTotal(body, total, additive)) return [];

  const findings: string[] = [];
  for (const key of Object.keys(total)) {
    if (NON_ADDITIVE_COL_RE.test(key)) continue;
    const totalToken = String(total[key] ?? "").trim();
    if (!totalToken || totalToken.includes("%")) continue;
    const totalVal = cellNumber(total[key]);
    if (totalVal === null) continue;
    const tokens: string[] = [];
    const values: number[] = [];
    let ok = true;
    for (const r of body) {
      const token = String(r[key] ?? "").trim();
      const n = cellNumber(r[key]);
      if (n === null || token.includes("%")) {
        ok = false;
        break;
      }
      tokens.push(token);
      values.push(n);
    }
    if (!ok) continue;
    const sum = values.reduce((a, b) => a + b, 0);
    if (Math.abs(sum - totalVal) <= summedTolerance(tokens, values, totalToken, totalVal)) continue;
    findings.push(
      `${label} column "${key}": the ${body.length} rows shown sum to ${fmtOperand(sum)}, but the ` +
        `"${rowLabel(total)}" row states ${fmtOperand(totalVal)} — recompute the total from the rows shown, ` +
        `or show every row that makes it up (if the table is a top slice, label the remainder row)`,
    );
  }
  return findings;
}

/**
 * CHECK 2 — a share column on an exhaustive table that does not add to 100.
 *
 * The hard part is knowing that the column is a share OF THE TABLE'S TOTAL
 * and not a share of something per row: "Discount % of Gross" per store is a
 * legitimate "% of" column whose eleven values sum to ~200. Two signals are
 * accepted, and nothing else:
 *   · a summary row whose own cell in that column reads ~100% — the answer
 *     has itself asserted the column is exhaustive; or
 *   · no summary row, but the table has exactly as many rows as some
 *     dimension of the gathered result has groups AND the column already
 *     sums into the neighbourhood of 100 (±15), i.e. it is plainly trying to
 *     be a share of the whole and merely fails to add up.
 * A summary row whose share cell is NOT ~100 is decisive the other way: the
 * column is a per-row share of something else, and the check exits.
 * Top-N tables (an Others/Rest row) never fire.
 */
/**
 * True when some other column of the table is a count whose body rows add up
 * to MORE than its total row (the groups overlap) and every share in `key` is
 * that row's count over the total row's count, within the share's rounding.
 */
function overlappingShares(rows: Record<string, unknown>[], body: Record<string, unknown>[], totalIdx: number, key: string, tokens: string[]): boolean {
  for (const k of Object.keys(rows[totalIdx]!)) {
    if (k === key || SHARE_COL_RE.test(k)) continue;
    const total = cellNumber(rows[totalIdx]![k]);
    const counts = body.map((r) => cellNumber(r[k]));
    if (total === null || total <= 0 || counts.some((c) => c === null)) continue;
    const sum = counts.reduce<number>((a, c) => a + c!, 0);
    if (sum <= total * 1.001) continue;
    if (body.every((r, i) => Math.abs((counts[i]! / total) * 100 - (cellNumber(r[key]) ?? NaN)) <= displayTolerance(tokens[i] ?? "0.0%", (counts[i]! / total) * 100) + 0.05)) return true;
  }
  return false;
}

export function checkShareColumn(
  rows: Record<string, unknown>[] | null | undefined,
  label: string,
  groupCounts: number[] = [],
): string[] {
  if (!rows?.length) return [];
  const totalIdx = rows.findIndex((r) => TOTAL_ROW_RE.test(rowLabel(r)));
  const body = rows.filter((r, i) => i !== totalIdx && !TOTAL_ROW_RE.test(rowLabel(r)));
  if (body.length < 2) return [];
  if (body.some((r) => REMAINDER_ROW_RE.test(rowLabel(r)))) return [];

  const findings: string[] = [];
  for (const key of Object.keys(rows[0]!)) {
    if (!SHARE_COL_RE.test(key)) continue;
    const tokens: string[] = [];
    const values: number[] = [];
    let ok = true;
    for (const r of body) {
      const token = String(r[key] ?? "").trim();
      const n = cellNumber(r[key]);
      // Outside 0–100 it is not a share of a whole, whatever the header says.
      if (n === null || n < 0 || n > 100) {
        ok = false;
        break;
      }
      tokens.push(token);
      values.push(n);
    }
    if (!ok) continue;
    const sum = values.reduce((a, b) => a + b, 0);
    if (totalIdx >= 0) {
      const t = cellNumber(rows[totalIdx]![key]);
      if (t === null || Math.abs(t - 100) > 1.0) continue;
      // Fix 1 (batch-4 s4): groups that overlap (183 repeat + 3,047 fresh customers > 3,165 distinct) —
      // a count column whose body adds up past its own total row. Shares of that DISTINCT total sum past
      // 100% by construction; each one is checked against its count ÷ the total instead.
      if (overlappingShares(rows, body, totalIdx, key, tokens)) continue;
    } else if (!(groupCounts.includes(body.length) && Math.abs(sum - 100) <= 15)) {
      continue;
    }
    // 1.0 by contract, widened by the rows' own rounding (40 rows at one
    // decimal carry ±2.0 between them).
    const tol = Math.max(1.0, summedTolerance(tokens, values, "100.0", 100) - displayTolerance("100.0", 100));
    if (Math.abs(sum - 100) <= tol) continue;
    findings.push(
      `${label} column "${key}": the ${body.length} shares shown sum to ${sum.toFixed(1)}%, not 100% — ` +
        `compute every share against the same total, or add the rows that are missing`,
    );
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Red flags (16-Sep) — the "validate-data" skill's checklist, ported to the
// same deterministic, no-LLM shape as the four checks above. Extends the SAME
// internal-consistency step, not a new layer: same call site
// (runConsistencyChecks), same finding cap, same "narrow, or don't fire" rule.
// ---------------------------------------------------------------------------

/**
 * Columns that are legitimately constant across a breakdown — a declared
 * target/threshold, a duration, an id/rank/index — never a MEASURED metric,
 * so identical values there say nothing about whether the query ran
 * correctly. checkFlatBreakdown below is the one check this excludes from;
 * the other checks have their own, differently-shaped excludes.
 */
const FLAT_BREAKDOWN_EXCLUDE_COL_RE =
  /target|goal|threshold|budget|quota|benchmark|plan(?:ned)?|\bcap\b|limit|rank|position|\bid\b|index|\bdays?\b|\bweeks?\b|\bmonths?\b|\byear\b/i;

/**
 * CHECK 5 — a breakdown column whose EVERY body row (≥3 of them) returns the
 * identical non-zero figure. The real bug class this guards (per the
 * data-plugin validate-data skill's "flat breakdown" red flag): a GROUP BY
 * that silently didn't group, a join miss that fell back to one cached
 * scalar, a date filter that didn't actually shift — the query succeeds,
 * every row LOOKS like a real per-entity (or per-period) number, and the
 * table still says nothing the entity names didn't already say. Caught
 * live on this file's own replay set (16-Sep): a mobile-latency trend table
 * whose p75 page-load figure was 1,690ms on all 4 of 4 weekly rows — the
 * calls really did carry four different offsetDays, so the query ran four
 * times and returned the same number every time.
 *
 * EXACT equality on the DISPLAYED figure (not a tolerance band): a
 * continuous metric landing on the identical figure across every row is a
 * coincidence real per-row variation essentially never produces, so no
 * rounding slack is needed or wanted here.
 *
 * WHOLE-COLUMN, not "any 3 rows agree": the first version of this check
 * fired on any 3-or-more-row cluster and caught a real false positive on
 * this same replay set (16-Sep) — a "top search queries by volume" table
 * where 3 of 8 LOW-VOLUME tail queries happened to share a count of 102
 * searches while the other 5 rows were all different. Small integer TALLIES
 * (search counts, bill counts) cluster at nearby round numbers often enough
 * by pure chance that a partial match means nothing; a query that returns
 * the SAME number for every single row it was asked about does not have
 * that excuse. Requiring the full body to agree — not just three of it —
 * turned that false positive off without losing the p75 catch above.
 *
 * Skipped, in order: fewer than 3 body rows; percent columns (a flat
 * mid-value rate is arguably the same defect, but CHECK 6 below already owns
 * "every row is 0% or 100%" and double-flagging one defect under two
 * headings is exactly what the C6 findings cap is trying to avoid); columns
 * matching FLAT_BREAKDOWN_EXCLUDE_COL_RE (a declared target, a duration, an
 * id/rank column is SUPPOSED to repeat); magnitudes under 100 (three stores
 * each logging 2 bills is unremarkable; three stores at the identical ₹4.2L
 * is not); a column where any single body row fails to parse (a partly-read
 * column proves nothing about the rows it couldn't read); and duplicate ROW
 * LABELS (three rows all named "Total" landing on the same figure is a
 * different, uninteresting defect — literal repeated rows, not a dimension
 * the query ignored).
 */
export function checkFlatBreakdown(rows: Record<string, unknown>[] | null | undefined, label: string): string[] {
  if (!rows || rows.length < 3) return [];
  const body = rows.filter((r) => !TOTAL_ROW_RE.test(rowLabel(r)) && !REMAINDER_ROW_RE.test(rowLabel(r)));
  if (body.length < 3) return [];
  const findings: string[] = [];
  for (const key of Object.keys(rows[0]!)) {
    if (FLAT_BREAKDOWN_EXCLUDE_COL_RE.test(key)) continue;
    const parsed: { name: string; token: string; n: number }[] = [];
    let disqualified = false;
    for (const r of body) {
      const token = String(r[key] ?? "").trim();
      if (!token || token.includes("%")) {
        disqualified = true; // a column this check can't read for every row says nothing either way
        break;
      }
      const n = cellNumber(r[key]);
      if (n === null || n === 0 || Math.abs(n) < 100) {
        disqualified = true;
        break;
      }
      parsed.push({ name: rowLabel(r), token, n });
    }
    if (disqualified || parsed.length < 3 || !parsed.every((p) => p.n === parsed[0]!.n)) continue;
    const names = [...new Set(parsed.map((p) => p.name))];
    if (names.length < parsed.length) continue; // literal duplicate rows — a different defect
    findings.push(
      `${label} column "${key}": all ${parsed.length} rows (${names.slice(0, 4).join(", ")}` +
        `${names.length > 4 ? ", …" : ""}) show the identical ${parsed[0]!.token} — the breakdown may have ignored ` +
        `its own dimension. Confirm the query actually grouped by the right column, or that the figure really is the same for each`,
    );
  }
  return findings;
}

/**
 * CHECK 6 — a ratio/share column whose every row lands on the two extremes,
 * 0% or 100%, never once in between. A continuously-varying rate (conversion,
 * sell-through, a discount rate, an average) that collapses to a coin flip on
 * every single row almost always means a division fell back to 0 (empty
 * denominator) or to 100 (numerator == denominator, e.g. from a missing join
 * that left every row's "matched" count equal to its "total" count) — the
 * data behind the ratio is missing or mis-joined for these rows, not a
 * genuine rate.
 *
 * Scoped to the two column families that are already named like a continuous
 * ratio — RATIO_COL_RE and SHARE_COL_RE, both defined above for CHECK 3 and
 * CHECK 2 respectively — so a genuinely binary column (an on-time flag, a
 * target-hit indicator) that just happens to be printed as a percentage
 * never enters this check: nothing here claims to know the difference
 * between "this ratio is broken" and "this ratio is a real 0/1", and a
 * column named like an indicator ("On-Time %", "Target Hit %") wouldn't
 * match either regex to begin with.
 */
export function checkDegenerateRates(rows: Record<string, unknown>[] | null | undefined, label: string): string[] {
  if (!rows || rows.length < 3) return [];
  const body = rows.filter((r) => !TOTAL_ROW_RE.test(rowLabel(r)));
  if (body.length < 3) return [];
  const findings: string[] = [];
  for (const key of Object.keys(rows[0]!)) {
    if (!RATIO_COL_RE.test(key) && !SHARE_COL_RE.test(key)) continue;
    const vals: number[] = [];
    let ok = true;
    for (const r of body) {
      const token = String(r[key] ?? "").trim();
      if (!token.includes("%")) {
        ok = false;
        break;
      }
      const n = cellNumber(token);
      if (n === null) {
        ok = false;
        break;
      }
      vals.push(n);
    }
    if (!ok || vals.length < 3) continue;
    if (!vals.every((v) => Math.abs(v) <= 0.5 || Math.abs(v - 100) <= 0.5)) continue;
    const zeros = vals.filter((v) => Math.abs(v) <= 0.5).length;
    findings.push(
      `${label} column "${key}": every one of the ${vals.length} rows reads 0% or 100% (${zeros} at 0%, ` +
        `${vals.length - zeros} at 100%), never anything in between — a ratio with no values in between usually ` +
        `means the numerator or denominator is missing for these rows. Check the underlying data before reporting this column`,
    );
  }
  return findings;
}

/** A per-entity ratio column, proved row by row, and the weighted figure it is not. */
export interface RatioColumn {
  ratioCol: string;
  numCol: string;
  denCol: string;
  /** Plain mean of the per-entity ratios — what an answer reaches for by mistake. */
  unweighted: number;
  /** Σnumerator ÷ Σdenominator — the real overall figure. */
  weighted: number;
  rows: number;
  /** 100 when the ratio is expressed as a percentage, 1 otherwise. */
  scale: number;
}

/** Caps on the triple search: 12³ triples × 200 rows is the worst case. */
const MAX_RATIO_ROWS = 200;
const MAX_RATIO_COLS = 12;

/**
 * Which column of a proved triple is the RATIO. Arithmetic alone cannot say:
 * if abv = net_sales ÷ bills holds in every row then so does
 * bills = net_sales ÷ abv, and "the average store took 1,333 bills" would be
 * rewritten against a weighted figure (Σnet ÷ Σabv) that means nothing. The
 * header settles it — a ratio column is NAMED like one, and its numerator
 * and denominator are named like the extensive quantities they are.
 */
const RATIO_COL_RE =
  /%|\bavg\b|average|\bmean\b|\bper\b|\brate\b|ratio|margin|price|\babv\b|\baov\b|bill\s*value|conversion|yield|sell[-\s]?through/i;

/** Table rows → the columns that are numeric in EVERY row. */
export function numericRows(rows: Record<string, unknown>[] | null | undefined): Record<string, number>[] {
  if (!rows?.length) return [];
  const keys = Object.keys(rows[0]!).filter((k) => rows.every((r) => cellNumber(r[k]) !== null));
  if (!keys.length) return [];
  return rows.map((r) => Object.fromEntries(keys.map((k) => [k, cellNumber(r[k])!])));
}

/**
 * Every (ratio, numerator, denominator) triple a row set PROVES — the ratio
 * column equals numerator ÷ denominator (optionally ×100) in every single
 * row. That is the whole trigger: no column-name guessing, no "this looks
 * like an average" heuristic. One row that doesn't satisfy it and the triple
 * is a coincidence, not a definition, so the triple is dropped.
 */
export function findRatioColumns(rows: Record<string, number>[]): RatioColumn[] {
  const out: RatioColumn[] = [];
  if (rows.length < 3) return out;
  const body = rows.slice(0, MAX_RATIO_ROWS);
  const cols = Object.keys(body[0]!).filter((k) => body.every((r) => Number.isFinite(r[k])));
  if (cols.length < 3 || cols.length > MAX_RATIO_COLS) return out;
  for (const ratioCol of cols) {
    if (!RATIO_COL_RE.test(ratioCol)) continue;
    for (const numCol of cols) {
      if (numCol === ratioCol || RATIO_COL_RE.test(numCol)) continue;
      for (const denCol of cols) {
        if (denCol === ratioCol || denCol === numCol || RATIO_COL_RE.test(denCol)) continue;
        if (body.some((r) => r[denCol] === 0)) continue;
        for (const scale of [1, 100]) {
          const holds = body.every((r) => {
            const expected = (r[numCol]! / r[denCol]!) * scale;
            return Math.abs(r[ratioCol]! - expected) <= Math.max(Math.abs(expected) * 0.005, 1e-9);
          });
          if (!holds) continue;
          const sumN = body.reduce((a, r) => a + r[numCol]!, 0);
          const sumD = body.reduce((a, r) => a + r[denCol]!, 0);
          if (sumD === 0) continue;
          out.push({
            ratioCol,
            numCol,
            denCol,
            unweighted: body.reduce((a, r) => a + r[ratioCol]!, 0) / body.length,
            weighted: (sumN / sumD) * scale,
            rows: body.length,
            scale,
          });
        }
      }
    }
  }
  return out;
}

/**
 * Finding kinds, stamped onto the finding text so the eval bank and the spend
 * ledger can COUNT them without a schema change: the strings land verbatim in
 * `ask_llm_run.validator_findings` / `residual_findings` (jsonb arrays), so a
 * prefix is the whole mechanism — no DB column, no new table.
 *
 * `stripResidualFabrications` matches `<label> states "<token>" which does not
 * trace`, so none of these are mistaken for a strippable figure finding.
 */
const CONTRACT_UNACKNOWLEDGED = "[contract:unacknowledged]";
const CONTRACT_EVIDENCE = "[contract:evidence]";

/** Words too common to prove an acknowledgment is about a particular item. */
const ACK_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "over", "than", "them", "they",
  "have", "been", "were", "was", "its", "it", "of", "to", "in", "on", "by", "at", "as", "a", "an",
  "same", "each", "every", "between", "change", "value", "number", "data", "figure", "total",
]);

/** The item's own content words — what an acknowledgment has to mention to be about THIS item. */
function significantTokens(item: string): string[] {
  return [...new Set(
    item
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !ACK_STOPWORDS.has(w)),
  )];
}

/**
 * Does the answer TELL THE USER that this item could not be established?
 *
 * Deliberately coarse and forgiving — the failure this guards is silence, not
 * phrasing. An acknowledgment is a sentence anywhere the user reads (prose,
 * supportingData, a card's prose, a table cell) that carries an
 * unavailability cue AND at least one of the item's own content words, so one
 * "I couldn't compute that" cannot silently discharge three different missing
 * items. An item with no content words of its own (rare — a bare "the change")
 * is acknowledged by any cue sentence, since there is nothing to match on and
 * a false finding would be worse than a missed one.
 */
const UNAVAILABLE_CUE =
  /\b(?:not available|unavailable|no data|not recorded|isn'?t recorded|not tracked|isn'?t tracked|aren'?t tracked|untracked|not captured|not gathered|not computed|could ?n[o']?t|cannot|can'?t|unable to|do(?:es)? ?n[o']?t have|don'?t have|no (?:figure|figures|breakdown|comparison|baseline|split)|not (?:possible|established|shown|included)|missing|excluded)\b/i;

/** Everything in an answer the reader sees: prose, supporting text, cards, table cells, the card headline. */
export function userVisibleTextsOf(result: AskResult): string[] {
  return [
    result.answer,
    result.supportingData ?? "",
    ...(result.cards ?? []).map((c) => c.answer),
    ...(result.tableData ?? []).flatMap((r) => Object.values(r).map(String)),
    result.card?.headline ?? "",
  ];
}

/**
 * The [contract:unacknowledged] repair, in code (founder, 18-Nov-2026). The
 * answer marked a requested item not_available, and after the one revise pass
 * still never told the reader. Prod: "has my visitor count changed?" got an
 * answer that left the week-over-week visitors out with no word. The
 * validator already decided the answer is silent (its residual
 * [contract:unacknowledged] finding gates this); this only states the fact
 * the answer's own contract holds: the item and the model's reason, one line
 * each. It judges no wording. Returns the lines added (empty = nothing to do).
 */
export function stateUnacknowledgedUnavailable(result: AskResult, residualFindings: string[]): string[] {
  // Only when the last review pass itself found the silence: the validator is the judge, this is the repair.
  if (!residualFindings.some((f) => f.startsWith(CONTRACT_UNACKNOWLEDGED))) return [];
  const contract = result.contract;
  if (!contract?.items.length || typeof result.answer !== "string") return [];
  const byItem = new Map(contract.coverage.map((c) => [c.item.trim().toLowerCase(), c] as const));
  const lines: string[] = [];
  for (const item of contract.items) {
    const c = byItem.get(item.trim().toLowerCase());
    if (c?.status !== "not_available") continue;
    if (acknowledgesUnavailable(item, [...userVisibleTextsOf(result), ...lines])) continue;
    const reason = c.reason?.trim().replace(/\.?$/, ".");
    lines.push(`Not available: ${item.trim()}.${reason ? ` ${reason}` : ""}`);
  }
  if (lines.length) result.answer = `${result.answer.trimEnd()}\n\n${lines.join("\n")}`;
  return lines;
}

export function acknowledgesUnavailable(item: string, texts: string[]): boolean {
  const tokens = significantTokens(item);
  for (const text of texts) {
    if (!text) continue;
    for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/)) {
      if (!UNAVAILABLE_CUE.test(sentence)) continue;
      if (!tokens.length) return true;
      const lower = sentence.toLowerCase();
      if (tokens.some((t) => lower.includes(t))) return true;
    }
  }
  return false;
}

/** Evidence ids as both engines mint them: `[d0]`/`d0` (workflow) and `e3` (agent loop). */
const EVIDENCE_ID_RE = /\b([de]\d{1,3})\b/g;

/**
 * Guard 3 (15-Sep) — a change of measure the answer does not disclose.
 * gatheredDataBlock (metric-tool.ts) prints "  MEASURE NOTE: …" under a raw:
 * result whose dictionary counterpart for the same column aggregates it
 * differently (rawFallbackNote). On lat-wf-journeys the answer trended
 * AVG(page_load_ms) beside the dictionary's p75 and only said the weekly
 * figures were "ad-hoc averages" — never that the two are on different
 * scales. When the answer states figures from a noted result and no sentence
 * anywhere the user reads discloses the difference, that is a FINDING,
 * stamped like the contract's, so the one bounded revision adds the sentence.
 * An answer that never quotes the noted result owes nothing.
 */
const MEASURE_SCALE = "[measure:scale]";
/** The line gatheredDataBlock writes; the end-to-end test pins the two together. */
const MEASURE_NOTE_MARK = "MEASURE NOTE: ";
const SCALE_CUE =
  /\b(?:not on the same scale|(?:on )?(?:a )?different scales?|not (?:directly )?comparable|(?:is|are)n'?t (?:directly )?comparable|(?:is|are) not (?:directly )?comparable|not like[- ]for[- ]like|different (?:measures?|basis|bases|metrics?|aggregations?)|not the same (?:measure|scale|basis|metric)|not (?:the )?(?:p\d+|percentile|median)\b|differs? from the (?:p\d+|percentile|median|dictionary))/i;

export function checkMeasureNotes(evidenceText: string, userVisibleTexts: string[]): string[] {
  if (!evidenceText.includes(MEASURE_NOTE_MARK)) return [];
  type Entry = { label: string; note?: string; values: number[] };
  const entries: Entry[] = [];
  let cur: Entry | undefined;
  for (const line of evidenceText.split("\n")) {
    const tagged = /^\[d\d+\] (.*)$/.exec(line);
    if (tagged) {
      const head = tagged[1]!;
      const at = head.lastIndexOf(": ");
      const scalar = at >= 0 ? Number(head.slice(at + 2).split(" ")[0]) : NaN;
      cur = { label: (at >= 0 ? head.slice(0, at) : head.replace(/:$/, "")).trim(), values: Number.isFinite(scalar) ? [scalar] : [] };
      entries.push(cur);
      continue;
    }
    if (!cur) continue;
    const at = line.indexOf(MEASURE_NOTE_MARK);
    if (at >= 0 && !line.slice(0, at).trim()) {
      cur.note = line.slice(at + MEASURE_NOTE_MARK.length).trim();
      continue;
    }
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      for (const v of Object.values(JSON.parse(t) as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) cur.values.push(v);
    } catch {
      // not a row
    }
  }
  const texts = userVisibleTexts.filter(Boolean);
  if (texts.some((t) => SCALE_CUE.test(t))) return [];
  const cited = texts.flatMap(extractNumbers);
  const out: string[] = [];
  for (const e of entries) {
    if (!e.note) continue;
    const quoted = e.values.some((g) => cited.some((v) => Math.abs(v - g) <= Math.max(0.5, Math.abs(g) * 0.005) || (Math.abs(g) < 1 && Math.abs(v - g * 100) <= 0.06)));
    if (!quoted) continue;
    out.push(
      `${MEASURE_SCALE} the answer states figures from "${e.label.length > 120 ? `${e.label.slice(0, 119)}…` : e.label}" without saying it is a different measure: ${e.note}. ` +
        `Say so in plain words beside those figures, and never present them with the dictionary metric as one series, trend or like-for-like comparison`,
    );
  }
  return out;
}

/**
 * Check the answer's contract self-report. Three rules, two of them findings
 * and one advisory — see the block comment inside for why each landed where
 * it did. Returns only the findings; advisories are logged here.
 */
function checkContract(
  result: AskResult,
  narrowGrounded: number[],
  narrowText: string,
  userVisibleTexts: string[],
): string[] {
  const contract = result.contract;
  if (!contract?.items.length) return [];
  const findings: string[] = [];
  const byItem = new Map(contract.coverage.map((c) => [c.item.trim().toLowerCase(), c] as const));

  for (const item of contract.items) {
    const c = byItem.get(item.trim().toLowerCase());
    // RULE 1 — no coverage entry for a contract item: ADVISORY, logged only.
    // A missing self-report says nothing about whether the answer is wrong,
    // and the only thing a revision pass could add is the report itself —
    // ~1.5¢ and ~30 s to buy a line of telemetry. That is precisely the trade
    // the 10-Sep derived-arithmetic work took OUT of this gate; don't put it
    // back. The count still reaches the eval through this log line.
    if (!c) {
      logger.debug({ item }, "ask-validate: [contract:unreported] contract item has no coverage entry");
      continue;
    }
    if (c.status === "not_available") {
      // RULE 2 — an item the answer itself marked not_available, and then
      // never mentioned: a FINDING, and the one that earns its revision pass.
      // This is the exact honesty failure the contract exists for — the model
      // knew it could not establish something and left the reader to assume
      // it had. A revision can fix it with one sentence, from data already in
      // hand, so the pass is cheap and lands every time.
      if (!acknowledgesUnavailable(item, userVisibleTexts)) {
        findings.push(
          `${CONTRACT_UNACKNOWLEDGED} the answer marks contract item "${item}" as not_available` +
            `${c.reason ? ` (${c.reason})` : ""} but never says so to the reader — ` +
            `state plainly in "answer" what could not be established and why, rather than leaving it out`,
        );
      }
      continue;
    }
    // RULE 3 — an item claimed as covered whose cited evidence is not in the
    // gathered ledger: a FINDING. A false claim of provenance is the same
    // failure class as a figure that traces to nothing, which has always been
    // a finding here; a contract item is just a coarser unit of the same lie.
    // Scoped tightly so it can only fire on a real miss: an id is checked only
    // when one was cited, a figure only when no id was, and an entry citing
    // neither is advisory (below) rather than a finding.
    const ids = [...(c.evidence ?? "").matchAll(EVIDENCE_ID_RE)].map((m) => m[1]!);
    if (ids.length) {
      const absent = ids.filter((id) => !new RegExp(`\\[?${id}\\]?\\b`).test(narrowText));
      if (absent.length === ids.length) {
        findings.push(
          `${CONTRACT_EVIDENCE} contract item "${item}" is marked covered by evidence "${c.evidence}", ` +
            `but ${absent.length === 1 ? `${absent[0]} is` : `none of ${absent.join(", ")} are`} ` +
            `in this turn's gathered results — cite the result that actually computed it, or mark the item not_available`,
        );
      }
      continue;
    }
    // INTEGRATION: isGrounded took a flat 2% on feat/answer-contract; since the 14-Sep
    // display-precision change it needs an explicit tolerance. The evidence figure
    // gets the same half-a-displayed-unit tolerance every other figure gets.
    const figures = extractNumbers(c.evidence ?? "");
    if (figures.length && !figures.some((f) => isGrounded(f, narrowGrounded, displayTolerance(c.evidence ?? "", f)))) {
      findings.push(
        `${CONTRACT_EVIDENCE} contract item "${item}" is marked covered by "${c.evidence}", ` +
          `whose figures do not appear in this turn's gathered results — ` +
          `cite the result that actually computed it, or mark the item not_available`,
      );
      continue;
    }
    if (!c.evidence) {
      logger.debug({ item }, "ask-validate: [contract:unreported] contract item marked covered with no evidence cited");
    }
  }
  return findings;
}

/** Words that make a figure a claim ABOUT THE WHOLE, not about one row. */
const AVERAGE_CLAIM_RE =
  /\b(?:average|averages|averaging|avg|mean|typical|typically|overall|network[- ]wide|across (?:the |all )?(?:stores|skus|categories|branches|outlets)|per (?:bill|order|store|sku|customer|transaction|unit))\b/i;

/**
 * CHECK 3 — an average of averages stated as the overall figure.
 *
 * Fires only when all of these hold: the sentence claims an average/typical/
 * overall value; the figure equals the UNWEIGHTED mean of a per-entity ratio
 * column to its own displayed precision; that ratio column is provably
 * numerator ÷ denominator row by row (findRatioColumns); and the weighted
 * figure — Σnumerator ÷ Σdenominator, the one the user actually wants —
 * differs by more than the displayed precision. If the two agree, there is
 * nothing to say and nothing fires.
 */
export function checkAverageOfAverages(text: string, label: string, ratios: RatioColumn[]): string[] {
  if (!text || !ratios.length) return [];
  const findings: string[] = [];
  const re = /₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]+(?:\.\d+)?\s*%|(?<![\d.,₹])(?:\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?(?![\d%])/g;
  const seen = new Set<string>();
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (!AVERAGE_CLAIM_RE.test(sentence)) continue;
    for (const m of sentence.matchAll(re)) {
      const token = m[0];
      if (seen.has(token)) continue;
      const v = extractNumbers(token)[0];
      if (v === undefined) continue;
      const tol = displayTolerance(token, v);
      for (const r of ratios) {
        if (Math.abs(v - Math.abs(r.unweighted)) > tol) continue;
        if (Math.abs(v - Math.abs(r.weighted)) <= tol) continue;
        if (Math.abs(r.unweighted - r.weighted) <= displayTolerance(token, r.weighted)) continue;
        seen.add(token);
        const weighted = r.scale === 100 ? `${r.weighted.toFixed(1)}%` : fmtOperand(r.weighted);
        findings.push(
          `${label} states "${token}" as an average across the ${r.rows} rows, but that is the plain mean of the ` +
            `per-row "${r.ratioCol}" values, not the overall figure — weighted properly (total "${r.numCol}" ÷ ` +
            `total "${r.denCol}") it is ${weighted}. Use the weighted figure, or say explicitly that the number ` +
            `is the average OF the per-row values`,
        );
        break;
      }
    }
  }
  return findings;
}

/** One executed metric call, structurally — only the fields this file reads. */
export interface ValidatorFilter {
  column?: string;
  op?: string;
  value?: unknown;
}
export interface ValidatorCall {
  /** Which table/metric this call actually measured — see callShape's note
   *  on why both must be part of a call's "shape" for checkComparisonWindows. */
  table?: string;
  metric?: string;
  dimension?: string[];
  filters?: ValidatorFilter[];
  populationFilters?: ValidatorFilter[];
  rawSpec?: { filters?: ValidatorFilter[]; preAggregate?: { groupBy?: string[] } };
  /**
   * The request grammar the planner asked for (metric-tool.ts's
   * MetricDateRange) — NOT the resolved calendar dates. `lastNDays` /
   * `start`+`end` are what checkComparisonWindows below reads to compare two
   * windows' LENGTHS; `offsetDays`/`offsetPeriods` say whether a call is
   * shifted back from another (a baseline) or not (current) — see
   * shiftDaysOf below. `mtd` and `calendarMonths` windows are deliberately
   * variable-length by definition and are read only to be excluded.
   */
  dateRange?: {
    lastNDays?: number;
    offsetDays?: number;
    offsetPeriods?: number;
    start?: string;
    end?: string;
    mtd?: boolean;
    calendarMonths?: number;
  };
}

/** What this turn ran and what the user was already looking at. */
export interface ValidationContext {
  /** The metric calls actually executed this turn (MetricResult.call). */
  calls?: ValidatorCall[];
  /** CARD NUMBERS block of the card the ask is scoped to, when there is one. */
  cardNumbersText?: string;
  /**
   * The string values of this turn's executed rows and of the RCA
   * investigation's keys (dimension-values.ts executedDimensionValues). A
   * number inside one of them, where the answer repeats it ("the ₹300–₹699
   * price band" for price_band "300-699", "Bottle (710 ml)"), is part of a
   * name, not a figure (kn-02, 5-Oct-2026). The gathered rows' own string
   * cells count even without this.
   */
  dimensionValues?: string[];
}

/**
 * "  Jayanagar (store_id: s3; East, 1200 sqft, 4 staff)" — the STORES block
 * the prompt and the validator both receive (stores.ts). This is the only
 * entity ROSTER pure code has; categories and SKUs have none, so an
 * attribution to one of those can only be checked through the gathered
 * values below, never through a roster.
 */
export function parseStoreRoster(texts: string[]): Map<string, string> {
  const roster = new Map<string, string>();
  for (const text of texts) {
    for (const m of text.matchAll(/^\s*(.+?)\s*\(store_id:\s*([\w.-]+)\s*[;)]/gm)) {
      const name = m[1]!.trim();
      if (name && name.length < 40) roster.set(name.toLowerCase(), m[2]!.trim().toLowerCase());
    }
  }
  return roster;
}

/**
 * Which stores this turn's calls actually cover. Grouping by a store
 * dimension covers all of them; filtering covers the filtered ids/names
 * only — which is the point, since attributing a figure to Indiranagar on a
 * turn that only ever filtered to Koramangala is precisely the bleed this
 * check exists for. Any filter operator other than eq/in inverts or widens
 * the set in ways this code will not reason about, so it is read as "covers
 * everything" and the check stands down.
 */
function storeCoverage(calls: ValidatorCall[] | undefined): { all: boolean; ids: Set<string> } {
  const ids = new Set<string>();
  for (const c of calls ?? []) {
    for (const d of c.dimension ?? []) if (/store/i.test(d)) return { all: true, ids };
    for (const g of c.rawSpec?.preAggregate?.groupBy ?? []) if (/store/i.test(g)) return { all: true, ids };
    for (const f of [...(c.filters ?? []), ...(c.populationFilters ?? []), ...(c.rawSpec?.filters ?? [])]) {
      if (!/store/i.test(f.column ?? "")) continue;
      const op = (f.op ?? "eq").toLowerCase();
      if (op !== "eq" && op !== "in") return { all: true, ids };
      for (const v of Array.isArray(f.value) ? f.value : [f.value]) {
        if (typeof v === "string" || typeof v === "number") ids.add(String(v).trim().toLowerCase());
      }
    }
  }
  return { all: false, ids };
}

/**
 * CHECK 4 — a figure attributed to a named entity the turn never measured.
 *
 * The grounding checks ask whether the NUMBER exists; this asks whether the
 * ATTRIBUTION does. Their blind spot is the dangerous one: a real network
 * total, correctly copied, hung on a store name — the figure grounds
 * perfectly and is still a fabrication about that store.
 *
 * Fires only when every one of these holds:
 *   · the name is a real store from the store roster (the only roster pure
 *     code has — see parseStoreRoster);
 *   · the name appears nowhere in THIS turn's own executed evidence (the
 *     gathered block, the RCA investigation block) — an RCA whose extra
 *     calls are not in `calls` still names its stores there, and that is
 *     enough to stand down;
 *   · the name appears nowhere in the context card's numbers;
 *   · no executed call grouped by a store dimension or filtered to that
 *     store's id or name;
 *   · the grounding check has not already flagged the very same figure —
 *     one finding per defect, never two.
 */
export function checkEntityAttribution(
  text: string,
  label: string,
  opts: {
    roster: Map<string, string>;
    narrowText: string;
    cardText: string;
    coverage: { all: boolean; ids: Set<string> };
    alreadyFlagged: Set<string>;
    gatheredNames: Set<string>;
  },
): string[] {
  if (!text || opts.coverage.all || opts.roster.size === 0) return [];
  const findings: string[] = [];
  const said = new Set<string>();
  for (const m of text.matchAll(NAMED_ENTITY_VALUE_RE)) {
    const name = m[1]!.trim();
    const token = m[2]!.trim();
    const key = `${name}|${token}`;
    if (said.has(key)) continue;
    const id = opts.roster.get(name.toLowerCase());
    if (!id) continue;
    const v = extractNumbers(token)[0];
    if (v === undefined || !isMaterial(v, token.includes("%"))) continue;
    if (opts.alreadyFlagged.has(token)) continue;
    const lower = name.toLowerCase();
    if (opts.gatheredNames.has(lower)) continue;
    if (opts.narrowText.includes(lower) || opts.cardText.includes(lower)) continue;
    if (opts.coverage.ids.has(id) || opts.coverage.ids.has(lower)) continue;
    said.add(key);
    findings.push(
      `${label} attributes "${token}" to ${name}, but no metric call this turn grouped by or filtered on a ` +
        `store dimension for that store — the figure may be real but the per-store attribution is not computed. ` +
        `Run a store-dimensioned call, or drop the per-store breakdown and state only what was measured`,
    );
  }
  return findings;
}

/**
 * The LENGTH of a call's window, in days — enough to say "two of this turn's
 * calls answer the same question over different-length windows" without
 * needing the resolved calendar dates (which this file never sees — see the
 * interface doc on ValidatorCall.dateRange). `mtd` and `calendarMonths` are
 * deliberately variable-length windows (the current partial month, N whole
 * months) and are excluded rather than measured. Mirrors metric-tool.ts's
 * private windowShapeSignature/shiftDaysOf in spirit, not in code — this file
 * has no import of metric-tool.ts and reads only what ValidatorCall declares.
 */
function windowLengthDays(dr: ValidatorCall["dateRange"]): number | null {
  if (!dr || dr.mtd || dr.calendarMonths) return null;
  if (typeof dr.lastNDays === "number" && dr.lastNDays > 0) return dr.lastNDays;
  if (dr.start && dr.end) {
    const s = Date.parse(dr.start);
    const e = Date.parse(dr.end);
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) return Math.round((e - s) / 86_400_000) + 1;
  }
  return null;
}

/**
 * Everything about a call EXCEPT its date window, as a stable string — two
 * calls with the same shape are the same question asked over two different
 * periods (the offset/baseline pairing pattern the planner uses constantly:
 * {lastNDays:7} and {lastNDays:7, offsetDays:7}). Deliberately mirrors
 * metric-tool.ts's callShapeSignature at the coarser grain ValidatorCall
 * actually carries — INCLUDING table and metric (16-Sep fix): the first cut
 * of this check omitted them and, on this file's own replay set, matched a
 * `days_of_cover` call (1-day window) against an unrelated `in_stock_rate`
 * call (7-day window) that happened to share the same store_id dimension and
 * no filters — two different questions, not one shifted back. Two calls are
 * "the same question" only when table, metric AND every filter agree.
 */
function callShape(c: ValidatorCall): string {
  const filterKey = (f: ValidatorFilter) => `${f.column ?? ""}:${f.op ?? "eq"}:${JSON.stringify(f.value ?? null)}`;
  return JSON.stringify({
    table: c.table ?? null,
    metric: c.metric ?? null,
    dimension: [...(c.dimension ?? [])].sort(),
    filters: (c.filters ?? []).map(filterKey).sort(),
    populationFilters: (c.populationFilters ?? []).map(filterKey).sort(),
    rawFilters: (c.rawSpec?.filters ?? []).map(filterKey).sort(),
    groupBy: [...(c.rawSpec?.preAggregate?.groupBy ?? [])].sort(),
  });
}

/**
 * How far back a call's window is shifted, in days — 0 for the CURRENT
 * window, >0 for something offset from it (a baseline). Mirrors
 * metric-tool.ts's private shiftDaysOf exactly (offsetPeriods whole windows
 * plus offsetDays).
 */
function shiftDaysOf(dr: ValidatorCall["dateRange"]): number {
  return (dr?.offsetPeriods ?? 0) * (dr?.lastNDays ?? 0) + (dr?.offsetDays ?? 0);
}

/** A stated change, "vs" or named period-on-period cue — the only shape CHECK 7 looks at. */
const COMPARISON_CUE_RE =
  /\bvs\.?\b|\bversus\b|compared?\s+to|\bchange\b|\bgrowth\b|grew|declin\w*|dropp?ed|\bdrop\b|surge[ds]?|jump(?:ed)?|\bswing\b|week[- ]on[- ]week|month[- ]on[- ]month|\bwow\b|\bmom\b|year[- ]on[- ]year|\byoy\b|up from|down from/i;

/**
 * CHECK 7 — a period-over-period comparison the answer reads as like-for-like
 * between two of this turn's own calls whose windows are different LENGTHS.
 * Two calls that are otherwise the identical question (same table, metric,
 * dimension, filters, group-by) but one asks for 7 days and the other 14 are
 * not a valid baseline pair — whatever change or "vs" figure the answer
 * states between them compares two different amounts of trading, not the
 * same window shifted back. This is the shape a correct baseline pair
 * ({lastNDays:7} vs {lastNDays:7, offsetDays:7}) never produces —
 * attachOffsetComparisons (metric-tool.ts) only pairs calls whose windows are
 * the SAME length, so a mismatched pair reaching the answer is always either
 * a planning mistake or a deliberate two-different-periods table the answer
 * must not present as one comparison.
 *
 * CURRENT-VS-BASELINE, not "any two same-shape calls" (16-Sep fix, two
 * rounds): the first cut fired whenever a shape group held two different
 * lengths at all, which caught a second false positive on this file's own
 * replay set — an RCA turn ran a same-day baseline pair (correct: two 1-day
 * calls, shift 0 and shift 7) AND, separately, an unrelated 7-day scan of the
 * same table/metric/filters with NO offset. Requiring "some shift-0 call and
 * some shift>0 call in the group" was still not enough: that extra 7-day scan
 * IS shift 0, so it satisfied the requirement and got compared against the
 * unrelated baseline's length anyway (1 vs 7) even though the REAL pair —
 * the two 1-day calls — matched perfectly. What actually distinguishes a real
 * baseline defect from noise is a CLEAN partition: every CURRENT call in the
 * group agrees on one length, every BASELINE call agrees on one (possibly
 * different) length. A group with more than one current length, or more than
 * one baseline length, has more than one relationship tangled together and
 * this code cannot say which call pairs with which — so it stands down
 * rather than guess. This is exactly the discipline attachOffsetComparisons
 * itself applies before computing a change (metric-tool.ts: same windowShape
 * required, and it picks the nearest earlier twin, never an ambiguous one).
 *
 * WHAT THIS CANNOT SEE, reported rather than guessed at: whether the CURRENT
 * window's last day has actually SETTLED. `settlingDays`
 * (data/v3/manifest.json) never reaches the API server — grepped
 * metric-tool.ts, gatheredDataBlock and every field ValidationContext
 * carries; it is nowhere in this process. Only the window-LENGTH mismatch is
 * checked here; a same-length comparison that quietly includes an unsettled
 * day is invisible to this code and to the validator as a whole.
 *
 * Gated on a comparison CUE in what the user reads (COMPARISON_CUE_RE) so a
 * turn that legitimately runs two different-length, uncompared windows for
 * two separate facts ("last 7 days" for one stat, "MTD" for another) does not
 * fire just because the calls exist side by side.
 */
export function checkComparisonWindows(calls: ValidatorCall[] | undefined, userVisibleTexts: string[]): string[] {
  if (!calls || calls.length < 2) return [];
  const text = userVisibleTexts.filter(Boolean).join("\n");
  if (!COMPARISON_CUE_RE.test(text)) return [];
  const byShape = new Map<string, { len: number; shift: number }[]>();
  for (const c of calls) {
    const len = windowLengthDays(c.dateRange);
    if (len === null) continue;
    const shape = callShape(c);
    const g = byShape.get(shape) ?? [];
    g.push({ len, shift: shiftDaysOf(c.dateRange) });
    byShape.set(shape, g);
  }
  for (const group of byShape.values()) {
    const currentLens = new Set(group.filter((g) => g.shift === 0).map((g) => g.len));
    const baselineLens = new Set(group.filter((g) => g.shift > 0).map((g) => g.len));
    // Exactly one current length and exactly one baseline length — a clean,
    // unambiguous before/after pair. Anything messier (no baseline at all,
    // or more than one distinct length on either side) is left alone.
    if (currentLens.size !== 1 || baselineLens.size !== 1) continue;
    const [curLen] = currentLens;
    const [baseLen] = baselineLens;
    if (curLen === baseLen) continue;
    return [
      `this turn ran the same metric over windows of different lengths (${[curLen, baseLen].sort((a, b) => a! - b!).join(" vs ")} days) ` +
        `and the answer reads as a period-over-period comparison — a change or "vs" figure between unequal windows is not ` +
        `like-for-like. Compare equal-length windows, or say plainly that the periods being compared differ in length`,
    ];
  }
  return [];
}

/** Cue words that show the answer already accounted for a large swing — an
 *  event, a data gap, a small base — so CHECK 8 below owes it nothing more. */
const SWING_CAVEAT_RE =
  /\b(?:one[- ]off|anomal\w*|unusual|outlier|festival|holiday|promo\w*|discount event|launch(?:ed)?|closure|closed|reopen\w*|data (?:gap|issue|quality)|missing data|low base|small base|partial (?:day|week|month)|not (?:yet )?settled|still settling|base effect|driven by|due to|because|attributable to)\b/i;

/**
 * A cue that the NEARBY percentage is itself a period-over-period CHANGE, not
 * a rate/share/target that merely sits in the same sentence as one. Narrower
 * than COMPARISON_CUE_RE (checks 7's own cue, reused nowhere here — see
 * SWING_PROXIMITY_CHARS below for why a shared, looser cue was not enough):
 * no bare "change"/"drop"/"swing" nouns, which matched non-temporal prose on
 * this file's own replay set ("drop performance" — a product-drop feature
 * name; "confirming no infrastructure outages caused the drop" — the % nearby
 * was a stable uptime figure, nowhere close to the actual noun). Verb/adverb
 * forms only: something has to have visibly RISEN or FALLEN.
 */
const SWING_CUE_RE =
  /\bvs\.?\b|\bversus\b|compared?\s+to|\bgrew\b|\bgrowth\b|declin\w*|dropp?ed|surge[ds]?|jump(?:ed)?|spik(?:e[ds]?|ing)|plunge[ds]?|week[- ]on[- ]week|month[- ]on[- ]month|\bwow\b|\bmom\b|year[- ]on[- ]year|\byoy\b|up from|down from/i;

/**
 * How close a stated percentage must sit to a SWING_CUE_RE match to count as
 * describing THAT figure, in characters. A whole-SENTENCE test (the first
 * cut) is too generous: "Site uptime remained stable at 99.86% … confirming
 * no infrastructure outages caused the drop." shares one sentence with
 * "drop" and "99.86%" without either being about the other — caught on this
 * file's own replay set (16-Sep) and the reason this check moved from
 * sentence-level to a local window around each percentage.
 */
const SWING_PROXIMITY_CHARS = 40;

/**
 * CHECK 8 (ADVISORY ONLY — see runConsistencyChecks) — a stated
 * period-over-period change of more than 50% with no caveat anywhere in the
 * same sentence. Deliberately never returned as a `findings`-array entry and
 * never logged as anything but informational: a swing this large is very
 * often simply correct (a launch day, a festival weekend, a store that
 * opened mid-week), the "fix" a revision pass could make is one sentence of
 * context the model may not actually have, and spending a Gemini repair pass
 * chasing a figure that is probably right is exactly the trade the 10-Sep
 * derived-arithmetic note (top of this file) already ruled out once. This
 * exists purely so the eval ledger can count how often it would have fired —
 * see checkLargeSwings' caller.
 *
 * A residual imprecision, accepted rather than chased further because a miss
 * here costs nothing but a log line (never a revision pass): "vs"/"compared
 * to" also matches a same-moment CROSS-SEGMENT comparison ("53.3% mobile vs
 * 53.2% desktop") that is not a period-over-period change at all. Telling
 * "two segments at one time" from "one segment across two times" needs more
 * than a proximity window; SWING_PROXIMITY_CHARS fixes the clearer unrelated-
 * number miss above without chasing this harder, lower-stakes one too.
 */
export function checkLargeSwings(text: string, label: string): string[] {
  if (!text) return [];
  const findings: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (SWING_CAVEAT_RE.test(sentence)) continue;
    for (const m of sentence.matchAll(/([\d,]+(?:\.\d+)?)\s*%/g)) {
      const v = parseFloat(m[1]!.replace(/,/g, ""));
      if (v <= 50) continue;
      const at = m.index ?? 0;
      const window = sentence.slice(Math.max(0, at - SWING_PROXIMITY_CHARS), at + m[0].length + SWING_PROXIMITY_CHARS);
      if (!SWING_CUE_RE.test(window)) continue;
      findings.push(
        `${label}: "${m[0]}" is a swing of over 50% with no caveat in the same sentence ("${sentence.trim()}") — ` +
          `worth one line on why (an event, a data gap, a low base), even though the figure itself may be correct`,
      );
    }
  }
  return findings;
}

export function validateAnswer(
  result: AskResult,
  groundingTexts: string[],
  narrowGroundingTexts?: string[],
  /** Declared business rules (semantic-layer baselineRule/formula texts —
   * "frozen-capital target ≤8%"). Ground DIRECT citation of a declared
   * threshold, any turn — but are deliberately NOT fed to isDerivedPercent:
   * a dozen static threshold numbers as derivation inputs would let almost
   * any percentage pass as "derivable" (confirmed writing the test: 37.4%
   * grounded via (110−80)/80 from unrelated rule constants). */
  declaredRuleTexts?: string[],
  /** What this turn ran (executed metric calls) and what card the ask was
   * scoped to — read ONLY by the C6 internal-consistency checks below, which
   * stand down entirely when it is omitted. */
  context?: ValidationContext,
): string[] {
  const findings: string[] = [];
  // Summary rows and average columns ground against the table's own
  // code-computed sums/means (tableColumnAggregates) — in both pools,
  // because they derive from this turn's rows. Per-unit quotients may also
  // use the table's own cell values (units, bills) as denominators.
  const tableAgg = tableColumnAggregates(result.tableData);
  // A figure the prose repeats FROM THE TABLE is grounded by the table — each
  // cell is checked on its own below (a fabricated cell earns its own
  // finding), so the prose may quote a derived unit price the table carries
  // (contract test, 3-Sep: "₹1,602" in the answer was flagged while sitting
  // in the validated Unit Price column).
  // Every numeric field of this turn's gathered rows grounds a figure that
  // repeats it (3-Oct-2026, Ask v2 / workstream A's J9): extractNumbers skips
  // a short decimal like 171.42 as prose noise, so a registry metric's own
  // `difference_inr` row cell was flagged untraceable and the shipped answer
  // dropped the uplift. A cell is an executed value, exactly as traceable as
  // a scalar result line.
  const structure = parseGatheredStructure(narrowGroundingTexts ?? groundingTexts);
  const rowCells = structure.rows.flatMap((r) => Object.values(r.nums)).filter((n) => Number.isFinite(n));
  const grounded = [...groundingTexts.flatMap(extractNumbers), ...tableAgg, ...rowCells];
  // Prose-only pool: a cell must never ground itself, so table cells join
  // the pool for answer/supportingData checks, not for the table loop.
  const proseExtra = tableCellNumbers(result.tableData);
  // Brand mode: small single-number results join the pools (resultScalars).
  const smallResults = getBrand() ? resultScalars(narrowGroundingTexts ?? groundingTexts) : [];
  if (smallResults.length) grounded.push(...smallResults);
  const narrowGrounded = [
    ...(narrowGroundingTexts ? narrowGroundingTexts.flatMap(extractNumbers) : grounded),
    ...(narrowGroundingTexts ? smallResults : []),
    ...tableAgg,
    ...rowCells,
  ];
  // Gathered scalars a derived cell may combine with its own row: this
  // turn's executed numbers (totals, baselines) — not the broad snapshot.
  const scalars = narrowGroundingTexts ? [...narrowGroundingTexts.flatMap(extractNumbers), ...smallResults] : [];
  const declaredNums = declaredRuleTexts ? declaredRuleTexts.flatMap(extractNumbers) : [];
  // Structure for the bounded derived-arithmetic search: THIS turn's executed
  // results only, same pool and same reasoning as isDerivedPercent — deriving
  // from broad standing context would let a real-but-misapplied figure ground
  // itself. Parsed once per validation, not per figure (above, before the pools).

  const figureRe = /₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]+(?:\.\d+)?\s*%|(?<![\d.,₹])(?:\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?(?![\d%])/g;
  // Figures the answer shows that the gate can trace — the only operands a
  // percentage stated BETWEEN two of the answer's own figures may use
  // (percentBetweenShown).
  const tracedPool = [...grounded, ...narrowGrounded];
  const shownTraced = (token: string, n: number): Shown | null =>
    isGrounded(n, tracedPool, displayTolerance(token, n)) ? { v: n, slack: shownSlack(token) } : null;
  /** Traced non-percent figures in the sentence of `text` that holds offset `at`. */
  const sentenceOperands = (text: string, at: number): Shown[] => {
    let pos = 0;
    for (const s of text.split(/(?<=[.!?])\s+/)) {
      const start = text.indexOf(s, pos);
      pos = start + s.length;
      if (at < start || at >= pos) continue;
      const out: Shown[] = [];
      for (const m of s.matchAll(figureRe)) {
        if (m[0].includes("%")) continue;
        const n = extractNumbers(m[0])[0];
        const shown = n === undefined ? null : shownTraced(m[0], n);
        if (shown) out.push(shown);
      }
      return out;
    }
    return [];
  };

  // Dimension values, from the executed rows and the investigation: a number
  // inside one the answer repeats is part of a label, not an amount (kn-02:
  // price_band "300-699" written "₹300–₹699" was flagged as "₹699").
  const labelValues = [...(context?.dimensionValues ?? []), ...[...structure.groupValues.values()].flatMap((s) => [...s])];

  const checkText = (label: string, text: string, rowNums: number[] | null = null, adjacent: [Shown, Shown][] = []) => {
    const re = figureRe;
    const entityAttributed = new Set([...text.matchAll(ENTITY_VALUE_RE)].map((m) => m[1]!.trim()));
    const labelSpans = dimensionValueSpans(text, labelValues);
    for (const m of text.matchAll(re)) {
      const token = m[0];
      if (figureInsideLabel(labelSpans, token, m.index ?? 0)) continue;
      const vals = extractNumbers(token);
      if (!vals.length) continue;
      const v = vals[0]!;
      const isPercent = token.includes("%");
      if (!isMaterial(v, isPercent)) continue;
      // A percentage is almost always a DERIVED comparison (vs baseline, vs
      // target, share of total), and a value attributed to a named entity is
      // a per-entity claim — both need to trace to something this turn
      // actually computed, not just appear somewhere in standing context.
      // A bare, entity-free total stays lenient: legitimate context-reuse
      // (quoting a real figure from dataSnapshot, e.g. the always-on
      // inventory-overview section — see v4InventorySection) is normal and
      // not what this guards against. Confirmed 2026-08-28: an earlier
      // attempt to make supportingData strict-by-default was WRONG — a real,
      // correctly-labeled figure from a different-but-legitimate computation
      // (e.g. "₹6.0L freeable via transfer") is accurate bonus context, not
      // a fabrication, and source-path ≠ correctness. Don't reintroduce that.
      const needsProvenance = isPercent || entityAttributed.has(token.trim());
      const inProse = rowNums === null;
      const pool = needsProvenance
        ? [...narrowGrounded, ...declaredNums, ...(inProse ? proseExtra : [])]
        : [...grounded, ...declaredNums, ...(inProse ? proseExtra : [])];
      // One tolerance for every test below: half a unit of the precision the
      // figure was DISPLAYED at (14-Sep; the flat 2% / 5% before this let
      // wrong figures through — see isGrounded / isDerivedPercent).
      const tol = displayTolerance(token, v);
      if (
        isGrounded(v, pool, tol) ||
        (isPercent && isDerivedPercent(v, narrowGrounded, tol)) ||
        (rowNums !== null && reconcilesRowLocal(v, rowNums.filter((n) => n !== v), scalars, tableAgg, tol))
      ) {
        continue;
      }
      // A percentage BETWEEN two figures the answer itself shows, both traced:
      // the week-on-week change between a table's adjacent rows (threeway
      // week-02), or "from ₹1,423 to ₹1,371 (−3.6%)" within one sentence.
      if (isPercent) {
        const pairs: [Shown, Shown][] = [...adjacent];
        if (inProse) {
          const ops = sentenceOperands(text, m.index ?? 0);
          for (const a of ops) for (const b of ops) if (a !== b) pairs.push([a, b]);
        }
        if (pairs.some(([a, b]) => percentBetweenShown(v, tol, a, b, inProse))) continue;
      }
      // Last chance before a finding: is the figure correct arithmetic over
      // the gathered numbers (bounded expression search, same tolerance)?
      // The debug line is the meter for how often it fires.
      const derived = deriveFigure(v, tol, isPercent, structure);
      if (derived) {
        logger.debug({ label, token, derived }, `ask-validate: derived: ${derived}`);
        continue;
      }
      findings.push(
        `${label} states "${token}" which does not trace to any gathered metric result or snapshot figure — ` +
          `replace it with a real gathered number, or say the figure isn't available (never estimate silently)`,
      );
    }
  };

  checkText("answer", result.answer);
  if (result.supportingData) checkText("supportingData", result.supportingData);
  const table = result.tableData ?? [];
  const shownCell = (cell: unknown): Shown | null => {
    const n = cellNumber(cell);
    return n === null ? null : shownTraced(String(cell), n);
  };
  for (const [i, row] of table.entries()) {
    // Every cell may be derived from its own row (+ gathered scalars, column
    // aggregates) — no column-name whitelist, the arithmetic is the test.
    const rowNums = Object.values(row).map(cellNumber).filter((n): n is number => n !== null);
    for (const [k, cell] of Object.entries(row)) {
      // A percent cell may also be the change along another column from the
      // row above or below it (ascending or descending periods) — the
      // week-on-week % beside the weekly figures.
      const adjacent: [Shown, Shown][] = [];
      if (String(cell).includes("%")) {
        for (const c of Object.keys(row)) {
          const cur = c === k ? null : shownCell(row[c]);
          if (!cur) continue;
          for (const j of [i - 1, i + 1]) {
            const other = table[j] ? shownCell(table[j]![c]) : null;
            if (other) adjacent.push([cur, other]);
          }
        }
      }
      checkText(`tableData row ${i + 1} "${k}"`, String(cell), rowNums, adjacent);
    }
  }
  for (const p of result.chartData ?? []) {
    checkText(`chartData "${p.label}"`, String(p.value));
    // Every extra series entry is exactly as traceable as the primary value —
    // a chartSeries baseline/comparison column is never exempt from grounding.
    if (p.values) for (const [si, v] of p.values.entries()) checkText(`chartData "${p.label}" series ${si + 1}`, String(v));
  }

  // Multi-card sets get the SAME scan, field by field — a card is a
  // mini-answer, and a mini-answer's figures are exactly as strippable as
  // the flat answer's (labels here must stay parseable by
  // stripResidualFabrications' card branch).
  for (const [ci, card] of (result.cards ?? []).entries()) {
    const cl = `card ${ci + 1}`;
    checkText(`${cl} answer`, card.answer);
    for (const s of card.stats ?? []) checkText(`${cl} stat "${s.label}"`, s.value);
    for (const [i, row] of (card.tableData ?? []).entries()) {
      for (const [k, cell] of Object.entries(row)) checkText(`${cl} tableData row ${i + 1} "${k}"`, String(cell));
    }
    for (const p of card.chartData ?? []) {
      checkText(`${cl} chartData "${p.label}"`, String(p.value));
      if (p.values) for (const [si, v] of p.values.entries()) checkText(`${cl} chartData "${p.label}" series ${si + 1}`, String(v));
    }
  }

  // Format contract — app-consumability.
  if (result.tableData && result.tableData.length > 1) {
    // Canonical key set = the most common one, so the finding blames the odd
    // rows out (row 1 itself may be the malformed one).
    const sig = (r: Record<string, unknown>) => JSON.stringify(Object.keys(r).sort());
    const counts = new Map<string, number>();
    for (const r of result.tableData) counts.set(sig(r), (counts.get(sig(r)) ?? 0) + 1);
    const canonical = [...counts.entries()].sort((a, z) => z[1] - a[1])[0]![0];
    const canonicalKeys = new Set<string>(JSON.parse(canonical));
    for (const [i, r] of result.tableData.entries()) {
      if (sig(r) === canonical) continue;
      const rowKeys = Object.keys(r);
      const stray = rowKeys.filter((k) => !canonicalKeys.has(k));
      const missing = [...canonicalKeys].filter((k) => !rowKeys.includes(k));
      findings.push(
        `tableData row ${i + 1} has column keys [${rowKeys.join(", ")}] but the other rows use [${[...canonicalKeys].join(", ")}]` +
          (stray.length && missing.length
            ? ` — rename key "${stray[0]}" to "${missing[0]}" (keys are column names; the VALUE goes in the cell)`
            : " — every row must have the identical key set"),
      );
    }
  }
  for (const [ci, card] of (result.cards ?? []).entries()) {
    if (card.tableData && card.tableData.length > 1) {
      const keys = JSON.stringify(Object.keys(card.tableData[0]!).sort());
      if (card.tableData.some((r) => JSON.stringify(Object.keys(r).sort()) !== keys)) {
        findings.push(
          `card ${ci + 1} tableData rows do not all share the same columns — every row must have the identical key set`,
        );
      }
    }
  }
  if (
    result.chartData?.some(
      (p) =>
        typeof p.value !== "number" ||
        !Number.isFinite(p.value) ||
        p.values?.some((v) => typeof v !== "number" || !Number.isFinite(v)),
    )
  ) {
    findings.push("chartData contains non-finite values — every point must be {label, value:finite number}");
  }

  // The answer contract's self-report (15-Sep). Runs LAST so it can never
  // displace a figure finding under the cap below, and is inert — not one
  // extra line of work — for any answer whose plan carried no contract.
  if (result.contract?.items.length) {
    const narrowText = (narrowGroundingTexts ?? groundingTexts).join("\n");
    const userVisibleTexts = userVisibleTextsOf(result);
    findings.push(...checkContract(result, narrowGrounded, narrowText, userVisibleTexts));
  }
  // Guard 3 (15-Sep): a raw fallback on a different scale from its dictionary
  // metric must say so wherever the answer states its figures. Inert unless
  // the evidence block carries a MEASURE NOTE.
  const evidenceText = (narrowGroundingTexts ?? groundingTexts).join("\n");
  if (evidenceText.includes(MEASURE_NOTE_MARK)) {
    findings.push(
      ...checkMeasureNotes(evidenceText, [
        result.answer,
        result.supportingData ?? "",
        ...(result.cards ?? []).map((c) => c.answer),
        ...(result.tableData ?? []).flatMap((r) => Object.values(r).map(String)),
        result.card?.headline ?? "",
      ]),
    );
  }
  // ── Internal consistency (C6) — ONE call site, after everything above, so
  // a grounding or format finding always outranks a consistency one under
  // the cap, and so the "already flagged" test below sees the full set.
  findings.push(...runConsistencyChecks(result, findings, narrowGroundingTexts ?? groundingTexts, groundingTexts, structure, context));

  // Findings cap: a badly broken answer would otherwise produce dozens of
  // near-duplicate findings and drown the revision prompt.
  return findings.slice(0, 8);
}

/**
 * The C6 internal-consistency checks, run over every surface an answer has —
 * the original four (15-Sep) plus the red-flags extension (16-Sep, checks
 * 5-8). Split out so the checks stay one block with one call site — and so
 * each one can be unit tested on its own without building a whole AskResult.
 */
function runConsistencyChecks(
  result: AskResult,
  existing: string[],
  narrowTexts: string[],
  broadTexts: string[],
  structure: GatheredStructure,
  context?: ValidationContext,
): string[] {
  const out: string[] = [];
  const groupCounts = [...structure.groupValues.values()].map((s) => s.size);

  // 1 + 2 — table self-consistency, on the flat table and on every card's.
  out.push(...checkTotalRow(result.tableData, "tableData", groupCounts));
  out.push(...checkShareColumn(result.tableData, "tableData", groupCounts));
  for (const [ci, card] of (result.cards ?? []).entries()) {
    out.push(...checkTotalRow(card.tableData, `card ${ci + 1} tableData`, groupCounts));
    out.push(...checkShareColumn(card.tableData, `card ${ci + 1} tableData`, groupCounts));
  }

  // 3 — average of averages. The per-entity ratio columns may live in the
  // gathered rows OR in the table the answer is showing; both are row sets
  // whose numerator and denominator sums are right there.
  const ratios = [
    ...findRatioColumns(structure.rows.map((r) => r.nums)),
    ...findRatioColumns(numericRows(result.tableData)),
    ...(result.cards ?? []).flatMap((c) => findRatioColumns(numericRows(c.tableData))),
  ];
  if (ratios.length) {
    out.push(...checkAverageOfAverages(result.answer, "answer", ratios));
    if (result.supportingData) out.push(...checkAverageOfAverages(result.supportingData, "supportingData", ratios));
    for (const [ci, card] of (result.cards ?? []).entries()) {
      out.push(...checkAverageOfAverages(card.answer, `card ${ci + 1} answer`, ratios));
    }
  }

  // 4 — per-entity attribution the plan never computed.
  if (context?.calls?.length) {
    const roster = parseStoreRoster(broadTexts);
    const gatheredNames = new Set<string>();
    for (const vals of structure.groupValues.values()) for (const v of vals) gatheredNames.add(v.toLowerCase());
    const opts = {
      roster,
      narrowText: narrowTexts.join("\n").toLowerCase(),
      cardText: (context.cardNumbersText ?? "").toLowerCase(),
      coverage: storeCoverage(context.calls),
      // One finding per defect: a figure the grounding check already called
      // out is not re-reported here under a second heading.
      alreadyFlagged: new Set(
        existing.map((f) => /states "(.+?)"/.exec(f)?.[1]).filter((t): t is string => t !== undefined),
      ),
      gatheredNames,
    };
    out.push(...checkEntityAttribution(result.answer, "answer", opts));
    if (result.supportingData) out.push(...checkEntityAttribution(result.supportingData, "supportingData", opts));
    for (const [ci, card] of (result.cards ?? []).entries()) {
      out.push(...checkEntityAttribution(card.answer, `card ${ci + 1} answer`, opts));
    }
  }

  // 5 + 6 — flat breakdowns and degenerate (0%/100%-only) rate columns, on
  // the flat table and on every card's, same shape as 1 + 2 above.
  out.push(...checkFlatBreakdown(result.tableData, "tableData"));
  out.push(...checkDegenerateRates(result.tableData, "tableData"));
  for (const [ci, card] of (result.cards ?? []).entries()) {
    out.push(...checkFlatBreakdown(card.tableData, `card ${ci + 1} tableData`));
    out.push(...checkDegenerateRates(card.tableData, `card ${ci + 1} tableData`));
  }

  // 7 — a comparison between two of this turn's own calls whose windows are
  // different lengths. Same user-visible surface checkContract/checkMeasureNotes
  // read (answer, supportingData, every card's answer, every table cell, the
  // card headline) — a mismatched-window comparison can be stated anywhere
  // the answer states a number.
  if (context?.calls?.length) {
    const userVisibleTexts = [
      result.answer,
      result.supportingData ?? "",
      ...(result.cards ?? []).map((c) => c.answer),
      ...(result.tableData ?? []).flatMap((r) => Object.values(r).map(String)),
      result.card?.headline ?? "",
    ];
    out.push(...checkComparisonWindows(context.calls, userVisibleTexts));
  }

  // 8 — large unexplained swing: ADVISORY ONLY, per checkLargeSwings' own
  // doc. Never pushed into `out` — logged for the eval ledger and nothing
  // else, so it can never cost a revision pass or a stripped figure.
  for (const [text, lbl] of [
    [result.answer, "answer"],
    [result.supportingData ?? "", "supportingData"],
    ...(result.cards ?? []).map((c, ci) => [c.answer, `card ${ci + 1} answer`] as const),
  ] as const) {
    for (const s of checkLargeSwings(text, lbl)) {
      logger.info({ finding: s }, "ask-validate: [advisory:swing] large unexplained swing (not a gate finding)");
    }
  }

  return out;
}

/** Root-cause-flavored questions get the deep-dive path (second, targeted metric pass). */
export function isCausalQuestion(question: string): boolean {
  return /\bwhy\b|driv(?:ing|es|en)|\bcause|behind th|underperform|lagg(?:ing|ed)|gap between|what(?:'s| is) (?:driving|behind)|contribut(?:e|ed|ion|ing)|impact of|how much did/i.test(
    question,
  );
}

/**
 * A period/entity comparison ("last weekend vs the one before", "compare X
 * and Y") is neither a plain lookup nor necessarily a "why" question — plan.intent
 * often lands on "question", so it gets neither an RCA investigation nor (pre
 * this check) a design-review pass, even though it's exactly the shape prone
 * to a derived-but-unbacked figure (see isCausalQuestion's sibling check,
 * validateAnswer's percentage grounding, and the 2026-08-27
 * rca-date-ambiguous case this was added for). Used to widen the design-review
 * trigger, not the deep-dive path — a comparison doesn't need extra metric
 * calls the way a root-cause question does, it needs a second read of whether
 * the comparison it already made is actually backed.
 */
export function isComparisonQuestion(question: string): boolean {
  return /compared? to|\bvs\.?\b|\bversus\b|\bcompare\b|\bdiffer(?:s|ence)?\b|(?:the one|the week|the month|the period) before|previous (?:week|weekend|month|period)/i.test(
    question,
  );
}
