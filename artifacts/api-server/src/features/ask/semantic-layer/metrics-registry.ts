/**
 * Munim Metrics Registry
 * Encodes the registered report types: R1–R7 from the owner-report-templates
 * spec, plus R8 (Store Scorecard) and R9 (Profit per store) — per-store
 * daily tables.
 * Each entry is a structured config object — factory defaults for the Pulse Config admin UI.
 */

export type VizType = "line" | "bar" | "stat_card" | "table";
export type Cadence = "daily" | "weekly" | "exception" | "bi-weekly" | "post-event";
export type ReportStatus = "enabled" | "disabled";

export interface MetricRef {
  table: string;
  metricName: string;
  displayLabel: string;
}

export interface ReportSpec {
  id: string;
  name: string;
  shortDescription: string;
  cadence: Cadence;
  scheduleDescription: string; // human-readable schedule
  triggerRule: string;
  fireCondition: string;
  metrics: MetricRef[];
  vizType: VizType;
  grain: string;
  status: ReportStatus;
  priorityOrder: number; // build order from the spec (1 = highest)
  agentGenerated?: boolean; // true for tiles created by the AI agent
  pendingSchedule?: boolean; // true for newly accepted agent tiles
}

/**
 * A report spec that is not (yet) a Pulse Config tile — the ONE shape the
 * Pulse Config drawer's regex route (routes/pulse-agent.ts), the agent's
 * draft_pulse tool (features/ask/draft-pulse.ts) and chat all emit
 * (agent write-tools spec §3.2 step 5). POST /pulse-config accepts it
 * (validateNewTile reads the ReportSpec fields and ignores the rest).
 */
export type ReportDraft = Omit<ReportSpec, "id" | "status" | "priorityOrder"> & {
  /** HH:MM — when the pulse sends, parsed from the ask ("every morning at 9" → "09:00"); absent = the pulse default. */
  sendTime?: string | null;
  /** Human-readable filter lines ("cover_days <= 7"). */
  filters?: string[];
  /** Real numbers for the preview — never random. Rows for table/bar/line, a label → value map for a stat card. */
  previewData?: unknown;
  /** Why this draft — the drawer's "Agent reasoning". */
  agentReasoning?: string;
  /** R1…R9 when a registered report covers the ask. */
  registryId?: string | null;
  /** The executable plan whose results fill the card (refreshable). */
  metricCalls?: unknown[];
};

export const METRICS_REGISTRY: Record<string, ReportSpec> = {
  R1: {
    id: "R1",
    name: "Morning Brief",
    shortDescription: "Daily anchor report — sales, bills, AOV, and store outliers vs weekday baseline.",
    cadence: "daily",
    scheduleDescription: "Daily at 7:30 am",
    triggerRule: "Always sends. Escalate 'Needs you' when a store is >15% below its weekday baseline OR below baseline for 3+ consecutive days.",
    fireCondition: "Always",
    // v4 refs (8-Sep): the legacy `orders` entity (sales_daily.csv) is gone;
    // report-renderer.ts keys its data bundle on these table/metric names.
    metrics: [
      { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Network Sales" },
      { table: "v4_trading_day", metricName: "bills", displayLabel: "Network Bills" },
      { table: "v4_trading_day", metricName: "avg_bill_value", displayLabel: "Average Bill Value" },
      { table: "v4_trading_day", metricName: "mtd_sales", displayLabel: "MTD vs Target" },
    ],
    vizType: "stat_card",
    grain: "store-day",
    status: "enabled",
    priorityOrder: 1,
  },

  R2: {
    id: "R2",
    name: "Trading Alert",
    shortDescription: "Intra-day exception only — fires when network pacing deviates >12% from the curve-phased weekday target.",
    cadence: "exception",
    scheduleDescription: "Exception only — max 2/day, never before 12 pm",
    triggerRule: "Network pace deviates >12% from weekday-matched curve AND at least 3 trading hours of data exist AND no alert sent in the last 3 hours. Consecutive weak hours produce ONE message, never one per hour.",
    fireCondition: "Network pacing < 88% of curve-phased expected revenue",
    metrics: [
      { table: "hourly_billing", metricName: "hourly_pacing", displayLabel: "Intra-day Pacing vs Curve" },
      { table: "hourly_billing", metricName: "billing_gap", displayLabel: "Billing Gap by Store" },
    ],
    vizType: "line",
    grain: "store × hour",
    status: "enabled",
    priorityOrder: 5,
  },

  R3: {
    id: "R3",
    name: "Close of Day",
    shortDescription: "Evening wrap — daily close summary with best/weakest hour and tomorrow's look-ahead. Alternative to R1, not additive.",
    cadence: "daily",
    scheduleDescription: "Daily at 9:45 pm (opt-in, mutually exclusive with R1 by default)",
    triggerRule: "Always sends if enabled. Default: disabled — owner must opt in.",
    fireCondition: "Enabled only if owner opts out of R1",
    metrics: [
      { table: "orders", metricName: "daily_sales", displayLabel: "Day Close — Network Sales" },
      { table: "hourly_billing", metricName: "hourly_pacing", displayLabel: "Best & Weakest Hour" },
      { table: "inventory_snapshot", metricName: "stockout_risk_skus", displayLabel: "Stockout Risk SKUs for Tomorrow" },
    ],
    vizType: "bar",
    grain: "store-day + hourly breakdown",
    status: "disabled",
    priorityOrder: 6,
  },

  R4: {
    id: "R4",
    name: "Weekly Review",
    shortDescription: "Monday morning deep-dive — full store league table, category breakdown, drop status, campaign summary.",
    cadence: "weekly",
    scheduleDescription: "Monday at 8:00 am",
    triggerRule: "Always sends on Monday morning.",
    fireCondition: "Always — Monday 8:00 am",
    metrics: [
      { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Week Sales vs Prior Week" },
      { table: "v4_trading_day", metricName: "bills", displayLabel: "Week Bills" },
      { table: "v4_trading_day", metricName: "avg_bill_value", displayLabel: "AOV Week" },
      { table: "order_lines", metricName: "category_sales", displayLabel: "Category Performance" },
      { table: "drop_sellthrough", metricName: "sell_through_by_drop", displayLabel: "Active Drop Sell-Through" },
      { table: "campaigns", metricName: "incremental_revenue", displayLabel: "Campaign Incremental Revenue" },
    ],
    vizType: "bar",
    grain: "store-week + category-week",
    status: "enabled",
    priorityOrder: 3,
  },

  R5: {
    id: "R5",
    name: "Stock & Cash",
    shortDescription: "Bi-weekly working-capital view — inventory value, cover days, dead stock, stockout risk, open POs.",
    cadence: "bi-weekly",
    scheduleDescription: "Tuesday + Friday at 8:00 am",
    triggerRule: "Always sends on Tuesday and Friday mornings.",
    fireCondition: "Always — Tue + Fri 8:00 am",
    metrics: [
      // v4 refs (8-Sep): the legacy inventory_snapshot entity (inventory.csv)
      // is gone; these are the Inventory & Cash board's own metrics.
      { table: "v4_inventory_current", metricName: "capital_in_stock", displayLabel: "Total Inventory Value" },
      { table: "v4_inventory_snapshot", metricName: "days_of_cover", displayLabel: "Network Cover Days" },
      { table: "v4_inventory_snapshot", metricName: "dead_stock_value", displayLabel: "Dead Stock" },
      { table: "v4_inventory_snapshot", metricName: "stockouts_on_sellers", displayLabel: "Stock-outs on Sellers" },
    ],
    vizType: "table",
    grain: "store × SKU (snapshot)",
    status: "enabled",
    priorityOrder: 2,
  },

  R6: {
    id: "R6",
    name: "Drop Performance",
    shortDescription: "Drop health at day 10 and day 21 — sell-through pace, reorder triggers, and stuck cash flagging.",
    cadence: "post-event",
    scheduleDescription: "Day 10 + day 21 of each product drop cycle",
    triggerRule: "Fires automatically on day 10 and day 21 of any active drop. Day 10 = reorder window; day 21 = markdown decision point.",
    fireCondition: "Active drop reaches day 10 or day 21 of its cycle",
    metrics: [
      { table: "drop_sellthrough", metricName: "sell_through_by_drop", displayLabel: "Drop Sell-Through %" },
      { table: "v4_inventory_snapshot", metricName: "stockouts_on_sellers", displayLabel: "SKUs to Reorder (>70% sold)" },
      { table: "v4_inventory_snapshot", metricName: "dead_stock_value", displayLabel: "Stuck Cash (<20% sold)" },
    ],
    vizType: "bar",
    grain: "drop × SKU × store",
    status: "enabled",
    priorityOrder: 4,
  },

  R7: {
    id: "R7",
    name: "Campaign Result",
    shortDescription: "T+7 post-campaign attribution — holdout lift, incremental revenue, ROI, and match rate transparency.",
    cadence: "post-event",
    scheduleDescription: "T+7 days after any campaign send",
    triggerRule: "Fires 7 days after a campaign's sent_date. Always reports match_rate alongside attributed revenue — never omit it.",
    fireCondition: "Campaign reaches T+7 from sent_date",
    metrics: [
      { table: "campaigns", metricName: "incremental_lift_pp", displayLabel: "Incremental Lift (pp vs holdout)" },
      { table: "campaigns", metricName: "incremental_revenue", displayLabel: "Incremental Revenue (₹)" },
      { table: "campaigns", metricName: "roi", displayLabel: "Campaign ROI (×)" },
      { table: "campaigns", metricName: "campaign_match_rate", displayLabel: "Campaign Match Rate (% recipients linked to billing)" },
    ],
    vizType: "stat_card",
    grain: "campaign × recipient segment",
    status: "enabled",
    priorityOrder: 6,
  },
  R8: {
    id: "R8",
    name: "Store Scorecard",
    shortDescription: "Every store in one table — yesterday's sales and % vs weekday baseline, one row per store.",
    cadence: "daily",
    scheduleDescription: "Daily at 8:00 am",
    triggerRule: "Always sends. One row per store, ranked by sales, each vs its weekday baseline — the full network at a glance.",
    fireCondition: "Always",
    metrics: [
      { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Network Sales" },
      { table: "v4_trading_day", metricName: "bills", displayLabel: "Network Bills" },
    ],
    vizType: "table",
    grain: "store-day",
    status: "enabled",
    priorityOrder: 8,
  },
  R9: {
    id: "R9",
    name: "Profit per store",
    shortDescription:
      "Every store in one table — yesterday's gross profit, % vs weekday baseline, margin %, and a 7-day trend, one row per store.",
    cadence: "daily",
    scheduleDescription: "Daily at 8:00 am",
    triggerRule: "Always sends. One row per store, ranked by gross profit, each vs its own weekday-matched profit baseline.",
    fireCondition: "Always",
    // No network-level tiles: this table stands alone (card-shape standard —
    // table default, no stat band above it). Rows come from grain
    // "store-day-profit" (report-renderer.ts), the SAME v4 agg_trading_day
    // gross_profit_inr/baseline_profit_inr columns as
    // v4_trading_day.gross_profit / .baseline_profit in the semantic layer —
    // one computation, never re-derived a second way for the pulse card.
    metrics: [],
    vizType: "table",
    grain: "store-day-profit",
    status: "enabled",
    priorityOrder: 9,
  },
};

export function getRegistryList(): ReportSpec[] {
  return Object.values(METRICS_REGISTRY).sort((a, b) => a.priorityOrder - b.priorityOrder);
}
