-- customer_facts: one row per identified customer — what their FIRST order
-- was, how many orders they placed, and whether they came back within
-- 30 / 60 / 90 / 180 days of the first.
--
-- Built from order_facts (published just before it by build_derived.py, same
-- run), sales_line (the first order's lines, for its category) and dim_sku
-- (category, current rows). One definition for both modes.
--
-- Right-censoring: repeat_within_<N>d is NULL when the first purchase is fewer
-- than N days before the data's last day (data_end - first_purchase_date < N):
-- the customer has not been watched for the whole window, so neither 1 nor 0
-- is known. A rate is therefore AVG / SUM-over-COUNT of the non-NULL rows —
-- customers who had the full window. 1 = a second order within N days of the
-- first (same-day second orders count), 0 = no second order in that window.
--
-- first_order_category is the STANDARD category (dim_sku.category_std, else
-- category) with the HIGHEST TOTAL net sales across the first order's lines
-- (each category's lines summed; ties: the category name), from dim_sku's
-- current row;
-- a SKU dim_sku does not know is '(uncategorised)' (v3.UNCATEGORISED).
--
-- "First" means first in the history this data holds: a customer who bought
-- before the history begins looks new (left-censoring).
WITH o AS (
    SELECT * FROM {order_facts} WHERE customer_id IS NOT NULL
),
bounds AS (
    SELECT max(CAST(date AS DATE)) AS data_end FROM {sales_line}
),
f AS (SELECT * FROM o WHERE order_seq = 1),
s AS (SELECT customer_id, order_date AS second_date FROM o WHERE order_seq = 2),
agg AS (
    SELECT customer_id,
           CAST(count(*) AS BIGINT)              AS orders_count,
           CAST(sum(net_sales_inr) AS DOUBLE)    AS lifetime_net_sales_inr,
           max(order_date)                       AS last_order_date
    FROM o GROUP BY customer_id
),
sku AS (
    -- the STANDARD category (category_std: spellings merged, the brand's own
    -- mapping applied — 4-Oct-2026); legacy and older exports carry none, so
    -- it falls back to category (ensure= adds the column as NULL there)
    SELECT CAST(sku_id AS VARCHAR) AS sku_id, any_value(coalesce(category_std, category)) AS category
    FROM {dim_sku} WHERE is_current GROUP BY 1
),
first_lines AS (
    -- one row per CATEGORY of the first order, its lines summed: the category
    -- with the highest total wins (founder decision, 4-Oct-2026), so two lines
    -- of one category together outweigh a single bigger line of another. The
    -- 2-Oct "largest single LINE" rule (ac91e9e5) is reverted.
    SELECT CAST(l.txn_id AS VARCHAR) AS order_id,
           coalesce(k.category, '(uncategorised)') AS category,
           sum(l.net_sales_inr) AS net
    FROM {sales_line} l
    JOIN f ON f.order_id = CAST(l.txn_id AS VARCHAR)
    LEFT JOIN sku k ON k.sku_id = CAST(l.sku_id AS VARCHAR)
    GROUP BY 1, 2
),
first_cat AS (
    SELECT order_id, category FROM first_lines
    QUALIFY row_number() OVER (PARTITION BY order_id ORDER BY net DESC, category) = 1
),
base AS (
    SELECT f.customer_id, f.order_id AS first_order_id, f.order_date AS first_purchase_date,
           f.store_id AS first_order_store_id, f.net_sales_inr AS first_order_net_sales_inr,
           f.discount_inr AS first_order_discount_inr,
           f.order_has_discount_code AS first_order_has_discount_code,
           f.discount_code AS first_order_discount_code,
           f.utm_source AS first_order_utm_source, f.utm_medium AS first_order_utm_medium,
           fc.category AS first_order_category,
           a.orders_count, a.lifetime_net_sales_inr, a.last_order_date,
           CAST(date_diff('day', f.order_date, s.second_date) AS BIGINT) AS second_order_gap_days,
           CAST(date_diff('day', f.order_date, b.data_end) AS BIGINT)    AS days_observed
    FROM f
    JOIN agg a USING (customer_id)
    LEFT JOIN s USING (customer_id)
    LEFT JOIN first_cat fc ON fc.order_id = f.order_id
    CROSS JOIN bounds b
)
SELECT customer_id, first_order_id, first_purchase_date, first_order_store_id,
       first_order_net_sales_inr, first_order_discount_inr,
       first_order_has_discount_code, first_order_discount_code,
       first_order_utm_source, first_order_utm_medium, first_order_category,
       orders_count, lifetime_net_sales_inr, last_order_date,
       second_order_gap_days, days_observed,
       CAST(CASE WHEN days_observed < 30 THEN NULL WHEN second_order_gap_days <= 30 THEN 1 ELSE 0 END AS BIGINT) AS repeat_within_30d,
       CAST(CASE WHEN days_observed < 60 THEN NULL WHEN second_order_gap_days <= 60 THEN 1 ELSE 0 END AS BIGINT) AS repeat_within_60d,
       CAST(CASE WHEN days_observed < 90 THEN NULL WHEN second_order_gap_days <= 90 THEN 1 ELSE 0 END AS BIGINT) AS repeat_within_90d,
       CAST(CASE WHEN days_observed < 180 THEN NULL WHEN second_order_gap_days <= 180 THEN 1 ELSE 0 END AS BIGINT) AS repeat_within_180d
FROM base
ORDER BY first_purchase_date, customer_id
