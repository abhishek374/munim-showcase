-- agg_store_league_day — PHYSICAL STORES ONLY, by construction.
--
-- The same store-day rows as agg_trading_day's grain_level='store' rows with
-- `web` dropped and the current store dimension attached, plus the three
-- league ratios. dim_sku-style SCD2 applies to dim_store too: only is_current
-- rows join, or a re-formatted store would fan the merge out.
WITH {store_day},
current_store AS (
    SELECT CAST(d.store_id AS VARCHAR) AS store_id,
           CAST(d.store_name AS VARCHAR) AS store_name,
           CAST(d.zone AS VARCHAR) AS zone,
           CAST(d.sqft AS DOUBLE) AS sqft,
           CAST(d.store_format AS VARCHAR) AS store_format,
           CAST(d.catchment AS VARCHAR) AS catchment
    FROM {dim_store} d
    WHERE CAST(d.is_current AS BOOLEAN)
)
SELECT
    s.date,
    s.store_id,
    s.net_sales_inr,
    s.gross_sales_inr,
    s.discount_inr,
    s.cogs_inr,
    s.units,
    s.bills,
    CAST(s.forecast_net_sales_inr AS DOUBLE) AS forecast_net_sales_inr,
    'store' AS grain_level,
    c.store_name,
    c.zone,
    c.sqft,
    c.store_format,
    c.catchment,
    round(CAST(s.net_sales_inr AS DOUBLE) / c.sqft, 1)                         AS sales_per_sqft,
    round(CAST(s.net_sales_inr AS DOUBLE) / s.bills, 0)                        AS atv,
    round(CAST(s.units AS DOUBLE) / s.bills, 2)                                AS upt,
    round(CAST(s.net_sales_inr AS DOUBLE) / s.forecast_net_sales_inr * 100, 1) AS sales_index
FROM store_day s
LEFT JOIN current_store c ON c.store_id = s.store_id
CROSS JOIN bounds b
WHERE s.store_id <> 'web' AND s.date >= b.out_lo
ORDER BY s.date, s.store_id
