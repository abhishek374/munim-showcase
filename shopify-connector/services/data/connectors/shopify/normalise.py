"""Shopify raw -> canonical tables, as DuckDB SQL over the view `raw_<stream>`.

Every canonical table is rebuilt from ALL of a stream's raw on every sync (replayable,
idempotent). Which raw rows count depends on the stream's mode (sync.StreamSpec):

- incremental (orders, customers): the latest version of each record ever landed;
- full_refresh (products, locations): exactly the latest run;
- snapshot (inventory_levels, shipping_config): the latest run of each shop-local day;
- window (sessions): per (partition, day), the rows of the latest run that read that day.

Tables are written in the order returned; a later one may read an earlier one of the
same stream as the view `canonical_<table>` (orders sums order_lines).

The tables, their grain, keys and columns are documented in
docs/architecture/canonical-tables.md: change that document with any column here.
Ids are Shopify's numeric ids (the tail of the gid) as text. Money is DECIMAL(18,2) in
the shop currency. `tenant_id` is validated by tenancy.check_tenant and the timezone by
the connector before either reaches this SQL.
"""
from __future__ import annotations

from ..base import ConnectorError


# -- SQL helpers --------------------------------------------------------------------
def s(j: str, path: str) -> str:
    return f"json_extract_string({j}, '$.{path}')"


def money(j: str, path: str) -> str:
    return f"CAST(json_extract_string({j}, '$.{path}.shopMoney.amount') AS DECIMAL(18,2))"


def amount(j: str, path: str) -> str:
    """A MoneyV2 (not a MoneyBag): `{ amount currencyCode }`."""
    return f"CAST(json_extract_string({j}, '$.{path}.amount') AS DECIMAL(18,2))"


def money_sum(j: str, list_path: str, money_path: str) -> str:
    """Sum of a money field over a JSON list (0 when the list is empty)."""
    return (f"COALESCE(CAST(list_sum(list_transform(json_extract_string({j}, '$.{list_path}[*].{money_path}.shopMoney.amount'), "
            f"lambda x: CAST(x AS DECIMAL(18,2)))) AS DECIMAL(18,2)), 0)")


def num_id(expr: str) -> str:
    """'gid://shopify/Order/123' -> '123' (NULL stays NULL)."""
    return f"NULLIF(regexp_extract({expr}, '(\\d+)$'), '')"


def ts(j: str, path: str) -> str:
    return f"CAST({s(j, path)} AS TIMESTAMPTZ)"


def local_date(expr: str, tz: str) -> str:
    return f"CAST({expr} AT TIME ZONE '{tz}' AS DATE)"


def bool_(j: str, path: str) -> str:
    return f"CAST(json_extract({j}, '$.{path}') AS BOOLEAN)"


def unnest(j: str, path: str) -> str:
    return f"unnest(CAST(json_extract({j}, '$.{path}') AS JSON[]))"


def latest(stream: str, mode: str, tz: str) -> str:
    """The raw rows that count, as a CTE body (columns of raw plus `p` = payload JSON
    and, for snapshots, `snapshot_date`).

    The rows are CHOSEN on their small columns only (`keys`: a hash of the file name, the row in it), then the
    payloads of the chosen rows are read by a join that streams. Ranking whole rows held every
    stored payload in the window's buffer, so memory grew with all raw ever landed (every
    order version, every daily inventory snapshot) and hit the 512 MB cap (13-Nov-2026).
    `raw_<stream>` must carry `filename` and `file_row_number` (sync.rebuild_canonical's view)."""
    raw = f"raw_{stream}"
    day = local_date("CAST(_pulled_at AS TIMESTAMPTZ)", tz)
    extra = ""
    if mode == "incremental":
        keys = f"""SELECT hash(filename) AS _file, file_row_number FROM {raw}
            QUALIFY row_number() OVER (PARTITION BY source_id ORDER BY _cursor_value DESC, _pulled_at DESC, _run_id DESC) = 1"""
    elif mode == "full_refresh":
        keys = f"""SELECT hash(filename) AS _file, file_row_number FROM {raw}
            WHERE _run_id = (SELECT max(_run_id) FROM {raw})
            QUALIFY row_number() OVER (PARTITION BY source_id ORDER BY _pulled_at DESC) = 1"""
    elif mode == "snapshot":
        keys = f"""SELECT _file, file_row_number, snapshot_date FROM (
                SELECT hash(filename) AS _file, file_row_number, source_id, _pulled_at, _run_id, {day} AS snapshot_date,
                       max(_run_id) OVER (PARTITION BY {day}) AS _day_run
                FROM {raw})
            WHERE _run_id = _day_run
            QUALIFY row_number() OVER (PARTITION BY snapshot_date, source_id ORDER BY _pulled_at DESC) = 1"""
        extra = ", k.snapshot_date"
    elif mode == "window":
        # Per (partition, day): exactly the rows of the latest run that read that day. A run
        # reads a day when it lands that day's `_marker` (so an empty re-read still wins); a row
        # a run landed for a day it did not mark never makes it the owner. Without that, one
        # stray row (Shopify's UTC hour labels, 30 Sep 2026) handed a whole day to a run that
        # had 6 of its 24 hours. A day no run ever marked falls back to its latest run.
        keys = f"""SELECT _file, file_row_number FROM (
                SELECT _file, file_row_number, source_id, _cursor_value, _pulled_at, _run_id, _marked,
                       COALESCE(
                           max(_run_id) FILTER (WHERE _marked) OVER (PARTITION BY _window, _cursor_value),
                           max(_run_id) OVER (PARTITION BY _window, _cursor_value)
                       ) AS _win_run
                FROM (SELECT hash(filename) AS _file, file_row_number, source_id, _cursor_value, _pulled_at, _run_id,
                             json_extract(payload, '$._marker') IS NOT NULL AS _marked,
                             json_extract_string(payload, '$._window') AS _window FROM {raw}))
            WHERE _run_id = _win_run AND NOT _marked
            QUALIFY row_number() OVER (PARTITION BY source_id, _cursor_value ORDER BY _pulled_at DESC) = 1"""
    else:
        raise ConnectorError(f"unknown mode {mode!r}")
    return f"""SELECT r.* EXCLUDE (filename, file_row_number), CAST(r.payload AS JSON) AS p{extra}
            FROM {raw} r JOIN ({keys}) k ON hash(r.filename) = k._file AND r.file_row_number = k.file_row_number"""


# -- orders stream ---------------------------------------------------------------------
def _attr(k: str, j: str = "p") -> str:
    return (f"(list_filter(CAST(json_extract({j}, '$.customAttributes[*]') AS JSON[]), "
            f"lambda a: json_extract_string(a, '$.key') = '{k}')[1] ->> '$.value')")


_HEAD_MONEY = ("subtotalPriceSet", "totalDiscountsSet", "totalTaxSet", "totalShippingPriceSet", "totalPriceSet",
               "totalRefundedSet", "totalRefundedShippingSet", "currentSubtotalPriceSet", "currentTotalTaxSet",
               "currentTotalDiscountsSet", "currentShippingPriceSet", "currentTotalPriceSet")
_HEAD_STR = ("processedAt", "updatedAt", "cancelReason", "closedAt", "displayFinancialStatus",
             "displayFulfillmentStatus", "sourceName", "customer.id",
             *(f"{k}.shopMoney.amount" for k in _HEAD_MONEY))
_HEAD_JSON = ("lineItems", "paymentGatewayNames", "tags", "discountCodes", "customAttributes")


def orders(tenant_id: str, tz: str) -> dict[str, str]:
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    # The order payloads are parsed once into a temp table (`_orders_latest`, created by
    # sync.rebuild_canonical; a leading "_" means staging, not written): re-reading the
    # JSON through a CTE in every table ran DuckDB out of memory at ~40k orders.
    # One json_extract_string over a list of paths: a call per field kept a parsed copy each
    # and ran this out of the 512 MB cap at ~12k orders (13-Nov-2026).
    staging = f"""
        WITH latest AS ({latest("orders", "incremental", tz)}),
        f AS (SELECT p, json_extract_string(p, ['$.legacyResourceId', '$.name', '$.createdAt', '$.cancelledAt',
                                                '$.test', '$.taxesIncluded', '$.currencyCode']) AS f FROM latest)
            SELECT p,
                f[1]                                                           AS order_id,
                f[2]                                                           AS order_name,
                CAST(f[3] AS TIMESTAMPTZ)                                      AS created_at,
                {local_date('CAST(f[3] AS TIMESTAMPTZ)', tz)}                  AS order_date,
                CAST(f[4] AS TIMESTAMPTZ)                                      AS cancelled_at,
                COALESCE(CAST(f[5] AS BOOLEAN), false)                         AS is_test,
                COALESCE(CAST(f[6] AS BOOLEAN), false)                         AS taxes_included,
                f[7]                                                           AS currency
            FROM f
    """
    base = f"""
        o AS (SELECT * FROM _orders_latest),
        -- unnest + generate_subscripts in one SELECT stay aligned; a LATERAL here makes
        -- DuckDB hash-join on the whole JSON payload and run out of memory.
        lines AS (
            SELECT o.* EXCLUDE (p), unnest(CAST(json_extract(o.p, '$.lineItems.nodes') AS JSON[])) AS l,
                   generate_subscripts(CAST(json_extract(o.p, '$.lineItems.nodes') AS JSON[]), 1) AS line_index
            FROM o
        ),
        line_calc AS (
            SELECT *,
                {money('l', 'originalTotalSet')}                                                AS original_total,
                {money_sum('l', 'discountAllocations', 'allocatedAmountSet')}                   AS discount,
                {money_sum('l', 'taxLines', 'priceSet')}                                        AS tax,
                COALESCE({bool_('l', 'isGiftCard')}, false)                                     AS is_gift_card
            FROM lines
        ),
        line_net AS (
            SELECT *,
                original_total - discount                                                       AS discounted_total,
                -- THE net sales definition (founder, 1-Oct-2026): line sales after every
                -- discount allocated to the line, excluding tax, before refunds. Gift-card
                -- lines count as sales like any other line (founder, 1-Oct); `is_gift_card`
                -- stays on the row so they can be tracked separately later.
                (original_total - discount - CASE WHEN taxes_included THEN tax ELSE 0 END)::DECIMAL(18,2) AS net_sales
            FROM line_calc
        ),
        refund_rows AS (
            SELECT o.* EXCLUDE (p), unnest(CAST(json_extract(o.p, '$.refunds') AS JSON[])) AS r FROM o
        ),
        refund_line_rows AS (
            SELECT refund_rows.*, unnest(CAST(json_extract(r, '$.refundLineItems.nodes') AS JSON[])) AS rl FROM refund_rows
        ),
        return_rows AS (
            SELECT o.* EXCLUDE (p), unnest(CAST(json_extract(o.p, '$.returns.nodes') AS JSON[])) AS rt FROM o
        ),
        ship_rows AS (
            SELECT o.* EXCLUDE (p), unnest(CAST(json_extract(o.p, '$.shippingLines.nodes') AS JSON[])) AS sl,
                   generate_subscripts(CAST(json_extract(o.p, '$.shippingLines.nodes') AS JSON[]), 1) AS ship_index
            FROM o
        )"""

    out: dict[str, str] = {"_orders_latest": staging}
    out["order_lines"] = f"""
        WITH {base}
        SELECT
            {t},
            order_id,
            {num_id(s('l', 'id'))}                                             AS line_id,
            line_index,
            order_date,
            created_at,
            cancelled_at,
            is_test,
            {s('l', 'sku')}                                                    AS sku,
            {num_id(s('l', 'product.id'))}                                     AS product_id,
            {num_id(s('l', 'variant.id'))}                                     AS variant_id,
            {s('l', 'title')}                                                  AS title,
            {s('l', 'name')}                                                   AS name,
            {s('l', 'vendor')}                                                 AS vendor,
            CAST({s('l', 'quantity')} AS INTEGER)                              AS quantity,
            CAST({s('l', 'currentQuantity')} AS INTEGER)                       AS current_quantity,
            is_gift_card,
            COALESCE({bool_('l', 'requiresShipping')}, true)                   AS requires_shipping,
            currency,
            taxes_included,
            original_total,
            discount,
            discounted_total,
            tax,
            net_sales
        FROM line_net
        ORDER BY order_date, order_id, line_index
    """

    # The header fields are read with ONE json_extract_string and ONE json_extract over a list of
    # paths, so each payload is parsed twice, not once per field. One call per field kept a parsed
    # copy per field until the table was written: ~1 GB at 4k orders, which froze prod's 2 GB
    # machine on 12-Nov-2026. `hs[i]` is the text at _HEAD_STR[i], `hj[i]` the JSON at _HEAD_JSON[i].
    hs = {k: f"h.hs[{i + 1}]" for i, k in enumerate(_HEAD_STR)}
    hj = {k: f"h.hj[{i + 1}]" for i, k in enumerate(_HEAD_JSON)}
    m = {k: f"CAST({hs[k + '.shopMoney.amount']} AS DECIMAL(18,2))" for k in _HEAD_MONEY}

    def attr(k: str) -> str:
        return (f"(list_filter(CAST({hj['customAttributes']} AS JSON[]), "
                f"lambda a: json_extract_string(a, '$.key') = '{k}')[1] ->> '$.value')")

    str_paths = ", ".join(f"'$.{p}'" for p in _HEAD_STR)
    json_paths = ", ".join(f"'$.{p}'" for p in _HEAD_JSON)
    out["orders"] = f"""
        WITH {base},
        h AS (SELECT o.* EXCLUDE (p), json_extract_string(o.p, [{str_paths}]) AS hs,
                     json_extract(o.p, [{json_paths}]) AS hj FROM o),
        head AS (SELECT
            h.order_id,
            h.order_name,
            {hj['lineItems']} IS NOT NULL                                      AS has_line_detail,
            h.created_at,
            h.order_date,
            CAST({hs['processedAt']} AS TIMESTAMPTZ)                           AS processed_at,
            CAST({hs['updatedAt']} AS TIMESTAMPTZ)                             AS updated_at,
            h.cancelled_at,
            lower({hs['cancelReason']})                                        AS cancel_reason,
            CAST({hs['closedAt']} AS TIMESTAMPTZ)                              AS closed_at,
            h.is_test,
            lower({hs['displayFinancialStatus']})                              AS financial_status,
            lower({hs['displayFulfillmentStatus']})                            AS fulfillment_status,
            h.currency,
            h.taxes_included,
            {hs['sourceName']}                                                 AS source_name,
            CASE WHEN list_bool_or(list_transform(
                     CAST({hj['paymentGatewayNames']} AS VARCHAR[]),
                     lambda g: lower(g) LIKE '%cash on delivery%' OR lower(g) = 'cod'))
                 THEN 'cod' ELSE 'prepaid' END                                 AS payment_method,
            CAST({hj['paymentGatewayNames']} AS VARCHAR[])                     AS payment_gateways,
            CAST({hj['tags']} AS VARCHAR[])                                    AS tags,
            CAST({hj['discountCodes']} AS VARCHAR[])                           AS discount_codes,
            {num_id(hs['customer.id'])}                                        AS customer_id,
            {m['subtotalPriceSet']} + {m['totalDiscountsSet']}                 AS gross,
            {m['totalDiscountsSet']}                                           AS discounts,
            {m['subtotalPriceSet']}                                            AS subtotal,
            {m['totalTaxSet']}                                                 AS tax,
            {m['totalShippingPriceSet']}                                       AS shipping,
            {m['totalPriceSet']}                                               AS total,
            {m['totalRefundedSet']}                                            AS refunded,
            {m['totalRefundedShippingSet']}                                    AS refunded_shipping,
            {m['currentSubtotalPriceSet']}                                     AS current_subtotal,
            {m['currentTotalTaxSet']}                                          AS current_tax,
            {m['currentTotalDiscountsSet']}                                    AS current_discounts,
            {m['currentShippingPriceSet']}                                     AS current_shipping,
            {m['currentTotalPriceSet']}                                        AS current_total,
            {attr('utm_source')}                                               AS utm_source,
            {attr('utm_medium')}                                               AS utm_medium,
            {attr('utm_campaign')}                                             AS utm_campaign,
            {attr('utm_content')}                                              AS utm_content,
            {attr('utm_term')}                                                 AS utm_term
            FROM h)
        SELECT {t}, head.*, a.net_sales, a.line_tax, a.line_count, a.units
        -- Read back from the order_lines table just written (sync.rebuild_canonical
        -- exposes it as canonical_order_lines): the per-line net sales arithmetic stays
        -- in one place, and joining the JSON-bearing CTE here exhausts DuckDB's memory.
        FROM head LEFT JOIN (
            SELECT order_id, sum(net_sales)::DECIMAL(18,2) AS net_sales, sum(tax)::DECIMAL(18,2) AS line_tax,
                   count(*) AS line_count, sum(quantity)::INTEGER AS units
            FROM canonical_order_lines GROUP BY order_id
        ) a USING (order_id)
        ORDER BY head.order_date, head.order_id
    """

    out["order_discounts"] = f"""
        WITH {base},
        allocs AS (
            SELECT order_id, order_date, 'line' AS target, unnest(CAST(json_extract(l, '$.discountAllocations') AS JSON[])) AS d FROM lines
            UNION ALL
            SELECT order_id, order_date, 'shipping' AS target, unnest(CAST(json_extract(sl, '$.discountAllocations') AS JSON[])) AS d FROM ship_rows
        )
        SELECT
            {t},
            order_id,
            order_date,
            CAST({s('d', 'discountApplication.index')} AS INTEGER)             AS discount_index,
            CASE {s('d', 'discountApplication.__typename')}
                WHEN 'DiscountCodeApplication' THEN 'code'
                WHEN 'AutomaticDiscountApplication' THEN 'automatic'
                WHEN 'ManualDiscountApplication' THEN 'manual'
                WHEN 'ScriptDiscountApplication' THEN 'script'
                ELSE lower({s('d', 'discountApplication.__typename')}) END    AS discount_type,
            any_value({s('d', 'discountApplication.code')})                    AS code,
            any_value({s('d', 'discountApplication.title')})                   AS title,
            lower(any_value({s('d', 'discountApplication.allocationMethod')})) AS allocation_method,
            lower(any_value({s('d', 'discountApplication.targetType')}))       AS target_type,
            lower(any_value({s('d', 'discountApplication.targetSelection')}))  AS target_selection,
            CASE any_value({s('d', 'discountApplication.value.__typename')})
                WHEN 'PricingPercentageValue' THEN 'percentage' ELSE 'fixed_amount' END AS value_type,
            any_value(COALESCE(CAST({s('d', 'discountApplication.value.percentage')} AS DECIMAL(18,4)),
                               CAST({s('d', 'discountApplication.value.amount')} AS DECIMAL(18,4)))) AS value,
            sum({money('d', 'allocatedAmountSet')})::DECIMAL(18,2)             AS allocated_amount,
            sum(CASE WHEN target = 'line' THEN {money('d', 'allocatedAmountSet')} ELSE 0 END)::DECIMAL(18,2) AS allocated_to_lines,
            sum(CASE WHEN target = 'shipping' THEN {money('d', 'allocatedAmountSet')} ELSE 0 END)::DECIMAL(18,2) AS allocated_to_shipping
        FROM allocs
        GROUP BY order_id, order_date, discount_index, discount_type
        ORDER BY order_date, order_id, discount_index
    """

    out["shipping_lines"] = f"""
        WITH {base}
        SELECT
            {t},
            order_id,
            ship_index                                                         AS shipping_index,
            {num_id(s('sl', 'id'))}                                            AS shipping_line_id,
            order_date,
            cancelled_at,
            is_test,
            {s('sl', 'title')}                                                 AS title,
            {s('sl', 'code')}                                                  AS code,
            {s('sl', 'source')}                                                AS shipping_source,
            {s('sl', 'carrierIdentifier')}                                     AS carrier_identifier,
            COALESCE({bool_('sl', 'isRemoved')}, false)                        AS is_removed,
            currency,
            taxes_included,
            {money('sl', 'originalPriceSet')}                                  AS original_price,
            {money_sum('sl', 'discountAllocations', 'allocatedAmountSet')}     AS discount,
            {money('sl', 'discountedPriceSet')}                                AS discounted_price,
            {money_sum('sl', 'taxLines', 'priceSet')}                          AS tax
        FROM ship_rows
        ORDER BY order_date, order_id, shipping_index
    """

    out["refunds"] = f"""
        WITH {base}
        SELECT
            {t},
            {num_id(s('r', 'id'))}                                             AS refund_id,
            order_id,
            order_name,
            order_date,
            cancelled_at                                                       AS order_cancelled_at,
            is_test,
            {ts('r', 'createdAt')}                                             AS created_at,
            COALESCE({ts('r', 'processedAt')}, {ts('r', 'createdAt')})         AS processed_at,
            {local_date(f"COALESCE({ts('r', 'processedAt')}, {ts('r', 'createdAt')})", tz)} AS refund_date,
            currency,
            {money('r', 'totalRefundedSet')}                                   AS amount,
            {money_sum('r', 'refundLineItems.nodes', 'subtotalSet')}           AS lines_subtotal,
            {money_sum('r', 'refundLineItems.nodes', 'totalTaxSet')}           AS lines_tax,
            json_array_length(json_extract(r, '$.refundLineItems.nodes'))      AS line_count,
            json_extract(r, '$.refundLineItems') IS NOT NULL                   AS has_line_detail,
            {s('r', 'note')}                                                   AS note
        FROM refund_rows
        ORDER BY refund_date, refund_id
    """

    out["refund_lines"] = f"""
        WITH {base}
        SELECT
            {t},
            {num_id(s('rl', 'id'))}                                            AS refund_line_id,
            {num_id(s('r', 'id'))}                                             AS refund_id,
            order_id,
            {num_id(s('rl', 'lineItem.id'))}                                   AS line_id,
            order_date,
            {local_date(f"COALESCE({ts('r', 'processedAt')}, {ts('r', 'createdAt')})", tz)} AS refund_date,
            is_test,
            CAST({s('rl', 'quantity')} AS INTEGER)                             AS quantity,
            lower({s('rl', 'restockType')})                                    AS restock_type,
            currency,
            taxes_included,
            {money('rl', 'priceSet')}                                          AS price,
            {money('rl', 'subtotalSet')}                                       AS subtotal,
            {money('rl', 'totalTaxSet')}                                       AS tax,
            ({money('rl', 'subtotalSet')} - CASE WHEN taxes_included THEN {money('rl', 'totalTaxSet')} ELSE 0 END)::DECIMAL(18,2) AS net_sales_refunded
        FROM refund_line_rows
        ORDER BY refund_date, refund_id, refund_line_id
    """

    out["returns"] = f"""
        WITH {base}
        SELECT
            {t},
            {num_id(s('rt', 'id'))}                                            AS return_id,
            order_id,
            order_date,
            is_test,
            {s('rt', 'name')}                                                  AS name,
            lower({s('rt', 'status')})                                         AS status,
            {ts('rt', 'createdAt')}                                            AS created_at,
            {local_date(ts('rt', 'createdAt'), tz)}                            AS return_date,
            {ts('rt', 'closedAt')}                                             AS closed_at,
            CAST({s('rt', 'totalQuantity')} AS INTEGER)                        AS total_quantity
        FROM return_rows
        ORDER BY return_date, return_id
    """

    out["return_lines"] = f"""
        WITH {base},
        rl AS (SELECT return_rows.*, unnest(CAST(json_extract(rt, '$.returnLineItems.nodes') AS JSON[])) AS x FROM return_rows)
        SELECT
            {t},
            {num_id(s('x', 'id'))}                                             AS return_line_id,
            {num_id(s('rt', 'id'))}                                            AS return_id,
            order_id,
            {num_id(s('x', 'fulfillmentLineItem.lineItem.id'))}                AS line_id,
            {local_date(ts('rt', 'createdAt'), tz)}                            AS return_date,
            is_test,
            CAST({s('x', 'quantity')} AS INTEGER)                              AS quantity,
            {s('x', 'returnReasonDefinition.handle')}                          AS reason,
            {s('x', 'returnReasonDefinition.name')}                            AS reason_name,
            NULLIF({s('x', 'returnReasonNote')}, '')                           AS reason_note
        FROM rl
        ORDER BY return_date, return_id, return_line_id
    """
    return out


# -- products stream -------------------------------------------------------------------
_VARIANT_STR = ("legacyResourceId", "sku", "title", "price", "compareAtPrice", "inventoryPolicy", "barcode",
                "taxable", "position", "inventoryItem.id", "inventoryItem.tracked", "inventoryItem.requiresShipping",
                "inventoryItem.unitCost.amount", "createdAt", "updatedAt", "image.url")


def vf(k: str) -> str:
    """One variant field, from the list read in the `vh` CTE of `variants`."""
    return f"vh.f[{_VARIANT_STR.index(k) + 1}]"


def products(tenant_id: str, tz: str) -> dict[str, str]:
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    base = f"latest AS ({latest('products', 'full_refresh', tz)})"
    prod_cols = f"""
            {s('p', 'legacyResourceId')}                                       AS product_id,
            {s('p', 'title')}                                                  AS product_title,
            {s('p', 'handle')}                                                 AS handle,
            NULLIF({s('p', 'productType')}, '')                                AS product_type,
            NULLIF({s('p', 'vendor')}, '')                                     AS vendor,
            CAST(json_extract(p, '$.tags') AS VARCHAR[])                       AS tags,
            lower({s('p', 'status')})                                          AS status"""
    return {
        "products": f"""
            WITH {base}
            SELECT {t}, {prod_cols},
                {ts('p', 'createdAt')}                                         AS created_at,
                {ts('p', 'updatedAt')}                                         AS updated_at,
                {ts('p', 'publishedAt')}                                       AS published_at,
                json_array_length(json_extract(p, '$.variants.nodes'))         AS variant_count,
                -- the featured media's preview image; NULL when the product has no media
                NULLIF({s('p', 'featuredMedia.preview.image.url')}, '')        AS image_url,
                _pulled_at                                                     AS pulled_at
            FROM latest ORDER BY product_id
        """,
        # The product's columns are read ONCE per product (pv), and each variant's fields with ONE
        # json_extract_string over a list of paths. Reading them per field, per variant row, kept a
        # parsed copy of the whole product per call and took over 512 MB on prod (13-Nov-2026).
        "variants": f"""
            WITH {base},
            pv AS (SELECT _pulled_at, {prod_cols.replace("AS status", "AS product_status")},
                          CAST(json_extract(p, '$.variants.nodes') AS JSON[]) AS vs FROM latest),
            v AS (SELECT pv.* EXCLUDE (vs), unnest(pv.vs) AS v FROM pv),
            vh AS (SELECT v.* EXCLUDE (v), json_extract_string(v.v, [{", ".join(f"'$.{k}'" for k in _VARIANT_STR)}]) AS f FROM v)
            SELECT {t},
                {vf('legacyResourceId')}                                       AS variant_id,
                product_id, product_title, handle, product_type, vendor, tags, product_status,
                NULLIF({vf('sku')}, '')                                        AS sku,
                {vf('title')}                                                  AS variant_title,
                CAST({vf('price')} AS DECIMAL(18,2))                           AS price,
                CAST({vf('compareAtPrice')} AS DECIMAL(18,2))                  AS compare_at_price,
                lower({vf('inventoryPolicy')})                                 AS inventory_policy,
                NULLIF({vf('barcode')}, '')                                    AS barcode,
                CAST({vf('taxable')} AS BOOLEAN)                               AS taxable,
                CAST({vf('position')} AS INTEGER)                              AS position,
                {num_id(vf('inventoryItem.id'))}                               AS inventory_item_id,
                CAST({vf('inventoryItem.tracked')} AS BOOLEAN)                 AS tracked,
                CAST({vf('inventoryItem.requiresShipping')} AS BOOLEAN)        AS requires_shipping,
                -- NULL (never 0) when the merchant has not entered a cost: a 0 would read as 100% margin.
                CAST({vf('inventoryItem.unitCost.amount')} AS DECIMAL(18,2))   AS unit_cost,
                CAST({vf('createdAt')} AS TIMESTAMPTZ)                         AS created_at,
                CAST({vf('updatedAt')} AS TIMESTAMPTZ)                         AS updated_at,
                -- the variant's OWN image; NULL when none (the product's is products.image_url)
                NULLIF({vf('image.url')}, '')                                  AS image_url,
                _pulled_at                                                     AS pulled_at
            FROM vh ORDER BY product_id, position, variant_id
        """,
    }


def locations(tenant_id: str, tz: str) -> dict[str, str]:
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    return {"locations": f"""
        WITH latest AS ({latest('locations', 'full_refresh', tz)})
        SELECT {t},
            {s('p', 'legacyResourceId')}                                       AS location_id,
            {s('p', 'name')}                                                   AS name,
            {bool_('p', 'isActive')}                                           AS is_active,
            {bool_('p', 'fulfillsOnlineOrders')}                               AS fulfills_online_orders,
            {bool_('p', 'hasActiveInventory')}                                 AS has_active_inventory,
            {s('p', 'address.city')}                                           AS city,
            {s('p', 'address.province')}                                       AS province,
            {s('p', 'address.provinceCode')}                                   AS province_code,
            {s('p', 'address.countryCode')}                                    AS country_code,
            {s('p', 'address.zip')}                                            AS zip,
            {ts('p', 'createdAt')}                                             AS created_at,
            {ts('p', 'deactivatedAt')}                                         AS deactivated_at
        FROM latest ORDER BY location_id
    """}


def inventory_levels(tenant_id: str, tz: str) -> dict[str, str]:
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"

    def q(name: str) -> str:
        """The quantity named `name` (the first, as before); NULL when the level has none."""
        return f"CAST(lq.qty[list_position(lq.qname, '{name}')] AS INTEGER)"

    # Item fields are read ONCE per item (it), and each level's quantities with two list reads,
    # not four filters over a re-parsed list. Every level row used to carry its item's whole
    # JSON, and reads per field kept a parsed copy each: at PilotStore's size (4.3k items, one
    # snapshot a day) the table hit the 512 MB cap after ~2 months of snapshots (13-Nov-2026).
    return {"inventory_level_snapshot": f"""
        WITH latest AS ({latest('inventory_levels', 'snapshot', tz)}),
        it AS (SELECT snapshot_date, _pulled_at, h[1] AS inventory_item_id, h[2] AS sku, CAST(h[3] AS BOOLEAN) AS tracked, lvs
               FROM (SELECT snapshot_date, _pulled_at,
                            json_extract_string(p, ['$.legacyResourceId', '$.sku', '$.tracked']) AS h,
                            CAST(json_extract(p, '$.inventoryLevels.nodes') AS JSON[]) AS lvs FROM latest)),
        lv AS (SELECT it.* EXCLUDE (lvs), unnest(it.lvs) AS lv FROM it),
        lq AS (SELECT lv.* EXCLUDE (lv), json_extract_string(lv.lv, '$.location.id') AS location_gid,
                      CAST(json_extract_string(lv.lv, '$.quantities[*].name') AS VARCHAR[]) AS qname,
                      CAST(json_extract_string(lv.lv, '$.quantities[*].quantity') AS VARCHAR[]) AS qty FROM lv)
        SELECT {t},
            snapshot_date,
            CAST(_pulled_at AS TIMESTAMPTZ)                                    AS snapshot_at,
            inventory_item_id,
            NULLIF(sku, '')                                                    AS sku,
            tracked,
            {num_id('location_gid')}                                           AS location_id,
            {q('available')}                                                   AS available,
            {q('on_hand')}                                                     AS on_hand,
            {q('committed')}                                                   AS committed,
            {q('incoming')}                                                    AS incoming
        FROM lq ORDER BY snapshot_date, inventory_item_id, location_id
    """}


def shipping_config(tenant_id: str, tz: str) -> dict[str, str]:
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"

    def cond(field: str, op: str) -> str:
        return (f"CAST((list_filter(CAST(json_extract(m, '$.methodConditions') AS JSON[]), "
                f"lambda c: json_extract_string(c, '$.field') = '{field}' AND json_extract_string(c, '$.operator') = '{op}')"
                f"[1]) AS JSON)")

    def cond_value(field: str, op: str) -> str:
        c = cond(field, op)
        return (f"CAST(COALESCE(json_extract_string({c}, '$.conditionCriteria.amount'), "
                f"json_extract_string({c}, '$.conditionCriteria.value')) AS DECIMAL(18,3))")

    return {"shipping_rules": f"""
        WITH latest AS ({latest('shipping_config', 'snapshot', tz)}),
        profiles AS (SELECT * FROM latest WHERE json_extract(p, '$.profileLocationGroups') IS NOT NULL),
        groups AS (SELECT profiles.*, unnest(CAST(json_extract(p, '$.profileLocationGroups') AS JSON[])) AS g FROM profiles),
        zones AS (SELECT groups.*, unnest(CAST(json_extract(g, '$.locationGroupZones.nodes') AS JSON[])) AS z FROM groups),
        methods AS (SELECT zones.*, unnest(CAST(json_extract(z, '$.methodDefinitions.nodes') AS JSON[])) AS m FROM zones),
        discounts AS (SELECT * FROM latest WHERE json_extract(p, '$.discount') IS NOT NULL
                      AND json_extract_string(p, '$.discount.__typename') IN ('DiscountAutomaticFreeShipping', 'DiscountCodeFreeShipping'))
        SELECT {t},
            snapshot_date,
            'delivery_method'                                                  AS rule_kind,
            {num_id(s('m', 'id'))}                                             AS rule_id,
            {num_id(s('p', 'id'))}                                             AS profile_id,
            {s('p', 'name')}                                                   AS profile_name,
            {bool_('p', 'default')}                                            AS is_default_profile,
            {s('z', 'zone.name')}                                              AS zone_name,
            {s('m', 'name')}                                                   AS name,
            {bool_('m', 'active')}                                             AS active,
            NULL::VARCHAR                                                      AS status,
            {amount('m', 'rateProvider.price')}                                AS rate,
            {s('m', 'rateProvider.price.currencyCode')}                        AS currency,
            {cond_value('TOTAL_PRICE', 'GREATER_THAN_OR_EQUAL_TO')}::DECIMAL(18,2) AS min_subtotal,
            {cond_value('TOTAL_PRICE', 'LESS_THAN_OR_EQUAL_TO')}::DECIMAL(18,2)    AS max_subtotal,
            {cond_value('TOTAL_WEIGHT', 'GREATER_THAN_OR_EQUAL_TO')}           AS min_weight,
            {cond_value('TOTAL_WEIGHT', 'LESS_THAN_OR_EQUAL_TO')}              AS max_weight,
            NULL::INTEGER                                                      AS min_quantity,
            NULL::DECIMAL(18,2)                                                AS max_shipping_price,
            NULL::TIMESTAMPTZ                                                  AS starts_at,
            NULL::TIMESTAMPTZ                                                  AS ends_at
        FROM methods
        UNION ALL
        SELECT {t},
            snapshot_date,
            CASE {s('p', 'discount.__typename')} WHEN 'DiscountAutomaticFreeShipping'
                 THEN 'free_shipping_automatic' ELSE 'free_shipping_code' END  AS rule_kind,
            {num_id(s('p', 'id'))}                                             AS rule_id,
            NULL, NULL, NULL, NULL,
            {s('p', 'discount.title')}                                         AS name,
            lower({s('p', 'discount.status')}) = 'active'                      AS active,
            lower({s('p', 'discount.status')})                                 AS status,
            0::DECIMAL(18,2)                                                   AS rate,
            {s('p', 'discount.minimumRequirement.greaterThanOrEqualToSubtotal.currencyCode')} AS currency,
            {amount('p', 'discount.minimumRequirement.greaterThanOrEqualToSubtotal')} AS min_subtotal,
            NULL, NULL, NULL,
            CAST({s('p', 'discount.minimumRequirement.greaterThanOrEqualToQuantity')} AS INTEGER) AS min_quantity,
            {amount('p', 'discount.maximumShippingPrice')}                     AS max_shipping_price,
            {ts('p', 'discount.startsAt')}                                     AS starts_at,
            {ts('p', 'discount.endsAt')}                                       AS ends_at
        FROM discounts
        ORDER BY snapshot_date, rule_kind, rule_id
    """}


def customers(tenant_id: str, tz: str) -> dict[str, str]:
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    return {"customers": f"""
        WITH latest AS ({latest('customers', 'incremental', tz)})
        SELECT {t},
            {s('p', 'legacyResourceId')}                                       AS customer_id,
            {ts('p', 'createdAt')}                                             AS created_at,
            {local_date(ts('p', 'createdAt'), tz)}                             AS created_date,
            {ts('p', 'updatedAt')}                                             AS updated_at,
            CAST({s('p', 'numberOfOrders')} AS BIGINT)                         AS number_of_orders
        FROM latest ORDER BY customer_id
    """}


# -- discounts stream ----------------------------------------------------------------------
def discounts(tenant_id: str, tz: str) -> dict[str, str]:
    """One row per discount (code or automatic), and its first few codes. `created_date` is
    the shop-local day the discount was made: discounts created per day count from here."""
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    d = "json_extract(p, '$.discount')"
    kind = f"{s('p', 'discount.__typename')}"
    return {
        "discounts": f"""
        WITH latest AS ({latest('discounts', 'incremental', tz)})
        SELECT {t},
            {num_id(s('p', 'id'))}                                             AS discount_id,
            CASE WHEN {kind} LIKE 'DiscountCode%' THEN 'code'
                 WHEN {kind} LIKE 'DiscountAutomatic%' THEN 'automatic' END   AS method,
            CASE regexp_replace({kind}, '^Discount(Code|Automatic)', '')
                 WHEN 'Basic' THEN 'basic' WHEN 'Bxgy' THEN 'buy_x_get_y'
                 WHEN 'FreeShipping' THEN 'free_shipping' WHEN 'App' THEN 'app' END AS discount_type,
            CASE {s('p', 'discount.customerGets.value.__typename')}
                 WHEN 'DiscountPercentage' THEN 'percentage'
                 WHEN 'DiscountAmount' THEN 'fixed_amount' END                AS value_type,
            CAST({s('p', 'discount.customerGets.value.percentage')} AS DOUBLE) AS value_percentage,
            {amount('p', 'discount.customerGets.value.amount')}                AS value_amount,
            {s('p', 'discount.title')}                                         AS title,
            {s('p', 'discount.summary')}                                       AS summary,
            lower({s('p', 'discount.status')})                                 AS status,
            array_to_string(CAST(json_extract_string({d}, '$.discountClasses[*]') AS VARCHAR[]), ',') AS discount_classes,
            {ts('p', 'discount.createdAt')}                                    AS created_at,
            {local_date(ts('p', 'discount.createdAt'), tz)}                    AS created_date,
            {ts('p', 'discount.updatedAt')}                                    AS updated_at,
            {ts('p', 'discount.startsAt')}                                     AS starts_at,
            {ts('p', 'discount.endsAt')}                                       AS ends_at,
            CAST({s('p', 'discount.asyncUsageCount')} AS BIGINT)               AS usage_count,
            CAST({s('p', 'discount.usageLimit')} AS BIGINT)                    AS usage_limit,
            {bool_('p', 'discount.appliesOncePerCustomer')}                    AS applies_once_per_customer,
            CAST({s('p', 'discount.codesCount.count')} AS BIGINT)              AS codes_count,
            lower({s('p', 'discount.codesCount.precision')})                   AS codes_count_precision
        FROM latest ORDER BY discount_id
    """,
        "discount_codes": f"""
        WITH latest AS ({latest('discounts', 'incremental', tz)}),
        c AS (SELECT p, unnest(CAST(json_extract(p, '$.discount.codes.nodes') AS JSON[])) AS c FROM latest)
        SELECT {t},
            {num_id(s('p', 'id'))}                                             AS discount_id,
            {s('c', 'code')}                                                   AS code,
            CAST({s('c', 'asyncUsageCount')} AS BIGINT)                        AS usage_count,
            {ts('p', 'discount.createdAt')}                                    AS created_at,
            {local_date(ts('p', 'discount.createdAt'), tz)}                    AS created_date
        FROM c ORDER BY discount_id, code
    """}


# -- shop policies stream ----------------------------------------------------------------------
def shop_policies(tenant_id: str, tz: str) -> dict[str, str]:
    """Per daily snapshot: the store's policy texts and its structured return rules (one row
    per return-policy profile; `return_window_days` -1 = unlimited, NULL rules = rules off)."""
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    return {
        "shop_policies": f"""
        WITH latest AS ({latest('shop_policies', 'snapshot', tz)})
        SELECT {t},
            snapshot_date,
            {num_id(s('p', 'id'))}                                             AS policy_id,
            {s('p', 'type')}                                                   AS policy_type,
            {s('p', 'title')}                                                  AS title,
            {s('p', 'body')}                                                   AS body,
            {s('p', 'url')}                                                    AS url,
            {ts('p', 'updatedAt')}                                             AS updated_at
        FROM latest WHERE json_extract(p, '$.type') IS NOT NULL               -- a ShopPolicy
        ORDER BY snapshot_date, policy_type, policy_id
    """,
        "return_rules": f"""
        WITH latest AS ({latest('shop_policies', 'snapshot', tz)})
        SELECT {t},
            snapshot_date,
            {num_id(s('p', 'id'))}                                             AS profile_id,
            {s('p', 'name')}                                                   AS profile_name,
            {bool_('p', 'default')}                                            AS is_default,
            json_extract(p, '$.returnRules') IS NOT NULL
                AND json_type(json_extract(p, '$.returnRules')) <> 'NULL'      AS rules_on,
            {bool_('p', 'returnRules.canAcceptReturns')}                       AS can_accept_returns,
            CAST({s('p', 'returnRules.returnWindowDays')} AS INTEGER)          AS return_window_days,
            {s('p', 'returnRules.returnWindowStartingFrom')}                   AS return_window_starting_from
        FROM latest WHERE json_extract(p, '$.default') IS NOT NULL            -- a ReturnPolicyProfile
        ORDER BY snapshot_date, profile_id
    """}


# -- sessions stream (ShopifyQL) ----------------------------------------------------------
def _funnel(j: str = "p") -> str:
    return f"""
            CAST(json_extract({j}, '$.sessions') AS BIGINT)                          AS sessions,
            CAST(json_extract({j}, '$.sessions_with_cart_additions') AS BIGINT)      AS sessions_with_cart_additions,
            CAST(json_extract({j}, '$.sessions_that_reached_checkout') AS BIGINT)    AS sessions_that_reached_checkout,
            CAST(json_extract({j}, '$.sessions_that_completed_checkout') AS BIGINT)  AS sessions_that_completed_checkout"""


def sessions(tenant_id: str, tz: str) -> dict[str, str]:
    """Human sessions only (every query filtered on human_or_bot_session = 'human'), except
    `all_sessions` / `bot_sessions` on sessions_daily. Days are the shop's local days."""
    t = f"'{tenant_id}' AS tenant_id, 'shopify' AS source"
    w = latest("sessions", "window", tz)

    def part(name: str) -> str:
        return f"(SELECT * FROM latest WHERE json_extract_string(p, '$._window') = '{name}')"

    def dim(d: str, alias: str | None = None) -> str:
        return f"NULLIF({s('p', d)}, '') AS {alias or d}"

    return {
        "sessions_daily": f"""
        WITH latest AS ({w}),
        human AS {part('daily')}, allv AS {part('daily_all')}
        SELECT {t},
            CAST(COALESCE(human._cursor_value, allv._cursor_value) AS DATE)            AS day,
            {_funnel('human.p')},
            CAST(json_extract(human.p, '$.pageviews') AS BIGINT)                       AS pageviews,
            CAST(json_extract(human.p, '$.bounce_rate') AS DOUBLE)                     AS bounce_rate,
            CAST(json_extract(human.p, '$.online_store_visitors') AS BIGINT)           AS online_store_visitors,
            CAST(json_extract(allv.p, '$.sessions') AS BIGINT)                         AS all_sessions,
            CAST(json_extract(allv.p, '$.sessions') AS BIGINT)
              - CAST(json_extract(human.p, '$.sessions') AS BIGINT)                    AS bot_sessions
        FROM human FULL OUTER JOIN allv ON human._cursor_value = allv._cursor_value
        ORDER BY day
        """,
        "sessions_hourly": f"""
        WITH latest AS ({w}), h AS {part('hours')}           -- not 'hourly': UTC hours (shopifyql.py)
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS day,
            CAST(json_extract(p, '$.hour') AS INTEGER)                                 AS hour,
            CAST(_cursor_value AS DATE) + to_hours(CAST(json_extract(p, '$.hour') AS INTEGER)) AS hour_start_local,
            {_funnel()}
        FROM h ORDER BY day, hour
        """,
        "sessions_landing_daily": f"""
        WITH latest AS ({w}), l AS {part('landing')}
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS day,
            {dim('landing_page_type')}, {dim('landing_page_path')},
            {dim('utm_source')}, {dim('utm_medium')}, {dim('utm_campaign')}, {dim('utm_content')}, {dim('utm_term')},
            {_funnel()}
        FROM l ORDER BY ALL
        """,
        "sessions_channel_daily": f"""
        WITH latest AS ({w}), c AS {part('channel')}
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS day,
            {dim('referrer_source')}, {dim('referrer_domain')}, {dim('utm_source')}, {dim('utm_medium')},
            {dim('session_device_type', 'device_type')},
            {_funnel()}
        FROM c ORDER BY ALL
        """,
        # one row per day x combination of the steps a session took (human sessions)
        "sessions_flags_daily": f"""
        WITH latest AS ({w}), f AS {part('flags')}
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS day,
            CAST(json_extract(p, '$.session_viewed_product') AS BOOLEAN)               AS viewed_product,
            CAST(json_extract(p, '$.session_viewed_collection') AS BOOLEAN)           AS viewed_collection,
            CAST(json_extract(p, '$.session_searched') AS BOOLEAN)                     AS searched,
            CAST(json_extract(p, '$.session_added_product_to_cart') AS BOOLEAN)        AS added_to_cart,
            CAST(json_extract(p, '$.session_started_checkout') AS BOOLEAN)             AS started_checkout,
            CAST(json_extract(p, '$.session_completed_checkout') AS BOOLEAN)           AS completed_checkout,
            CAST(json_extract(p, '$.sessions') AS BIGINT)                              AS sessions
        FROM f ORDER BY ALL
        """,
        # search_conversions has no bot filter: these include bot sessions
        "search_funnel_daily": f"""
        WITH latest AS ({w}), x AS {part('search')}
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS day,
            CAST(json_extract(p, '$.sessions_with_searches') AS BIGINT)                AS sessions_with_searches,
            CAST(json_extract(p, '$.search_sessions_with_clicks') AS BIGINT)           AS search_sessions_with_clicks,
            CAST(json_extract(p, '$.search_sessions_with_cart_additions') AS BIGINT)   AS search_sessions_with_cart_additions,
            CAST(json_extract(p, '$.search_sessions_that_completed_checkout') AS BIGINT) AS search_sessions_that_completed_checkout
        FROM x ORDER BY day
        """,
        "web_vitals_daily": f"""
        WITH latest AS ({w}), v AS {part('vitals')}
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS day,
            {dim('device_type')},
            CAST(json_extract(p, '$.page_loads') AS BIGINT)                            AS page_loads,
            CAST(json_extract(p, '$.lcp_p50_ms') AS DOUBLE)                            AS lcp_p50_ms,
            CAST(json_extract(p, '$.lcp_p75_ms') AS DOUBLE)                            AS lcp_p75_ms,
            CAST(json_extract(p, '$.lcp_p90_ms') AS DOUBLE)                            AS lcp_p90_ms,
            CAST(json_extract(p, '$.inp_p50_ms') AS DOUBLE)                            AS inp_p50_ms,
            CAST(json_extract(p, '$.inp_p75_ms') AS DOUBLE)                            AS inp_p75_ms,
            CAST(json_extract(p, '$.inp_p90_ms') AS DOUBLE)                            AS inp_p90_ms
        FROM v ORDER BY ALL
        """,
        # distinct human visitors over the trailing window_days ending window_end
        "visitors_windows": f"""
        WITH latest AS ({w}), v AS {part('visitors')}
        SELECT {t},
            CAST(_cursor_value AS DATE)                                                AS window_end,
            CAST(json_extract(p, '$.window_days') AS INTEGER)                          AS window_days,
            CAST(json_extract(p, '$.online_store_visitors') AS BIGINT)                 AS online_store_visitors
        FROM v ORDER BY ALL
        """,
    }


NORMALISERS = {
    "orders": orders,
    "products": products,
    "locations": locations,
    "inventory_levels": inventory_levels,
    "shipping_config": shipping_config,
    "customers": customers,
    "sessions": sessions,
    "discounts": discounts,
    "shop_policies": shop_policies,
}
