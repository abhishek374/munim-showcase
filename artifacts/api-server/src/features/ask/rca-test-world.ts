/**
 * The scripted executor "world" the RCA tests run against — deterministic,
 * no data service, no DB, no LLM. Shared by rca-parity.test.ts (the recorded
 * fixture) and rca-graph.test.ts (steering routing and caps).
 *
 * Three stores, two categories, a drop by DATE: the last seven days on record
 * have s3 at half (bills at 0.7, so the basket moves too) and s1 × Candles at
 * −20 %; the latest day itself is steeper at s3 (0.1 / 0.3) so a one-day
 * window is anomalous against the six dropped days before it. Baseline
 * (`baselineWindow`) calls never see a drop. Every call shape the engine
 * makes — scalar, grouped by any dimensions, a date series, an explicit or
 * relative window — is answered from the same per-day function, so the
 * shapes are mutually consistent.
 */
import type { MetricCall, MetricDateRange, MetricResult } from "./metric-tool.js";

export const LATEST = "2026-08-08";
export const STORES: Record<string, number> = { s1: 100, s2: 120, s3: 150 };
export const STORE_NAMES: Record<string, string> = { s1: "Jayanagar", s2: "Koramangala", s3: "Indiranagar" };
export const CATS: Record<string, number> = { "Candles & Fragrance": 0.6, Gifts: 0.4 };
const OTHER: Record<string, number> = { A: 0.55, B: 0.45 };
const SCALE: Record<string, number> = { net_sales: 1, category_sales: 1, hourly_revenue: 1, identified_sales: 0.5, bills: 0.1, units_sold: 2 };

export const shiftIso = (iso: string, days: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86_400_000) + 1;

export function resolve(dr: MetricDateRange | undefined): { start: string; end: string; n: number } {
  const r = dr ?? { lastNDays: 7 };
  if (r.start && r.end) {
    const off = r.offsetDays ?? 0;
    return { start: shiftIso(r.start, -off), end: shiftIso(r.end, -off), n: daysBetween(r.start, r.end) };
  }
  const n = r.lastNDays ?? 7;
  const back = (r.offsetPeriods ?? 0) * n + (r.offsetDays ?? 0);
  const end = shiftIso(LATEST, -back);
  return { start: shiftIso(end, -(n - 1)), end, n };
}

function dropFor(date: string, store: string, cat: string): { net: number; bills: number } {
  const back = daysBetween(date, LATEST); // 1 = the latest day
  if (back < 1 || back > 7) return { net: 1, bills: 1 };
  if (store === "s3") return date === LATEST ? { net: 0.1, bills: 0.3 } : { net: 0.5, bills: 0.7 };
  if (store === "s1" && cat === "Candles & Fragrance") return { net: 0.8, bills: 0.8 };
  return { net: 1, bills: 1 };
}

function storeOf(dim: string, value: string): string | null {
  if (dim === "store_id") return value;
  if (dim === "store_name") return Object.entries(STORE_NAMES).find(([, n]) => n === value)?.[0] ?? null;
  return null;
}

/** One day of the store/category cells the constraints allow. */
function dayValue(date: string, constraints: Record<string, string>, withDrop: boolean): { net: number; bills: number } {
  const want = constraints["store_id"] ?? (constraints["store_name"] ? storeOf("store_name", constraints["store_name"]!) : null);
  const stores = Object.keys(STORES).filter((s) => (want === null || want === undefined ? true : s === want));
  const cats = Object.keys(CATS).filter((c) => !constraints["category"] || c === constraints["category"]);
  let other = 1;
  for (const [k, v] of Object.entries(constraints)) {
    if (k === "store_id" || k === "store_name" || k === "category") continue;
    other *= OTHER[v] ?? 0.5;
  }
  let net = 0;
  let bills = 0;
  for (const s of stores) {
    for (const c of cats) {
      const base = STORES[s]! * CATS[c]! * other;
      const d = withDrop ? dropFor(date, s, c) : { net: 1, bills: 1 };
      net += base * d.net;
      bills += base * 0.1 * d.bills;
    }
  }
  return { net, bills };
}

export function valueFor(call: MetricCall, constraints: Record<string, string>, phase: "actual" | "expected" | "expectedRaw"): number {
  const { start, n } = resolve(call.dateRange);
  const metric = call.metric ?? "";
  if (call.table !== "v4_trading_day" && call.table !== "order_lines" && call.table !== "hourly_billing" && call.table !== "v4_customer_day") {
    // Any other table (drivers on inventory / campaigns): a flat 10/day, +10 % on the last seven days.
    let v = 0;
    for (let i = 0; i < n; i++) {
      const back = daysBetween(shiftIso(start, i), LATEST);
      v += 10 * (phase === "actual" && back >= 1 && back <= 7 ? 1.1 : 1);
    }
    return Number((phase === "expectedRaw" ? v * 1.03 : v).toFixed(4));
  }
  let net = 0;
  let bills = 0;
  for (let i = 0; i < n; i++) {
    const day = dayValue(shiftIso(start, i), constraints, phase === "actual");
    net += day.net;
    bills += day.bills;
  }
  let v: number;
  if (metric === "avg_bill_value") v = bills ? net / bills : 0;
  else if (metric === "bills") v = bills;
  else v = net * (SCALE[metric] ?? 1);
  if (phase === "expectedRaw") v *= 1.03;
  return Number(v.toFixed(4));
}

function valuesOf(dim: string, constraints: Record<string, string>): string[] {
  if (dim === "store_id") return constraints["store_id"] ? [constraints["store_id"]] : Object.keys(STORES);
  if (dim === "store_name") return constraints["store_name"] ? [constraints["store_name"]] : Object.values(STORE_NAMES);
  if (dim === "category") return constraints["category"] ? [constraints["category"]] : Object.keys(CATS);
  if (dim === "grain_level") return ["store"];
  if (dim === "hour") return ["10", "11"];
  if (dim === "customer_type") return ["fresh", "repeat"];
  return constraints[dim] ? [constraints[dim]!] : ["A", "B"];
}

/** Answer one executor call from the world. */
export function scripted(call: MetricCall): MetricResult {
  const constraints: Record<string, string> = {};
  for (const f of call.filters ?? []) if (f.op === "eq") constraints[f.column] = String(f.value);
  const w = resolve(call.dateRange);
  const window = { start: w.start, end: w.end };
  const baseline = (call as { baselineWindow?: number }).baselineWindow;
  const raw = (call as { baselineIncludeOccasions?: boolean }).baselineIncludeOccasions;
  const phase: "actual" | "expected" | "expectedRaw" = baseline ? (raw ? "expectedRaw" : "expected") : "actual";
  const dims = call.dimension ?? [];
  if (dims.length === 1 && dims[0] === "date") {
    const series: Record<string, unknown>[] = [];
    for (let i = 0; i < w.n; i++) {
      const date = shiftIso(w.start, i);
      series.push({ date, value: valueFor({ ...call, dateRange: { start: date, end: date } }, constraints, phase) });
    }
    return { call, status: "ok", series, label: "series", window };
  }
  if (dims.length) {
    const combos: Record<string, string>[] = [{}];
    for (const d of dims) {
      const next: Record<string, string>[] = [];
      for (const c of combos) for (const v of valuesOf(d, constraints)) next.push({ ...c, [d]: v });
      combos.splice(0, combos.length, ...next);
    }
    const series: Record<string, unknown>[] = [];
    for (const c of combos) {
      const merged = { ...constraints };
      for (const [k, v] of Object.entries(c)) {
        if (k === "store_name") merged["store_id"] = storeOf("store_name", v) ?? v;
        else merged[k] = v;
      }
      // A store_name row alongside store_id: tautological cells vanish.
      if (c["store_name"] && c["store_id"] && storeOf("store_name", c["store_name"]) !== c["store_id"]) continue;
      series.push({ ...c, value: valueFor(call, merged, phase) });
    }
    return { call, status: "ok", series, label: "grouped", window };
  }
  return { call, status: "ok", value: valueFor(call, constraints, phase), label: "scalar", window };
}
