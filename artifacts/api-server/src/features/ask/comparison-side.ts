/**
 * The comparison side of an answer (founder, 5-Oct-2026, Munim Ask batch-4 on
 * PilotStore, data to 1 Oct 2026). A "best X" answer shows what X is better
 * than; a "why did it go up" answer shows what moved against it.
 *
 *   - j5 "Which discount code brings customers who spend the most in their
 *     first 60 days?" — GG100 ₹1,599.29, and nothing to compare it with: the
 *     formula dropped the customers whose first order had no code (`where
 *     first_order_discount_code is_not_null`). withBaseline runs the same
 *     formula once more for exactly those rows (the filter turned to
 *     `is_null`) — the no-code baseline, ₹573.39 — and the answer carries it
 *     ("Baseline: …"). Generic: any ranked formula whose label column's source
 *     was filtered to non-null gets its null group as the baseline.
 *   - r1 "Why did net sales go up last week?" — Socks, Jigsaw and DIY kit
 *     drove it, but Bottle (−₹8.6K) moved against the rise and was never
 *     named. offsetsLine reads the investigation's own scans: the contributors
 *     that moved against the total, largest first ("Offsets: …").
 *
 * Deterministic; the figures are the data service's or the investigation's.
 */
import { executeMetricCalls, volumeOf, type ExecuteOptions, type MetricCall, type MetricResult } from "./metric-tool.js";
import type { DerivedQuery } from "./derived-query.js";
import type { Investigation } from "./rca-engine.js";
import { rupeesShort } from "./reading-lines.js";

type Run = (calls: MetricCall[], max?: number, opts?: ExecuteOptions) => Promise<MetricResult[]>;
type Step = DerivedQuery["steps"][number];

// ── j5: the null group of a ranked formula's label ───────────────────────────

/** The columns a select / compute name is made from, one level ("code_clean" = upper(first_order_discount_code)). */
function sourcesOf(steps: Step[], name: string): string[] {
  const out = new Set<string>([name]);
  const walk = (expr: unknown) => {
    if (typeof expr === "string") out.add(expr);
    else if (Array.isArray(expr)) expr.forEach(walk);
    else if (expr && typeof expr === "object") Object.values(expr as Record<string, unknown>).forEach(walk);
  };
  let grew = true;
  while (grew) {
    grew = false;
    const before = out.size;
    for (const st of steps) {
      for (const e of [...(st.select ?? []), ...(st.compute ?? [])]) {
        if (e && typeof e === "object" && out.has(e.name)) walk(e.expr);
      }
    }
    grew = out.size > before;
  }
  return [...out];
}

/** The ranked formula's label column (its one text column). */
function labelKey(r: MetricResult): string | null {
  const rows = r.series ?? [];
  const keys = Object.keys(rows[0] ?? {}).filter((k) => !k.startsWith("_") && rows.some((row) => typeof row[k] === "string"));
  return keys.length === 1 ? keys[0]! : null;
}

/**
 * The same formula over the rows its label's source column had dropped as
 * null — `where <source> is_not_null` turned to `is_null` — or null when the
 * formula has no such filter.
 */
export function baselineCall(r: MetricResult): MetricCall | null {
  const d = r.call.derived;
  if (!d || r.status !== "ok" || (r.series?.length ?? 0) < 2) return null;
  const key = labelKey(r);
  if (!key) return null;
  // a ranking by its own base ("-customers") is a ranking by size: there is no measure to set a baseline beside
  const col = orderColumn(r);
  const vol = volumeOf(r);
  if (!col || (vol && vol.column === col)) return null;
  const steps = (d.query as DerivedQuery).steps ?? [];
  const sources = new Set(sourcesOf(steps, key));
  let found = false;
  const swapped = steps.map((st) => {
    if (!Array.isArray(st.where)) return st;
    const where = st.where.map((w) => {
      const c = w as { column?: string; op?: string };
      if (c?.op === "is_not_null" && typeof c.column === "string" && sources.has(c.column) && c.column !== "customer_id") {
        found = true;
        return { column: c.column, op: "is_null" };
      }
      return w;
    });
    return { ...st, where };
  });
  if (!found) return null;
  return { table: r.call.table, derived: { name: `${d.name}_baseline`, definition: `${d.definition} — the rows with no ${key.replace(/_/g, " ")} (the baseline)`, query: { ...(d.query as DerivedQuery), steps: swapped } } };
}

/** The measure a ranked formula is ordered by ("-spend_per_customer_60d"). */
function orderColumn(r: MetricResult): string | null {
  const steps = (r.call.derived?.query as DerivedQuery | undefined)?.steps ?? [];
  const ob = steps.at(-1)?.orderBy;
  const first = Array.isArray(ob) && typeof ob[0] === "string" ? ob[0].replace(/^[-+]/, "") : null;
  return first && (r.series ?? []).some((row) => first in row) ? first : null;
}

const money = (col: string) => /_inr$|(^|_)(sales|revenue|spend|discount|cost|amount|price|aov)(_|$)/i.test(col) && !/(^|_)(pct|rate|share|count)$/i.test(col);

/** "Baseline: with no discount code, spend per customer 60d is ₹573.39 (3,258 customers)." */
export function baselineLine(ranked: MetricResult, baseline: MetricResult): string | null {
  const key = labelKey(ranked);
  const col = orderColumn(ranked);
  const row = baseline.series?.[0];
  if (!key || !col || !row || typeof row[col] !== "number") return null;
  const v = row[col] as number;
  const vol = volumeOf(ranked);
  const base = vol && vol.column !== "value" && typeof row[vol.column] === "number" ? ` (${(row[vol.column] as number).toLocaleString("en-IN")} ${vol.what})` : "";
  const fig = money(col) ? `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${Math.round(v * 100) / 100}${/(_pct|_percent)$/.test(col) ? "%" : ""}`;
  return `Baseline: with no ${key.replace(/_/g, " ")}, ${col.replace(/_(pct|percent)$/, "").replace(/_/g, " ")} is ${fig}${base}.`;
}

export interface BaselineOutcome {
  results: MetricResult[];
  note?: string;
}

/**
 * `results` with each ranked formula's baseline appended (the result carries
 * the line in `baseline`). Unchanged when no formula dropped its label's null
 * group, or the query fails.
 */
export async function withBaseline(args: { results: MetricResult[]; exec?: ExecuteOptions; run?: Run }): Promise<BaselineOutcome> {
  const run: Run = args.run ?? ((calls, max, opts) => executeMetricCalls(calls, max, opts));
  const out = [...args.results];
  const notes: string[] = [];
  for (let i = 0; i < args.results.length; i++) {
    const r = args.results[i]!;
    if (r.baseline) continue;
    const call = baselineCall(r);
    if (!call) continue;
    const [b] = await run([call], undefined, args.exec);
    if (!b || b.status !== "ok" || !b.series?.length) continue;
    const line = baselineLine(r, b);
    if (!line) continue;
    out[i] = { ...r, baseline: line };
    out.push(b);
    notes.push(`baseline: ${call.derived!.name}`);
  }
  return notes.length ? { results: out, note: notes.join("; ") } : { results: out };
}

/** The baseline lines the gathered ranked formulas carry, unless the answer already states the figure. */
export function baselineLines(gathered: Pick<MetricResult, "baseline">[], answer: string): string | null {
  const lines = [...new Set(gathered.map((r) => r.baseline).filter((x): x is string => !!x))].filter((l) => {
    const fig = /is (₹?[\d,.]+%?)/.exec(l)?.[1];
    return !answer.includes(l) && !(fig && answer.includes(fig));
  });
  return lines.length ? lines.join("\n\n") : null;
}

// ── r1: what moved against the change ────────────────────────────────────────

/** "category_std" → "category", "sku_family" → "product family", "price_band" → "price band". */
const dimensionWords = (d: string) => d.replace(/_std$/, "").replace(/^sku_/, "product ").replace(/_/g, " ");
/** A key that names nothing an owner reads: a numeric id, a slug. */
const unreadable = (key: string) => /^\d{5,}$/.test(key) || /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/.test(key) || key === "undefined" || key === "null";

/**
 * "Offsets: DIY Block Set −₹10.6K (product family), Bottle −₹8.6K (category)
 * and 700-1499 −₹8.1K (price band) moved against the rise." — the scanned
 * contributors whose change runs against the total, at least 5% of it, the
 * largest three with readable names (one per name). Null when there is none,
 * or the answer already names each of them.
 */
export function offsetsLine(inv: Pick<Investigation, "totalDelta" | "dimensionsScanned" | "primaryMetric"> | null | undefined, answer: string): string | null {
  if (!inv?.totalDelta || !inv.dimensionsScanned?.length) return null;
  const total = inv.totalDelta.delta;
  if (!Number.isFinite(total) || total === 0) return null;
  const rupees = /net_sales|sales|revenue|_inr|discount|spend/i.test(inv.primaryMetric ?? "");
  const seen = new Set<string>();
  const offsets: { key: string; delta: number; dim: string }[] = [];
  for (const d of inv.dimensionsScanned) {
    if (!d.materiality || /single-valued/i.test(d.note ?? "")) continue;
    for (const c of d.topContributors ?? []) {
      const key = String(c.key);
      if (Math.sign(c.delta) === Math.sign(total) || Math.abs(c.delta) < 0.05 * Math.abs(total) || unreadable(key)) continue;
      offsets.push({ key, delta: c.delta, dim: d.dimension });
    }
  }
  const top = offsets
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .filter((o) => (seen.has(o.key.toLowerCase()) ? false : (seen.add(o.key.toLowerCase()), true)))
    .slice(0, 3);
  if (!top.length || top.every((o) => answer.toLowerCase().includes(o.key.toLowerCase()))) return null;
  const fig = (v: number) => (rupees ? `${v > 0 ? "+" : ""}${rupeesShort(v)}` : `${v < 0 ? "−" : "+"}${Math.abs(Math.round(v)).toLocaleString("en-IN")}`);
  const items = top.map((o) => `${o.key} ${fig(o.delta)} (${dimensionWords(o.dim)})`);
  const list = items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]!;
  return `Offsets: ${list} moved against the ${total > 0 ? "rise" : "fall"}.`;
}
