"""The orders and AOV forecast (4-Oct-2026): forecast_engine.py forecasts
orders per store and for the network, and the network's AOV, with the same
ensemble; derived_forecast.py publishes them beside net sales; the monthly
forecast carries expected orders. On the synthetic folder of
test_forecast_engine.py with footfall bills added, plus one check on the
legacy data/v3 that the engine's order count IS agg_trading_day.bills.

    python -m pytest tests/test_forecast_orders.py -q
"""
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
_TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_TESTS))

import derived_forecast  # noqa: E402
import forecast_engine as fe  # noqa: E402
import forecast_monthly as fm  # noqa: E402
import test_forecast_engine as tfe  # noqa: E402  (the synthetic folder; its tests are not re-collected)
import test_forecast_v3 as tv3  # noqa: E402

LEGACY = _SERVICE.parents[1] / "data" / "v3"


def _with_orders(root: Path, shift_future: float = 1.0) -> Path:
    """The synthetic folder + footfall: a store's orders are its units / 1.5
    (rounded), in one hour a day."""
    v3 = tfe._folder(root, shift_future=shift_future)
    tv3._stores(v3)
    ssd = pd.read_parquet(v3 / "sales_sku_day.parquet")
    g = ssd.groupby(["date", "store_id"], as_index=False)["units"].sum()
    g["bills"] = (g["units"] / 1.5).round().astype(int)
    g["hour"] = 12
    g["visitors"] = g["bills"] * 3
    g[["date", "store_id", "hour", "bills", "visitors"]].to_parquet(v3 / "footfall.parquet", index=False)
    return v3


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    v3 = _with_orders(tmp_path_factory.mktemp("ord"))
    res = fe.run(v3)
    return v3, res, derived_forecast.frames(res)


def test_orders_are_forecast_and_published(built):
    _, res, f = built
    assert res.has_orders and res.revenue == "direct"
    net, st, hz = f["forecast_network_day"], f["forecast_store_day"], f["forecast_network_horizon"]
    for t in (net, st, hz):
        assert {"forecast_orders", "lower_80_orders", "upper_80_orders"} <= set(t.columns)
    assert {"forecast_aov_inr"} <= set(net.columns) and "forecast_aov_inr" in hz.columns
    fwd = net[net["horizon"] == "forward"]
    assert len(fwd) == fe.H and fwd["forecast_orders"].gt(0).all() and fwd["forecast_aov_inr"].gt(0).all()
    assert (fwd["lower_80_orders"] <= fwd["forecast_orders"] + 1e-6).all()
    assert (fwd["upper_80_orders"] >= fwd["forecast_orders"] - 1e-6).all()
    # stores sum to the network (top-down, like net sales and units)
    s = st.groupby(["date", "horizon"])["forecast_orders"].sum()
    n = net.set_index(["date", "horizon"])["forecast_orders"]
    assert np.allclose(s.reindex(n.index).to_numpy(), n.to_numpy(), atol=0.01)
    # orders are not split to SKUs
    assert "forecast_orders" not in f["forecast_sku_day"].columns


def test_orders_follow_the_series(built):
    _, res, _ = built
    a = res.actual[("NETWORK", "orders")]
    P = res.paths[("NETWORK", "orders")]
    org = res.origins
    i = len(org) - 1
    # the 1-day-ahead forecast at the last origin sits near the last 14 days' level
    assert 0.6 * a[-14:].mean() < P[i, 0] < 1.4 * a[-14:].mean()
    # AOV is about price x units per order (~ 1.5 x a ~105 rupee price)
    aov = res.paths[("NETWORK", "aov")][i]
    assert np.all((aov > 100) & (aov < 300))


def test_publishing_orders_leaves_net_sales_alone(built):
    """The published revenue is the DIRECT forecast: turning orders on must
    not move a single net-sales or unit figure."""
    v3, res, f = built
    off = derived_forecast.frames(fe.run(v3, fe.Config(orders=False)))
    for t in ("forecast_network_day", "forecast_store_day", "forecast_sku_day", "forecast_network_horizon"):
        cols = [c for c in off[t].columns if c in f[t].columns]
        pd.testing.assert_frame_equal(off[t][cols].reset_index(drop=True), f[t][cols].reset_index(drop=True),
                                      check_dtype=False, check_categorical=False)
        assert "forecast_orders" not in off[t].columns


def test_orders_x_aov_revenue_option(built):
    v3, _, _ = built
    r = fe.run(v3, fe.Config(revenue="orders_x_aov"), sku=False)
    assert r.revenue == "orders_x_aov"
    oxa = r.paths[("NETWORK", "orders")] * r.paths[("NETWORK", "aov")]
    ok = np.isfinite(oxa)
    assert np.allclose(r.paths[("NETWORK", "net")][ok], oxa[ok])
    stores = sum(np.nan_to_num(r.paths[(s, "net")]) for s in r.inputs.stores)
    assert np.allclose(stores[ok], oxa[ok], rtol=1e-9, atol=1e-6)
    assert np.allclose(r.paths[("NETWORK", "net_direct")], fe.run(v3, sku=False).paths[("NETWORK", "net")],
                       equal_nan=True)


def test_orders_forecast_is_causal(tmp_path):
    a = fe.run(_with_orders(tmp_path / "a"), sku=False)
    b = fe.run(_with_orders(tmp_path / "b", shift_future=3.0), sku=False)
    cut = len(a.origins) - 1 - 21        # origins before the altered last 20 days
    for k in (("NETWORK", "orders"), ("NETWORK", "aov")):
        assert np.allclose(a.paths[k][:cut], b.paths[k][:cut], equal_nan=True), k


def test_no_order_data_means_no_orders_columns(tmp_path):
    v3 = tfe._folder(tmp_path / "x")
    res = fe.run(v3, fe.Config(revenue="orders_x_aov"), sku=False)
    assert not res.has_orders and res.revenue == "direct"


def test_aov_series_carries_the_last_value_over_a_day_without_orders():
    a = fe.aov_series(np.array([0.0, 500.0, 0.0, 900.0]), np.array([0.0, 2.0, 0.0, 3.0]))
    assert list(a) == [0.0, 250.0, 250.0, 300.0]


def test_monthly_carries_expected_orders_and_leaves_net_sales_alone(built):
    v3, res, _ = built
    net_only = fm.run(res, v3)
    both = fm.run_all(res, v3)
    cols = list(net_only.rows.columns)
    pd.testing.assert_frame_equal(net_only.rows, both.rows[cols])
    r = both.rows
    assert {"expected_orders", "lower_80_orders", "upper_80_orders", "actual_orders"} <= set(r.columns)
    fc = r[(r["series"] == "network") & (r["kind"] == "forecast")]
    assert fc["expected_orders"].gt(0).all()
    assert (fc["lower_80_orders"] <= fc["expected_orders"] + 1e-6).all()
    assert (fc["upper_80_orders"] >= fc["expected_orders"] - 1e-6).all()
    # actual orders of a past month = the footfall bills of that month
    ff = pd.read_parquet(v3 / "footfall.parquet")
    ff["m"] = pd.to_datetime(ff["date"]).dt.to_period("M").astype(str)
    past = r[(r["series"] == "network") & (r["kind"] == "actual")]
    m0 = past["month"].iloc[0]
    assert past["actual_orders"].iloc[0] == pytest.approx(ff[ff["m"] == m0]["bills"].sum())


@pytest.mark.skipif(not (LEGACY / "agg_trading_day.parquet").exists() or bool(os.environ.get("MUNIM_BRAND_DIR")),
                    reason="needs the legacy data/v3")
def test_engine_orders_are_agg_trading_day_bills():
    """One definition of orders: the count the engine forecasts is the
    agg_trading_day.bills the accuracy metrics score it against (footfall
    bills for the physical stores, distinct online orders for web)."""
    ssd = pd.read_parquet(LEGACY / "sales_sku_day.parquet", columns=["date", "store_id"])
    ssd["date"] = pd.to_datetime(ssd["date"].astype(str))
    ssd["store_id"] = ssd["store_id"].astype(str)
    idx = pd.date_range(ssd["date"].min(), ssd["date"].max(), freq="D")
    stores = sorted(ssd["store_id"].unique())
    o = fe.daily_orders(LEGACY, ssd, idx, stores)
    atd = pd.read_parquet(LEGACY / "agg_trading_day.parquet", columns=["date", "store_id", "grain_level", "bills"])
    atd = atd[atd["grain_level"] == "store"]
    atd["date"] = pd.to_datetime(atd["date"].astype(str))
    for s in stores:
        want = atd[atd["store_id"] == s].set_index("date")["bills"].reindex(idx, fill_value=0).to_numpy(float)
        assert np.array_equal(o[s], want), s
