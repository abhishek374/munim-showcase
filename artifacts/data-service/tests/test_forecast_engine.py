"""forecast_engine.py / derived_forecast.py / forecast_factors.py on a small
synthetic folder (two stores, ten SKUs, 210 days with a weekly shape, a step-up
and one occasion), built here so every rule is checked without data/v3.

    python -m pytest tests/test_forecast_engine.py -q
"""
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import derived_forecast  # noqa: E402
import forecast_engine as fe  # noqa: E402
import forecast_factors  # noqa: E402

START = date(2026, 1, 1)
DAYS = 210
STEP = 150            # sales double from this day on (a PilotStore-like step-up)
NEW_SKU_DAY = 180     # sku-9 launches here


def _folder(root: Path, *, sessions: bool = False, shift_future: float = 1.0) -> Path:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    rng = np.random.default_rng(7)        # fixed seed: the FIXTURE is random, the engine never is
    days = [START + timedelta(days=i) for i in range(DAYS)]
    occ_day = START + timedelta(days=120)
    rows = []
    for i, d in enumerate(days):
        wk = 1.4 if d.weekday() >= 5 else 1.0
        lvl = (2.0 if i >= STEP else 1.0) * wk * (1.8 if 0 <= (occ_day - d).days <= 5 else 1.0)
        for s, sm in (("s1", 1.0), ("s2", 0.6)):
            for k in range(10):
                if k == 9 and i < NEW_SKU_DAY:
                    continue
                mu = lvl * sm * (6.0 / (k + 1))
                u = int(rng.poisson(mu))
                if u:
                    price = 100.0 + 10 * k
                    rows.append({"date": d, "store_id": s, "sku_id": f"sku-{k}", "units": u,
                                 "gross_sales_inr": u * price, "discount_inr": 0.0, "net_sales_inr": u * price,
                                 "cogs_inr": None})
    ssd = pd.DataFrame(rows)
    if shift_future != 1.0:      # alter only the LAST 20 days (for the causality check)
        late = pd.to_datetime(ssd["date"]) >= pd.Timestamp(START + timedelta(days=DAYS - 20))
        ssd.loc[late, ["units"]] = (ssd.loc[late, "units"] * shift_future).round().astype(int)
        ssd.loc[late, "net_sales_inr"] = ssd.loc[late, "units"] * 100.0
        ssd.loc[late, "gross_sales_inr"] = ssd.loc[late, "net_sales_inr"]
    ssd.to_parquet(v3 / "sales_sku_day.parquet", index=False)
    cal = [START + timedelta(days=i) for i in range(DAYS + 40)]
    dto = [(d - occ_day).days for d in cal]
    pd.DataFrame({
        "date": cal, "is_holiday": [d == occ_day for d in cal], "is_payday_window": [d.day <= 3 for d in cal],
        "occasion_code": ["fest" if -10 <= x <= 2 else None for x in dto],
        "days_to_occasion": [float(x) if -10 <= x <= 2 else np.nan for x in dto],
        "occasion_phase": ["pre" if -10 <= x < 0 else "peak" if x == 0 else "post" if 0 < x <= 2 else None for x in dto],
    }).to_parquet(v3 / "dim_date.parquet", index=False)
    pd.DataFrame({"occasion_code": ["fest"], "is_major": [True]}).to_parquet(v3 / "dim_occasion.parquet", index=False)
    pd.DataFrame({"sku_id": [f"sku-{k}" for k in range(10)], "category": ["toys"] * 5 + ["books"] * 5,
                  "is_current": True, "launch_date": [None] * 9 + [str(START + timedelta(days=NEW_SKU_DAY))]}
                 ).to_parquet(v3 / "dim_sku.parquet", index=False)
    if sessions:
        hrs = pd.date_range(pd.Timestamp(START), periods=DAYS * 24, freq="h")
        pd.DataFrame({"period_start": hrs, "sessions": 20, "segment_type": "overall"}).to_parquet(
            v3 / "native_session_funnel_hourly.parquet", index=False)
    (root / "capabilities.json").write_text(json.dumps({"flags": {"has_sessions": sessions, "stock_reliable": False}}),
                                            encoding="utf-8")
    return v3


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    v3 = _folder(tmp_path_factory.mktemp("fe"))
    res = fe.run(v3)
    return v3, res, derived_forecast.frames(res)


def test_tables_are_coherent_and_cover_backtest_and_forward(built):
    _, res, f = built
    sku, store, net = f["forecast_sku_day"], f["forecast_store_day"], f["forecast_network_day"]
    s = sku.groupby(["date", "store_id", "horizon"], observed=True)[["forecast_units", "forecast_net_sales_inr"]].sum()
    st = store.set_index(["date", "store_id", "horizon"])[["forecast_units", "forecast_net_sales_inr"]]
    assert (s.reindex(st.index) - st).abs().max().max() < 1e-6          # SKU rows sum to the store row
    n = store.groupby(["date", "horizon"])[["forecast_units", "forecast_net_sales_inr"]].sum()
    nn = net.set_index(["date", "horizon"])[["forecast_units", "forecast_net_sales_inr"]]
    assert (n.reindex(nn.index) - nn).abs().max().max() < 1e-6          # stores sum to the network
    assert (net["horizon"] == "forward").sum() == fe.H
    last = START + timedelta(days=DAYS - 1)
    assert net.loc[net.horizon == "backtest", "date"].max() == last
    assert net.loc[net.horizon == "forward", "date"].min() == last + timedelta(days=1)
    assert sku["method"].astype(str).unique().tolist() == [fe.METHOD]


def test_deterministic(built, tmp_path):
    v3, _, f = built
    again = derived_forecast.frames(fe.run(v3))
    for t in f:          # the daily tables; the monthly ones: tests/test_forecast_v3.py
        pd.testing.assert_frame_equal(f[t].reset_index(drop=True), again[t].reset_index(drop=True))


def test_causal_a_forecast_never_sees_its_own_future(tmp_path):
    """Changing the last 20 days must not move any forecast made before them."""
    a = fe.run(_folder(tmp_path / "a"))
    b = fe.run(_folder(tmp_path / "b", shift_future=3.0))
    cut = DAYS - 20 - 1                                  # origins up to the day before the change
    i = int(np.searchsorted(a.origins, cut))
    pa, pb = a.paths[("NETWORK", "net")][: i + 1], b.paths[("NETWORK", "net")][: i + 1]
    assert np.allclose(np.nan_to_num(pa), np.nan_to_num(pb))


def test_tracks_the_step_up_and_the_weekend(built):
    _, res, _ = built
    org, P, A = res.origins, res.paths[("NETWORK", "units")], res.actual[("NETWORK", "units")]
    # 1-day-ahead WAPE over the 50 days after the step: the engine adapts within days
    F = {o + 1: P[i, 0] for i, o in enumerate(org) if o + 1 < DAYS}
    days = [t for t in range(STEP + 10, DAYS)]
    wape = sum(abs(F[t] - A[t]) for t in days) / sum(A[t] for t in days)
    assert wape < 0.15
    # the weekday shape survives the James-Stein shrinkage (weekend 1.4x)
    fwd = P[-1]
    dows = [(START + timedelta(days=DAYS + h)).weekday() for h in range(fe.H)]
    we = np.mean([fwd[h] for h in range(fe.H) if dows[h] >= 5])
    wd = np.mean([fwd[h] for h in range(fe.H) if dows[h] < 5])
    assert we / wd > 1.2


def test_bands_cover_about_80_percent(built):
    _, res, _ = built
    org, B, A = res.origins, res.bands[("NETWORK", "units")], res.actual[("NETWORK", "units")]
    hits = [(B[i, 0, 0] <= A[o + 1] <= B[i, 0, 1]) for i, o in enumerate(org)
            if o + 1 < DAYS and np.isfinite(B[i, 0, 0])]
    assert len(hits) > 100
    assert 0.65 <= np.mean(hits) <= 0.95


def test_new_sku_cold_start_from_its_category(built):
    _, res, f = built
    sku = f["forecast_sku_day"]
    ssd = pd.read_parquet(built[0] / "sales_sku_day.parquet")
    d0 = min(ssd[(ssd.sku_id == "sku-9") & (ssd.store_id == "s1")]["date"])     # its first sale
    row = sku[(sku.date == d0 + timedelta(days=1)) & (sku.sku_id == "sku-9") & (sku.store_id == "s1")]
    # forecast the day after its first sale, at its category's launch rate (not one sale's worth)
    assert len(row) == 1 and row["forecast_units"].iloc[0] > 0
    fwd = sku[(sku.horizon == "forward") & (sku.sku_id == "sku-9")]
    assert fwd["forecast_units"].sum() > 0


def test_factor_detection(tmp_path):
    v3 = _folder(tmp_path / "x")
    daily = pd.Series(1.0, pd.date_range(START, periods=DAYS))
    rep = forecast_factors.detect(v3, daily)
    st = {f.name: f.status for f in rep.factors}
    assert st["sessions"] == "absent" and st["occasions"] == "used" and st["stockouts"] == "unreliable"
    assert st["marketing_spend"] == "absent" and st["month"] == "too_short"
    v3s = _folder(tmp_path / "y", sessions=True)
    st2 = {f.name: f.status for f in forecast_factors.detect(v3s, daily).factors}
    assert st2["sessions"] == "used"
    res = fe.run(v3s)                                    # the sessions member runs and stays finite
    assert np.isfinite(res.paths[("NETWORK", "net")][-1]).all()


def _model(built, y, **cfg):
    inp = fe.load(built[0])
    return fe.SeriesModel(np.asarray(y, float), inp, fe.Config(**cfg))


def test_level_shift_is_found_and_a_slope_or_a_spike_is_not(built):
    """A 3x step is a level shift, dated near its start and re-anchored on its
    end when it ramps; steady growth and a spike that has ended are not."""
    rng = np.random.default_rng(3)
    t = np.arange(DAYS)
    noise = np.exp(rng.normal(0, 0.15, DAYS))
    step = 100 * np.where(t >= STEP, 3.0, 1.0) * noise
    m = _model(built, step)
    for o in range(STEP + 7, DAYS):
        tau = m._detect_shift(o, 5.0)
        assert abs(tau - STEP) <= 3, (o, tau)
    assert m._detect_shift(STEP - 1, 5.0) == -1                 # nothing before it happens
    ramp = 100 * np.interp(t, [STEP - 14, STEP + 7], [1.0, 4.0]) * noise
    tau = _model(built, ramp, shift_refine=2)._detect_shift(DAYS - 1, 5.0)
    assert STEP - 14 <= tau <= STEP + 10                        # inside the ramp, toward its end
    growth = 100 * np.exp(t * np.log(4.0) / DAYS) * noise       # 4x over the period, smoothly
    mg = _model(built, growth)
    assert all(mg._detect_shift(o, 5.0) == -1 for o in range(60, DAYS))
    spike = 100 * np.where((t >= STEP) & (t < STEP + 12), 3.0, 1.0) * noise
    assert _model(built, spike)._detect_shift(DAYS - 1, 5.0) == -1


def test_damped_trend_member_reads_growth_but_never_the_step(built):
    rng = np.random.default_rng(5)
    t = np.arange(DAYS)
    noise = np.exp(rng.normal(0, 0.05, DAYS))
    growth = 100 * np.exp(t * 0.01) * noise                     # +1% a day
    m = _model(built, growth)
    o = DAYS - 1
    q = np.log(growth[o - 111:o + 1])
    a = float(np.log(growth[o - 6:o + 1].mean()))
    tr = m._damped_trend(q, np.ones(len(q), bool), o, a)
    assert np.isnan(tr[:fe.Config().dt_from - 1]).all()        # only from a week ahead
    assert tr[-1] > a + 0.05                                    # it carries the growth, damped
    assert tr[-1] < a + 0.01 * fe.H                             # but less than the straight line
    # right after a step there are too few post-shift days to read a slope from
    ms = _model(built, 100 * np.where(t >= STEP, 3.0, 1.0) * noise)
    o = STEP + 10
    ms.shift[o] = ms._detect_shift(o, 5.0)
    assert ms.shift[o] >= 0
    q = np.log(ms.y[o - 111:o + 1])
    assert np.isnan(ms._damped_trend(q, np.ones(len(q), bool), o, float(q[-1]))).all()


def test_shift_and_trend_settings_off_give_the_previous_member_set(built):
    """Off, the member set is 3.1's (3 level members per event variant); on, each
    variant gains the damped-trend member, and AOV never gets one."""
    y = np.full(DAYS, 100.0)
    off = _model(built, y, shift_detect=False, shift_weights=False, shift_in_joint=False, damped_trend="")
    on = _model(built, y)
    nv = len(on.variants)
    assert off.n_slots == 3 * nv + 3 and on.n_slots == 4 * nv + 3
    res = fe.run(built[0], sku=False)
    assert res.config.damped_trend == "ets" and not res.config.aov_trend
    assert np.isfinite(res.paths[("NETWORK", "net")][-1]).all()
