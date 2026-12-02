"""Forecast v3 (4-Oct-2026): the 30-day horizon, the monthly forecast
(forecast_monthly.py), forecast vintages (append-only), accuracy by days ahead
and the frozen forward test — on the synthetic folder of
test_forecast_engine.py (two stores, ten SKUs, 210 days, a step-up), so every
rule is checked without data/v3.

    python -m pytest tests/test_forecast_v3.py -q
"""
import json
import os
import subprocess
import sys
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
_TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_TESTS))
sys.path.insert(0, str(_SERVICE.parents[1] / "scripts"))

import derived_forecast  # noqa: E402
import forecast_engine as fe  # noqa: E402
import forecast_monthly as fm  # noqa: E402
import test_forecast_engine as tfe  # noqa: E402  (the synthetic folder; its tests are not re-collected)

LAST = tfe.START + timedelta(days=tfe.DAYS - 1)        # 2026-07-29


def _stores(v3: Path, online: str = "s2") -> None:
    pd.DataFrame({"store_id": ["s1", "s2"], "store_type": ["physical" if s != online else "online" for s in ("s1", "s2")],
                  "is_current": True}).to_parquet(v3 / "dim_store.parquet", index=False)


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    v3 = tfe._folder(tmp_path_factory.mktemp("v3fe"))
    _stores(v3)
    res = fe.run(v3)
    return v3, res, derived_forecast.frames(res), fm.run(res, v3)


# ── 1. the 30-day horizon ────────────────────────────────────────────────────
def test_thirty_days_forward_with_net_bands(built):
    _, res, f, _ = built
    assert fe.H == 30
    net = f["forecast_network_day"]
    fwd = net[net["horizon"] == "forward"]
    assert len(fwd) == 30 and fwd["date"].max() == LAST + timedelta(days=30)
    for t in ("forecast_network_day", "forecast_store_day"):
        x = f[t][f[t]["horizon"] == "forward"]
        assert x[["lower_80_net_sales_inr", "upper_80_net_sales_inr"]].notna().all().all(), t
        assert (x["lower_80_net_sales_inr"] <= x["forecast_net_sales_inr"] + 1).all()
        assert (x["upper_80_net_sales_inr"] >= x["forecast_net_sales_inr"] - 1).all()
    sku = f["forecast_sku_day"]
    assert sku[sku["horizon"] == "forward"]["date"].nunique() == 30


def test_horizon_table_is_the_engine_paths(built):
    _, res, f, _ = built
    h = f["forecast_network_horizon"]
    assert set(h["days_ahead"]) == set(range(1, 31))
    assert not h.duplicated(["origin_date", "days_ahead"]).any()
    i = len(res.origins) - 1
    last = h[h["origin_date"] == LAST].sort_values("days_ahead")
    assert np.allclose(last["forecast_net_sales_inr"], np.round(res.paths[("NETWORK", "net")][i], 2))
    # the replay at 1 day ahead is the backtest row (up to SKU rounding)
    bt = f["forecast_network_day"]
    bt = bt[bt["horizon"] == "backtest"].set_index("date")["forecast_net_sales_inr"]
    h1 = h[h["days_ahead"] == 1].set_index("date")["forecast_net_sales_inr"]
    common = bt.index.intersection(h1.index)
    assert len(common) > 100 and (bt[common] - h1[common]).abs().max() < 2.0


def test_first_28_days_unchanged_by_the_longer_horizon(tmp_path):
    """Members, weights and bands are per horizon: H = 30 leaves days 1..28 as they were."""
    v3 = tfe._folder(tmp_path)
    a = fe.run(v3, sku=False)
    old = fe.H
    try:
        fe.H = 28
        b = fe.run(v3, sku=False)
    finally:
        fe.H = old
    for k in (("NETWORK", "net"), ("s1", "units")):
        assert np.allclose(a.paths[k][:, :28], b.paths[k], equal_nan=True)
        assert np.allclose(a.bands[k][:, :28], b.bands[k], equal_nan=True)


# ── 2. the monthly forecast ──────────────────────────────────────────────────
def test_monthly_rows_cover_the_year_and_twelve_months(built):
    _, _, _, mr = built
    net = mr.rows[mr.rows["series"] == "network"]
    assert net["month"].tolist()[0] == "2026-01" and net["month"].tolist()[-1] == "2027-07"
    cur = net[net["months_ahead"] == 0].iloc[0]
    assert cur["month"] == "2026-07" and cur["kind"] == "partial" and cur["days_actual"] == 29
    assert (net[net["months_ahead"] < 0]["kind"] == "actual").all()
    assert (net[net["months_ahead"] > 0]["kind"] == "forecast").all() and net["months_ahead"].max() == 12
    e = net["actual_net_sales_inr"] + net["forecast_net_sales_inr"] - net["expected_net_sales_inr"]
    assert e.abs().max() < 0.05
    fc = net[net["kind"] != "actual"]
    assert (fc["lower_80_net_sales_inr"] <= fc["expected_net_sales_inr"]).all()
    assert (fc["upper_80_net_sales_inr"] >= fc["expected_net_sales_inr"]).all()
    # the band widens with the months ahead (or holds at its floor: the bounds are
    # rounded to the paisa, so two equal widths can differ by ~1e-8 in logs)
    w = (np.log(fc["upper_80_net_sales_inr"] - fc["actual_net_sales_inr"])
         - np.log(fc["lower_80_net_sales_inr"] - fc["actual_net_sales_inr"])).to_numpy()
    assert (np.diff(w[1:]) >= -1e-6).all()


def test_monthly_actuals_match_sales(built):
    v3, _, _, mr = built
    s = pd.read_parquet(v3 / "sales_sku_day.parquet")
    s["m"] = pd.to_datetime(s["date"]).dt.strftime("%Y-%m")
    by = s.groupby("m")["net_sales_inr"].sum()
    net = mr.rows[mr.rows["series"] == "network"].set_index("month")
    for m in ("2026-03", "2026-06", "2026-07"):
        assert net.loc[m, "actual_net_sales_inr"] == pytest.approx(by[m], abs=0.05)


def test_first_thirty_days_are_the_daily_forecast(built):
    """The monthly figures start from the daily engine's own path: August's
    first 29 days and July's last 2 are the engine's forward days."""
    _, res, f, mr = built
    fwd = f["forecast_network_day"]
    fwd = fwd[fwd["horizon"] == "forward"].copy()
    fwd["m"] = pd.to_datetime(fwd["date"]).dt.strftime("%Y-%m")
    jul = fwd[fwd["m"] == "2026-07"]["forecast_net_sales_inr"].sum()
    net = mr.rows[mr.rows["series"] == "network"].set_index("month")
    assert net.loc["2026-07", "forecast_net_sales_inr"] == pytest.approx(jul, rel=1e-3)


def test_channels_sum_to_the_network(built):
    _, _, _, mr = built
    r = mr.rows
    assert set(r["series"]) == {"network", "stores", "web"}
    f = r.pivot_table(index="month", columns="series", values="forecast_net_sales_inr")
    assert ((f["stores"] + f["web"]) - f["network"]).abs().max() < 1.0
    a = r.pivot_table(index="month", columns="series", values="actual_net_sales_inr")
    assert ((a["stores"] + a["web"]) - a["network"]).abs().max() < 1.0


def test_short_history_gets_the_wide_floor_and_no_month_effects(built):
    _, _, _, mr = built
    n = mr.notes["network"]
    assert n["short_history"] and n["material_months"] < 12
    sig = mr.sigma["network"]
    a, b = fm.MConfig().floor_short
    assert all(sig[k] >= a + b * max(k, 1) - 1e-9 for k in range(len(sig)))


def test_monthly_backtest_is_causal(tmp_path, built):
    """A month-end origin's projection uses only the days up to it: altering the
    last 20 days of sales does not move any backtest row made before them."""
    _, _, _, mr = built
    v3b = tfe._folder(tmp_path, shift_future=3.0)
    _stores(v3b)
    resb = fe.run(v3b, sku=False)
    btb = fm.run(resb, v3b).backtest
    cut = str(LAST - timedelta(days=20))
    a = mr.backtest[mr.backtest["origin_date"] < cut].set_index(["series", "origin_date", "month"])
    b = btb[btb["origin_date"] < cut].set_index(["series", "origin_date", "month"])
    common = a.index.intersection(b.index)
    assert len(common) > 5
    assert np.allclose(a.loc[common, "forecast_net_sales_inr"], b.loc[common, "forecast_net_sales_inr"])


def test_monthly_is_deterministic(built):
    v3, res, _, mr = built
    again = fm.run(res, v3)
    pd.testing.assert_frame_equal(mr.rows, again.rows)


def _with_late_occasion(root: Path, code) -> Path:
    """The synthetic folder (210 days: a short history) with dim_date running on
    to day 360 and, 80 days past the last sale (beyond the engine's 30), an
    occasion's pre / peak / post days under `code` (None: the same days, no code)."""
    v3 = tfe._folder(root)
    _stores(v3)
    dd = pd.read_parquet(v3 / "dim_date.parquet")
    occ = tfe.START + timedelta(days=tfe.DAYS + 80)
    days = [tfe.START + timedelta(days=i) for i in range(len(dd), tfe.DAYS + 150)]
    dto = [(d - occ).days for d in days]
    on = [-10 <= x <= 2 for x in dto]
    late = pd.DataFrame({
        "date": days, "is_holiday": False, "is_payday_window": [d.day <= 3 for d in days],
        "occasion_code": [code if o else None for o in on],
        "days_to_occasion": [float(x) if o else np.nan for x, o in zip(dto, on)],
        "occasion_phase": ["pre" if -10 <= x < 0 else "peak" if x == 0 else "post" if 0 < x <= 2 else None for x in dto],
    })
    pd.concat([dd, late], ignore_index=True).to_parquet(v3 / "dim_date.parquet", index=False)
    return v3


def test_unseen_occasion_in_the_long_calendar_gets_no_effect_of_its_own(tmp_path):
    """dim_date past the engine's 30 days names an occasion the history never
    shows (4-Oct-2026: this raised "the long calendar's columns differ" and
    stopped build_derived for short-history brands). The long calendar uses the
    engine's columns: no crash, no column (so no effect) of its own; the days
    keep the pooled occasion terms, as the engine treats any occasion it has not
    seen. Same forecast as the same days with no occasion code at all."""
    v3 = _with_late_occasion(tmp_path / "a", "newfest")
    res = fe.run(v3, sku=False)
    assert not any(n.startswith("newfest") for n in res.inputs.cal_names)
    lc = fm.long_calendar(v3, res.inputs)
    assert lc.inp.cal_names == res.inputs.cal_names
    assert lc.inp.cal.shape == (len(lc.inp.fut), len(res.inputs.cal_names))
    mr = fm.run(res, v3)
    assert len(mr.rows) and np.isfinite(mr.rows["forecast_net_sales_inr"]).all()

    v3n = _with_late_occasion(tmp_path / "b", None)
    resn = fe.run(v3n, sku=False)
    pd.testing.assert_frame_equal(mr.rows, fm.run(resn, v3n).rows)


def test_long_calendar_still_refuses_a_real_column_mismatch(built):
    _, res, _, _ = built
    inp = res.inputs
    cal = np.zeros((3, len(inp.cal_names) + 1))
    with pytest.raises(RuntimeError, match="columns differ"):
        fm._engine_columns(cal, inp.cal_names + ["surprise"], inp.cal_groups + ["pooled"], inp)
    with pytest.raises(RuntimeError, match="columns differ"):
        fm._engine_columns(cal[:, 1:], inp.cal_names[1:], inp.cal_groups[1:], inp)


# ── 3. vintages ──────────────────────────────────────────────────────────────
def _publish(v3: Path, frames: dict) -> None:
    for t, df in frames.items():
        df.to_parquet(v3 / f"{t}.parquet", index=False)


def test_vintage_is_append_only(tmp_path, built):
    _, _, f, _ = built
    v3 = tmp_path / "v3"
    v3.mkdir()
    _publish(v3, {t: f[t] for t in ("forecast_network_day", "forecast_store_day", "forecast_sku_day")})
    p = derived_forecast.append_vintage(v3, "2026-07-31")
    assert p is not None and p.name == f"forecast_vintage_{LAST}.parquet"
    stamp = p.stat().st_mtime_ns
    assert derived_forecast.append_vintage(v3, "2026-08-01") is None      # same origin: kept as first published
    assert p.stat().st_mtime_ns == stamp
    v = pd.read_parquet(p)
    assert str(v["published_on"].iloc[0]) == "2026-07-31"
    assert set(v["level"].astype(str)) == {"network", "store", "sku"}
    net = v[v["level"].astype(str) == "network"]
    assert net["days_ahead"].tolist() == list(range(1, 31))
    assert (net["origin_date"].astype(str) == str(LAST)).all()
    sku = v[v["level"].astype(str) == "sku"].groupby("date")["forecast_units"].sum()
    st = v[v["level"].astype(str) == "store"].groupby("date")["forecast_units"].sum()
    assert (sku - st).abs().max() < 1e-6


# ── 4. the frozen forward test ───────────────────────────────────────────────
def test_freeze_then_score(tmp_path):
    import score_frozen_forecast as sff

    early = tfe._folder(tmp_path / "early")
    s = pd.read_parquet(early / "sales_sku_day.parquet")
    origin = LAST - timedelta(days=40)
    s[pd.to_datetime(s["date"]) <= pd.Timestamp(origin)].to_parquet(early / "sales_sku_day.parquet", index=False)
    res = fe.run(early)
    _publish(early, {k: v for k, v in derived_forecast.frames(res).items() if k != "forecast_network_horizon"})
    out = tmp_path / "frozen" / "t_published.parquet"
    meta = sff.freeze(early, str(origin + timedelta(days=2)), out)
    assert meta["origin_date"] == str(origin) and meta["days_ahead"] == 30
    with pytest.raises(SystemExit):
        sff.freeze(early, "2026-01-01", out)                                # never overwritten

    full = tfe._folder(tmp_path / "full")
    r = sff.score(out, full)
    assert r["complete"] and r["scored_days"] == 30
    n = r["network"]["engine"]
    a = pd.read_parquet(full / "sales_sku_day.parquet")
    a["date"] = pd.to_datetime(a["date"])
    act = a[(a["date"] > pd.Timestamp(origin)) & (a["date"] <= pd.Timestamp(origin + timedelta(days=30)))]
    assert n["actual"] == pytest.approx(act["net_sales_inr"].sum(), abs=0.5)
    fwd = derived_forecast.frames(res)["forecast_network_day"]
    fc = fwd[fwd["horizon"] == "forward"]["forecast_net_sales_inr"].sum()
    assert n["forecast"] == pytest.approx(fc, abs=0.5)
    assert len(r["by_days_ahead"]) == 4 and "sku" in r and r["sku"]["skus_sold"] > 0
    md = sff.md(r)
    assert "Frozen forward test" in md

    # a tampered file is refused
    v = pd.read_parquet(out)
    v.loc[0, "forecast_net_sales_inr"] += 1
    v.to_parquet(out, index=False)
    with pytest.raises(SystemExit):
        sff.score(out, full)


# ── 5. brand mode end to end: tiles = registry ───────────────────────────────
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
  "acc": c.get("/data/v3/forecast/accuracy").json(),
  "monthly": c.get("/data/v3/forecast/monthly").json(),
  "fwd": c.get("/data/v3/forecast/network?horizon=forward").json(),
  "h_wape": metric("forecast_horizon_wape", None, ["days_ahead"]),
  "h_wape30": metric("forecast_horizon_wape"),
  "h_band": metric("forecast_horizon_band_coverage", None, ["days_ahead"]),
  "naive_h": metric("naive_horizon_wape", None, ["days_ahead"]),
  "live": metric("forecast_live_wape", None, ["days_ahead"]),
  "live_days": metric("forecast_live_scored_days", None, ["days_ahead"]),
  "m_by": metric("forecast_month_net_sales", None, ["month"]),
  "m_next12": metric("forecast_month_net_sales"),
  "m_aug": metric("forecast_month_net_sales", None, None, [{"column": "month", "op": "eq", "value": "2026-08"}]),
  "m_aug_hi": metric("forecast_month_upper_80", None, None, [{"column": "month", "op": "eq", "value": "2026-08"}]),
  "m_ch": metric("forecast_month_net_sales", None, ["channel"]),
  "year": metric("forecast_year_net_sales"),
  "m_bt": metric("forecast_month_backtest_wape", None, ["months_ahead"]),
  "bad": metric("forecast_horizon_wape", None, None, [{"column": "days_ahead", "op": "eq", "value": 45}]),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def brand(tmp_path_factory, built):
    root = tmp_path_factory.mktemp("v3brand")
    v3 = tfe._folder(root)
    _stores(v3)
    (root / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_fv3", "display_name": "Forecast v3 Test", "short_name": "FV",
        "timezone": "Asia/Kolkata", "source": "shopify",
        "stores": [{"id": "s1", "name": "Shop", "type": "physical"}, {"id": "s2", "name": "Online", "type": "online"}],
    }), encoding="utf-8")
    _, res, f, mr = built
    _publish(v3, f)
    _publish(v3, derived_forecast.monthly(res, v3))
    # a vintage published 10 days before the last day of sales (its first 10
    # days have happened) and today's: live accuracy scores the first only
    early = root / "early"
    tfe._folder(early)
    s = pd.read_parquet(early / "v3" / "sales_sku_day.parquet")
    o10 = LAST - timedelta(days=10)
    s[pd.to_datetime(s["date"]) <= pd.Timestamp(o10)].to_parquet(early / "v3" / "sales_sku_day.parquet", index=False)
    fe10 = derived_forecast.frames(fe.run(early / "v3"))
    derived_forecast.append_vintage(v3, str(o10 + timedelta(days=1)), tables=fe10)
    derived_forecast.append_vintage(v3, str(LAST + timedelta(days=1)))
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=600, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    line = next(l for l in r.stdout.splitlines() if l.startswith("@@"))
    return {"out": json.loads(line[2:]), "fe10": fe10, "o10": o10, "v3": v3}


def test_brand_by_days_ahead_tile_matches_registry(brand):
    o = brand["out"]
    b = o["acc"]["byDaysAhead"]
    assert [r["daysAhead"] for r in b["backtest"]] == [1, 7, 14, 30]
    assert b["end"] == str(LAST)
    reg = {r["days_ahead"]: r["value"] for r in o["h_wape"]["series"]}
    assert reg == {r["daysAhead"]: r["wape"] for r in b["backtest"]}
    assert o["h_wape30"]["value"] == reg[30]
    assert {r["days_ahead"]: r["value"] for r in o["h_band"]["series"]} == {r["daysAhead"]: r["band"] for r in b["backtest"]}
    assert {r["days_ahead"]: r["value"] for r in o["naive_h"]["series"]} == {r["daysAhead"]: r["naiveWape"] for r in b["backtest"]}
    assert b["backtest"][0]["days"] == 90 and b["vintages"] == 2
    assert "days_ahead" in json.dumps(o["bad"]) and o["bad"].get("value") is None


def test_brand_live_accuracy_scores_only_published_days(brand):
    o, fe10, o10 = brand["out"], brand["fe10"], brand["o10"]
    days = {r["days_ahead"]: r["value"] for r in o["live_days"]["series"]}
    assert days == {1: 1, 7: 1, 14: 0, 30: 0}         # the 10-day-old vintage reaches days 1..10 only
    live = {r["days_ahead"]: r["value"] for r in o["live"]["series"]}
    s = pd.read_parquet(brand["v3"] / "sales_sku_day.parquet")
    s["date"] = pd.to_datetime(s["date"])
    fwd = fe10["forecast_network_day"]
    fwd = fwd[fwd["horizon"] == "forward"].set_index("date")["forecast_net_sales_inr"]
    for h in (1, 7):
        d = o10 + timedelta(days=h)
        a = s[s["date"] == pd.Timestamp(d)]["net_sales_inr"].sum()
        assert live[h] == pytest.approx(abs(fwd[d] - a) / a * 100, abs=0.01)
    assert live[30] is None


def test_brand_monthly_tile_matches_registry(brand):
    o = brand["out"]
    m = o["monthly"]
    net = next(s for s in m["series"] if s["series"] == "network")
    by = {r["month"]: r["value"] for r in o["m_by"]["series"]}
    assert by == {r["month"]: r["expected"] for r in net["rows"]}
    assert o["m_next12"]["value"] == pytest.approx(net["next12"]["expected"], abs=0.05)
    aug = next(r for r in net["rows"] if r["month"] == "2026-08")
    assert o["m_aug"]["value"] == aug["expected"] and o["m_aug_hi"]["value"] == aug["upper"]
    assert o["year"]["value"] == pytest.approx(net["year"]["expected"], abs=0.05)
    ch = {r["channel"]: r["value"] for r in o["m_ch"]["series"]}
    assert set(ch) == {"stores", "web"}
    assert sum(ch.values()) == pytest.approx(net["next12"]["expected"], rel=1e-6)
    assert m["shortHistory"] is True and m["calendarFrom"] is not None
    assert [r["months_ahead"] for r in o["m_bt"]["series"]] == [r["monthsAhead"] for r in m["backtest"]]
    fwd = o["fwd"]["rows"]
    assert len(fwd) == 30 and all(r["lower80NetSales"] is not None for r in fwd)
