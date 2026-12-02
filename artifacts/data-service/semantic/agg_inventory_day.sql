-- agg_inventory_day — capital in stock by store × age bucket × perishability,
-- at the LATEST snapshot. The v4_inventory_current semantic table.
--
-- A pure rollup of inventory_snapshot (latest snapshot_date) with the current
-- SKU dimension's occasion_tag deciding perishability. Until 9-Sep-2026 it was
-- a frozen output of scripts/gen_aggregates.py written on 18-Aug; the snapshot
-- was rewritten afterwards (fix_inventory.py, then the dtype round) and the
-- file sat 3.6% under the snapshot it summarised (₹22.85 Cr vs ₹23.70 Cr) —
-- the same staleness class as the Sales aggregates, fixed the same way.
--
-- Age buckets are pandas' pd.cut(days_since_last_sale, (-1, 14, 30, 60, inf)):
-- right-closed, so 14 is '0-14' and 15 is '15-30'. v3._inventory_base uses
-- the same edges, so the board's registry metrics slice identically.
-- dim_sku is SCD2: only is_current rows join, or a re-priced SKU fans out.
--
-- No bindings: the latest snapshot is whole-table by definition.
WITH latest AS (
    SELECT max(CAST(snapshot_date AS DATE)) AS d FROM {inventory_snapshot}
),
current_sku AS (
    SELECT CAST(k.sku_id AS VARCHAR) AS sku_id,
           CAST(k.occasion_tag AS VARCHAR) AS occasion_tag
    FROM {dim_sku} k
    WHERE CAST(k.is_current AS BOOLEAN)
),
snap AS (
    SELECT CAST(s.store_id AS VARCHAR)  AS store_id,
           CAST(s.sku_id AS VARCHAR)    AS sku_id,
           s.stock_value_inr,
           s.days_since_last_sale
    FROM {inventory_snapshot} s, latest
    WHERE CAST(s.snapshot_date AS DATE) = latest.d
)
SELECT
    s.store_id,
    k.occasion_tag IS NOT NULL AS is_perishable,
    CASE WHEN s.days_since_last_sale <= 14 THEN '0-14'
         WHEN s.days_since_last_sale <= 30 THEN '15-30'
         WHEN s.days_since_last_sale <= 60 THEN '31-60'
         ELSE '60+' END                          AS age_bucket,
    CAST(sum(s.stock_value_inr) AS BIGINT)       AS stock_value_inr,
    CAST(count(DISTINCT s.sku_id) AS BIGINT)     AS skus,
    'store'                                      AS grain_level
FROM snap s
LEFT JOIN current_sku k ON k.sku_id = s.sku_id
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3
