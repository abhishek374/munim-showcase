"""Regime-aware anomaly gate (payload `regimes`): "normal" is measured inside
the regime the window sits in, a new regime becomes normal by itself once it
has run long enough, and with the switch off nothing changes."""
from datetime import date, timedelta

import numpy as np

import anomaly_gate as G

START = date(2026, 3, 1)


def _series(levels: list[tuple[int, float]], n: int, seed: int = 11, noise: float = 0.07) -> dict[str, float]:
    """Daily counts: `levels` is [(first day index, level), …]; mild weekday shape and noise."""
    rng = np.random.default_rng(seed)
    out: dict[str, float] = {}
    for i in range(n):
        level = [lv for at, lv in levels if i >= at][-1]
        d = START + timedelta(days=i)
        wk = 1.0 + 0.06 * np.sin(2 * np.pi * d.weekday() / 7.0)
        out[d.isoformat()] = float(round(level * wk * float(np.exp(rng.normal(0.0, noise)))))
    return out


def test_a_preferred_baseline_is_used_and_the_backtests_winner_stays_as_runner_up():
    series = {(START + timedelta(days=i)).isoformat(): 100.0 + (i % 7) * 3 for i in range(120)}
    end = (START + timedelta(days=119)).isoformat()
    start = (START + timedelta(days=113)).isoformat()
    own = G.select_baseline(series, start, end, G.Profile())
    other = next(k for k in own["candidates"] if k != own["chosen"])
    forced = G.select_baseline(series, start, end, G.Profile(prefer=other))
    assert forced["chosen"] == other and forced["runnerUp"] == own["chosen"]
    assert G.select_baseline(series, start, end, G.Profile(prefer="no_such_baseline"))["chosen"] == own["chosen"]
    assert G.Profile.from_payload({"preferBaseline": "trailing_7"}).prefer == "trailing_7"


def _gate(series: dict[str, float], start: date, end: date, regimes: bool) -> dict:
    def run_simple(spec, dims, filters, dr):
        return [{"date": d, "value": v} for d, v in series.items() if dr["start"] <= d <= dr["end"]]

    return G.run_gate(
        {
            "spec": {"kind": "simple", "table": "t", "aggregation": "SUM", "column": "orders"},
            "profile": {"kind": "count", "seasonality": "weekly", "floorPct": 4},
            "dateRange": {"start": start.isoformat(), "end": end.isoformat()},
            **({"regimes": True} if regimes else {}),
        },
        run_simple=run_simple,
        latest_day=lambda table, _: max(series),
        date_col_for=lambda table: "date",
        resolve_window=lambda latest, dr: (dr["start"], dr["end"]),
    )


def _dip(series: dict[str, float], start: date, end: date, factor: float) -> dict[str, float]:
    out = dict(series)
    d = start
    while d <= end:
        out[d.isoformat()] = float(round(out[d.isoformat()] * factor))
        d += timedelta(days=1)
    return out


def test_a_dip_inside_a_settled_regime_is_flagged_only_with_regimes_on():
    # 15 a day for 70 days, then about 95 a day; a week 22% down, 45 days into the new level
    base = _series([(0, 15.0), (70, 95.0)], 130)
    ws, we = START + timedelta(days=115), START + timedelta(days=121)
    series = _dip(base, ws, we, 0.78)
    off = _gate(series, ws, we, regimes=False)
    on = _gate(series, ws, we, regimes=True)
    assert "regime" not in off
    assert off["scope"]["flagged"] is False                      # the step sits in its backtest: the band swallows the dip
    assert on["regime"]["applied"] is True
    assert abs((date.fromisoformat(on["regime"]["start"]) - (START + timedelta(days=70))).days) <= 2
    assert on["scope"]["flagged"] is True
    assert on["scope"]["baseline"]["noiseBandPct"] < off["scope"]["baseline"]["noiseBandPct"] / 2


def test_an_ordinary_week_inside_the_regime_is_not_flagged():
    series = _series([(0, 15.0), (70, 95.0)], 130)
    ws, we = START + timedelta(days=115), START + timedelta(days=121)
    on = _gate(series, ws, we, regimes=True)
    assert on["regime"]["applied"] is True
    assert on["scope"]["flagged"] is False


def test_a_new_regime_is_too_new_at_first_then_becomes_normal_by_itself():
    # a SECOND shift at day 130 (95 → 190): nothing is stored, the same call just reads more days
    series = _series([(0, 15.0), (70, 95.0), (130, 190.0)], 200)
    shift = START + timedelta(days=130)

    early_s = shift + timedelta(days=10)                         # 10 days into the new level
    early = _gate(series, early_s, early_s + timedelta(days=6), regimes=True)
    assert early["regime"]["applied"] is False
    assert abs((date.fromisoformat(early["regime"]["start"]) - shift).days) <= 2

    late_s = shift + timedelta(days=45)                          # 45 days in: the new level is what normal means
    late = _gate(series, late_s, late_s + timedelta(days=6), regimes=True)
    assert late["regime"]["applied"] is True
    assert abs((date.fromisoformat(late["regime"]["start"]) - shift).days) <= 2
    assert late["scope"]["flagged"] is False
    assert abs(late["scope"]["expected"] / 7.0 - 190.0) < 25.0   # expected sits at the NEW level, not a blend


def test_no_shift_means_no_regime_and_the_same_verdict_as_before():
    series = _series([(0, 95.0)], 130)
    ws, we = START + timedelta(days=115), START + timedelta(days=121)
    off = _gate(series, ws, we, regimes=False)
    on = _gate(series, ws, we, regimes=True)
    assert "regime" not in on
    assert on["scope"]["flagged"] == off["scope"]["flagged"]
    assert abs(on["scope"]["expected"] - off["scope"]["expected"]) <= 0.25 * off["scope"]["expected"]


def test_the_trend_candidate_never_runs_away_on_a_ramp():
    # a steep ramp: no candidate may put the expectation beyond 1.5x the plain seasonal one
    days = 120
    series = {(START + timedelta(days=i)).isoformat(): float(round(15.0 * (1.045 ** max(0, i - 60)))) for i in range(days)}
    ws, we = START + timedelta(days=105), START + timedelta(days=111)
    on = _gate(series, ws, we, regimes=True)
    cands = on["scope"]["baseline"]["candidates"]
    if "seasonal_trend" in cands and "seasonal" in cands:
        assert cands["seasonal_trend"]["expected"] <= 1.5 * cands["seasonal"]["expected"] + 1e-6
