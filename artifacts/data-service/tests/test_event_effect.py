"""What an event did to a metric (event_effect.py): a start that changed nothing
reads as no measurable effect, a real step as a lift; a reference never crosses
an earlier level shift; an occasion's lift is found on the days that stood out,
and a dip days before the peak is not the occasion's."""
from datetime import date, timedelta

import numpy as np

import event_effect as ee


def _days(n: int, start: str = "2026-05-01") -> list[str]:
    d0 = date.fromisoformat(start)
    return [(d0 + timedelta(days=i)).isoformat() for i in range(n)]


def _series(levels, seed: int = 11, noise: float = 0.08, start: str = "2026-05-01") -> dict[str, float]:
    y = np.asarray(levels, dtype=float) * np.exp(np.random.default_rng(seed).normal(0.0, noise, len(levels)))
    return dict(zip(_days(len(levels), start), np.round(y).tolist()))


def test_a_start_that_changed_nothing_is_no_measurable_effect():
    s = _series([100.0] * 90)
    out = ee.measure(s, kind="onset", date=_days(90)[50], count=True)
    assert out["verdict"] == "no-measurable-effect"
    assert out["days"] == 28 and out["reference"]["days"] == 28
    assert abs(out["relativeEffectPct"]) < out["bandPct"]
    assert out["confidence"] == "firm"


def test_a_start_with_a_real_step_is_a_lift_and_the_step_is_its_own():
    s = _series([100.0] * 50 + [180.0] * 40)
    out = ee.measure(s, kind="onset", date=_days(90)[50], count=True)
    assert out["verdict"] == "lift"
    assert 60 < out["relativeEffectPct"] < 100
    assert out["absoluteEffect"] == round(out["actual"] - out["expected"], 2)
    assert "ownStep" in out and not out["confounders"]       # the event's own step is not a confounder


def test_the_reference_never_crosses_an_earlier_level_shift():
    # level 20 → 100 on day 40; the event starts on day 55 and changes nothing
    s = _series([20.0] * 40 + [100.0] * 60)
    d = _days(100)
    out = ee.measure(s, kind="onset", date=d[55], count=True)
    assert out["reference"]["from"] >= d[38]                 # none of the 20-a-day days
    assert out["verdict"] == "no-measurable-effect"          # naive 28 days before would read about +90%
    assert any("level shift" in c for c in out["confounders"])


def test_too_few_clean_reference_days_is_cannot_tell():
    s = _series([20.0] * 40 + [100.0] * 60)
    d = _days(100)
    out = ee.measure(s, kind="onset", date=d[43], count=True)
    assert out["verdict"] == "cannot-tell"
    assert "clean reference days" in out["reason"]


def test_an_event_after_the_last_day_on_record_is_cannot_tell():
    s = _series([100.0] * 30)
    out = ee.measure(s, kind="onset", date="2027-01-01")
    assert out["verdict"] == "cannot-tell" and "after the last day on record" in out["reason"]


def test_a_window_that_ran_low_is_a_drop_against_both_sides():
    s = _series([100.0] * 30 + [60.0] * 7 + [100.0] * 30)
    d = _days(67)
    out = ee.measure(s, kind="window", start=d[30], end=d[36], count=True)
    assert out["verdict"] == "drop"
    assert -50 < out["relativeEffectPct"] < -30
    assert out["reference"]["days"] == 28
    assert set(out["sides"]) == {"beforePerDay", "afterPerDay"}


def test_a_window_that_starts_right_after_a_level_shift_is_held_against_its_own_level():
    # level 20 → 100 on day 40; the window is days 40-46, quiet. Its reference is the 14 days after it.
    s = _series([20.0] * 40 + [100.0] * 60)
    d = _days(100)
    out = ee.measure(s, kind="window", start=d[40], end=d[46], count=True)
    assert out["verdict"] == "no-measurable-effect"
    assert out["reference"]["from"] >= d[47]
    assert any("level shift" in c for c in out["confounders"])


def test_a_window_whose_two_sides_sit_at_different_levels_says_so():
    s = _series([100.0] * 30 + [115.0] * 7 + [135.0] * 30)
    d = _days(67)
    out = ee.measure(s, kind="window", start=d[30], end=d[36], count=True)
    assert any("is not the level before it" in c for c in out["confounders"])


def test_days_inside_another_occasion_are_left_out_of_the_reference_and_named():
    s = _series([100.0] * 90)
    d = _days(90)
    other = set(d[40:46])
    out = ee.measure(s, kind="onset", date=d[50], excluded=other, others=[{"name": "Other Day", "date": d[44]}])
    assert out["reference"]["days"] == 22
    assert any("Other Day" in c for c in out["confounders"])


def test_an_occasion_lift_is_measured_on_the_days_that_stood_out():
    # the calendar says 14 days before the peak; shoppers came only in the last 4
    levels = [100.0] * 90
    for i in range(56, 60):
        levels[i] = 190.0
    s = _series(levels, noise=0.05)
    d = _days(90)
    out = ee.measure(s, kind="occasion", peak=d[59], pre_days=14, post_days=2, count=True)
    assert out["verdict"] == "lift"
    ew = out["effectiveWindow"]
    assert ew["start"] == d[56] and ew["end"] == d[59] and ew["leadDays"] == 3
    assert 60 < out["relativeEffectPct"] < 120                # on the four days
    assert out["rangeEffect"]["relativeEffectPct"] < 40       # diluted over the 17-day range
    assert out["searchRange"] == {"start": d[45], "end": d[61]}
    assert out["postEffect"]["days"] == 2


def test_a_quiet_occasion_is_no_measurable_effect():
    s = _series([100.0] * 90, noise=0.05)
    d = _days(90)
    out = ee.measure(s, kind="occasion", peak=d[59], pre_days=10, post_days=1, count=True)
    assert out["verdict"] == "no-measurable-effect"
    assert out["effectiveWindow"] is None


def test_a_dip_days_before_the_peak_is_not_the_occasions():
    levels = [100.0] * 90
    for i in range(50, 53):
        levels[i] = 55.0                                      # nine to seven days before the peak
    s = _series(levels, noise=0.04)
    d = _days(90)
    out = ee.measure(s, kind="occasion", peak=d[59], pre_days=12, post_days=1, count=True)
    assert out["effectiveWindow"] is None
    assert out["verdict"] != "lift"
    low = [o for o in out["otherStandouts"] if o["direction"] == "below"]
    assert low and low[0]["start"] == d[50] and low[0]["daysBeforePeak"] == 7


def test_one_high_day_in_a_range_that_ran_low_is_a_standout_not_a_lift():
    levels = [100.0] * 90
    levels[50] = 150.0
    for i in range(53, 57):
        levels[i] = 60.0
    s = _series(levels, noise=0.04)
    d = _days(90)
    out = ee.measure(s, kind="occasion", peak=d[59], pre_days=12, post_days=1, count=True)
    assert out["verdict"] != "lift" and out["effectiveWindow"] is None
    assert any(o["direction"] == "above" and o["start"] == d[50] for o in out["otherStandouts"])


def test_two_orders_against_half_an_order_is_not_a_spike():
    # about one order a day: thin counts never make a single-day lift, and the verdict is indicative
    rng = np.random.default_rng(3)
    d = _days(120)
    s = {day: float(v) for day, v in zip(d, rng.poisson(1.0, 120))}
    s[d[70]] = 3.0
    out = ee.measure(s, kind="occasion", peak=d[75], pre_days=10, post_days=2, count=True)
    assert out["effectiveWindow"] is None
    assert out["confidence"] == "indicative"


def test_a_value_series_with_many_empty_days_reports_the_range_total_only():
    rng = np.random.default_rng(5)
    d = _days(120)
    s = {day: (float(rng.integers(500, 3000)) if rng.random() > 0.4 else 0.0) for day in d}
    out = ee.measure(s, kind="occasion", peak=d[75], pre_days=10, post_days=2)
    assert out["effectiveWindow"] is None and out["confidence"] == "indicative"
    assert "range total only" in out["reason"]


def test_a_ratio_skips_days_with_no_value_and_averages_the_days():
    d = _days(90)
    s = {day: 500.0 + (i % 5) for i, day in enumerate(d) if i not in (30, 31, 60)}
    out = ee.measure(s, kind="onset", date=d[50], additive=False, shifts=[])
    assert out["verdict"] == "no-measurable-effect"
    assert 495 < out["actual"] < 510 and out["days"] == 27   # a mean per day, not a sum; day 60 has no value


def test_a_ratio_given_as_numerator_and_denominator_is_pooled_and_shifts_come_from_the_denominator():
    # orders step 20 → 100 on day 40; average order value stays 500 throughout
    d = _days(100)
    orders = _series([20.0] * 40 + [100.0] * 60)
    sales = {day: orders[day] * (500.0 + (i % 7) * 4) for i, day in enumerate(d)}
    out = ee.measure(sales, kind="onset", date=d[60], denominator=orders)
    assert out["verdict"] == "no-measurable-effect"
    ev_days = d[60:88]
    assert out["actual"] == round(sum(sales[x] for x in ev_days) / sum(orders[x] for x in ev_days), 2)   # sum over sum
    assert out["reference"]["from"] >= d[38]                 # the reference stays this side of the orders step
    assert out["baseline"] == "level"


def test_run_measures_a_ratio_spec_from_its_two_sides():
    d = _days(100)
    orders = _series([80.0] * 100)
    calls = []

    def run_simple(spec, dims, filters, dr):
        calls.append(spec["metric"])
        return [{"date": day, "value": (v * 500.0 if spec["metric"] == "sales" else v)} for day, v in orders.items()]

    out = ee.run(
        {"spec": {"kind": "ratio", "numerator": {"kind": "simple", "table": "t", "metric": "sales"}, "denominator": {"kind": "simple", "table": "t", "metric": "orders"}}, "profile": {"kind": "ratio"}, "event": {"kind": "onset", "date": d[60]}},
        run_simple=run_simple,
        latest_day=lambda table, _: d[-1],
        date_col_for=lambda table: "date",
    )
    assert calls == ["sales", "orders"]
    assert out["verdict"] == "no-measurable-effect" and out["actual"] == 500.0 and out["expected"] == 500.0


def test_run_reads_the_event_from_the_payload_and_keeps_calendar_days_out():
    d = _days(120)
    s = _series([100.0] * 120)
    seen = {}

    def run_simple(spec, dims, filters, dr):
        seen.update(spec=spec, dims=dims, dr=dr)
        return [{"date": day, "value": v} for day, v in s.items()]

    calendar = {d[60]: {"phase": "peak", "label": "Some Day"}, d[61]: {"phase": "post", "label": "Some Day"}}
    out = ee.run(
        {"spec": {"kind": "simple", "table": "t", "baselineWindow": 7}, "profile": {"kind": "count"}, "event": {"kind": "onset", "date": d[70], "name": "New checkout"}},
        run_simple=run_simple,
        latest_day=lambda table, _: d[-1],
        date_col_for=lambda table: "date",
        calendar=calendar,
    )
    assert out["name"] == "New checkout" and out["verdict"] == "no-measurable-effect"
    assert out["reference"]["days"] == 26                    # 28 less the two calendar days
    assert any("Some Day" in c for c in out["confounders"])
    assert "baselineWindow" not in seen["spec"] and seen["dims"] == ["date"]


def test_run_finds_a_named_occasion_and_keeps_the_other_occasions_out():
    d = _days(150)
    levels = [100.0] * 150
    for i in range(96, 100):
        levels[i] = 180.0
    s = _series(levels, noise=0.05)
    occasions = [
        {"name": "Gift Day", "code": "gift_day", "peak": d[99], "preDays": 10, "postDays": 1},
        {"name": "Other Day", "code": "other_day", "peak": d[80], "preDays": 5, "postDays": 2},
        {"name": "Gift Day", "code": "gift_day", "peak": "2027-08-08", "preDays": 10, "postDays": 1},   # next year's: not begun
    ]
    out = ee.run(
        {"spec": {"kind": "simple", "table": "t"}, "profile": {"kind": "count"}, "event": {"kind": "occasion", "name": "gift day"}},
        run_simple=lambda *a: [{"date": day, "value": v} for day, v in s.items()],
        latest_day=lambda table, _: d[-1],
        date_col_for=lambda table: "date",
        occasions=occasions,
    )
    assert out["event"]["peak"] == d[99] and out["name"] == "Gift Day"
    assert out["verdict"] == "lift" and out["effectiveWindow"]["start"] == d[96]
    assert out["reference"]["days"] == 25                    # 28 less Other Day's peak and two post days
    assert any("Other Day" in c for c in out["confounders"])
    missing = ee.run(
        {"spec": {"kind": "simple", "table": "t"}, "profile": {"kind": "count"}, "event": {"kind": "occasion", "name": "Nothing Day"}},
        run_simple=lambda *a: [{"date": day, "value": v} for day, v in s.items()],
        latest_day=lambda table, _: d[-1],
        date_col_for=lambda table: "date",
        occasions=occasions,
    )
    assert missing["verdict"] == "cannot-tell" and "no occasion named" in missing["reason"]


def test_a_band_too_wide_to_see_an_ordinary_effect_is_cannot_tell():
    rng = np.random.default_rng(3)
    d = _days(120)
    s = {day: float(v) for day, v in zip(d, rng.poisson(1.0, 120))}
    out = ee.measure(s, kind="occasion", peak=d[75], pre_days=10, post_days=2, count=True)
    assert out["rangeEffect"]["bandPct"] > 50 and out["verdict"] == "cannot-tell"


def test_run_resolves_a_date_given_without_its_year():
    d = _days(150, start="2026-05-01")                      # the record ends 2026-09-27
    s = _series([100.0] * 150, start="2026-05-01")
    common = dict(run_simple=lambda *a: [{"date": day, "value": v} for day, v in s.items()], latest_day=lambda t, _: d[-1], date_col_for=lambda t: "date")
    body = {"spec": {"kind": "simple", "table": "t"}, "profile": {"kind": "count"}}
    assert ee.run({**body, "event": {"kind": "onset", "day": 5, "month": 8}}, **common)["event"]["start"] == "2026-08-05"
    assert ee.run({**body, "event": {"kind": "onset", "day": 5, "month": 11}}, **common)["event"]["start"] == "2025-11-05"   # this year's is still ahead


def test_run_measures_daily_figures_it_is_handed():
    d = _days(120)
    s = _series([100.0] * 70 + [170.0] * 50)

    def never(*a):
        raise AssertionError("the data service must not fetch when the series is given")

    out = ee.run(
        {"spec": {"kind": "registry", "fn": "x"}, "profile": {"kind": "amount"}, "series": s, "event": {"kind": "onset", "date": d[70]}},
        run_simple=never, latest_day=never, date_col_for=never,
    )
    assert out["verdict"] == "lift" and out["event"]["start"] == d[70]
    level = ee.run({"spec": {"kind": "registry", "fn": "x"}, "profile": {"kind": "level"}, "series": s, "event": {"kind": "onset", "date": d[70]}}, run_simple=never, latest_day=never, date_col_for=never)
    assert level["status"] == "not-tested"


def test_run_refuses_what_it_cannot_measure():
    args = dict(run_simple=lambda *a: [], latest_day=lambda t, _: "2026-09-01", date_col_for=lambda t: "date")
    assert ee.run({"spec": {"kind": "ratio"}, "profile": {"kind": "rate"}, "event": {"kind": "onset", "date": "2026-08-01"}}, **args)["status"] == "not-tested"
    assert ee.run({"spec": {"kind": "simple", "table": "t"}, "profile": {"kind": "level"}, "event": {"kind": "onset", "date": "2026-08-01"}}, **args)["status"] == "not-tested"
    assert ee.run({"spec": {"kind": "simple", "table": "t"}, "profile": {"kind": "count"}, "event": {"kind": "party"}}, **args)["status"] == "not-tested"
    assert ee.run({"spec": {"kind": "simple", "table": "t"}, "profile": {"kind": "count"}, "event": {"kind": "onset", "date": "2026-08-01"}}, **args)["status"] == "no-data"
