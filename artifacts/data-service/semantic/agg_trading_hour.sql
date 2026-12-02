-- agg_trading_hour — the store-day totals split across the hours of the day.
--
-- THE RULE (one rule, applied identically to net sales, bills and units):
--   a store-day's total is split across its hours in proportion to that
--   store-day's OWN published hourly demand —
--     physical stores : `footfall.bills` for the hour (trading hours 10:00-20:00)
--     web             : the real `fact_order_line` online orders created in the
--                       hour (order timestamps are in the shop's own timezone)
--   with a largest-remainder rounding so the integers sum back to the day
--   total EXACTLY. That identity is what `schema.ts` declares for
--   v4_trading_hour ("sums to the v4 daily total") and what the pacing cards
--   divide by; it is preserved by construction, not by luck.
--
-- How `web` is shaped depends on whether there is a shop floor to align to:
--   * A network WITH physical stores (footfall has rows — the legacy eleven
--     stores): web takes the distinct-order count per hour inside the 10:00-
--     20:00 slice, renormalised, as the weight for all three measures, so the
--     axis every consumer draws stays the stores' trading hours.
--   * An ONLINE-ONLY network (footfall is empty — a Shopify brand): there are
--     no trading hours, so web keeps the WHOLE day, 0-23, and each measure is
--     weighted by its own real hourly value — net sales by the hour's net
--     sales, bills by its distinct orders, units by its quantity. The split
--     then reproduces the order lines' own hourly sums (to the rupee), instead
--     of spreading the day over 10:00-20:00 (2-Oct-2026: PilotStore's online
--     orders run round the clock, a third of them between 21:00 and 09:00).
--
-- For the physical stores the rule reproduces the published hourly bills cell
-- for cell (total x bills_h / sum bills_h = bills_h). What it changes is the
-- hourly NET SALES curve, which used to come from the unpublished `sales_line`:
-- for the physical stores the new curve tracks the old one closely (r = 0.93,
-- mean |delta share| 1.06pp, per-hour mean shares within 0.03pp), and for `web`
-- it is a genuine correction — `sales_line` gave web the same evening-peak
-- shape as a shop floor, while the real online order timestamps peak at
-- 14:00-15:00.
--
-- Hours with no demand row are absent, as they were before (footfall itself is
-- missing 25 store-hours across the history; an online hour with no order has
-- no row).
WITH {store_day},
floor_axis AS (
    -- true when the network has a shop floor (any footfall row at all)
    SELECT count(*) > 0 AS has_floor FROM {footfall}
),
web_hour AS (
    SELECT CAST(o.order_date AS DATE) AS date,
           'web'                      AS store_id,
           CAST(extract('hour' FROM o.order_created_at) AS BIGINT) AS hour,
           CAST(count(DISTINCT o.order_id) AS DOUBLE)  AS orders,
           CAST(sum(o.net_sales_inr) AS DOUBLE)        AS net_sales,
           CAST(sum(o.ordered_quantity) AS DOUBLE)     AS qty
    FROM {fact_order_line} o, bounds b
    WHERE CAST(o.sales_channel AS VARCHAR) = 'online'
      AND CAST(o.order_date AS DATE) BETWEEN b.scan_lo AND b.scan_hi
    GROUP BY 1, 2, 3
),
-- One weight per measure. Physical stores and the legacy web slice use one
-- weight for all three, exactly as before; an online-only network weights
-- each measure by its own hourly value.
shape AS (
    SELECT CAST(f.date AS DATE)        AS date,
           CAST(f.store_id AS VARCHAR) AS store_id,
           CAST(f.hour AS BIGINT)      AS hour,
           CAST(sum(f.bills) AS DOUBLE) AS w_sales,
           CAST(sum(f.bills) AS DOUBLE) AS w_bills,
           CAST(sum(f.bills) AS DOUBLE) AS w_units
    FROM {footfall} f, bounds b
    WHERE CAST(f.date AS DATE) BETWEEN b.scan_lo AND b.scan_hi
    GROUP BY 1, 2, 3
    UNION ALL
    SELECT w.date, w.store_id, w.hour, w.orders, w.orders, w.orders
    FROM web_hour w, floor_axis a
    WHERE a.has_floor AND w.hour BETWEEN 10 AND 20
    UNION ALL
    SELECT w.date, w.store_id, w.hour, w.net_sales, w.orders, w.qty
    FROM web_hour w, floor_axis a
    WHERE NOT a.has_floor
),
weights AS (
    SELECT s.date, s.store_id, s.hour,
           coalesce(s.w_sales / nullif(sum(s.w_sales) OVER p, 0), 0) AS share_sales,
           coalesce(s.w_bills / nullif(sum(s.w_bills) OVER p, 0), 0) AS share_bills,
           coalesce(s.w_units / nullif(sum(s.w_units) OVER p, 0), 0) AS share_units
    FROM shape s
    WINDOW p AS (PARTITION BY s.date, s.store_id)
),
-- One allocation, three measures: unpivot the day totals so the largest-
-- remainder logic below is written once rather than three times.
targets AS (
    SELECT date, store_id, 'net_sales_inr' AS measure, net_sales_inr AS total FROM store_day
    UNION ALL SELECT date, store_id, 'bills', bills FROM store_day
    UNION ALL SELECT date, store_id, 'units', units FROM store_day
),
alloc AS (
    SELECT x.date, x.store_id, x.hour, x.measure, x.total,
           floor(x.total * x.share)                          AS whole,
           x.total * x.share - floor(x.total * x.share)       AS remainder
    FROM (
        SELECT w.date, w.store_id, w.hour, t.measure, t.total,
               CASE t.measure WHEN 'net_sales_inr' THEN w.share_sales
                              WHEN 'bills' THEN w.share_bills
                              ELSE w.share_units END AS share
        FROM weights w
        JOIN targets t ON t.date = w.date AND t.store_id = w.store_id
    ) x
),
ranked AS (
    SELECT a.*,
           CAST(a.total - sum(a.whole) OVER p AS BIGINT) AS short_by,
           row_number() OVER (PARTITION BY a.date, a.store_id, a.measure
                              ORDER BY a.remainder DESC, a.hour) AS rk
    FROM alloc a
    WINDOW p AS (PARTITION BY a.date, a.store_id, a.measure)
),
filled AS (
    SELECT date, store_id, hour, measure,
           CAST(whole AS BIGINT) + CASE WHEN rk <= short_by THEN 1 ELSE 0 END AS value
    FROM ranked
),
store_hour AS (
    SELECT date, store_id, hour,
           CAST(max(CASE WHEN measure = 'net_sales_inr' THEN value END) AS BIGINT) AS net_sales_inr,
           CAST(max(CASE WHEN measure = 'bills' THEN value END) AS BIGINT)         AS bills,
           CAST(max(CASE WHEN measure = 'units' THEN value END) AS BIGINT)         AS units
    FROM filled
    GROUP BY 1, 2, 3
),
grains AS (
    SELECT date, hour, net_sales_inr, bills, units, store_id, 'store' AS grain_level
    FROM store_hour
    UNION ALL
    SELECT date, hour,
           CAST(sum(net_sales_inr) AS BIGINT), CAST(sum(bills) AS BIGINT), CAST(sum(units) AS BIGINT),
           'NETWORK', 'network'
    FROM store_hour GROUP BY 1, 2
)
SELECT g.date, g.hour, g.net_sales_inr, g.bills, g.units, g.store_id, g.grain_level
FROM grains g, bounds b
WHERE g.date >= b.out_lo
-- Network block first, then the store block, each by date then hour — the row
-- order the pandas original's concat produced, so a consumer that reads the
-- file without sorting sees what it saw before.
ORDER BY CASE g.grain_level WHEN 'network' THEN 0 ELSE 1 END, g.date, g.hour, g.store_id
