-- agg_trading_day — network / channel / store rows in ONE table.
--
-- v3.1 decision: no dashboard filters, so totals and subtotals are materialised
-- as ROWS with a `grain_level` column. SUM() over this table double-counts —
-- always pin grain_level.
--
-- Grain rows: one per physical store and `web` (grain_level='store'), the two
-- channels STORES (the eleven physical stores) and web (grain_level='channel'),
-- and NETWORK (grain_level='network').
--
-- Forecast null handling reproduces the pandas original exactly: the two summed
-- grains (STORES, NETWORK) sum NULL as 0, so a day before the model's first
-- backtest day carries forecast 0; the `web` channel row is a copy of the web
-- store row and keeps its NULL.
--
-- baseline_inr / baseline_profit_inr: the median of the trailing FOUR same-
-- weekday values, shifted by one so the day itself is never in its own
-- baseline, and NULL until at least two of them exist. Partitioned by
-- (grain_level, store_id, weekday): the pandas original partitioned by
-- (store_id, weekday) alone, which put `web`'s store row and its channel row —
-- identical numbers, same store_id — in ONE series, so every web baseline was a
-- median over each day counted twice (486 of 540 web rows wrong, and the first
-- baseline fired four days early). Fixed here.
--
-- Since the level change (6-Oct-2026): a member whose sales jumped to a new
-- level has floors — the last day of each located level change, in
-- derived_level_floors (derived_sales.level_floors; the same detector the
-- anomaly gate's regime and RCA's locate step use). A day's regime is the
-- latest floor on or before it (baseline_since), and the baseline window is
-- partitioned by it: a day's baseline is drawn only from days at its own
-- level, never across a jump — in either direction, so the history before a
-- change keeps the baseline of its own level. While fewer than two same
-- weekdays exist since a change, the baseline falls back to the mean of the
-- preceding seven days at that level (three or more of them), as the gate's
-- trailing_7 does; with fewer than that it is NULL — no baseline yet, never
-- a figure from the old level. baseline_basis says which: 'weekday' or
-- 'level'. A member with no located change is exactly as before, byte for
-- byte: baseline_since NULL, no fallback, basis 'weekday'.
WITH {store_day},
grains AS (
    SELECT date, store_id, 'store' AS grain_level,
           net_sales_inr, gross_sales_inr, discount_inr, cogs_inr, units, bills,
           forecast_net_sales_inr
    FROM store_day
    UNION ALL
    SELECT date, 'STORES', 'channel',
           CAST(sum(net_sales_inr) AS BIGINT), CAST(sum(gross_sales_inr) AS BIGINT),
           CAST(sum(discount_inr) AS BIGINT), CAST(sum(cogs_inr) AS BIGINT),
           CAST(sum(units) AS BIGINT), CAST(sum(bills) AS BIGINT),
           sum(coalesce(forecast_net_sales_inr, 0))
    FROM store_day WHERE store_id <> 'web' GROUP BY date
    UNION ALL
    SELECT date, 'web', 'channel',
           net_sales_inr, gross_sales_inr, discount_inr, cogs_inr, units, bills,
           forecast_net_sales_inr
    FROM store_day WHERE store_id = 'web'
    UNION ALL
    SELECT date, 'NETWORK', 'network',
           CAST(sum(net_sales_inr) AS BIGINT), CAST(sum(gross_sales_inr) AS BIGINT),
           CAST(sum(discount_inr) AS BIGINT), CAST(sum(cogs_inr) AS BIGINT),
           CAST(sum(units) AS BIGINT), CAST(sum(bills) AS BIGINT),
           sum(coalesce(forecast_net_sales_inr, 0))
    FROM store_day GROUP BY date
),
-- Gross profit per row = net sales - COGS, at the SAME grain as everything
-- else here — one computation, reused by the board tile, the pulse card and
-- Ask Munim's semantic layer (v4_trading_day.gross_profit).
profit AS (
    SELECT g.*, CAST(g.net_sales_inr - g.cogs_inr AS BIGINT) AS gross_profit_inr
    FROM grains g
),
floored AS (
    SELECT p.*,
           (SELECT max(CAST(f.floor_date AS DATE))
              FROM derived_level_floors f
             WHERE f.grain_level = p.grain_level AND f.store_id = p.store_id
               AND CAST(f.floor_date AS DATE) <= p.date) AS baseline_since
    FROM profit p
),
scored AS (
    SELECT q.*,
           count(q.net_sales_inr) OVER w              AS wk_ns_n,
           quantile_cont(q.net_sales_inr, 0.5) OVER w AS wk_ns,
           count(q.gross_profit_inr) OVER w           AS wk_gp_n,
           quantile_cont(q.gross_profit_inr, 0.5) OVER w AS wk_gp,
           count(q.net_sales_inr) OVER l              AS lv_ns_n,
           avg(q.net_sales_inr) OVER l                AS lv_ns,
           count(q.gross_profit_inr) OVER l           AS lv_gp_n,
           avg(q.gross_profit_inr) OVER l             AS lv_gp
    FROM floored q
    WINDOW w AS (
        PARTITION BY q.grain_level, q.store_id, q.baseline_since, dayofweek(q.date)
        ORDER BY q.date
        ROWS BETWEEN 4 PRECEDING AND 1 PRECEDING
    ),
    l AS (
        PARTITION BY q.grain_level, q.store_id, q.baseline_since
        ORDER BY q.date
        ROWS BETWEEN 7 PRECEDING AND 1 PRECEDING
    )
),
based AS (
    SELECT s.*,
           CASE WHEN s.wk_ns_n >= 2 THEN s.wk_ns
                WHEN s.baseline_since IS NOT NULL AND s.lv_ns_n >= 3 THEN s.lv_ns END AS baseline_inr,
           CASE WHEN s.wk_gp_n >= 2 THEN s.wk_gp
                WHEN s.baseline_since IS NOT NULL AND s.lv_gp_n >= 3 THEN s.lv_gp END AS baseline_profit_inr,
           CASE WHEN s.wk_ns_n >= 2 THEN 'weekday'
                WHEN s.baseline_since IS NOT NULL AND s.lv_ns_n >= 3 THEN 'level' END AS baseline_basis
    FROM scored s
)
SELECT
    r.date,
    r.net_sales_inr,
    r.gross_sales_inr,
    r.discount_inr,
    r.cogs_inr,
    r.units,
    r.bills,
    CAST(r.forecast_net_sales_inr AS DOUBLE) AS forecast_net_sales_inr,
    r.store_id,
    r.grain_level,
    round(CAST(r.net_sales_inr AS DOUBLE) / r.bills, 0)                        AS atv,
    round(CAST(r.units AS DOUBLE) / r.bills, 2)                                AS upt,
    round((1 - CAST(r.cogs_inr AS DOUBLE) / r.net_sales_inr) * 100, 1)         AS gross_margin_pct,
    round(CAST(r.net_sales_inr AS DOUBLE) / r.forecast_net_sales_inr * 100, 1) AS sales_index,
    CAST(r.baseline_inr AS DOUBLE)                                             AS baseline_inr,
    round(CAST(r.net_sales_inr AS DOUBLE) / r.baseline_inr * 100, 1)           AS baseline_index,
    r.gross_profit_inr,
    CAST(r.baseline_profit_inr AS DOUBLE)                                      AS baseline_profit_inr,
    round(CAST(r.gross_profit_inr AS DOUBLE) / r.baseline_profit_inr * 100, 1) AS baseline_profit_index,
    r.baseline_since,
    r.baseline_basis
FROM based r, bounds b
WHERE r.date >= b.out_lo
ORDER BY r.date,
         CASE r.grain_level WHEN 'network' THEN 0 WHEN 'channel' THEN 1 ELSE 2 END,
         r.store_id
