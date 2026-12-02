"""The entity graph (entity_graph.py + semantic/entity_graph.json) and what
the derived-query compiler builds on it: entity-path selects, the pairs
primitive, self-joins, and the 3-Oct executor fixes (a join with any where is
INNER, orderBy direction is honoured or rejected, same-named keys are USING).

A tiny in-memory DuckDB catalog over the REAL committed graph, so the numbers
are hand-checkable and the graph's declarations are exercised as shipped.

    python -m pytest tests/test_entity_paths.py -q
"""
import json
from pathlib import Path

import duckdb
import pytest

import derived_query as dq
import entity_graph as eg

# customers c1 (o1, o2), c2 (o3), c3 (o4, o5, o6); products Alpha / Beta / Gamma
LINES = [
    # line, order, customer, sku, date, qty, net
    ("l1", "o1", "c1", "sA", "2026-09-01", 1, 100.0),
    ("l2", "o1", "c1", "sB", "2026-09-01", 1, 200.0),
    ("l3", "o2", "c1", "sA", "2026-09-10", 2, 300.0),
    ("l4", "o3", "c2", "sA", "2026-09-02", 1, 150.0),
    ("l5", "o3", "c2", "sC", "2026-09-02", 1, 50.0),
    ("l6", "o4", "c3", "sB", "2026-09-03", 1, 120.0),
    ("l7", "o4", "c3", "sB2", "2026-09-03", 1, 80.0),   # a second variant of Beta in the same order
    ("l8", "o5", "c3", "sC", "2026-09-20", 1, 60.0),
    ("l9", "o6", "c3", "sA", "2026-09-30", 1, 100.0),
    ("l10", "o6", "c3", "sB", "2026-09-30", 1, 220.0),
]
SKUS = [("sA", "Alpha", "Kits", "pA", True), ("sB", "Beta", "Socks", "pB", True), ("sB2", "Beta", "Socks", "pB", True),
        ("sC", "Gamma", "socks", "pC", True), ("sB", "Beta old", "Socks", "pB", False)]


@pytest.fixture()
def con():
    c = duckdb.connect()
    c.execute("CREATE TABLE sales_line (line_id VARCHAR, txn_id VARCHAR, customer_id VARCHAR, sku_id VARCHAR, date DATE, "
              "qty BIGINT, net_sales_inr DOUBLE)")
    c.executemany("INSERT INTO sales_line VALUES (?, ?, ?, ?, CAST(? AS DATE), ?, ?)", LINES)
    c.execute("CREATE TABLE dim_sku (sku_id VARCHAR, product_title VARCHAR, category VARCHAR, product_id VARCHAR, is_current BOOLEAN)")
    c.executemany("INSERT INTO dim_sku VALUES (?, ?, ?, ?, ?)", SKUS)
    c.execute("""CREATE TABLE order_facts AS
        SELECT txn_id AS order_id, any_value(customer_id) AS customer_id, min(date) AS order_date,
               sum(net_sales_inr) AS net_sales_inr, txn_id
        FROM sales_line GROUP BY txn_id""")
    c.execute("""ALTER TABLE order_facts ADD COLUMN is_first_order BIGINT""")
    c.execute("""UPDATE order_facts SET is_first_order = CASE WHEN order_id IN ('o1', 'o3', 'o4') THEN 1 ELSE 0 END""")
    c.execute("""CREATE TABLE customer_facts AS
        SELECT customer_id, min(order_id) AS first_order_id, count(*) AS orders_count FROM order_facts GROUP BY 1""")
    c.execute("CREATE TABLE fact_returns (return_id VARCHAR, order_id VARCHAR, sku_id VARCHAR, reason VARCHAR)")
    c.execute("INSERT INTO fact_returns VALUES ('r1', 'o1', 'sB', 'damaged')")
    c.execute("CREATE TABLE fact_order_line (order_id VARCHAR, line_item_id VARCHAR, sku_id VARCHAR, ordered_quantity BIGINT)")
    c.execute("INSERT INTO fact_order_line VALUES ('o1', 'x1', 'sA', 1), ('o1', 'x2', 'sB', 1)")
    return c


@pytest.fixture()
def run(con):
    tables = {"sales_line", "dim_sku", "order_facts", "customer_facts", "fact_returns", "fact_order_line"}

    def columns(t):
        return {r[0]: r[1] for r in con.execute(f"DESCRIBE {t}").fetchall()}

    catalog = dq.Catalog(
        is_table=lambda t: t in tables, relation=lambda t: t, columns=columns,
        date_column=lambda t, cols: {"sales_line": "date", "order_facts": "order_date"}.get(t),
        latest_day=lambda t: "2026-09-30",
    )
    return lambda q: dq.execute(q, catalog, lambda sql, params: con.execute(sql, params).df())


def rows(body, key):
    return {tuple(r[k] for k in key) if isinstance(key, tuple) else r[key]: r for r in body["series"]}


# ── the graph itself ─────────────────────────────────────────────────────────

def test_committed_graph_is_consistent():
    doc = json.loads(eg.GRAPH_PATH.read_text(encoding="utf-8"))
    tables = doc["tables"]
    ids = [e["id"] for e in doc["edges"]]
    assert ids == sorted(ids) and len(ids) == len(set(ids))
    for e in doc["edges"]:
        assert e["from"] in tables and e["to"] in tables, e["id"]
        assert e["cardinality"] in ("many_to_one", "one_to_one", "one_to_many")
        keys = {k["column"] for k in tables[e["from"]]["keys"]}
        for p in e["on"]:
            assert p["left"] in keys, f"{e['id']}: {p['left']} is not a declared key of {e['from']}"
    for name, ent in doc["entities"].items():
        assert tables[ent["table"]]["primaryKey"] == [ent["key"]], name
    # the aliases the diagnosis named: an order is order_id / txn_id / first_order_id
    assert {"order_id", "txn_id", "first_order_id"} <= set(doc["entities"]["order"]["aliases"])


def test_cardinality_of_the_order_relationships():
    g = eg.load()
    by = {e.id: e for e in g.edges}
    assert by["sales_line.order"].cardinality == "many_to_one" and by["sales_line.order"].on == (("txn_id", "order_id"),)
    assert by["order_facts.lines"].cardinality == "one_to_many" and by["order_facts.lines"].preferred
    assert by["customer_facts.first_order"].cardinality == "many_to_one"
    assert by["customer_facts.dim_customer"].cardinality == "one_to_one"
    assert by["sales_line.sku"].where == ({"column": "is_current", "op": "eq", "value": True},)
    assert not by["order_facts.returns"].preferred


def test_legacy_keys_exist_and_primary_keys_are_unique():
    """Every edge column exists in the legacy universe's real table, and every
    declared primary key is unique there (under its uniqueWhere)."""
    data = Path(__file__).resolve().parents[3] / "data" / "v3"
    g = eg.load()
    c = duckdb.connect()

    def src(t):
        f, d = data / f"{t}.parquet", data / t
        if f.exists():
            return f"read_parquet('{f.as_posix()}')"
        if d.is_dir():
            return f"read_parquet('{d.as_posix()}/*.parquet')"
        return None

    cols = {}
    for t in g.tables:
        s = src(t)
        if s:
            cols[t] = {r[0] for r in c.execute(f"DESCRIBE SELECT * FROM {s}").fetchall()}
    checked = 0
    for e in g.edges:
        for side, col in ((e.frm, e.on[0][0]), (e.to, e.on[0][1])):
            if side in cols:
                assert col in cols[side], f"{e.id}: {side} has no column {col}"
                checked += 1
    assert checked > 40
    for t, info in g.tables.items():
        pk = info.get("primaryKey") or []
        if not pk or t not in cols or t == "sales_line":  # sales_line: 4.8M rows, line_id checked by its generator
            continue
        where = " AND ".join(f'"{w["column"]}" = {str(w["value"]).upper()}' for w in info.get("uniqueWhere") or []) or "TRUE"
        keys = ", ".join(f'"{k}"' for k in pk)
        dup = c.execute(f"SELECT count(*) - count(DISTINCT ({keys})) FROM {src(t)} WHERE {where}").fetchone()[0]
        assert dup == 0, f"{t} is not unique on {pk}"


# ── path resolution ──────────────────────────────────────────────────────────

def has(con):
    return lambda t, c: c in {r[0] for r in con.execute(f"DESCRIBE {t}").fetchall()} if t in {
        "sales_line", "dim_sku", "order_facts", "customer_facts", "fact_returns", "fact_order_line"} else False


def test_resolve_lookup_path(con):
    edges, col = eg.resolve(eg.load(), "sales_line", "order.is_first_order", has(con))
    assert [e.id for e in edges] == ["sales_line.order"] and col == "is_first_order"
    edges, col = eg.resolve(eg.load(), "sales_line", "product_title", has(con))   # a bare column: nearest lookup
    assert [e.id for e in edges] == ["sales_line.sku"]


def test_resolve_fan_out_prefers_an_orders_lines_over_its_returns(con):
    avail = lambda t: t in {"sales_line", "dim_sku", "order_facts", "customer_facts", "fact_returns"}
    edges, col = eg.resolve(eg.load(), "customer_facts", "customer.first_order.product_title", has(con), avail)
    assert [e.id for e in edges] == ["customer_facts.first_order", "order_facts.lines", "sales_line.sku"]
    assert [e.fan_out for e in edges] == [False, True, False]
    assert "1:N" in eg.describe("customer_facts", edges, col)


def test_resolve_unknown_relationship_names_the_options(con):
    with pytest.raises(eg.PathError, match="no relationship 'warehouse' from sales_line"):
        eg.resolve(eg.load(), "sales_line", "warehouse.city", has(con))


# ── entity-path selects in the compiler ──────────────────────────────────────

J3_LIKE = {"steps": [
    {"name": "first_products", "from": "customer_facts",
     "paths": [{"path": "customer.first_order.product_title", "as": "product"}]},
    {"name": "by_product", "from": "first_products", "groupBy": ["product"],
     "measures": [{"name": "customers", "agg": "COUNT"},
                  {"name": "repeaters", "agg": "COUNT", "where": [{"column": "orders_count", "op": "gte", "value": 2}]}],
     "orderBy": [{"column": "customers", "direction": "desc"}, "product"]},
]}


def test_entity_path_repeat_rate_by_first_order_product(run):
    body = run(J3_LIKE)
    r = rows(body, "product")
    # c1's first order: Alpha + Beta; c2's: Alpha + Gamma; c3's: Beta (two Beta variants count once)
    assert (r["Alpha"]["customers"], r["Alpha"]["repeaters"]) == (2, 1)
    assert (r["Beta"]["customers"], r["Beta"]["repeaters"]) == (2, 2)
    assert (r["Gamma"]["customers"], r["Gamma"]["repeaters"]) == (1, 0)
    assert "Beta old" not in r                       # dim_sku's is_current applied by the edge
    assert body["meta"]["fanOut"] and "once per value" in body["meta"]["fanOut"][0]
    assert any("order_facts on first_order_id=order_id (N:1)" in p for p in body["meta"]["paths"])


def test_entity_path_lookup_can_be_filtered_and_grouped(run):
    body = run({"steps": [{"name": "s", "from": "sales_line", "paths": ["order.is_first_order", "sku.category"],
                           "where": [{"column": "is_first_order", "op": "eq", "value": 1}],
                           "groupBy": ["category"], "measures": [{"name": "net", "agg": "SUM", "column": "net_sales_inr"}]}]})
    r = rows(body, "category")
    assert r["Kits"]["net"] == 250.0 and r["Socks"]["net"] == 400.0 and r["socks"]["net"] == 50.0
    assert "fanOut" not in body["meta"]


def test_a_non_unique_lookup_is_refused(con, run):
    con.execute("INSERT INTO dim_sku VALUES ('sA', 'Alpha 2', 'Kits', 'pA', TRUE)")
    with pytest.raises(dq.DerivedQueryError, match="dim_sku is not unique on \\(sku_id\\)"):
        run({"steps": [{"name": "s", "from": "sales_line", "paths": ["sku.product_title"]}]})


def test_two_one_to_many_relationships_in_one_step_are_refused(run):
    with pytest.raises(dq.DerivedQueryError, match="more than one one-to-many"):
        run({"steps": [{"name": "s", "from": "customer_facts",
                        "paths": ["first_order.product_title", {"path": "orders.order_date", "as": "any_order_date"}]}]})


def test_fan_out_needs_a_primary_key_on_the_base(run):
    with pytest.raises(dq.DerivedQueryError, match="no primary key"):
        run({"steps": [{"name": "s", "from": "fact_order_line", "paths": [{"path": "order.lines.qty", "as": "line_qty"}]}]})


def test_paths_only_on_a_real_table(run):
    with pytest.raises(dq.DerivedQueryError, match="entity paths start from a REAL table"):
        run({"steps": [{"name": "a", "from": "sales_line", "groupBy": ["txn_id", "sku_id"]},
                       {"name": "b", "from": "a", "paths": ["sku.product_title"]}]})


def test_path_name_collision_asks_for_as(run):
    with pytest.raises(dq.DerivedQueryError, match="already exists — name it"):
        run({"steps": [{"name": "s", "from": "sales_line", "paths": ["order.customer_id"]}]})


# ── explicit joins: INNER on any where, chains, USING, self-joins ────────────

def test_a_join_with_any_where_is_inner(run):
    # the J3 r3 rewrite: the where tests a column the join does NOT select
    q = {"steps": [{"name": "s", "from": "sales_line",
                    "joins": [{"to": "order_facts", "on": ["txn_id=order_id"], "select": ["order_date"],
                               "where": [{"column": "is_first_order", "op": "eq", "value": 1}]}],
                    "measures": [{"name": "lines", "agg": "COUNT"}]}]}
    assert run(q)["value"] == 6            # the first orders' lines: o1 (2) + o3 (2) + o4 (2)
    # explicit "type": "left" keeps every line
    q["steps"][0]["joins"][0]["type"] = "left"
    assert run(q)["value"] == 10


def test_a_chained_join_reads_an_earlier_joins_column(run):
    body = run({"steps": [{"name": "s", "from": "sales_line",
                           "joins": [{"to": "order_facts", "on": ["txn_id=order_id"], "select": [{"column": "customer_id", "as": "buyer"}]},
                                     {"to": "customer_facts", "on": ["buyer=customer_id"], "select": ["orders_count"]}],
                           "groupBy": ["orders_count"], "measures": [{"name": "lines", "agg": "COUNT"}]}]})
    assert rows(body, "orders_count") == {2: {"orders_count": 2, "lines": 3}, 1: {"orders_count": 1, "lines": 2},
                                           3: {"orders_count": 3, "lines": 5}}


def test_same_named_key_behaves_like_using(run):
    body = run({"steps": [{"name": "s", "from": "order_facts",
                           "joins": [{"to": "customer_facts", "on": ["customer_id"], "select": ["customer_id", "orders_count"]}],
                           "keep": ["order_id", "customer_id", "orders_count"], "orderBy": ["order_id"]}]})
    assert [c["name"] for c in body["meta"]["columns"]] == ["order_id", "customer_id", "orders_count"]


def test_self_join_needs_both_sides_unique(run):
    ok = run({"steps": [
        {"name": "per_customer", "from": "order_facts", "groupBy": ["customer_id"],
         "measures": [{"name": "orders", "agg": "COUNT"}]},
        {"name": "paired", "from": "per_customer",
         "joins": [{"to": "per_customer", "on": ["customer_id"], "select": [{"column": "orders", "as": "orders_again"}]}],
         "measures": [{"name": "same", "agg": "COUNT", "where": [{"column": "orders", "op": "eq", "ref": "orders_again"}]}]}]})
    assert ok["value"] == 3
    with pytest.raises(dq.DerivedQueryError, match="self-join of 'order_facts' needs BOTH sides unique|not unique on"):
        run({"steps": [{"name": "s", "from": "order_facts",
                        "joins": [{"to": "order_facts", "on": ["customer_id"], "select": [{"column": "order_id", "as": "other"}]}]}]})


# ── pairs ────────────────────────────────────────────────────────────────────

PAIRS = {"steps": [
    {"name": "order_products", "from": "sales_line", "paths": ["sku.product_title"], "groupBy": ["txn_id", "product_title"]},
    {"name": "pairs", "from": "order_products", "pairs": {"group": "txn_id", "item": "product_title"},
     "groupBy": ["item_a", "item_b"], "measures": [{"name": "orders", "agg": "COUNT_DISTINCT", "column": "txn_id"}],
     "orderBy": [{"column": "orders", "desc": True}, "item_a"]},
]}


def test_pairs_count_each_unordered_pair_once(run):
    body = run(PAIRS)
    assert [(r["item_a"], r["item_b"], r["orders"]) for r in body["series"]] == [("Alpha", "Beta", 2), ("Alpha", "Gamma", 1)]
    assert any("each unordered pair once" in n for n in body["meta"]["fanOut"])


def test_pairs_input_must_be_unique_on_group_and_item(run):
    q = json.loads(json.dumps(PAIRS))
    q["steps"][0].pop("groupBy")  # one row per LINE: o4 has Beta twice
    with pytest.raises(dq.DerivedQueryError, match="not unique on \\(txn_id, product_title\\)"):
        run(q)


def test_pairs_allow_only_counts_of_the_group(run):
    q = json.loads(json.dumps(PAIRS))
    q["steps"][1]["measures"] = [{"name": "n", "agg": "SUM", "column": "txn_id"}]
    with pytest.raises(dq.DerivedQueryError, match="only COUNT / COUNT_DISTINCT"):
        run(q)


def test_pairs_size_check(run, monkeypatch):
    monkeypatch.setattr(dq, "DERIVED_MAX_PAIRS", 2)
    with pytest.raises(dq.DerivedQueryError, match="too many pairs .*3 pairs, the limit is 2"):
        run(PAIRS)


def test_pairs_replace_joins(run):
    q = json.loads(json.dumps(PAIRS))
    q["steps"][1]["joins"] = [{"to": "dim_sku", "on": ["sku_id"], "select": ["category"]}]
    with pytest.raises(dq.DerivedQueryError, match="pairs replaces joins and paths"):
        run(q)


# ── orderBy ──────────────────────────────────────────────────────────────────

def _ordered(run, order):
    body = run({"steps": [{"name": "s", "from": "order_facts", "keep": ["order_id", "net_sales_inr"], "orderBy": order}]})
    return [r["order_id"] for r in body["series"]]


def test_order_by_direction_is_honoured(run):
    assert _ordered(run, [{"column": "net_sales_inr", "direction": "desc"}])[0] == "o6"   # 320
    assert _ordered(run, [{"column": "net_sales_inr", "direction": "asc"}])[0] == "o5"    # 60
    assert _ordered(run, [{"column": "net_sales_inr", "desc": True}])[0] == "o6"


@pytest.mark.parametrize("entry, msg", [
    ({"column": "net_sales_inr", "dir": "desc"}, "unknown key\\(s\\) dir"),
    ({"column": "net_sales_inr", "direction": "down"}, "direction is \"asc\" or \"desc\""),
    ({"column": "net_sales_inr", "direction": "desc", "desc": False}, "contradicts"),
    ({"column": "net_sales_inr", "desc": "yes"}, "desc is true or false"),
])
def test_order_by_unknown_or_bad_keys_are_rejected(run, entry, msg):
    with pytest.raises(dq.DerivedQueryError, match=msg):
        _ordered(run, [entry])
