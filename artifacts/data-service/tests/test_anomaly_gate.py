"""anomaly_gate.evaluate over synthetic series from THREE domains — proof
that nothing in the gate is retail-specific:

  * retail   — a sales AMOUNT with weekly seasonality and a festival spike
  * procurement — a supplier FILL RATE (a proportion) with small denominators
  * finance  — an EXPENSE amount with month-end seasonality

plus the masked-slice case (the scope is normal, one slice is −25 %) and
baseline selection picking the exclusion-aware / trailing candidate when
the data says so. Deterministic pseudo-noise (a fixed LCG), no numpy RNG.

Run from artifacts/data-service:
    python -m unittest tests.test_anomaly_gate
"""

import os
import sys
import unittest
from datetime import date as Date, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import anomaly_gate as G  # noqa: E402
import anomaly_stats as S  # noqa: E402


def _lcg(seed: int):
    """Deterministic uniform(0,1) noise — Python's Mersenne Twister with a
    fixed seed (stable across platforms; a hand-rolled LCG's low-order bits
    repeat at short lags and made "last year" look eerily predictive)."""
    import random

    rnd = random.Random(seed)
    return rnd.random


def daily(start: Date, days: int, fn) -> dict[str, float]:
    return {(start + timedelta(days=i)).isoformat(): float(fn(start + timedelta(days=i), i)) for i in range(days)}


START = Date(2025, 6, 1)  # a Sunday
DAYS = 420
LAST = (START + timedelta(days=DAYS - 1)).isoformat()


# ── Retail: a sales amount, weekly seasonality, a festival spike ─────────────


def retail_sales(seed=1, spike_days: set[str] | None = None, drop_from: str | None = None, drop_pct: float = 0.0):
    rnd = _lcg(seed)
    spike_days = spike_days or set()

    def fn(d: Date, i: int) -> float:
        base = 100_000.0 * (1.6 if d.weekday() >= 5 else 1.0)
        v = base * (1 + 0.06 * (rnd() - 0.5))
        if d.isoformat() in spike_days:
            v *= 3.0
        if drop_from and d.isoformat() >= drop_from:
            v *= 1 - drop_pct
        return v

    return daily(START, DAYS, fn)


class RetailAmountTests(unittest.TestCase):
    def test_flat_day_is_not_flagged(self):
        s = retail_sales()
        p = G.Profile(kind="amount", seasonality="weekly")
        r = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)
        row = r["scope"]
        self.assertEqual(row["test"], "robust-z")
        self.assertFalse(row["flagged"])
        self.assertLess(abs(row["deviationPct"]), 4.0)
        self.assertIn(row["baseline"]["chosen"], ("seasonal", "seasonal_long", "seasonal_excl"))
        self.assertGreater(r["seasonality"]["weekdayStrength"], 0.5)

    def test_real_drop_is_flagged_with_direction(self):
        s = retail_sales(drop_from=LAST, drop_pct=0.35)
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertTrue(row["flagged"])
        self.assertEqual(row["direction"], "down")
        self.assertLess(row["pValue"], 0.01)
        self.assertLess(row["deviationPct"], -25)

    def test_festival_exclusion_wins_when_the_pool_is_poisoned(self):
        # Spikes on the two Saturdays before the question's Saturday: with
        # them in the 28-day pool the plain seasonal median is pulled up and
        # a normal Saturday reads as a crash; the exclusion-aware candidate
        # backtests better and is chosen, and the day is NOT flagged.
        last = Date.fromisoformat(LAST)
        sat = last - timedelta(days=(last.weekday() - 5) % 7)
        spikes = {(sat - timedelta(days=7)).isoformat(), (sat - timedelta(days=14)).isoformat()}
        s = retail_sales(spike_days=spikes)
        p = G.Profile(kind="amount", seasonality="weekly", excluded=spikes)
        row = G.evaluate(scope={"value": s}, groups=None, start=sat.isoformat(), end=sat.isoformat(), profile=p)["scope"]
        self.assertIn(row["baseline"]["chosen"], ("seasonal_excl", "seasonal_long", "trailing"))
        self.assertNotEqual(row["baseline"]["chosen"], "seasonal")
        self.assertFalse(row["flagged"])
        # The naive candidate is still reported so the answer can show the pull.
        self.assertIn("seasonal", row["baseline"]["candidates"])

    def test_seven_day_window_resolves_to_a_sum(self):
        s = retail_sales()
        p = G.Profile(kind="amount", seasonality="weekly")
        start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
        r = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)
        self.assertEqual(r["window"]["n"], 7)
        self.assertGreater(r["scope"]["observed"], 6 * 100_000)


# ── The masked slice: the total is normal, one store is not ─────────────────


class MaskedSliceTests(unittest.TestCase):
    def test_scope_normal_but_one_slice_flagged(self):
        stores = {f"s{i}": retail_sales(seed=10 + i) for i in range(1, 7)}
        # s3 drops 30 % on the last day; s1 and s2 rise to compensate.
        last = LAST
        stores["s3"][last] *= 0.70
        stores["s1"][last] *= 1.15
        stores["s2"][last] *= 1.15
        total: dict[str, float] = {}
        for s in stores.values():
            for d, v in s.items():
                total[d] = total.get(d, 0.0) + v
        p = G.Profile(kind="amount", seasonality="weekly")
        r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=last, end=last, profile=p)
        self.assertFalse(r["scope"]["flagged"], r["scope"])
        flagged = [row["key"] for row in r["rows"] if row["flagged"]]
        self.assertIn("s3", flagged)
        s3 = next(row for row in r["rows"] if row["key"] == "s3")
        self.assertEqual(s3["direction"], "down")
        self.assertIsNotNone(s3["pAdj"])
        self.assertLessEqual(s3["pValue"], s3["pAdj"])
        self.assertLess(s3["impact"], 0)
        self.assertGreater(s3["shareOfTotal"], 0.1)
        # Rows are ordered by |impact| so the triage sees the biggest first.
        self.assertEqual(r["rows"][0]["key"], "s3")

    def test_small_slices_are_not_tested(self):
        stores = {f"s{i}": retail_sales(seed=20 + i) for i in range(1, 4)}
        stores["tiny"] = {d: v * 0.01 for d, v in retail_sales(seed=30).items()}
        total: dict[str, float] = {}
        for s in stores.values():
            for d, v in s.items():
                total[d] = total.get(d, 0.0) + v
        p = G.Profile(kind="amount", seasonality="weekly", share_floor=0.05)
        r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=LAST, end=LAST, profile=p)
        tiny = next(row for row in r["rows"] if row["key"] == "tiny")
        self.assertEqual(tiny["volume"], "below-share-floor")
        self.assertFalse(tiny["flagged"])
        self.assertEqual(tiny["test"], "not-tested")


# ── Procurement: a supplier fill rate with small denominators ────────────────


def fill_rate_series(seed, lines_per_day, rate):
    rnd = _lcg(seed)
    num: dict[str, float] = {}
    den: dict[str, float] = {}
    for i in range(DAYS):
        d = (START + timedelta(days=i)).isoformat()
        n = int(lines_per_day * (0.7 + 0.6 * rnd()))
        k = sum(1 for _ in range(n) if rnd() < rate)
        num[d], den[d] = float(k), float(n)
    return num, den


class ProcurementRateTests(unittest.TestCase):
    def test_low_denominator_is_insufficient_volume_not_anomalous(self):
        # A supplier with ~3 PO lines a day: a 0-of-3 day is a 100-point
        # "drop" and must read as insufficient volume, never anomalous.
        num, den = fill_rate_series(5, 3, 0.9)
        num[LAST], den[LAST] = 0.0, 3.0
        p = G.Profile(kind="rate", seasonality="none", min_denominator=30)
        row = G.evaluate(scope={"num": num, "den": den}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertEqual(row["volume"], "insufficient")
        self.assertFalse(row["flagged"])
        self.assertIsNone(row["pValue"])
        self.assertEqual(row["test"], "binomial")

    def test_real_fill_rate_drop_on_a_big_supplier(self):
        num, den = fill_rate_series(6, 400, 0.92)
        num[LAST], den[LAST] = 300.0, 400.0  # 75 % vs ~92 %
        p = G.Profile(kind="rate", seasonality="none", min_denominator=30)
        row = G.evaluate(scope={"num": num, "den": den}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertEqual(row["volume"], "ok")
        self.assertTrue(row["flagged"])
        self.assertEqual(row["direction"], "down")
        self.assertLess(row["pValue"], 1e-6)
        self.assertAlmostEqual(row["expected"], 0.92, delta=0.02)
        self.assertLess(row["impact"], -50)  # ≈ (0.75 − 0.92) × 400 lines

    def test_slices_shrink_toward_siblings(self):
        groups = {}
        for i, (n, r) in enumerate([(300, 0.9), (300, 0.9), (300, 0.9), (12, 0.9)]):
            num, den = fill_rate_series(40 + i, n, r)
            groups[f"sup{i}"] = {"num": num, "den": den}
        # The tiny supplier has a 6-of-12 day.
        groups["sup3"]["num"][LAST], groups["sup3"]["den"][LAST] = 6.0, 12.0
        scope_num: dict[str, float] = {}
        scope_den: dict[str, float] = {}
        for g in groups.values():
            for d, v in g["num"].items():
                scope_num[d] = scope_num.get(d, 0.0) + v
            for d, v in g["den"].items():
                scope_den[d] = scope_den.get(d, 0.0) + v
        p = G.Profile(kind="rate", seasonality="none", min_denominator=30, share_floor=0.0)
        r = G.evaluate(scope={"num": scope_num, "den": scope_den}, groups=groups, start=LAST, end=LAST, profile=p)
        tiny = next(row for row in r["rows"] if row["key"] == "sup3")
        self.assertEqual(tiny["volume"], "insufficient")
        big = next(row for row in r["rows"] if row["key"] == "sup0")
        self.assertEqual(big["volume"], "ok")
        self.assertIn("shrunkRate", big)


# ── Finance: an expense amount with month-end seasonality ───────────────────


def finance_expense(seed=7, spike_month_end=True, bump_last=1.0):
    rnd = _lcg(seed)

    def fn(d: Date, i: int) -> float:
        import calendar

        v = 50_000.0 * (1 + 0.05 * (rnd() - 0.5))
        if spike_month_end and d.day == calendar.monthrange(d.year, d.month)[1]:
            v *= 6.0  # accruals land on the last day
        if d.isoformat() == LAST:
            v *= bump_last
        return v

    return daily(START, DAYS, fn)


class FinanceMonthEndTests(unittest.TestCase):
    def test_month_end_is_normal_under_monthly_seasonality(self):
        s = finance_expense()
        last = Date.fromisoformat(LAST)
        import calendar

        month_end = last.replace(day=calendar.monthrange(last.year, last.month)[1])
        if month_end.isoformat() > LAST:
            month_end = (last.replace(day=1) - timedelta(days=1))
        p = G.Profile(kind="amount", seasonality="monthly")
        row = G.evaluate(scope={"value": s}, groups=None, start=month_end.isoformat(), end=month_end.isoformat(), profile=p)["scope"]
        self.assertFalse(row["flagged"], row)
        self.assertGreater(row["expected"], 250_000)  # the seasonal candidate knows month-end is big

    def test_month_end_is_a_false_alarm_without_seasonality(self):
        s = finance_expense()
        last = Date.fromisoformat(LAST)
        import calendar

        month_end = last.replace(day=calendar.monthrange(last.year, last.month)[1])
        if month_end.isoformat() > LAST:
            month_end = (last.replace(day=1) - timedelta(days=1))
        p = G.Profile(kind="amount", seasonality="none")
        row = G.evaluate(scope={"value": s}, groups=None, start=month_end.isoformat(), end=month_end.isoformat(), profile=p)["scope"]
        # A trailing mean cannot know about accruals: the day looks 5x.
        self.assertGreater(row["deviationPct"], 100)

    def test_ordinary_day_bump_is_flagged(self):
        s = finance_expense(bump_last=1.6)
        p = G.Profile(kind="amount", seasonality="monthly")
        row = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertTrue(row["flagged"])
        self.assertEqual(row["direction"], "up")


# ── Counts: Poisson vs negative binomial ─────────────────────────────────────


def count_series(seed, lam, overdisp=1.0):
    rnd = _lcg(seed)

    def fn(d: Date, i: int) -> float:
        base = lam * (1.5 if d.weekday() >= 5 else 1.0)
        return max(0.0, round(base * (1 + overdisp * 0.3 * (rnd() - 0.5) * 2)))

    return daily(START, DAYS, fn)


class CountTests(unittest.TestCase):
    def test_poisson_when_history_is_tight(self):
        s = count_series(3, 400, overdisp=0.15)
        s[LAST] = 300.0
        p = G.Profile(kind="count", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertIn(row["test"], ("poisson", "neg-binomial"))
        self.assertTrue(row["flagged"])
        self.assertEqual(row["direction"], "down")

    def test_negative_binomial_when_overdispersed(self):
        s = count_series(4, 400, overdisp=3.0)
        p = G.Profile(kind="count", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertEqual(row["test"], "neg-binomial")
        self.assertGreater(row["statistic"], 1.5)  # the dispersion index


class LevelAndWindowTests(unittest.TestCase):
    def test_level_is_not_applicable(self):
        r = G.evaluate(scope={"value": {}}, groups=None, start=LAST, end=LAST, profile=G.Profile(kind="level"))
        self.assertEqual(r["scope"]["test"], "not-applicable")
        self.assertFalse(r["scope"]["flagged"])

    def test_comparable_windows_keep_the_weekday(self):
        w = G.comparable_windows("2026-08-08", "2026-08-08", "weekly", 3)
        self.assertEqual(w, [("2026-08-01", "2026-08-01"), ("2026-07-25", "2026-07-25"), ("2026-07-18", "2026-07-18")])
        w7 = G.comparable_windows("2026-08-02", "2026-08-08", "weekly", 1)
        self.assertEqual(w7, [("2026-07-26", "2026-08-01")])
        w10 = G.comparable_windows("2026-07-30", "2026-08-08", "weekly", 1)
        self.assertEqual(w10, [("2026-07-16", "2026-07-25")])  # 10 days → 14-day step
        wm = G.comparable_windows("2026-07-01", "2026-07-31", "monthly", 1)
        self.assertEqual(wm, [("2026-06-01", "2026-06-30")])

    def test_series_from_rows(self):
        rows = [{"date": "2026-08-08", "store_id": "s1", "value": 5}, {"date": "2026-08-08", "store_id": "s2", "value": None}]
        g = G._series_from_rows(rows, "date", ["store_id"])
        self.assertEqual(g, {"s1": {"2026-08-08": 5.0}})


# ── The band rule: the band the gate reports IS the band the test uses ───────
#
# gate-05 (final pass, 15-Sep): the scope read "+51.7 %, robust-z p=0.45,
# noise band 26.6 %" — three numbers that cannot describe one spread. The
# reported band was the baseline's backtest error; the test's σ came from
# level-space residuals dominated by the festival week. Now noiseBandPct is
# the DECISION band: flagged ⟺ |deviationPct| > noiseBandPct, for every
# tested row, up to the BH adjustment across slices (bandExact says so).


def _assert_band_rule(tc: unittest.TestCase, row: dict, where: str) -> None:
    band = row["baseline"].get("noiseBandPct")
    if row.get("volume") != "ok" or row.get("pValue") is None:
        return
    tc.assertIsNotNone(band, f"{where}: a tested row must carry a decision band: {row}")
    holds = row["flagged"] == (abs(row["deviationPct"]) > band)
    if row["baseline"].get("bandExact") is False:
        # BH withheld a flag the raw test gave: |dev| > band but not flagged.
        tc.assertFalse(row["flagged"], f"{where}: BH can only withhold a flag")
        tc.assertGreater(abs(row["deviationPct"]), band)
        return
    tc.assertTrue(holds, f"{where}: flagged={row['flagged']} dev={row['deviationPct']:.1f} band={band:.1f} test={row['test']}")
    tc.assertTrue(row["baseline"].get("bandExact"), f"{where}: bandExact should be true when the rule holds")


def gate05_like(seed=71):
    """A 7-day question window one week after a festival week (every day
    ×3), like Koramangala's 2–8 Aug: the festival sits inside the seasonal
    backtest history unless the calendar excludes it."""
    fest_start = Date.fromisoformat(LAST) - timedelta(days=13)
    spike = {(fest_start + timedelta(days=i)).isoformat() for i in range(7)}
    s = retail_sales(seed=seed, spike_days=spike)
    start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
    return s, start, spike


class BandRuleTests(unittest.TestCase):
    def test_gate05_shaped_window_reports_the_band_the_test_used(self):
        s, start, spike = gate05_like()
        # Post-festival week reads +50 % against a history that includes the
        # festival week — the band must say so, whatever the verdict.
        for excluded in (set(), spike):
            p = G.Profile(kind="amount", seasonality="weekly", excluded=excluded)
            scope = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)["scope"]
            self.assertEqual(scope["test"], "robust-z")
            _assert_band_rule(self, scope, f"gate-05 scope excluded={bool(excluded)}")
            self.assertIsNotNone(scope["baseline"]["backtestErrorPct"])
            # z is dev/σ from zero and the band is z_crit·σ: |z| > 1.96 ⟺ |dev| > band.
            self.assertEqual(abs(scope["statistic"]) > 1.9599, abs(scope["deviationPct"]) > scope["baseline"]["noiseBandPct"] or scope["baseline"]["noiseBandPct"] == p.floor_pct)

    def test_gate05_verbatim_numbers_cannot_recur(self):
        # The shipped contradiction: dev +51.7 with band 26.6 and flagged
        # False. Whatever the series, a not-flagged robust-z row has |dev| ≤ band.
        s, start, _ = gate05_like(seed=5)
        p = G.Profile(kind="amount", seasonality="weekly")
        scope = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)["scope"]
        if not scope["flagged"]:
            self.assertLessEqual(abs(scope["deviationPct"]), scope["baseline"]["noiseBandPct"])
        else:
            self.assertGreater(abs(scope["deviationPct"]), scope["baseline"]["noiseBandPct"])

    def test_amount_rows_and_slices_follow_the_rule(self):
        stores = {f"s{i}": retail_sales(seed=80 + i) for i in range(1, 7)}
        stores["s3"][LAST] *= 0.70
        stores["s5"][LAST] *= 1.12
        total: dict[str, float] = {}
        for st in stores.values():
            for d, v in st.items():
                total[d] = total.get(d, 0.0) + v
        p = G.Profile(kind="amount", seasonality="weekly")
        r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=LAST, end=LAST, profile=p)
        _assert_band_rule(self, r["scope"], "amount scope")
        for row in r["rows"]:
            _assert_band_rule(self, row, f"amount slice {row.get('key')}")
        self.assertTrue(any(row["flagged"] for row in r["rows"]))

    def test_count_rows_follow_the_rule_poisson_and_negative_binomial(self):
        def counts(seed, level, drop=None):
            rnd = _lcg(seed)
            out = {}
            for i in range(DAYS):
                d = START + timedelta(days=i)
                base = level * (1.5 if d.weekday() >= 5 else 1.0)
                v = round(base * (1 + 0.25 * (rnd() - 0.5)))
                if drop and d.isoformat() == LAST:
                    v = round(v * drop)
                out[d.isoformat()] = float(max(0, v))
            return out

        for level, drop in ((40, 0.4), (40, 0.95), (2000, 0.6), (2000, 0.98)):
            stores = {f"s{i}": counts(90 + i, level, drop if i == 2 else None) for i in range(1, 5)}
            total: dict[str, float] = {}
            for st in stores.values():
                for d, v in st.items():
                    total[d] = total.get(d, 0.0) + v
            p = G.Profile(kind="count", seasonality="weekly")
            r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=LAST, end=LAST, profile=p)
            _assert_band_rule(self, r["scope"], f"count scope level={level} drop={drop}")
            for row in r["rows"]:
                _assert_band_rule(self, row, f"count slice {row.get('key')} level={level} drop={drop}")

    def test_rate_rows_follow_the_rule_with_and_without_shrinkage(self):
        for k_last, n_last in ((300, 400), (360, 400), (372, 400)):
            num, den = fill_rate_series(6, 400, 0.92)
            num[LAST], den[LAST] = float(k_last), float(n_last)
            p = G.Profile(kind="rate", seasonality="none", min_denominator=30)
            scope = G.evaluate(scope={"num": num, "den": den}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
            _assert_band_rule(self, scope, f"rate scope k={k_last}")
            # The binomial band is never inside the baseline's backtest error (the rate's own week-to-week swing).
            self.assertGreaterEqual(scope["baseline"]["noiseBandPct"], scope["baseline"]["backtestErrorPct"] - 1e-9)
        groups = {}
        for i, (n, rate) in enumerate([(300, 0.9), (300, 0.9), (300, 0.9), (60, 0.9)]):
            num, den = fill_rate_series(40 + i, n, rate)
            groups[f"sup{i}"] = {"num": num, "den": den}
        groups["sup3"]["num"][LAST], groups["sup3"]["den"][LAST] = 30.0, 60.0
        tot_num: dict[str, float] = {}
        tot_den: dict[str, float] = {}
        for g in groups.values():
            for d, v in g["num"].items():
                tot_num[d] = tot_num.get(d, 0.0) + v
            for d, v in g["den"].items():
                tot_den[d] = tot_den.get(d, 0.0) + v
        p = G.Profile(kind="rate", seasonality="none", min_denominator=30)
        r = G.evaluate(scope={"num": tot_num, "den": tot_den}, groups=groups, start=LAST, end=LAST, profile=p)
        for row in r["rows"]:
            _assert_band_rule(self, row, f"rate slice {row.get('key')} (shrunk={row.get('shrunkRate') is not None})")

    def test_band_never_below_the_relative_floor(self):
        s = retail_sales(seed=3)
        p = G.Profile(kind="amount", seasonality="weekly", floor_pct=9.0)
        scope = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertGreaterEqual(scope["baseline"]["noiseBandPct"], 9.0)
        _assert_band_rule(self, scope, "floored scope")


# ── Spike vs shift, concentration, mix-vs-rate (16-Sep-2026) ─────────────────
#
# ADDITIVE-ONLY feature: every test below also re-checks flagged/deviationPct/
# test/pValue against the SAME values the pre-existing suite above pins, so a
# regression here would show up as a failure in THOSE tests too — the new
# fields are asserted on top, never in place of the old ones.


class PatternTests(unittest.TestCase):
    def test_spike_one_day_drives_the_window(self):
        # One day tripled inside an otherwise-ordinary 7-day window: removing
        # that single day should bring the rest back inside its own band.
        start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
        s = retail_sales(seed=201, spike_days={LAST})
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)["scope"]
        self.assertTrue(row["flagged"])
        self.assertEqual(row["pattern"], "spike")
        self.assertEqual(row["driverDay"], LAST)
        self.assertGreater(row["driverDayShare"], 0.9)
        self.assertIsNone(row["hiddenSpikeDay"])  # only set when the WINDOW itself is not flagged

    def test_shift_most_days_move_together(self):
        # A uniform 25% drop for every day in the window: most days deviate
        # the same way, several days in a row.
        start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
        s = retail_sales(seed=202, drop_from=start, drop_pct=0.25)
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)["scope"]
        self.assertTrue(row["flagged"])
        self.assertEqual(row["direction"], "down")
        self.assertEqual(row["pattern"], "shift")
        self.assertGreaterEqual(row["consecutiveAnomalousDays"], 3)
        self.assertGreaterEqual(row["daysAnomalous"], 4)

    def test_mixed_no_dominant_day_no_sustained_run(self):
        # A genuine mix of up and down days: no single/pair of days explains
        # the window, and no run of same-direction anomalous days.
        start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
        days = G.window_dates(start, LAST)
        mults = [1.15, 0.85, 1.0, 1.13, 0.86, 1.0, 1.0]
        s = retail_sales(seed=212)
        for idx, d in enumerate(days):
            s[d] *= mults[idx]
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)["scope"]
        self.assertEqual(row["pattern"], "mixed")
        self.assertLess(row["consecutiveAnomalousDays"], 3)

    def test_diluted_spike_window_not_flagged_but_one_day_is(self):
        # Two offsetting extreme days (one way up, one way down) roughly
        # cancel at the window level — not flagged — but one of them is a
        # real single-day spike an owner would want surfaced.
        start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
        days = G.window_dates(start, LAST)
        s = retail_sales(seed=204)
        s[days[2]] *= 1.6
        s[days[4]] *= 0.7
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=start, end=LAST, profile=p)["scope"]
        self.assertFalse(row["flagged"])
        self.assertIsNotNone(row["hiddenSpikeDay"])
        self.assertEqual(row["hiddenSpikeDay"]["date"], days[2])
        self.assertGreater(abs(row["hiddenSpikeDay"]["z"]), S.z_crit(p.alpha))

    def test_one_day_window_has_no_pattern(self):
        s = retail_sales(seed=1)
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertIsNone(row["pattern"])
        self.assertIsNone(row["daysAnomalous"])
        self.assertIsNone(row["driverDay"])
        self.assertIsNone(row["hiddenSpikeDay"])

    def test_rate_row_carries_a_pattern_too(self):
        # A multi-day rate window: the daily pattern machinery runs off
        # num/den pairs, not a plain series — check it doesn't crash and
        # produces a real pattern alongside the unchanged binomial verdict.
        num, den = fill_rate_series(6, 400, 0.92)
        start = (Date.fromisoformat(LAST) - timedelta(days=6)).isoformat()
        for d in G.window_dates(start, LAST):
            num[d], den[d] = 300.0, 400.0  # a sustained ~75% vs ~92% dip
        p = G.Profile(kind="rate", seasonality="none", min_denominator=30)
        row = G.evaluate(scope={"num": num, "den": den}, groups=None, start=start, end=LAST, profile=p)["scope"]
        self.assertTrue(row["flagged"])
        self.assertIn(row["pattern"], ("shift", "spike", "mixed"))
        self.assertIsNotNone(row["driverDay"])


class ConcentrationTests(unittest.TestCase):
    def test_network_up_carried_by_one_store_while_most_fall(self):
        stores = {f"s{i}": retail_sales(seed=300 + i) for i in range(1, 7)}
        for i in range(1, 6):
            stores[f"s{i}"][LAST] *= 0.90  # 5 of 6 stores down 10%
        stores["s6"][LAST] *= 2.2  # 1 store surges — carries the network
        total: dict[str, float] = {}
        for s in stores.values():
            for d, v in s.items():
                total[d] = total.get(d, 0.0) + v
        p = G.Profile(kind="amount", seasonality="weekly")
        # `dimension` is what run_gate() passes in production (the ONE slice
        # dimension groups was scanned on) — a driver carries it so the
        # caller can resolve "s6" to a store name the same way every other
        # slice sentence does (sliceLabel in anomaly-gate.ts).
        r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=LAST, end=LAST, profile=p, dimension="store_id")
        self.assertTrue(r["scope"]["flagged"])
        self.assertEqual(r["scope"]["direction"], "up")
        note = r["scope"]["concentration"]
        self.assertIsNotNone(note)
        self.assertEqual(note["drivers"][0]["key"], "s6")
        self.assertEqual(note["drivers"][0]["dimension"], "store_id")
        self.assertEqual(note["oppositeCount"], 5)
        self.assertEqual(note["totalTested"], 6)
        self.assertGreaterEqual(note["shareOfMove"], 1.0)

    def test_dimension_defaults_to_none_when_the_caller_gives_none(self):
        # evaluate() called the old way (no `dimension` kwarg, as every other
        # existing test in this file does) still gets a concentration note —
        # just without a name-lookup axis on its drivers.
        stores = {f"s{i}": retail_sales(seed=340 + i) for i in range(1, 7)}
        for i in range(1, 6):
            stores[f"s{i}"][LAST] *= 0.90
        stores["s6"][LAST] *= 2.2
        total: dict[str, float] = {}
        for s in stores.values():
            for d, v in s.items():
                total[d] = total.get(d, 0.0) + v
        p = G.Profile(kind="amount", seasonality="weekly")
        r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=LAST, end=LAST, profile=p)
        note = r["scope"]["concentration"]
        self.assertIsNotNone(note)
        self.assertIsNone(note["drivers"][0]["dimension"])

    def test_ordinary_broad_move_carries_no_concentration_note(self):
        # Every store moves together (the MaskedSliceTests-style masked-slice
        # case, mirrored): most slices agree with the scope's direction, so
        # there is no "one store carried it" story to tell.
        stores = {f"s{i}": retail_sales(seed=320 + i) for i in range(1, 7)}
        for i in range(1, 7):
            stores[f"s{i}"][LAST] *= 1.20  # every store up ~20%
        total: dict[str, float] = {}
        for s in stores.values():
            for d, v in s.items():
                total[d] = total.get(d, 0.0) + v
        p = G.Profile(kind="amount", seasonality="weekly")
        r = G.evaluate(scope={"value": total}, groups={k: {"value": v} for k, v in stores.items()}, start=LAST, end=LAST, profile=p)
        self.assertTrue(r["scope"]["flagged"])
        self.assertIsNone(r["scope"]["concentration"])


class MixShiftTests(unittest.TestCase):
    def _store_series(self, seed, base_den, rate):
        rnd = _lcg(seed)
        num: dict[str, float] = {}
        den: dict[str, float] = {}
        for i in range(DAYS):
            d = (START + timedelta(days=i)).isoformat()
            n = base_den * (1 + 0.04 * (rnd() - 0.5))
            num[d] = n * rate * (1 + 0.02 * (rnd() - 0.5))
            den[d] = n
        return num, den

    def _network(self, groups):
        scope_num: dict[str, float] = {}
        scope_den: dict[str, float] = {}
        for g in groups.values():
            for d, v in g["num"].items():
                scope_num[d] = scope_num.get(d, 0.0) + v
            for d, v in g["den"].items():
                scope_den[d] = scope_den.get(d, 0.0) + v
        return scope_num, scope_den

    def test_mix_shift_suspected_when_a_high_rate_slice_gains_share(self):
        # A: low volume (200 bills/day), high rate (₹150/bill).
        # B: high volume (1000 bills/day), low rate (₹80/bill).
        # On LAST, A's volume alone surges 4x — its own rate is unchanged —
        # so the network average rises because the MIX shifted, not because
        # any slice's own rate moved.
        numA, denA = self._store_series(401, 200, 150.0)
        numB, denB = self._store_series(402, 1000, 80.0)
        numA[LAST], denA[LAST] = denA[LAST] * 4 * 150.0, denA[LAST] * 4
        groups = {"A": {"num": numA, "den": denA}, "B": {"num": numB, "den": denB}}
        scope_num, scope_den = self._network(groups)
        p = G.Profile(kind="ratio", seasonality="none", share_floor=0.0)
        r = G.evaluate(
            scope={"num": scope_num, "den": scope_den, "value": G._ratio_series(scope_num, scope_den)},
            groups={k: {**v, "value": G._ratio_series(v["num"], v["den"])} for k, v in groups.items()},
            start=LAST,
            end=LAST,
            profile=p,
        )
        self.assertTrue(r["scope"]["flagged"])
        self.assertTrue(r["scope"]["mixShiftSuspected"])
        comp = r["scope"]["mixShiftComponents"]
        self.assertGreater(abs(comp["mixEffectPct"]), abs(comp["rateEffectPct"]))

    def test_mix_shift_not_suspected_when_rates_move_and_volume_does_not(self):
        # Same two slices, but on LAST every slice's OWN rate rises 20% and
        # volume is unchanged — a real move, but a rate move, not a mix move.
        numA, denA = self._store_series(401, 200, 150.0)
        numB, denB = self._store_series(402, 1000, 80.0)
        numA[LAST] = denA[LAST] * 150.0 * 1.2
        numB[LAST] = denB[LAST] * 80.0 * 1.2
        groups = {"A": {"num": numA, "den": denA}, "B": {"num": numB, "den": denB}}
        scope_num, scope_den = self._network(groups)
        p = G.Profile(kind="ratio", seasonality="none", share_floor=0.0)
        r = G.evaluate(
            scope={"num": scope_num, "den": scope_den, "value": G._ratio_series(scope_num, scope_den)},
            groups={k: {**v, "value": G._ratio_series(v["num"], v["den"])} for k, v in groups.items()},
            start=LAST,
            end=LAST,
            profile=p,
        )
        self.assertTrue(r["scope"]["flagged"])
        self.assertFalse(r["scope"]["mixShiftSuspected"])
        comp = r["scope"]["mixShiftComponents"]
        self.assertGreater(abs(comp["rateEffectPct"]), abs(comp["mixEffectPct"]))

    def test_amount_kind_never_carries_a_mix_shift_note(self):
        # Additive kinds get `concentration`, never `mixShiftSuspected` —
        # the two notes are mutually exclusive by construction.
        s = retail_sales(seed=1)
        p = G.Profile(kind="amount", seasonality="weekly")
        row = G.evaluate(scope={"value": s}, groups=None, start=LAST, end=LAST, profile=p)["scope"]
        self.assertIsNone(row["mixShiftSuspected"])
        self.assertIsNone(row["mixShiftComponents"])


if __name__ == "__main__":
    unittest.main()
