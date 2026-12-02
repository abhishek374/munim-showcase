-- product_facts: one row per PRODUCT (dim_sku.product_id — a SKU is a
-- variant of a product; in the legacy universe every SKU is its own product,
-- so product_id = sku_id there) with its name, image, category and launch
-- facts.
--
-- Built from dim_sku (product_id / product_title / product_image, derived on
-- dim_sku just before this by build_derived.py) and sales_line (every sale).
-- One definition for both modes.
--
-- Launch (product_launch_date) = the FIRST SALE of the product's TITLE in the
-- data we have (founder decision, 7-Oct-2026): the listing date
-- (dim_sku.launch_date) is not read, and nothing before the data window is
-- guessed. A product that has never sold has no launch date and is left out
-- (fix 2's listing-date rows, e.g. the Huntrix / Strawberry / Avacado tumblers
-- listed 25 Aug and never sold, are gone; "Glass Tumbler - Cherry Daisy" is a
-- 27 Sep launch, its first sale, not its 24 Sep listing). A store re-lists a product under the same title (a
-- duplicate Shopify product, a per-colour listing): that is not a launch, so
-- every product id sharing a title shares the title's launch and its
-- first-30-day window (2-Oct-2026, PilotStore g11: "DIY Kit - Marine Life",
-- first sold in March, had nine re-listed ids "launch" in the window and
-- ranked fourth among the launches as 369 units). Grouped by product_title the
-- first-30-day sums are then the title's own; per product id they are that
-- id's share of them. A title already selling when the history begins
-- launches on the first day of history (left-censored):
-- launch_is_history_start = true says so.
-- First 30 days = the launch day and the 29 days after it.
-- product_units_first_30d / product_net_sales_first_30d are NULL while the
-- product is younger than that (launch + 29 days is after the data's last
-- day): a part-window total is not comparable with a full one.
-- product_units_to_date / days_on_sale cover the launch to the data end, so a
-- young product can still be compared per day.
--
-- Portfolio columns (6-Oct-2026). Every threshold is RELATIVE TO THE BRAND, so
-- one definition serves any catalogue size or price level:
-- * product_units_first_14d / product_net_sales_first_14d: the early read
--   (launch day + 13), NULL while younger than 14 days.
-- * launch_outcome: 'hit' / 'dud' / 'middle' for a launch with a full first
--   30 days that is not left-censored; NULL otherwise. hit = one of the head
--   launches that together made half of all such launches' first-30-day units,
--   dud = at or below the 25th percentile (launch_hit_threshold_units /
--   launch_dud_threshold_units carry the cut points; hit is at least dud + 1).
--   is_launch_hit / is_launch_dud are the same as 1/0 (NULL when not scored).
-- * price_band: the brand's own price quartiles of its products' median list
--   price, labelled with the rupee cut points, NULL without a price.
-- * product_status: the listing status (any current SKU active = 'active');
--   NULL = unknown (legacy), read as listed. Draft / unlisted / archived /
--   deleted products are not on sale on the storefront, so never dormant.
-- * units_last_90d / days_since_last_sale: as of the data's last day
--   (days_since_last_sale NULL for a product that never sold).
-- * is_dormant: listed, on sale 90+ days, 0 units in the last 90 days. It reads
--   sales only, never stock counts, so it holds when stock is unreliable.
WITH sku AS (
    SELECT CAST(sku_id AS VARCHAR) AS sku_id,
           any_value(CAST(product_id AS VARCHAR))    AS product_id,
           any_value(CAST(product_title AS VARCHAR)) AS product_title,
           any_value(CAST(product_image AS VARCHAR)) AS product_image,
           any_value(CAST(coalesce(category_std, category) AS VARCHAR)) AS category,  -- the standard category (4-Oct-2026)
           any_value(CAST(product_status AS VARCHAR)) AS product_status,
           any_value(TRY_CAST(list_price AS DOUBLE)) AS list_price
    FROM {dim_sku} WHERE is_current GROUP BY 1
),
lines AS (
    SELECT coalesce(k.product_id, CAST(l.sku_id AS VARCHAR)) AS product_id,
           CAST(l.sku_id AS VARCHAR) AS sku_id,
           CAST(l.date AS DATE) AS d, l.qty, l.net_sales_inr
    FROM {sales_line} l LEFT JOIN sku k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
),
bounds AS (SELECT min(d) AS data_start, max(d) AS data_end FROM lines),
prod AS (
    SELECT product_id,
           min(product_title) AS product_title,
           min(product_image) AS product_image,
           min(category)      AS category,
           -- listed when any current SKU is active or its status is unknown (legacy)
           bool_or(product_status IS NULL OR lower(product_status) = 'active') AS is_listed,
           CASE WHEN bool_or(lower(product_status) = 'active') THEN 'active'
                ELSE min(lower(product_status)) END AS product_status,
           median(list_price) AS list_price
    FROM sku GROUP BY 1
),
first_sale AS (SELECT product_id, min(d) AS first_sale FROM lines GROUP BY 1),
-- a merged title launches on the earliest first sale across its product ids
launch AS (
    SELECT f.product_id,
           min(f.first_sale) OVER (PARTITION BY coalesce(p.product_title, f.product_id)) AS launch
    FROM first_sale f LEFT JOIN prod p USING (product_id)
),
sold AS (
    SELECT l.product_id,
           CAST(coalesce(sum(l.qty) FILTER (WHERE l.d <= a.launch + INTERVAL 29 DAY), 0) AS BIGINT) AS u30,
           CAST(coalesce(sum(l.net_sales_inr) FILTER (WHERE l.d <= a.launch + INTERVAL 29 DAY), 0) AS DOUBLE) AS n30,
           CAST(coalesce(sum(l.qty) FILTER (WHERE l.d <= a.launch + INTERVAL 13 DAY), 0) AS BIGINT) AS u14,
           CAST(coalesce(sum(l.net_sales_inr) FILTER (WHERE l.d <= a.launch + INTERVAL 13 DAY), 0) AS DOUBLE) AS n14,
           CAST(sum(l.qty) AS BIGINT)            AS units_to_date,
           CAST(sum(l.net_sales_inr) AS DOUBLE)  AS net_to_date,
           CAST(count(DISTINCT l.sku_id) AS BIGINT) AS skus_sold,
           max(l.d) AS last_sale
    FROM lines l JOIN launch a USING (product_id)
    GROUP BY 1
),
recent AS (
    SELECT l.product_id, CAST(sum(l.qty) AS BIGINT) AS u90
    FROM lines l CROSS JOIN bounds b
    WHERE l.d > b.data_end - INTERVAL 90 DAY
    GROUP BY 1
),
-- launches scored for hit / dud: a full first 30 days, not left-censored
scored AS (
    SELECT a.product_id, CAST(coalesce(s.u30, 0) AS BIGINT) AS u30
    FROM launch a LEFT JOIN sold s USING (product_id) CROSS JOIN bounds b
    WHERE a.launch + INTERVAL 29 DAY <= b.data_end AND a.launch > b.data_start
),
-- hit cut: the head launches that together made HALF of all scored launches'
-- first-30-day units (sorted by units, the units of the launch that crosses
-- 50%). Share-of-sales, not a percentile: launch sales are zero-inflated, so a
-- percentile cut calls a near-zero launch a hit (PilotStore: P80 = 5 units, the
-- 50% head = 32 units, top 4% of launches). dud cut: the 25th percentile.
ranked AS (
    SELECT u30, sum(u30) OVER (ORDER BY u30 DESC, product_id ROWS UNBOUNDED PRECEDING) AS cum,
           sum(u30) OVER () AS total
    FROM scored
),
cuts AS (
    SELECT (SELECT quantile_cont(u30, 0.25) FROM scored) AS dud_cut,
           greatest((SELECT min(u30) FROM ranked WHERE cum - u30 < 0.5 * total),
                    (SELECT quantile_cont(u30, 0.25) FROM scored) + 1) AS hit_cut
),
price_cuts AS (
    SELECT quantile_cont(list_price, 0.25) AS p25, quantile_cont(list_price, 0.50) AS p50,
           quantile_cont(list_price, 0.75) AS p75
    FROM prod WHERE list_price > 0
)
SELECT a.product_id,
       coalesce(p.product_title, a.product_id)         AS product_title,
       p.product_image,
       coalesce(p.category, '(uncategorised)')            AS category,
       a.launch                                         AS product_launch_date,
       (a.launch = b.data_start)                        AS launch_is_history_start,
       CAST(date_diff('day', a.launch, b.data_end) + 1 AS BIGINT) AS days_on_sale,
       CASE WHEN a.launch + INTERVAL 29 DAY <= b.data_end THEN coalesce(s.u30, 0) END AS product_units_first_30d,
       CASE WHEN a.launch + INTERVAL 29 DAY <= b.data_end THEN coalesce(s.n30, 0) END AS product_net_sales_first_30d,
       CAST(coalesce(s.units_to_date, 0) AS BIGINT)     AS product_units_to_date,
       CAST(coalesce(s.net_to_date, 0) AS DOUBLE)       AS product_net_sales_to_date,
       CAST(coalesce(s.skus_sold, 0) AS BIGINT)         AS skus_sold,
       CASE WHEN a.launch + INTERVAL 13 DAY <= b.data_end THEN coalesce(s.u14, 0) END AS product_units_first_14d,
       CASE WHEN a.launch + INTERVAL 13 DAY <= b.data_end THEN coalesce(s.n14, 0) END AS product_net_sales_first_14d,
       CASE WHEN sc.product_id IS NULL THEN NULL
            WHEN sc.u30 >= c.hit_cut THEN 'hit'
            WHEN sc.u30 <= c.dud_cut THEN 'dud'
            ELSE 'middle' END                           AS launch_outcome,
       CASE WHEN sc.product_id IS NULL THEN NULL WHEN sc.u30 >= c.hit_cut THEN 1 ELSE 0 END AS is_launch_hit,
       CASE WHEN sc.product_id IS NULL THEN NULL
            WHEN sc.u30 < c.hit_cut AND sc.u30 <= c.dud_cut THEN 1 ELSE 0 END AS is_launch_dud,
       CAST(c.hit_cut AS DOUBLE)                        AS launch_hit_threshold_units,
       CAST(c.dud_cut AS DOUBLE)                        AS launch_dud_threshold_units,
       p.list_price,
       CASE WHEN p.list_price IS NULL OR p.list_price <= 0 THEN NULL
            WHEN p.list_price <= pc.p25 THEN 'Q1 up to Rs ' || CAST(round(pc.p25) AS BIGINT)
            WHEN p.list_price <= pc.p50 THEN 'Q2 Rs ' || CAST(round(pc.p25) AS BIGINT) || '-' || CAST(round(pc.p50) AS BIGINT)
            WHEN p.list_price <= pc.p75 THEN 'Q3 Rs ' || CAST(round(pc.p50) AS BIGINT) || '-' || CAST(round(pc.p75) AS BIGINT)
            ELSE 'Q4 over Rs ' || CAST(round(pc.p75) AS BIGINT) END AS price_band,
       p.product_status,
       CAST(coalesce(r.u90, 0) AS BIGINT)               AS units_last_90d,
       CAST(date_diff('day', s.last_sale, b.data_end) AS BIGINT) AS days_since_last_sale,
       CASE WHEN coalesce(p.is_listed, true) AND date_diff('day', a.launch, b.data_end) + 1 >= 90
                 AND coalesce(r.u90, 0) = 0 THEN 1 ELSE 0 END AS is_dormant
FROM launch a
LEFT JOIN sold s USING (product_id)
LEFT JOIN prod p USING (product_id)
LEFT JOIN recent r USING (product_id)
LEFT JOIN scored sc USING (product_id)
CROSS JOIN bounds b
CROSS JOIN cuts c
CROSS JOIN price_cuts pc
ORDER BY a.launch, a.product_id
