"""dimension_profile.profile_series: the verdicts RCA's scan order and skips rest on."""
from datetime import date, timedelta

import numpy as np

import dimension_profile as DP

START = date(2026, 6, 1)
DAYS = 98


def _cells(per_key, seed: int = 3) -> dict[tuple[str, str], float]:
    """per_key: {key: fn(day index) → level or None}; mild noise."""
    rng = np.random.default_rng(seed)
    out: dict[tuple[str, str], float] = {}
    for i in range(DAYS):
        d = (START + timedelta(days=i)).isoformat()
        for k, fn in per_key.items():
            level = fn(i)
            if level is not None:
                out[(d, k)] = float(round(level * float(np.exp(rng.normal(0.0, 0.05)))))
    return out


SINCE, END = START.isoformat(), (START + timedelta(days=DAYS - 1)).isoformat()


def test_one_value_is_nearly_everything():
    p = DP.profile_series(_cells({"main": lambda i: 990, "other": lambda i: 10}), SINCE, END)
    assert p["verdict"] == "dominant" and p["topValue"] == "main" and p["topShare"] > 0.9


def test_a_value_that_swings_against_the_rest_makes_the_dimension_informative():
    # "b" halves and doubles on alternate weeks while the others hold
    swing = lambda i: 60 if (i // 7) % 2 == 0 else 180  # noqa: E731
    p = DP.profile_series(_cells({"a": lambda i: 200, "b": swing, "c": lambda i: 150}), SINCE, END)
    assert p["verdict"] == "informative" and p["weeksScored"] >= 3


def test_values_that_move_together_are_weak():
    wave = lambda i: 1.0 + 0.3 * np.sin(i / 9.0)  # noqa: E731
    p = DP.profile_series(_cells({"a": lambda i: 200 * wave(i), "b": lambda i: 120 * wave(i), "c": lambda i: 80 * wave(i)}), SINCE, END)
    assert p["verdict"] == "weak"


def test_a_main_value_that_first_appears_inside_the_period_is_a_switch():
    old = lambda i: 100 if i < 50 else 2  # noqa: E731
    new = lambda i: None if i < 50 else 100  # noqa: E731
    p = DP.profile_series(_cells({"old checkout": old, "new checkout": new}), SINCE, END)
    assert p["verdict"] == "switch"
    assert p["since"] == (START + timedelta(days=50)).isoformat()


def test_a_column_with_no_values_before_a_date_begins_there():
    cells = _cells({"x": lambda i: None if i < 40 else 80, "y": lambda i: None if i < 40 else 60})
    for i in range(40):
        cells[((START + timedelta(days=i)).isoformat(), DP.NONE_KEY)] = 140.0
    p = DP.profile_series(cells, SINCE, END)
    assert p["verdict"] == "begins" and p["since"] == (START + timedelta(days=40)).isoformat()


def test_single_value_and_identifier():
    assert DP.profile_series(_cells({"only": lambda i: 50}), SINCE, END)["verdict"] == "single"
    many = {f"id{j}": (lambda i, j=j: 1 if i == j % DAYS else None) for j in range(DP.MAX_VALUES + 5)}
    assert DP.profile_series(_cells(many), SINCE, END)["verdict"] == "identifier"


def test_the_week_being_asked_about_does_not_grade_the_dimension():
    # steady for 13 weeks, then "b" collapses in the last week; scored only up to the week before
    cells = _cells({"a": lambda i: 200, "b": lambda i: 150 if i < DAYS - 7 else 10, "c": lambda i: 100})
    score_to = (START + timedelta(days=DAYS - 8)).isoformat()
    assert DP.profile_series(cells, SINCE, END, score_to)["verdict"] == "weak"
    late = (START + timedelta(days=DAYS - 42)).isoformat()          # six weeks: under the MAX_WEEKS cap
    assert DP.profile_series(cells, late, END)["weeksScored"] == DP.profile_series(cells, late, END, score_to)["weeksScored"] + 1
