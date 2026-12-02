"""Level-shift detection (change_points.py): a step is one, a slope and an
ended spike are not, a two-stage ramp is one shift with a start and an end."""
from datetime import date, timedelta

import numpy as np

import change_points as cp


def _days(n: int, start: str = "2026-06-01") -> list[str]:
    d0 = date.fromisoformat(start)
    return [(d0 + timedelta(days=i)).isoformat() for i in range(n)]


def _noise(n: int, seed: int = 7) -> np.ndarray:
    return np.random.default_rng(seed).normal(0.0, 0.08, n)


def test_a_step_is_one_shift_with_its_date_and_levels():
    n = 90
    y = np.where(np.arange(n) < 40, 100.0, 400.0) * np.exp(_noise(n))
    out = cp.detect(_days(n), y.tolist())
    assert out["status"] == "ok"
    assert len(out["shifts"]) == 1
    s = out["shifts"][0]
    assert abs((date.fromisoformat(s["start"]) - date.fromisoformat(_days(n)[40])).days) <= 2
    assert 3.2 < s["ratio"] < 4.8
    assert 85 < s["levelBefore"] < 115 and 340 < s["levelAfter"] < 460
    assert len(out["regimes"]) == 2


def test_steady_growth_is_a_slope_not_a_shift():
    n = 90
    y = 100.0 * np.exp(0.012 * np.arange(n)) * np.exp(_noise(n))   # about 3x over the window, no step
    assert cp.detect(_days(n), y.tolist())["shifts"] == []


def test_a_spike_that_ended_is_not_a_shift():
    n = 90
    y = np.full(n, 100.0) * np.exp(_noise(n))
    y[40:48] *= 4.0
    assert cp.detect(_days(n), y.tolist())["shifts"] == []


def test_a_two_stage_ramp_is_one_shift_with_a_start_and_an_end():
    n = 100
    i = np.arange(n)
    level = np.where(i < 38, 15.0, np.where(i < 48, 38.0, 95.0))
    y = level * np.exp(_noise(n))
    out = cp.detect(_days(n), y.tolist())
    assert len(out["shifts"]) == 1
    s = out["shifts"][0]
    days = _days(n)
    assert abs((date.fromisoformat(s["start"]) - date.fromisoformat(days[38])).days) <= 2
    assert abs((date.fromisoformat(s["end"]) - date.fromisoformat(days[48])).days) <= 2
    assert s["start"] < s["end"]
    assert 5.0 < s["ratio"] < 7.5


def test_short_or_invalid_series_is_not_tested():
    assert cp.detect(_days(10), [1.0] * 10)["status"] == "insufficient-history"
    assert cp.detect(_days(30), [1.0] * 29 + [-1.0])["status"] == "not-tested"
