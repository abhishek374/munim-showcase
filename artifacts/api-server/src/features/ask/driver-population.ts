/**
 * Drivers read the same population as the headline (ASK_ROLES; PilotStore J17,
 * 4-Oct-2026 Sonnet re-judge).
 *
 * "How did September compare with August, how much came from new vs
 * returning customers, and which products drove the returning part?" was
 * planned as a headline split on v4_customer_day by customer_type (a
 * customer-DAY reading: a customer's sales are "repeat" on any day after
 * their first) and drivers on sales_line filtered is_first_order = 0 (an
 * ORDER-level reading: the customer's 2nd+ order), ranked by SKU. The
 * drivers then neither came from the headline's population nor added up to
 * its returning change, and a "products" question was answered by variant.
 *
 * The planner prompt names both tables, so the fix is in code, on the
 * planned calls, before they run:
 *   1. a customer-day split of sales (v4_customer_day.identified_sales by or
 *      filtered on customer_type) becomes the ORDER-level split on
 *      sales_line (line_net_sales by is_first_order) whenever the same plan's
 *      driver call reads the order sequence (is_first_order / order_seq) —
 *      the headline and its drivers are then one population, one grain;
 *   2. a "products" driver ranked by sku_id ranks by product_title (Munim's
 *      product grain: a SKU is a variant) unless the question asks for SKUs
 *      or variants;
 *   3. a driver over a whole calendar month compares with the WHOLE previous
 *      month (topKByChange.compareWindow), not the month shifted by a day
 *      count (a 31-day shift of 1-30 Sep is 1-30 Aug: the 31st was lost).
 * Each rewrite is reported as a note for the trace. Deterministic, no LLM.
 */
import type { MetricCall } from "./metric-tool.js";

type Filter = NonNullable<MetricCall["filters"]>[number];

const ORDER_SEQUENCE = new Set(["is_first_order", "order_seq"]);
/** customer_type values → is_first_order (a customer-day "fresh" day is their first order's day). */
const CUSTOMER_TYPE_TO_FIRST: Record<string, number> = { fresh: 1, new: 1, repeat: 0, returning: 0 };

function columnsOf(c: MetricCall): string[] {
  return [...(c.dimension ?? []), ...(c.filters ?? []).map((f) => f.column)];
}

const TIME_DIM = /(^|_)(date|day|week|month|hour|period|year)(_|$)|_at$/;
/** Dimensions that SPLIT the headline (new vs returning), never an entity a driver ranks. */
const SPLIT_DIMS = new Set(["customer_type", "seg", "is_first_order", "order_seq"]);
const isEntity = (d: string) => !SPLIT_DIMS.has(d) && !TIME_DIM.test(d);

/**
 * A driver call that reads the ORDER sequence: a breakdown by an entity
 * (product, SKU, category …) filtered or split on is_first_order / order_seq
 * — ranked by change or not. Round 3 (fix2 J17): the planner wrote the
 * drivers as two plain monthly breakdowns, no topKByChange, and the headline
 * split escaped the rewrite because only a ranked call counted as a driver.
 */
function isOrderLevelDriver(c: MetricCall): boolean {
  const entity = (c.dimension ?? []).some(isEntity);
  return entity && columnsOf(c).some((col) => ORDER_SEQUENCE.has(col));
}

const DRIVER_QUESTION = /\b(drove|drive[ns]?|driving|driver|behind|contribut\w*|explain\w*|account(?:ed|s)? for|responsible)\b/i;

function sameExceptWindow(a: MetricCall, b: MetricCall): boolean {
  const strip = ({ dateRange: _d, ...rest }: MetricCall) => JSON.stringify(rest);
  return strip(a) === strip(b);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * Round 3 (fix2 J17): a driver question planned as the SAME breakdown over a
 * whole month and over the whole previous month becomes ONE call ranked by
 * its change (topKByChange, the previous month as compareWindow) — the delta
 * and the ranking then come from the executor, so no driver is lost or
 * mis-subtracted by the answer (Cherry Blossom, the 4th, was dropped).
 * Never when a call reads another's rows (valueFrom: indices would shift).
 */
function mergePeriodPairs(calls: MetricCall[], question: string, notes: string[]): MetricCall[] {
  if (!DRIVER_QUESTION.test(question) || JSON.stringify(calls).includes('"valueFrom"')) return calls;
  const out = [...calls];
  for (let i = 0; i < out.length; i++) {
    const cur = out[i]!;
    const entity = (cur.dimension ?? []).some(isEntity);
    if (!entity || cur.topKByChange || cur.rawSpec || cur.derived || cur.includeZeros || cur.baselineWindow) continue;
    const prev = previousWholeMonth(cur.dateRange);
    if (!prev) continue;
    const j = out.findIndex((o, k) => k !== i && sameExceptWindow(o, cur) && JSON.stringify(o.dateRange) === JSON.stringify(prev));
    if (j < 0) continue;
    const start = (cur.dateRange as { start: string }).start;
    out[i] = { ...cur, topKByChange: { compareOffsetDays: daysBetween(prev.start, start), direction: "absolute", k: 10, compareWindow: prev } };
    out.splice(j, 1);
    notes.push(`driver breakdowns for ${start.slice(0, 7)} and ${prev.start.slice(0, 7)} merged into one call ranked by change (top 10, absolute), the whole previous month as the comparison`);
    i = -1; // restart: indices moved
  }
  return out;
}

/** The order-level twin of a customer-day sales split, or null when it has none. */
function orderLevelSplit(c: MetricCall): MetricCall | null {
  if (c.table !== "v4_customer_day" || c.metric !== "identified_sales" || c.rawSpec || c.derived || c.topKByChange) return null;
  const dims = c.dimension ?? [];
  const filters = c.filters ?? [];
  if (!dims.includes("customer_type") && !filters.some((f) => f.column === "customer_type")) return null;
  // Only the split itself moves: any other dimension or filter is a
  // v4_customer_day column that sales_line may not carry.
  if (dims.some((d) => d !== "customer_type") || filters.some((f) => f.column !== "customer_type")) return null;
  const mapped: Filter[] = [];
  for (const f of filters) {
    const v = typeof f.value === "string" ? CUSTOMER_TYPE_TO_FIRST[f.value.toLowerCase()] : undefined;
    if (f.op !== "eq" || v === undefined) return null;
    mapped.push({ ...f, column: "is_first_order", value: v });
  }
  const { dimension: _d, filters: _f, ...rest } = c;
  return {
    ...rest,
    table: "sales_line",
    metric: "line_net_sales",
    ...(dims.length ? { dimension: ["is_first_order"] } : {}),
    ...(mapped.length ? { filters: mapped } : {}),
  };
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

function lastDayOf(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The previous calendar month of a window that is exactly one whole month, else null. */
export function previousWholeMonth(dr: MetricCall["dateRange"]): { start: string; end: string } | null {
  const r = dr as { start?: unknown; end?: unknown } | undefined;
  const s = typeof r?.start === "string" ? ISO.exec(r.start) : null;
  const e = typeof r?.end === "string" ? ISO.exec(r.end) : null;
  if (!s || !e || s[1] !== e[1] || s[2] !== e[2] || s[3] !== "01") return null;
  const y = Number(s[1]);
  const m = Number(s[2]);
  if (Number(e[3]) !== lastDayOf(y, m)) return null;
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const mm = String(pm).padStart(2, "0");
  return { start: `${py}-${mm}-01`, end: `${py}-${mm}-${String(lastDayOf(py, pm)).padStart(2, "0")}` };
}

function shift(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

const PRODUCT_WORDS = /\bproducts?\b/i;
const SKU_WORDS = /\b(?:skus?|variants?|sizes?|colou?rs?)\b/i;

export interface DriverAlignment {
  calls: MetricCall[];
  /** One line per rewrite, for the trace. Empty → the calls are unchanged. */
  notes: string[];
}

export function alignDriverPopulation(calls: MetricCall[], question: string): DriverAlignment {
  const notes: string[] = [];
  const merged = mergePeriodPairs(calls, question, notes);
  const orderLevel = merged.some(isOrderLevelDriver);
  const out = merged.map((c) => {
    let next = c;
    // 1. the headline split joins its drivers' population
    if (orderLevel) {
      const twin = orderLevelSplit(next);
      if (twin) {
        notes.push("headline new vs returning split moved from customer-days (v4_customer_day by customer_type) to orders (sales_line by is_first_order), the drivers' population");
        next = twin;
      }
    }
    if (next.topKByChange) {
      // 2. a "products" driver at product grain
      if (next.dimension?.length === 1 && next.dimension[0] === "sku_id" && PRODUCT_WORDS.test(question) && !SKU_WORDS.test(question)) {
        notes.push("driver ranked by product_title, not sku_id: the question asks for products (a SKU is a variant)");
        next = { ...next, dimension: ["product_title"] };
      }
      // 3. a whole month against the whole previous month
      const prev = previousWholeMonth(next.dateRange);
      const tk = next.topKByChange!;
      if (prev && !tk.compareWindow) {
        const dr = next.dateRange as { start: string; end: string };
        const shifted = { start: shift(dr.start, tk.compareOffsetDays), end: shift(dr.end, tk.compareOffsetDays) };
        if (shifted.start !== prev.start || shifted.end !== prev.end) {
          notes.push(`driver compared with the whole previous month ${prev.start} → ${prev.end} (a ${tk.compareOffsetDays}-day shift gave ${shifted.start} → ${shifted.end})`);
          next = { ...next, topKByChange: { ...tk, compareWindow: prev } };
        }
      }
    }
    return next;
  });
  return { calls: notes.length ? out : calls, notes };
}
