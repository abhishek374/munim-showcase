"""Forecast accuracy (metrics/forecast_accuracy.py) — one computation for the
Sales Deep Dive tile (GET /data/v3/forecast/accuracy) and Ask's registry
metrics, in both modes.

1. The scoring rules on hand-made rows: WAPE, MAPE with zero-sale days left
   out and counted, bias sign, band, the naive benchmark; SKU grouping
   (top 10 / bottom 10 with 3+ selling days / rest, ties by sku_id).
2. Legacy (data/v3, forecast_engine.py's backtest rows): the tile and the registry return
   the same numbers, pinned here (the registry grid in scripts/goldens.py pins
   every window and dimension too). A change that moves them is deliberate.
3. Brand mode (MUNIM_BRAND_DIR): a small synthetic brand folder whose answers
   are worked out by hand below, through /data/metric and /data/v3 like the
   app calls them. V3_DIR is fixed at import, so this runs in a fresh process.

    python -m pytest tests/test_forecast_accuracy.py -q
"""
import json
import os
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

from metrics import forecast_accuracy as fa  # noqa: E402


# ── 1. the rules ─────────────────────────────────────────────────────────────
def test_scores_hand_computed():
    df = pd.DataFrame({
        "date": ["d1", "d2", "d3"],
        "f": [90.0, 110.0, 5.0], "a": [100.0, 100.0, 0.0], "naive": [80.0, 100.0, 10.0],
        # the band is in the SAME measure as f / a (net sales here), not units (4-Oct-2026)
        "fu": [9.0, 11.0, 1.0], "au": [10.0, 10.0, 0.0], "lo": [95.0, 101.0, 1.0], "hi": [105.0, 120.0, 2.0],
    })
    s = fa.scores(df)
    assert s["wape"] == pytest.approx((10 + 10 + 5) / 200 * 100, abs=0.01)   # 12.5
    assert s["mape"] == pytest.approx(10.0)                                  # (10% + 10%) / 2, d3 has no sales
    assert s["zeroDaysExcluded"] == 1
    assert s["bias"] == pytest.approx(5 / 200 * 100, abs=0.01)               # +2.5 = forecast too high
    assert s["naiveWape"] == pytest.approx((20 + 0 + 10) / 200 * 100, abs=0.01)
    assert s["band"] == pytest.approx(100 / 3, abs=0.01)                     # only d1 is inside its band
    assert s["days"] == 3


def test_sku_groups_top_bottom_rest():
    rows = []
    for i in range(30):   # sku s00 sells most; s20..s29 sell least
        rows.append({"sku_id": f"s{i:02d}", "abs_err": 1.0, "err": 0.0, "units": 10.0, "fcst": 10.0,
                     "net": 1000.0 - i * 10, "sale_days": 5})
    rows[29]["sale_days"] = 2          # too few selling days: never "bottom 10"
    rows[25]["net"] = rows[24]["net"]  # a tie: s24 ranks before s25 (sku_id)
    rows.append({"sku_id": "zz", "abs_err": 3.0, "err": 3.0, "units": 0.0, "fcst": 3.0, "net": 0.0, "sale_days": 0})
    g = fa.sku_groups(pd.DataFrame(rows)).set_index("sku_id")
    assert "zz" not in g.index                                   # forecast, never sold: no WAPE
    assert list(g[g.group == "top10"].index) == [f"s{i:02d}" for i in range(10)]
    bottom = set(g[g.group == "bottom10"].index)
    assert bottom == {f"s{i:02d}" for i in range(19, 29)}        # s29 has 2 selling days
    assert g.loc["s29", "group"] == "rest" and g.loc["s10", "group"] == "rest"
    assert g.loc["s00", "wape"] == pytest.approx(10.0)


def test_unsupported_slices_refuse():
    with pytest.raises(fa.MetricUnsupported):
        fa.forecast_wape(dimension=["category"])
    with pytest.raises(fa.MetricUnsupported):
        fa.forecast_sku_wape_median(filters=[{"column": "sku_group", "op": "eq", "value": "top5"}])


# ── 2. legacy ────────────────────────────────────────────────────────────────
@pytest.fixture(scope="module")
def legacy():
    if os.environ.get("MUNIM_BRAND_DIR"):
        pytest.skip("legacy pins need data/v3 (MUNIM_BRAND_DIR is set)")
    return fa.tile()


def test_legacy_tile_pins(legacy):
    # forecast_engine.py since 3-Oct-2026 (was LightGBM: 30-day WAPE 9.32, bias
    # -8.85, MAPE 7.56, 7-day 10.47, top-10 SKU median 8.74, from 2025-09-07)
    assert legacy["method"] == "munim-local-ensemble"
    assert legacy["anchor"] == "2026-08-08" and legacy["backtestFrom"] == "2025-03-15"
    w7, w30 = legacy["windows"]
    assert (w7["start"], w30["start"]) == ("2026-08-02", "2026-07-10")
    assert w30["network"]["wape"] == pytest.approx(4.73)
    assert w30["network"]["bias"] == pytest.approx(0.16)
    assert w30["network"]["mape"] == pytest.approx(4.3)
    assert w7["network"]["wape"] == pytest.approx(5.12)
    top = next(g for g in w30["sku"]["groups"] if g["group"] == "top10")
    assert top["median"] == pytest.approx(7.25)


def test_legacy_tile_and_registry_agree(legacy):
    import metric_registry

    w7, w30 = legacy["windows"]
    for fn, key in (("forecast_wape", "wape"), ("forecast_mape", "mape"), ("forecast_bias", "bias"),
                    ("forecast_band_coverage", "band"), ("naive_forecast_wape", "naiveWape")):
        assert metric_registry.run(fn)[0] == w30["network"][key], fn          # default window = 30 days
        assert metric_registry.run(fn, date_range={"lastNDays": 7})[0] == w7["network"][key], fn
    by_group, _ = metric_registry.run("forecast_sku_wape_median", dimension=["sku_group"])
    assert {r["sku_group"]: r["value"] for r in by_group} == {g["group"]: g["median"] for g in w30["sku"]["groups"]}
    p90, _ = metric_registry.run("forecast_sku_wape_p90", filters=[{"column": "sku_group", "op": "eq", "value": "top10"}],
                                 date_range={"lastNDays": 7})
    assert p90 == next(g["p90"] for g in w7["sku"]["groups"] if g["group"] == "top10")


# ── 3. brand mode ────────────────────────────────────────────────────────────
# k = days since 08-25. SKU A sells 10 units / ₹1,000 every day; SKU B one
# unit / ₹100 when k is even. Backtest from 09-01 (k = 7..36, 30 days, 15 of
# them with B): network forecast ₹1,000 / 10 units (band 9..11); SKU forecast
# A 10, B 0.5, C 0.2 a day (C never sells).
#   30 days: actual 31,500; |F-A| 100 on 15 days -> WAPE 4.76, bias -4.76;
#            MAPE (15 x 9.09% + 15 x 0) / 30 = 4.55; band 100%;
#            naive = actual 7 days earlier (B's parity flips) -> 3,000 / 31,500 = 9.52.
#   7 days (09-24..09-30, k 30..36, B on 4): actual 7,400 -> WAPE = 400 / 7,400 = 5.41.
#   SKU WAPE: A 0%, B 15 x 0.5 / 15 = 100% -> top10 median 50, p90 90; C is phantom (6 units).
#   Band (4-Oct-2026: scored in NET SALES, ₹900..1,050): the 15 days with B
#   (₹1,100) fall outside -> 50%. Scored in units (9..11) it would read 100%.
#   Orders (agg_trading_day.bills): 13 on days with B, 10 otherwise; forecast
#   10 (band 8..12). 30 days: actual 345, |F-A| 3 on 15 days -> WAPE 13.04,
#   bias -13.04, band 50%; naive (7 days earlier, parity flips) 90 / 345 = 26.09.
START, FROM, LAST = date(2026, 8, 25), date(2026, 9, 1), date(2026, 9, 30)


def _build(root: Path) -> Path:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    (root / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_fcst", "display_name": "Forecast Test", "short_name": "FT",
        "timezone": "Asia/Kolkata", "source": "shopify",
        "stores": [{"id": "web", "name": "Online store", "type": "online"}],
    }), encoding="utf-8")
    (root / "capabilities.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_fcst", "flags": {"has_forecast": True}, "metrics": {}, "tables": {},
    }), encoding="utf-8")
    days = [START + timedelta(days=i) for i in range((LAST - START).days + 1)]
    ssd = []
    for k, d in enumerate(days):
        ssd.append({"date": d, "store_id": "web", "sku_id": "A", "units": 10, "gross_sales_inr": 1000.0,
                    "discount_inr": 0.0, "net_sales_inr": 1000.0, "cogs_inr": None})
        if k % 2 == 0:
            ssd.append({"date": d, "store_id": "web", "sku_id": "B", "units": 1, "gross_sales_inr": 100.0,
                        "discount_inr": 0.0, "net_sales_inr": 100.0, "cogs_inr": None})
    pd.DataFrame(ssd).to_parquet(v3 / "sales_sku_day.parquet", index=False)
    bt = [d for d in days if d >= FROM]
    fwd = [LAST + timedelta(days=i) for i in range(1, 8)]
    net = [{"date": d, "horizon": h, "forecast_units": 10.0, "forecast_net_sales_inr": 1000.0,
            "lower_80_units": 9.0, "upper_80_units": 11.0,
            "lower_80_net_sales_inr": 900.0, "upper_80_net_sales_inr": 1050.0,
            "forecast_orders": 10.0, "lower_80_orders": 8.0, "upper_80_orders": 12.0}
           for h, ds in (("backtest", bt), ("forward", fwd)) for d in ds]
    pd.DataFrame(net).to_parquet(v3 / "forecast_network_day.parquet", index=False)
    pd.DataFrame([{**r, "store_id": "web"} for r in net]).to_parquet(v3 / "forecast_store_day.parquet", index=False)
    sku = [{"date": d, "store_id": "web", "sku_id": s, "horizon": "backtest", "forecast_units": u,
            "lower_80_units": u, "upper_80_units": u, "forecast_net_sales_inr": u * 100,
            "method": "seasonal_naive_weekday_median", "model_version": "d2c-expected-1",
            "price_source": "trailing_28d_share"}
           for d in bt for s, u in (("A", 10.0), ("B", 0.5), ("C", 0.2))]
    pd.DataFrame(sku).to_parquet(v3 / "forecast_sku_day.parquet", index=False)
    atd = []
    for k, d in enumerate(days):
        for sid, grain in (("NETWORK", "network"), ("web", "store")):
            atd.append({"date": d, "store_id": sid, "grain_level": grain,
                        "net_sales_inr": 1100 if k % 2 == 0 else 1000, "bills": 13 if k % 2 == 0 else 10})
    pd.DataFrame(atd).to_parquet(v3 / "agg_trading_day.parquet", index=False)
    return root


_PROBE = r'''
import json
from fastapi.testclient import TestClient
import main

c = TestClient(main.app)
def metric(fn, dr=None, dims=None, filters=None):
    body = {"spec": {"kind": "registry", "fn": fn}}
    if dr is not None: body["dateRange"] = dr
    if dims: body["dimension"] = dims
    if filters: body["filters"] = filters
    r = c.post("/data/metric", json=body)
    return {"code": r.status_code, **r.json()}

out = {
  "tile": c.get("/data/v3/forecast/accuracy").json(),
  "wape": metric("forecast_wape"),
  "wape7": metric("forecast_wape", {"lastNDays": 7}),
  "wape90": metric("forecast_wape", {"lastNDays": 90}),
  "wape_store": metric("forecast_wape", {"lastNDays": 30}, ["store_id"]),
  "bias": metric("forecast_bias"),
  "naive": metric("naive_forecast_wape"),
  "sku_median": metric("forecast_sku_wape_median", None, ["sku_group"]),
  "bad_dim": metric("forecast_wape", None, ["category"]),
  "band": metric("forecast_band_coverage"),
  "o_wape": metric("forecast_orders_wape"),
  "o_bias": metric("forecast_orders_bias"),
  "o_band": metric("forecast_orders_band_coverage"),
  "o_naive": metric("naive_orders_wape"),
  "o_wape_store": metric("forecast_orders_wape", {"lastNDays": 30}, ["store_id"]),
  "o_fcst": metric("forecast_orders"),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def brand(tmp_path_factory):
    root = _build(tmp_path_factory.mktemp("brand"))
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    line = next(l for l in r.stdout.splitlines() if l.startswith("@@"))
    return json.loads(line[2:])


def test_brand_tile_hand_computed(brand):
    t = brand["tile"]
    assert t["method"] == "seasonal_naive_weekday_median"
    assert t["anchor"] == "2026-09-30" and t["backtestFrom"] == "2026-09-01"
    w7, w30 = t["windows"]
    n = w30["network"]
    assert n["days"] == 30 and n["actual"] == 31500
    assert n["wape"] == pytest.approx(4.76) and n["bias"] == pytest.approx(-4.76)
    assert n["mape"] == pytest.approx(4.55) and n["zeroDaysExcluded"] == 0
    assert n["band"] == pytest.approx(50.0) and n["naiveWape"] == pytest.approx(9.52)
    assert w7["start"] == "2026-09-24" and w7["network"]["wape"] == pytest.approx(5.41)
    sku = w30["sku"]
    assert sku["skusSold"] == 2 and sku["phantomSkus"] == 1 and sku["phantomUnits"] == pytest.approx(6.0)
    top = next(g for g in sku["groups"] if g["group"] == "top10")
    assert (top["skus"], top["median"], top["p90"]) == (2, 50.0, 90.0)
    assert next(g for g in sku["groups"] if g["group"] == "bottom10")["skus"] == 0


def test_brand_registry_matches_tile(brand):
    n30 = brand["tile"]["windows"][1]["network"]
    assert brand["wape"]["value"] == n30["wape"]
    assert brand["wape7"]["value"] == brand["tile"]["windows"][0]["network"]["wape"]
    assert brand["bias"]["value"] == n30["bias"] and brand["naive"]["value"] == n30["naiveWape"]
    assert brand["wape_store"]["code"] == 200


def test_brand_window_is_clamped_and_echoed(brand):
    r = brand["wape90"]
    assert r["value"] == brand["wape"]["value"]          # only 30 days of backtest exist
    assert "clampedToCoverage" in json.dumps(r)


def test_brand_sku_groups_and_refusal(brand):
    assert brand["sku_median"]["code"] == 200
    assert "category" in json.dumps(brand["bad_dim"]) and brand["bad_dim"].get("value") is None


def test_brand_band_is_scored_in_net_sales(brand):
    """4-Oct-2026: the window table scored the band on units and the days-ahead
    table on net sales (30 days: 87% vs 83%). Both are net sales now."""
    assert brand["band"]["value"] == pytest.approx(50.0)
    assert brand["band"]["value"] == brand["tile"]["windows"][1]["network"]["band"]


def test_brand_orders_accuracy_hand_computed(brand):
    o = brand["tile"]["windows"][1]["orders"]
    assert o["actual"] == 345 and o["days"] == 30
    assert o["wape"] == pytest.approx(13.04) and o["bias"] == pytest.approx(-13.04)
    assert o["band"] == pytest.approx(50.0) and o["naiveWape"] == pytest.approx(26.09)
    assert brand["o_wape"]["value"] == o["wape"] and brand["o_bias"]["value"] == o["bias"]
    assert brand["o_band"]["value"] == o["band"] and brand["o_naive"]["value"] == o["naiveWape"]
    assert brand["o_wape_store"]["series"] == [{"store_id": "web", "value": o["wape"]}]
    assert brand["o_fcst"]["value"] == pytest.approx(70.0)       # 7 forward days x 10 orders
