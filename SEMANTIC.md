# Munim Semantic Layer

Human-readable rendering of the same data dictionary the Ask Munim agent uses to answer questions. 37 tables, 235 metrics (232 computable from current data, 3 honestly marked not-computable with what would unblock them).

### v4_trading_day

v4 · daily trading aggregate — net/gross sales, units, bills, COGS, margin, plus the demand forecast and weekday baseline, one row per store-day. The canonical daily sales fact the boards render from.

- **Grain:** 1 row per store × calendar day (grain_level='store'); pre-summed network and channel rollups share the table under grain_level='network'|'channel'
- **Use when:** Any network/store daily sales, units, bills, margin or trend question. This is the one (v4) universe every board reads. ALWAYS filter grain_level='store' (the metrics below already do) so store rows are never mixed with the pre-summed network/channel rollups.
- **Gotchas:** aggregate layer, settled days only: for today or an unsettled day step down to sales_sku_day, then sales_line, and read the whole window from that one layer · "yesterday" is the table's latest date, never the wall clock (2026-08-08 in the synthetic universe)
- **Ask it like:** "How did the network trade yesterday?" · "Net sales by store for the last 7 days vs the same days last week" · "Which store is furthest below its weekday baseline this week?"
- **Real source:** data/v3/agg_trading_day.parquet
- **Layer:** aggregate — derived from sales_sku_day, footfall, fact_order_line, forecast_sku_day · refresh daily
- **Date column:** date
- **Dimensions:** store_id, grain_level, date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | Trading day (YYYY-MM-DD) |
| store_id | string | Store id (s1–s11, web) — 'NETWORK' on rollup rows |
| grain_level | enum | Row grain |
| net_sales_inr | number | Net sales after returns/discount, INR |
| gross_sales_inr | number | Gross sales before discount, INR |
| discount_inr | number | Discount value, INR |
| cogs_inr | number | Cost of goods sold, INR |
| units | number | Units sold |
| bills | number | Bill/transaction count |
| gross_margin_pct | number | Gross margin %, i.e. (1 - cogs_inr/net_sales_inr) × 100 |
| forecast_net_sales_inr | number | Demand forecast for net sales, INR |
| baseline_inr | number | Weekday-matched baseline expectation, INR |
| gross_profit_inr | number | Gross profit = net_sales_inr − cogs_inr, INR |
| baseline_profit_inr | number | Weekday-matched gross-profit baseline expectation, INR |

**Metrics**

#### Net Sales (₹) (`net_sales`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) over store-grain rows. Group by store_id for per-store; omit for the network total. Filter date for a window.
- **Baseline rule:** vs weekday-matched baseline_inr, or the prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.net_sales_inr) — WHERE grain_level eq "store"
- **Not measurable (declared):** Weather — no weather feed is joined to the trading calendar; Marketing spend skew — campaign sends are checked, but whether spend was allocated away from this store is not modeled
- **Also on:** sales_sku_day [intermediate] — SUM(sales_sku_day.net_sales_inr) (same rupees, SKU grain — reconciles exactly (derived_sales.py)); sales_line [raw] — SUM(sales_line.net_sales_inr) (bill lines; the freshest copy of the same rupees)

#### Gross Sales (₹) (`gross_sales`)

- **Unit:** INR
- **Formula:** SUM(gross_sales_inr) over store-grain rows.
- **Baseline rule:** vs prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.gross_sales_inr) — WHERE grain_level eq "store"
- **Also on:** sales_sku_day [intermediate] — SUM(sales_sku_day.gross_sales_inr); sales_line [raw] — SUM(sales_line.gross_sales_inr)

#### Forecast Net Sales (₹) (`forecast_net_sales`)

- **Unit:** INR
- **Formula:** SUM(forecast_net_sales_inr) over store-grain rows — the demand forecast for net sales (forecast_engine.py, published by build_derived.py, stored in agg_trading_day; past days carry the forecast made the evening before). Pair with net_sales (actual) at the same date/store grain for an actual-vs-forecast / where-will-it-land view.
- **Baseline rule:** this IS the forecast; compare actual net_sales against it
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.forecast_net_sales_inr) — WHERE grain_level eq "store"
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Units Sold (`units_sold`)

- **Unit:** units
- **Formula:** SUM(units) over store-grain rows.
- **Baseline rule:** vs prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.units) — WHERE grain_level eq "store"
- **Also on:** sales_sku_day [intermediate] — SUM(sales_sku_day.units); sales_line [raw] — SUM(sales_line.qty) (line qty)

#### Bills (`bills`)

- **Unit:** bills
- **Formula:** SUM(bills) over store-grain rows — transaction count.
- **Baseline rule:** vs prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.bills) — WHERE grain_level eq "store"
- **Also on:** sales_line [raw] — COUNT_DISTINCT(sales_line.txn_id) (distinct bills; equals footfall bills + online orders by construction)

#### Weekday-Matched Baseline (₹) (`baseline`)

- **Unit:** INR
- **Formula:** SUM(baseline_inr) over store-grain rows — each row's own weekday-matched expectation, precomputed by the forecast pipeline (never a blended all-days average). Pair with net_sales at the same date/store/dimension for an actual-vs-baseline comparison.
- **Baseline rule:** this IS the baseline; compare actual net_sales against it
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.baseline_inr) — WHERE grain_level eq "store"
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Gross Profit per Store (₹) (`gross_profit`)

- **Unit:** INR
- **Formula:** SUM(gross_profit_inr) over store-grain rows — gross_profit_inr = net_sales_inr − cogs_inr, precomputed once per store-day in agg_trading_day (never recomputed from sales_sku_day/dim_sku a second way). Group by store_id for per-store; omit for the network total. Filter date for a window. Same figure the Profit per Store pulse card and board tile render.
- **Baseline rule:** vs weekday-matched baseline_profit_inr (same rolling-median-of-4 convention as net_sales' baseline_inr)
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.gross_profit_inr) — WHERE grain_level eq "store"

#### Weekday-Matched Profit Baseline (₹) (`baseline_profit`)

- **Unit:** INR
- **Formula:** SUM(baseline_profit_inr) over store-grain rows — each row's own weekday-matched gross-profit expectation (median of the trailing 4 same-weekday values, never a blended all-days average — identical convention to v4_trading_day.baseline, applied to gross_profit_inr instead of net_sales_inr). Pair with gross_profit at the same date/store for an actual-vs-baseline comparison.
- **Baseline rule:** this IS the baseline; compare actual gross_profit against it
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.baseline_profit_inr) — WHERE grain_level eq "store"
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Gross Margin (%) (`gross_margin_pct`)

- **Unit:** %
- **Formula:** SUM(gross_profit_inr) / SUM(net_sales_inr) × 100 over store-grain rows — a ratio, never averaged or totalled across days/stores (recomputed fresh per window/grouping, per the design guideline). Group by store_id for per-store; omit for network margin.
- **Baseline rule:** vs prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.gross_profit_inr) — WHERE grain_level eq "store" ÷ SUM(agg_trading_day.net_sales_inr) — WHERE grain_level eq "store"

#### Month-to-Date Sales (₹) (`mtd_sales`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) over store-grain rows, month start → latest date. Pass dateRange:{mtd:true}.
- **Baseline rule:** Same-period prior month
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.net_sales_inr) — WHERE grain_level eq "store"

#### Average Bill Value (₹) (`avg_bill_value`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) / SUM(bills) over store-grain rows.
- **Baseline rule:** vs prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.net_sales_inr) — WHERE grain_level eq "store" ÷ SUM(agg_trading_day.bills) — WHERE grain_level eq "store"

#### MTD Pace (%) (`mtd_pace`)

- **Unit:** %
- **Formula:** MTD net_sales_inr ÷ (this month's targets.target_inr × day_of_month / days_in_month) × 100 — same day-of-month proration analytics/routes/network.ts's mtdPace already used, now computable against v4 instead of not_computable (targets.target_inr exists, and is now wired into the semantic layer — see the targets table).
- **Baseline rule:** 100% = exactly on pro-rated plan. Below 90% is watch, below 80% needs attention
- **Computable:** yes
- **Spec:** undefined


### forecast_accuracy

How accurate the demand forecast has been: each past day's forecast (the backtest rows — made before the day, never revised with its own sales) scored against actual sales. Revenue figures are net sales (₹), the orders forecast's figures are orders (forecast_orders_*), SKU figures are units.

- **Grain:** metrics only — one figure per window (or per store / SKU group)
- **Use when:** Any question about trusting the forecast: 'how accurate is our forecast?', 'is the forecast too high or too low?', 'can I plan stock on the forecast?', 'which products does the forecast get wrong?'. For the forecast itself (expected sales) use v4_trading_day.forecast_net_sales.
- **Gotchas:** Every metric defaults to the last 30 days ending at the latest day that has both sales and a forecast; pass lastNDays 7 for the last week. The answer echoes the window used · WAPE is the headline (total absolute error ÷ total sales). MAPE averages each day's % error and skips days with no sales; on a small or patchy sales history it reads much worse than WAPE — quote WAPE first · forecast_bias is signed: negative = the forecast ran BELOW actual sales (under-forecast), positive = above · naive_forecast_wape is the benchmark (same weekday last week). A forecast WAPE above it means the forecast is doing worse than simply copying last week · forecast_band_coverage is the share of days actual NET SALES landed inside the stored 80% net-sales band (the same measure as forecast_wape and the by-days-ahead band; units until 4-Oct-2026). The band is calibrated on the forecast's own past errors, so over months it lands near 80%; a single week or month can read well above or below · forecast_orders_* score the ORDERS forecast in orders against actual orders (agg_trading_day.bills): forecast_orders_wape, forecast_orders_bias, forecast_orders_band_coverage and the benchmark naive_orders_wape. Quote them for 'how accurate is the orders forecast?'; revenue accuracy stays forecast_wape · SKU metrics are percentiles across SKUs of each SKU's WAPE (units) over the window; group with sku_group = top10 (by net sales), bottom10 (smallest sellers that sold on 3+ days) or rest. A slow seller's WAPE above 100% is normal: one unit sold on a day the forecast spread 0.3 across · The forecast is Munim's demand forecast (method munim-local-ensemble): recent level, weekday shape and the Indian occasion calendar, combined by how well each part forecast recently. The backtest rows are each day's forecast made the evening before
- **Ask it like:** "How accurate is our forecast?" · "Is the forecast too high or too low lately?" · "How well does the forecast do on our top 10 products?"
- **Real source:** not a CSV — config/derived
- **Layer:** aggregate — derived from forecast_network_day, forecast_store_day, forecast_sku_day, sales_sku_day, agg_trading_day · refresh weekly
- **Date column:** none — no time axis
- **Dimensions:** store_id, sku_group

**Columns**

| Column | Type | Meaning |
|---|---|---|
| store_id | string | Store id — the network/store metrics group or filter by it |
| sku_group | enum | SKU sales group over the window: top10 by net sales, bottom10 (smallest sellers with 3+ selling days), rest |

**Metrics**

#### Forecast error, WAPE (%) (`forecast_wape`)

- **Unit:** %
- **Formula:** SUM(|forecast − actual|) ÷ SUM(actual) × 100 over the window's days, daily net sales, the forecast each day had before it happened. Lower is better.
- **Baseline rule:** vs naive_forecast_wape (same weekday last week) — a forecast should beat it
- **Computable:** yes
- **Spec:** undefined

#### Forecast error, MAPE (%) (`forecast_mape`)

- **Unit:** %
- **Formula:** MEAN(|forecast − actual| ÷ actual) × 100 over the window's days with sales (days with no sales are excluded). Daily net sales.
- **Baseline rule:** vs the same metric over the other window (7 vs 30 days); MAPE reads worse than WAPE when small days miss
- **Computable:** yes
- **Spec:** undefined

#### Forecast bias (%) (`forecast_bias`)

- **Unit:** %
- **Formula:** SUM(forecast − actual) ÷ SUM(actual) × 100, daily net sales: negative = forecast below actual (under-forecast), positive = above.
- **Baseline rule:** 0% = unbiased; beyond ±5% the forecast leans consistently one way
- **Computable:** yes
- **Spec:** undefined

#### Days inside the forecast band (%) (`forecast_band_coverage`)

- **Unit:** %
- **Formula:** Share of the window's days whose actual net sales landed inside the stored 80% net-sales band (lower_80_net_sales_inr..upper_80_net_sales_inr).
- **Baseline rule:** no fixed target: the band is the forecast's own (the exporter's min/max of four weekdays is not a calibrated 80%)
- **Computable:** yes
- **Spec:** undefined

#### Benchmark error, same weekday last week (WAPE %) (`naive_forecast_wape`)

- **Unit:** %
- **Formula:** WAPE of the naive forecast 'same weekday last week' (actual net sales 7 days earlier) over the same days — the bar a forecast has to clear.
- **Baseline rule:** this IS the benchmark; compare forecast_wape against it
- **Computable:** yes
- **Spec:** undefined

#### SKU forecast error, median WAPE (%) (`forecast_sku_wape_median`)

- **Unit:** %
- **Formula:** Median across SKUs of each SKU's WAPE (units) over the window. Group by sku_group for top 10 / bottom 10 / rest.
- **Baseline rule:** vs the other sku_group rows on the same call (top10 vs bottom10 vs rest)
- **Computable:** yes
- **Spec:** undefined

#### SKU forecast error, 25th percentile WAPE (%) (`forecast_sku_wape_p25`)

- **Unit:** %
- **Formula:** 25th percentile across SKUs of each SKU's WAPE (units) over the window; group by sku_group.
- **Baseline rule:** vs the other sku_group rows on the same call
- **Computable:** yes
- **Spec:** undefined

#### SKU forecast error, 75th percentile WAPE (%) (`forecast_sku_wape_p75`)

- **Unit:** %
- **Formula:** 75th percentile across SKUs of each SKU's WAPE (units) over the window; group by sku_group.
- **Baseline rule:** vs the other sku_group rows on the same call
- **Computable:** yes
- **Spec:** undefined

#### SKU forecast error, 90th percentile WAPE (%) (`forecast_sku_wape_p90`)

- **Unit:** %
- **Formula:** 90th percentile across SKUs of each SKU's WAPE (units) over the window — how wrong the worst-forecast tenth of SKUs is; group by sku_group.
- **Baseline rule:** vs the other sku_group rows on the same call
- **Computable:** yes
- **Spec:** undefined

#### Orders forecast error, WAPE (%) (`forecast_orders_wape`)

- **Unit:** %
- **Formula:** SUM(|forecast orders − actual orders|) ÷ SUM(actual orders) × 100 over the window's days, the orders forecast each day had the evening before. Lower is better.
- **Baseline rule:** vs naive_orders_wape (same weekday last week, in orders) — the orders forecast should beat it
- **Computable:** yes
- **Spec:** undefined

#### Orders forecast bias (%) (`forecast_orders_bias`)

- **Unit:** %
- **Formula:** SUM(forecast orders − actual orders) ÷ SUM(actual orders) × 100: negative = forecast below actual, positive = above.
- **Baseline rule:** 0% = unbiased; beyond ±5% the orders forecast leans consistently one way
- **Computable:** yes
- **Spec:** undefined

#### Days inside the orders forecast band (%) (`forecast_orders_band_coverage`)

- **Unit:** %
- **Formula:** Share of the window's days whose actual orders landed inside the stored 80% orders band (lower_80_orders..upper_80_orders).
- **Baseline rule:** about 80% over months when the band is calibrated
- **Computable:** yes
- **Spec:** undefined

#### Orders benchmark error, same weekday last week (WAPE %) (`naive_orders_wape`)

- **Unit:** %
- **Formula:** WAPE of 'same weekday last week' (actual orders 7 days earlier) over the same days — the bar the orders forecast has to clear.
- **Baseline rule:** this IS the benchmark; compare forecast_orders_wape against it
- **Computable:** yes
- **Spec:** undefined


### forecast_lead_accuracy

How the forecast's accuracy drops the further ahead it is made: network net-sales error, bias and band coverage of the forecast made N days before each day (N = 1, 7, 14, 30), against the same-weekday benchmark. Two sources: the forecast replayed from history (available now) and the forecasts actually published (live, scored as their days arrive).

- **Grain:** metrics only — one figure per lead time (days_ahead)
- **Use when:** Questions about how far ahead the forecast can be trusted: 'how accurate is the forecast a month out?', 'how much worse is the 30-day forecast than tomorrow's?', 'can I plan next month on the forecast?', 'how have the published forecasts done?'. For 1-day-ahead accuracy over a window use forecast_accuracy.forecast_wape.
- **Gotchas:** Group by days_ahead to get 1, 7, 14 and 30 days ahead in one call; without it each metric returns the 30-days-ahead figure (filter days_ahead to pick another lead, 1-30) · Window: target days in the last 90 ending at the latest day of sales (pass lastNDays to change it) · forecast_horizon_* is the forecast REPLAYED from history at each lead time (never tuned on the day it scores). forecast_live_* is the forecasts actually PUBLISHED; it needs vintages published N days before a scored day, so live 30-day figures appear a month after publishing starts — forecast_live_scored_days says how many days were scored, and 0 means 'not yet', never 'perfect' · naive_horizon_wape is the benchmark at each lead: the same weekday in the last week known when the forecast was made. A longer lead is expected to miss more — compare against the benchmark at the SAME lead · Errors grow fastest for a brand that is growing or stepping up: a step-up is invisible to every forecast made before it · forecast_orders_horizon_* and naive_orders_horizon_wape are the same scores for the ORDERS forecast, in orders; forecast_orders_live_wape scores the published orders forecasts (none until a forecast with orders has been published N days before a scored day)
- **Ask it like:** "How accurate is the forecast 30 days out?" · "How does forecast accuracy change with how far ahead it is made?" · "How have our published forecasts done?"
- **Real source:** not a CSV — config/derived
- **Layer:** aggregate — derived from forecast_network_horizon, forecast_vintage, sales_sku_day, agg_trading_day · refresh weekly
- **Date column:** none — no time axis
- **Dimensions:** days_ahead

**Columns**

| Column | Type | Meaning |
|---|---|---|
| days_ahead | number | How many days before the target day the forecast was made (1-30; the tile shows 1, 7, 14, 30) |

**Metrics**

#### Forecast error by days ahead, WAPE (%) (`forecast_horizon_wape`)

- **Unit:** %
- **Formula:** SUM(|forecast made N days ahead − actual|) ÷ SUM(actual) × 100, daily network net sales, target days in the last 90; N = days_ahead (scalar: 30).
- **Baseline rule:** vs naive_horizon_wape at the same days_ahead — the forecast should beat it
- **Computable:** yes
- **Spec:** undefined

#### Forecast bias by days ahead (%) (`forecast_horizon_bias`)

- **Unit:** %
- **Formula:** SUM(forecast made N days ahead − actual) ÷ SUM(actual) × 100: negative = too low, positive = too high.
- **Baseline rule:** 0% = unbiased; beyond ±5% the forecast leans one way at that lead
- **Computable:** yes
- **Spec:** undefined

#### Days inside the 80% band, by days ahead (%) (`forecast_horizon_band_coverage`)

- **Unit:** %
- **Formula:** Share of target days whose net sales fell inside the 80% band of the forecast made N days ahead.
- **Baseline rule:** about 80% when the band is calibrated; well below = the band is too narrow at that lead
- **Computable:** yes
- **Spec:** undefined

#### Benchmark error by days ahead, WAPE (%) (`naive_horizon_wape`)

- **Unit:** %
- **Formula:** WAPE of the same weekday in the last week known N days ahead (7 × ceil(N/7) days back) over the same days.
- **Baseline rule:** this IS the benchmark; compare forecast_horizon_wape at the same days_ahead
- **Computable:** yes
- **Spec:** undefined

#### Published forecast error by days ahead, WAPE (%) (`forecast_live_wape`)

- **Unit:** %
- **Formula:** WAPE of the forecasts actually published (stored vintages) N days before each day, network net sales, target days in the last 90.
- **Baseline rule:** vs forecast_horizon_wape at the same days_ahead (live should match the replay)
- **Computable:** yes
- **Spec:** undefined

#### Published forecasts: days inside the 80% band (%) (`forecast_live_band_coverage`)

- **Unit:** %
- **Formula:** Share of scored days inside the published forecast's 80% band, N days ahead.
- **Baseline rule:** about 80% when calibrated
- **Computable:** yes
- **Spec:** undefined

#### Published forecasts: days scored (`forecast_live_scored_days`)

- **Unit:** count
- **Formula:** Number of days in the window a published forecast made N days earlier can be scored on (0 = none yet).
- **Baseline rule:** no baseline: a count of evidence behind forecast_live_wape
- **Computable:** yes
- **Spec:** undefined

#### Orders forecast error by days ahead, WAPE (%) (`forecast_orders_horizon_wape`)

- **Unit:** %
- **Formula:** SUM(|orders forecast made N days ahead − actual orders|) ÷ SUM(actual orders) × 100, daily network orders, target days in the last 90; N = days_ahead (scalar: 30).
- **Baseline rule:** vs naive_orders_horizon_wape at the same days_ahead
- **Computable:** yes
- **Spec:** undefined

#### Orders forecast bias by days ahead (%) (`forecast_orders_horizon_bias`)

- **Unit:** %
- **Formula:** SUM(orders forecast made N days ahead − actual) ÷ SUM(actual) × 100: negative = too low, positive = too high.
- **Baseline rule:** 0% = unbiased
- **Computable:** yes
- **Spec:** undefined

#### Days inside the orders 80% band, by days ahead (%) (`forecast_orders_horizon_band_coverage`)

- **Unit:** %
- **Formula:** Share of target days whose orders fell inside the 80% band of the orders forecast made N days ahead.
- **Baseline rule:** about 80% when the band is calibrated
- **Computable:** yes
- **Spec:** undefined

#### Orders benchmark error by days ahead, WAPE (%) (`naive_orders_horizon_wape`)

- **Unit:** %
- **Formula:** WAPE of the same weekday's orders in the last week known N days ahead (7 × ceil(N/7) days back).
- **Baseline rule:** this IS the benchmark; compare forecast_orders_horizon_wape at the same days_ahead
- **Computable:** yes
- **Spec:** undefined

#### Published orders forecast error by days ahead, WAPE (%) (`forecast_orders_live_wape`)

- **Unit:** %
- **Formula:** WAPE of the orders forecasts actually published (stored vintages) N days before each day, network orders, target days in the last 90.
- **Baseline rule:** vs forecast_orders_horizon_wape at the same days_ahead
- **Computable:** yes
- **Spec:** undefined


### forecast_outlook

The monthly forecast: expected net sales for every month of the current year and the next 12 months — actual sales for the days that have happened plus the forecast for the rest — with an 80% range, overall and by channel (stores / web). The first 30 days are the daily forecast; after that a projection of its level with the festival calendar added back.

- **Grain:** metrics only — one figure per month (or channel), or a total
- **Use when:** Questions about the months ahead or how the year will close: 'what will we sell next month?', 'what is the forecast for December?', 'how will this year end?', 'what do the next 12 months look like?', 'how accurate is the monthly forecast?'. For the next 30 days day by day use v4_trading_day.forecast_net_sales.
- **Gotchas:** forecast_month_net_sales grouped by month returns every month of the current year and the next 12; scalar (no month filter) = the next 12 months' total. Filter month = 'YYYY-MM' for one month, year = 'YYYY' for a calendar year · A month's figure is EXPECTED net sales: actual to date + forecast. Past months are actuals; the current month mixes both. forecast_year_net_sales is the current calendar year's total · Always quote the range (forecast_month_lower_80 .. forecast_month_upper_80) with a month's figure. Range totals over several months add the months' ranges (conservative) · A brand with under a year of material sales gets no month-of-year pattern and a deliberately wide range; the months ahead assume today's level holds and carry no further growth — say so · Where the published festival calendar stops, a month uses the average festival effect of its calendar month (the answer should call those months estimated) · forecast_month_backtest_wape: how far the monthly forecast missed in its own rolling backtest, by months_ahead (scalar = 1 month ahead) · ORDERS: forecast_orders = expected orders over the next 30 days (filter days_ahead lte N for the next N days; group by date for the daily path, store_id per store); forecast_month_orders = expected orders by month, like forecast_month_net_sales; forecast_aov = expected AOV (net sales per order, network only) · The revenue forecast is made DIRECTLY on net sales (it beat orders × AOV in the backtest), so forecast_orders × forecast_aov is close to, but not exactly, the net-sales forecast — quote each metric as it is, never multiply them
- **Ask it like:** "What will we sell next month?" · "How will this year close?" · "What do the next 12 months look like by month?"
- **Real source:** not a CSV — config/derived
- **Layer:** aggregate — derived from forecast_month, forecast_month_backtest, forecast_network_day, forecast_store_day · refresh weekly
- **Date column:** none — no time axis
- **Dimensions:** month, channel, months_ahead, date, store_id

**Columns**

| Column | Type | Meaning |
|---|---|---|
| month | string | Calendar month, YYYY-MM (the current year and the next 12 months) |
| date | date | Forecast day — forecast_orders / forecast_aov only (the next 30 days by default) |
| store_id | string | Store id — forecast_orders only |
| days_ahead | number | Days after the last day of sales (1-30) — forecast_orders / forecast_aov filter only (lte N = the next N days) |
| channel | enum | Sales channel: stores (retail) or web (the online store); omit for overall |
| year | string | Calendar year, YYYY — filter only |
| months_ahead | number | Months ahead of the backtest origin (1-12) — forecast_month_backtest_wape only |

**Metrics**

#### Expected net sales by month (₹) (`forecast_month_net_sales`)

- **Unit:** INR
- **Formula:** Per month: actual net sales to date + the forecast for the rest of the month (daily forecast for 30 days, then the monthly projection). Scalar = the next 12 months.
- **Baseline rule:** vs the same month last year, and with its 80% range (forecast_month_lower_80 / upper_80)
- **Computable:** yes
- **Spec:** undefined

#### Expected net sales by month, low end of the 80% range (₹) (`forecast_month_lower_80`)

- **Unit:** INR
- **Formula:** Actual to date + forecast × exp(−1.28σ), σ by months ahead from the monthly backtest, never below a history-length floor.
- **Baseline rule:** the low end to plan commitments on
- **Computable:** yes
- **Spec:** undefined

#### Expected net sales by month, high end of the 80% range (₹) (`forecast_month_upper_80`)

- **Unit:** INR
- **Formula:** Actual to date + forecast × exp(+1.28σ).
- **Baseline rule:** the high end to size stock cover for
- **Computable:** yes
- **Spec:** undefined

#### Expected net sales this calendar year (₹) (`forecast_year_net_sales`)

- **Unit:** INR
- **Formula:** The current calendar year: actual months + the current month's actual and forecast + the forecast months to December.
- **Baseline rule:** vs last year's actual total
- **Computable:** yes
- **Spec:** undefined

#### Monthly forecast error in backtest, WAPE (%) (`forecast_month_backtest_wape`)

- **Unit:** %
- **Formula:** WAPE of monthly net sales forecast N months ahead over the last 12 month-end origins of the rolling backtest (scalar: 1 month ahead).
- **Baseline rule:** vs the run rate (last 28 days × days in the month) in the same backtest
- **Computable:** yes
- **Spec:** undefined

#### Expected orders (next 30 days) (`forecast_orders`)

- **Unit:** orders
- **Formula:** SUM of the daily orders forecast over the days: by default the 30 days after the last day of sales; days_ahead lte N keeps the next N days; an explicit window selects its days (past days carry the forecast each had the evening before).
- **Baseline rule:** vs actual orders over the same number of past days
- **Computable:** yes
- **Spec:** undefined

#### Expected average order value (₹) (`forecast_aov`)

- **Unit:** INR
- **Formula:** The AOV forecast (network net sales per order, forecast as its own series), averaged over the days weighted by the orders forecast; default the next 30 days.
- **Baseline rule:** vs the actual AOV of the last 30 days
- **Computable:** yes
- **Spec:** undefined

#### Expected orders by month (`forecast_month_orders`)

- **Unit:** orders
- **Formula:** Per month: actual orders to date + the orders forecast for the rest (daily forecast for 30 days, then the monthly projection). Scalar = the next 12 months.
- **Baseline rule:** vs the same month last year
- **Computable:** yes
- **Spec:** undefined


### v4_inventory_current

v4 · current on-hand inventory value by store, age bucket and perishability (latest snapshot). The 'how much capital is in stock and how old is it' fact.

- **Grain:** 1 row per store × age_bucket × is_perishable, at the latest snapshot
- **Use when:** Capital-in-stock and current-ageing questions. For frozen/dead/cover/GMROI — which need days-since-last-sale, velocity or the board's ageing rules — use the metric registry (Phase 3), not a raw SUM here. Note: includes every store incl. web; the board's headline is physical-only, so a physical filter is the parity refinement.
- **Gotchas:** No date column and no history: 75 rows, one snapshot at the latest date. Any 'trend', 'last month' or 'vs last week' question about stock belongs on v4_inventory_snapshot (dateColumn snapshot_date) · store_id 'web' is in the table (₹3.19Cr of ₹23.7Cr). The board's capital_in_stock is physical stores only — filter store_id != 'web' when you sum stock_value_inr yourself, or the number will not match the Inventory & Cash board · age_bucket has four bands only (0-14, 15-30, 31-60, 60+); 'older than 90 days' cannot be answered here — use v4_inventory_snapshot.days_on_shelf · 'skus' is a count column per row, not a row count: use SUM(skus), never COUNT(*)
- **Ask it like:** "How much capital is sitting in stock older than 60 days at each store?" · "What share of Koramangala's stock value is perishable?"
- **Real source:** data/v3/agg_inventory_day.parquet
- **Layer:** aggregate — derived from inventory_snapshot, dim_sku · refresh daily
- **Date column:** none — no time axis
- **Dimensions:** store_id, age_bucket, is_perishable

**Columns**

| Column | Type | Meaning |
|---|---|---|
| store_id | string | Store id (s1–s11, web) |
| age_bucket | enum | Stock age band in days-on-shelf |
| is_perishable | boolean | Occasion/perishable stock (true) vs evergreen (false) |
| stock_value_inr | number | On-hand stock value at cost, INR |
| skus | number | Distinct SKUs in the bucket |

**Metrics**

#### Capital in Stock (₹) (`capital_in_stock`)

- **Unit:** INR
- **Formula:** SUM(stock_value_inr) at the latest snapshot, physical stores (board-exact via the registry). Group by store_id / category / is_perishable to slice.
- **Baseline rule:** vs days-of-cover target band (55–65)
- **Computable:** yes
- **Spec:** undefined

#### Aged Stock Value (₹) (`aged_stock_value`)

- **Unit:** INR
- **Formula:** SUM(stock_value_inr) in the 60+ day age bucket — capital sitting longest.
- **Baseline rule:** vs aged-stock target (≤10% of stock)
- **Computable:** yes
- **Spec:** SUM(agg_inventory_day.stock_value_inr) — WHERE age_bucket eq "60+"
- **Also on:** v4_inventory_snapshot [raw] — SUM(inventory_snapshot.stock_value_inr) — WHERE days_since_last_sale gt 60 (the latest snapshot's rows with days_since_last_sale > 60 — the rollup's own 60+ bucket rule (pd.cut edge: 61 days and up); latestOnly is what makes it the same number)


### v4_inventory_snapshot

v4 · raw SKU × store stock on hand, with unit cost, stock value and days-since-last-sale — dated, so it carries history. The base for frozen/dead/cover, which need the latest snapshot and per-SKU ageing rules.

- **Grain:** 1 row per SKU × store × snapshot_date
- **Use when:** Frozen capital, dead stock, days-of-cover and never-moved questions — those carry the board's ageing/velocity rules, so prefer the registry metrics for them. For anything else this table is a normal fact and a plain SUM is fine, PROVIDED you pass dateRange {lastNDays: 1} to select the latest snapshot — it carries 540 days of history, so an unwindowed SUM double-counts every one of them (₹12,927Cr instead of ₹22.85Cr). Windowed that way it matches the registry to the rupee, and because it is SKU × store grain it is the table to use when a question needs a SKU attribute that only lives on `products` — brand/character_ip, subcategory, price band, vendor — which the store × age_bucket aggregate cannot reach.
- **Always filter:** latestOnly: true (or dateRange {lastNDays: 1}) for any "right now" question — this is a daily SERIES of snapshots
- **Gotchas:** a windowed SUM adds several days' snapshots together and overstates stock by the window length · no date axis for the RCA premise check: a stock-state "why" runs the investigation without the anomaly gate
- **Ask it like:** "How much capital is frozen in stock older than 90 days?" · "Which SKUs at Yelahanka have not moved in 60 days?"
- **Real source:** data/v3/inventory_snapshot.parquet
- **Layer:** raw · refresh daily
- **Date column:** snapshot_date
- **Dimensions:** store_id, sku_id, snapshot_date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| snapshot_date | date | Snapshot day (YYYY-MM-DD) |
| store_id | string | Store id |
| sku_id | string | SKU id |
| qty_on_hand | number | Units on hand |
| unit_cost | number | Cost per unit, INR |
| stock_value_inr | number | qty_on_hand × unit_cost, INR |
| days_since_last_sale | number | Days since this SKU last sold at this store |

**Metrics**

#### Frozen Capital (₹) (`frozen_capital`)

- **Unit:** INR
- **Formula:** Board rule: on-hand value past its own ageing floor at the LATEST snapshot — evergreen 60d, occasion/perishable 30d. Not a plain SUM (that counts every snapshot date); reuses the board's stat-band computation.
- **Baseline rule:** vs frozen-capital target (≤8% of stock)
- **Computable:** yes
- **Spec:** undefined

#### Freeable by Transfer (₹) (`transfer_freeable`)

- **Unit:** INR
- **Formula:** SUM(value_released_inr) over the greedy per-SKU transfer plan — cash freed by moving stock between stores, no new spend.
- **Baseline rule:** n/a — an opportunity size, not a target
- **Computable:** yes
- **Spec:** undefined

#### Stock-outs on Sellers (`stockouts_on_sellers`)

- **Unit:** count
- **Formula:** COUNT of ranged-and-selling SKUs at qty 0 (15-day velocity above the selling gate), latest snapshot, physical stores.
- **Baseline rule:** vs stock-out-rate target (≤2%)
- **Computable:** yes
- **Spec:** undefined

#### Stock-out Risk (₹/day) (`stockout_risk_per_day`)

- **Unit:** INR/day
- **Formula:** SUM(15-day velocity × list_price) over stock-out-on-seller rows — rupees/day of unserved demand, latest snapshot, physical stores.
- **Baseline rule:** n/a — a risk size, not a target
- **Computable:** yes
- **Spec:** undefined

#### Stock-out Lost Sales (₹, est.) (`stockout_lost_sales`)

- **Unit:** INR
- **Formula:** SUM over SKU×store pairs at zero on hand in the window of: the store's OWN in-stock sell-through (units/day on in-stock days, the 28 days before the window plus the window's in-stock days) × days at zero × realised price at that store (list price if it never sold there). Sellers only (15-day velocity gate). An ESTIMATE that assumes demand on a zero-stock day was displaced, not substituted to another SKU or store — never a verified cause; always rendered with its assumptions (actions-across-boards §19.3). Filter/group by store_id, sku_id, category; dateRange sets the window (default: the latest 7 snapshot days). Grouped by sku_id the rows also carry zero_days, instock_days, velocity_per_day, price_inr.
- **Baseline rule:** n/a — an estimate of revenue foregone, read against the store's own gap to its baseline
- **Computable:** yes
- **Spec:** undefined

#### Days of Cover (network) (`days_of_cover`)

- **Unit:** days
- **Formula:** capital in stock ÷ trailing daily COGS — network days of cover.
- **Baseline rule:** vs the days-of-cover target band (55–65)
- **Computable:** yes
- **Spec:** undefined

#### Dead Stock Value (₹) (`dead_stock_value`)

- **Unit:** INR
- **Formula:** SUM(stock_value_inr) of SKU×store rows meeting ALL THREE: stock on hand (qty > 0), no sale at that store for 60+ days (30+ for occasion-tagged stock, which ages against its event), and 30-day velocity under 0.03 units/day (under ~1 unit a month). Group by dead_kind: 'store' = still selling ≥0.5 units/day network-wide (transfer it), 'network' = moving nowhere (markdown/kill).
- **Baseline rule:** n/a — a clearance/kill queue size
- **Computable:** yes
- **Spec:** undefined

#### Inventory-to-Sales Index (`inventory_to_sales_index`)

- **Unit:** index
- **Formula:** inventory share ÷ sales share × 100 per category (>100 over-stocked, <100 starved), 7-day sales window. Group by category.
- **Baseline rule:** Target band 70–130 (±30% around 100)
- **Computable:** yes
- **Spec:** undefined

#### GMROI (`gmroi`)

- **Unit:** ratio
- **Formula:** annualised gross margin ÷ average inventory at cost (ratio of sums), latest week.
- **Baseline rule:** vs GMROI target (≥2.0)
- **Computable:** yes
- **Spec:** undefined

#### Inventory Turns (`turns`)

- **Unit:** ratio
- **Formula:** annualised COGS ÷ average inventory at cost, latest week.
- **Baseline rule:** vs turns target
- **Computable:** yes
- **Spec:** undefined

#### Aged Stock % (`aged_pct`)

- **Unit:** %
- **Formula:** aged stock value (≥60d) ÷ total stock value × 100, latest week close.
- **Baseline rule:** vs aged-stock target (≤10%)
- **Computable:** yes
- **Spec:** undefined

#### Avg Stock Age (days) (`avg_stock_age_days`)

- **Unit:** days
- **Formula:** value-weighted average days_since_last_sale over on-hand stock, latest week close — freshness proxy. No receipt/intake date is recorded, so this reads recency of movement, not literal shelf-arrival age.
- **Baseline rule:** vs the refresh-cadence target (≤60 days)
- **Computable:** yes
- **Spec:** undefined

#### Stock-out Rate % (`stockout_rate`)

- **Unit:** %
- **Formula:** SKU×store pairs at zero stock ÷ all ranged-and-selling pairs × 100. 'Ranged and selling' = 15-day velocity above 0.05 units/day — a pair nobody buys from doesn't count as a stock-out.
- **Baseline rule:** vs stock-out-rate target (≤2%)
- **Computable:** yes
- **Spec:** undefined


### v4_input_metrics

v4 · the founder's daily-question layer — the OUTPUT is profit per store; these are the INPUTS a store owner checks every day: enough stock of what sells (in-stock rate), enough variety and freshness on offer (new-SKU share), are the same customers coming back (repeat-customer share), and the traffic-to-sale chain in between (footfall, conversion, average bill, items per bill). Backs the WIP board's Input scorecard and Inputs-vs-target tiles (board-specs.ts wip:input-scorecard, wip:inputs-vs-target) — one computation (data-service metrics/input_metrics.py), never re-derived here.

- **Grain:** 1 row per physical store per window, plus a NETWORK row
- **Use when:** "Which input is off at <store>" or "is the network pacing on footfall/conversion/basket/in-stock/freshness/repeat-customers" questions. Pass dimension=['store_id'] for the per-store breakdown (repeat_customer_share refuses it — network only, see its own note). date_range.lastNDays sets the trailing window (default 7); there is no baseline/target reading through /data/metric itself — that presentation lives on GET /data/v3/inputs/scorecard, which reads this SAME computation.
- **Real source:** data/v3/footfall.parquet, agg_trading_day.parquet, agg_stockout_day.parquet, sales_sku_day.parquet, dim_sku.parquet, fact_customer_visit.parquet
- **Layer:** aggregate — derived from footfall, agg_trading_day, agg_trading_hour, fact_customer_visit, inventory_snapshot, sales_sku_day · refresh daily
- **Date column:** none — no time axis
- **Dimensions:** store_id

**Columns**

| Column | Type | Meaning |
|---|---|---|
| store_id | string | Physical store id, or NETWORK for the network aggregate |

**Metrics**

#### Footfall (visitors) (`footfall`)

- **Unit:** count
- **Formula:** SUM(visitors) over the window (default trailing 7 days), per physical store or network. Source: footfall.parquet.
- **Baseline rule:** vs the trailing-4-same-weekday median (this board's own baseline convention); target ≥1000/day × the window (demo default, business_targets)
- **Computable:** yes
- **Spec:** undefined

#### Conversion Rate (%) (`conversion_rate`)

- **Unit:** %
- **Formula:** SUM(bills) ÷ SUM(visitors) × 100 over the window — recomputed from windowed sums, never an average of daily rates.
- **Baseline rule:** vs the trailing-4-same-weekday median; target ≥25% (demo default)
- **Computable:** yes
- **Spec:** undefined

#### Average Bill (₹) (`avg_bill_value`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) ÷ SUM(bills) over the window — the window's own ATV, not an average of daily ATVs.
- **Baseline rule:** vs the trailing-4-same-weekday median; target ≥₹650 (demo default)
- **Computable:** yes
- **Spec:** undefined

#### Items per Bill (`items_per_bill`)

- **Unit:** ratio
- **Formula:** SUM(units) ÷ SUM(bills) over the window — the window's own UPT.
- **Baseline rule:** vs the trailing-4-same-weekday median; target ≥2.3 (demo default)
- **Computable:** yes
- **Spec:** undefined

#### In-stock Rate on Sellers (%) (`in_stock_rate`)

- **Unit:** %
- **Formula:** 100 − (SUM(stockout_skus) ÷ SUM(ranged_skus) × 100) over the window — the exact inverse of v4_inventory_snapshot.stockout_rate, same underlying agg_stockout_day counts, never re-derived a second way.
- **Baseline rule:** vs the trailing-4-same-weekday median; target ≥98% (100% − the Inventory board's own stock-out-rate ceiling)
- **Computable:** yes
- **Spec:** undefined

#### New-SKU Share of Sales (%) (`new_sku_share`)

- **Unit:** %
- **Formula:** SUM(net_sales_inr) of SKUs launched within 30 days of the sale date ÷ SUM(net_sales_inr), over the window — the same 30-day floor the Product Catalogue board's new-SKU share uses.
- **Baseline rule:** vs the trailing-4-same-weekday median; target band 8–15% (the Product Catalogue board's own band)
- **Computable:** yes
- **Spec:** undefined

#### Repeat-customer Share (%) (`repeat_customer_share`)

- **Unit:** %
- **Formula:** SUM(sales) of visits the customer_type virtual dimension marks 'repeat' ÷ SUM(sales) of all identified visits, over the window.
- **Baseline rule:** vs the trailing-4-same-weekday median; target ≥40% (demo default)
- **Computable:** yes
- **Spec:** undefined


### v4_stock_movement

v4 · append-only stock movement ledger — one row per discrete inventory event (transfer, receipt, writeoff, adjustment). The 'why did stock change' half of the inventory model; inventory_snapshot is the 'what is on hand now' half (Databricks reference model: stock_ledger + stock_position). No board tile reads this yet — ask-only.

- **Grain:** 1 row per movement event (SKU × store × event_date × event_type, can repeat per day)
- **Use when:** Transfer, receipt, writeoff or stock-adjustment questions — anything asking WHY or HOW MUCH MOVED, not just what's on hand now (that's v4_inventory_snapshot/v4_inventory_current). Prefer the registry metrics (transfer_volume, writeoff_rate, writeoff_value_inr, receipts_vs_expected) over a raw SUM — writeoff/receipt rate needs the sales-fact denominator, and transfer volume must count each transfer once (via the transfer_in leg only) to avoid double-counting the matching transfer_out. qty is SIGNED (positive = stock increase, negative = decrease) for every event_type, including adjustment. Sales themselves are NOT events here — they live on sales_sku_day; this ledger only carries non-sale movements. KNOWN LIMITATION: writeoffs in this synthetic dataset are receiving-side (damaged/rejected on arrival), not shrinkage of aged/dead stock — the underlying snapshot generator has no mechanic that reduces genuinely dead stock, so this ledger (derived from the snapshot's own deltas) cannot invent one without contradicting the snapshot. See scripts/gen_stock_movement.py's docstring for the full reconciliation approach.
- **Real source:** data/v3/stock_movement.parquet
- **Layer:** raw · refresh daily
- **Date column:** event_date
- **Dimensions:** store_id, sku_id, event_type, counterparty_store_id, reason, event_date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| event_id | string | Unique event identifier |
| store_id | string | Store where the event happened (s1–s11, web) |
| sku_id | string | SKU id |
| event_date | date | Date the event was booked (YYYY-MM-DD) |
| event_type | enum | What kind of movement this row is |
| qty | number | Signed change in qty_on_hand this event caused (+ = increase, - = decrease) |
| unit_cost | number | Cost per unit at the time of the event, INR |
| value_inr | number | qty × unit_cost, signed the same way as qty |
| counterparty_store_id | string | The other store in a transfer (null except for transfer_in/transfer_out); web is never a counterparty — it is fulfilled from a DC, not another store's shelf |
| reason | string | Free-text cause — populated for receipt (opening balance only), writeoff, transfer and adjustment rows; null for an ordinary receipt |

**Metrics**

#### Transfer Volume (units) (`transfer_volume`)

- **Unit:** count
- **Formula:** SUM(qty) over transfer_in events in the window (default trailing 28 days) — counted once per transfer via the transfer_in leg, whose matching transfer_out at the donor store carries the same magnitude by construction. Group by store_id (recipient), counterparty_store_id (donor) or sku_id.
- **Baseline rule:** n/a — a movement volume, not a target
- **Computable:** yes
- **Spec:** undefined

#### Writeoff Value (₹) (`writeoff_value_inr`)

- **Unit:** INR
- **Formula:** SUM(|value_inr|) over writeoff events in the window (default trailing 28 days). Group by store_id, sku_id or reason.
- **Baseline rule:** n/a — a loss size, not a target
- **Computable:** yes
- **Spec:** undefined

#### Writeoff Rate (%) (`writeoff_rate`)

- **Unit:** %
- **Formula:** SUM(|qty| of writeoff events) ÷ SUM(units sold), same window (default trailing 28 days) and same store_id/sku_id slice on both sides, × 100.
- **Baseline rule:** n/a — no target set yet
- **Computable:** yes
- **Spec:** undefined

#### Receipts vs Expected (%) (`receipts_vs_expected`)

- **Unit:** %
- **Formula:** SUM(qty of receipt events, excludes inter-store transfers) ÷ SUM(units sold), same window (default trailing 28 days) and same store_id/sku_id slice on both sides, × 100. 100% = replenishing exactly what is selling.
- **Baseline rule:** vs 100% (replenishing exactly what is selling)
- **Computable:** yes
- **Spec:** undefined


### targets

v4 · monthly sales target per store — the same figures the boards' target-vs-actual tiles read.

- **Grain:** 1 row per store × calendar month
- **Use when:** Any 'target', 'vs target', 'below/above target' question. Filter store_id/month (eq) to scope to a store and month — this is a small flat table, not a daily date axis, so dateRange/MTD machinery does not apply to it directly.
- **Real source:** data/v3/targets.parquet
- **Layer:** dimension · refresh on-change
- **Date column:** none — no time axis
- **Dimensions:** store_id, month

**Columns**

| Column | Type | Meaning |
|---|---|---|
| store_id | string | Store id (s1–s11, web) |
| month | string | Calendar month, YYYY-MM |
| target_inr | number | Sales target for that store and month, INR |

**Metrics**

#### Sales Target (₹) (`target`)

- **Unit:** INR
- **Formula:** SUM(target_inr) for one month. Filter store_id (eq) to scope to a store; filter month (eq, 'YYYY-MM') for a specific month — omitting month defaults to the latest trading month (never sums across all months; a bare column SUM here previously did exactly that and produced an 18-month total sitting next to a correctly one-month-scoped vs_target).
- **Baseline rule:** n/a — this IS the target
- **Computable:** yes
- **Spec:** undefined
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Sales vs Target (%) (`vs_target`)

- **Unit:** %
- **Formula:** Month-to-date net sales (v4_trading_day) ÷ that store's full-month target × 100. v1: NOT day-of-month prorated (compares MTD-so-far actual against the whole month's target, so it under-reads early in the month by design) — a prorated version would reuse mtd_pace_v4's proration math. Filter store_id to scope to one store; omit for network total (sums targets across all stores for the month).
- **Baseline rule:** vs 100 (on target)
- **Computable:** yes
- **Spec:** undefined


### business_targets

Declared business thresholds and targets — one row per named threshold. Single source for the numbers that otherwise live only as prose in other metrics' baselineRule (frozen-capital ≤8%, aged-stock ≤10%, GMROI ≥2.0, etc. — see business-targets.generated.ts).

- **Grain:** one row per target_key
- **Use when:** 'What's the target/threshold for X' questions, or to look up the actual number behind a baselineRule's prose (e.g. what is the frozen-capital target). Filter target_key (eq) to a single row — this is a small flat lookup table, not a dated series.
- **Real source:** data/v3/business_targets.parquet
- **Layer:** dimension · refresh on-change
- **Date column:** none — no time axis
- **Dimensions:** target_key

**Columns**

| Column | Type | Meaning |
|---|---|---|
| target_key | string | Unique id for this threshold, e.g. frozen_capital_max_pct |
| metric_table | string | Semantic-layer table the threshold applies to |
| metric_name | string | Semantic-layer metric the threshold applies to |
| comparator | enum | How to compare the metric against value/value_high |
| value | number | The threshold value (low bound of the band, when comparator is 'band') |
| value_high | number | High bound of the band when comparator is 'band'; blank otherwise |
| unit | string | Unit of value/value_high, e.g. %, days, ratio |
| scope | string | 'network' for every row today — column exists so per-store overrides can be added later without a schema change |
| description | string | One-line business explanation of the threshold |

**Metrics**

#### Target Value (`target_value`)

- **Unit:** n/a — see the row's own unit column
- **Formula:** MAX(value) for one target_key (a single-row lookup — filter target_key eq to scope it)
- **Baseline rule:** n/a — this IS a declared target
- **Computable:** yes
- **Spec:** MAX(business_targets.value)

#### Target Value (band high) (`target_value_high`)

- **Unit:** n/a — see the row's own unit column
- **Formula:** MAX(value_high) for one target_key — only meaningful when comparator is 'band'
- **Baseline rule:** n/a — this IS a declared target
- **Computable:** yes
- **Spec:** MAX(business_targets.value_high)


### order_lines

Category-day sales (v4) — net sales, units, discount and COGS per store × category × day, from sales_sku_day via dim_sku.

- **Grain:** one row per date × store × category
- **Use when:** Category-level sales and units by store and date: share of sales by category, a category's trend, best/worst category, one category at one store (store_id 'web' is the online channel). Derived from the SKU-day fact (sales_sku_day), the same fact v4_trading_day is derived from since 8-Sep-2026, so category sums reconcile exactly with v4_trading_day.net_sales; use it for category shares, mix and trends, and v4_trading_day, never from a sum over categories. Knows: category net/gross sales, discount, COGS, units, store, date. BASKET questions about a category live here too, as three registry metrics computed from the orders themselves (sales_line bills × the category): attach_rate (share of orders containing a category), category_co_occurrence (what else is in the orders that contain a category) and aov_with_category (order value with vs without a category). Each takes the ANCHOR category as a filter {column: 'category', op: 'eq', value: '<category>'} — use the exact category spelling from this table's category values. Does NOT know: individual bills (the category-day rows have no bill id — the basket metrics read the bills themselves) — for SKU-level questions use products / the Product board tables.
- **Gotchas:** Despite the name this is NOT bill lines: it is category × store × day, derived from sales_sku_day via dim_sku. Bill-level questions (bill value, basket size) go to sales_line; the three category-basket metrics (attach_rate, category_co_occurrence, aov_with_category) are registered here but count orders from sales_line · basket metrics need the anchor category as a category filter; an order counts once however many lines of the category it holds, and an order = a bill (one checkout), not a customer · store_id 'web' is included, so a network total here is stores + online; say so, or filter store_id != 'web' for 'the stores' · category comes from dim_sku's current row, so a SKU that changed category is counted under its current category for all history
- **Ask it like:** "Which category grew the most last week vs the week before?" · "Share of net sales by category at Indiranagar this month"
- **Real source:** sales_category_day
- **Layer:** aggregate — derived from sales_sku_day, dim_sku, dim_store · refresh daily
- **Date column:** date
- **Dimensions:** store_id, store_name, category, date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | Trading day (YYYY-MM-DD) |
| store_id | string | Store id (s1–s11, web) |
| store_name | string | Store display name (dim_store, current row) |
| category | string | Product category (dim_sku, current row) |
| net_sales_inr | number | Net sales after discount, INR |
| gross_sales_inr | number | Gross sales before discount, INR |
| discount_inr | number | Discount value, INR |
| cogs_inr | number | Cost of goods sold, INR |
| units | number | Units sold |

**Metrics**

#### Category Sales (₹) (`category_sales`)

- **Unit:** ₹
- **Formula:** SUM(net_sales_inr) from sales_category_day, by category/store/date
- **Baseline rule:** Same weekday trailing 4-week median per category
- **Computable:** yes
- **Spec:** SUM(sales_category_day.net_sales_inr)

#### Greeting Card Attach Rate (%) (`attach_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT bill WHERE the bill has a line of the anchor category — the category filter, default Greeting Cards) / COUNT(DISTINCT bill) * 100, over sales_line bills in the window. Rows carry orders and orders_with_category
- **Baseline rule:** Store's own 4-week average
- **Computable:** yes
- **Spec:** undefined

#### Categories Bought With a Category (`category_co_occurrence`)

- **Unit:** orders
- **Formula:** For the orders in the window that contain the anchor category (the category filter, required): per OTHER category, the number of those orders that also contain it (orders_with_both) and that as a share of the anchor's orders (share_of_anchor_orders_pct), ranked. Every row also carries anchor_orders and anchor_orders_with_another_category (how many anchor orders hold any other category at all). Counts bills from sales_line × the current category.
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** undefined

#### Order Value With vs Without a Category (₹) (`aov_with_category`)

- **Unit:** ₹
- **Formula:** Two rows: orders WITH the anchor category (the category filter, required) and orders WITHOUT it — orders, avg_order_net_sales (net sales per order, ₹) and avg_units; the first row carries difference_inr and difference_pct (with − without, ÷ without, signed) and the same gap unsigned as gap_inr / gap_pct with with_category_orders_are ('larger' / 'smaller') — quote gap_inr with that word. Window: the dateRange, else all history.
- **Baseline rule:** The without-category orders of the same window are the comparison
- **Computable:** yes
- **Spec:** undefined


### sales_sku_day

SKU-day sales (v4) — net sales, gross sales, discount, COGS and units per store × SKU × day. The fact the Sales aggregates and the category/weekly rollups are derived from.

- **Grain:** one row per date × store × SKU
- **Use when:** Daily SKU-level questions: a SKU's sales or units on a day or over a window, top/bottom SKUs by sales in a period, a SKU at one store, a SKU's day-by-day trend, discount rate or average selling price per SKU. Prefer sku_weekly_sales for week-over-week movers (it carries sku_name and category on the row) and order_lines for category shares; use v4_trading_day for network/store totals, bills, ATV and margin — they reconcile with this table exactly but carry the baseline and bills this table does not. sku_name, category, subcategory, price_band and the other catalogue attributes come through the products join on sku_id; store_name through stores on store_id. store_id 'web' is the online channel. Does NOT know: bills/transactions, customers, sessions, stock on hand (v4_inventory_current), or the weekday-matched baseline (v4_trading_day).
- **Real source:** data/v3/sales_sku_day.parquet
- **Layer:** intermediate — derived from sales_line · refresh daily
- **Date column:** date
- **Dimensions:** date, store_id, sku_id

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | Trading day (YYYY-MM-DD) |
| store_id | string | Store id (s1–s11, web) |
| sku_id | string | SKU identifier (sku-<category>-NN — joins to products.sku_id) |
| units | number | Units sold |
| gross_sales_inr | number | Gross sales before discount, INR |
| discount_inr | number | Discount value, INR |
| net_sales_inr | number | Net sales after discount, INR (gross − discount) |
| cogs_inr | number | Cost of goods sold, INR |

**Metrics**

#### SKU Net Sales (₹) (`sku_net_sales`)

- **Unit:** ₹
- **Formula:** SUM(net_sales_inr) from sales_sku_day, by SKU/store/date
- **Baseline rule:** Same window shifted back (offsetDays) — no weekday-matched baseline at SKU grain
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.net_sales_inr)
- **Also on:** sales_line [raw] — SUM(sales_line.net_sales_inr)

#### SKU Units Sold (`sku_units`)

- **Unit:** units
- **Formula:** SUM(units) from sales_sku_day, by SKU/store/date
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.units)
- **Also on:** sales_line [raw] — SUM(sales_line.qty)

#### SKU Gross Sales (₹) (`sku_gross_sales`)

- **Unit:** ₹
- **Formula:** SUM(gross_sales_inr) from sales_sku_day
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.gross_sales_inr)
- **Also on:** sales_line [raw] — SUM(sales_line.gross_sales_inr)

#### SKU Discount (₹) (`sku_discount`)

- **Unit:** ₹
- **Formula:** SUM(discount_inr) from sales_sku_day
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.discount_inr)
- **Also on:** sales_line [raw] — SUM(sales_line.discount_inr)

#### SKU COGS (₹) (`sku_cogs`)

- **Unit:** ₹
- **Formula:** SUM(cogs_inr) from sales_sku_day
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.cogs_inr)
- **Also on:** sales_line [raw] — SUM(sales_line.cogs_inr)

#### SKU Discount Rate (%) (`sku_discount_rate_pct`)

- **Unit:** %
- **Formula:** SUM(discount_inr) / SUM(gross_sales_inr) × 100 from sales_sku_day — markdown depth per SKU/store/window
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.discount_inr) ÷ SUM(sales_sku_day.gross_sales_inr)

#### SKU Average Selling Price (₹) (`sku_avg_selling_price`)

- **Unit:** ₹
- **Formula:** SUM(net_sales_inr) / SUM(units) from sales_sku_day — realised price per unit after discount
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_sku_day.net_sales_inr) ÷ SUM(sales_sku_day.units)


### sales_line

Bill lines (v4) — one row per SKU on a bill: qty, gross, discount, net, COGS, the hour, the store, and the identified customer when there is one. The fact behind bill-value distributions.

- **Grain:** one row per bill line (txn_id × sku_id)
- **Use when:** Bill-level questions that need the DISTRIBUTION of bills rather than a total: median / typical bill value, how many bills were above or below ₹X, basket size (lines or units per bill), a bill-value percentile, bills by hour. Use median_bill_value for 'typical bill' — it is the per-bill net (SUM of the bill's lines) then MEDIAN, which v4_trading_day cannot express (it carries only bills and net, so only the mean/ATV). For totals, ATV, bills, margin, the weekday-matched baseline and forecast use v4_trading_day — same numbers, already rolled up, and it carries the baseline this table does not. For SKU/category rollups use sales_sku_day / sku_weekly_sales / order_lines. sku_name, category, price_band — and the PRODUCT (product_id / product_title; a SKU is a variant) — come through the products join on sku_id, so 'top products by net sales' is line_net_sales grouped by product_title; store_name through stores on store_id; a customer's first-order facts (first_order_utm_source, first_order_has_discount_code, …) through customer_facts on customer_id; customer_id is the same key customer_visits / v4_customer_day use, and is NULL on an anonymous bill (about half of physical-store bills and 38% of web bills — NULL means unidentified, not a different customer). store_id 'web' is the online channel; shipping_fee_inr, delivery_status and is_return are populated for web lines only. Does NOT know: footfall/visitors, stock, campaigns, the forecast, or the baseline. A 28-day median over 4.8M lines answers in ~0.3s; the whole history in ~0.5s.
- **Gotchas:** raw, partitioned and the heaviest scan in the universe — for distributions and 2–3 day live windows, not for long trends (those belong on v4_trading_day) · median_bill_value is the per-bill net (SUM of the bill's lines) then MEDIAN — a MEDIAN over lines is a different, smaller number
- **Ask it like:** "What is the typical bill value at Koramangala this month?" · "How many bills were above ₹2,000 yesterday?"
- **Real source:** data/v3/sales_line/ (monthly Parquet partitions)
- **Layer:** raw · refresh daily
- **Date column:** date
- **Dimensions:** date, store_id, hour, sku_id, customer_id, delivery_status

**Columns**

| Column | Type | Meaning |
|---|---|---|
| line_id | string | Bill-line identifier (unique per row) |
| txn_id | string | Bill / transaction identifier — the grouping key for anything per bill |
| date | date | Trading day (YYYY-MM-DD) |
| hour | number | Hour of day the bill was raised (10–20) |
| store_id | string | Store id (s1–s11, web) |
| sku_id | string | SKU identifier (joins to products.sku_id) |
| customer_id | string | Identified customer, or NULL for an anonymous bill |
| qty | number | Units of this SKU on the bill |
| list_price | number | List price per unit, INR |
| gross_sales_inr | number | qty × list_price, INR |
| discount_inr | number | Discount on the line, INR (the SKU-day's discount allocated across its lines) |
| net_sales_inr | number | gross − discount, INR |
| cogs_inr | number | qty × unit cost, INR |
| shipping_fee_inr | number | Shipping fee, INR — web lines only, NULL in stores |
| delivery_status | string | delivered / in_transit / rto — web lines only |
| is_return | boolean | Line was returned — web lines only (stores: false) |

**Metrics**

#### Median Bill Value (₹) (`median_bill_value`)

- **Unit:** ₹
- **Formula:** Per bill: SUM(net_sales_inr) over its lines (grouped by txn_id); then MEDIAN across bills in the window — the typical bill, robust to a few very large baskets. Compare with avg_bill_value / v4_trading_day.atv (the mean).
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** MEDIAN(sales_line.net_sales_inr) — pre-aggregated: SUM grouped by [txn_id], then outer MEDIAN

#### Average Bill Value (₹) (`avg_bill_value`)

- **Unit:** ₹
- **Formula:** Per bill: SUM(net_sales_inr) over its lines; then AVG across bills — identical to v4_trading_day.atv (net ÷ bills) for the same window, computed from the bills themselves.
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** AVG(sales_line.net_sales_inr) — pre-aggregated: SUM grouped by [txn_id], then outer AVG

#### Bills (`bill_count`)

- **Unit:** bills
- **Formula:** COUNT_DISTINCT(txn_id) — bills in the window; equals v4_trading_day.bills (footfall bills for stores, distinct online orders for web).
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(sales_line.txn_id)

#### Units per Bill (`units_per_bill`)

- **Unit:** units
- **Formula:** Per bill: SUM(qty); then AVG across bills — basket size in units (v4_trading_day.upt from the bills themselves).
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** AVG(sales_line.qty) — pre-aggregated: SUM grouped by [txn_id], then outer AVG

#### Lines per Bill (`lines_per_bill`)

- **Unit:** lines
- **Formula:** Per bill: COUNT of lines (distinct SKUs on the bill); then AVG across bills.
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** AVG(sales_line.line_id) — pre-aggregated: COUNT grouped by [txn_id], then outer AVG

#### Net Sales from bill lines (₹) (`line_net_sales`)

- **Unit:** ₹
- **Formula:** SUM(net_sales_inr) over bill lines — the same rupees as v4_trading_day.net_sales and sales_sku_day.sku_net_sales (reconciles exactly); here so a bill-level question can filter by hour, customer or delivery_status and still total.
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(sales_line.net_sales_inr)


### products

Master SKU catalogue (v3 dim_sku) — one CURRENT row per SKU (plus closed-out historical rows for versioned SKUs), with category, cost, and pricing.

- **Grain:** one row per SKU per version (slowly-changing dimension — see is_current caveat below)
- **Use when:** SKU attributes: name, category, subcategory, cost, MRP, list price, price band, evergreen flag, launch date, vendor. The real, complete SKU catalog (24-Aug: previously believed not to exist — inventory.csv/drop_sellthrough.csv were used as thin substitutes; dim_sku actually has all of this, correctly keyed with the same sku_id format every v4/v3 table uses). This is a slowly-changing dimension table (valid_from/valid_to/is_current/change_reason columns track history): a handful of SKUs (3-Sep: cost revisions, MRP/list-price revisions, and category recategorisations) have TWO rows — one closed-out (is_current=false, valid_to set) and one current (is_current=true, valid_to=9999-12-31). Every other SKU still has exactly one row. ALWAYS filter to is_current=true unless the question is explicitly about price/category history — an unfiltered COUNT(sku_id) or join on sku_id double-counts every versioned SKU (126 raw rows vs 120 real SKUs), and an unfiltered join that selects a column which actually changed (category, unit_cost, mrp, list_price) returns an ambiguous/wrong value for that SKU. For markdown depth, price-change cadence, or 'how long since this SKU's price changed' — use fact_price_change instead, a separate finer-grained price-event log kept consistent with this table's current mrp/list_price/unit_cost (2026-09-03). Does NOT know: current on-hand stock (join to v4_inventory_snapshot on sku_id for that).
- **Always filter:** is_current = true — this is a slowly-changing dimension; drop the filter only when the question asks about a SKU's history
- **Gotchas:** sku_name is NOT unique (8 current rows share a name with another) — key every join and every count on sku_id · a "contains" filter on sku_name is a case-insensitive substring, not a search: pass the bare word · PRODUCT vs SKU: a product is product_id (name product_title); a SKU is a VARIANT of a product. In this universe every SKU is its own product (product_id = sku_id, product_title = sku_name), so the two rank the same · name products by product_title in answers, never by product_id or sku_id; two different products can share a title (group by product_id when they must stay apart, and show the title)
- **Ask it like:** "How many current SKUs have 'gift' in the name?" · "Which SKUs launched in the last 90 days?" · "What is the average list price by category?" · "What were our top 10 products by net sales last month?"
- **Real source:** data/v3/dim_sku.parquet
- **Layer:** dimension · refresh on-change
- **Date column:** none — no time axis
- **Dimensions:** sku_id, sku_name, category, category_id, subcategory, character_ip, price_band, is_evergreen, occasion_tag, lifecycle_archetype, vendor_id, is_current, product_id, product_title

**Columns**

| Column | Type | Meaning |
|---|---|---|
| sku_id | string | Unique SKU identifier (sku-<category>-NN — same format as every v4/v3 table) |
| sku_name | string | Product display name |
| category | string | Product category |
| category_id | string | Category slug |
| subcategory | string | Finer-grained product type within category |
| character_ip | string | Licensed character tie-in, when applicable (e.g. Hello Kitty, Doraemon, Snoopy) |
| unit_cost | number | Landing cost per unit, INR |
| mrp | number | Maximum retail price per unit, INR |
| list_price | number | Selling list price per unit, INR |
| price_band | enum | Price bucket for merchandising |
| is_evergreen | boolean | True if always-on (not tied to a time-limited drop) |
| occasion_tag | string | Gifting occasion this SKU is merchandised for, when applicable |
| lifecycle_archetype | string | Sales-pattern archetype (hero, steady, slow_burner, late_bloomer, …) |
| launch_date | date | Date this SKU first went on sale |
| discontinued_date | date | Date discontinued, null if still active |
| vendor_id | string | FK to the supplying vendor |
| is_current | boolean | SCD flag — true for the current record of this SKU. Always filter is_current=true unless deliberately querying price/category history. |
| image_path | string | Catalogue image of the SKU (empty when none) |
| product_id | string | The PRODUCT this SKU is a variant of — the grain 'top products' ranks at. Legacy: = sku_id (no variant tier); a Shopify brand: the Shopify product id (a deleted product: its SKU id) |
| product_title | string | The product's name (Shopify: the product's current title; legacy: = sku_name) — what an answer calls the product |
| product_image | string | The product's image URL, NULL when none is known |

_No metrics defined on this table yet._

### customer_facts

One row per identified customer: their FIRST order (id, date, net, discount code, UTM source/medium, its main category), how many orders they placed, the gap to their second order, and whether they came back within 30 / 60 / 90 / 180 days of the first.

- **Grain:** one row per identified customer (customer_id); first_purchase_date is the date axis
- **Use when:** Questions about customers by what their FIRST order was, or whether they came back: repeat rate by first-order discount code, UTM source, category or store — repeat_rate (lifetime: ever placed a second order) is the DEFAULT when the question names no window ('repeat rate by …', 'lose customers after the first order', 'second-order rate'); repeat_rate_30d/60d/90d/180d only when it names one — grouped by first_order_has_discount_code / first_order_utm_source / first_order_category; which first category becomes repeat buyers (customer_count filtered orders_count >= 2, grouped by first_order_category); how long until the second order (median_days_to_second_order); customers acquired in a window (a dateRange filters first_purchase_date — omit it for all customers). Join it to sales_line / order_facts on customer_id to slice ORDERS by a customer-level fact. Use v4_customer_day for fresh-vs-repeat SALES in a window and customers_came_back for one window's customers returning in the next.
- **Gotchas:** right-censoring: repeat_within_<N>d is NULL when the first purchase is fewer than N days before the data's last day — that customer has not had the whole window. The repeat_rate_* metrics count only non-NULL rows; quote how many customers had the full window (customer_count filtered repeat_within_<N>d is_not_null), and when the cohort may be recent (a split by first_order_utm_source — stores usually start recording UTM part-way through their history — or a recent dateRange) plan repeat_rate_30d ALONGSIDE the longer window in the same plan: if the longer one comes back NULL for a group, nobody in it has been watched that long yet, so answer with the 30-day rate and say the longer one cannot exist yet · first means first in the order history this data holds: a customer who bought before the history begins looks new · first_order_category is the category with the HIGHEST TOTAL net sales across the first order's lines (each category's lines summed, not its single largest line) — one category per customer, even when the first order held several · the 30/60/90/180-day repeat rates are DIFFERENT cohorts: each counts only customers watched that long, so the longer windows hold fewer, older customers — a rate that falls from 30 to 90 days is a smaller, older cohort, never 'customers stop coming back' (a customer who repeated within 30 days also repeated within 90). Compare groups on ONE rate; for 'which group loses customers' use repeat_rate (lifetime) with its own base, and leave out groups under 30 customers · no product here: a customer's FIRST-ORDER PRODUCT (repeat rate by first product) is a custom query over the order lines — from sales_line joined to order_facts on "txn_id=order_id" (is_first_order = 1), to dim_sku on sku_id (is_current = true; product_title) and to customer_facts on customer_id (orders_count); group by customer_id + product_title, then by product_title: customers, and repeat customers where orders_count >= 2. Never join customer_facts to dim_sku · this universe records no discount codes or UTM on orders: first_order_has_discount_code, first_order_discount_code and first_order_utm_* are NULL for every customer — say the data does not record them, never read NULL as 'full price' or 'no source' · customers only: anonymous orders (no customer id) are not here · orders ≠ visit-days: v4_customer_day rows are customer-DAYS (two orders on one day are one row) — for 'customers with 3+ orders', lapsed buyers by order count and every order-count threshold use orders_count here, never a count of visit rows
- **Ask it like:** "Do customers whose first order used a discount code come back within 60 days more often than full-price customers?" · "Which traffic source brings customers with the highest 30-day repeat rate?" · "Which category is most often the first purchase of customers who became repeat buyers?"
- **Real source:** data/v3/customer_facts.parquet
- **Layer:** dimension — derived from order_facts, sales_line, dim_sku · refresh daily
- **Date column:** first_purchase_date
- **Dimensions:** first_purchase_date, first_order_store_id, first_order_has_discount_code, first_order_discount_code, first_order_utm_source, first_order_utm_medium, first_order_category, orders_count, repeat_within_30d, repeat_within_60d, repeat_within_90d, repeat_within_180d

**Columns**

| Column | Type | Meaning |
|---|---|---|
| customer_id | string | Identified customer (the key sales_line / order_facts / v4_customer_day carry) |
| first_order_id | string | The customer's first order (order_facts.order_id / sales_line.txn_id) |
| first_purchase_date | date | Day of the first order (= dim_customer.first_purchase_date) |
| first_order_store_id | string | Store of the first order ('web' = online) |
| first_order_net_sales_inr | number | Net sales of the first order, INR |
| first_order_discount_inr | number | Discount on the first order, INR (any discount, code or not) |
| first_order_has_discount_code | number | 1 = the first order carried a discount code, 0 = it did not, NULL = the source records no codes |
| first_order_discount_code | string | The first order's discount code (the first one when several), NULL when none or not recorded |
| first_order_utm_source | string | UTM source of the first order, NULL when it carried none or none is recorded |
| first_order_utm_medium | string | UTM medium of the first order |
| first_order_category | string | ONE category per customer: the category with the HIGHEST TOTAL net sales across the first order's lines (each category's lines summed; ties: the category name, alphabetically) — when the first order held several categories, the others are not counted; say so when quoting it |
| orders_count | number | ORDERS the customer placed in the whole history (2+ = a repeat buyer) — real orders, not visit-days (two orders on one day count 2) |
| lifetime_net_sales_inr | number | Net sales over all the customer's orders, INR |
| last_order_date | date | Day of the latest order |
| second_order_gap_days | number | Days from the first order to the second; NULL for a one-order customer |
| days_observed | number | Days from the first order to the data's last day — how long the customer has been watched |
| repeat_within_30d | number | 1 = a second order within 30 days of the first, 0 = none, NULL = fewer than 30 days observed (right-censored) |
| repeat_within_60d | number | As repeat_within_30d, for 60 days |
| repeat_within_90d | number | As repeat_within_30d, for 90 days |
| repeat_within_180d | number | As repeat_within_30d, for 180 days |

**Metrics**

#### Customers (`customer_count`)

- **Unit:** customers
- **Formula:** COUNT(DISTINCT customer_id) over customer_facts — group by a first-order fact; filter orders_count >= 2 for repeat buyers; a dateRange selects customers by first_purchase_date (acquired in the window)
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(customer_facts.customer_id)

#### Repeat Rate, Lifetime (%) (`repeat_rate`)

- **Unit:** %
- **Formula:** COUNT(customers with orders_count >= 2) ÷ COUNT(customers) × 100 — of the customers (acquired in the window when a dateRange is given), the share who ever placed a second order in the synced history. The default repeat rate when no window is named; group by first_order_category / first_order_utm_source / first_order_discount_code / first_order_store_id. Recent customers have had less time to come back, so a group acquired mostly in the last weeks reads low — say so when groups differ in age
- **Baseline rule:** The other first-order groups of the same history (e.g. one category vs the store-wide rate)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(customer_facts.customer_id) — WHERE orders_count gte 2 ÷ COUNT_DISTINCT(customer_facts.customer_id)

#### Repeat Rate within 30 Days (%) (`repeat_rate_30d`)

- **Unit:** %
- **Formula:** SUM(repeat_within_30d) ÷ COUNT(repeat_within_30d) × 100 — of the customers observed for at least 30 days after their first order, the share who placed a second order within 30 days of it; right-censored customers (NULL) are left out of both sides. Group by first_order_has_discount_code / first_order_utm_source / first_order_category / first_order_store_id
- **Baseline rule:** The other first-order groups of the same cohort (e.g. code vs full price)
- **Computable:** yes
- **Spec:** SUM(customer_facts.repeat_within_30d) ÷ COUNT(customer_facts.repeat_within_30d)

#### Repeat Rate within 60 Days (%) (`repeat_rate_60d`)

- **Unit:** %
- **Formula:** SUM(repeat_within_60d) ÷ COUNT(repeat_within_60d) × 100 — as repeat_rate_30d, over customers observed for at least 60 days
- **Baseline rule:** The other first-order groups of the same cohort (e.g. code vs full price)
- **Computable:** yes
- **Spec:** SUM(customer_facts.repeat_within_60d) ÷ COUNT(customer_facts.repeat_within_60d)

#### Repeat Rate within 90 Days (%) (`repeat_rate_90d`)

- **Unit:** %
- **Formula:** SUM(repeat_within_90d) ÷ COUNT(repeat_within_90d) × 100 — as repeat_rate_30d, over customers observed for at least 90 days
- **Baseline rule:** The other first-order groups of the same cohort (e.g. code vs full price)
- **Computable:** yes
- **Spec:** SUM(customer_facts.repeat_within_90d) ÷ COUNT(customer_facts.repeat_within_90d)

#### Repeat Rate within 180 Days (%) (`repeat_rate_180d`)

- **Unit:** %
- **Formula:** SUM(repeat_within_180d) ÷ COUNT(repeat_within_180d) × 100 — as repeat_rate_30d, over customers observed for at least 180 days
- **Baseline rule:** The other first-order groups of the same cohort (e.g. code vs full price)
- **Computable:** yes
- **Spec:** SUM(customer_facts.repeat_within_180d) ÷ COUNT(customer_facts.repeat_within_180d)

#### Median Days to Second Order (`median_days_to_second_order`)

- **Unit:** days
- **Formula:** MEDIAN(second_order_gap_days) over customers with a second order. Its base is the REPEAT customers in each group (customer_count filtered second_order_gap_days is_not_null), not all customers — quote that count beside each median, and caveat a median over fewer than 30 repeat customers as a small base
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** MEDIAN(customer_facts.second_order_gap_days)


### order_facts

One row per order (a bill — sales_line's txn_id): store, day, net sales, units, lines, and the customer's ORDER SEQUENCE (order_seq, is_first_order), the order's discount code and UTM source/medium.

- **Grain:** one row per order (order_id = sales_line.txn_id)
- **Use when:** Order-level questions that need where the order sits in the customer's history or what the order carried: first orders vs repeat orders (is_first_order / order_seq — AOV of first orders, revenue from 2nd+ orders), orders with a discount code, orders by UTM source, AOV by any of those (avg_order_value). For plain order counts and AOV over time v4_trading_day / sales_line are cheaper; for a customer-level fact on an order join customer_facts on customer_id.
- **Gotchas:** order_seq and is_first_order are NULL on anonymous orders (no customer id) — they are nobody's nth order · this universe records no discount codes or UTM on orders: order_has_discount_code, discount_code, utm_source and utm_medium are NULL on every order — say so, never read NULL as 'no code' or 'no source' · a SQL view rebuilt from sales_line on every call: fine for any window, but prefer v4_trading_day for long plain trends
- **Ask it like:** "What is the average value of first orders vs repeat orders in the last 90 days?" · "What share of last month's orders used a discount code?"
- **Real source:** order_facts
- **Layer:** intermediate — derived from sales_line, fact_order_line · refresh daily
- **Date column:** order_date
- **Dimensions:** order_date, store_id, customer_id, order_seq, is_first_order, order_has_discount_code, discount_code, utm_source, utm_medium

**Columns**

| Column | Type | Meaning |
|---|---|---|
| order_id | string | Order / bill id (= sales_line.txn_id; for a Shopify brand the Shopify order id) |
| customer_id | string | Identified customer, NULL for an anonymous order |
| order_date | date | Day of the order |
| store_id | string | Store ('web' = online) |
| order_ts | date | Order timestamp (the source's order time, else day + hour) — what order_seq is ranked by |
| net_sales_inr | number | Net sales of the order (sum of its lines), INR |
| gross_sales_inr | number | Gross sales of the order, INR |
| discount_inr | number | Discount on the order, INR (code or not) |
| units | number | Units on the order |
| lines | number | Lines (SKUs) on the order |
| order_seq | number | The customer's nth order (1 = first), NULL when anonymous |
| is_first_order | number | 1 = the customer's first order, 0 = a repeat order, NULL when anonymous |
| order_has_discount_code | number | 1 = the order carried a discount code, 0 = none, NULL = not recorded |
| discount_code | string | The order's discount code (the first when several) |
| utm_source | string | UTM source the order carried |
| utm_medium | string | UTM medium the order carried |
| txn_id | string | = order_id under sales_line's name for it — the key sales_line joins on (sales_line_to_order_facts) |

**Metrics**

#### Orders (`order_count`)

- **Unit:** orders
- **Formula:** COUNT(DISTINCT order_id) over order_facts — split by is_first_order / order_has_discount_code / utm_source
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(order_facts.order_id)

#### Average Order Value (₹) (`avg_order_value`)

- **Unit:** ₹
- **Formula:** AVG(net_sales_inr) over order_facts (each row is one order) — split by is_first_order, order_has_discount_code or utm_source
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** AVG(order_facts.net_sales_inr)

#### Orders with a Discount Code (%) (`discount_code_order_share`)

- **Unit:** %
- **Formula:** SUM(order_has_discount_code) ÷ COUNT(order_has_discount_code) × 100 — over the orders whose codes are recorded
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** SUM(order_facts.order_has_discount_code) ÷ COUNT(order_facts.order_has_discount_code)


### product_facts

One row per PRODUCT (product_id; a SKU is a variant): its name, image and category, its LAUNCH (first sale) and what it sold in its first 30 days on sale, plus units and net sales to date.

- **Grain:** one row per product that has sold (product_id); product_launch_date is the date axis
- **Use when:** Launch questions: products launched in a window (a dateRange filters product_launch_date), which launches sold fastest in their first 30 days (launch_units_30d / launch_net_sales_30d grouped by product_title), the typical launch (typical_launch_units_30d = the MEDIAN over products), launches by category. For a product's sales in a calendar window use sales_line / sales_sku_day joined to products and grouped by product_title.
- **Gotchas:** launch = the FIRST SALE of the product's TITLE in the data — a product re-listed under an existing title (a new product id) is not a launch: it shares the title's launch date and first-30-day window; products already selling when the history begins have launch_is_history_start = true (their real launch is earlier) — leave them out of launch comparisons · product_units_first_30d / product_net_sales_first_30d are NULL while a product is younger than 30 days (right-censored) — compare young launches per day (product_units_to_date ÷ days_on_sale) and say they are young · rank and name launches by product_title — the first-30-day sums are then each title's own; grouped by product_id, a row is one listing's share of its title's window
- **Ask it like:** "For products launched in the last 6 months, which sold fastest in their first 30 days compared with our typical launch?"
- **Real source:** data/v3/product_facts.parquet
- **Layer:** dimension — derived from dim_sku, sales_line · refresh daily
- **Date column:** product_launch_date
- **Dimensions:** product_id, product_title, category, product_launch_date, launch_is_history_start

**Columns**

| Column | Type | Meaning |
|---|---|---|
| product_id | string | Product id (products.product_id) |
| product_title | string | Product name — what an answer calls it |
| product_image | string | Product image URL, NULL when none is known |
| category | string | Product category |
| product_launch_date | date | First sale of the product's title (any product id or SKU carrying it) |
| launch_is_history_start | boolean | true = the first sale is the history's first day (launched before the data begins) |
| days_on_sale | number | Days from launch to the data's last day, inclusive |
| product_units_first_30d | number | Units sold in the launch day + 29 days; NULL when younger than 30 days |
| product_net_sales_first_30d | number | Net sales in the launch day + 29 days, INR; NULL when younger than 30 days |
| product_units_to_date | number | Units sold since launch |
| product_net_sales_to_date | number | Net sales since launch, INR |
| skus_sold | number | How many of the product's SKUs (variants) have sold |

**Metrics**

#### Products Launched (`products_launched`)

- **Unit:** products
- **Formula:** COUNT(DISTINCT product_id) by product_launch_date (first sale) in the window
- **Baseline rule:** Same window shifted back (offsetDays)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(product_facts.product_id)

#### Units in First 30 Days (`launch_units_30d`)

- **Unit:** units
- **Formula:** SUM(product_units_first_30d) — group by product_title (or product_id) for each launch's first-30-day units; products younger than 30 days are NULL and drop out
- **Baseline rule:** vs typical_launch_units_30d (the median launch of the same window)
- **Computable:** yes
- **Spec:** SUM(product_facts.product_units_first_30d)

#### Typical Launch: Units in First 30 Days (`typical_launch_units_30d`)

- **Unit:** units
- **Formula:** MEDIAN(product_units_first_30d) over the products launched in the window that have a full 30 days — the typical launch
- **Baseline rule:** n/a — this IS the baseline for launch_units_30d (the typical launch)
- **Computable:** yes
- **Spec:** MEDIAN(product_facts.product_units_first_30d)
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Net Sales in First 30 Days (₹) (`launch_net_sales_30d`)

- **Unit:** ₹
- **Formula:** SUM(product_net_sales_first_30d) — group by product_title for each launch
- **Baseline rule:** vs typical_launch_net_sales_30d
- **Computable:** yes
- **Spec:** SUM(product_facts.product_net_sales_first_30d)

#### Typical Launch: Net Sales in First 30 Days (₹) (`typical_launch_net_sales_30d`)

- **Unit:** ₹
- **Formula:** MEDIAN(product_net_sales_first_30d) over the products launched in the window with a full 30 days
- **Baseline rule:** n/a — this IS the baseline for launch_net_sales_30d (the typical launch)
- **Computable:** yes
- **Spec:** MEDIAN(product_facts.product_net_sales_first_30d)
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan


### stores

Store master — one row per physical location.

- **Grain:** one row per store
- **Use when:** Store metadata: sqft, staff count, zone, flat planning baseline. Not a CSV — served from the data service's store config. Use as the denominator/join side for per-store ratios (e.g. sales per sqft). CAUTION: baseline_daily_sales here is the FLAT all-days planning number — above/below-baseline performance claims must use orders.baseline (weekday-matched) instead, and any shown baseline figure must be labeled with which definition it is. Knows: physical attributes, zone, flat baselines. Does NOT know: sales (join to sales_daily), customers, demographics.
- **Real source:** not a CSV — config/derived
- **Layer:** dimension · refresh on-change
- **Date column:** none — no time axis
- **Dimensions:** store_id, store_name, zone

**Columns**

| Column | Type | Meaning |
|---|---|---|
| store_id | string | Unique store identifier (s1–s11) |
| name | string | Store display name (e.g. Koramangala, Jayanagar) |
| location | string | Full address / locality descriptor |
| zone | enum | Broad zone grouping for reporting |
| open_date | date | Date the store opened (YYYY-MM-DD) |
| sqft | number | Store floor area in square feet |
| staff_count | number | Number of staff rostered at the store |
| baseline_daily_sales | number | Expected daily sales in INR, used for pacing targets |

**Metrics**

#### Sales per Sq Ft (₹) (`sales_per_sqft`)

- **Unit:** ₹/sqft
- **Formula:** SUM(net_sales_inr) over v4_trading_day store-grain rows ÷ sqft — scope with a store_id filter (the only store key both sides carry) or group by store_id
- **Baseline rule:** Store's own 4-week trailing median
- **Computable:** yes
- **Spec:** SUM(agg_trading_day.net_sales_inr) — WHERE grain_level eq "store" ÷ store attribute: sqft (from config, not a CSV)


### campaigns

Campaigns (v4) — WhatsApp/SMS sends with a 10% holdout; one header row per campaign plus a per-recipient send fact.

- **Grain:** one row per campaign (agg_campaign); one row per recipient on campaign_send
- **Use when:** Campaign performance with real holdout math on the v3 universe: lift, incremental revenue, iROI, cost per incremental rupee (per campaign, from agg_campaign) and the funnel/arm rates — delivery, open, treated vs holdout purchase rate and avg basket, revenue per 1000 sent (ratios over campaign_send, so they can be filtered to one campaign, channel, offer_type or send window). 12 campaigns, Mar-2025 → Jun-2026, ids cmp01…cmp12. Conversion = an identified-customer purchase within 30 days of sent_date. Knows: who was messaged, arm, channel, offer type, delivered/opened/clicked, 30-day revenue per recipient, cost. Does NOT know: match rate (every recipient is an identified customer by construction — campaign_match_rate is not computable), creative content, or which SKUs a converted recipient bought.
- **Real source:** data/v3/agg_campaign.parquet
- **Layer:** aggregate — derived from comms_send, fact_customer_visit, dim_campaign · refresh daily
- **Date column:** sent_date
- **Dimensions:** campaign_id, campaign_name, channel, offer_type, sent_date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| campaign_id | string | Unique campaign identifier (cmp01…cmp12) |
| campaign_name | string | Campaign display name |
| sent_date | date | Date the campaign was sent (YYYY-MM-DD) |
| channel | enum | Delivery channel |
| offer_type | enum | The offer mechanic |
| targeted | number | Recipients in the send, treated + holdout (agg_campaign) |
| treated | number | Recipients who were actually messaged (agg_campaign) |
| holdout | number | Recipients held out as the control group, ~10% (agg_campaign) |
| delivered | number | Messages that reached the recipient (agg_campaign count; 0/1 per row on campaign_send) |
| opened | number | Delivered messages that were opened (agg_campaign count; 0/1 per row on campaign_send) |
| treated_conv | number | Treated recipients who bought within 30 days of send (agg_campaign) |
| holdout_conv | number | Holdout recipients who bought within 30 days of send (agg_campaign) |
| lift_pp | number | treated purchase rate − holdout purchase rate, percentage points (agg_campaign) |
| incremental_revenue_inr | number | (treated revenue per head − holdout revenue per head) × treated count, INR — can be negative (agg_campaign) |
| cost_inr | number | Campaign cost, INR (agg_campaign / dim_campaign) |
| iroi | number | incremental_revenue_inr ÷ cost_inr (agg_campaign) |
| arm | enum | campaign_send only — which group the recipient was in |
| converted | number | campaign_send only — 1 if the recipient bought within 30 days of send |
| revenue_30d_inr | number | campaign_send only — the recipient's identified spend in the 30 days after send, INR |

**Metrics**

#### Incremental Revenue (₹) (`incremental_revenue`)

- **Unit:** ₹
- **Formula:** SUM(incremental_revenue_inr) from agg_campaign — per campaign: (treated 30-day revenue per head − holdout 30-day revenue per head) × treated count
- **Baseline rule:** Holdout group — the counterfactual; negative means the holdout out-spent the treated group
- **Computable:** yes
- **Spec:** SUM(agg_campaign.incremental_revenue_inr)

#### Campaign ROI (×) (`roi`)

- **Unit:** ×
- **Formula:** SUM(incremental_revenue_inr) / SUM(cost_inr) from agg_campaign — pooled over the campaigns in scope (one campaign: its own iroi)
- **Baseline rule:** Breakeven = 1.0×; target >2× for WhatsApp sends
- **Computable:** yes
- **Spec:** SUM(agg_campaign.incremental_revenue_inr) ÷ SUM(agg_campaign.cost_inr)

#### Incremental Lift (pp) (`incremental_lift_pp`)

- **Unit:** pp
- **Formula:** AVG(lift_pp) from agg_campaign — per campaign: treated 30-day purchase rate − holdout 30-day purchase rate, in percentage points
- **Baseline rule:** 0 pp = no lift; meaningful lift typically >1.5 pp for this audience
- **Computable:** yes
- **Spec:** AVG(agg_campaign.lift_pp)

#### Campaign Match Rate (%) (`campaign_match_rate`)

- **Unit:** %
- **Formula:** recipients matched to a billing identity ÷ recipients × 100 — an identity-resolution quality gauge
- **Baseline rule:** Indian retail match rates run 40–70%; when a source carries it, always report alongside incremental_revenue
- **Computable:** no
- **Spec:** NOT COMPUTABLE — comms_send is keyed on identified customers — every recipient is matched by construction, so there is no unmatched-recipient count to measure (reporting 100% would be a fabrication) (unblocked by: a comms export that includes recipients who could not be linked to a customer identity)

#### Treated Group Purchase Rate (%) (`treated_purchase_rate`)

- **Unit:** %
- **Formula:** SUM(converted) / COUNT(recipients) over campaign_send rows with arm = treated — share of messaged recipients who bought within 30 days of send
- **Baseline rule:** Compare against holdout_purchase_rate for the same campaign, never in isolation
- **Computable:** yes
- **Spec:** SUM(campaign_send.converted) — WHERE arm eq "treated" ÷ COUNT(campaign_send.customer_id) — WHERE arm eq "treated"

#### Holdout Group Purchase Rate (%) (`holdout_purchase_rate`)

- **Unit:** %
- **Formula:** SUM(converted) / COUNT(recipients) over campaign_send rows with arm = holdout — share of held-out recipients who bought within 30 days of send anyway
- **Baseline rule:** The counterfactual — what treated would have done without the campaign
- **Computable:** yes
- **Spec:** SUM(campaign_send.converted) — WHERE arm eq "holdout" ÷ COUNT(campaign_send.customer_id) — WHERE arm eq "holdout"

#### Treated Group Avg Basket (₹) (`treated_avg_basket`)

- **Unit:** ₹
- **Formula:** SUM(revenue_30d_inr) / SUM(converted) over campaign_send rows with arm = treated — 30-day spend per converting treated recipient
- **Baseline rule:** Compare against holdout_avg_basket for basket-size lift, separate from purchase-rate lift
- **Computable:** yes
- **Spec:** SUM(campaign_send.revenue_30d_inr) — WHERE arm eq "treated" ÷ SUM(campaign_send.converted) — WHERE arm eq "treated"

#### Holdout Group Avg Basket (₹) (`holdout_avg_basket`)

- **Unit:** ₹
- **Formula:** SUM(revenue_30d_inr) / SUM(converted) over campaign_send rows with arm = holdout — 30-day spend per converting holdout recipient
- **Baseline rule:** The counterfactual basket size
- **Computable:** yes
- **Spec:** SUM(campaign_send.revenue_30d_inr) — WHERE arm eq "holdout" ÷ SUM(campaign_send.converted) — WHERE arm eq "holdout"

#### Delivery Rate (%) (`delivery_rate`)

- **Unit:** %
- **Formula:** SUM(delivered) / COUNT(recipients) over campaign_send — pooled across the recipients in scope, both arms
- **Baseline rule:** WhatsApp/SMS typically 85-95%; a lower rate signals a stale or invalid number list
- **Computable:** yes
- **Spec:** SUM(campaign_send.delivered) ÷ COUNT(campaign_send.customer_id)

#### Open Rate (%) (`open_rate`)

- **Unit:** %
- **Formula:** SUM(opened) / SUM(delivered) over campaign_send — pooled across the recipients in scope
- **Baseline rule:** Indian WhatsApp campaigns typically 35-55%
- **Computable:** yes
- **Spec:** SUM(campaign_send.opened) ÷ SUM(campaign_send.delivered)

#### Revenue per 1000 Sent (₹) (`revenue_per_1000_sent`)

- **Unit:** ₹
- **Formula:** SUM(revenue_30d_inr, arm = treated) / COUNT(recipients, both arms) × 1000 over campaign_send — treated 30-day revenue per thousand recipients targeted
- **Baseline rule:** Efficiency metric — compare across campaigns of different sizes
- **Computable:** yes
- **Spec:** SUM(campaign_send.revenue_30d_inr) — WHERE arm eq "treated" ÷ COUNT(campaign_send.customer_id)

#### Cost per Incremental ₹ (×) (`cost_per_incremental_rupee`)

- **Unit:** ₹
- **Formula:** SUM(cost_inr) / SUM(incremental_revenue_inr) from agg_campaign — the inverse of roi; negative when the campaign lost incremental revenue
- **Baseline rule:** Below 1.0 means the campaign is profitable on incremental revenue alone
- **Computable:** yes
- **Spec:** SUM(agg_campaign.cost_inr) ÷ SUM(agg_campaign.incremental_revenue_inr)


### meta_ads

Meta Ads (Facebook/Instagram) — spend and Meta's own results per ad per day, beside the web orders each ad actually brought (joined by utm_content).

- **Grain:** one row per ad per day
- **Use when:** Ad spend, return on ad spend, cost per order and 'where is ad money burning' for the web store's Meta account: 3 campaigns (prospecting, retargeting, Advantage+), 7 adsets, 14 ads, 11-Apr-2026 → 8-Aug-2026 (the Pixel window). ROAS here is attributed net sales on JOINED orders ÷ spend — the honest number; meta_reported_roas is Meta's own claim, which over-counts. Knows: spend, impressions, link clicks, Meta's purchase count/value, joined orders, their net sales and gross margin, by campaign/adset/ad/day and the category an ad promotes. Does NOT know: audiences, creative content, placements, hourly delivery, or which products a joined order contained (join fact_order_line for that).
- **Gotchas:** Attribution is last click with a utm_content: an order is credited to one ad on its purchase day. Orders from instagram sessions only; other channels carry no ad · meta_purchases / meta_purchase_value_inr are Meta's OWN count (it counts view-through and modelled conversions; the data does not record Meta's attribution window) and run ~40% above joined orders — never use them for ROAS unless the question asks what Meta reports · Spend is per spending day; a day an ad spent but sold nothing has attributed_* = 0, not missing
- **Ask it like:** "Which adsets are below breakeven this month?" · "How did Meta spend do last week?" · "What is our return on ad spend by campaign?"
- **Real source:** agg_meta_ad_day
- **Layer:** aggregate — derived from fact_meta_ad_day, bridge_order_meta_ad, fact_order_line, dim_meta_ad · refresh daily
- **Date column:** date
- **Dimensions:** date, campaign_name, campaign_type, adset_name, ad_name, promoted_category

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | The day (YYYY-MM-DD) |
| campaign_id | string | Meta campaign id (mc_*) |
| campaign_name | string | Meta campaign name |
| campaign_type | enum | Campaign role |
| adset_id | string | Meta adset id (mas_*) |
| adset_name | string | Meta adset name, e.g. 'Broad · Drinkware' |
| ad_id | string | Meta ad id (mad_*) — the utm_content on the landing URL |
| ad_name | string | Meta ad (creative) name |
| promoted_category | string | Product category the adset promotes; null for catalogue-wide or audience adsets |
| spend_inr | number | Amount spent that day, INR (Meta) |
| impressions | number | Impressions that day (Meta) |
| link_clicks | number | Link clicks that day (Meta) |
| meta_purchases | number | Purchases Meta itself reports for the ad that day (over-counts joined orders) |
| meta_purchase_value_inr | number | Purchase value Meta itself reports, INR |
| attributed_orders | number | Web orders joined to the ad by utm_content, placed that day |
| attributed_net_sales_inr | number | Net sales of those joined orders, INR (fact_order_line) |
| attributed_gross_margin_inr | number | Net sales − COGS of those joined orders, INR |

**Metrics**

#### Meta Spend (₹) (`meta_spend`)

- **Unit:** ₹
- **Formula:** SUM(spend_inr) from agg_meta_ad_day
- **Baseline rule:** Same weekday over the prior 4 weeks
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.spend_inr)

#### Net Sales from Meta Ads (₹) (`meta_attributed_net_sales`)

- **Unit:** ₹
- **Formula:** SUM(attributed_net_sales_inr) from agg_meta_ad_day — net sales of web orders joined to a Meta ad by utm_content
- **Baseline rule:** Same weekday over the prior 4 weeks
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.attributed_net_sales_inr)

#### Orders from Meta Ads (`meta_attributed_orders`)

- **Unit:** count
- **Formula:** SUM(attributed_orders) from agg_meta_ad_day — web orders joined to a Meta ad by utm_content
- **Baseline rule:** Same weekday over the prior 4 weeks
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.attributed_orders)

#### Purchases Meta Reports (`meta_reported_purchases`)

- **Unit:** count
- **Formula:** SUM(meta_purchases) from agg_meta_ad_day — Meta's own purchase count, including view-through and modelled conversions; compare with meta_attributed_orders (joined orders)
- **Baseline rule:** Compare with meta_attributed_orders: the gap is what Meta counts that never became a joined order
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.meta_purchases)

#### Return on Ad Spend (×) (`roas`)

- **Unit:** ×
- **Formula:** SUM(attributed_net_sales_inr) / SUM(spend_inr) from agg_meta_ad_day — on joined orders, not Meta's own count
- **Baseline rule:** Breakeven = 2.0× (1 ÷ gross margin); below it an adset loses money on its orders
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.attributed_net_sales_inr) ÷ SUM(agg_meta_ad_day.spend_inr)

#### ROAS as Meta Reports It (×) (`meta_reported_roas`)

- **Unit:** ×
- **Formula:** SUM(meta_purchase_value_inr) / SUM(spend_inr) from agg_meta_ad_day — Meta's own claim, including view-through and modelled purchases
- **Baseline rule:** Compare with roas: the gap is what Meta counts that never became a joined order
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.meta_purchase_value_inr) ÷ SUM(agg_meta_ad_day.spend_inr)

#### Cost per Joined Order (₹) (`meta_cost_per_order`)

- **Unit:** ₹
- **Formula:** SUM(spend_inr) / SUM(attributed_orders) from agg_meta_ad_day
- **Baseline rule:** Same weekday over the prior 4 weeks
- **Computable:** yes
- **Spec:** SUM(agg_meta_ad_day.spend_inr) ÷ SUM(agg_meta_ad_day.attributed_orders)

#### Spend on Adsets Below Breakeven (₹) (`meta_spend_below_breakeven`)

- **Unit:** ₹
- **Formula:** SUM(spend_inr) in the window (default last 30 days) on adsets whose ROAS on joined orders (attributed net sales ÷ spend) is under business_targets.meta_roas_breakeven AND that were under it on at least 6 spending days.
- **Baseline rule:** Breakeven = 2.0×; 0 means no adset is burning money
- **Computable:** yes
- **Spec:** undefined

#### Days Below Breakeven (`meta_adset_days_below_breakeven`)

- **Unit:** days
- **Formula:** Per adset, COUNT of spending days in the window (default last 30 days) whose ROAS on joined orders was under business_targets.meta_roas_breakeven; ungrouped, adset-days.
- **Baseline rule:** 6 or more days in 30 marks an adset as burning when its window ROAS is also under breakeven
- **Computable:** yes
- **Spec:** undefined


### hourly_billing

Hourly trading (v4) — net sales, bills and units per store × trading day × hour (10:00–20:00), from agg_trading_hour.

- **Grain:** one row per store × calendar date × hour (grain_level='store'); a pre-summed network rollup shares the table under grain_level='network'
- **Use when:** Intra-day patterns: revenue or bills by hour, which hours a store trades hardest, an hour's sales vs its usual. Always keep grain_level='store' (the metric spec does) — the 'network' rows are a rollup, not extra stores. Expected/pacing curves are computed by the data service (/data/v3/pulse/store-hourly, /data/v3/hourly/today), not stored, so hourly_pacing and billing_gap stay endpoint-backed. Knows: hour, store, date, net sales, bills, units. Does NOT know: staff on shift, expected curves.
- **Always filter:** grain_level = 'store' (the metric spec applies it; when grouping or summing yourself, keep it or the NETWORK rows double every total)
- **Gotchas:** Rows exist only for hours 10–20 (11 per store per day, dense — no missing hours). 'Average per hour of the day' divides by 11, not 24 · store_id 'NETWORK' rows (grain_level 'network') are a pre-summed rollup that equals the sum of the store rows; never mix the two grains in one query · store_id 'web' has hourly rows too; 'the stores' means store_id != 'web'
- **Ask it like:** "Which hour does Jayanagar bill the most on Saturdays?" · "Net sales by hour yesterday across the network"
- **Real source:** data/v3/agg_trading_hour.parquet
- **Layer:** aggregate — derived from sales_sku_day, footfall, fact_order_line, forecast_sku_day · refresh hourly
- **Date column:** date
- **Dimensions:** store_id, date, hour, grain_level

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | Trading day (YYYY-MM-DD) |
| hour | number | Hour of day the bills fell in (10–20) |
| store_id | string | Store id (s1–s11, web) — 'NETWORK' on rollup rows |
| grain_level | enum | Row grain |
| net_sales_inr | number | Net sales in that hour, INR |
| bills | number | Bills completed in that hour |
| units | number | Units sold in that hour |

**Metrics**

#### Hourly Revenue (₹) (`hourly_revenue`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) over store-grain agg_trading_hour rows, by hour/store/date — sums to v4_trading_day.net_sales for the same day
- **Baseline rule:** vs the same hours in the prior like-for-like period
- **Computable:** yes
- **Spec:** SUM(agg_trading_hour.net_sales_inr) — WHERE grain_level eq "store"

#### Network Pacing vs Curve (%) (`hourly_pacing`)

- **Unit:** %
- **Formula:** SUM(revenue_actual) / SUM(revenue_expected) × 100 at current hour, aggregated across stores
- **Baseline rule:** Curve-phased, not linear — deviations >12% trigger R2 trading alert
- **Computable:** no
- **Spec:** NOT COMPUTABLE — expected-curve values are computed by /data/v3/pulse/store-hourly and /data/v3/hourly/today, not stored as columns (unblocked by: precomputed expected columns on agg_trading_hour, or executor curve support)

#### Billing Gap (bills/hour) (`billing_gap`)

- **Unit:** bills
- **Formula:** bills_expected - bills_actual for a given store × hour
- **Baseline rule:** Alert if gap persists for 2+ consecutive hours at same store
- **Computable:** no
- **Spec:** NOT COMPUTABLE — bills_expected is computed from the weekday-matched hourly curve by the data service, not stored as a column (unblocked by: precomputed expected columns, or executor curve support)


### calendar

Retail calendar — one row per date with the occasion/festival mapping (Rakhi, Diwali, Friendship Day…), holiday and payday flags. Backed by v3 dim_date, which is itself derived from the curated dim_occasion calendar (real Karnataka dates, 2025–2026).

- **Grain:** one row per calendar date (2025-02-01 → 2026-12-31)
- **Use when:** Any 'was it a festival/occasion?' or seasonality question, and as the join side that lets dated fact tables slice by occasion — e.g. net sales by occasion_phase (pre/peak/post). occasion_code is the machine key (raksha_bandhan, friendship_day, diwali…); occasion_phase says where in the occasion window a date falls; NULL occasion columns = ordinary trading day. For the occasion master (peak dates, window lengths, is_major) see product.py's dim_occasion — not exposed as a table here.
- **Gotchas:** occasion_phase runs pre → peak → post around each festival (Friendship Day 2-Aug, Raksha Bandhan 28-Aug, Ganesh Chaturthi 14-Sep…); the weekday-matched baseline is built from ORDINARY days, so a festival week shifts what "normal" means
- **Ask it like:** "Which days last month were festival peaks?" · "How did sales in the Raksha Bandhan pre-week compare with an ordinary week?"
- **Real source:** data/v3/dim_date.parquet
- **Layer:** dimension · refresh on-change
- **Date column:** date
- **Dimensions:** date, weekday, is_weekend, month, occasion_code, occasion_phase, is_holiday, is_payday_window

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | Calendar date (YYYY-MM-DD) |
| weekday | string | Day name (Monday…Sunday) |
| is_weekend | boolean | Saturday/Sunday |
| month | string | Calendar month (YYYY-MM) |
| occasion_code | string | Occasion this date belongs to (raksha_bandhan, friendship_day, diwali…) — null on ordinary days |
| occasion_phase | enum | Where in the occasion window this date falls |
| is_holiday | boolean | Public holiday |
| is_payday_window | boolean | Month-end/start payday spending window |

_No metrics defined on this table yet._

### drops

Drop master + live position (v4) — one row per time-limited product range, from agg_drop_status (the Product board's table).

- **Grain:** one row per drop
- **Use when:** Drop lifecycle: launch/end dates, occasion, status, days live, SKU count, buy value, and the drop's current network position (units received/sold, sell-through %, cash at risk). For per-store or per-SKU sell-through use drop_sellthrough.sell_through_by_drop. Knows: drop timing, status, counts, position. Does NOT know: revenue per drop.
- **Real source:** data/v3/agg_drop_status.parquet
- **Layer:** aggregate — derived from drop_daily, dim_drop · refresh daily
- **Date column:** launch_date
- **Dimensions:** drop_id, drop_name, status, occasion_code

**Columns**

| Column | Type | Meaning |
|---|---|---|
| drop_id | string | Unique drop identifier (d01, d02, …) |
| drop_name | string | Drop display name (e.g. Rakhi Gifting Range 2026) |
| occasion_code | string | Occasion the drop is built for (raksha_bandhan, diwali, …); null for seasonal ranges |
| launch_date | date | Date the drop went live in stores (YYYY-MM-DD) |
| range_end_date | date | Date the drop cycle ends and unsold stock is assessed for markdown |
| planned_range_days | number | Planned length of the cycle in days |
| status | enum | Whether the drop is currently active or closed |
| total_skus | number | Distinct SKUs in the drop |
| buy_value_inr | number | Total buy value of the range, INR |
| units_received | number | Units received into stock across stores |
| units_sold | number | Units sold since launch across stores |
| cash_at_risk_inr | number | Cost value of unsold drop stock, INR |
| sellthrough_pct | number | units_sold ÷ units_received × 100, network |
| days_live | number | Calendar days since launch_date as of the latest data day |
| clock_pct | number | days_live ÷ planned_range_days × 100 — how far through its cycle the drop is |
| pace | number | sell-through progress ÷ cycle progress (>1 = ahead of plan) |

**Metrics**

#### Days into Drop Cycle (`days_into_cycle`)

- **Unit:** days
- **Formula:** days_live from agg_drop_status (latest data day − launch_date); MAX = the drop's single value
- **Baseline rule:** Alert milestones: day 10 (reorder window), day 21 (markdown decision point)
- **Computable:** yes
- **Spec:** MAX(agg_drop_status.days_live)


### drop_sellthrough

Per-drop, per-store, per-SKU sell-through (v4) — each drop's latest position in drop_daily.

- **Grain:** one row per drop × store × SKU, at the drop's most recent as_of_date
- **Use when:** Drop/range sell-through % questions — by drop, store, SKU or category: units received vs sold and cash at risk per line, which stores or SKUs are flying/dying inside a drop. Filter status='active' for the live range. Does NOT know revenue per drop.
- **Real source:** drop_sellthrough
- **Layer:** aggregate — derived from drop_daily, agg_drop_status, dim_sku, dim_store · refresh daily
- **Date column:** none — no time axis
- **Dimensions:** drop_id, drop_name, status, store_id, store_name, sku_id, sku_name, category

**Columns**

| Column | Type | Meaning |
|---|---|---|
| drop_id | string | FK to drops |
| drop_name | string | Drop display name |
| status | enum | Drop status (agg_drop_status) |
| as_of_date | date | The position date — the drop's latest day in drop_daily |
| store_id | string | FK to stores |
| store_name | string | Store display name |
| sku_id | string | FK to products |
| sku_name | string | Product display name |
| category | string | Product category |
| units_received | number | Units received into stock for this drop at this store |
| units_sold | number | Units sold since drop launch (cumulative) |
| sellthrough_pct | number | units_sold ÷ units_received × 100 for this line |
| cash_at_risk_inr | number | Cost value of the unsold units, INR |

**Metrics**

#### Drop Sell-Through (%) (`sell_through_by_drop`)

- **Unit:** %
- **Formula:** SUM(units_sold) / SUM(units_received) × 100, per drop/store/SKU
- **Baseline rule:** Target 50% by day 10, 80% by day 21 of a 30-day drop cycle
- **Computable:** yes
- **Spec:** SUM(drop_sellthrough.units_sold) ÷ SUM(drop_sellthrough.units_received)


### v4_customer_day

v4 · identified-customer visits — one row per customer × day with that day's sales. The customer-grain fact behind fresh-vs-repeat splits and the Network Pulse board's customer segments.

- **Grain:** 1 row per identified customer × calendar day (a customer with two bills on one day is one row)
- **Use when:** Any question about fresh (first-ever visit) vs repeat customers — their share of sales, customer counts, spend per customer — or identified-customer counts over a window. Split or filter by the virtual dimension customer_type. Covers IDENTIFIED (loyalty-linked) customers ONLY: identified_sales is a SUBSET of v4_trading_day.net_sales, so never present it as total sales and always name the coverage caveat. Distinct customer counts are NOT additive across days — always COUNT_DISTINCT over the window, never sum daily counts. No store or SKU on this table.
- **Gotchas:** synthetic fact: no first-ever (fresh) customer arrives after Nov-2025, so a fresh-vs-repeat split on a recent window shows ~0 fresh — say so rather than reading it as a trend · network grain only — there is no store_id on customer visits · orders ≠ visit-days: a row is a customer-DAY, so a count of rows is visits, not orders — for a customer's ORDER count (3+ orders, second order) use customer_facts.orders_count / order_facts
- **Ask it like:** "What share of last week's sales came from repeat customers?" · "How many identified customers bought in the last 30 days?"
- **Real source:** data/v3/fact_customer_visit.parquet
- **Layer:** intermediate — derived from sales_line · refresh daily
- **Date column:** date
- **Dimensions:** customer_id, date, seg

**Columns**

| Column | Type | Meaning |
|---|---|---|
| customer_id | string | Identified customer id (dim_customer.customer_id) |
| date | date | Visit day (YYYY-MM-DD) |
| sales | number | That customer's sales that day, INR |
| seg | enum | Visit type ON THAT DAY, by gap since the customer's previous purchase (scripts/gen_customer_visits.py): First-time = first ever identified purchase (== customer_type 'fresh'); Regular = previous purchase within 30 days; Returning = more than 30 days since the previous purchase. Use customer_type for the plain fresh/repeat split; use seg only when the question separates regulars from lapsed-and-back customers. |

**Metrics**

#### Identified-Customer Sales (₹) (`identified_sales`)

- **Unit:** INR
- **Formula:** SUM(sales) over identified-customer visit rows. Group by customer_type for the fresh vs repeat split; filter date for a window. A subset of net_sales — only bills linked to a known customer.
- **Baseline rule:** vs the same window one period earlier (prior week/month), fresh and repeat shares compared separately
- **Computable:** yes
- **Spec:** SUM(customer_visits.sales)

#### Identified Customers (`identified_customers`)

- **Unit:** customers
- **Formula:** COUNT(DISTINCT customer_id) over the window. Group by customer_type for fresh vs repeat customer counts. Not additive across days — one call per window, never a sum of daily values.
- **Baseline rule:** vs the same window one period earlier
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(customer_visits.customer_id)

#### Identified Customer Visits (`identified_visits`)

- **Unit:** visits
- **Formula:** COUNT of customer × day visit rows over the window. Group by customer_type for fresh vs repeat visits.
- **Baseline rule:** vs the same window one period earlier
- **Computable:** yes
- **Spec:** COUNT(customer_visits.customer_id)

#### Spend per Identified Customer (₹) (`identified_spend_per_customer`)

- **Unit:** INR
- **Formula:** identified_sales ÷ identified_customers over the window — the window's sales over its distinct customers, never over days. Group by customer_type to compare fresh vs repeat spend.
- **Baseline rule:** vs the same window one period earlier
- **Computable:** yes
- **Spec:** SUM(customer_visits.sales) ÷ COUNT_DISTINCT(customer_visits.customer_id)


### customer_cohorts

Weekly customer-base cohorts (v4) — active base, new/repeat, lapsed/reactivated and occasion cohorts, one row per week, network grain.

- **Grain:** one row per Saturday week_ending (2025-02-15 → latest), network level
- **Use when:** Weekly cohort COUNTS of identified customers: active base (a purchase in the trailing 90 days), new (first-ever visit that week), repeat (a repeat visit that week), lapsed (last purchase turned 90 days old that week with nothing since), reactivated (bought that week after a gap longer than 90 days), and the active base split by dim_customer's occasion_breadth_segment (Diwali-only, Rakhi-only, multi-occasion). Every metric is a single-row weekly value — pair with dateRange on the target week, or trend by week_ending. The visit fact starts 2025-02-15, so the first ~13 weeks are left-censored (every customer's first observed visit reads as new; say so if quoting them). For fresh vs repeat SALES or a customer split over an arbitrary window, use v4_customer_day with customer_type instead — same rule, finer grain. Does NOT know: individual customers, per-store splits, demographics.
- **Gotchas:** Weekly grain, one row per Saturday week_ending, network only: lastNDays 7 returns ONE row and lastNDays 30 returns four; there is no store split · active_loyalty_base, lapsed and the occasion cohorts are rolling 90-day stocks — read one week's value with MAX, never SUM them across weeks. new_customers and reactivated_customers are weekly flows and can be summed · 'Customers' here means identified (loyalty) customers only; anonymous bills are not in the base
- **Ask it like:** "How big is the active customer base this week vs eight weeks ago?" · "How many customers lapsed last month?"
- **Real source:** agg_customer_week
- **Layer:** aggregate — derived from fact_customer_visit, dim_customer · refresh daily
- **Date column:** week_ending
- **Dimensions:** week_ending

**Columns**

| Column | Type | Meaning |
|---|---|---|
| week_ending | date | Saturday week end date (YYYY-MM-DD) |
| active_loyalty_base | number | Distinct identified customers with a purchase in the 90 days ending week_ending |
| repeat_customers | number | Distinct customers who made a repeat (not first-ever) visit that week |
| new_customers | number | Customers whose first-ever identified visit fell in that week |
| lapsed_customers | number | Customers whose last purchase turned 90 days old that week with no purchase since (a customer can lapse more than once) |
| reactivated_customers | number | Customers who bought that week after more than 90 days without a purchase |
| diwali_only_cohort | number | Active-base customers whose occasion_breadth_segment is diwali_only |
| rakhi_only_cohort | number | Active-base customers whose occasion_breadth_segment is rakhi_only |
| multi_occasion_cohort | number | Active-base customers whose occasion_breadth_segment is multi_occasion |

**Metrics**

#### Active Customer Base (`active_loyalty_base`)

- **Unit:** customers
- **Formula:** Distinct identified customers with a purchase in the trailing 90 days ending that week (MAX = the week's single value)
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.active_loyalty_base)

#### Repeat Customers (`repeat_customers`)

- **Unit:** customers
- **Formula:** Distinct customers with a repeat visit (any visit after their first-ever) in the week
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.repeat_customers)

#### New Customers (`new_customers`)

- **Unit:** customers
- **Formula:** Customers whose first-ever identified visit fell in the week — the same rule as customer_type = fresh on v4_customer_day
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.new_customers)

#### Lapsed Customers (`lapsed_customers`)

- **Unit:** customers
- **Formula:** Customers who lapsed in the week: their last purchase turned 90 days old with no purchase since (LAPSE_DAYS in virtual_dims/customer.py)
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.lapsed_customers)

#### Reactivated Customers (`reactivated_customers`)

- **Unit:** customers
- **Formula:** Customers who bought in the week after a gap longer than 90 days since their previous purchase
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.reactivated_customers)

#### Diwali-Only Cohort (`diwali_only_cohort`)

- **Unit:** customers
- **Formula:** Active-base customers (trailing 90 days) whose stored occasion_breadth_segment is diwali_only
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.diwali_only_cohort)

#### Rakhi-Only Cohort (`rakhi_only_cohort`)

- **Unit:** customers
- **Formula:** Active-base customers (trailing 90 days) whose stored occasion_breadth_segment is rakhi_only
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.rakhi_only_cohort)

#### Multi-Occasion Cohort (`multi_occasion_cohort`)

- **Unit:** customers
- **Formula:** Active-base customers (trailing 90 days) whose stored occasion_breadth_segment is multi_occasion
- **Baseline rule:** Prior week
- **Computable:** yes
- **Spec:** MAX(agg_customer_week.multi_occasion_cohort)


### sku_weekly_sales

Weekly units sold per SKU, network-wide (v4 — derived in v3.py from sales_sku_day × dim_sku, Saturday week_ending).

- **Grain:** one row per week × SKU
- **Use when:** SKU movers — which products are selling up or down week over week, by name and category. Network grain only. Knows: SKU names, categories, weekly units. Does NOT know: revenue per SKU, per-store SKU sales.
- **Gotchas:** Weekly grain (Saturday week_ending), network only, units only — no revenue, no store. Revenue per SKU or a store's SKUs need sales_sku_day · sku_name is not unique (products' rule applies): group and rank by sku_id and show the name alongside · lastNDays 7 = one week row; week-over-week means two rows, so ask for lastNDays 14 and compare the two week_ending values
- **Ask it like:** "Which SKUs moved up the most last week vs the week before?" · "Weekly units for the top 10 candles over the last 8 weeks"
- **Real source:** sku_weekly_sales
- **Layer:** aggregate — derived from sales_sku_day, dim_sku · refresh daily
- **Date column:** week_ending
- **Dimensions:** sku_id, sku_name, category, week_ending

**Columns**

| Column | Type | Meaning |
|---|---|---|
| week_ending | date | Week end date |
| sku_id | string | SKU identifier |
| sku_name | string | Product display name |
| category | string | Product category |
| units_sold | number | Units sold that week, all stores |

**Metrics**

#### SKU Units Sold (`sku_units_sold`)

- **Unit:** units
- **Formula:** SUM(units_sold) from sku_weekly_sales, by SKU and/or week
- **Baseline rule:** The SKU's own trailing-week average, not a network target — see main.py sku_movers()
- **Computable:** yes
- **Spec:** SUM(sku_weekly_sales.units_sold)


### fact_web_event

Web Pixel event stream — one row per event (session_start, product_view, search_submitted, add_to_cart, remove_from_cart, checkout_start, payment_attempt, purchase, purchase_failed). The source for funnel/session metrics, and — via nullable per-event columns — for technical experience (browser/os, page_load_ms, interaction_latency_ms, had_error), the payment funnel (payment_gateway, payment_method, payment_attempt_number, failure_reason on payment events only), and search autocomplete (suggestions_shown, suggestion_clicked on search_submitted rows only).

- **Grain:** one row per event
- **Use when:** Session counts, funnel stage counts (viewed/cart/checkout/purchase), device/source breakdown, search behaviour, technical experience (page-load/tap-latency percentiles, error rates by browser/os, conversion with vs without an error), and the payment funnel (attempted → failed → retried → completed, failure rate by gateway/method/reason). 'purchase_sessions' here is Pixel-OBSERVED — a checkout can complete without the purchase event firing (consent decline, page-load failure), so it is not the authoritative order count. For authoritative orders/revenue use fact_order_line, which is independent of the Pixel. Only covers the last 120 days (Pixel tracking start) — fact_order_line goes back further. SKU-level detail (what was viewed/added/purchased) lives in the child table fact_web_event_item, joined on event_id. Frontend had_error is the Pixel's view of client-side failures; fact_site_probe_minute is the independent server-side view — the two agree on the one checkout incident in the probe window by construction, but a Pixel error spike with a clean probe means a client-side (browser/app) problem, not an outage.
- **Gotchas:** device_type is mobile or desktop only — there is no "unknown" bucket to report · utm_source values are instagram, google, direct, whatsapp; order lines carry NO source, so "sales via Instagram" is a session-level figure, not an order total · event_date is the day column; occurred_at is the timestamp — a dateRange filters event_date
- **Ask it like:** "What's the checkout drop-off by device this week?" · "How many sessions came from Instagram yesterday?" · "Which search queries had no results last week?"
- **Real source:** data/v3/fact_web_event.parquet
- **Layer:** raw · refresh hourly
- **Date column:** event_date
- **Dimensions:** event_name, device_type, utm_source, page_type, munim_session_id, client_id, customer_id, browser, os, had_error, payment_gateway, payment_method, payment_attempt_number, failure_reason, suggestions_shown, suggestion_clicked

**Columns**

| Column | Type | Meaning |
|---|---|---|
| event_id | string | Unique event identifier |
| event_name | enum | What happened |
| occurred_at | date | Event timestamp |
| event_date | date | Calendar date of the event (YYYY-MM-DD) |
| client_id | string | Anonymous browser identity — persists across visits, never overwritten on identification (see bridge_client_customer) |
| munim_session_id | string | Munim-derived visit id — one session_start per session; do NOT assume this equals ShopifyQL's own session_id |
| customer_id | string | Known Shopify customer id, once identified this visit or a prior one — null for anonymous sessions |
| device_type | enum | Visit device |
| utm_source | enum | Traffic source |
| page_type | enum | Page context the event fired on |
| analytics_consent | boolean | False for the ~3% of sessions that declined analytics consent — those sessions carry only a session_start row, an honest gap rather than a back-filled funnel |
| search_query | string | Search term, only on search_submitted rows |
| suggestions_shown | number | 1 if the search box showed autocomplete suggestions for this search, else 0 (~90% do) — only on search_submitted rows, null elsewhere. An int, not a boolean, same as had_error |
| suggestion_clicked | number | 1 if the visitor clicked one of the autocomplete suggestions, else 0 — only meaningful where suggestions_shown=1 (always 0 when nothing was shown); only on search_submitted rows, null elsewhere. This is a SUGGESTION click, not a results-page click — results-page click-through is not captured in this dataset. Use search_suggestion_ctr for the per-query rate |
| order_id | string | FK to fact_order_line.order_id, only on purchase rows |
| checkout_id | string | FK to fact_order_line.checkout_id, only on purchase rows |
| browser | enum | Browser family, constant for every event of a session (same convention as device_type); mobile browsers only ever appear on mobile sessions |
| os | enum | Operating system, constant per session and coherent with browser (Safari Mobile is always iOS, Samsung Internet always Android) |
| page_load_ms | number | Page load time for THIS event's page, milliseconds — per event, long-tailed (mobile runs ~1.3x slower than desktop), so read percentiles (mobile_page_load_percentile), never the average |
| interaction_latency_ms | number | Tap-to-response latency, milliseconds — populated ONLY on add_to_cart / checkout_start / payment_attempt (the 'did something happen when I tapped' moments); null on every other event, and a null is 'not measured', never 0 |
| had_error | number | 1 if a client-side error fired on this event, else 0 (an int, not a boolean — same reason as fact_site_probe_minute.is_available). ~2% of events overall; spikes on checkout-related events during the checkout incident fact_site_probe_minute also records. Per event — use mobile_error_session_rate for the session-level view |
| payment_gateway | enum | Payment gateway that handled the attempt — constant per session (the store's routing, not the shopper's choice). Null off payment events |
| payment_method | enum | Payment method chosen for THIS attempt — a retry may switch method, so it can differ between a session's attempt #1 and #2. Null off payment events |
| payment_attempt_number | number | 1 for a session's first payment attempt, 2 for a retry after a failed first attempt (~15% of paying sessions retry: their #1 payment_attempt is followed by a #1 purchase_failed, then a #2 payment_attempt that ends in purchase or purchase_failed). Set on payment_attempt/purchase/purchase_failed rows; null elsewhere |
| failure_reason | enum | Why a payment attempt failed — only on purchase_failed rows, null everywhere else |

**Metrics**

#### Sessions (`sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id)

#### Unique Clients (`unique_clients`)

- **Unit:** clients
- **Formula:** COUNT(DISTINCT client_id) — distinct browsers/devices landing on the site, not sessions. A client_id persists across visits (see bridge_client_customer), so this is always <= sessions; the gap between the two is repeat-visit volume within the window.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.client_id)

#### Sessions with a Product View (`viewing_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='product_view'
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "product_view"

#### Sessions with an Add to Cart (`cart_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='add_to_cart'
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "add_to_cart"

#### Sessions that Reached Checkout (`checkout_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='checkout_start'
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "checkout_start"

#### Purchase-Completing Sessions (Pixel-observed) (`purchase_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='purchase'. Pixel-observed, not the authoritative order count — use fact_order_line.orders for that.
- **Baseline rule:** vs weekday-matched trailing period; compare against fact_order_line.orders to gauge Pixel firing loss
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase"

#### Website Conversion Rate (%) (`website_conversion_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id) × 100
- **Baseline rule:** vs website conversion floor (≥5.5%)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id)

#### Cart-to-Purchase Rate (%) (`cart_to_purchase_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') × 100
- **Baseline rule:** vs cart-to-purchase floor (≥45%)
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "add_to_cart"

#### Session → Product View Rate (%) (`session_to_view_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='product_view') / COUNT(DISTINCT munim_session_id) × 100
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "product_view" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id)

#### Product View → Add to Cart Rate (%) (`view_to_cart_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') / COUNT(DISTINCT munim_session_id WHERE event_name='product_view') × 100
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "add_to_cart" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "product_view"

#### Add to Cart → Checkout Rate (%) (`cart_to_checkout_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='checkout_start') / COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') × 100
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "checkout_start" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "add_to_cart"

#### Checkout → Purchase Rate (%) (`checkout_to_purchase_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id WHERE event_name='checkout_start') × 100
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "checkout_start"

#### Orders per Purchasing Session (`orders_per_purchasing_session`)

- **Unit:** orders/session
- **Formula:** COUNT(DISTINCT fact_order_line.order_id) / COUNT(DISTINCT fact_web_event.munim_session_id WHERE event_name='purchase'). Completes the revenue identity (sessions × conversion × orders_per_purchasing_session × AOV) — a purchasing session maps to exactly one order by construction in this dataset, so this reads exactly 1.0 for any window fully inside the 120-day Pixel tracking period (verified: 4,174 = 4,174 for a 7-day window). ALWAYS call with a date_range: fact_order_line's history runs the full ~540 days while fact_web_event only covers the last 120, so an UNSCOPED call divides all-time orders by 120-day-only purchase sessions and reads a meaningless ~4x inflated — that is a window-coverage artifact of comparing two tables with different natural history lengths, not a real multi-order-session finding. Kept as a real identity term because Shopify's own architecture allows a session to place more than one order — this metric is what would surface it if the business ever does.
- **Baseline rule:** expected ~1.0 — deviation is a data/window artifact, not a business signal, until multi-order sessions are a real pattern
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_order_line.order_id) ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase"

#### Estimated Recoverable Exposure (₹) (`funnel_revenue_exposure`)

- **Unit:** INR
- **Formula:** COUNTERFACTUAL, per stage: eligible sessions (actual) × max(baseline stage rate − actual stage rate, 0) × the product of every LATER stage's baseline rate (through purchase) × baseline orders-per-purchasing-session × baseline AOV (fact_order_line.online_aov — the same AOV source the L0 revenue identity uses, never a different one). dimension=['stage'] ranks all four stages (session_to_view, view_to_cart, cart_to_checkout, checkout_to_purchase) independently — this is NOT additive: each stage's figure assumes every OTHER stage holds at its baseline rate, so summing two stages' figures double-counts the same eventual purchase. Use one stage's figure at a time, or normalize (stage's share ÷ sum of all stages') for a share-of-explained-gap read. dimension=['device_type'|'utm_source'|'new_vs_returning'|'landing_page'] instead breaks down ONE stage by segment — pass filters=[{column:'stage', value:...}] to pick which; landing_page is the session's OWN first-touched page_type (constant per session), not the raw per-event page_type column — filtering by the raw column would drop the session_start row that anchors 'eligible sessions' and break the funnel counts for any single page_type; defaults to checkout_to_purchase (the highest-stakes step) when no stage is named. new_vs_returning has THREE values (new/returning/unknown, not two) — a client_id first seen within the tracking window's first 7 days is 'unknown', not 'new': it could genuinely be a first visit, or a longtime visitor whose earlier history predates the 120-day Pixel window: no way to tell apart, so say so rather than guess. date_range.lastNDays sets the window (default 1 day). Call this an ESTIMATE on any card — it is recoverable exposure under a counterfactual, not guaranteed lost revenue.
- **Baseline rule:** 0 = tracking its own trailing baseline; this metric IS the gap, expressed in ₹, labeled as an estimate
- **Computable:** yes
- **Spec:** undefined

#### Funnel Stage Table (Actual vs Baseline vs Impact) (`funnel_stage_table`)

- **Unit:** mixed (rates in %, impact in INR)
- **Formula:** The Web Flow board's RCA tile L1 table in full: for each of the 4 session→purchase stages (session_to_view, view_to_cart, cart_to_checkout, checkout_to_purchase) — actualRatePct, baselineRatePct (trailing 28 days), and impactInr (funnel_revenue_exposure's own per-stage counterfactual, sign-flipped to read as a loss — negative when the stage underperforms its baseline, exactly 0 when at or above it; not additive across stages, see funnel_revenue_exposure). Same window discipline as net_sales_identity — date_range.lastNDays picks the actual window (default 7); call both with the SAME date_range so the RCA tile's L0 and L1 tables read one consistent period.
- **Baseline rule:** IS the actual-vs-baseline comparison — not itself judged against a further baseline
- **Computable:** yes
- **Spec:** undefined

#### Journey Path Sessions (count) (`journey_path_sessions`)

- **Unit:** sessions
- **Formula:** Sessions per full stage path — dimension=['path'] returns the top 20 paths by sessions as 'land → product → cart → exit' strings ('exit' = ended without purchasing), no dimension = sessions in scope. Each session's events map to stages (land/search/product/cart/checkout/purchase) in logical funnel order with consecutive duplicate stages collapsed, so a stage counts once per session. filters=[{column:'event', value:<event or 'a,b'>}] (up to 3 events, AND) keeps only the SEGMENT — sessions containing all of them; event names are the raw event_name values plus the column-derived segments search_suggestion_click (search_submitted with suggestion_clicked=1), search_without_suggestions (suggestions_shown=0), client_error (any event with had_error=1), payment_retry (payment_attempt #2), payment_failed_technical (gateway_timeout/network_error) and payment_failed_card_auth (card_declined/insufficient_funds/otp_timeout). date_range.lastNDays ∈ {7, 14, 28} (default 7), ending at the latest tracked date; computed on fact_web_event rows directly, never the native_* hourly mirrors.
- **Baseline rule:** share of sessions in the same window (a composition, not a trend) — compare the same path's share across 7/14/28-day windows
- **Computable:** yes
- **Spec:** undefined

#### Journey Stage Transitions (sessions) (`journey_stage_transitions`)

- **Unit:** sessions
- **Formula:** Distinct sessions per stage → next-stage step over the same collapsed stage paths journey_path_sessions uses — dimension=['from_stage','to_stage'] is the Sankey's links (to_stage='exit' = the session ended there without purchasing); a session that repeats a step counts once on it. Same event filter and 7/14/28-day windows as journey_path_sessions.
- **Baseline rule:** vs the same step in the prior window of equal length
- **Computable:** yes
- **Spec:** undefined

#### Purchase Rate With vs Without an Event (%) (`journey_event_purchase_rate`)

- **Unit:** %
- **Formula:** Sessions with a Pixel purchase ÷ sessions × 100, split by whether the session contained the segment in filters=[{column:'event', value:<event or 'a,b'>}] (up to 3 events, AND — required). dimension=['contains_event'] returns a 'with' and a 'without' row; no dimension returns the 'with' rate. An ASSOCIATION between the event(s) and buying — never a lift caused by them. Same 7/14/28-day windows and event names as journey_path_sessions.
- **Baseline rule:** the 'without' row is the comparison — read the gap in pp, never as a causal lift
- **Computable:** yes
- **Spec:** undefined

#### Event Reach (% of sessions) (`journey_event_reach`)

- **Unit:** %
- **Formula:** Sessions containing ALL of the segment's events (filters=[{column:'event', value:<event or 'a,b'>}], up to 3, AND — required) ÷ all sessions in the window × 100. No dimensions. Same 7/14/28-day windows and event names as journey_path_sessions.
- **Baseline rule:** vs the same segment's reach in the prior window of equal length
- **Computable:** yes
- **Spec:** undefined

#### Search Sessions (count) (`search_query_sessions`)

- **Unit:** sessions
- **Formula:** COUNT of distinct sessions that searched this query in the window (session grain) — the denominator search_to_cart_rate/search_to_purchase_rate/search_post_search_view_rate all divide by, so this table's volume column and its rate columns read from one computation. Group by search_query; date_range.lastNDays sets the window (default 7).
- **Baseline rule:** vs the same query's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Post-Search Product-View Rate (%) (`search_post_search_view_rate`)

- **Unit:** %
- **Formula:** % of a query's search sessions with a product_view AFTERWARD in the same session. NOT a results-page click-through rate — no results-page impression/click events exist in this dataset, so which displayed result (if any) was clicked cannot be proven; this measures real post-search behavior instead, a weaker but honest claim. (Autocomplete SUGGESTION clicks ARE captured — see search_suggestion_ctr — but that is the dropdown, not the results list.) Group by search_query. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.
- **Baseline rule:** vs the same query's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Search → Cart Rate (%) (`search_to_cart_rate`)

- **Unit:** %
- **Formula:** % of a query's search sessions with an add_to_cart afterward, same session. Group by search_query. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.
- **Baseline rule:** vs the same query's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Search → Purchase Rate (%) (`search_to_purchase_rate`)

- **Unit:** %
- **Formula:** % of a query's search sessions with a purchase afterward, same session. Group by search_query. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.
- **Baseline rule:** vs the same query's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Search Estimated Recoverable Exposure (₹) (`search_revenue_exposure`)

- **Unit:** INR
- **Formula:** This query's search_to_purchase_rate gap vs its OWN trailing 28-day baseline, × search sessions in the window, × baseline AOV (fact_order_line.online_aov). Positive only. ESTIMATE, not guaranteed lost revenue — same discipline as funnel_revenue_exposure. Group by search_query.
- **Baseline rule:** 0 = tracking its own trailing baseline; this metric IS the gap, expressed in ₹
- **Computable:** yes
- **Spec:** undefined

#### Search Suggestion CTR (%) (`search_suggestion_ctr`)

- **Unit:** %
- **Formula:** Sessions that clicked an autocomplete SUGGESTION / sessions that were shown suggestions × 100, per query — read from the suggestions_shown / suggestion_clicked columns on search_submitted rows (session grain: a session searching the same query twice counts once). This measures the autocomplete dropdown SPECIFICALLY. It is NOT a results-page click-through rate — whether a listing on the results page was clicked is still not captured in this dataset (search_post_search_view_rate is the behavioural proxy for that). A low value on a query means the dropdown had nothing worth clicking (zero-result queries sit far below the rest by construction of the data); it does not by itself say the results page was bad. Group by search_query; date_range.lastNDays sets the window (default 7). With no dimension: the CTR across the queries in scope, recomputed as SUM(sessions that clicked) / SUM(sessions shown suggestions) × 100.
- **Baseline rule:** vs the population median across queries in the same window (search_query_diagnosis uses 0.75 × median as its 'low' line)
- **Computable:** yes
- **Spec:** undefined

#### Search Query Diagnosis (`search_query_diagnosis`)

- **Unit:** code
- **Formula:** Per-query classification by the FIRST funnel stage that fails, returned as a numeric code with the label available as the 'diagnosis' dimension: 1 assortment_relevance_gap (zero-result rate ≥ 50% — there is nothing to show); 2 suggestions_relevance_problem (results shown, but search_suggestion_ctr < 0.75 × the population median); 3 product_pricing_proposition_problem (suggestions clicked fine, but search_to_cart_rate < 0.75 × median); 4 checkout_payment_problem (carted fine, but post-search cart→purchase < 0.75 × median — a checkout/payment issue, not a search one); 0 performing_well (every stage healthy); 5 insufficient_evidence (< 30 search sessions in the window — do not read a diagnosis into it). Medians are over every query clearing the evidence floor in the SAME window, computed BEFORE any search_query filter, so a single-query call is judged against the population, not itself. dimension=['search_query'] or ['search_query','diagnosis'] → the code per query; dimension=['diagnosis'] alone → the COUNT of queries in each bucket (codes are never summed); a single search_query filter with no dimension → that query's code. Filter by diagnosis label to list one bucket's queries. The ₹ column for this table is search_revenue_exposure — not duplicated here. date_range.lastNDays sets the window (default 7; 30 is less noisy for the rate stages).
- **Baseline rule:** n/a — a classification; 0 = performing well
- **Computable:** yes
- **Spec:** undefined

#### Page Load Percentile (ms) (`mobile_page_load_percentile`)

- **Unit:** ms
- **Formula:** QUANTILE(page_load_ms) — filters=[{column:'percentile', value:'median'|'p75'|'p95'}], default p75; never AVG (an average hides the slow tail a real shopper feels). Covers every device unless filtered — the 'mobile_' prefix names the domain, not a baked-in device filter; pass filters=[{column:'device_type', value:'mobile'}] for mobile only. dimension=['browser'|'os'|'device_type'|'utm_source'|'event_name'|'page_type'] finds the slowest segment by comparison. date_range.lastNDays narrows the window (default: whole 120-day tracked window).
- **Baseline rule:** vs the same percentile over the trailing period
- **Computable:** yes
- **Spec:** undefined

#### Tap-Response Latency Percentile (ms) (`mobile_interaction_latency_percentile`)

- **Unit:** ms
- **Formula:** QUANTILE(interaction_latency_ms) over the rows that carry it — add_to_cart / checkout_start / payment_attempt only; every other event is null and excluded, never read as 0. Same percentile filter and dimensions as mobile_page_load_percentile (plus event_name to compare the three tap moments).
- **Baseline rule:** vs the same percentile over the trailing period
- **Computable:** yes
- **Spec:** undefined

#### Sessions with an Error (%) (`mobile_error_session_rate`)

- **Unit:** %
- **Formula:** sessions with at least one had_error=1 event / sessions × 100 — session grain, so a session with three failing taps counts once. dimension=['browser'|'os'|'device_type'|'utm_source'] shows where errors concentrate. Compare with fact_site_probe_minute.site_uptime_pct: a spike here with a clean probe is a client-side problem, not an outage.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** undefined

#### Conversion Rate by Error Segment (%) (`mobile_error_segment_conversion_rate`)

- **Unit:** %
- **Formula:** purchasing sessions / sessions × 100 for sessions WITH an error vs WITHOUT — dimension=['had_error'] returns both rows (1 = had an error), or filters=[{column:'had_error', value:1}] picks one. ASSOCIATION only: sessions that hit an error converted at this rate; nothing here proves the error caused the abandonment (same caveat product_journey_role carries).
- **Baseline rule:** compare the had_error=1 row against the had_error=0 row, not against a floor
- **Computable:** yes
- **Spec:** undefined

#### Conversion Loss Associated with Errors (pp) (`mobile_conversion_loss`)

- **Unit:** pp
- **Formula:** conversion_rate(sessions WITHOUT an error) − conversion_rate(sessions WITH an error), in percentage points, per slice from ONE session frame — never a difference of two separately-summed rates. Positive = error sessions convert worse. This is the 'conversion loss associated with poor experience' figure and it is an ASSOCIATION, not a causal claim — say 'sessions with an error converted X pp lower', never 'errors cost X pp'. dimension=['browser'|'os'|'device_type'|'utm_source'].
- **Baseline rule:** 0 = error sessions convert no worse; this metric IS the gap
- **Computable:** yes
- **Spec:** undefined

#### Sessions with an Error by Period (%) (`mobile_error_session_rate_by_period`)

- **Unit:** %
- **Formula:** mobile_error_session_rate (sessions with ≥1 had_error=1 event / sessions × 100) computed per calendar day, then the MEAN of the daily values over each period. dimension=['period'] returns all six rows: yesterday, last_7d_avg, last_30d_avg, last_month_avg, current_month_avg, last_same_weekday; filters=[{column:'period', value:...}] picks one. Period is the ONLY grouping — segment by FILTER (device_type/browser/os/utm_source), e.g. filters=[{column:'device_type', value:'mobile'}] for the mobile-only tile. With neither a period dimension nor a period filter the metric refuses (there is no honest single number to return). date_range.lastNDays shifts the anchor day back, web_kpi_baseline's convention.
- **Baseline rule:** compare the yesterday row against the 7d / 30d / last-month rows on the same tile
- **Computable:** yes
- **Spec:** undefined

#### Page Load p75 by Period (ms) (`mobile_page_load_p75_by_period`)

- **Unit:** ms
- **Formula:** The daily p75 of page_load_ms, then the MEAN of the daily p75s over each period (a mean of daily percentiles — never an average load time, which hides the slow tail). Same periods, filters and refusal rule as mobile_error_session_rate_by_period. For a single blended-window p75 use mobile_page_load_percentile with date_range instead.
- **Baseline rule:** compare the yesterday row against the 7d / 30d / last-month rows on the same tile
- **Computable:** yes
- **Spec:** undefined

#### Tap-Response Latency Median by Period (ms) (`mobile_interaction_latency_median_by_period`)

- **Unit:** ms
- **Formula:** The daily median of interaction_latency_ms over the rows that carry it (add_to_cart / checkout_start / payment_attempt), then the MEAN of the daily medians over each period. Same periods, filters and refusal rule as mobile_error_session_rate_by_period.
- **Baseline rule:** compare the yesterday row against the 7d / 30d / last-month rows on the same tile
- **Computable:** yes
- **Spec:** undefined

#### Conversion Loss Associated with Errors by Period (pp) (`mobile_conversion_loss_by_period`)

- **Unit:** pp
- **Formula:** mobile_conversion_loss (conversion of sessions WITHOUT an error − conversion of sessions WITH an error, pp) computed per calendar day from the same session frame, then the MEAN of the daily gaps over each period; a day with no errored sessions has no gap and is left out, never read as 0. ASSOCIATION, not causation — same wording rule as mobile_conversion_loss. Same periods, filters and refusal rule as mobile_error_session_rate_by_period.
- **Baseline rule:** 0 = error sessions convert no worse; compare rows on the same tile
- **Computable:** yes
- **Spec:** undefined

#### Sessions that Attempted Payment (`payment_attempt_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='payment_attempt'. Payment funnel stage 2 (stage 1 = checkout_sessions, the payment page reached; stage 5 = purchase_sessions, completed).
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "payment_attempt"

#### Sessions with a Failed Payment (`payment_failed_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='purchase_failed'. Includes sessions whose FIRST attempt failed and then retried successfully — a failed session is not necessarily a lost session (see payment_retry_sessions).
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase_failed"

#### Sessions that Retried Payment (`payment_retry_sessions`)

- **Unit:** sessions
- **Formula:** COUNT(DISTINCT munim_session_id) WHERE event_name='payment_attempt' AND payment_attempt_number >= 2 — sessions whose first attempt failed and who tried again.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "payment_attempt", payment_attempt_number gte 2

#### Checkout → Payment Attempt Rate (%) (`checkout_to_payment_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='payment_attempt') / COUNT(DISTINCT munim_session_id WHERE event_name='checkout_start') × 100 — how many sessions that reached the payment page actually tried to pay.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "payment_attempt" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "checkout_start"

#### Payment Attempt → Purchase Rate (%) (`payment_success_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id WHERE event_name='payment_attempt') × 100 — session grain: a session that failed once and then succeeded on retry counts as a success.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "payment_attempt"

#### Payment Failure Rate, Sessions (%) (`payment_failure_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT munim_session_id WHERE event_name='purchase_failed') / COUNT(DISTINCT munim_session_id WHERE event_name='payment_attempt') × 100 — session grain (any failed attempt). For the attempt-grain rate by gateway/method/reason use payment_failure_rate_by_segment.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "purchase_failed" ÷ COUNT_DISTINCT(fact_web_event.munim_session_id) — WHERE event_name eq "payment_attempt"

#### Payment Failure Rate by Segment (%) (`payment_failure_rate_by_segment`)

- **Unit:** %
- **Formula:** failed payment attempts / ALL payment attempts × 100 at ATTEMPT grain (a retrying session contributes two attempts, so this can differ from the session-grain payment_failure_rate). dimension=['payment_gateway'|'payment_method'|'device_type'|'browser'|'os'] compares segments; dimension=['failure_reason'] splits the SAME overall rate by reason — each row is attempts failing for that reason / ALL attempts, so the rows sum to the overall rate (never 'share of failures', which would hide how many attempts failed at all). A failure_reason filter likewise keeps every attempt in the denominator.
- **Baseline rule:** vs the segment's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Payment Step Estimated Recoverable Exposure (₹) (`payment_revenue_exposure`)

- **Unit:** INR
- **Formula:** COUNTERFACTUAL for the payment_attempt → purchase step specifically: sessions that attempted payment (actual) × max(trailing-28-day baseline attempt-to-purchase rate − actual rate, 0) × baseline orders-per-purchasing-session × baseline AOV (fact_order_line.online_aov, same window — the same AOV source funnel_revenue_exposure uses). Positive only. One step NARROWER than funnel_revenue_exposure's checkout_to_purchase stage (which starts at checkout_start), so comparing the two isolates how much of the checkout-stage gap sits in payment itself vs in getting from the payment page to an attempt. dimension=['payment_gateway'|'payment_method'|'device_type'] breaks it down per segment against ITS OWN baseline rate. date_range.lastNDays sets the window (default 1 day). Call this an ESTIMATE on any card.
- **Baseline rule:** 0 = tracking its own trailing baseline; this metric IS the gap, expressed in ₹, labeled as an estimate
- **Computable:** yes
- **Spec:** undefined

#### Payment Failure Rate by Period (%) (`payment_failure_rate_by_period`)

- **Unit:** %
- **Formula:** payment_failure_rate_by_segment's attempt-grain failure rate (failed attempts / all attempts × 100) computed per calendar day, then the MEAN of the daily values over each period. dimension=['period','payment_gateway'] returns one row per period × gateway (Razorpay / PayU / Stripe / CCAvenue), each gateway's OWN daily rate — the per-gateway columns of the Payments tile; dimension=['period'] alone is the overall rate. Periods: yesterday, last_7d_avg, last_30d_avg, last_month_avg, current_month_avg, last_same_weekday (the actual prior occurrence of the weekday, as_of − 7d — a single reference day, not a median). Filters: payment_gateway / payment_method / device_type / browser / os, and period. Refuses with neither a period dimension nor a period filter. NOTE on day-level rows (yesterday, last_same_weekday): a single day's rate for a small gateway (CCAvenue ≈ 5% of attempts, ~30/day) is noisy — read those rows as indicative and lean on the 7d/30d rows.
- **Baseline rule:** compare each gateway's yesterday row against its own 7d / 30d / last-month rows — never against the all-gateway figure
- **Computable:** yes
- **Spec:** undefined

#### Payment Attempt → Purchase Rate by Period (%) (`payment_attempt_to_purchase_rate_by_period`)

- **Unit:** %
- **Formula:** payment_success_rate's definition (sessions that purchased / sessions that attempted payment × 100, session grain — a retry that succeeds counts as a success) computed per calendar day, then the MEAN of the daily values over each period; dimension=['period'] returns all six rows. OVERALL across gateways by design (not per gateway, for now) — filter by device_type/browser/os for a segment; a payment_gateway filter is refused rather than silently ignored. Same period keys and refusal rule as payment_failure_rate_by_period.
- **Baseline rule:** compare the yesterday row against the 7d / 30d / last-month rows on the same tile
- **Computable:** yes
- **Spec:** undefined

#### Checkout → Purchase Rate by Period (%) (`checkout_to_purchase_rate_by_period`)

- **Unit:** %
- **Formula:** checkout_to_purchase_rate's definition (sessions that purchased / sessions that reached checkout_start × 100) computed per calendar day, then the MEAN of the daily values over each period; dimension=['period'] returns all six rows. OVERALL across gateways by design; device_type/browser/os filters only. Same period keys and refusal rule as payment_failure_rate_by_period.
- **Baseline rule:** compare the yesterday row against the 7d / 30d / last-month rows on the same tile
- **Computable:** yes
- **Spec:** undefined

#### Payment Funnel — Sessions by Stage (count) (`payment_funnel_stage_sessions`)

- **Unit:** count
- **Formula:** Sessions reaching each stage of the checkout_start → payment_attempt → outcome sub-funnel: checkout_started (checkout_start event), payment_attempted (payment_attempt event, FIRST attempt only), first_attempt_succeeded / first_attempt_failed_technical (failure_reason in gateway_timeout, network_error) / first_attempt_failed_card_auth (failure_reason in card_declined, insufficient_funds, otp_timeout) — a mutually exclusive partition of payment_attempted by the first attempt's own outcome — recovered_via_retry (first-attempt failures where a retry, payment_attempt_number=2, then purchased), and purchase_completed (first_attempt_succeeded + recovered_via_retry, the same total payment_attempt_to_purchase_rate_by_period already counts as success, decomposed). dimension=['stage'] for all 7 rows. NOT additive across stages — purchase_completed overlaps first_attempt_succeeded and recovered_via_retry by construction. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.
- **Baseline rule:** n/a — raw counts; see payment_funnel_stage_gap for the baseline comparison
- **Computable:** yes
- **Spec:** undefined

#### Payment Funnel — Stage Rate (%) (`payment_funnel_stage_rate`)

- **Unit:** %
- **Formula:** Each stage's own rate: sessions / that stage's own eligible base × 100 — payment_attempted over checkout_started; first_attempt_succeeded / first_attempt_failed_technical / first_attempt_failed_card_auth / purchase_completed over payment_attempted; recovered_via_retry over first-attempt failures only (first_attempt_failed_technical + first_attempt_failed_card_auth). Same 7 stages as payment_funnel_stage_sessions. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.
- **Baseline rule:** vs this SAME stage's own trailing baseline — see payment_funnel_stage_baseline_rate / payment_funnel_stage_gap, never a blended cross-stage rate
- **Computable:** yes
- **Spec:** undefined

#### Payment Funnel — Stage Baseline Rate (%) (`payment_funnel_stage_baseline_rate`)

- **Unit:** %
- **Formula:** payment_funnel_stage_rate's identical ratio, computed over the trailing 28 days (BASELINE_TRAILING_DAYS) immediately before the actual window — each stage's own history, never an all-stages blended baseline. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.
- **Baseline rule:** this IS the baseline row for payment_funnel_stage_rate
- **Computable:** yes
- **Spec:** undefined
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Payment Funnel — Stage vs Baseline (pp) (`payment_funnel_stage_gap`)

- **Unit:** pp
- **Formula:** payment_funnel_stage_rate − payment_funnel_stage_baseline_rate, in percentage points, SIGN-FLIPPED for first_attempt_failed_technical / first_attempt_failed_card_auth so the MOST NEGATIVE value across every stage row always names the worst-performing stage regardless of whether that stage's healthy direction is up or down. dimension=['stage'], sort ascending, to find it — this is the mechanism for highlighting ONE worst stage instead of a single blended attempt→purchase rate. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.
- **Baseline rule:** 0 = tracking its own trailing baseline; this metric IS the gap
- **Computable:** yes
- **Spec:** undefined


### fact_web_event_item

Child of fact_web_event — one row per event × SKU (a cart/checkout event can touch several SKUs; a product_view carries exactly one).

- **Grain:** one row per event × SKU
- **Use when:** Which SKUs were viewed/added/removed/purchased. Join to fact_web_event on event_id for session/device/source context, or to products (dim_sku) on sku_id for category/price attributes. item_action distinguishes the funnel stage the SKU appeared at — 'purchased' is Pixel-observed (see fact_web_event's caveat); for authoritative purchased SKUs use fact_order_line instead.
- **Real source:** data/v3/fact_web_event_item.parquet
- **Layer:** raw · refresh hourly
- **Date column:** none — no time axis
- **Dimensions:** sku_id, item_action

**Columns**

| Column | Type | Meaning |
|---|---|---|
| event_id | string | FK to fact_web_event.event_id |
| line_sequence | number | Order of this SKU within the event, starting at 1 |
| sku_id | string | FK to products.sku_id |
| quantity | number | Quantity implied at this funnel stage (1 unless a later order line says otherwise) |
| unit_price | number | List price at the time, INR |
| line_value | number | quantity × unit_price, INR |
| item_action | enum | Funnel stage this row represents |

**Metrics**

#### SKU Views (`sku_views`)

- **Unit:** views
- **Formula:** COUNT(*) WHERE item_action='viewed', grouped by sku_id
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT(fact_web_event_item.sku_id) — WHERE item_action eq "viewed"

#### SKU Add-to-Carts (`sku_add_to_carts`)

- **Unit:** add-to-carts
- **Formula:** COUNT(*) WHERE item_action='added', grouped by sku_id
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT(fact_web_event_item.sku_id) — WHERE item_action eq "added"

#### Product Journey Role (sessions) (`product_journey_role`)

- **Unit:** sessions
- **Formula:** COUNT of sessions where a SKU played role ∈ {entry, cart_initiator, direct_purchase, substitute} — entry/cart_initiator are the first-touched SKU per session by event timestamp; substitute is viewed/added in a session that purchased a DIFFERENT sku. Group/filter by sku_id and/or role.
- **Baseline rule:** n/a — a role composition count, not a trend metric
- **Computable:** yes
- **Spec:** undefined

#### Product Touches by Stock Status (`product_stock_context`)

- **Unit:** touches
- **Formula:** COUNT of event-item touches (viewed/added/purchased) by network stock_status ∈ {in_stock, out_of_stock, unknown}, resolved via an AS-OF join to inventory_snapshot — the latest snapshot dated AT OR BEFORE the event's own date, per SKU, never the current/latest snapshot applied retroactively (that would falsely label a SKU 'out of stock' for a view from months before it ever ran out). 'unknown' means no snapshot exists that early — never silently treated as either. Network-wide stock (summed across stores) since web orders fulfil from that shared pool, not a separate web warehouse. Group/filter by sku_id, item_action, and/or stock_status.
- **Baseline rule:** n/a — a stock-status composition count, not a trend metric
- **Computable:** yes
- **Spec:** undefined

#### Entry Sessions (per SKU) (`sku_entry_sessions`)

- **Unit:** sessions
- **Formula:** COUNT of sessions where this SKU was the first product viewed — real first-touch by event timestamp. Group by sku_id (per-SKU) or category (additive rollup — safe, this is a count).
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** undefined

#### View → Cart Rate (per SKU) (%) (`sku_view_to_cart_rate`)

- **Unit:** %
- **Formula:** adds / views × 100, per SKU. sku_id only — a rate is never grouped by category (that would sum rates across SKUs); filter by category to scope to one category's SKUs instead. With no dimension: the rate of the SKUs in scope, recomputed as SUM(adds) / SUM(views) × 100 (every SKU, or the category / SKU filtered to) — never a sum of per-SKU rates.
- **Baseline rule:** vs the SKU's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Cart → Purchase Rate (per SKU) (%) (`sku_cart_to_purchase_rate`)

- **Unit:** %
- **Formula:** purchases / adds × 100, per SKU. sku_id only, same reason as sku_view_to_cart_rate. With no dimension: the rate of the SKUs in scope, recomputed as SUM(purchases) / SUM(adds) × 100 — never a sum of per-SKU rates.
- **Baseline rule:** vs the SKU's own category median (see sku_purchase_rate_vs_category_gap)
- **Computable:** yes
- **Spec:** undefined

#### Purchase Rate vs Category (pp) (`sku_purchase_rate_vs_category_gap`)

- **Unit:** pp
- **Formula:** This SKU's cart_to_purchase_rate minus its OWN category's median rate — an in-category benchmark (categories convert very differently from each other; a network-wide benchmark would misjudge a normally-slow category as universally underperforming). Positive = converting better than its category peers. sku_id only. One value per SKU with no total across SKUs: needs dimension=['sku_id'] or a filter on one sku_id.
- **Baseline rule:** 0 = exactly at category median
- **Computable:** yes
- **Spec:** undefined

#### Views (sessions, per SKU) (`sku_view_sessions`)

- **Unit:** sessions
- **Formula:** COUNT of sessions that viewed this SKU in the window (item_action='viewed', session grain) — the denominator sku_view_to_cart_rate uses, from the same frame. Prefer this over sku_views for anything windowed: fact_web_event_item has no date column of its own, so sku_views cannot take a date_range. Group by sku_id, or category (additive rollup, honest for a count). date_range.lastNDays sets the window (default 30; 1 = yesterday, 7, 30 for the snapshot toggle).
- **Baseline rule:** vs the SKU's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Purchases (sessions, per SKU) (`sku_purchase_sessions`)

- **Unit:** sessions
- **Formula:** COUNT of sessions that purchased this SKU in the window (item_action='purchased', Pixel-observed) — the numerator sku_cart_to_purchase_rate uses, so the snapshot's Purchases column and its cart→purchase rate read from one computation. For the AUTHORITATIVE per-SKU order count use fact_order_line.orders grouped by sku_id, and for ₹ use fact_order_line.sku_net_sales — the Pixel's purchased items and the order ledger's lines are independent sources and will not match SKU-for-SKU. Group by sku_id or category. date_range.lastNDays sets the window (default 30).
- **Baseline rule:** vs the SKU's own trailing period
- **Computable:** yes
- **Spec:** undefined

#### Product Opportunity (₹, estimated) (`product_opportunity_score`)

- **Unit:** INR
- **Formula:** The Product Opportunities table (3-Sep multi-signal redesign): ONLY SKUs with a real, CORROBORATED mismatch, each classified into ONE pattern (label in the 'opportunity' dimension) with a counterfactual ₹ opportunity. 4 independent signals per SKU, each a RATIO vs its own benchmark (never a raw count): views_trend (this SKU's SHARE of total network views, evidence vs baseline — corrected for site-wide growth, which otherwise lifts every SKU's raw view count and hides a real per-SKU decline), v2c_level (view→cart vs its own category's median), c2p_level (cart→purchase vs category median), c2p_trend (evidence cart→purchase vs this SKU's OWN rate in its trailing baseline window). investigate_checkout_friction / improve_page_price_offer / recover each require their OWN defining signal bad AND at least 2 of the 4 signals bad total — a second, independent signal must corroborate, not just the one metric that names the label. This directly fixes the prior design, where improve_page_price_offer's only gate was views≥median (a SIZE test, not a quality test) and its ₹ scaled with views — so almost every top-₹ SKU converged on that one label. replenish (network out of stock — a stock fact, not a statistical inference) and promote (converts fine, low exposure — the opposite direction from every 'bad' pattern) are not gated by signal corroboration. ₹ = rate gap × the relevant EVIDENCE-window session count × trailing-28-day AOV (fact_order_line). PERIOD FILTER: date_range.lastNDays picks the evidence window (default 30; 1='yesterday', 7='7d', matching the product snapshot's own toggle) and recomputes BOTH the ranking and every number shown against it — floored to 3 days, so a period selection still never ranks off one literal day (the same principle the original design used, applied per-window rather than fixed at 30). Each evidence window carries its own trailing-28-day baseline immediately before it, used for the two trend signals. Category/population benchmarks are recomputed over the evidence window's own population too. Every ₹ is an ESTIMATE, comparable across rows, not guaranteed revenue. dimension=['sku_id','opportunity'] → the table; ['sku_id'] → ₹ per flagged SKU; ['opportunity'] → an indicative per-pattern sum; ['sku_id','signal'] (optionally with 'opportunity') → the per-signal index breakdown instead of ₹ (or 'signals_bad_count' for the corroboration count, 0-4) — so two SKUs sharing a label can show different underlying evidence. Filter by sku_id, category, opportunity (label), or signal (name). A SKU absent from the result cleared no threshold — that is the intended reading, not missing data. Grouping by sku_id also decorates each row with _image and _name (dim_sku.image_path / sku_name) for a board thumbnail, with no separate lookup needed.
- **Baseline rule:** n/a — this metric IS the gap, expressed in ₹, labeled as an estimate; rank rows by it
- **Computable:** yes
- **Spec:** undefined


### bridge_client_customer

Identity resolution — one row per (client_id, customer_id) link, the first time it was established.

- **Grain:** one row per identified client_id → customer_id link
- **Use when:** Resolving an anonymous client_id to a known customer, or vice versa. The doc's own rule: never assume client_id is retroactively rewritten onto earlier events — resolved_person_id = customer_id when linked, otherwise client_id. A client_id NOT in this table is still fully anonymous. A customer_id can legitimately have several client_id rows (the same person across devices/incognito sessions) — that is expected, not a data quality issue.
- **Real source:** data/v3/bridge_client_customer.parquet
- **Layer:** dimension · refresh on-change
- **Date column:** first_linked_at
- **Dimensions:** client_id, customer_id, link_source

**Columns**

| Column | Type | Meaning |
|---|---|---|
| client_id | string | Anonymous browser identity |
| customer_id | string | Known Shopify customer identity |
| first_linked_at | date | When this client_id first resolved to this customer_id |
| last_linked_at | date | Most recent visit confirming the link (same as first_linked_at in this dummy generation — no re-link simulation yet) |
| link_source | enum | How the link was established |
| is_current | boolean | Always true today — reserved for a future re-link/supersede case |

_No metrics defined on this table yet._

### fact_order_line

Web-channel order line — the authoritative purchase ledger, independent of Pixel tracking. Reconciles exactly (units and net sales, per date) to sales_sku_day's store_id='web' rows.

- **Grain:** one row per order × SKU line
- **Use when:** Authoritative online orders, units and revenue — use this, not fact_web_event's purchase_sessions, whenever the question is about actual sales rather than observed browsing behaviour. Covers the FULL history (2025-02-15 onward), unlike the event tables — Shopify's Admin API has order history that predates the Pixel going live. checkout_id/client_id/customer_id are only populated for orders inside the last 120 days, where a matching Pixel session exists; older rows carry the sale with no journey attached, an honest gap rather than a back-fill.
- **Gotchas:** order_date is the day column (order_created_at is the timestamp): a dateRange filters order_date · per-order conditions ("orders above ₹2,000") need preAggregate.having on order_id — a raw-row filter on net_sales_inr filters LINES, a different number
- **Ask it like:** "Total discount on online orders above ₹2,000 in the last 7 days" · "Total sales of the top 5 SKUs by units sold over the last 30 days"
- **Real source:** data/v3/fact_order_line.parquet
- **Layer:** raw · refresh hourly
- **Date column:** order_date
- **Dimensions:** sku_id, sales_channel, order_date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| order_id | string | Order identifier |
| sku_id | string | FK to products.sku_id |
| ordered_quantity | number | Units on this line |
| gross_sales_inr | number | Gross sales before discount, INR |
| cogs_inr | number | Cost of goods sold, INR |
| discount_inr | number | Discount value, INR |
| net_sales_inr | number | Net sales after discount, INR |
| refunded_quantity | number | Units refunded from this line (0 for most rows) |
| refund_value_inr | number | Refund value, INR |
| line_item_id | string | Unique line identifier |
| order_created_at | date | Order timestamp |
| order_date | date | Calendar date of the order |
| sales_channel | enum | Always 'online' — this table is web-channel only |
| checkout_id | string | FK to fact_web_event.checkout_id, only within the last 120 days |
| client_id | string | FK to fact_web_event.client_id / bridge_client_customer.client_id, only within the last 120 days |
| customer_id | string | Known customer, only within the last 120 days (older orders may still be a known customer — just not captured on this dummy pass) |

**Metrics**

#### Orders (`orders`)

- **Unit:** orders
- **Formula:** COUNT(DISTINCT order_id)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_order_line.order_id)

#### Online Net Sales (₹) (`online_net_sales`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(fact_order_line.net_sales_inr)

#### Net Sales per SKU (₹) (`sku_net_sales`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) grouped by sku_id — the same sum online_net_sales takes, named as the Product performance snapshot's Net sales column so the per-SKU table reads entirely from sku_* metrics. Plain aggregate, no registry function (the executor's dateRange on fact_order_line handles yesterday/7d/30d directly): dimension=['sku_id'] with date_range.lastNDays = 1/7/30. The ledger figure, independent of the Pixel — use it (not fact_web_event_item's purchased items × price) for ₹.
- **Baseline rule:** vs the SKU's own trailing period
- **Computable:** yes
- **Spec:** SUM(fact_order_line.net_sales_inr)

#### Online Units Sold (`online_units`)

- **Unit:** units
- **Formula:** SUM(ordered_quantity)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(fact_order_line.ordered_quantity)

#### Online AOV (₹) (`online_aov`)

- **Unit:** INR
- **Formula:** SUM(net_sales_inr) / COUNT(DISTINCT order_id)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(fact_order_line.net_sales_inr) ÷ COUNT_DISTINCT(fact_order_line.order_id)

#### Heartbeat KPI Baseline (`web_kpi_baseline`)

- **Unit:** varies by metric
- **Formula:** MEDIAN over the same weekday, trailing 4 occurrences before as_of — pass filters=[{column:'metric', value:'sessions'|'orders'|'website_conversion_rate'|'online_aov'|'net_sales'}] to pick which heartbeat KPI. Add {column:'hour', value:0-23} for the LIVE heartbeat card: the baseline then compares cumulative-through-that-hour on comparable weekdays, never the full day — omitting the hour filter on a live intraday card is the exact part-vs-whole mistake this app's own design law forbids (shipped once: 44 orders by 4pm judged against a 558 full-day baseline). Pair with web_kpi_today_cumulative using the SAME hour. as_of defaults to the latest tracked date; date_range.lastNDays shifts it back (as_of = latest − (lastNDays−1)) for a baseline as of an earlier day.
- **Baseline rule:** n/a — this metric IS the baseline
- **Computable:** yes
- **Spec:** undefined
- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan

#### Website Conversion (%) (`web_conversion_window`)

- **Unit:** %
- **Formula:** Purchasing sessions ÷ sessions across ONE window's days, in % (Pixel-observed; the same cached daily heartbeat series web_kpi_baseline reads). Honours the full dateRange grammar — lastNDays, offsetPeriods, offsetDays — so this week, the 28 days before it and the prior weeks are one function over different windows. Use fact_web_event.website_conversion_rate for a segment cut; this one is the whole site and is cheap enough to batch.
- **Baseline rule:** vs the trailing 28 days immediately before the window (the Web Flow board's own baseline), and the ≥5.5% floor
- **Computable:** yes
- **Spec:** undefined

#### Heartbeat KPI Today So Far (`web_kpi_today_cumulative`)

- **Unit:** varies by metric
- **Formula:** The latest tracked date's CUMULATIVE (midnight-through-hour) value of one heartbeat KPI — pass filters=[{column:'metric', value:'sessions'|'orders'|'website_conversion_rate'|'online_aov'|'net_sales'}, {column:'hour', value:0-23}] (hour is required; this metric only exists for the intraday 'today so far' framing — for a full-day actual, use the KPI's own plain metric with no hour cut, e.g. fact_order_line.orders). Pairs with web_kpi_baseline's matching hour filter.
- **Baseline rule:** vs web_kpi_baseline with the SAME hour filter
- **Computable:** yes
- **Spec:** undefined

#### Net Sales Gap Contribution (₹) (`net_sales_gap_contribution`)

- **Unit:** INR
- **Formula:** Exact log-mean (Divisia) decomposition of the online_net_sales gap across its 4 multiplicative terms — sessions, website_conversion_rate, orders_per_purchasing_session, online_aov. dimension=['term'] returns all 4, summing EXACTLY to the total gap by construction — unlike a naive one-at-a-time counterfactual swap (hold others at actual, vary one), which leaves an unexplained interaction residual. Window: actual = last N days (date_range.lastNDays, default 7); baseline = the 28 days PRECEDING that window, blended — the SAME window discipline as funnel_revenue_exposure, on purpose, so the RCA card's L0 identity and L1 stage table read from ONE period and never contradict each other (this used to default to a single weekday-matched day while the stage table defaulted to 7 days — a real, caught inconsistency: a '12% below baseline' daily figure sitting next to a '+₹4.1L above baseline' RCA card, both individually correct, about different windows). Always call this and funnel_revenue_exposure with the SAME lastNDays.
- **Baseline rule:** sums exactly to online_net_sales' actual-minus-baseline gap across all 4 terms
- **Computable:** yes
- **Spec:** undefined

#### Net Sales Identity (Actual vs Baseline, all 4 terms) (`net_sales_identity`)

- **Unit:** mixed (see per-term actual/baseline units)
- **Formula:** The Web Flow board's RCA tile L0 table in full: for each of sessions, website_conversion_rate, orders_per_purchasing_session and online_aov — the raw actual VALUE, the raw baseline VALUE, and its ₹ contribution (net_sales_gap_contribution's own number — same underlying computation, so the two can never disagree), plus the identity's own totalActual/totalBaseline/gap (online net sales, actual vs baseline). date_range.lastNDays picks the actual window (default 7); baseline is the 28 days immediately before it.
- **Baseline rule:** IS the actual-vs-baseline comparison — not itself judged against a further baseline
- **Computable:** yes
- **Spec:** undefined


### fact_returns

Reverse logistics — one row per returned order line, with reason and disposition. Derived one-way from fact_order_line's own refunded_quantity/refund_value_inr (never re-randomized), so the two can never disagree: SUM(qty)/SUM(refund_value_inr) here ties out exactly to fact_order_line's refund columns for the same lines.

- **Grain:** one row per returned order line
- **Use when:** Return reason, disposition (restock/writeoff/rtv) or reverse-logistics economics — fact_order_line only carries the raw refunded_quantity/refund_value_inr with no reason or outcome. Web-channel only today, same scope as fact_order_line itself (store_id is always 'web' — PilotStore has no order-line-level fact for physical stores yet, so physical-store returns aren't captured at this grain). Return rate here (~5% of orders) is intentionally NOT bumped up to the ~15-30% often quoted for fashion e-commerce — that figure is driven by apparel fit/size returns, and PilotStore's catalogue (Drinkware, Candles & Fragrance, Stationery & Diaries, Home Decor, Bags & Totes, Greeting Cards, Plushies & Soft Toys, DIY & Craft Kits) has no sizes or fit.
- **Gotchas:** The latest return_date (the dataset's last day) holds ~340 rows against ~40 on a normal day: returns whose latency ran past the data end are clamped onto it. Exclude the last day from any 'returns per day' trend or the last point looks like a spike · store_id is always 'web' — a store's returns cannot be answered here (POS has no returns feed) · qty is always 1, so return count = SUM(qty) = COUNT(*); refund_value_inr is a positive amount, not a negative sale — subtract it from fact_order_line sales yourself when asked for net-of-returns · return_date is the day the return was logged (order date + latency), so returns in a week can belong to orders from earlier weeks; a return RATE must divide by orders of the same order window, not the same return window
- **Ask it like:** "What are the top return reasons in the last 28 days?" · "Which SKUs have the highest refund value this month, and what share was restocked?"
- **Real source:** data/v3/fact_returns.parquet
- **Layer:** raw · refresh daily
- **Date column:** return_date
- **Dimensions:** sku_id, store_id, reason_code, disposition, return_date

**Columns**

| Column | Type | Meaning |
|---|---|---|
| return_id | string | Unique return-event identifier |
| order_id | string | FK to fact_order_line.order_id |
| line_item_id | string | FK to fact_order_line.line_item_id — the specific line this return came from |
| sku_id | string | FK to products.sku_id |
| store_id | string | Always 'web' — fact_order_line (the source of every return here) is web-channel only |
| return_date | date | Date the return was logged (order date + return latency) |
| reason_code | enum | Why the customer returned it |
| disposition | enum | What happened to the returned stock |
| qty | number | Units returned on this line — equals fact_order_line.refunded_quantity for the same line |
| refund_value_inr | number | Refund value, INR — equals fact_order_line.refund_value_inr for the same line |

**Metrics**

#### Return Rate (%) (`return_rate`)

- **Unit:** %
- **Formula:** COUNT(DISTINCT fact_returns.order_id) / COUNT(DISTINCT fact_order_line.order_id) × 100 — share of orders with at least one returned line.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT_DISTINCT(fact_returns.order_id) ÷ COUNT_DISTINCT(fact_order_line.order_id)

#### Return Value (₹) (`return_value_inr`)

- **Unit:** INR
- **Formula:** SUM(refund_value_inr). Group by reason_code or disposition for a breakdown.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(fact_returns.refund_value_inr)

#### Returns (count) (`return_count`)

- **Unit:** returns
- **Formula:** COUNT(*) of return events. Group by reason_code for a returns-by-reason breakdown, or by disposition for the restock/writeoff/rtv split.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** COUNT(fact_returns.return_id)

#### Restock Rate (%) (`restock_rate`)

- **Unit:** %
- **Formula:** SUM(qty) WHERE disposition='restock' / SUM(qty) × 100 — share of returned units that went back on shelf rather than being written off or sent back to the vendor.
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(fact_returns.qty) — WHERE disposition eq "restock" ÷ SUM(fact_returns.qty)

#### Return Exposure (₹) (`return_exposure_value`)

- **Unit:** INR
- **Formula:** SUM(refund_value_inr + restock_value_inr) per SKU, trailing 28 days — refund cost (money already paid out) plus the value of returns disposed 'restock' (capital that went back onto the shelf rather than exiting via writeoff/RTV), valued at the SKU's own current unit cost. Ties fact_returns (web channel) to the same SKU's on-hand capital on v4_inventory_snapshot's own base (physical network, latest snapshot) — the board card behind inventory-aging:return-exposure. Filter stuck=true for the subset whose restock rate clears 75% (well above the ~62% network baseline) — returns disproportionately piling back into stock rather than being resolved. Group by sku_id or category.
- **Baseline rule:** n/a — a capital-at-risk size, not a target
- **Computable:** yes
- **Spec:** undefined


### fact_site_probe_minute

Synthetic uptime probe, independent of the Pixel — home/collection/product/checkout pages hit once a minute so a traffic collapse can be told apart from a real outage.

- **Grain:** one row per probe point × minute
- **Use when:** Site availability and response time. This is deliberately a SEPARATE source from fact_web_event — if Pixel events stop, this table is what tells you whether the site is actually down versus the Pixel itself failing or consent blocking. Covers the trailing 90 days (2026-05-11 onward as of the 2026-09-02 generator round) — enough for a real month-to-date AND a real prior-month comparison, not just a live snapshot.
- **Real source:** data/v3/fact_site_probe_minute.parquet
- **Layer:** raw · refresh hourly
- **Date column:** observed_at
- **Dimensions:** probe_type

**Columns**

| Column | Type | Meaning |
|---|---|---|
| observed_at | date | Probe timestamp, one-minute cadence |
| probe_type | enum | Which page was probed |
| probe_url | string | URL probed |
| http_status | number | HTTP status code returned |
| is_available | number | 1 if http_status < 500, else 0 |
| response_time_ms | number | Response time, milliseconds |
| error_type | string | Error classification, null when available |

**Metrics**

#### Site Uptime (%) (`site_uptime_pct`)

- **Unit:** %
- **Formula:** SUM(is_available) / COUNT(*) × 100
- **Baseline rule:** vs uptime floor (≥99.5%)
- **Computable:** yes
- **Spec:** SUM(fact_site_probe_minute.is_available) ÷ COUNT(fact_site_probe_minute.observed_at)

#### Avg Response Time (ms) (`avg_response_time_ms`)

- **Unit:** ms
- **Formula:** AVG(response_time_ms) — superseded by site_probe_percentile for board display: an average hides the worst mobile experiences behind a healthy mean. Kept registered for Ask Munim; prefer the percentile metric on any card.
- **Baseline rule:** vs the probe's own trailing period average
- **Computable:** yes
- **Spec:** AVG(fact_site_probe_minute.response_time_ms)

#### Response Time Percentile (ms) (`site_probe_percentile`)

- **Unit:** ms
- **Formula:** QUANTILE(response_time_ms) — filters=[{column:'percentile', value:'median'|'p75'|'p95'}], default p75. dimension=['probe_type'] breaks it down per probed page (home/collection/product/checkout) — comparing p75 across the 4 rows is how you find the slowest endpoint, without a separate metric for it. date_range (lastNDays[+offsetPeriods] | mtd | start/end) genuinely narrows the window now — it was silently ignored until the 90-day history round (2026-09-02), when every call returned the whole-table quantile regardless of the requested window.
- **Baseline rule:** vs the probe's own trailing period percentile
- **Computable:** yes
- **Spec:** undefined

#### Site/Checkout Uptime by Scope (%) (`site_probe_uptime`)

- **Unit:** %
- **Formula:** SUM(is_available)/COUNT(*) × 100 — the same formula as site_uptime_pct, exposed with a scope filter (filters=[{column:'scope', value:'site'|'checkout'}], default 'site' = all 4 probes blended) so the Site Health board tile reads its 'Site uptime' and 'Checkout uptime' rows from one metric. dimension=['probe_type'] breaks uptime down per probe instead, ignoring scope. Windowed like site_probe_percentile (date_range: lastNDays | mtd | start/end; no date_range = the whole 90-day probe log).
- **Baseline rule:** vs uptime floor (≥99.5%)
- **Computable:** yes
- **Spec:** undefined

#### Site Up Right Now (`site_health_now`)

- **Unit:** status
- **Formula:** allUp = true iff every probed page's LATEST recorded minute has is_available=1 (http_status < 500) — a right-now verdict for the Web Flow heartbeat tile's context line, not a rolled-up uptime % (see site_uptime_pct / site_probe_uptime for that). downProbes names any probe_type whose latest minute failed. No date_range — always the single latest observed_at per probe_type.
- **Baseline rule:** not applicable — a point-in-time verdict, not a windowed comparison
- **Computable:** yes
- **Spec:** undefined


### fact_price_change

Price-change audit trail — one row per recorded mrp/list_price/unit_cost change (scripts/gen_price_history.py). Closes the gap a Databricks retail reference-model comparison flagged (2026-09-03): products/dim_sku only ever carries the CURRENT price, so markdown-effectiveness and margin-erosion-over-time were not computable before this table existed.

- **Grain:** one row per SKU × price_type × recorded change event
- **Use when:** Markdown depth, price-change cadence, and 'how long since this SKU's price was touched' questions. A DIFFERENT, complementary concept to products' own valid_from/valid_to SCD2 versioning, not a duplicate of it: this is the finer-grained, price-specific event log (every individual price point over time, independent of whether products happens to version around it); products is the coarser 'what did the whole row look like at each version' snapshot. Designed to be CONSISTENT with products, not merged into one mechanism — the last recorded event per (sku_id, price_type) here always equals products' CURRENT mrp/list_price/unit_cost for that SKU, so the two can never disagree, but this table has no dependency on products carrying real historical rows. Not every SKU has recorded history — roughly a quarter of the catalogue has never had a price change, an honest gap, never a synthetic zero-change row.
- **Real source:** data/v3/fact_price_change.parquet
- **Layer:** raw · refresh daily
- **Date column:** changed_at
- **Dimensions:** sku_id, price_type, reason, changed_at

**Columns**

| Column | Type | Meaning |
|---|---|---|
| price_change_id | string | Unique price-change event identifier |
| sku_id | string | FK to products.sku_id |
| changed_at | date | Date this price took effect |
| price_type | enum | Which of the SKU's three price fields changed |
| old_value | number | Value before the change, INR |
| new_value | number | Value after the change, INR |
| price_change_pct | number | Signed % change, (new_value - old_value) / old_value × 100 — negative is a cut, positive is an increase |
| markdown_depth_pct | number | Positive discount depth %, populated ONLY on the markdown/promotional CUT leg of a pair (null on the later revert-to-catalogue leg, and on cost_increase/correction rows) — derived once at generation time so markdown_depth and effective_discount_pct read the exact same number for a given row, never two independent computations of 'how deep was the cut'. |
| reason | enum | Why the price changed |

**Metrics**

#### Markdown Depth (%) (`markdown_depth`)

- **Unit:** %
- **Formula:** AVG(markdown_depth_pct) WHERE reason = 'seasonal_markdown' — average % cut of end-of-season clearance markdowns only (mrp rows), excluding both the later revert-to-catalogue leg (carries no markdown_depth_pct) and any promotional list_price activity.
- **Baseline rule:** vs the SKU's own prior seasonal markdowns, or the network average
- **Computable:** yes
- **Spec:** AVG(fact_price_change.markdown_depth_pct) — WHERE reason eq "seasonal_markdown"

#### Effective Discount (%) (`effective_discount_pct`)

- **Unit:** %
- **Formula:** AVG(markdown_depth_pct) WHERE reason IN ('seasonal_markdown','promotional') — the SAME baked column markdown_depth reads, widened to include short promotional list_price cuts alongside seasonal mrp markdowns, for a blended 'how deep do discounts of any kind run' read. Never a second, independent computation of discount depth.
- **Baseline rule:** vs markdown_depth (the seasonal-only, narrower slice of this same column)
- **Computable:** yes
- **Spec:** AVG(fact_price_change.markdown_depth_pct) — WHERE reason in ["seasonal_markdown","promotional"]

#### Price Changes per SKU (`price_change_frequency`)

- **Unit:** events/SKU
- **Formula:** COUNT(price_change_id) / COUNT(DISTINCT sku_id) — average number of recorded price-change events per SKU that has at least one (not per SKU in the whole catalogue; a SKU with zero recorded events isn't a row in this table to begin with).
- **Baseline rule:** vs the network average across all SKUs with recorded history
- **Computable:** yes
- **Spec:** COUNT(fact_price_change.price_change_id) ÷ COUNT_DISTINCT(fact_price_change.sku_id)

#### Days Since Last Price Change (`days_since_last_price_change`)

- **Unit:** days
- **Formula:** Dataset 'today' (sales_sku_day's latest tracked date) minus each SKU's most recent recorded fact_price_change event, averaged across SKUs — filters=[{column:'price_type'|'reason', value:...}] narrows this to e.g. 'days since the last cost increase'. SKUs with no recorded price-change event are excluded, never zero-filled or treated as infinitely stale (see metrics/pricing.py).
- **Baseline rule:** vs the price-review cadence ceiling (≤180 days)
- **Computable:** yes
- **Spec:** undefined


### native_session_funnel_hourly

ShopifyQL-shaped hourly funnel, segmented by device/referrer_source — a future board-tile read-through cache, and an RCA proxy for fact_web_event's session metrics.

- **Grain:** one row per hour × segment_type × segment_value
- **Use when:** Single-hour or single-segment lookups, and as an RCA dimension-scan proxy (device/referrer_source) for fact_web_event's funnel metrics. NOT registered with its own metrics — summing 'sessions' (or any stage column) across multiple hours or multiple segment_value rows double-counts a session that spans the boundary. Query fact_web_event's COUNT_DISTINCT metrics directly for anything spanning more than one hour.
- **Always filter:** segment_type = 'overall' unless the question slices by device or referrer_source; the three segment_types each partition ALL sessions, so summing across them triples every count
- **Gotchas:** Hourly buckets from 2026-04-11 only (the Pixel went live ~120 days before the data end), so nothing here can be compared with last year or with the store calendar before April · A session can straddle an hour boundary; summing hourly rows over a day over-counts vs COUNT_DISTINCT on fact_web_event. Prefer fact_web_event for any multi-hour session total · Conversion for PilotStore = orders (fact_order_line) ÷ sessions: ~98% of its orders check out through GoKwik, off Shopify's native checkout, so Pixel-observed sessions_that_completed_checkout under-reports and referrer credit dies at GoKwik. Sessions, views and add-to-cart are trustworthy; completed-checkout and channel revenue are not
- **Ask it like:** "Which hour of the day has the highest add-to-cart rate on mobile?" · "Sessions by referrer source for yesterday, hour by hour"
- **Real source:** data/v3/native_session_funnel_hourly.parquet
- **Layer:** intermediate — derived from fact_web_event · refresh hourly
- **Date column:** period_start
- **Dimensions:** segment_type, segment_value

**Columns**

| Column | Type | Meaning |
|---|---|---|
| period_start | date | Hour bucket start |
| sessions | number | Distinct sessions that hour, within this segment |
| view_sessions | number | Distinct sessions with a product_view that hour |
| sessions_with_cart_additions | number | Distinct sessions with an add_to_cart that hour |
| sessions_that_reached_checkout | number | Distinct sessions with a checkout_start that hour |
| sessions_that_completed_checkout | number | Distinct sessions with a purchase that hour (Pixel-observed) |
| segment_type | enum | How this row is segmented |
| segment_value | string | Segment value (e.g. 'mobile', 'google'), or 'overall' |
| shop_id | string | Constant — single-shop dataset |

_No metrics defined on this table yet._

### native_sales_hourly

ShopifyQL-shaped hourly online sales — a future board-tile read-through cache mirroring fact_order_line.

- **Grain:** one row per hour
- **Use when:** Single-hour online sales lookups only. NOT registered with its own metrics — this is a plain rollup of fact_order_line for future caching; query fact_order_line directly for anything Ask Munim needs (it is source-of-truth, and safe to aggregate over any window since it isn't a distinct-count table).
- **Real source:** data/v3/native_sales_hourly.parquet
- **Layer:** intermediate — derived from fact_order_line · refresh hourly
- **Date column:** period_start
- **Dimensions:** none

**Columns**

| Column | Type | Meaning |
|---|---|---|
| period_start | date | Hour bucket start |
| orders | number | Distinct orders that hour |
| ordered_quantity | number | Units sold that hour |
| gross_sales_inr | number | Gross sales that hour, INR |
| discount_inr | number | Discount that hour, INR |
| net_sales_inr | number | Net sales that hour, INR |
| sales_channel | enum | Always 'online' |

_No metrics defined on this table yet._

### native_search_daily

Daily search performance by query — new in this build; the prior web model had no search events at all.

- **Grain:** one row per date × search_query
- **Use when:** Search volume, zero-result rate, and which queries convert. Daily grain is the finest safe grain here — searches/zero_result_searches are additive counts, safe to SUM over any date range.
- **Real source:** data/v3/native_search_daily.parquet
- **Layer:** intermediate — derived from fact_web_event · refresh daily
- **Date column:** date
- **Dimensions:** search_query

**Columns**

| Column | Type | Meaning |
|---|---|---|
| date | date | Calendar date |
| search_query | string | Search term as submitted |
| search_sessions | number | Distinct sessions that submitted this query that date — informational only, not registered as a metric (summing across search_query rows would double-count a session that searched more than once) |
| searches | number | Total search submissions |
| zero_result_searches | number | Of those, how many returned zero results |
| search_sessions_completing_purchase | number | Of the sessions that ran this search, how many went on to purchase that day — informational, same non-additive caveat as search_sessions |

**Metrics**

#### Searches (`searches`)

- **Unit:** searches
- **Formula:** SUM(searches)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(native_search_daily.searches)

#### Zero-Result Searches (`zero_result_searches`)

- **Unit:** searches
- **Formula:** SUM(zero_result_searches)
- **Baseline rule:** vs weekday-matched trailing period
- **Computable:** yes
- **Spec:** SUM(native_search_daily.zero_result_searches)

#### Zero-Result Search Rate (%) (`zero_result_search_rate`)

- **Unit:** %
- **Formula:** SUM(zero_result_searches) / SUM(searches) × 100
- **Baseline rule:** vs zero-result-rate ceiling (≤12%)
- **Computable:** yes
- **Spec:** SUM(native_search_daily.zero_result_searches) ÷ SUM(native_search_daily.searches)


## What we don't capture at all

No table anywhere records these — questions about them get an honest "we don't have that" instead of a guess:

- Customer names, phone numbers, age, gender or nationality — none of these are recorded (a customer dimension DOES exist with loyalty tier, home store, pincode and acquisition channel; it simply carries no personal identifiers)
- Per-bill phone capture — no customer_phone_captured flag exists
- Staffing effectiveness — staff counts exist per store, but no shift/hour staffing data
- Expected/target intra-day curves — computed on demand, not stored

## Derived queries — custom formulas and free-form joins

Everything above is a reviewed metric. When a question defines its own measure ("gift intensity = units per order on orders over ₹500") or needs rows from two related facts ("customers whose first order had a puzzle and a later one a DIY kit", "orders that contained both a bottle and a key holder"), Ask composes a **derived query** instead of answering "not available". It is computed by the data service, labelled **custom formula — not a verified metric** in the answer with the definition used, and filed in the proposed-metric flow (`rawspec_gap`, keyed on the query's shape, shown on `/metrics` as a draft a person approves). The model never registers a metric and never does the arithmetic.

**Shape** (`MetricCall.derived` in the planner, the agent's `run_custom_query` tool, `{"kind": "derived", "query": …}` on `POST /data/metric`): up to ASK_DERIVED_MAX_STEPS (default 12) named steps run in order, each a table the next can read —

| Part | What it does |
|---|---|
| `from` | a real table of this tenant's universe, or an earlier step |
| `dateRange` | the usual window grammar, anchored on that table's latest day (real-table steps only) |
| `joins` | to a real table or an earlier step, on key columns; the right side must be unique on the key (checked before running — no fan-out), so fact-to-fact joins go through a grouped step |
| `compute` / `select` | row-level columns before grouping / columns after it (ratios, shares, differences; `/` is safe division) |
| `where`, `having` | conditions; `in` / `not_in` with `valueFrom: {step, column}` is a semi-join / anti-join with no size cap |
| `groupBy` + `measures` | SUM, AVG, MIN, MAX, COUNT, COUNT_DISTINCT, MEDIAN, P<n>, BOOL_OR, BOOL_AND; a measure's own `where` is a conditional aggregate |
| `window` | ROW_NUMBER, RANK, LAG, LEAD, FIRST/LAST_VALUE, running SUM/COUNT/MIN/MAX/AVG over `partitionBy` + `orderBy` — order sequence (1st / 2nd order) and windows relative to an entity's own date |

Functions: `date_diff_days`, `add_days`, `day_of_week`, `is_weekend`, `month`, `week` (ending Saturday), `year`, `date`, `edge_date()` (the latest day on record, never the wall clock), `abs`, `round`, `coalesce`, `nullif`, `least`, `greatest`, `lower`, `upper`, `to_number`, comparisons and `and`/`or`/`not`, `if/then/else`.

**Guardrails**: no SQL text from the model — every name is checked against the table it reads (or the columns an earlier step made) and quoted, every value is a bound parameter; only tables this data service serves (in brand mode the brand folder; session uploads refused; the brand capability gate applies to every table and column the query names); one read-only statement under the rawSpec time budget (`RAWSPEC_TIMEOUT_S`, 20 s) and at most `DERIVED_MAX_ROWS` (5,000) rows with the true count reported; ordered output and tie-broken windows, so the same question gives the same rows. Every output column comes back with its definition (`meta.columns`), printed under the result in the answer prompt, and the answer validator traces every figure to those rows.

## More detail

See `artifacts/api-server/src/features/ask/semantic-layer/RECONCILIATION.md` for the metric-by-metric mapping against the real CSV columns, including what's needed to unblock each not-computable metric.

---

_Generated from `schema.ts` — do not edit. Regenerate: `pnpm --filter @workspace/api-server run docs:semantic`_
