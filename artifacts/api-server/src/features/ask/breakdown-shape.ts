/**
 * Deterministic shape for a breakdown the code lifts into a table (the
 * prose→table safety net in applyVizFallbacks). The pulse card shape
 * standard (docs/features/pulse.md, Abhishek 3-Sep) in code:
 *
 *  - entity/date column FIRST, human labels, money formatted as ₹ L/Cr;
 *  - one metric × dates × ≤8 entities → dates as rows (newest first),
 *    entities as columns;
 *  - one metric × dates × more entities → entities as rows, dates as
 *    columns (newest first);
 *  - no date → one row per entity: [Entity, Metric].
 *
 * Built from executed rows only — it never introduces a number, it only
 * arranges and formats the ones the executor returned.
 */
import { inr } from "../pulse/card-canvas.js";
import { storeNameById } from "./stores.js";

const DATE_KEYS = new Set(["date", "day", "trading_date", "dt"]);
export const MONEY_RE = /sales|revenue|gmv|amount|value_inr|_inr|inr\b|price|spend|margin|cash|stock_value/i;
export const ENTITY_LABELS: Record<string, string> = {
  store_id: "Store",
  store: "Store",
  channel: "Channel",
  category: "Category",
  sku: "SKU",
  sku_id: "SKU",
  product: "Product",
  drop: "Drop",
  zone: "Zone",
};

export interface ShapedBreakdown {
  rows: Record<string, string | number>[];
  /** A code title for the card when the model gave none, e.g. "Net Sales by Store · last 7 days". */
  title: string;
}

export function titleCase(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/**
 * The online store's id is "web"; the store list does not always name it, and
 * a card must never show the raw key (live dev test 15-Sep: the answer read
 * "Web Channel", the proposal card "web").
 */
const STORE_FALLBACK_NAMES: Record<string, string> = { web: "Web Channel" };

export function entityLabel(dimension: string, raw: unknown): string {
  const v = String(raw ?? "");
  if (dimension === "store_id" || dimension === "store") return storeNameById.get(v) ?? STORE_FALLBACK_NAMES[v] ?? v;
  return v;
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

export function formatValue(v: unknown, money: boolean): string | number {
  if (typeof v !== "number" || !Number.isFinite(v)) return typeof v === "string" ? v : String(v ?? "");
  if (money) return inr(v);
  return Number.isInteger(v) ? v.toLocaleString("en-IN") : v.toLocaleString("en-IN", { maximumFractionDigits: 1 });
}

export function shapeBreakdown(
  rows: Record<string, unknown>[],
  dimension: string,
  metric: string | null | undefined,
  windowLabel?: string | null,
): ShapedBreakdown | null {
  if (!rows.length) return null;
  const keys = Object.keys(rows[0]!);
  const dateKey = keys.find((k) => DATE_KEYS.has(k.toLowerCase())) ?? null;
  const valueKeys = keys.filter((k) => k !== dimension && k !== dateKey && rows.some((r) => typeof r[k] === "number"));
  if (valueKeys.length !== 1) return null;
  const valueKey = valueKeys[0]!;
  const metricName = metric ?? valueKey;
  const money = MONEY_RE.test(metricName) || MONEY_RE.test(valueKey);
  const metricLabel = titleCase(metricName.replace(/^.*\./, ""));
  const entLabel = ENTITY_LABELS[dimension] ?? titleCase(dimension);
  const suffix = windowLabel ? ` · ${windowLabel}` : "";

  if (!dateKey) {
    // Entity rows by the value, largest first (spec §5 sort rule): the
    // executor's row order is arbitrary, and a card read in it looked random
    // (live dev test 15-Sep). A stable sort keeps ties in their given order.
    const ordered = [...rows].sort((a, b) => (Number(b[valueKey]) || 0) - (Number(a[valueKey]) || 0));
    return {
      title: `${metricLabel} by ${entLabel}${suffix}`,
      rows: ordered.map((r) => ({ [entLabel]: entityLabel(dimension, r[dimension]), [metricLabel]: formatValue(r[valueKey], money) })),
    };
  }

  if (dateKey === dimension) {
    // Retest-b9 s7 (b4 / r6 s7 before it): a series grouped BY the date has no entity — the date is the row.
    // Read as "entities × dates" it became a 31 × 31 grid with one filled cell per row. One row per day,
    // oldest first, as the trend's chart reads.
    const ordered = [...rows].sort((a, b) => String(a[dateKey]).localeCompare(String(b[dateKey])));
    return {
      title: `${metricLabel} by day${suffix}`,
      rows: ordered.map((r) => ({ Date: shortDate(String(r[dateKey])), [metricLabel]: formatValue(r[valueKey], money) })),
    };
  }

  const dates = [...new Set(rows.map((r) => String(r[dateKey])))].sort().reverse();
  const entities = [...new Set(rows.map((r) => String(r[dimension])))];
  const cell = new Map<string, unknown>();
  for (const r of rows) cell.set(`${r[dimension]}|${r[dateKey]}`, r[valueKey]);

  if (entities.length <= 8) {
    // Dates down, entities across.
    return {
      title: `${metricLabel} by ${entLabel} by day${suffix}`,
      rows: dates.map((d) => {
        const out: Record<string, string | number> = { Date: shortDate(d) };
        for (const e of entities) out[entityLabel(dimension, e)] = formatValue(cell.get(`${e}|${d}`), money);
        return out;
      }),
    };
  }
  // Entities down, dates across.
  return {
    title: `${metricLabel} by ${entLabel} by day${suffix}`,
    rows: entities.map((e) => {
      const out: Record<string, string | number> = { [entLabel]: entityLabel(dimension, e) };
      for (const d of dates) out[shortDate(d)] = formatValue(cell.get(`${e}|${d}`), money);
      return out;
    }),
  };
}

/** "last 7 days" / "yesterday" / "same day last week" / "MTD" from a call's dateRange, for the code title. */
export function windowLabelOf(dateRange: unknown): string | null {
  const dr = dateRange as
    | { lastNDays?: number; mtd?: boolean; offsetPeriods?: number; offsetDays?: number; calendarMonths?: number; offsetMonths?: number }
    | null
    | undefined;
  if (!dr) return null;
  if (dr.mtd) return "MTD";
  if (dr.calendarMonths) {
    const base = dr.calendarMonths === 1 ? "last complete month" : `last ${dr.calendarMonths} complete months`;
    return dr.offsetMonths ? `${base}, ${dr.offsetMonths} month${dr.offsetMonths === 1 ? "" : "s"} earlier` : base;
  }
  // Same arithmetic as metric-tool's shiftDaysOf: whole periods + days.
  const shift = (dr.offsetPeriods ?? 0) * (dr.lastNDays ?? 0) + (dr.offsetDays ?? 0);
  if (dr.lastNDays === 1 && shift === 7) return "same day last week";
  if (dr.lastNDays === 1) return shift ? `${shift} days before yesterday` : "yesterday";
  if (dr.lastNDays) return shift ? `last ${dr.lastNDays} days, ${shift} days earlier` : `last ${dr.lastNDays} days`;
  return null;
}
