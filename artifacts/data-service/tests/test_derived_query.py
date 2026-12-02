"""Derived queries (derived_query.py) — the custom-formula / free-join executor.

Pure compiler + execution over a tiny in-memory DuckDB catalog, so the
numbers are hand-checkable; one /data/metric round trip over the legacy
universe proves the route wiring.

    python -m pytest tests/test_derived_query.py -q
"""
import duckdb
import pytest

import derived_query as dq

# 3 customers, 6 orders, 9 lines. Latest day 2026-09-30.
LINES = [
    # order, customer, date,        sku,  units, net,   discount
    ("o1", "c1", "2026-09-01", "s_puz", 1, 400.0, 0.0),
    ("o1", "c1", "2026-09-01", "s_bot", 2, 300.0, 50.0),
    ("o2", "c1", "2026-09-11", "s_diy", 1, 600.0, 0.0),
    ("o3", "c2", "2026-09-05", "s_puz", 1, 450.0, 0.0),
    ("o4", "c2", "2026-09-25", "s_bot", 1, 150.0, 0.0),
    ("o5", "c3", "2026-09-06", "s_bot", 1, 200.0, 20.0),
    ("o5", "c3", "2026-09-06", "s_key", 1, 250.0, 0.0),
    ("o6", "c3", "2026-09-30", "s_diy", 3, 900.0, 0.0),
    ("o6", "c3", "2026-09-30", "s_key", 1, 100.0, 0.0),
]
SKUS = [("s_puz", "Jigsaw Puzzle"), ("s_bot", "Bottle"), ("s_diy", "DIY kit"), ("s_key", "Key holder")]


@pytest.fixture()
def cat():
    con = duckdb.connect()
    con.execute("CREATE TABLE fact_order_line (order_id VARCHAR, customer_id VARCHAR, order_date DATE, sku_id VARCHAR, "
                "ordered_quantity BIGINT, net_sales_inr DOUBLE, discount_inr DOUBLE)")
    con.executemany("INSERT INTO fact_order_line VALUES (?, ?, CAST(? AS DATE), ?, ?, ?, ?)", LINES)
    con.execute("CREATE TABLE dim_sku (sku_id VARCHAR, category VARCHAR, is_current BOOLEAN)")
    con.executemany("INSERT INTO dim_sku VALUES (?, ?, TRUE)", SKUS)
    # an SCD row: s_bot was once 'Bottles' — not unique on sku_id unless filtered
    con.execute("INSERT INTO dim_sku VALUES ('s_bot', 'Bottles', FALSE)")
    tables = {"fact_order_line", "dim_sku"}

    def columns(t):
        d = con.execute(f"DESCRIBE {t}").fetchall()
        return {r[0]: r[1] for r in d}

    catalog = dq.Catalog(
        is_table=lambda t: t in tables,
        relation=lambda t: t,
        columns=columns,
        date_column=lambda t, cols: "order_date" if t == "fact_order_line" else None,
        latest_day=lambda t: "2026-09-30" if t == "fact_order_line" else None,
    )

    def run(query):
        return dq.execute(query, catalog, lambda sql, params: con.execute(sql, params).df())

    return run


CATEGORY = {"to": "dim_sku", "on": ["sku_id"], "select": ["category"], "where": [{"column": "is_current", "op": "eq", "value": True}]}


def test_custom_ratio_with_order_having(cat):
    # gift intensity: units per order, orders whose total > 500, by category
    body = cat({"steps": [
        {"name": "orders", "from": "fact_order_line", "groupBy": ["order_id"],
         "measures": [{"name": "order_value", "agg": "SUM", "column": "net_sales_inr"}],
         "having": [{"column": "order_value", "op": "gt", "value": 500}]},
        {"name": "lines", "from": "fact_order_line", "joins": [CATEGORY],
         "where": [{"column": "order_id", "op": "in", "valueFrom": {"step": "orders", "column": "order_id"}}],
         "groupBy": ["category"],
         "measures": [{"name": "units", "agg": "SUM", "column": "ordered_quantity"},
                      {"name": "orders", "agg": "COUNT_DISTINCT", "column": "order_id"}],
         "select": [{"name": "gift_intensity", "expr": {"op": "/", "args": ["units", "orders"]}}]},
    ]})
    rows = {r["category"]: r for r in body["series"]}
    # qualifying orders: o1 (700), o2 (600), o6 (1000)
    assert rows["DIY kit"]["gift_intensity"] == 2.0  # (1 + 3) / 2
    assert rows["Bottle"]["units"] == 2 and rows["Bottle"]["orders"] == 1
    assert "Key holder" in rows and rows["Key holder"]["orders"] == 1
    defs = {c["name"]: c["definition"] for c in body["meta"]["columns"]}
    assert "÷" in defs["gift_intensity"] and "SUM(ordered_quantity)" in defs["units"]


def test_conditional_measure_ratio_by_week(cat):
    body = cat({"steps": [{
        "name": "weekly", "from": "fact_order_line", "dateRange": {"lastNDays": 30},
        "compute": [{"name": "week", "expr": {"fn": "week", "args": ["order_date"]}}],
        "groupBy": ["week"],
        "measures": [{"name": "discounted", "agg": "SUM", "column": "net_sales_inr", "where": [{"column": "discount_inr", "op": "gt", "value": 0}]},
                     {"name": "total", "agg": "SUM", "column": "net_sales_inr"}],
        "select": [{"name": "reliance", "expr": {"op": "/", "args": ["discounted", "total"]}}]}]})
    by_week = {r["week"]: r for r in body["series"]}
    assert by_week["2026-09-05"]["discounted"] == 300.0  # o1's bottle line (week ending Sat 09-05)
    assert by_week["2026-09-12"]["discounted"] == 200.0 and by_week["2026-09-12"]["reliance"] == round(200 / 1050, 4)
    assert by_week["2026-10-03"]["discounted"] == 0  # coalesced, not null
    assert body["meta"]["window"]["start"] == "2026-09-01"


def test_order_sequence_first_then_later(cat):
    # customers whose FIRST order had a puzzle; share who later bought a DIY kit
    body = cat({"steps": [
        {"name": "orders", "from": "fact_order_line", "joins": [CATEGORY],
         "groupBy": ["customer_id", "order_id"],
         "measures": [{"name": "order_day", "agg": "MIN", "column": "order_date"},
                      {"name": "has_puzzle", "agg": "BOOL_OR", "expr": {"fn": "eq", "args": ["category", {"value": "Jigsaw Puzzle"}]}},
                      {"name": "has_diy", "agg": "BOOL_OR", "expr": {"fn": "eq", "args": ["category", {"value": "DIY kit"}]}}],
         "window": [{"name": "order_no", "fn": "ROW_NUMBER", "partitionBy": ["customer_id"], "orderBy": ["order_day", "order_id"]}]},
        {"name": "first_puzzle", "from": "orders", "where": [{"column": "order_no", "op": "eq", "value": 1}, {"column": "has_puzzle", "op": "eq", "value": True}]},
        {"name": "later_diy", "from": "orders", "where": [{"column": "order_no", "op": "gt", "value": 1}, {"column": "has_diy", "op": "eq", "value": True},
                                                            {"column": "customer_id", "op": "in", "valueFrom": {"step": "first_puzzle", "column": "customer_id"}}]},
        {"name": "share", "from": "first_puzzle",
         "measures": [{"name": "cohort", "agg": "COUNT_DISTINCT", "column": "customer_id"},
                      {"name": "converted", "agg": "COUNT_DISTINCT", "column": "customer_id",
                       "where": [{"column": "customer_id", "op": "in", "valueFrom": {"step": "later_diy", "column": "customer_id"}}]}],
         "select": [{"name": "share", "expr": {"op": "/", "args": ["converted", "cohort"]}}]},
    ]})
    row = body["series"][0]
    assert (row["cohort"], row["converted"], row["share"]) == (2, 1, 0.5)  # c1 yes, c2 no


def test_days_between_first_and_second_order(cat):
    body = cat({"steps": [
        {"name": "orders", "from": "fact_order_line", "groupBy": ["customer_id", "order_id"],
         "measures": [{"name": "day", "agg": "MIN", "column": "order_date"}],
         "window": [{"name": "n", "fn": "ROW_NUMBER", "partitionBy": ["customer_id"], "orderBy": ["day", "order_id"]},
                    {"name": "next_day", "fn": "LEAD", "column": "day", "partitionBy": ["customer_id"], "orderBy": ["day", "order_id"]}]},
        {"name": "gaps", "from": "orders", "where": [{"column": "n", "op": "eq", "value": 1}, {"column": "next_day", "op": "is_not_null"}],
         "compute": [{"name": "gap_days", "expr": {"fn": "date_diff_days", "args": ["day", "next_day"]}}],
         "measures": [{"name": "avg_days", "agg": "AVG", "column": "gap_days"}, {"name": "customers", "agg": "COUNT"}]},
    ]})
    row = body["series"][0]
    assert row["customers"] == 3 and row["avg_days"] == round((10 + 20 + 24) / 3, 4)


def test_orders_with_both_categories_semi_join(cat):
    body = cat({"steps": [
        {"name": "lines", "from": "fact_order_line", "joins": [CATEGORY]},
        {"name": "with_bottle", "from": "lines", "where": [{"column": "category", "op": "eq", "value": "Bottle"}], "groupBy": ["order_id"]},
        {"name": "with_key", "from": "lines", "where": [{"column": "category", "op": "eq", "value": "Key holder"}], "groupBy": ["order_id"]},
        {"name": "total", "from": "lines",
         "where": [{"column": "order_id", "op": "in", "valueFrom": {"step": "with_bottle", "column": "order_id"}},
                   {"column": "order_id", "op": "in", "valueFrom": {"step": "with_key", "column": "order_id"}}],
         "measures": [{"name": "net_sales", "agg": "SUM", "column": "net_sales_inr"}]},
    ]})
    assert body["value"] == 450.0  # only o5 (200 + 250)


def test_anti_join_and_edge_relative_window(cat):
    # customers with no order in the last 20 days (edge 09-30 → since 09-11)
    body = cat({"steps": [
        {"name": "recent", "from": "fact_order_line",
         "where": [{"expr": {"fn": "date_diff_days", "args": ["order_date", {"fn": "edge_date"}]}, "op": "lt", "value": 20}],
         "groupBy": ["customer_id"]},
        {"name": "lapsed", "from": "fact_order_line",
         "where": [{"column": "customer_id", "op": "not_in", "valueFrom": {"step": "recent", "column": "customer_id"}}],
         "groupBy": ["customer_id"], "measures": [{"name": "spend", "agg": "SUM", "column": "net_sales_inr"}]},
    ]})
    assert body["series"] == []  # everyone ordered within 20 days
    body = cat({"steps": [
        {"name": "recent", "from": "fact_order_line", "dateRange": {"lastNDays": 10}, "groupBy": ["customer_id"]},
        {"name": "lapsed", "from": "fact_order_line",
         "where": [{"column": "customer_id", "op": "not_in", "valueFrom": {"step": "recent", "column": "customer_id"}}],
         "groupBy": ["customer_id"], "measures": [{"name": "spend", "agg": "SUM", "column": "net_sales_inr"}]},
    ]})
    assert body["series"] == [{"customer_id": "c1", "spend": 1300.0}]


def test_weekend_lift_two_stage(cat):
    body = cat({"steps": [
        {"name": "daily", "from": "fact_order_line", "groupBy": ["order_date"], "measures": [{"name": "sales", "agg": "SUM", "column": "net_sales_inr"}]},
        {"name": "lift", "from": "daily", "compute": [{"name": "month", "expr": {"fn": "month", "args": ["order_date"]}}],
         "groupBy": ["month"],
         "measures": [{"name": "weekend_avg", "agg": "AVG", "column": "sales", "where": [{"expr": {"fn": "is_weekend", "args": ["order_date"]}, "op": "eq", "value": True}]},
                      {"name": "weekday_avg", "agg": "AVG", "column": "sales", "where": [{"expr": {"fn": "is_weekend", "args": ["order_date"]}, "op": "eq", "value": False}]}],
         "select": [{"name": "weekend_lift", "expr": {"op": "/", "args": ["weekend_avg", "weekday_avg"]}}]},
    ]})
    r = body["series"][0]
    # weekend days: 09-05 (Sat, 450), 09-06 (Sun, 450); weekdays: 09-01 700, 09-11 600, 09-25 150, 09-30 1000
    assert r["weekend_avg"] == 450.0 and r["weekday_avg"] == 612.5 and r["weekend_lift"] == round(450 / 612.5, 4)


def test_join_must_be_unique(cat):
    with pytest.raises(dq.DerivedQueryError, match="not unique"):
        cat({"steps": [{"name": "x", "from": "fact_order_line", "joins": [{"to": "dim_sku", "on": ["sku_id"], "select": ["category"]}],
                        "groupBy": ["category"], "measures": [{"name": "s", "agg": "SUM", "column": "net_sales_inr"}]}]})


@pytest.mark.parametrize("query,needle", [
    ({"steps": [{"name": "x", "from": "secrets"}]}, "unknown table"),
    ({"steps": [{"name": "x", "from": "upload_abc123def456"}]}, "uploads"),
    ({"steps": [{"name": "x", "from": "fact_order_line", "where": [{"column": "nope", "op": "eq", "value": 1}]}]}, "unknown column"),
    ({"steps": [{"name": "x", "from": "fact_order_line", "compute": [{"name": "y", "expr": {"fn": "read_csv", "args": ["sku_id"]}}]}]}, "not allowed"),
    ({"steps": [{"name": "x; DROP", "from": "fact_order_line"}]}, "not a valid name"),
    ({"steps": [{"name": "x", "from": "fact_order_line", "measures": [{"name": "m", "agg": "EXEC", "column": "sku_id"}]}]}, "agg must be"),
    ({"steps": [{"name": "x", "from": "fact_order_line", "window": [{"name": "n", "fn": "ROW_NUMBER"}]}]}, "needs orderBy"),
    ({"steps": [{"name": "dim_sku", "from": "fact_order_line"}]}, "named like the table"),
    ({"steps": [{"name": "x", "from": "fact_order_line", "where": [{"column": "sku_id", "op": "in", "valueFrom": {"step": "later", "column": "sku_id"}}]}]}, "not an earlier step"),
    ({"steps": [{"name": "x", "from": "fact_order_line", "sql": "select 1"}]}, "unknown field"),
])
def test_guardrails(cat, query, needle):
    with pytest.raises(dq.DerivedQueryError, match=needle):
        cat(query)


@pytest.mark.parametrize("query,fix", [
    # cm04 (2-Oct): grouped by a name the step makes later, in its measures
    ({"steps": [{"name": "x", "from": "fact_order_line", "groupBy": ["month"],
                 "measures": [{"name": "month", "agg": "MAX", "column": "order_date"}]}]},
     "made by this step's measures, which runs AFTER groupBy"),
    # a pre-group column read after the grouping
    ({"steps": [{"name": "x", "from": "fact_order_line", "groupBy": ["order_id"],
                 "measures": [{"name": "v", "agg": "SUM", "column": "net_sales_inr"}],
                 "select": [{"name": "r", "expr": {"op": "/", "args": ["v", "ordered_quantity"]}}]}]},
     "add 'ordered_quantity' to groupBy, or carry it as a measure"),
    # a column of another step used without a join
    ({"steps": [{"name": "a", "from": "fact_order_line", "joins": [CATEGORY], "groupBy": ["sku_id", "category"]},
                {"name": "b", "from": "fact_order_line", "groupBy": ["category"]}]},
     "join it in"),
])
def test_rejections_name_the_exact_fix(cat, query, fix):
    with pytest.raises(dq.DerivedQueryError, match="FIX: ") as e:
        cat(query)
    assert fix in str(e.value)


def test_join_keys_named_differently(cat):
    # jn01-ag (2-Oct): ["first_order_id", "txn_id"] meant left = right — refused with the exact fix…
    q = lambda on: {"steps": [  # noqa: E731
        {"name": "firsts", "from": "fact_order_line", "groupBy": ["customer_id"],
         "measures": [{"name": "first_order", "agg": "MIN", "column": "order_id"}]},
        {"name": "x", "from": "firsts", "joins": [{"to": "fact_order_line", "on": on, "select": ["net_sales_inr"]}]}]}
    with pytest.raises(dq.DerivedQueryError, match='write "on": \\["first_order=order_id"\\]'):
        cat(q(["first_order", "order_id"]))
    # …a key on one side only names the "left=right" form…
    with pytest.raises(dq.DerivedQueryError, match='"left=right"'):
        cat(q(["first_order"]))
    # …and the string form runs (the uniqueness guard still applies: o1 has two lines)
    with pytest.raises(dq.DerivedQueryError, match="not unique"):
        cat(q(["first_order=order_id"]))


def test_a_shared_join_key_is_kept_once_like_using(cat):
    # J3 (2-Oct): selecting the key the join matched on — "customer_id already
    # exists" three times. Like SQL USING, the step keeps one copy.
    body = cat({"steps": [
        {"name": "custs", "from": "fact_order_line", "groupBy": ["customer_id"],
         "measures": [{"name": "orders", "agg": "COUNT_DISTINCT", "column": "order_id"}]},
        {"name": "x", "from": "fact_order_line",
         "joins": [{"to": "custs", "on": ["customer_id"], "select": ["customer_id", "orders"]}],
         "groupBy": ["customer_id"], "measures": [{"name": "o", "agg": "MAX", "column": "orders"}]},
    ]})
    assert {r["customer_id"]: r["o"] for r in body["series"]} == {"c1": 2, "c2": 2, "c3": 2}
    # a NON-key column of the same name is still refused, with the fix
    with pytest.raises(dq.DerivedQueryError, match="already exists — give it another name"):
        cat({"steps": [
            {"name": "custs", "from": "fact_order_line", "groupBy": ["customer_id"],
             "measures": [{"name": "sku_id", "agg": "MAX", "column": "sku_id"}]},
            {"name": "x", "from": "fact_order_line", "joins": [{"to": "custs", "on": ["customer_id"], "select": ["sku_id"]}]},
        ]})


def test_a_join_filtering_the_column_it_brings_in_keeps_only_matches(cat):
    # J3 r2 (2-Oct): a default (left) join "where X" that selects X meant "only the
    # matching rows"; as a left join it kept every row with X empty.
    firsts = {"name": "firsts", "from": "fact_order_line", "groupBy": ["order_id"],
              "measures": [{"name": "first", "agg": "MIN", "column": "order_date"}]}
    q = lambda join: {"steps": [firsts, {"name": "x", "from": "fact_order_line", "joins": [join],  # noqa: E731
                                         "measures": [{"name": "n", "agg": "COUNT"}]}]}
    join = {"to": "firsts", "on": ["order_id"], "select": ["first"], "where": [{"column": "first", "op": "lte", "value": "2026-09-05"}]}
    assert cat(q(join))["value"] == 3  # orders on or before 09-05: o1 (2 lines) and o3 (1)
    assert cat(q({**join, "type": "left"}))["value"] == 9  # explicit left keeps every line


def test_selecting_a_column_as_itself_is_a_no_op(cat):
    body = cat({"steps": [{"name": "x", "from": "fact_order_line", "groupBy": ["customer_id"],
                           "measures": [{"name": "n", "agg": "COUNT"}],
                           "select": [{"name": "customer_id", "expr": "customer_id"}],
                           "compute": [{"name": "order_id", "expr": {"column": "order_id"}}]}]})
    assert {r["customer_id"]: r["n"] for r in body["series"]} == {"c1": 3, "c2": 2, "c3": 4}
    with pytest.raises(dq.DerivedQueryError, match="already exists — it is already in the step"):
        cat({"steps": [{"name": "x", "from": "fact_order_line", "compute": [{"name": "sku_id", "expr": "order_id"}]}]})


def test_a_product_key_on_customer_facts_names_the_first_order_path():
    # J3 (2-Oct): customer_facts joined to dim_sku on sku_id — the fix names the real path.
    con = duckdb.connect()
    con.execute("CREATE TABLE customer_facts (customer_id VARCHAR, orders_count BIGINT)")
    con.execute("CREATE TABLE dim_sku (sku_id VARCHAR, product_title VARCHAR)")
    cols = lambda t: {r[0]: r[1] for r in con.execute(f"DESCRIBE {t}").fetchall()}  # noqa: E731
    catalog = dq.Catalog(is_table=lambda t: t in ("customer_facts", "dim_sku"), relation=lambda t: t, columns=cols,
                         date_column=lambda t, c: None, latest_day=lambda t: None)
    with pytest.raises(dq.DerivedQueryError) as e:
        dq.compile_query({"steps": [{"name": "x", "from": "customer_facts",
                                     "joins": [{"to": "dim_sku", "on": ["sku_id"], "select": ["product_title"]}]}]}, catalog)
    msg = str(e.value)
    assert "customer_facts is one row per CUSTOMER" in msg and '"txn_id=order_id"' in msg and "sales_line" in msg


def test_unknown_column_suggests_the_close_name(cat):
    with pytest.raises(dq.DerivedQueryError, match="did you mean 'net_sales_inr'"):
        cat({"steps": [{"name": "x", "from": "fact_order_line", "measures": [{"name": "s", "agg": "SUM", "column": "net_sale_inr"}]}]})


def test_step_limit_is_twelve_by_default():
    assert dq.MAX_STEPS == 12


def test_values_are_bound_never_spliced(cat):
    evil = "x' OR '1'='1"
    body = cat({"steps": [{"name": "x", "from": "fact_order_line", "where": [{"column": "sku_id", "op": "eq", "value": evil}],
                           "measures": [{"name": "n", "agg": "COUNT"}]}]})
    assert body["value"] == 0


def test_row_cap_reports_true_total(cat, monkeypatch):
    monkeypatch.setattr(dq, "DERIVED_MAX_ROWS", 2)
    body = cat({"steps": [{"name": "x", "from": "fact_order_line", "groupBy": ["order_id"]}]})
    assert len(body["series"]) == 2 and body["meta"]["truncated"] is True and body["meta"]["totalRows"] == 6


def test_shape_key_ignores_values():
    a = {"steps": [{"name": "x", "from": "t", "where": [{"column": "c", "op": "eq", "value": 1}], "dateRange": {"lastNDays": 7}}]}
    b = {"steps": [{"name": "x", "from": "t", "where": [{"column": "c", "op": "eq", "value": 9}], "dateRange": {"lastNDays": 30}}]}
    c = {"steps": [{"name": "x", "from": "t", "where": [{"column": "d", "op": "eq", "value": 1}]}]}
    assert dq.shape_key(a) == dq.shape_key(b) != dq.shape_key(c)


def test_route_runs_a_derived_spec_over_the_universe():
    from fastapi.testclient import TestClient  # noqa: PLC0415
    import main  # noqa: PLC0415

    client = TestClient(main.app)
    body = {"spec": {"kind": "derived", "query": {"steps": [
        {"name": "orders", "from": "fact_order_line", "dateRange": {"lastNDays": 30}, "groupBy": ["order_id"],
         "measures": [{"name": "v", "agg": "SUM", "column": "net_sales_inr"}]},
        {"name": "aov", "from": "orders", "measures": [{"name": "aov", "agg": "AVG", "column": "v"}, {"name": "orders", "agg": "COUNT"}]},
    ]}}}
    r = client.post("/data/metric", json=body)
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["status"] == "ok" and out["meta"]["derived"] is True and out["meta"]["window"]["end"]
    assert out["series"][0]["orders"] > 0
    bad = client.post("/data/metric", json={**body, "dimension": ["store_id"]})
    assert bad.status_code == 400 and "inside its steps" in bad.json()["detail"]
    bad = client.post("/data/metric", json={"spec": {"kind": "derived", "query": {"steps": [{"name": "x", "from": "nope"}]}}})
    assert bad.status_code == 400 and "unknown table" in bad.json()["detail"]
