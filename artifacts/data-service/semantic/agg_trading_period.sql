-- agg_trading_period — THE period table, latest at top.
--
-- Eight named windows anchored on the last day of sales, each cut three ways
-- (NETWORK, STORES, web). Whole-history by construction: a period is defined
-- relative to the anchor, so this statement ignores `out_lo` and always reads
-- the full window it needs. `bills` is the sum of the store-day bill counts —
-- identical to counting distinct transactions over the window, since a bill
-- belongs to exactly one store-day.
WITH {store_day},
anchor AS (SELECT max(date) AS e FROM store_day),
periods AS (
    SELECT 0 AS period_rank, 'Yesterday'    AS period, e AS lo, e AS hi FROM anchor
    UNION ALL SELECT 1, 'Last 7 days',  e - 6,  e FROM anchor
    UNION ALL SELECT 2, 'Prior 7 days', e - 13, e - 7 FROM anchor
    UNION ALL SELECT 3, 'MTD',          CAST(date_trunc('month', e) AS DATE), e FROM anchor
    UNION ALL SELECT 4, 'Last month',
                     CAST(date_trunc('month', CAST(date_trunc('month', e) AS DATE) - 1) AS DATE),
                     CAST(date_trunc('month', e) AS DATE) - 1 FROM anchor
    UNION ALL SELECT 5, 'Last 90 days', e - 89, e FROM anchor
    UNION ALL SELECT 6, 'QTD',          CAST(date_trunc('quarter', e) AS DATE), e FROM anchor
    UNION ALL SELECT 7, 'YTD',          CAST(date_trunc('year', e) AS DATE), e FROM anchor
),
scopes AS (
    SELECT 'NETWORK' AS scope UNION ALL SELECT 'STORES' UNION ALL SELECT 'web'
),
rolled AS (
    SELECT p.period_rank, p.period, sc.scope AS store_id,
           CAST(date_diff('day', p.lo, p.hi) + 1 AS BIGINT) AS days,
           CAST(sum(s.net_sales_inr) AS BIGINT) AS net_sales_inr,
           CAST(sum(s.bills) AS BIGINT)         AS bills,
           CAST(sum(s.units) AS BIGINT)         AS units,
           CAST(sum(s.cogs_inr) AS BIGINT)      AS cogs_inr,
           CAST(sum(coalesce(s.forecast_net_sales_inr, 0)) AS BIGINT) AS forecast_net_sales_inr
    FROM periods p
    CROSS JOIN scopes sc
    JOIN store_day s
      ON s.date BETWEEN p.lo AND p.hi
     AND (sc.scope = 'NETWORK'
          OR (sc.scope = 'STORES' AND s.store_id <> 'web')
          OR (sc.scope = 'web' AND s.store_id = 'web'))
    GROUP BY p.period_rank, p.period, sc.scope, p.lo, p.hi
)
SELECT CAST(r.period_rank AS BIGINT) AS period_rank,
       r.period, r.store_id, 'period' AS grain_level, r.days,
       r.net_sales_inr, r.bills, r.units, r.cogs_inr, r.forecast_net_sales_inr,
       round(CAST(r.net_sales_inr AS DOUBLE) / r.bills, 0)                        AS atv,
       round((1 - CAST(r.cogs_inr AS DOUBLE) / r.net_sales_inr) * 100, 1)         AS gross_margin_pct,
       round(CAST(r.net_sales_inr AS DOUBLE) / r.forecast_net_sales_inr * 100, 1) AS sales_index
FROM rolled r
ORDER BY r.period_rank, r.store_id
