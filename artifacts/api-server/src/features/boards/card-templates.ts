/**
 * Card templates — the tile grammar boards are composed from.
 *
 * Extracted from routes/boards.ts when boards moved to the database:
 * board-store.ts needs these to seed built-in boards, and boards.ts imports
 * board-store, so leaving them in the route module created an import cycle.
 */

export interface CardSpec {
  id: string;
  title: string;
  description?: string;
  metricIds: string[];
  scope: "network" | "store_all" | "region";
  vizType: "kpi" | "table" | "chart" | "comparison" | "mixed" | "actions";
}

export interface Board {
  id: string;
  slug: string;
  title: string;
  icon: string;
  description: string;
  order: number;
  isSystem: boolean;
  cards: CardSpec[];
  createdAt: string;
}

// Card templates — one per major chart/stat block across existing pages
export const CARD_TEMPLATES: CardSpec[] = [
  {
    // "What needs you today" as a standard offering: the same tile the
    // built-in boards carry, scoped to every board with an exception feed
    // (honouring the "muted out of Actions across boards" flag). Rendered by
    // pilotstore's template-bodies.tsx -> ActionsTodayTile.
    id: "needs-you-today",
    title: "What needs you today",
    description: "Exceptions across your boards, ranked by severity then rupee impact — the same rows as Actions across boards",
    metricIds: [],
    scope: "network",
    vizType: "actions",
  },
  {
    id: "network-kpis",
    title: "Network KPIs",
    description: "Total sales, bills, and avg bill vs 4-week baseline",
    metricIds: ["daily_sales", "daily_bills", "avg_bill_value"],
    scope: "network",
    vizType: "kpi",
  },
  {
    id: "network-trend",
    title: "30-Day Sales Trend",
    description: "Network sales sparkline for the last 30 days",
    metricIds: ["daily_sales"],
    scope: "network",
    vizType: "chart",
  },
  {
    id: "store-breakdown",
    title: "Store Breakdown",
    description: "Per-store pulse cards grouped by attention level",
    metricIds: ["daily_sales", "daily_bills", "mtd_sales"],
    scope: "network",
    vizType: "mixed",
  },
  {
    id: "store-comparison-table",
    title: "Store vs Store Table",
    description: "Sales/sqft, sell-through, avg bill, and attach rate across stores",
    metricIds: ["sales_per_sqft", "attach_rate", "avg_bill_value"],
    scope: "network",
    vizType: "table",
  },
  {
    id: "drop-sellthrough",
    title: "Drop Sell-Through",
    description: "SKU-level sell-through velocity by product range",
    metricIds: ["sell_through_by_drop"],
    scope: "network",
    vizType: "table",
  },
  {
    id: "inventory-aging-summary",
    title: "Inventory Aging Summary",
    description: "Cash frozen on shelves: 30d / 60d / 90d+ buckets",
    metricIds: ["inventory_value_total", "dead_stock_value"],
    scope: "network",
    vizType: "kpi",
  },
  {
    id: "inventory-by-store",
    title: "Aging by Store",
    description: "Frozen inventory value and overdue SKUs per store",
    metricIds: ["inventory_value_total"],
    scope: "network",
    vizType: "table",
  },
  {
    id: "inventory-by-category",
    title: "Aging by Category",
    description: "Which categories are slowing down",
    metricIds: ["inventory_value_total"],
    scope: "network",
    vizType: "table",
  },
  {
    id: "campaign-kpis",
    title: "Campaign Attribution KPIs",
    description: "Incremental revenue, match rate, open rate",
    metricIds: ["incremental_revenue", "campaign_match_rate"],
    scope: "network",
    vizType: "kpi",
  },
  {
    id: "campaign-holdout",
    title: "Treated vs Holdout",
    description: "Purchase rate and basket comparison for treated and holdout groups",
    metricIds: ["incremental_lift_pp"],
    scope: "network",
    vizType: "comparison",
  },
  {
    id: "campaign-timeline",
    title: "Conversion Timeline",
    description: "Day-by-day conversion curve for treated vs holdout",
    metricIds: ["incremental_revenue"],
    scope: "network",
    vizType: "chart",
  },
  {
    id: "mtd-targets",
    title: "MTD Target Pace",
    description: "Month-to-date revenue vs target per store",
    metricIds: ["mtd_sales"],
    scope: "network",
    vizType: "table",
  },
];
