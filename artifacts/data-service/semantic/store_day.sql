-- The store-day grain every Sales aggregate is built from.
--
-- Not a statement: this is the CTE chain the four agg_*.sql files splice in
-- under the store_day placeholder, so "what a store sold on a day" has exactly
-- one definition.
--
--   money  money and units, from the published SKU-day fact (post margin fix)
--   bills  transactions: footfall's hourly counts for the physical stores,
--          distinct online order ids for `web` (footfall has no web rows)
--   fcast  the demand model rolled up from the SKU-day forecast
--
-- Bindings, in order: scan_lo, scan_hi, out_lo.
bounds AS (
    SELECT CAST(? AS DATE) AS scan_lo, CAST(? AS DATE) AS scan_hi, CAST(? AS DATE) AS out_lo
),
money AS (
    SELECT CAST(s.date AS DATE)             AS date,
           CAST(s.store_id AS VARCHAR)      AS store_id,
           CAST(sum(s.gross_sales_inr) AS BIGINT) AS gross_sales_inr,
           CAST(sum(s.discount_inr) AS BIGINT)    AS discount_inr,
           CAST(sum(s.net_sales_inr) AS BIGINT)   AS net_sales_inr,
           CAST(sum(s.cogs_inr) AS BIGINT)        AS cogs_inr,
           CAST(sum(s.units) AS BIGINT)           AS units
    FROM {sales_sku_day} s, bounds b
    WHERE CAST(s.date AS DATE) BETWEEN b.scan_lo AND b.scan_hi
    GROUP BY 1, 2
),
bills AS (
    SELECT CAST(f.date AS DATE)        AS date,
           CAST(f.store_id AS VARCHAR) AS store_id,
           CAST(sum(f.bills) AS BIGINT) AS bills
    FROM {footfall} f, bounds b
    WHERE CAST(f.date AS DATE) BETWEEN b.scan_lo AND b.scan_hi
    GROUP BY 1, 2
    UNION ALL
    SELECT CAST(o.order_date AS DATE) AS date,
           'web'                      AS store_id,
           CAST(count(DISTINCT o.order_id) AS BIGINT) AS bills
    FROM {fact_order_line} o, bounds b
    WHERE CAST(o.sales_channel AS VARCHAR) = 'online'
      AND CAST(o.order_date AS DATE) BETWEEN b.scan_lo AND b.scan_hi
    GROUP BY 1, 2
),
fcast AS (
    SELECT CAST(k.date AS DATE)        AS date,
           CAST(k.store_id AS VARCHAR) AS store_id,
           CAST(sum(k.forecast_net_sales_inr) AS DOUBLE) AS forecast_net_sales_inr
    FROM {forecast_sku_day} k, bounds b
    WHERE CAST(k.date AS DATE) BETWEEN b.scan_lo AND b.scan_hi
    GROUP BY 1, 2
),
store_day AS (
    SELECT m.date, m.store_id,
           m.net_sales_inr, m.gross_sales_inr, m.discount_inr, m.cogs_inr, m.units,
           coalesce(bl.bills, 0) AS bills,
           fc.forecast_net_sales_inr
    FROM money m
    LEFT JOIN bills bl ON bl.date = m.date AND bl.store_id = m.store_id
    LEFT JOIN fcast fc ON fc.date = m.date AND fc.store_id = m.store_id
)
