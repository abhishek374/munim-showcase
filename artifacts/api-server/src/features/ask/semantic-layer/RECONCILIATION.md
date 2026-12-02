# Semantic layer ↔ real data reconciliation (Phase 0, 2026-08-16)

> **Historical record (8-Sep-2026).** The legacy CSV universe this document
> reconciles against (`data/*.csv`, `reader.py` KNOWN_TABLES, `manifest.py`) was
> retired completely. Every semantic entity now reads `data/v3` — see `v3.py`'s
> module docstring for the list of legacy table NAMES that live on as v3
> derived tables (`sku_weekly_sales`, `drop_sellthrough`, `sales_category_day`,
> `agg_customer_week`, `campaign_send`). `brand_reach`, `warehouse`, `orders`
> and `inventory_snapshot` were deleted; `campaigns` moved to `agg_campaign` /
> `campaign_send`. Nothing below is current; it is kept as the record of the
> Phase 0 decisions.

Every metric in `schema.ts`'s `SEMANTIC_LAYER` checked against the actual CSV columns the
Python data service loads (`reader.py` KNOWN_TABLES, 11 CSVs in `data/`). The TS layer was
written against an aspirational order-grain POS model; the real CSVs are mostly pre-aggregated.
This file is the source for Phase 1's `MetricSpec` entries — every row below becomes either an
executable spec or an explicit `not_computable` reason.

**Tally: 16 of 22 metrics computable** (some needing the executor extensions listed at the
bottom), **6 structurally not computable** from current data.

## Real tables (actual CSV columns, verified by reading headers)

| CSV | Grain | Columns |
|---|---|---|
| sales_daily | store × day | date, store_id, store_name, zone, gross_sales_inr, bill_count, avg_bill_inr |
| transactions | txn (with hour) | txn_id, date, hour, store_id, store_name, bill_value_inr, item_count |
| order_lines | date × store × category | date, store_id, store_name, category, sales_inr, units |
| inventory | store × SKU | sku_id, sku_name, category, store_id, store_name, qty_on_hand, days_since_last_sale, cost_price_inr, frozen_value_inr |
| drop_sellthrough | drop × SKU × store | drop_id, drop_name, sku_id, sku_name, category, store_id, store_name, units_received, units_sold, sellthrough_pct, cash_at_risk_inr |
| drops_master | drop | drop_id, drop_name, launch_date, range_end_date, status, total_skus, days_live |
| campaigns | campaign | campaign_id, campaign_name, sent_date, status, channel, recipients, matched_recipients, cost_inr, treated_count, treated_conversions, treated_revenue_inr, holdout_count, holdout_conversions, holdout_revenue_inr |
| customer_cohorts | week | week_ending, active_loyalty_base, repeat_customers, new_customers, lapsed_customers, reactivated_customers, diwali_only_cohort, rakhi_only_cohort, multi_occasion_cohort |
| sku_weekly_sales | week × SKU (network) | week_ending, sku_id, sku_name, category, units_sold |
| warehouse | day | date, fill_rate_pct, pending_transfers, oldest_pending_transfer_days, skus_awaiting_transfer |
| brand_reach | week × channel | week_ending, channel, organic_reach, followers, follower_delta, review_count, review_avg_rating, sentiment_score |

Store metadata (sqft, staff, zone, baseline) lives in `config.py` STORES, not a CSV.

## Metric-by-metric verdict

### orders → real source: sales_daily

| Metric | Verdict | Real formula |
|---|---|---|
| daily_sales | ✅ rewritten | SUM(gross_sales_inr), groupBy store_id/date |
| daily_bills | ✅ rewritten | SUM(bill_count) — NOT COUNT(order_id); no order grain exists |
| avg_bill_value | ✅ rewritten | ratio: SUM(gross_sales_inr) ÷ SUM(bill_count) |
| mtd_sales | ✅ | SUM(gross_sales_inr), dateRange = month start → latest |
| baseline | ✅ needs ext | MEDIAN(same-weekday daily totals, trailing 28d) — needs MEDIAN agg + same-weekday date matching |
| phone_capture_rate | ❌ not_computable | customer_phone_captured exists in no CSV |
| mtd_pace | ❌ not_computable (here) | monthly_target lives in the api-server DB (target table), not the data service; TS-side composition later |

### order_lines → real source: order_lines.csv

| Metric | Verdict | Real formula |
|---|---|---|
| category_sales | ✅ rewritten | SUM(sales_inr), groupBy category |
| attach_rate | ❌ not_computable | needs order-level DISTINCT order_id; order_lines.csv is category-aggregated, transactions.csv has no line items |

### stores

| Metric | Verdict | Real formula |
|---|---|---|
| sales_per_sqft | ✅ needs ext | ratio: SUM(gross_sales_inr, sales_daily) ÷ sqft (store attribute from config.py — needs store-attr denominator support) |

### campaigns → campaigns.csv (all raw columns present — better than expected)

| Metric | Verdict | Real formula |
|---|---|---|
| incremental_revenue | ✅ derived-at-load | per-row derived col: (treated_conversions/treated_count − holdout_conversions/holdout_count) × treated_count × (treated_revenue_inr/treated_conversions); then SUM |
| roi | ✅ derived-at-load | ratio: incremental_revenue_derived ÷ cost_inr |
| incremental_lift_pp | ✅ derived-at-load | treated_conversions/treated_count − holdout_conversions/holdout_count, in pp |
| campaign_match_rate | ✅ | ratio: matched_recipients ÷ recipients |

### hourly_billing → real source: transactions.csv (no expected/staff columns)

| Metric | Verdict | Reason |
|---|---|---|
| hourly_pacing | ❌ not_computable (v1) | needs expected-curve computation (historical same-weekday hourly curve) — stays endpoint-backed (/data/network/hourly) |
| billing_gap | ❌ not_computable (v1) | same — expected values are computed, not stored |

### drops → drops_master.csv

| Metric | Verdict | Real formula |
|---|---|---|
| days_into_cycle | ✅ | MAX(days_live) per drop_id (column already maintained) |

### inventory_snapshot → inventory.csv

| Metric | Verdict | Real formula |
|---|---|---|
| inventory_value_total | ✅ derived-at-load | derived col stock_value_inr = qty_on_hand × cost_price_inr; SUM |
| cover_days_network | ✅ cross-table | ratio: SUM(stock_value_inr, inventory) ÷ AVG(daily network gross_sales_inr, sales_daily) |
| dead_stock_value | ✅ needs ext | SUM(frozen_value_inr) WHERE days_since_last_sale ≥ 90 — needs operator filters (gte) |
| stockout_risk_skus | ❌ not_computable (v1) | no velocity/cover_days column; derivable later from sku_weekly_sales at network grain only |
| sell_through_by_drop | ✅ | ratio: SUM(units_sold) ÷ SUM(units_received) on drop_sellthrough, groupBy drop_id |

## Executor requirements this reconciliation discovered (feeds Phase 2 design)

1. **Operator filters** — `{column, op: "eq"|"gte"|"lte"|"in", value}`, not equality-only
   (dead_stock_value needs ≥).
2. **MEDIAN and MAX aggregations** on top of SUM/COUNT/AVG/COUNT_DISTINCT (baseline,
   days_into_cycle).
3. **Same-weekday date matching** for baseline (trailing 28d, weekday == target's weekday) —
   same logic `prior_28()` in main.py already implements; generalize, don't duplicate.
4. **Derived-at-load columns** in `DataCache` (`reader.py`): stock_value_inr (inventory),
   incremental_revenue_inr / incremental_lift_pp (campaigns) — computed once per load,
   documented in manifest.py, so the executor stays a pure mask→groupby→agg machine.
5. **Cross-table ratios** — numerator and denominator may name different tables
   (cover_days_network).
6. **Store attributes as denominator source** — sqft/staff from config.py (sales_per_sqft);
   expose stores as a virtual table in the manifest allowlist.
7. **Manifest coverage** — manifest.py documents only 5 of 11 tables; campaigns,
   customer_cohorts, sku_weekly_sales, warehouse, brand_reach need entries before the manifest
   can serve as the executor's allowlist.

## Not-computable backlog (the honest gap list, per the best-effort contract)

| Metric | What unblocks it |
|---|---|
| phone_capture_rate | POS export with per-bill phone-capture flag |
| mtd_pace | executor access to monthly targets (api-server DB) — or TS-side composition |
| attach_rate | order-grain line items (txn_id ↔ SKU/category link) |
| hourly_pacing / billing_gap | precomputed expected-curve columns, or executor curve support |
| stockout_risk_skus | per-store SKU velocity (or accept network-grain approximation from sku_weekly_sales) |

When Ask Munim is asked about these, the tool returns NOT_COMPUTABLE with the nearest
available real data; the answer is best-effort, confidence capped at medium, measured vs
estimated stated plainly, and the occurrence is logged.
