"""Customer / order / product facts and the basket metrics (2-Oct-2026).

Two halves:

* LEGACY GOLDENS — the committed data/v3 (PilotStore POS universe): the values
  the new tables and registry functions return today, pinned. A change that
  moves one is a deliberate, reviewed change (AGENTS.md "Goldens pin the
  registry"). Skipped when data/v3 is absent.
* THE RULES, on a tiny brand-shaped fixture run through the same SQL files:
  order sequence, first-order discount code / UTM, right-censoring (NULL, not
  0), product grain (variants roll up to a product), launch window censoring.
"""
import os
import sys
from pathlib import Path

import duckdb
import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import derived_facts  # noqa: E402
import engine  # noqa: E402
import metric_registry  # noqa: E402
import semantic_sql  # noqa: E402
import v3  # noqa: E402

GC = [{"column": "category", "op": "eq", "value": "Greeting Cards"}]
HAS_DATA = (v3.V3_DIR / "customer_facts.parquet").exists() and v3.table_files("sales_line")
legacy = pytest.mark.skipif(not HAS_DATA, reason="data/v3 with the fact tables is not present")


def _rows(fn, dims=None, filters=None, dr=None):
    value, err = metric_registry.run(fn, dims, filters, dr)
    assert err is None
    return value


def _sql(q: str) -> pd.DataFrame:
    return engine.run_sql(q)


# ── legacy goldens ───────────────────────────────────────────────────────────
@legacy
def test_attach_rate_golden_legacy_default_anchor_is_greeting_cards():
    assert _rows("attach_rate") == [
        {"category": "Greeting Cards", "orders": 1995837, "orders_with_category": 659948, "value": 33.07}]
    assert _rows("attach_rate", dr={"lastNDays": 30}) == [
        {"category": "Greeting Cards", "orders": 147170, "orders_with_category": 45616, "value": 31.0}]


@legacy
def test_attach_rate_by_store_adds_up_to_the_network():
    rows = _rows("attach_rate", ["store_id"], None, {"lastNDays": 30})
    assert sum(r["orders"] for r in rows) == 147170
    assert sum(r["orders_with_category"] for r in rows) == 45616


@legacy
def test_category_co_occurrence_golden():
    rows = _rows("category_co_occurrence", None, GC, {"lastNDays": 30})
    assert len(rows) == 7  # every other category
    assert rows[0] == {
        "anchor_category": "Greeting Cards", "category": "Candles & Fragrance", "orders_with_both": 15349,
        "anchor_orders": 45616, "anchor_orders_with_another_category": 38607,
        "share_of_anchor_orders_pct": 33.65, "value": 15349}
    assert [r["orders_with_both"] for r in rows] == sorted((r["orders_with_both"] for r in rows), reverse=True)


@legacy
def test_aov_with_category_golden():
    w, wo = _rows("aov_with_category", None, GC, {"lastNDays": 30})
    assert (w["orders"], w["avg_order_net_sales"], w["avg_units"]) == (45616, 1475.51, 3.05)
    assert (wo["orders"], wo["avg_order_net_sales"], wo["avg_units"]) == (101554, 1461.64, 2.21)
    assert (w["difference_inr"], w["difference_pct"]) == (13.87, 0.95)
    assert (w["gap_inr"], w["gap_pct"], w["with_category_orders_are"]) == (13.87, 0.95, "larger")
    assert set(w) == set(wo)  # no ragged keys


@legacy
def test_basket_metrics_refuse_a_missing_or_unknown_anchor():
    from metrics.errors import MetricUnsupported

    with pytest.raises(MetricUnsupported, match="needs the anchor category"):
        metric_registry.run("category_co_occurrence", None, None, None)
    with pytest.raises(MetricUnsupported, match="unknown category 'Candels'"):
        metric_registry.run("attach_rate", None, [{"column": "category", "op": "eq", "value": "Candels"}], None)
    # case and spaces do not matter
    assert _rows("attach_rate", None, [{"column": "category", "op": "eq", "value": " greeting cards "}],
                 {"lastNDays": 30})[0]["value"] == 31.0


@legacy
def test_order_facts_view_is_every_bill_once():
    of = engine.relation("order_facts")
    got = _sql(f"SELECT count(*) n, count(*) FILTER (WHERE is_first_order = 1) f, "
               f"count(order_has_discount_code) d, count(utm_source) u, sum(net_sales_inr) ns FROM {of}").iloc[0]
    bills = _sql(f"SELECT count(DISTINCT txn_id) n, sum(net_sales_inr) ns "
                 f"FROM read_parquet({engine.parquet_source('sales_line')})").iloc[0]
    assert int(got.n) == int(bills.n) == 1995837
    assert float(got.ns) == pytest.approx(float(bills.ns))
    assert int(got.f) == 45000  # one first order per identified customer
    # legacy records no codes or UTM: unknown (NULL), never 0
    assert int(got.d) == 0 and int(got.u) == 0


@legacy
def test_customer_facts_golden_and_first_purchase_matches_dim_customer():
    cf = engine.parquet_source("customer_facts")
    dc = engine.parquet_source("dim_customer")
    g = _sql(f"SELECT count(*) n, round(100*avg(repeat_within_30d), 4) r30, round(100*avg(repeat_within_60d), 4) r60, "
             f"count(repeat_within_180d) c180, median(second_order_gap_days) med, "
             f"count(first_order_has_discount_code) codes, count(first_order_utm_source) utm "
             f"FROM read_parquet({cf})").iloc[0]
    assert (int(g.n), float(g.r30), float(g.r60), int(g.c180), float(g.med)) == (45000, 64.0467, 88.3378, 45000, 21.0)
    assert int(g.codes) == 0 and int(g.utm) == 0
    off = _sql(f"SELECT count(*) n FROM read_parquet({cf}) f JOIN read_parquet({dc}) d USING (customer_id) "
               f"WHERE f.first_purchase_date <> d.first_purchase_date").iloc[0]
    assert int(off.n) == 0


@legacy
def test_repeat_rate_spec_equals_the_mean_of_the_flag():
    import main

    spec = {"kind": "ratio",
            "numerator": {"kind": "simple", "table": "customer_facts", "aggregation": "SUM", "column": "repeat_within_60d"},
            "denominator": {"kind": "simple", "table": "customer_facts", "aggregation": "COUNT", "column": "repeat_within_60d"},
            "scale": 100}
    assert round(float(main._run_spec(spec, [], [], None)), 4) == 88.3378
    # ratioParts (Ask): the rate's own numerator and denominator ride along —
    # grouped as row columns, scalar in meta — and nothing changes without it.
    stats: dict = {}
    v = main._run_spec(spec, [], [], None, stats=stats, ratio_parts=True)
    parts = stats["ratioParts"]
    assert parts["denominator"] == 45000 and round(parts["numerator"] / parts["denominator"] * 100, 4) == round(float(v), 4)
    rows = main._run_spec(spec, ["first_order_store_id"], [], None, ratio_parts=True)
    assert rows and all({"numerator", "denominator"} <= set(r) for r in rows)
    assert sum(r["denominator"] for r in rows) == 45000
    assert all("numerator" not in r for r in main._run_spec(spec, ["first_order_store_id"], [], None))


@legacy
def test_product_grain_in_legacy_is_the_sku():
    sku = v3.get_table("dim_sku")
    assert (sku.product_id.astype(str) == sku.sku_id.astype(str)).all()
    assert (sku.product_title.astype(str) == sku.sku_name.astype(str)).all()
    pf = engine.parquet_source("product_facts")
    g = _sql(f"SELECT count(*) n, count(product_units_first_30d) full30, "
             f"count(*) FILTER (WHERE launch_is_history_start) at_start FROM read_parquet({pf})").iloc[0]
    # 91 at the history start (90 before 2-Oct): a SKU that shares its name
    # with one already selling on day one shares that launch (a re-listed
    # title is not a launch — semantic/product_facts.sql).
    assert (int(g.n), int(g.full30), int(g.at_start)) == (116, 116, 91)


@legacy
def test_product_id_rows_carry_the_product_title():
    import main

    rows = main._decorate_dim_rows([{"product_id": "sku-bags-01", "value": 1}], ["product_id"])
    assert rows[0]["_name"] == "Animal Series Supercute Bag"


# ── the rules, on a brand-shaped fixture through the same SQL ───────────────
def _write(df: pd.DataFrame, path: Path) -> str:
    df.to_parquet(path, index=False)
    return "read_parquet('" + path.as_posix() + "')"


@pytest.fixture()
def brand_fixture(tmp_path):
    return _brand_facts(tmp_path)


def _brand_facts(tmp_path, extra_lines=(), extra_orders=(), extra_codes=None):
    d = pd.to_datetime
    lines = pd.DataFrame([
        # txn, date, hour, customer, sku, qty, net, discount
        ("o1", "2026-01-01", 10, "c1", "v1a", 1, 100.0, 10.0),   # c1 first: code, utm ig, cat Kits
        ("o1", "2026-01-01", 10, "c1", "v2", 1, 50.0, 0.0),
        ("o2", "2026-01-20", 11, "c1", "v1b", 2, 200.0, 0.0),    # c1 second, 19 days later
        ("o3", "2026-01-05", 12, "c2", "v2", 1, 80.0, 0.0),      # c2 one order, no code, no utm
        ("o4", "2026-03-20", 13, "c3", "v1a", 1, 100.0, 0.0),    # c3 first 12 days before the end
        ("o5", "2026-03-25", 9, "c3", "v2", 1, 40.0, 0.0),       # c3 second
        ("o6", "2026-03-31", 15, None, "v2", 1, 40.0, 0.0),      # anonymous
        ("o6", "2026-03-31", 15, None, "v3", 1, 40.0, 0.0),      # p3: "Card" re-listed under a new id
        *extra_lines,
    ], columns=["txn_id", "date", "hour", "customer_id", "sku_id", "qty", "net_sales_inr", "discount_inr"])
    lines["date"] = d(lines["date"]).dt.date
    lines["store_id"] = "web"
    lines["gross_sales_inr"] = lines.net_sales_inr + lines.discount_inr
    fol = pd.DataFrame({
        "order_id": ["o1", "o2", "o3", "o4", "o5", "o6", *[o for o, _ in extra_orders]],
        "order_created_at": d(["2026-01-01 10:05", "2026-01-20 11:00", "2026-01-05 12:00",
                               "2026-03-20 13:00", "2026-03-25 09:00", "2026-03-31 15:00", *[t for _, t in extra_orders]]),
        "discount_code": ["GG100", None, None, None, None, None, *(extra_codes or [None for _ in extra_orders])],
        "utm_source": ["ig", "google", None, "meta", None, None, *[None for _ in extra_orders]],
        "utm_medium": ["social", None, None, "paid", None, None, *[None for _ in extra_orders]],
    })
    sku = pd.DataFrame({
        "sku_id": ["v1a", "v1b", "v2", "v3"], "sku_name": ["Kit - Red", "Kit - Blue", "Card", "Card"],
        "category": ["Kits", "Kits", "Cards", "Cards"],
        # the standard category (4-Oct-2026): "kit" and "Kits" are one category,
        # so the first-order category reads category_std, never the raw label
        "category_std": ["Kit", "Kit", "Cards", "Cards"], "is_current": [True, True, True, True],
        "product_id": ["p1", "p1", "p2", "p3"], "product_title": ["Kit", "Kit", "Card", "Card"],
        "product_image": [None, None, None, None],
        # the listing date (never read by product_facts since 7-Oct-2026) and the Shopify status
        "launch_date": [None, None, None, None], "product_status": ["active", "active", "active", "active"],
        "list_price": [200.0, 200.0, 50.0, 50.0],
    })
    srcs = {
        "sales_line": _write(lines, tmp_path / "sales_line.parquet"),
        "fact_order_line": _write(fol, tmp_path / "fol.parquet"),
        "dim_sku": _write(sku, tmp_path / "dim_sku.parquet"),
        # B9 (7-Oct-2026): the order's Shopify sales channel (brand only; o3 has none)
        "fact_order": _write(pd.DataFrame({"order_id": ["o1", "o2"], "sales_channel": ["GoKwik checkout", "Online Store"]}),
                             tmp_path / "fact_order.parquet"),
    }
    con = duckdb.connect()

    def run(name):
        sql = semantic_sql.text(name)
        order_facts = "(" + semantic_sql.text("order_facts").format(**srcs) + ")"
        return con.execute(sql.format(**srcs, order_facts=order_facts)).df()

    return run


def test_order_sequence_codes_and_utm(brand_fixture):
    of = brand_fixture("order_facts").set_index("order_id")
    assert of.loc["o1", "order_seq"] == 1 and of.loc["o2", "order_seq"] == 2
    assert of.loc["o1", "is_first_order"] == 1 and of.loc["o2", "is_first_order"] == 0
    assert pd.isna(of.loc["o6", "order_seq"]) and pd.isna(of.loc["o6", "is_first_order"])  # anonymous
    assert of.loc["o1", "order_has_discount_code"] == 1 and of.loc["o3", "order_has_discount_code"] == 0
    assert of.loc["o1", "discount_code"] == "GG100" and of.loc["o1", "utm_source"] == "ig"
    assert of.loc["o1", "net_sales_inr"] == 150.0 and of.loc["o1", "lines"] == 2
    assert (of.loc["o1", "sales_channel"], of.loc["o2", "sales_channel"]) == ("GoKwik checkout", "Online Store")
    assert pd.isna(of.loc["o3", "sales_channel"])  # not in fact_order: unknown, never guessed
    # txn_id repeats the order id: the key sales_line_to_order_facts joins on
    assert (of.index == of["txn_id"]).all()


def test_a_discount_code_is_one_code_whatever_its_case(tmp_path):
    # PilotStore J20 (4-Oct-2026): Shopify matches codes case-insensitively, so
    # "PilotStore100" and "PILOTSTORE100" are one code — named by its commonest
    # spelling — never two rows that split its orders (6 + 2).
    run = _brand_facts(tmp_path, extra_lines=[
        ("o7", "2026-02-01", 10, "c4", "v1a", 1, 100.0, 10.0),
        ("o8", "2026-02-02", 10, "c5", "v1a", 1, 100.0, 10.0),
        ("o9", "2026-02-03", 10, "c6", "v1a", 1, 100.0, 10.0),
        ("o10", "2026-02-04", 10, "c7", "v1a", 1, 100.0, 10.0),
    ], extra_orders=[("o7", "2026-02-01 10:00"), ("o8", "2026-02-02 10:00"), ("o9", "2026-02-03 10:00"),
                     ("o10", "2026-02-04 10:00")],
       extra_codes=["PilotStore100", " PILOTSTORE100", "PILOTSTORE100", "gg100"])
    of = run("order_facts").set_index("order_id")
    assert of.loc[["o7", "o8", "o9"], "discount_code"].tolist() == ["PILOTSTORE100"] * 3
    # a tie (GG100 once, gg100 once) goes to the spelling that sorts first
    assert of.loc["o10", "discount_code"] == "GG100" and of.loc["o1", "discount_code"] == "GG100"
    cf = run("customer_facts").set_index("customer_id")
    assert cf.loc["c4", "first_order_discount_code"] == "PILOTSTORE100"


def test_first_order_category_is_the_highest_total_category_not_the_largest_line(tmp_path):
    # founder decision (4-Oct-2026): the category with the highest TOTAL net
    # sales across the first order's lines wins — two Cards lines (70 + 70 =
    # 140) outweigh the single biggest line (Kit, 120). Reverts ac91e9e5.
    run = _brand_facts(tmp_path, extra_lines=[
        ("o7", "2026-02-01", 10, "c4", "v1a", 1, 120.0, 0.0),
        ("o7", "2026-02-01", 10, "c4", "v2", 1, 70.0, 0.0),
        ("o7", "2026-02-01", 10, "c4", "v3", 1, 70.0, 0.0),
        # a tie between category totals goes to the category name
        ("o8", "2026-02-02", 10, "c5", "v1a", 1, 60.0, 0.0),
        ("o8", "2026-02-02", 10, "c5", "v2", 1, 60.0, 0.0),
    ], extra_orders=[("o7", "2026-02-01 10:00"), ("o8", "2026-02-02 10:00")])
    cf = run("customer_facts").set_index("customer_id")
    assert cf.loc["c4", "first_order_category"] == "Cards"
    assert cf.loc["c5", "first_order_category"] == "Cards"


def test_customer_facts_first_order_and_censoring(brand_fixture):
    cf = brand_fixture("customer_facts").set_index("customer_id")
    c1, c2, c3 = cf.loc["c1"], cf.loc["c2"], cf.loc["c3"]
    assert (c1.first_order_id, c1.first_order_has_discount_code, c1.first_order_discount_code) == ("o1", 1, "GG100")
    assert (c1.first_order_utm_source, c1.first_order_category, c1.orders_count) == ("ig", "Kit", 2)
    assert c1.second_order_gap_days == 19
    assert (c1.repeat_within_30d, c1.repeat_within_60d) == (1, 1)
    assert c2.repeat_within_30d == 0 and pd.isna(c2.first_order_utm_source) and c2.first_order_has_discount_code == 0
    # c3: first order 11 days before the data end (2026-03-31) — every window is censored,
    # even though the second order already happened: NULL, never 1 or 0
    assert c3.days_observed == 11
    assert all(pd.isna(c3[f"repeat_within_{n}d"]) for n in (30, 60, 90, 180))
    assert "c-anonymous" not in cf.index and len(cf) == 3


def test_product_facts_roll_variants_up_and_censor_young_launches(brand_fixture):
    pf = brand_fixture("product_facts").set_index("product_id")
    kit = pf.loc["p1"]
    assert kit.product_title == "Kit" and kit.skus_sold == 2
    assert kit.product_units_to_date == 4  # v1a 1 + v1b 2 + v1a 1
    assert kit.product_units_first_30d == 3  # 2026-01-01 .. 2026-01-30
    assert str(pf.loc["p2", "product_launch_date"])[:10] == "2026-01-01"
    assert bool(kit.launch_is_history_start)


def test_a_relisted_title_is_not_a_launch(brand_fixture):
    # p3 re-lists "Card" (p2, first sold 2026-01-01) and first sells on 2026-03-31:
    # it shares the title's launch and first-30-day window, so it neither
    # "launches" in March nor adds a second window to the title's sum.
    pf = brand_fixture("product_facts").set_index("product_id")
    assert str(pf.loc["p3", "product_launch_date"])[:10] == "2026-01-01"
    assert pf.loc["p3", "product_units_first_30d"] == 0 and pf.loc["p3", "product_units_to_date"] == 1
    card = pf[pf.product_title == "Card"]
    assert card.product_units_first_30d.sum() == 2  # c1 o1 + c2 o3, both in January


def test_launch_is_the_first_sale_in_the_data_never_the_listing_date(tmp_path):
    """Founder decision, 7-Oct-2026: a product's launch is its title's first sale in the data we
    have. A listing date before the first sale is not read, and a listed product that never sold
    has no launch and no row. History runs 2026-01-01 .. 2026-03-31."""
    lines = pd.DataFrame([("o0", "2026-01-01", "s0", 1, 10.0), ("o1", "2026-03-31", "s0", 1, 10.0),
                          ("a1", "2026-02-10", "sa", 2, 20.0),   # listed 1 Feb, first sold 10 Feb
                          ("b1", "2026-02-20", "sb2", 1, 10.0),  # a re-listed title: "Bee" first sold 15 Feb
                          ("b2", "2026-02-15", "sb1", 1, 10.0)],
                         columns=["txn_id", "date", "sku_id", "qty", "net_sales_inr"])
    lines["date"] = pd.to_datetime(lines["date"]).dt.date
    sku = pd.DataFrame([("s0", "p0", "Old", "2025-06-01"), ("sa", "pa", "Ant", "2026-02-01"),
                        ("sb1", "pb1", "Bee", "2026-01-05"), ("sb2", "pb2", "Bee", "2026-01-05"),
                        ("sn", "pn", "Never", "2026-02-01")],  # listed, never sold
                       columns=["sku_id", "product_id", "product_title", "launch_date"])
    sku["category"] = sku["category_std"] = "Kits"
    sku["is_current"], sku["product_image"], sku["product_status"], sku["list_price"] = True, None, "active", 10.0
    srcs = {"sales_line": _write(lines, tmp_path / "sl.parquet"), "dim_sku": _write(sku, tmp_path / "sku.parquet")}
    pf = duckdb.connect().execute(semantic_sql.text("product_facts").format(**srcs)).df().set_index("product_id")
    launch = {k: str(v)[:10] for k, v in pf["product_launch_date"].items()}
    assert launch == {"p0": "2026-01-01", "pa": "2026-02-10", "pb1": "2026-02-15", "pb2": "2026-02-15"}
    assert "pn" not in pf.index  # never sold: no launch
    assert bool(pf.loc["p0", "launch_is_history_start"]) and not pf.loc["pa", "launch_is_history_start"]


def test_title_merge_folds_an_exact_relisting_never_a_plural(tmp_path):
    """Founder decision, 7-Oct-2026: the title merge only merges exact relistings (case, spacing
    and punctuation alone). "Pixel Characters" (first sold 31 Jan) and "Pixel Character" (first
    sold 24 Feb) stay two products with two launches; "Card" / "card -" relisted is one title
    and launches once, on its earliest first sale."""
    sku = pd.DataFrame([("s1", "p1", "Pixel Characters"), ("s2", "p2", "Pixel Character"),
                        ("s3", "p3", "Card"), ("s4", "p4", "Card"), ("s5", "p5", "card -")],
                       columns=["sku_id", "product_id", "product_title"])
    sku["is_current"] = True
    notes = derived_facts.merge_title_variants(sku)
    assert list(sku["product_title"]) == ["Pixel Characters", "Pixel Character", "Card", "Card", "Card"]
    assert notes == ["'Card' <- ['Card', 'card -']"]
    assert derived_facts.title_key("Pixel Characters") != derived_facts.title_key("Pixel Character")
    lines = pd.DataFrame([("o1", "2026-01-31", "s1", 1, 10.0), ("o2", "2026-02-24", "s2", 1, 10.0),
                          ("o3", "2026-01-10", "s3", 1, 10.0), ("o4", "2026-03-01", "s5", 1, 10.0)],
                         columns=["txn_id", "date", "sku_id", "qty", "net_sales_inr"])
    lines["date"] = pd.to_datetime(lines["date"]).dt.date
    sku["launch_date"], sku["category"], sku["category_std"] = None, "Kits", "Kits"
    sku["product_image"], sku["product_status"], sku["list_price"] = None, "active", 10.0
    srcs = {"sales_line": _write(lines, tmp_path / "sl.parquet"), "dim_sku": _write(sku, tmp_path / "sku.parquet")}
    pf = duckdb.connect().execute(semantic_sql.text("product_facts").format(**srcs)).df()
    launch = pf.groupby("product_title")["product_launch_date"].min().map(lambda v: str(v)[:10]).to_dict()
    assert launch == {"Pixel Characters": "2026-01-31", "Pixel Character": "2026-02-24", "Card": "2026-01-10"}
    assert pf.loc[pf.product_title == "Card", "product_launch_date"].nunique() == 1


def _portfolio(tmp_path):
    """Ten launches with first-30-day units 0..9 (product k sells k units on its launch day),
    a listed product that stopped selling (pd), a draft that stopped (pz) and a young launch
    (py). History runs 2026-01-01 .. 2026-06-25; launches from 2026-02-01."""
    rows, skus = [], []
    for k in range(10):
        launch = f"2026-02-{k + 1:02d}"
        rows.append((f"o{k}", launch, f"s{k}", k if k else 1, 100.0))
        if k == 0:
            rows[-1] = (f"o{k}", launch, f"s{k}", 0, 0.0)  # a zero-qty line: launched, sold nothing
        rows.append((f"r{k}", "2026-06-20", f"s{k}", 1, 100.0))  # every launch still sells lately
        skus.append((f"s{k}", f"p{k}", f"Launch {k}", "Kits", "active", 100.0 * (k + 1)))
    rows += [("h0", "2026-01-01", "sh", 1, 10.0),  # history start: left-censored
             ("d0", "2026-01-10", "sd", 5, 500.0),  # listed, last sale 10 Jan: dormant at 30 Jun
             ("z0", "2026-01-12", "sz", 5, 500.0),  # draft, last sale 12 Jan: NOT dormant
             ("y0", "2026-06-25", "sy", 3, 300.0)]  # young: 6 days on sale
    skus += [("sh", "ph", "Old", "Cards", "active", 50.0), ("sd", "pd", "Stopped", "Cards", "active", 50.0),
             ("sz", "pz", "Hidden", "Cards", "draft", 50.0), ("sy", "py", "Young", "Cards", "active", 50.0)]
    lines = pd.DataFrame(rows, columns=["txn_id", "date", "sku_id", "qty", "net_sales_inr"])
    lines["date"] = pd.to_datetime(lines["date"]).dt.date
    sku = pd.DataFrame(skus, columns=["sku_id", "product_id", "product_title", "category", "product_status",
                                      "list_price"])
    sku["category_std"], sku["is_current"], sku["product_image"], sku["launch_date"] = sku.category, True, None, None
    srcs = {"sales_line": _write(lines, tmp_path / "sl.parquet"), "dim_sku": _write(sku, tmp_path / "sku.parquet")}
    sql = semantic_sql.text("product_facts")
    return duckdb.connect().execute(sql.format(**srcs)).df().set_index("product_id")


def test_launch_outcome_is_relative_to_the_brand(tmp_path):
    pf = _portfolio(tmp_path)
    scored = pf[pf.launch_outcome.notna()]
    # the ten February launches plus "Stopped" and "Hidden" (January) have a full 30 days;
    # "Old" is left-censored and "Young" too young: neither is scored
    assert pd.isna(pf.loc["ph", "launch_outcome"]) and pd.isna(pf.loc["py", "launch_outcome"])
    assert pd.isna(pf.loc["py", "is_launch_hit"])
    hit_cut = pf.launch_hit_threshold_units.iloc[0]
    dud_cut = pf.launch_dud_threshold_units.iloc[0]
    assert hit_cut > dud_cut
    assert set(scored[scored.product_units_first_30d >= hit_cut].launch_outcome) == {"hit"}
    assert set(scored[scored.product_units_first_30d <= dud_cut].launch_outcome) == {"dud"}
    assert ((scored.is_launch_hit == 1) == (scored.launch_outcome == "hit")).all()
    assert ((scored.is_launch_dud == 1) == (scored.launch_outcome == "dud")).all()
    # hits = the head launches carrying half the launch units: 9+8+7+6 = 30 of 55
    assert hit_cut == 6 and scored.is_launch_hit.sum() == 4


def test_first_14_days_and_price_bands(tmp_path):
    pf = _portfolio(tmp_path)
    assert pf.loc["p5", "product_units_first_14d"] == 5  # launch-day units; the June sale is later
    assert pd.isna(pf.loc["py", "product_units_first_14d"])  # 6 days on sale
    bands = pf.price_band.dropna()
    assert bands.str.match(r"^Q[1-4] ").all() and bands.nunique() == 4
    assert pf.loc["p9", "price_band"].startswith("Q4")  # the dearest product


def test_dormant_needs_a_listed_product_with_no_recent_sales(tmp_path):
    pf = _portfolio(tmp_path)
    assert pf.loc["pd", "is_dormant"] == 1 and pf.loc["pd", "units_last_90d"] == 0
    assert pf.loc["pz", "is_dormant"] == 0 and pf.loc["pz", "product_status"] == "draft"  # not on sale
    assert pf.loc["py", "is_dormant"] == 0  # too young to call
    assert pf.loc["p3", "is_dormant"] == 0  # still selling
    assert pf.loc["pd", "days_since_last_sale"] == 166  # 10 Jan -> 25 Jun, the last day of data


@legacy
def test_ensure_adds_missing_brand_columns_as_null():
    # legacy fact_order_line has no discount_code / utm columns: they arrive as NULL
    assert "CAST(NULL AS VARCHAR) AS discount_code" in derived_facts.statement("order_facts")


# ── standard columns and the brand's dimension_mappings (4-Oct-2026) ─────────
def test_dimension_mappings_override_the_standard_column_by_a_source_column():
    df = pd.DataFrame({
        "category": ["Stationary", "Notebooks", "Bottle", None],
        "category_std": ["Stationary", "Notebooks", "Bottle", None],
        "product_title": ["Pen", "Diary", "Sip", "X"],
        "sku_family": ["Pen", "Diary", "Sip", "X"],
    })
    notes = derived_facts.apply_dimension_mappings(df, {
        "dim_sku.category_std": {"by": "category", "map": {"Stationary": "Stationery", "Notebooks": "Stationery"}},
        "dim_sku.sku_family": {"by": "sku_family", "map": {"Pen": "Writing"}},   # by == target: refused
        "dim_customer.segment": {"by": "x", "map": {}},                          # another table: ignored
    })
    as_list = lambda s: s.astype(object).where(s.notna(), None).tolist()  # noqa: E731
    assert as_list(df["category_std"]) == ["Stationery", "Stationery", "Bottle", None]
    assert as_list(df["sku_family"]) == ["Pen", "Diary", "Sip", "X"]
    assert any("2 rows mapped" in n for n in notes) and any("skipped" in n for n in notes)
    # idempotent: the same mapping applied again changes nothing
    before = df["category_std"].tolist()
    derived_facts.apply_dimension_mappings(df, {"dim_sku.category_std": {"by": "category", "map": {"Stationary": "Stationery", "Notebooks": "Stationery"}}})
    assert df["category_std"].tolist() == before


def test_overlay_mappings_are_read_from_the_brand_folder(tmp_path):
    import json

    (tmp_path / "v3").mkdir()
    f = tmp_path / "v3" / "dim_sku.parquet"
    assert derived_facts._overlay_mappings(f) == {}  # no overlay (legacy data/ has none)
    (tmp_path / "semantic_overlay.json").write_text(json.dumps({
        "version": 1, "dimension_mappings": {"dim_sku.category_std": {"by": "category", "map": {"a": "b"}}}}))
    assert derived_facts._overlay_mappings(f)["dim_sku.category_std"]["map"] == {"a": "b"}


@legacy
def test_legacy_standard_columns_equal_the_existing_ones():
    # Legacy: category_std = category and sku_family = product_title — nothing changes.
    sku = derived_facts.build_dim_sku()
    assert (sku["category_std"].astype(object) == sku["category"].astype(object)).all()
    assert (sku["sku_family"].astype(object) == sku["product_title"].astype(object)).all()
    assert "category_std" in derived_facts.statement("customer_facts")
