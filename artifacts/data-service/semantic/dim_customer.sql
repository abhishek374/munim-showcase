-- dim_customer with first_purchase_date DERIVED from the visit fact.
--
-- The stored attribute was drawn independently of the fact by
-- scripts/gen_v3_dimensions.py and disagreed with it for 44,958 of the 45,000
-- customers (c000001: the dimension said 2026-03-25, the customer's first
-- visit is 2025-03-11). It is now min(date) over fact_customer_visit — which is
-- what makes it safe for the customer_type virtual dimension to read the
-- dimension instead of scanning the 1M-row fact on every call.
--
-- A customer with no visits keeps whatever the dimension carried; the
-- coalesce is the whole handling, and tests/test_derived_customer.py reports
-- how many that is (today: none).
--
-- No bindings: the dimension is whole-history by definition.
WITH first_visit AS (
    SELECT CAST(v.customer_id AS VARCHAR) AS customer_id,
           min(CAST(v.date AS DATE))      AS first_purchase_date
    FROM {fact_customer_visit} v
    GROUP BY 1
)
SELECT d.customer_sk,
       CAST(d.customer_id AS VARCHAR) AS customer_id,
       CAST(coalesce(f.first_purchase_date, CAST(d.first_purchase_date AS DATE)) AS DATE)
           AS first_purchase_date,
       d.home_store_id,
       d.loyalty_tier,
       d.acquisition_channel,
       d.pincode,
       d.occasion_breadth_segment,
       d.is_reachable_whatsapp
FROM {dim_customer} d
LEFT JOIN first_visit f ON f.customer_id = CAST(d.customer_id AS VARCHAR)
ORDER BY d.customer_sk
