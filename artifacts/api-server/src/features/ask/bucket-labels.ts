/**
 * Breakdown bucket labels come from the bucket edges (founder, 5-Oct-2026,
 * Munim Ask batch-4 j14 on PilotStore, data to 1 Oct 2026).
 *
 * "How many of my regulars haven't ordered in the last month?" — the composer
 * bucketed the lapsed regulars with `if days_since_last_order <= 60 then
 * "31–60 days" else "181+ days"` (the step already kept only > 30 days), so
 * the 9 customers at 61–180 days and the 3 over 180 were reported as "12
 * customers over 180 days". The label a model types is a claim about the
 * range; the edges are the range.
 *
 * Before a custom formula is sent (derived-query.ts normalizeDerivedQuery), a
 * compute whose expression is a chain of numeric conditions on one column with
 * a literal text label per branch ({"value": "31–60 days"}) has each label
 * rewritten from the interval its branch really covers: its own condition, the
 * earlier branches it is not, and the step's own `where` limits on that column
 * ("31–60 days", "61+ days"). The unit the model wrote after the number
 * ("days") and any sign before it ("₹") are kept. A label with no number in it
 * (a name, "inactive") is a category, not a range, and is left alone; so is
 * any chain this cannot read as intervals. Pure; no LLM.
 */
import type { DerivedStep } from "./derived-query.js";

interface Interval {
  lo: number | null;
  loInc: boolean;
  hi: number | null;
  hiInc: boolean;
}

const ALL: Interval = { lo: null, loInc: false, hi: null, hiInc: false };

interface Cond {
  column: string;
  op: string;
  value: unknown;
}

/** One condition as an interval on its column; null when it is not a numeric comparison. */
function condInterval(c: Cond): Interval | null {
  const v = c.value;
  if (c.op === "between" && Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "number")) return { lo: v[0] as number, loInc: true, hi: v[1] as number, hiInc: true };
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  switch (c.op) {
    case "lt":
      return { ...ALL, hi: v, hiInc: false };
    case "lte":
      return { ...ALL, hi: v, hiInc: true };
    case "gt":
      return { ...ALL, lo: v, loInc: false };
    case "gte":
      return { ...ALL, lo: v, loInc: true };
    case "eq":
      return { lo: v, loInc: true, hi: v, hiInc: true };
    default:
      return null;
  }
}

function intersect(a: Interval, b: Interval): Interval {
  const out = { ...a };
  if (b.lo !== null && (out.lo === null || b.lo > out.lo || (b.lo === out.lo && !b.loInc))) {
    out.lo = b.lo;
    out.loInc = b.loInc;
  }
  if (b.hi !== null && (out.hi === null || b.hi < out.hi || (b.hi === out.hi && !b.hiInc))) {
    out.hi = b.hi;
    out.hiInc = b.hiInc;
  }
  return out;
}

/** True when no number (no integer, when `integer`) lies in the interval. */
function isEmpty(i: Interval, integer = false): boolean {
  if (i.lo === null || i.hi === null) return false;
  if (i.lo > i.hi) return true;
  if (i.lo === i.hi) return !(i.loInc && i.hiInc);
  if (integer && Number.isInteger(i.lo) && Number.isInteger(i.hi) && i.hi - i.lo === 1) return !i.loInc && !i.hiInc;
  return false;
}

/**
 * What is left of `base` after a condition is false. A one-sided condition
 * leaves one interval; a two-sided one ("= 3", "between 3 and 5") leaves two,
 * and is one interval only when `base` already rules one side out (r6 j14:
 * `orders_count = 3 → "3 orders", else "5+ orders"` on a step kept to
 * orders_count >= 3 leaves 4+, so the else label is "4+ orders"). Null when
 * two pieces remain.
 */
function complement(i: Interval, base: Interval = ALL): Interval | null {
  if (i.lo !== null && i.hi !== null) {
    const below = intersect(base, { ...ALL, hi: i.lo, hiInc: !i.loInc });
    const above = intersect(base, { ...ALL, lo: i.hi, loInc: !i.hiInc });
    const integer = [i.lo, i.hi, base.lo, base.hi].every((x) => x === null || Number.isInteger(x));
    if (isEmpty(below, integer)) return { ...ALL, lo: i.hi, loInc: !i.hiInc };
    if (isEmpty(above, integer)) return { ...ALL, hi: i.lo, hiInc: !i.loInc };
    return null;
  }
  if (i.hi !== null) return { ...ALL, lo: i.hi, loInc: !i.hiInc };
  if (i.lo !== null) return { ...ALL, hi: i.lo, hiInc: !i.loInc };
  return null;
}

const asConds = (x: unknown): Cond[] | null => {
  const list = Array.isArray(x) ? x : x && typeof x === "object" ? [x] : null;
  if (!list?.length) return null;
  const out: Cond[] = [];
  for (const c of list) {
    const r = c as Partial<Cond>;
    if (!r || typeof r.column !== "string" || typeof r.op !== "string") return null;
    out.push({ column: r.column, op: r.op, value: r.value });
  }
  return out;
};

/** A literal text label ({"value": "31–60 days"}), or null. */
const literal = (x: unknown): string | null => (x && typeof x === "object" && !Array.isArray(x) && typeof (x as { value?: unknown }).value === "string" && Object.keys(x).length === 1 ? (x as { value: string }).value : null);

interface Branch {
  interval: Interval;
  label: string;
  /** Where to write the new label back. */
  holder: { value: string };
}

/**
 * The branches of a bucketing chain on one column (if → then, else-if …, else),
 * each with the interval it covers within `base`. Null when the expression is
 * not such a chain.
 */
function branchesOf(expr: unknown, base: Interval, column: { name: string | null }): Branch[] | null {
  const e = expr as { if?: unknown; then?: unknown; else?: unknown } | null;
  if (!e || typeof e !== "object" || !("if" in e)) return null;
  const conds = asConds(e.if);
  if (!conds) return null;
  let cond: Interval = ALL;
  for (const c of conds) {
    if (column.name !== null && c.column !== column.name) return null;
    column.name = c.column;
    const ci = condInterval(c);
    if (!ci) return null;
    cond = intersect(cond, ci);
  }
  const thenLabel = literal(e.then);
  if (thenLabel === null) return null;
  const out: Branch[] = [{ interval: intersect(base, cond), label: thenLabel, holder: e.then as { value: string } }];
  const rest = conds.length === 1 ? complement(cond, base) : null;
  if (e.else === undefined || e.else === null) return out;
  if (!rest) return null;
  const remaining = intersect(base, rest);
  const elseLabel = literal(e.else);
  if (elseLabel !== null) return [...out, { interval: remaining, label: elseLabel, holder: e.else as { value: string } }];
  const deeper = branchesOf(e.else, remaining, column);
  return deeper ? [...out, ...deeper] : null;
}

const NUMBER = /\d[\d,]*(?:\.\d+)?/;
const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-IN") : String(n));

/** The interval in words: { word: "up to" | "over" | "under" | "", text: "31–60" | "61+" | "30" }, integers closed when every edge is whole. */
function rangeWords(i: Interval, integer: boolean): { word: string; text: string } | null {
  let { lo, hi } = i;
  let loInc = i.loInc;
  let hiInc = i.hiInc;
  if (integer) {
    if (lo !== null && !loInc) {
      lo += 1;
      loInc = true;
    }
    if (hi !== null && !hiInc) {
      hi -= 1;
      hiInc = true;
    }
  }
  if (lo !== null && hi !== null) {
    if (lo > hi) return null;
    return { word: "", text: lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}` };
  }
  if (lo !== null) return integer || loInc ? { word: "", text: `${fmt(lo)}+` } : { word: "over", text: fmt(lo) };
  if (hi !== null) return { word: hiInc ? "up to" : "under", text: fmt(hi) };
  return null;
}

/** The label rewritten around a new range: the words before the number and the unit after the range token stay; a currency sign stays on the number. */
function relabel(old: string, range: { word: string; text: string }): string | null {
  const m = /^(.*?)(\d[\d,]*(?:\.\d+)?(?:\s*(?:–|-|to)\s*\d[\d,]*(?:\.\d+)?|\s*\+)?)(.*)$/.exec(old);
  if (!m) return null;
  const sign = /[₹$€£]/.exec(m[1]!)?.[0] ?? "";
  const pre = m[1]!.replace(/\b(?:over|under|up to|above|below|more than|less than)\b\s*/gi, "").replace(/[₹$€£]\s*/g, "");
  return `${pre}${range.word ? `${range.word} ` : ""}${sign}${range.text}${m[3]!}`.replace(/\s{2,}/g, " ").trim();
}

/** The interval a step's `where` allows on `column`. */
function whereInterval(where: unknown[] | undefined, column: string): Interval {
  let out = ALL;
  for (const w of where ?? []) {
    const c = w as Partial<Cond>;
    if (c?.column !== column || typeof c.op !== "string") continue;
    const ci = condInterval({ column, op: c.op, value: c.value });
    if (ci) out = intersect(out, ci);
  }
  return out;
}

/**
 * The step with every bucketing compute's labels rewritten from its edges.
 * Returns the same object when nothing changed (and a list of the changes).
 */
export function bucketLabelStep(step: DerivedStep): { step: DerivedStep; changed: string[] } {
  if (!Array.isArray(step.compute) || !step.compute.length) return { step, changed: [] };
  const changed: string[] = [];
  const compute = step.compute.map((c) => {
    if (!c || typeof c !== "object" || !c.expr) return c;
    const expr = structuredClone(c.expr);
    // The column the chain tests (its first condition's), so the step's own `where` limits are the base
    // every branch is read within — an `= 3` test's else is one interval only inside such a base.
    const firstCol = asConds((expr as { if?: unknown }).if)?.[0]?.column;
    if (!firstCol) return c;
    const base = whereInterval(step.where, firstCol);
    const column = { name: null as string | null };
    const branches = branchesOf(expr, base, column);
    if (!branches || branches.length < 2 || !column.name) return c;
    if (!branches.every((b) => NUMBER.test(b.label))) return c;
    const edges = branches.flatMap((b) => [b.interval.lo, b.interval.hi]).filter((x): x is number => x !== null);
    const integer = edges.every(Number.isInteger) && branches.every((b) => !/\d\.\d/.test(b.label));
    let any = false;
    for (const b of branches) {
      const range = rangeWords(b.interval, integer);
      const label = range ? relabel(b.label, range) : null;
      if (label && label !== b.label) {
        changed.push(`${c.name}: "${b.label}" → "${label}"`);
        b.holder.value = label;
        any = true;
      }
    }
    return any ? { ...c, expr } : c;
  });
  return changed.length ? { step: { ...step, compute }, changed } : { step, changed };
}
