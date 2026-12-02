/**
 * GENERATED FILE — do not hand-edit. Source: data/v3/business_targets.parquet
 * Regenerate: pnpm --filter @workspace/api-server run gen:targets
 */

export interface BusinessTarget {
  target_key: string;
  metric_table: string;
  metric_name: string;
  comparator: "lte" | "gte" | "lt" | "gt" | "eq" | "band";
  value: number;
  value_high: number | null;
  unit: string;
  scope: string;
  description: string;
}

export const BUSINESS_TARGETS: Record<string, BusinessTarget> = {
  "mtd_pace_watch_pct": {
    "target_key": "mtd_pace_watch_pct",
    "metric_table": "v4_trading_day",
    "metric_name": "mtd_pace",
    "comparator": "lt",
    "value": 90,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Below this MTD pace is watch status"
  },
  "mtd_pace_attention_pct": {
    "target_key": "mtd_pace_attention_pct",
    "metric_table": "v4_trading_day",
    "metric_name": "mtd_pace",
    "comparator": "lt",
    "value": 80,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Below this MTD pace needs attention"
  },
  "cover_days_target_band": {
    "target_key": "cover_days_target_band",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "days_of_cover",
    "comparator": "band",
    "value": 55,
    "value_high": 65,
    "unit": "days",
    "scope": "network",
    "description": "Network days-of-cover target band; also the baseline for v4_inventory_current.capital_in_stock"
  },
  "aged_stock_max_pct": {
    "target_key": "aged_stock_max_pct",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "aged_pct",
    "comparator": "lte",
    "value": 10,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Aged (60+ day) stock target ceiling; also the baseline for v4_inventory_current.aged_stock_value"
  },
  "avg_stock_age_max_days": {
    "target_key": "avg_stock_age_max_days",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "avg_stock_age_days",
    "comparator": "lte",
    "value": 60,
    "value_high": null,
    "unit": "days",
    "scope": "network",
    "description": "Value-weighted average stock age target ceiling — the 60-day evergreen refresh cadence premise; same figure as DEAD_MIN_SHELF_DAYS in data-service/v3.py"
  },
  "frozen_capital_max_pct": {
    "target_key": "frozen_capital_max_pct",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "frozen_capital",
    "comparator": "lte",
    "value": 8,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Frozen-capital target ceiling as a percent of stock"
  },
  "stockout_rate_max_pct": {
    "target_key": "stockout_rate_max_pct",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "stockout_rate",
    "comparator": "lte",
    "value": 2,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Stock-out-rate target ceiling; also the baseline for v4_inventory_snapshot.stockouts_on_sellers"
  },
  "inventory_to_sales_band": {
    "target_key": "inventory_to_sales_band",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "inventory_to_sales_index",
    "comparator": "band",
    "value": 70,
    "value_high": 130,
    "unit": "index",
    "scope": "network",
    "description": "+/-30% band around index=100 (100 = inventory share matches sales share)"
  },
  "gmroi_min": {
    "target_key": "gmroi_min",
    "metric_table": "v4_inventory_snapshot",
    "metric_name": "gmroi",
    "comparator": "gte",
    "value": 2,
    "value_high": null,
    "unit": "ratio",
    "scope": "network",
    "description": "GMROI target floor"
  },
  "campaign_roi_breakeven": {
    "target_key": "campaign_roi_breakeven",
    "metric_table": "campaigns",
    "metric_name": "roi",
    "comparator": "gte",
    "value": 1,
    "value_high": null,
    "unit": "x",
    "scope": "network",
    "description": "Campaign ROI breakeven; also the baseline for campaigns.cost_per_incremental_rupee (inverse framing: below 1.0 is profitable)"
  },
  "campaign_roi_whatsapp_target": {
    "target_key": "campaign_roi_whatsapp_target",
    "metric_table": "campaigns",
    "metric_name": "roi",
    "comparator": "gte",
    "value": 2,
    "value_high": null,
    "unit": "x",
    "scope": "network",
    "description": "Stretch ROI target for WhatsApp sends"
  },
  "campaign_lift_meaningful_pp": {
    "target_key": "campaign_lift_meaningful_pp",
    "metric_table": "campaigns",
    "metric_name": "incremental_lift_pp",
    "comparator": "gt",
    "value": 1.5,
    "value_high": null,
    "unit": "pp",
    "scope": "network",
    "description": "Lift above this is considered meaningful for this audience"
  },
  "campaign_match_rate_band": {
    "target_key": "campaign_match_rate_band",
    "metric_table": "campaigns",
    "metric_name": "campaign_match_rate",
    "comparator": "band",
    "value": 40,
    "value_high": 70,
    "unit": "%",
    "scope": "network",
    "description": "Typical Indian retail campaign match-rate range"
  },
  "campaign_delivery_rate_band": {
    "target_key": "campaign_delivery_rate_band",
    "metric_table": "campaigns",
    "metric_name": "delivery_rate",
    "comparator": "band",
    "value": 85,
    "value_high": 95,
    "unit": "%",
    "scope": "network",
    "description": "Typical WhatsApp/SMS delivery-rate range"
  },
  "campaign_open_rate_band": {
    "target_key": "campaign_open_rate_band",
    "metric_table": "campaigns",
    "metric_name": "open_rate",
    "comparator": "band",
    "value": 35,
    "value_high": 55,
    "unit": "%",
    "scope": "network",
    "description": "Typical Indian WhatsApp open-rate range"
  },
  "hourly_pacing_deviation_alert_pct": {
    "target_key": "hourly_pacing_deviation_alert_pct",
    "metric_table": "hourly_billing",
    "metric_name": "hourly_pacing",
    "comparator": "gt",
    "value": 12,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Deviation from the expected curve above this triggers an R2 trading alert"
  },
  "billing_gap_alert_hours": {
    "target_key": "billing_gap_alert_hours",
    "metric_table": "hourly_billing",
    "metric_name": "billing_gap",
    "comparator": "gte",
    "value": 2,
    "value_high": null,
    "unit": "hours",
    "scope": "network",
    "description": "Consecutive hours of billing gap before it is alert-worthy"
  },
  "drop_reorder_window_day": {
    "target_key": "drop_reorder_window_day",
    "metric_table": "drops",
    "metric_name": "days_into_cycle",
    "comparator": "eq",
    "value": 10,
    "value_high": null,
    "unit": "days",
    "scope": "network",
    "description": "Reorder-window milestone in a drop's cycle"
  },
  "drop_markdown_decision_day": {
    "target_key": "drop_markdown_decision_day",
    "metric_table": "drops",
    "metric_name": "days_into_cycle",
    "comparator": "eq",
    "value": 21,
    "value_high": null,
    "unit": "days",
    "scope": "network",
    "description": "Markdown-decision milestone in a drop's cycle"
  },
  "drop_sellthrough_day10_target_pct": {
    "target_key": "drop_sellthrough_day10_target_pct",
    "metric_table": "drop_sellthrough",
    "metric_name": "sell_through_by_drop",
    "comparator": "gte",
    "value": 50,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Sell-through target by day 10 of a 30-day drop cycle"
  },
  "drop_sellthrough_day21_target_pct": {
    "target_key": "drop_sellthrough_day21_target_pct",
    "metric_table": "drop_sellthrough",
    "metric_name": "sell_through_by_drop",
    "comparator": "gte",
    "value": 80,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Sell-through target by day 21 of a 30-day drop cycle"
  },
  "website_conversion_rate_min_pct": {
    "target_key": "website_conversion_rate_min_pct",
    "metric_table": "fact_web_event",
    "metric_name": "website_conversion_rate",
    "comparator": "gte",
    "value": 5.5,
    "value_high": null,
    "unit": "%",
    "scope": "web",
    "description": "Website (Pixel-observed) session-to-purchase conversion floor; below this is watch status"
  },
  "cart_to_purchase_rate_min_pct": {
    "target_key": "cart_to_purchase_rate_min_pct",
    "metric_table": "fact_web_event",
    "metric_name": "cart_to_purchase_rate",
    "comparator": "gte",
    "value": 45,
    "value_high": null,
    "unit": "%",
    "scope": "web",
    "description": "Cart-to-purchase conversion floor once a session has added to cart"
  },
  "site_uptime_min_pct": {
    "target_key": "site_uptime_min_pct",
    "metric_table": "fact_site_probe_minute",
    "metric_name": "site_uptime_pct",
    "comparator": "gte",
    "value": 99.5,
    "value_high": null,
    "unit": "%",
    "scope": "web",
    "description": "Minimum acceptable uptime across the four probed pages; trailing window"
  },
  "zero_result_search_rate_max_pct": {
    "target_key": "zero_result_search_rate_max_pct",
    "metric_table": "native_search_daily",
    "metric_name": "zero_result_search_rate",
    "comparator": "lte",
    "value": 12,
    "value_high": null,
    "unit": "%",
    "scope": "web",
    "description": "Zero-result search rate ceiling — currently breaching in the generated data (a deliberate demo of a real gap)"
  },
  "price_review_max_days": {
    "target_key": "price_review_max_days",
    "metric_table": "fact_price_change",
    "metric_name": "days_since_last_price_change",
    "comparator": "lte",
    "value": 180,
    "value_high": null,
    "unit": "days",
    "scope": "network",
    "description": "No SKU should go longer than this without a recorded price review — the markdown/cost-refresh cadence ceiling"
  },
  "input_footfall_min_daily": {
    "target_key": "input_footfall_min_daily",
    "metric_table": "v4_input_metrics",
    "metric_name": "footfall",
    "comparator": "gte",
    "value": 1000,
    "value_high": null,
    "unit": "visitors",
    "scope": "network",
    "description": "Demo default per-store daily footfall floor of 1000 visitors a day; the network row scales it by the number of stores; not scaled by store size or footprint"
  },
  "input_conversion_rate_min_pct": {
    "target_key": "input_conversion_rate_min_pct",
    "metric_table": "v4_input_metrics",
    "metric_name": "conversion_rate",
    "comparator": "gte",
    "value": 25,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Demo default conversion-rate floor for a gift and lifestyle retail store"
  },
  "input_avg_bill_min_inr": {
    "target_key": "input_avg_bill_min_inr",
    "metric_table": "v4_input_metrics",
    "metric_name": "avg_bill_value",
    "comparator": "gte",
    "value": 650,
    "value_high": null,
    "unit": "INR",
    "scope": "network",
    "description": "Demo default average-bill floor; retune once real POS baselines exist"
  },
  "input_items_per_bill_min": {
    "target_key": "input_items_per_bill_min",
    "metric_table": "v4_input_metrics",
    "metric_name": "items_per_bill",
    "comparator": "gte",
    "value": 2.3,
    "value_high": null,
    "unit": "ratio",
    "scope": "network",
    "description": "Demo default items-per-bill floor; retune once real POS baselines exist"
  },
  "input_new_sku_share_band": {
    "target_key": "input_new_sku_share_band",
    "metric_table": "v4_input_metrics",
    "metric_name": "new_sku_share",
    "comparator": "band",
    "value": 8,
    "value_high": 15,
    "unit": "%",
    "scope": "network",
    "description": "Same 8 to 15 percent band the Product Catalogue board already targets for new-SKU sales share"
  },
  "input_repeat_customer_share_min_pct": {
    "target_key": "input_repeat_customer_share_min_pct",
    "metric_table": "v4_input_metrics",
    "metric_name": "repeat_customer_share",
    "comparator": "gte",
    "value": 40,
    "value_high": null,
    "unit": "%",
    "scope": "network",
    "description": "Demo default repeat-customer revenue-share floor; network only since no per-store customer-to-visit linkage exists in the data model"
  },
  "meta_roas_breakeven": {
    "target_key": "meta_roas_breakeven",
    "metric_table": "meta_ads",
    "metric_name": "roas",
    "comparator": "gte",
    "value": 2,
    "value_high": null,
    "unit": "x",
    "scope": "network",
    "description": "Meta Ads breakeven return on ad spend on joined orders: 1 / gross margin (~51%), rounded up. Below it an adset loses money on its orders; also the baseline for meta_ads.roas"
  }
};
