/**
 * Virtual dimensions — groupable dimensions the executor materialises that
 * are NOT columns of the underlying table. Three kinds exist today:
 *
 *  - derived: computed from a column every dated table has ("month" and
 *    "week" — the Saturday week-ending date — from the date column);
 *  - row-subset: real data hiding in a mixed-grain table's row structure
 *    ("channel" on agg_trading_day = the grain_level='channel' rows, whose
 *    channel name sits in store_id);
 *  - rule-derived categorical: a business classification computed at runtime
 *    from the table's own rows by a pure function in data-service
 *    virtual_dims/<domain>.py ("customer_type" fresh/repeat on v4_customer_day from
 *    dim_customer.first_purchase_date, itself derived from the visit fact). This is where a NEW custom
 *    dimension goes: a metric is a number, anything categorical is a
 *    dimension, and the rule lives here + virtual_dims/<domain>.py — never inside one
 *    metric's function (web_flow's new_vs_returning is the anti-pattern:
 *    metric-local, so no other metric can split by it).
 *
 * This list is the PLANNER-facing half; the executable half is
 * `_VIRTUAL_DIMS` in data-service main.py and the derived date dimensions
 * (`month`, `week`) in metric_sql.run_simple, whose one rule for which
 * Saturday a day belongs to lives in virtual_dims/dates.py — keep them in
 * step when adding an entry. Rendered into the planner prompt by
 * virtualDimensionsBlock() so the planner's search space always names what
 * the executor can actually do (the earlier hand-written prose once
 * advertised ["month","channel"] before channel existed — the model then
 * honestly reported it couldn't split by channel).
 */
import { legacyOr } from "./brand-overlay.js";
import { brandProxy } from "../../../lib/brand-context.js";

export interface VirtualDimension {
  name: string;
  /**
   * SEMANTIC-LAYER table key (what the planner emits and resolveSpec
   * receives — e.g. "v4_trading_day"), NOT the physical data-service table
   * ("agg_trading_day") that _VIRTUAL_DIMS keys on. Naming the physical
   * table here made isVirtualDimension never match and the planner advertise
   * an unknown table (1-Sep). null = available on every table that
   * qualifies (see `meaning`).
   */
  table: string | null;
  meaning: string;
  /** Exhaustive value list, when small enough to teach the model. */
  values?: string[];
  /** Set in code (a plan rewrite), never offered to the planner: left out of virtualDimensionsBlock. */
  codeOnly?: boolean;
}

/** Per brand (multi-brand): the prose differs between the demo and a brand (legacyOr). */
export const VIRTUAL_DIMENSIONS: VirtualDimension[] = brandProxy((): VirtualDimension[] => [
  {
    name: "month",
    table: null,
    meaning:
      'calendar month ("YYYY-MM") derived from the table\'s date column — available on EVERY dated table. Use for monthly rollups ("last 12 months, month by month"), freely combined with other dimensions and dateRange windows ({"lastNDays": 365}). Month values also work as filters ({"column":"month","op":"eq","value":"2026-08"}).',
  },
  {
    name: "week",
    table: null,
    meaning:
      'the week ENDING on Saturday, labelled with that Saturday\'s date ("YYYY-MM-DD", so it sorts in calendar order) — derived from the table\'s date column and available on EVERY dated table. This is the SAME week boundary the published weekly tables use (agg_customer_week.week_ending), so a weekly rollup here and that table name the same bucket. Use it for ANY "by week" / "week by week" / "weekly" / "week on week" ask instead of fetching a day series and adding the days up yourself. Freely combined with other dimensions (weekly net sales by store = "dimension": ["week","store_id"]), with dateRange windows ({"lastNDays": 56} for 8 weeks), with offsetDays baseline twins, and usable as a filter ({"column":"week","op":"eq","value":"' + legacyOr("2026-08-08", "<a Saturday, YYYY-MM-DD>") + '"}). PARTIAL WEEKS ARE REAL: a row is bucketed by its own date before the window is applied, so a window whose edge falls mid-week returns that week with only the days the window contains — an 8-week window that does not start on a Sunday comes back as NINE rows, the first and last partial. When that happens, say which weeks are partial rather than comparing them as if they were full weeks.',
  },
  {
    // batch-1 a18 (5-Oct-2026): "the last N weeks" is N 7-day blocks ending on
    // the latest data day. Set by a plan rewrite (metric-tool.ts
    // rollingWeekCall) when a "week" call runs over a whole number of weeks
    // and the question does not ask for calendar weeks; data service
    // metric_sql.WEEK_7D. Not in the planner prompt (no prompt change).
    name: "week_7d",
    table: null,
    codeOnly: true,
    meaning: "the 7-day block ending on the window's last day (the latest data day), labelled with the block's last day (\"YYYY-MM-DD\").",
  },
  {
    name: "channel",
    table: "v4_trading_day",
    meaning:
      "sales channel from the pre-summed channel-grain rows. Grouping or filtering by it automatically switches the call onto those rows (the usual grain_level='store' pinning is handled for you — do NOT add a grain_level filter yourself). Combine with month for a monthly per-channel split.",
    values: ["STORES", "web"],
  },
  {
    name: "customer_type",
    table: "v4_customer_day",
    meaning:
      "fresh = the visit is that customer's FIRST-EVER transaction date; repeat = any later visit by the same customer. Read from dim_customer.first_purchase_date, which the data publish step derives as min(date) per customer over the whole visit fact, so it is safe inside any dateRange window — the answer never depends on how much history the window happens to include. Use it to split identified_sales / identified_customers into fresh vs repeat share, or filter to one side ({\"column\":\"customer_type\",\"op\":\"eq\",\"value\":\"repeat\"}). " +
        legacyOr(
          "Covers IDENTIFIED (loyalty-linked) customers only",
          "A customer who is fresh on one day and repeat on a later day of the same window is counted in BOTH groups, so fresh + repeat customer counts are not the window's distinct customers. Covers IDENTIFIED customers only (orders that carry a customer id)",
        ) +
        " — always state that the unidentified remainder of sales is not in this split.",
    values: ["fresh", "repeat"],
  },
], []);

/** Whether `name` is a virtual dimension usable on `table`. The executor is
 *  the final authority (a table with no date column still 400s "month"
 *  cleanly) — this only keeps resolveSpec's declared-dimension check from
 *  rejecting what the executor can materialise. */
export function isVirtualDimension(table: string, name: string): boolean {
  return VIRTUAL_DIMENSIONS.some((d) => d.name === name && (d.table === null || d.table === table));
}

/** The planner-prompt block naming every virtual dimension. */
export function virtualDimensionsBlock(): string {
  const lines = VIRTUAL_DIMENSIONS.filter((d) => !d.codeOnly).map((d) => {
    const scope = d.table ? `on table "${d.table}"` : "on every dated table";
    const values = d.values ? ` Values: ${d.values.map((v) => `"${v}"`).join(", ")}.` : "";
    return `- "${d.name}" (${scope}): ${d.meaning}${values}`;
  });
  return [
    "VIRTUAL DIMENSIONS — usable as dimensions/filters even though they are not",
    "listed among a table's columns (the executor materialises them):",
    ...lines,
  ].join("\n");
}
