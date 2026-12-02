"""B9 (7-Oct-2026): the measures Ask's composer kept hand-writing as custom formulas,
registered (metrics/first_order.py, launch_pace.py, peak_week.py, basket.aov_basket_mix,
order_facts.sales_channel). One test per metric over a COPY of the PilotStore brand folder
(never the folder itself; skipped when it is not on this machine), with dim_sku,
customer_facts and product_facts rebuilt by this branch's code.

Truth (DuckDB over the canonical export, no Munim code; data to Thu 1 Oct 2026):
C:/mw-acc/eval/ask-munim/runs/2026-10-06-accuracy/truth/ — truth.json (s2, s7, j3, j5) and
join-bank-truth-2026-10-01-conv.json (J9, J11, J13; Munim's conventions on).

    python -m pytest tests/test_composer_metrics.py -q
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

PILOTSTORE = Path(os.environ.get("PILOTSTORE_BRAND_DIR", "C:/munim-brands-p5/t_pilot"))

_PROBE = r'''
import json
from fastapi.testclient import TestClient
import main
c = TestClient(main.app)
def reg(fn, **kw):
    r = c.post("/data/metric", json={"spec": {"kind": "registry", "fn": fn}, **kw})
    return {"code": r.status_code, **r.json()}
socks = {"column": "category", "op": "eq", "value": "Socks"}
out = {
  "j5": reg("spend_per_customer_60d", dimension=["first_order_discount_code"]),
  "j5_min50": reg("spend_per_customer_60d", dimension=["first_order_discount_code"],
                  filters=[{"column": "min_customers", "op": "gte", "value": 100}]),
  "j3": reg("repeat_rate_by_first_product", dimension=["product_title"]),
  "j13": reg("repeat_order_unit_share", dimension=["product_title"]),
  "j11": reg("days_to_n_units", dimension=["product_title"], dateRange={"lastNDays": 90}),
  "j11_n500": reg("days_to_n_units", filters=[{"column": "n_units", "op": "eq", "value": 500}], dateRange={"lastNDays": 90}),
  "s7": reg("peak_week", dateRange={"start": "2026-08-01", "end": "2026-08-31"}),
  "s7_orders": reg("peak_week", dateRange={"start": "2026-08-01", "end": "2026-08-31"},
                   filters=[{"column": "rank_by", "op": "eq", "value": "orders"}]),
  "s7_short": reg("peak_week", dateRange={"start": "2026-08-01", "end": "2026-08-04"}),
  "j9": reg("aov_basket_mix", filters=[socks, {"column": "with_category", "op": "eq", "value": "DIY kit"}]),
  "j9_no_partner": reg("aov_basket_mix", filters=[socks]),
  "j9_no_anchor": reg("aov_basket_mix", filters=[{"column": "with_category", "op": "eq", "value": "DIY kit"}]),
  "s2": c.post("/data/metric", json={"spec": {"kind": "simple", "table": "order_facts", "aggregation": "AVG",
               "column": "net_sales_inr"}, "dimension": ["sales_channel"], "dateRange": {"lastNDays": 30}}).json(),
  "s2_orders": c.post("/data/metric", json={"spec": {"kind": "simple", "table": "order_facts", "aggregation": "COUNT_DISTINCT",
               "column": "order_id"}, "dimension": ["sales_channel"], "dateRange": {"lastNDays": 30}}).json(),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def web(tmp_path_factory):
    if not (PILOTSTORE / "v3" / "dim_sku.parquet").exists():
        pytest.skip(f"PilotStore brand folder not on this machine ({PILOTSTORE})")
    root = tmp_path_factory.mktemp("b9") / "t_pilot"
    shutil.copytree(PILOTSTORE, root)
    for only in ("dim_sku", "customer_facts", "product_facts"):
        r = subprocess.run([sys.executable, "scripts/build_derived.py", "--dir", str(root / "v3"), "--only", only],
                           cwd=str(_SERVICE), capture_output=True, text=True, timeout=900, encoding="utf-8")
        assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
    return root


@pytest.fixture(scope="module")
def probe(web):
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(web), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env, capture_output=True,
                       text=True, timeout=900, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


def _rows(res):
    assert res["code"] == 200, res
    return res["series"]


# ── J5: 60-day spend per customer by first-order code, with the no-code baseline ──
def test_j5_spend_per_customer_60d(probe):
    rows = {r["first_order_discount_code"]: r for r in _rows(probe["j5"])}
    gg = rows["GG100"]
    # truth j5 "all": GG100 324 customers, Rs 1,584.15; matured: 207, Rs 1,599.29
    assert (gg["customers"], gg["value"]) == (324, pytest.approx(1584.15, abs=0.01))
    assert (gg["customers_full_60d"], gg["value_full_60d"]) == (207, pytest.approx(1599.29, abs=0.01))
    assert gg["avg_first_order_net"] == pytest.approx(1504.62, abs=0.01) and gg["second_order_60d"] == 21
    # AUGUST100 114 / 1,227.25; DIY100 79 / 906.28 (truth's spelling is upper case)
    assert {k.upper(): (r["customers"], r["value"]) for k, r in rows.items()}["AUGUST100"] == (114, pytest.approx(1227.25, abs=0.01))
    assert (rows["DIY100"]["customers"], rows["DIY100"]["value"]) == (79, pytest.approx(906.28, abs=0.01))
    # the baseline: no-code customers watched 60 days, truth 3,258 at Rs 573.39 (truth counts the
    # 60 days in elapsed hours, Munim in calendar days: within a rupee)
    base = rows["(no code)"]
    assert base["is_baseline"] is True and base["customers_full_60d"] == 3258
    assert base["value_full_60d"] == pytest.approx(573.39, abs=1.0)
    # ranked per customer, GG100 first; small codes left out and counted
    assert _rows(probe["j5"])[0]["first_order_discount_code"] == "GG100"
    assert all(r["customers"] >= 10 or r["is_baseline"] for r in rows.values())
    assert gg["groups_below_min_base"] > 0


def test_j5_min_base_keeps_the_baseline(probe):
    rows = _rows(probe["j5_min50"])
    assert [r["first_order_discount_code"] for r in rows] == ["GG100", "August100", "(no code)"]
    assert rows[0]["min_customers"] == 100


# ── J3: repeat rate by first-order product, minimum 30 customers ─────────────
def test_j3_repeat_rate_by_first_product(probe):
    rows = _rows(probe["j3"])
    top = [(r["product_title"], r["customers"], r["repeat_customers"], r["value"]) for r in rows[:5]]
    assert top == [("DIY Shop", 39, 7, 17.95), ("Greeting card - Birthday", 41, 7, 17.07),
                   ("DIY 3D Bouquet", 30, 5, 16.67), ("Bearista Cup (Bear cup)", 66, 10, 15.15),
                   ("DIY Block Set TV", 47, 7, 14.89)]
    by = {r["product_title"]: r for r in rows}
    # truth: Marine Life 61 of 955 first-order customers came back (6.39%), store 5.08%
    assert (by["DIY Kit - Marine Life"]["customers"], by["DIY Kit - Marine Life"]["repeat_customers"]) == (955, 61)
    assert rows[0]["store_repeat_rate"] == pytest.approx(5.08, abs=0.01)
    assert min(r["customers"] for r in rows) >= 30 and rows[0]["min_customers"] == 30


# ── J13: share of a product's units in repeat orders ─────────────────────────
def test_j13_repeat_order_unit_share(probe):
    rows = _rows(probe["j13"])
    by = {r["product_title"]: r for r in rows}
    # truth (conv): store 7.35%; Sheet Mask 24.17% of 120, Bookmark Van Gogh 23.19% of 138,
    # Diamond GP 11.88%, Marine Life 10.59% of 1,728; Candle 2.16%, Socks - Sushi 2.43%
    assert rows[0]["store_value"] == pytest.approx(7.35, abs=0.01)
    assert (rows[0]["product_title"], rows[0]["units"], rows[0]["value"]) == ("Korean Facial Sheet Mask", 120, 24.17)
    assert (by["Metal Bookmark Van Gogh"]["units"], by["Metal Bookmark Van Gogh"]["value"]) == (138, 23.19)
    assert by["Diamond Painting Kit GP"]["value"] == 11.88
    assert (by["DIY Kit - Marine Life"]["units"], by["DIY Kit - Marine Life"]["value"]) == (1728, 10.59)
    assert by["Candle - There for you"]["value"] == 2.16 and by["Socks - Sushi"]["value"] == 2.43
    # the two Pixel titles are two rows (exact-relisting merge, 7-Oct-2026): truth Characters
    # 13.47% of 787, Character 8.33% of 1,416 (the merged row read 10.17% of 2,203)
    assert (by["DIY Pixel Characters"]["units"], by["DIY Pixel Characters"]["value"]) == (787, 13.47)
    assert (by["DIY Pixel Character"]["units"], by["DIY Pixel Character"]["value"]) == (1416, 8.33)
    assert rows[-1]["leans"] == "first-time" and rows[0]["leans"] == "repeat"
    assert min(r["units"] for r in rows) >= 100


# ── J11: days from launch to 100 units ───────────────────────────────────────
def test_j11_days_to_100_units(probe):
    rows = _rows(probe["j11"])
    by = {r["product_title"]: r for r in rows}
    # launch = the title's first sale in the data we have (founder decision, 7-Oct-2026).
    # truth J11_by_first_sale_window: Spider Man 7, Super Hero 8, Anime 9, Pixel Character 9, Chibi CP 10,
    # HP Chibi 21, Bookmark Van Gogh 29, Diamond GP 54, Socks - Starry Night 71 (days from first sale).
    # The title merge only merges exact relistings (founder decision, 7-Oct-2026): "DIY Pixel
    # Character" (first sale 24 Jul) is not folded into "DIY Pixel Characters" (31 May).
    assert [r["product_title"] for r in rows] == ["DIY Block Set Spider Man", "DIY Block Set Super Hero",
                                                  "DIY Block set Anime", "DIY Pixel Character", "Jigsaw Puzzle Chibi CP",
                                                  "Jigsaw Puzzle HP Chibi", "Metal Bookmark Van Gogh",
                                                  "Diamond Painting Kit GP", "Socks - Starry Night"]
    assert (by["DIY Pixel Character"]["launch_date"], by["DIY Pixel Character"]["reached_on"]) == ("2026-07-24", "2026-08-02")
    for title, days in (("DIY Block Set Spider Man", 7), ("DIY Block Set Super Hero", 8), ("DIY Block set Anime", 9),
                        ("DIY Pixel Character", 9),
                        ("Jigsaw Puzzle Chibi CP", 10), ("Jigsaw Puzzle HP Chibi", 21), ("Metal Bookmark Van Gogh", 29),
                        ("Diamond Painting Kit GP", 54), ("Socks - Starry Night", 71)):
        assert by[title]["value"] == days, title
    # listed 14 Jul, first sold 15 Jul: the launch is the first sale, never the listing date
    hp = by["Jigsaw Puzzle HP Chibi"]
    assert (hp["launch_date"], hp["value"]) == ("2026-07-15", 21)
    assert not {"launch_basis", "first_sale_date", "days_from_first_sale"} & set(hp)
    assert by["Socks - Starry Night"]["reached_on"] == "2026-09-29"
    assert rows[0]["not_reached"] == rows[0]["launches_in_window"] - len(rows)


def test_j11_other_targets(probe):
    rows = _rows(probe["j11_n500"])
    assert rows and all(r["n_units"] == 500 for r in rows)
    assert [r["value"] for r in rows] == sorted(r["value"] for r in rows)
    assert {"DIY Block Set Super Hero", "DIY Block set Anime"} <= {r["product_title"] for r in rows}


# ── s7: the peak week in August, both readings ───────────────────────────────
def test_s7_peak_week(probe):
    rows = {r["reading"]: r for r in _rows(probe["s7"])}
    roll, cal = rows["best_7_days"], rows["best_mon_sun_week"]
    # truth: best rolling 7 days 19-25 Aug Rs 3,65,310.27; Mon-Sun weeks wholly in August:
    # 17-23 Aug Rs 3,47,238.39 (peak) ahead of 10-16 Aug Rs 3,41,551.67 (daily totals are stored rounded)
    assert (roll["start"], roll["end"]) == ("2026-08-19", "2026-08-25")
    assert roll["value"] == pytest.approx(365310.27, abs=7)
    assert (cal["start"], cal["end"], cal["weeks_compared"]) == ("2026-08-17", "2026-08-23", 4)
    assert cal["value"] == pytest.approx(347238.39, abs=7) and cal["orders"] == 641
    assert (cal["runner_up_start"], cal["runner_up_value"]) == ("2026-08-10", pytest.approx(341551.67, abs=7))


def test_s7_rank_by_orders_and_a_period_too_short(probe):
    cal = {r["reading"]: r for r in _rows(probe["s7_orders"])}["best_mon_sun_week"]
    assert cal["rank_by"] == "orders" and cal["start"] == "2026-08-10" and cal["value"] == 698
    short = probe["s7_short"]
    assert short["status"] == "NOT_COMPUTABLE" and "shorter than a week" in short["reason"]


# ── J9: socks-only orders vs socks + DIY kit ─────────────────────────────────
def test_j9_aov_basket_mix(probe):
    rows = {r["group"]: r for r in _rows(probe["j9"])}
    only, with_y = rows["Socks only"], rows["Socks + DIY kit"]
    # truth J9: socks-only 281 orders Rs 455.69; socks + DIY kit 162 orders Rs 810.58 (+Rs 355);
    # socks + any other category 302 orders Rs 895.60
    assert (only["orders"], only["value"]) == (281, 455.69)
    assert (with_y["orders"], with_y["value"]) == (162, 810.58)
    assert with_y["gap_inr"] == pytest.approx(354.89, abs=0.01) and with_y["mix_orders_are"] == "larger"
    anything = rows["Socks + anything else"]
    assert (anything["orders"], anything["value"]) == (302, 895.6)
    assert rows["Socks + other, no DIY kit"]["orders"] == 302 - 162


def test_j9_without_a_partner_and_without_an_anchor(probe):
    groups = [r["group"] for r in _rows(probe["j9_no_partner"])]
    assert groups == ["Socks only", "Socks + anything else"]
    assert probe["j9_no_anchor"]["status"] == "NOT_COMPUTABLE" and "anchor" in probe["j9_no_anchor"]["reason"]


# ── s2: order channel on order_facts ─────────────────────────────────────────
def test_s2_aov_by_sales_channel(probe):
    aov = {r["sales_channel"]: r["value"] for r in probe["s2"]["series"]}
    orders = {r["sales_channel"]: r["value"] for r in probe["s2_orders"]["series"]}
    # truth s2 last 30 days: GoKwik checkout Rs 455.21 on 3,234; Online Store Rs 507.00 on 27; Draft Orders 2
    assert aov["GoKwik checkout"] == pytest.approx(455.21, abs=0.01) and orders["GoKwik checkout"] == 3234
    assert aov["Online Store"] == pytest.approx(507.00, abs=0.01) and orders["Online Store"] == 27
    assert orders["Draft Orders"] == 2


# ── legacy: fact_order is optional ───────────────────────────────────────────
def test_order_facts_reads_no_channel_without_fact_order():
    import semantic_sql

    sql = semantic_sql._resolve("SELECT * FROM {no_such_table}", {}, {"no_such_table": {"order_id": "VARCHAR", "sales_channel": "VARCHAR"}})
    assert sql == "SELECT * FROM (SELECT CAST(NULL AS VARCHAR) AS order_id, CAST(NULL AS VARCHAR) AS sales_channel WHERE false)"
