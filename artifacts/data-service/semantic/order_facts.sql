-- order_facts: one row per order (a bill: sales_line's txn_id), with the
-- customer's order sequence and the order's own attributes.
--
-- Built from Munim's own facts in BOTH modes:
--   sales_line       every order's lines, store, day, hour and customer
--   fact_order_line  the source system's order attributes, matched on order id:
--                    the order timestamp, and (brand mode, written by the d2c
--                    exporter from Shopify) discount_code, utm_source,
--                    utm_medium. The legacy universe has no codes or UTM on
--                    orders, so builder `ensure` reads those as NULL, and its
--                    web order ids (o...) do not match sales_line's bills
--                    (t...) at all: every legacy attribute is NULL = unknown.
--
-- order_seq / is_first_order rank each identified customer's orders by the
-- order timestamp (fact_order_line.order_created_at when the order is there,
-- else the bill's day + hour), ties by order id. Anonymous orders (no
-- customer_id) get NULL for both: they are nobody's nth order.
--
-- txn_id repeats order_id under sales_line's name for it, so a metric call on
-- sales_line reaches the order's attributes (is_first_order, discount_code,
-- utm_source) through the one-key join sales_line_to_order_facts (2-Oct J17:
-- "returning customers' products" filtered sales_line by is_first_order).
--
-- order_has_discount_code is 1/0 only where the source system says what codes
-- the order carried (the order is in fact_order_line AND that table records
-- codes for some order); NULL otherwise, never a guessed 0.
--
-- sales_channel (7-Oct-2026, PilotStore s2 "AOV on the web channel") is the
-- order's Shopify sales channel as the d2c exporter names it on fact_order
-- (Online Store, GoKwik checkout, Draft Orders, Point of Sale, …). fact_order
-- is a brand-only table: in the legacy universe it resolves to an empty
-- relation (derived_facts._OPTIONAL), so the channel is NULL = unknown there.
WITH lines AS (
    SELECT CAST(txn_id AS VARCHAR)     AS order_id,
           CAST(customer_id AS VARCHAR) AS customer_id,
           CAST(date AS DATE)           AS order_date,
           CAST(hour AS BIGINT)         AS hour,
           CAST(store_id AS VARCHAR)    AS store_id,
           qty, gross_sales_inr, discount_inr, net_sales_inr
    FROM {sales_line}
),
orders AS (
    SELECT order_id,
           any_value(customer_id) FILTER (WHERE customer_id IS NOT NULL) AS customer_id,
           min(order_date)                       AS order_date,
           min(hour)                             AS hour,
           any_value(store_id)                   AS store_id,
           CAST(sum(net_sales_inr) AS DOUBLE)    AS net_sales_inr,
           CAST(sum(gross_sales_inr) AS DOUBLE)  AS gross_sales_inr,
           CAST(sum(discount_inr) AS DOUBLE)     AS discount_inr,
           CAST(sum(qty) AS BIGINT)              AS units,
           CAST(count(*) AS BIGINT)              AS lines
    FROM lines
    GROUP BY order_id
),
fol AS (
    SELECT CAST(order_id AS VARCHAR) AS order_id, order_created_at,
           CAST(discount_code AS VARCHAR) AS discount_code,
           CAST(utm_source AS VARCHAR)    AS utm_source,
           CAST(utm_medium AS VARCHAR)    AS utm_medium
    FROM {fact_order_line}
),
codes_recorded AS (
    SELECT count(discount_code) > 0 AS yes FROM fol
),
-- One spelling per discount code: Shopify matches codes case-insensitively,
-- so "PILOTSTORE100" and "PilotStore100" are ONE code (PilotStore J20, 4-Oct-2026:
-- the 8-order code read as 6 + 2, and the 6 dropped out of the answer). The
-- code is named by its commonest spelling across orders; a tie goes to the
-- spelling that sorts first. Deterministic, never a guess.
code_spelling AS (
    SELECT key, spelling FROM (
        SELECT lower(code) AS key, code AS spelling,
               row_number() OVER (PARTITION BY lower(code) ORDER BY count(DISTINCT order_id) DESC, code) AS rn
        FROM (SELECT order_id, NULLIF(trim(discount_code), '') AS code FROM fol)
        WHERE code IS NOT NULL
        GROUP BY 1, 2
    ) WHERE rn = 1
),
attrs AS (
    SELECT order_id,
           min(order_created_at)  AS order_created_at,
           min(NULLIF(trim(discount_code), '')) AS raw_code,
           min(NULLIF(trim(utm_source), ''))    AS utm_source,
           min(NULLIF(trim(utm_medium), ''))    AS utm_medium
    FROM fol
    GROUP BY order_id
),
joined AS (
    SELECT o.*,
           a.order_id IS NOT NULL AS has_attrs,
           coalesce(CAST(a.order_created_at AS TIMESTAMP),
                    CAST(o.order_date AS TIMESTAMP) + to_hours(coalesce(o.hour, 0))) AS order_ts,
           cs.spelling AS discount_code, a.utm_source, a.utm_medium
    FROM orders o LEFT JOIN attrs a USING (order_id)
    LEFT JOIN code_spelling cs ON cs.key = lower(a.raw_code)
),
channel AS (
    SELECT CAST(order_id AS VARCHAR) AS order_id, any_value(CAST(sales_channel AS VARCHAR)) AS sales_channel
    FROM {fact_order}
    GROUP BY 1
),
ranked AS (
    SELECT j.*,
           CASE WHEN customer_id IS NOT NULL THEN
               row_number() OVER (PARTITION BY customer_id ORDER BY order_ts, order_id)
           END AS seq
    FROM joined j
)
SELECT r.order_id,
       r.customer_id,
       r.order_date,
       r.store_id,
       CAST(r.order_ts AS TIMESTAMP)         AS order_ts,
       r.net_sales_inr,
       r.gross_sales_inr,
       r.discount_inr,
       r.units,
       r.lines,
       CAST(r.seq AS BIGINT)                 AS order_seq,
       CAST(CASE WHEN r.seq IS NULL THEN NULL WHEN r.seq = 1 THEN 1 ELSE 0 END AS BIGINT) AS is_first_order,
       CAST(CASE WHEN r.has_attrs AND c.yes THEN (r.discount_code IS NOT NULL)::INT END AS BIGINT)
                                             AS order_has_discount_code,
       r.discount_code,
       r.utm_source,
       r.utm_medium,
       r.order_id                            AS txn_id,
       ch.sales_channel
FROM ranked r CROSS JOIN codes_recorded c
LEFT JOIN channel ch ON ch.order_id = r.order_id
ORDER BY r.order_date, r.order_id
