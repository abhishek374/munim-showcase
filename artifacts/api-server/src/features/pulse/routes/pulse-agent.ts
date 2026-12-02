/**
 * Pulse Agent API
 * Pattern-matches a natural-language prompt against the semantic layer
 * and returns a ReportDraft + agent reasoning (MLP — no live LLM).
 *
 * The drawer's fallback behind the agent's draft_pulse tool (agent
 * write-tools spec §3): both emit the one ReportDraft shape
 * (metrics-registry.ts), and the preview is REAL — one executor call over
 * the draft's metrics (draft-pulse.ts draftPreviewData), null when the data
 * service backs none of them. The random preview arrays are gone.
 */
import { Router } from "express";
import { SEMANTIC_LAYER } from "../../ask/semantic-layer/schema.js";
import type { ReportDraft } from "../../ask/semantic-layer/metrics-registry.js";
import { draftPreviewData } from "../../ask/draft-pulse.js";
import { executeMetricCalls } from "../../ask/metric-tool.js";

const router = Router();

interface AgentRequest {
  prompt: string;
}

/** Every pattern fills a ReportDraft plus its reasoning and filter lines. */
type GeneratedReportSpec = ReportDraft & { agentReasoning: string; filters: string[] };

export interface AgentResponse {
  spec: GeneratedReportSpec;
  confidence: "high" | "medium" | "low";
}

type AgentPattern = {
  patterns: RegExp[];
  generate: (prompt: string) => GeneratedReportSpec;
};

const AGENT_PATTERNS: AgentPattern[] = [
  {
    patterns: [/hourly|intra.?day|pacing|trading.*hour|hour.*revenue/i],
    generate: () => ({
      name: "Hourly Revenue Pacing",
      shortDescription: "Intra-day revenue vs expected curve by store — spot slippage before the day closes.",
      vizType: "line",
      grain: "store × hour",
      metrics: [
        { table: "hourly_billing", metricName: "hourly_pacing", displayLabel: "Pacing vs Curve (%)" },
        { table: "hourly_billing", metricName: "billing_gap", displayLabel: "Billing Gap" },
      ],
      filters: ["current trading day", "all active stores"],
      agentReasoning:
        "I used hourly_billing joined to stores on store_id (join: hourly_to_store), grouped by hour, compared against the 4-week same-weekday median curve — this matches the R2 trading-alert pattern. A line chart best shows cumulative pacing drift over the day.",
      cadence: "exception",
      scheduleDescription: "Intra-day — refreshes every hour during trading window (10 am–9 pm)",
      triggerRule: "Network pacing deviates >12% from curve-phased expected, AND 3+ trading hours of data, AND no alert in last 3 hours",
      fireCondition: "Cumulative pacing < 88% of expected",
    }),
  },
  {
    patterns: [/stock.*out|stockout|out.*of.*stock|cover.*day|inventory.*risk|reorder/i],
    generate: () => ({
      name: "Stockout Risk Monitor",
      shortDescription: "SKUs with <7 days cover across all stores — daily working-capital alert.",
      vizType: "table",
      grain: "store × SKU",
      metrics: [
        { table: "v4_inventory_snapshot", metricName: "stockouts_on_sellers", displayLabel: "Stock-outs on Sellers" },
        { table: "v4_inventory_snapshot", metricName: "days_of_cover", displayLabel: "Cover Days" },
        { table: "v4_inventory_current", metricName: "capital_in_stock", displayLabel: "Capital in Stock" },
      ],
      filters: ["cover_days <= 7", "units_on_hand > 0"],
      agentReasoning:
        "I used the Inventory & Cash board's own registry metrics on the v4 inventory snapshot (stockouts_on_sellers, days_of_cover, capital_in_stock), filtered to SKUs with cover ≤ 7 days and stock still on hand. A table format is best for actionable reorder lists — the owner needs SKU name, store, and urgency in a scannable format.",
      cadence: "daily",
      scheduleDescription: "Daily at 7:00 am (before morning brief)",
      triggerRule: "Always sends when at least one SKU has cover_days < 7",
      fireCondition: "Any fast-mover (avg_daily_velocity > 1) with cover_days < 7",
    }),
  },
  {
    patterns: [/dead.*stock|aging|slow.*mov|stuck.*cash|cash.*stuck|frozen|90.*day|60.*day/i],
    generate: () => ({
      name: "Dead Stock & Frozen Cash",
      shortDescription: "SKUs with no sale in 90+ days — working capital trapped on shelves by store.",
      vizType: "bar",
      grain: "store × SKU × aging bucket",
      metrics: [
        { table: "v4_inventory_snapshot", metricName: "dead_stock_value", displayLabel: "Dead Stock Value (₹)" },
        { table: "v4_inventory_current", metricName: "capital_in_stock", displayLabel: "Total Inventory Value" },
      ],
      filters: ["past the SKU's ageing floor (evergreen 60d / occasion 30d) and not moving"],
      agentReasoning:
        "I used the Inventory & Cash board's dead_stock_value and capital_in_stock registry metrics on the v4 inventory snapshot — the same dead-stock rule the board tile applies. A bar chart grouped by store shows where the most cash is frozen — aligns with the R5 stock-and-cash working-capital framing.",
      cadence: "bi-weekly",
      scheduleDescription: "Tuesday + Friday at 8:00 am alongside R5 Stock & Cash",
      triggerRule: "Always sends; escalate when dead stock > 15% of total inventory value",
      fireCondition: "dead_stock_value / inventory_value_total > 0.15",
    }),
  },
  {
    patterns: [/category|which.*category|best.*category|category.*perform|stationery|candle|decor|bag|card/i],
    generate: () => ({
      name: "Category Performance vs Baseline",
      shortDescription: "Week-on-week category sales vs own 4-week median — spots emerging winners and laggards.",
      vizType: "bar",
      grain: "category-week",
      metrics: [
        { table: "order_lines", metricName: "category_sales", displayLabel: "Category Sales (₹)" },
      ],
      filters: ["trailing 7 days vs prior 4-week median, by category"],
      agentReasoning:
        "I used order_lines joined to orders (order_line_to_order) and products (order_line_to_product), grouped by category and week. A bar chart with baseline comparison shows which categories are pulling ahead or falling behind — matches the R4 weekly review category section.",
      cadence: "weekly",
      scheduleDescription: "Monday at 8:00 am as part of Weekly Review",
      triggerRule: "Always sends; highlight any category >15% below its own 4-week median",
      fireCondition: "Category sales < 85% of 4-week same-weekday median",
    }),
  },
  {
    patterns: [/sell.through|drop.*perform|range.*perform|how.*range|drop.*pct|clearance/i],
    generate: () => ({
      name: "Drop Sell-Through Tracker",
      shortDescription: "Live sell-through % by drop and store — reorder triggers and stuck-cash flags.",
      vizType: "bar",
      grain: "drop × SKU × store",
      metrics: [
        { table: "drop_sellthrough", metricName: "sell_through_by_drop", displayLabel: "Sell-Through %" },
        { table: "v4_inventory_snapshot", metricName: "dead_stock_value", displayLabel: "Cash at Risk" },
      ],
      filters: ["active drops only"],
      agentReasoning:
        "I used drop_sellthrough (each drop's latest drop × store × SKU position) for sell_through_by_drop, with the board's dead_stock_value for the cash side. A bar chart grouped by store inside each drop shows which stores are converting the range and which need placement or promotional intervention — matches the R6 drop-performance pattern.",
      cadence: "post-event",
      scheduleDescription: "Day 10 + day 21 of each active drop cycle",
      triggerRule: "Fires on day 10 (reorder window) and day 21 (markdown decision point) of any active drop",
      fireCondition: "Active drop reaches day 10 or day 21",
    }),
  },
  {
    patterns: [/campaign.*result|whatsapp.*result|message.*lift|holdout|attribution|roi.*campaign|campaign.*roi/i],
    generate: () => ({
      name: "Campaign Attribution Summary",
      shortDescription: "Treated vs holdout purchase rate, incremental lift, and ROI — with match rate transparency.",
      vizType: "stat_card",
      grain: "campaign × recipient segment",
      metrics: [
        { table: "campaigns", metricName: "incremental_lift_pp", displayLabel: "Incremental Lift (pp)" },
        { table: "campaigns", metricName: "incremental_revenue", displayLabel: "Incremental Revenue (₹)" },
        { table: "campaigns", metricName: "roi", displayLabel: "ROI (×)" },
        { table: "campaigns", metricName: "campaign_match_rate", displayLabel: "Campaign Match Rate (% recipients linked to billing)" },
      ],
      filters: ["T+7 from campaign sent_date"],
      agentReasoning:
        "I used campaigns joined to orders (order_to_campaign) with a holdout comparison — treated_purchase_rate vs holdout_purchase_rate. campaign_match_rate (the % of recipients matched to a billing record) is always included alongside incremental_revenue because offline attribution is never clean; stating it is what makes the revenue figure defensible. Matches the R7 campaign-result pattern exactly.",
      cadence: "post-event",
      scheduleDescription: "T+7 days after each campaign send",
      triggerRule: "Fires automatically 7 days after campaign sent_date",
      fireCondition: "Campaign reaches T+7 from sent_date",
    }),
  },
  {
    patterns: [/phone.*capture|capture.*rate|contact.*rate|customer.*data.*quality|match.*rate/i],
    generate: () => ({
      name: "Phone Capture Rate by Store",
      shortDescription: "Weekly phone capture % per store — directly affects campaign attribution quality.",
      vizType: "bar",
      grain: "store-week",
      metrics: [
        { table: "v4_customer_day", metricName: "identified_visits", displayLabel: "Identified (phone-captured) Visits" },
      ],
      filters: ["trailing 7 days", "alert if drop >10pp week-on-week"],
      agentReasoning:
        "There is no per-bill phone-capture flag in the data (orders.phone_capture_rate was never computable), so I used v4_customer_day.identified_visits — visits linked to a known customer — as the measurable proxy, by week. A bar chart sorted descending makes it easy to spot which stores are falling behind. This matters because identification caps campaign attribution quality — a drop at one store means that store's incremental revenue figures will be understated.",
      cadence: "weekly",
      scheduleDescription: "Monday at 8:00 am alongside Weekly Review",
      triggerRule: "Always sends; escalate any store that dropped >10pp week-on-week",
      fireCondition: "Any store capture rate drop > 10pp vs prior week",
    }),
  },
  {
    patterns: [/morning|daily.*brief|briefing|daily.*summary|7.30|anchor/i],
    generate: () => ({
      name: "Custom Morning Brief",
      shortDescription: "Daily snapshot of network sales, bills, AOV, and store outliers — tailored threshold.",
      vizType: "stat_card",
      grain: "store-day",
      metrics: [
        { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Network Sales" },
        { table: "v4_trading_day", metricName: "bills", displayLabel: "Network Bills" },
        { table: "v4_trading_day", metricName: "avg_bill_value", displayLabel: "Average Bill Value" },
      ],
      filters: ["yesterday vs same-weekday 4-week median"],
      agentReasoning:
        "I used v4_trading_day at store-day grain (net_sales, bills, avg_bill_value), compared against its weekday-matched baseline — this is the R1 morning brief pattern. Stat cards give the owner at-a-glance network health without requiring chart reading.",
      cadence: "daily",
      scheduleDescription: "Daily at 7:30 am",
      triggerRule: "Always sends. Escalate 'Needs you' when store >15% below weekday baseline OR below for 3+ consecutive days",
      fireCondition: "Always",
    }),
  },
];

const FALLBACK_PATTERN: AgentPattern = {
  patterns: [],
  generate: (prompt: string) => ({
    name: "Custom Metric",
    shortDescription: `Agent-generated metric based on: "${prompt.slice(0, 80)}${prompt.length > 80 ? "…" : ""}"`,
    vizType: "table",
    grain: "store-day",
    metrics: [
      { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Daily Sales" },
      { table: "v4_trading_day", metricName: "bills", displayLabel: "Daily Bills" },
    ],
    filters: [],
    agentReasoning:
      "I matched this request to the v4_trading_day table (the broadest starting point in the semantic layer). The table view is the safest default — it shows raw numbers the admin can inspect before choosing a visualization. I've flagged this as low confidence: refine the prompt with specific metrics, stores, or time windows to get a more targeted result.",
    cadence: "daily",
    scheduleDescription: "Configure schedule after reviewing the preview",
    triggerRule: "Set threshold after reviewing preview data",
    fireCondition: "To be configured",
  }),
};

/**
 * The drawer's draft for a prompt: the matched pattern's ReportDraft with a
 * REAL preview — one executor call over its metrics (never random). The
 * executor is a parameter so tests need no data service.
 */
export async function draftForPrompt(prompt: string, execute: typeof executeMetricCalls = executeMetricCalls): Promise<AgentResponse> {
  const matched = AGENT_PATTERNS.find((p) => p.patterns.some((re) => re.test(prompt)));
  const pattern = matched ?? FALLBACK_PATTERN;
  const generated = pattern.generate(prompt);
  const previewData = await draftPreviewData(generated, execute).catch(() => null);
  return { spec: { ...generated, previewData }, confidence: matched ? "high" : "low" };
}

router.post("/", async (req, res) => {
  const { prompt } = req.body as AgentRequest;

  if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
    return res.status(400).json({ error: "prompt is required" });
  }

  return res.json(await draftForPrompt(prompt));
});

// GET /api/pulse-agent/semantic-layer — expose the schema for debugging
router.get("/semantic-layer", (_req, res) => {
  res.json(SEMANTIC_LAYER);
});

export default router;
