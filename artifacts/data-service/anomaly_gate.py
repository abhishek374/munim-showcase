"""
Anomaly gate v2 — from daily series to an evidence table.

`evaluate(...)` is pure (series in, rows out) so the three-domain synthetic
tests exercise it without a data service; `run_gate(...)` is the thin fetch
layer main.py's POST /data/anomaly-gate calls with its own executor
functions injected (the metric semantics stay in one place — main.py /
metric_sql — exactly as metric_sql takes date_col_for / virtual_dims from
main.py rather than importing it).

Design: .agents/specs/anomaly-gate-v2.md §4–§6.

  1. Resolve the question window (start, end, n) on the table's latest date.
  2. Fetch the scope's daily series (and each group's when a dimension is
     given) over `historyDays` of history — one DuckDB statement each.
  3. Baseline candidates (seasonal / seasonal_excl / seasonal_long /
     trailing / last_year / target), each backtested on the last K
     comparable windows; the lowest median |error| wins, the runner-up is
     reported, and the chosen baseline's residual history is what the test
     reads.
  4. A test by metric kind (amount / average / ratio → robust z; count →
     Poisson or negative binomial; rate → binomial with a denominator floor
     and empirical-Bayes shrinkage for slices).
  5. Benjamini–Hochberg across the slice rows; the share floor decides which
     values are tested at all.

Nothing in here knows what a store, a festival or a rupee is: the
seasonality period, the excluded dates, the metric kind and the slice
dimension all arrive as parameters.
"""

from __future__ import annotations

import calendar
import math
from dataclasses import dataclass, field
from datetime import date as Date, timedelta
from typing import Any, Callable

import anomaly_stats as S
import change_points

Series = dict[str, float]  # ISO date → value

KINDS = ("amount", "count", "average", "rate", "ratio", "level")
# More distinct values than this over the window is an identifier, not a
# slice dimension (a session / customer / order id) — refused, see run_gate.
MAX_GROUPS = 400
SEASONALITIES = ("weekly", "monthly", "business-day", "none")


@dataclass
class Profile:
    kind: str = "amount"
    seasonality: str = "weekly"
    floor_pct: float = 4.0
    min_denominator: int = 30
    target_per_day: float | None = None
    share_floor: float = 0.05
    backtest_windows: int = 8
    lookback_days: int = 28
    long_lookback_days: int = 56
    alpha: float = 0.05
    excluded: set[str] = field(default_factory=set)
    # Regime-aware mode (run_gate, payload `regimes`): the first day of the
    # regime the window sits in — no baseline pool or backtest window reaches
    # back past it — and whether the trend-following candidate is offered.
    history_floor: str | None = None
    trend: bool = False
    # A caller's choice of baseline (payload profile.preferBaseline): used in
    # place of the backtest's winner when it can be computed for this series.
    # For a metric that must be read against the same baseline as another —
    # the components of a headline metric.
    prefer: str | None = None

    @classmethod
    def from_payload(cls, p: dict | None, excluded: set[str] | None = None) -> "Profile":
        p = p or {}
        kind = p.get("kind") if p.get("kind") in KINDS else "amount"
        season = p.get("seasonality") if p.get("seasonality") in SEASONALITIES else "weekly"
        return cls(
            kind=kind,
            seasonality=season,
            floor_pct=float(p.get("floorPct", 4.0) or 0.0),
            min_denominator=int(p.get("minDenominator", 30) or 0),
            target_per_day=(float(p["target"]) if p.get("target") is not None else None),
            share_floor=float(p.get("shareFloor", 0.05) or 0.0),
            backtest_windows=int(p.get("backtestWindows", 8) or 8),
            excluded=set(excluded or ()),
            prefer=(p.get("preferBaseline") if isinstance(p.get("preferBaseline"), str) else None),
        )

    @property
    def additive(self) -> bool:
        return self.kind in ("amount", "count")

    @property
    def fill_missing(self) -> float | None:
        # A date with no rows is a zero for an additive series (nothing was
        # sold) and undefined for a per-period statistic.
        return 0.0 if self.kind in ("amount", "count", "rate") else None


# ── Windows ──────────────────────────────────────────────────────────────────


def window_dates(start: str, end: str) -> list[str]:
    s, e = Date.fromisoformat(start), Date.fromisoformat(end)
    return [(s + timedelta(days=i)).isoformat() for i in range((e - s).days + 1)]


def _add_months(d: Date, k: int) -> Date:
    """`d` moved k months, phase-aligned: a day nearer the END of its month
    keeps its distance from the month end (the 31st → the 30th of a 30-day
    month, and the last day stays the last day — where accruals, payroll and
    close land), a day nearer the start keeps its day-of-month."""
    total = d.year * 12 + d.month - 1 + k
    y, m = total // 12, total % 12 + 1
    src_len = calendar.monthrange(d.year, d.month)[1]
    dst_len = calendar.monthrange(y, m)[1]
    from_end = src_len - d.day
    if from_end < d.day - 1:
        return Date(y, m, max(1, dst_len - from_end))
    return Date(y, m, min(d.day, dst_len))


def comparable_windows(start: str, end: str, seasonality: str, k: int) -> list[tuple[str, str]]:
    """The k windows before [start, end] that are comparable under the
    declared seasonality: weekly / business-day step in whole weeks (a
    one-day window is scored on the same weekday of the last k weeks),
    monthly steps in months, none steps by the window length."""
    s, e = Date.fromisoformat(start), Date.fromisoformat(end)
    n = (e - s).days + 1
    out: list[tuple[str, str]] = []
    if seasonality == "monthly":
        for j in range(1, k + 1):
            out.append((_add_months(s, -j).isoformat(), _add_months(e, -j).isoformat()))
        return out
    step = n if seasonality == "none" else max(7, ((n + 6) // 7) * 7)
    for j in range(1, k + 1):
        out.append(((s - timedelta(days=j * step)).isoformat(), (e - timedelta(days=j * step)).isoformat()))
    return out


def observed_sum(series: Series, days: list[str], fill: float | None) -> float | None:
    vals = []
    for d in days:
        v = series.get(d)
        if v is None:
            v = fill
        if v is not None:
            vals.append(float(v))
    if not vals:
        return None
    return float(sum(vals))


def observed_stat(series: Series, days: list[str], profile: Profile) -> float | None:
    """The window's observed figure: a sum for additive kinds, the mean of
    the per-day statistic otherwise (an average of averages, weighted
    equally by day — the executor's own MEDIAN-over-window would need the
    raw rows; the daily mean is the honest series-level reading)."""
    if profile.additive:
        return observed_sum(series, days, profile.fill_missing)
    vals = [float(series[d]) for d in days if series.get(d) is not None]
    return (sum(vals) / len(vals)) if vals else None


# ── Baseline candidates ──────────────────────────────────────────────────────


def _seasonal_monthly(series: Series, days: list[str], months: int, excluded: set[str], fill: float | None) -> float | None:
    import numpy as np

    total, hit = 0.0, False
    window_set = set(days)
    for d in days:
        day = Date.fromisoformat(d)
        pool, raw = [], []
        for j in range(1, months + 1):
            pd_ = _add_months(day, -j).isoformat()
            if pd_ in window_set:
                continue
            v = series.get(pd_)
            if v is None:
                v = fill
            if v is None:
                continue
            raw.append(float(v))
            if pd_ not in excluded:
                pool.append(float(v))
        if len(pool) < 2 and len(raw) >= 2:
            pool = raw
        if not pool:
            continue
        total += float(np.median(pool))
        hit = True
    return total if hit else None


def candidate_expectation(name: str, series: Series, days: list[str], profile: Profile) -> float | None:
    """One candidate's expectation for `days` — a SUM over the window for
    every kind (the caller turns it into a per-day mean for non-additive
    kinds)."""
    fill = profile.fill_missing
    season = profile.seasonality
    period = 7
    # Regime floor: a pool never reaches back past the first day of the
    # regime. A pool that would be shorter than MIN_REGIME_POOL days is not a
    # baseline at all — which is also what drops a backtest window that sits
    # too close to (or before) the level change.
    floored = profile.history_floor is not None and season != "monthly"
    lb, lb_long = profile.lookback_days, profile.long_lookback_days
    if floored:
        gap = (Date.fromisoformat(min(days)) - Date.fromisoformat(profile.history_floor)).days
        lb, lb_long = min(lb, gap), min(lb_long, gap)
        if lb < MIN_REGIME_POOL and name in ("seasonal", "seasonal_excl", "seasonal_long", "trailing", "seasonal_trend", "last_year"):
            return None
    else:
        gap = 10**6
    if name == "seasonal":
        if season == "monthly":
            return _seasonal_monthly(series, days, 6, set(), fill)
        if season == "none":
            return None
        return S.seasonal_median_expectation(series, days, lb, period, set(), None if season == "business-day" else fill)
    if name == "seasonal_excl":
        if not profile.excluded:
            return None
        if season == "monthly":
            return _seasonal_monthly(series, days, 6, profile.excluded, fill)
        if season == "none":
            return None
        return S.seasonal_median_expectation(series, days, lb, period, profile.excluded, None if season == "business-day" else fill)
    if name == "seasonal_long":
        if season == "monthly":
            return _seasonal_monthly(series, days, 12, profile.excluded, fill)
        if season == "none":
            return None
        if floored and lb_long <= lb:
            return None                      # the regime is no longer than the short pool: the same baseline
        return S.seasonal_median_expectation(series, days, lb_long, period, profile.excluded, None if season == "business-day" else fill)
    if name == "trailing":
        return S.trailing_mean_expectation(series, days, lb, None if season == "business-day" else fill)
    if name == "trailing_7":
        # The plain recent level: the mean of the 7 days before the window.
        # On a series that keeps changing level it is hard to beat (it is the
        # forecast engine's own champion at 30 days on a brand that grew in
        # steps), so it competes here too; the backtest decides.
        if not profile.trend or season == "monthly":
            return None
        if floored and gap < 7:
            return None
        return S.trailing_mean_expectation(series, days, 7, None if season == "business-day" else fill)
    if name == "seasonal_trend":
        # The seasonal baseline moved along the slope the pool itself shows:
        # a same-weekday median sits about (lookback + 7) / 2 days behind the
        # day it is asked about, so on a steadily growing series it is always
        # low. Offered only when the slope is clearly there (|t| >= 3); the
        # backtest then decides whether following it predicts better.
        if not profile.trend or not profile.additive or season in ("monthly", "none"):
            return None
        base = S.seasonal_median_expectation(series, days, lb, period, profile.excluded, None if season == "business-day" else fill)
        slope = _pool_slope(series, days, lb, profile)
        if base is None or slope is None:
            return None
        step = slope * (lb + period) / 2.0
        if abs(step) > TREND_MAX_LOG:
            return None                      # a ramp, not a trend: extrapolating it is how a baseline runs away
        return base * math.exp(step)
    if name == "last_year":
        # The prior-year dates must honour the calendar exclusions too: 364
        # days before Sat 8 Aug 2026 is Sat 9 Aug 2025 — Raksha Bandhan that
        # year, a peak day. Aligning by weekday alone lands on a different
        # festival and "expects" a spike; the candidate is undefined then.
        if profile.excluded and any((Date.fromisoformat(d) - timedelta(days=364)).isoformat() in profile.excluded for d in days):
            return None
        return S.last_year_expectation(series, days, 364, None)
    if name == "target":
        if profile.target_per_day is None:
            return None
        return profile.target_per_day * len(days)
    return None


MIN_REGIME_POOL = 14     # days of in-regime history a baseline pool needs
MIN_REGIME_POINTS = 10   # in-regime backtest windows a regime needs before it is "normal"
DENSE_BACKTEST = 28      # in-regime backtest windows scored, one day apart
REGIME_LOOKBACK = 180    # how far back a level shift is looked for
TREND_MIN_DAYS = 21
TREND_MIN_T = 3.0
TREND_MAX_LOG = math.log(1.5)   # the trend candidate never moves the baseline by more than 1.5x


def _pool_slope(series: Series, days: list[str], lookback: int, profile: Profile) -> float | None:
    """Daily slope, in logs, of the `lookback` days before the window — None
    unless there are enough days and the slope is clearly not zero."""
    import numpy as np

    first = Date.fromisoformat(min(days))
    xs, ys = [], []
    for back in range(lookback, 0, -1):
        iso = (first - timedelta(days=back)).isoformat()
        if iso in profile.excluded:
            continue
        v = series.get(iso)
        if v is None:
            v = profile.fill_missing
        if v is None:
            continue
        xs.append(float(lookback - back))
        ys.append(float(v))
    if len(ys) < TREND_MIN_DAYS:
        return None
    y = np.asarray(ys)
    pos = y[y > 0]
    if not len(pos):
        return None
    z = np.log(y + float(np.median(pos)) * 0.05)
    x = np.asarray(xs)
    xc = x - x.mean()
    sxx = float(xc @ xc)
    if sxx <= 0:
        return None
    slope = float(xc @ (z - z.mean())) / sxx
    resid = z - z.mean() - slope * xc
    se = math.sqrt(float(resid @ resid) / max(len(y) - 2, 1) / sxx)
    if se <= 0 or abs(slope / se) < TREND_MIN_T:
        return None
    return slope


def locate_regime(series: Series, start: str, profile: Profile, window_days: int = 1) -> dict[str, Any] | None:
    """The regime the window [start, …] sits in: the latest level shift in the
    REGIME_LOOKBACK days BEFORE the window, located on the series itself
    (change_points.detect). `applied` says whether that regime has run long
    enough to be what "normal" is measured on — long enough to hold
    MIN_REGIME_POINTS backtest windows of this length, each with a
    MIN_REGIME_POOL-day pool behind it. Until then the baseline still
    reflects the level before it, and the caller says so. None when the
    level did not shift."""
    if not series:
        return None
    first = Date.fromisoformat(start)
    last = first - timedelta(days=1)
    lo = max(Date.fromisoformat(min(series)), last - timedelta(days=REGIME_LOOKBACK - 1))
    days, vals = [], []
    d = lo
    while d <= last:
        iso = d.isoformat()
        if iso not in profile.excluded:
            days.append(iso)
            vals.append(float(series.get(iso, 0.0)))
        d += timedelta(days=1)
    res = change_points.detect(days, vals)
    if res.get("status") != "ok" or not res["shifts"]:
        return None
    s = res["shifts"][-1]
    regime_days = (first - Date.fromisoformat(s["end"])).days
    return {
        "start": s["end"],
        "shiftStart": s["start"],
        "ratio": s["ratio"],
        "levelBefore": s["levelBefore"],
        "levelAfter": s["levelAfter"],
        "days": regime_days,
        "needsDays": MIN_REGIME_POOL + window_days + MIN_REGIME_POINTS - 1,
        "applied": regime_days >= MIN_REGIME_POOL + window_days + MIN_REGIME_POINTS - 1,
    }


CANDIDATES = ("seasonal", "seasonal_excl", "seasonal_long", "trailing", "last_year", "target", "trailing_7", "seasonal_trend")
# On a near-tie the calendar-aware pool wins: with equal backtest accuracy,
# declared knowledge (these dates distort a baseline) beats a naive pool.
PREFERENCE = ("seasonal_excl", "seasonal", "seasonal_long", "trailing", "last_year", "target", "trailing_7", "seasonal_trend", "pooled")
TIE_BAND_PCT = 0.25  # candidates within this many points of the best error are tied


def backtest_windows(start: str, end: str, profile: Profile) -> list[tuple[str, str]]:
    """The comparable windows a baseline is scored on. A window that lands on
    a calendar-excluded date (a festival, a month-end close) is a known
    abnormal day — scoring how well a baseline "predicts" it rewards
    nothing, so those windows are skipped when at least three others remain.
    Fewer than three and every window is kept (a thin history beats none)."""
    if profile.history_floor is not None and profile.seasonality != "monthly":
        # Inside a regime there may be only three or four whole weeks to score
        # a baseline on — too few for a spread. Score every window of this
        # length instead, one day apart, back to the first one whose pool
        # still fits in the regime: each is weekday-matched by the baseline
        # itself, and none overlaps the window being judged.
        s_, e_ = Date.fromisoformat(start), Date.fromisoformat(end)
        n_ = (e_ - s_).days + 1
        earliest = Date.fromisoformat(profile.history_floor) + timedelta(days=MIN_REGIME_POOL)
        windows = []
        for j in range(n_, n_ + DENSE_BACKTEST):
            ws_ = s_ - timedelta(days=j)
            if ws_ < earliest:
                break
            windows.append((ws_.isoformat(), (e_ - timedelta(days=j)).isoformat()))
    else:
        windows = comparable_windows(start, end, profile.seasonality, profile.backtest_windows)
    if not profile.excluded:
        return windows
    clean = [(ws, we) for ws, we in windows if not any(d in profile.excluded for d in window_dates(ws, we))]
    return clean if len(clean) >= 3 else windows


def rank_candidates(results: dict[str, dict[str, Any]], min_points: int = 0) -> list[str]:
    """Lowest backtest error first; within TIE_BAND_PCT of the best, the
    PREFERENCE order decides. A candidate with no backtest points cannot be
    scored and ranks last (it only wins when nothing else exists)."""
    scored = [(n, r["errorPct"]) for n, r in results.items() if r["errorPct"] is not None]
    unscored = [n for n, r in results.items() if r["errorPct"] is None]
    # Regime-aware mode: an error measured on one or two windows is not a
    # score — such a candidate ranks with the unscored when another has enough.
    if min_points and any(results[n].get("points", 0) >= min_points for n, _ in scored):
        thin = [n for n, _ in scored if results[n].get("points", 0) < min_points]
        scored = [(n, e) for n, e in scored if n not in thin]
        unscored = unscored + thin
    if not scored:
        return sorted(unscored, key=PREFERENCE.index)
    best = min(e for _, e in scored)
    tied = [n for n, e in scored if e <= best + TIE_BAND_PCT]
    rest = [n for n, e in scored if e > best + TIE_BAND_PCT]
    tied.sort(key=PREFERENCE.index)
    rest.sort(key=lambda n: (results[n]["errorPct"], PREFERENCE.index(n)))
    return tied + rest + sorted(unscored, key=PREFERENCE.index)


def _to_stat(total: float | None, days: list[str], profile: Profile) -> float | None:
    if total is None:
        return None
    return total if profile.additive else total / max(1, len(days))


def select_baseline(series: Series, start: str, end: str, profile: Profile) -> dict[str, Any]:
    """Backtest every candidate on the last K comparable windows and pick
    the lowest median |error|. Returns the chosen and runner-up names, each
    candidate's expectation for the question window and its error, and the
    chosen baseline's backtest history (observed, expected) — the residual
    history the tests read."""
    days = window_dates(start, end)
    windows = backtest_windows(start, end, profile)
    results: dict[str, dict[str, Any]] = {}
    for name in CANDIDATES:
        exp_now = _to_stat(candidate_expectation(name, series, days, profile), days, profile)
        if exp_now is None:
            continue
        obs_h, exp_h = [], []
        for ws, we in windows:
            wd = window_dates(ws, we)
            o = observed_stat(series, wd, profile)
            e = _to_stat(candidate_expectation(name, series, wd, profile), wd, profile)
            if o is None or e is None:
                continue
            obs_h.append(o)
            exp_h.append(e)
        err = S.median_abs_pct_error(obs_h, exp_h)
        results[name] = {"expected": exp_now, "errorPct": err, "history": (obs_h, exp_h), "points": len(obs_h)}
    if not results:
        return {"chosen": None, "runnerUp": None, "candidates": {}, "history": ([], [])}
    ranked = rank_candidates(results, 3 if (profile.trend or profile.history_floor is not None) else 0)
    chosen = ranked[0]
    runner = ranked[1] if len(ranked) > 1 else None
    if profile.prefer and profile.prefer in results and profile.prefer != chosen:
        chosen, runner = profile.prefer, ranked[0]      # the backtest's own winner stays visible as the runner-up
    return {
        "chosen": chosen,
        "runnerUp": runner,
        "candidates": {k: {"expected": v["expected"], "errorPct": v["errorPct"], "points": v["points"]} for k, v in results.items()},
        "history": results[chosen]["history"],
    }


# ── Tests ────────────────────────────────────────────────────────────────────


def _direction(observed: float | None, expected: float | None) -> str | None:
    if observed is None or expected is None:
        return None
    return "up" if observed > expected else ("down" if observed < expected else "flat")


def _pct(observed: float | None, expected: float | None) -> float | None:
    if observed is None or expected is None or expected == 0:
        return None
    return (observed - expected) / abs(expected) * 100.0


# ── Day-level pattern: spike vs sustained shift (16-Sep-2026) ────────────────
#
# ADDITIVE ONLY: nothing here changes a flag, a p-value or a verdict — the
# window-level test above already decided anomalous/not. This asks WHICH
# days inside the window carried the move: one or two days (a spike —
# pulling the driver day out brings the rest of the window back inside its
# own band) vs most days moving the same way (a shift). Domain-general like
# the rest of the module: no store, no festival, just dates and numbers.


def _daily_pairs(series: Series, days: list[str], profile: Profile, chosen: str) -> list[tuple[str, float, float, float]]:
    """(date, observed, expected, weight=1) at the CHOSEN baseline's own
    daily grain — the same candidate family the window's test reads, just
    evaluated one day at a time. Weight is always 1 for an amount / count /
    average / ratio row (observed and expected are already in the metric's
    own level units); `_daily_rate_pairs` below carries the day's
    denominator for a rate row instead."""
    out: list[tuple[str, float, float, float]] = []
    for d in days:
        obs = observed_stat(series, [d], profile)
        exp = _to_stat(candidate_expectation(chosen, series, [d], profile), [d], profile)
        if obs is None or exp is None:
            continue
        out.append((d, obs, exp, 1.0))
    return out


def _daily_rate_pairs(num: Series, den: Series, days: list[str], p0: float) -> list[tuple[str, float, float, float]]:
    """(date, k/n, p0, n) per day — p0 is the window's own chosen rate,
    held constant across days (the gate has no per-day baseline family for
    a rate); weight n makes the level deviation (k − n·p0) match `impact`'s
    own units, so `driverDayShare` reads the same way for every kind."""
    out: list[tuple[str, float, float, float]] = []
    for d in days:
        k, n = num.get(d), den.get(d)
        if k is None or n is None or n <= 0:
            continue
        out.append((d, k / n, p0, float(n)))
    return out


def pattern_analysis(pairs: list[tuple[str, float, float, float]], resid_pct_hist: list[float], band_pct: float | None, alpha: float, direction: str | None) -> dict[str, Any] | None:
    """spike / shift / mixed for a multi-day window, plus a diluted-spike
    candidate the caller attaches only when the WINDOW itself was not
    flagged (`hiddenSpikeCandidate`). None on fewer than 2 days, or when
    there is not enough backtest history to score a day (the same 3-point
    floor `robust_z` uses) — matches "null for 1-day windows / insufficient
    data" in the task.

      spike  — removing the day (or the two days) with the largest level
               deviation brings the rest of the window back inside its own
               decision band.
      shift  — at least half the days, or 3 in a row, deviate the same way
               as the window's own direction.
      mixed  — neither: a genuine mix of up and down days.

    `driverDay` / `driverDayShare` are in LEVEL units (observed − expected,
    weighted), the same units `impact` already uses, so "this day is N% of
    the window's move" means the same thing as everywhere else in the row.
    """
    if len(pairs) < 2 or len(resid_pct_hist) < 3:
        return None
    zc = S.z_crit(alpha)
    daily = []
    for d, o, e, w in pairs:
        pct = _pct(o, e)
        z = S.robust_z(pct, resid_pct_hist, center=False)[0] if pct is not None else None
        daily.append({"date": d, "pct": pct, "z": z, "level": (o - e) * w, "exp_level": e * w})
    if not daily:
        return None

    def is_finite_z(x: dict) -> bool:
        z = x["z"]
        return z is not None and math.isfinite(z)

    total_abs = sum(abs(x["level"]) for x in daily)
    driver = max(daily, key=lambda x: abs(x["level"]))
    driver_share = (abs(driver["level"]) / total_abs) if total_abs > 0 else None
    anomalous = [x for x in daily if is_finite_z(x) and abs(x["z"]) > zc]
    same_dir_dates = {x["date"] for x in anomalous if direction and ((x["level"] > 0) == (direction == "up"))}
    ordered = sorted(daily, key=lambda x: x["date"])
    best_run = run = 0
    for x in ordered:
        run = run + 1 if x["date"] in same_dir_dates else 0
        best_run = max(best_run, run)
    n = len(daily)
    band = band_pct if band_pct is not None else 0.0

    def within_band_excluding(dates: set[str]) -> bool:
        rest = [x for x in daily if x["date"] not in dates]
        rest_level = sum(x["level"] for x in rest)
        rest_exp = sum(abs(x["exp_level"]) for x in rest)
        return rest_exp == 0 or abs(rest_level / rest_exp * 100.0) <= band

    # "One or two days carry MOST of the deviation": require the excluded
    # day(s) to already dominate the total |deviation| before even checking
    # whether the rest sits back in-band — otherwise removing any two days
    # from a genuinely oscillating window can look like "the rest is fine"
    # by accident (two of seven alternating up/down days cancel a lot of
    # variance just by being gone).
    top2 = sorted(daily, key=lambda x: -abs(x["level"]))[:2]
    top2_dates = {x["date"] for x in top2}
    top2_share = (sum(abs(x["level"]) for x in top2) / total_abs) if total_abs > 0 else 0.0
    spike = (driver_share is not None and driver_share >= 0.5 and within_band_excluding({driver["date"]})) or (
        n >= 3 and top2_share >= 2 / 3 and within_band_excluding(top2_dates)
    )
    if spike:
        pattern = "spike"
    # "Most days move the same way" — same_dir_dates (not the raw
    # `anomalous` count) so two days splitting evenly up/down never reads
    # as a shift just because both happened to cross the threshold.
    elif len(same_dir_dates) >= max(1, n // 2) or best_run >= 3:
        pattern = "shift"
    else:
        pattern = "mixed"
    strongest = max(daily, key=lambda x: abs(x["z"]) if is_finite_z(x) else -1.0)
    hidden = (
        {"date": strongest["date"], "z": round(strongest["z"], 3), "deviationPct": round(strongest["pct"], 1) if strongest["pct"] is not None else None}
        if is_finite_z(strongest) and abs(strongest["z"]) > zc
        else None
    )
    return {
        "pattern": pattern,
        "daysAnomalous": len(anomalous),
        "consecutiveAnomalousDays": best_run,
        "driverDay": driver["date"],
        "driverDayShare": round(driver_share, 4) if driver_share is not None else None,
        "hiddenSpikeCandidate": hidden,
    }


def _apply_pattern(row: dict[str, Any], pairs: list[tuple[str, float, float, float]], resid_pct_hist: list[float], alpha: float) -> None:
    """Run pattern_analysis and write its fields onto `row` — shared by
    test_value_row and test_rate_row so the two call sites stay one line."""
    pat = pattern_analysis(pairs, resid_pct_hist, row["baseline"].get("noiseBandPct"), alpha, row.get("direction"))
    if pat is None:
        return
    row["pattern"] = pat["pattern"]
    row["daysAnomalous"] = pat["daysAnomalous"]
    row["consecutiveAnomalousDays"] = pat["consecutiveAnomalousDays"]
    row["driverDay"] = pat["driverDay"]
    row["driverDayShare"] = pat["driverDayShare"]
    if not row.get("flagged") and pat["hiddenSpikeCandidate"] is not None:
        row["hiddenSpikeDay"] = pat["hiddenSpikeCandidate"]


def test_value_row(series: Series, start: str, end: str, profile: Profile) -> dict[str, Any]:
    """amount / count / average / ratio(self): one row's statistics."""
    days = window_dates(start, end)
    observed = observed_stat(series, days, profile)
    sel = select_baseline(series, start, end, profile)
    chosen = sel["chosen"]
    row: dict[str, Any] = {
        "observed": observed,
        "expected": None,
        "deviationPct": None,
        "test": "not-applicable",
        "statistic": None,
        "pValue": None,
        "direction": None,
        "volume": "ok",
        "flagged": False,
        "baseline": {"chosen": chosen, "runnerUp": sel["runnerUp"], "candidates": sel["candidates"], "disagree": False, "noiseBandPct": None},
        # Day-level pattern (16-Sep-2026, see pattern_analysis) — advisory
        # only, never read by _flag/_band_holds. None until computed below,
        # and stays None for a 1-day window or a row with insufficient
        # history (there is no "pattern" inside a single day).
        "pattern": None,
        "daysAnomalous": None,
        "consecutiveAnomalousDays": None,
        "driverDay": None,
        "driverDayShare": None,
        "hiddenSpikeDay": None,
        # Concentration (scope, additive kinds only) / mix-vs-rate (scope,
        # ratio kind only) — set by evaluate() once the slice rows exist;
        # every row carries the key so the shape is uniform.
        "concentration": None,
        "mixShiftSuspected": None,
        "mixShiftComponents": None,
    }
    if chosen is None or observed is None:
        row["volume"] = "insufficient"
        return row
    expected = sel["candidates"][chosen]["expected"]
    row["expected"] = expected
    row["deviationPct"] = _pct(observed, expected)
    row["direction"] = _direction(observed, expected)
    row["baseline"]["backtestErrorPct"] = sel["candidates"][chosen]["errorPct"]
    obs_h, exp_h = sel["history"]
    # The chosen baseline's residual history in percent — read by the
    # count/robust-z tests below (unchanged) AND by pattern_analysis, so a
    # day is judged "anomalous" against the SAME spread the window test
    # itself uses, never a separately-invented one.
    resid_pct_hist = [r for r in (_pct(o, e) for o, e in zip(obs_h, exp_h)) if r is not None]
    band_up = band_down = None
    if profile.kind == "count":
        phi = S.dispersion(obs_h, exp_h)
        test, p = S.count_test(observed, expected, phi)
        row["test"] = test
        row["statistic"] = round(phi, 3) if phi is not None else None
        row["pValue"] = p
        band_up, band_down = S.count_decision_band(expected, phi, profile.alpha)
    else:
        # The residual history in PERCENT of each window's expectation, and
        # the z measured from zero: σ is then in the same units as
        # deviationPct and z_crit·σ is exactly the deviation at which the
        # test flips. (Until 15-Sep the history was in level units — a
        # festival week's residual dominated the MAD and σ came out at ~68 %
        # of expected while the reported band said 26.6 %: gate-05.)
        resid_pct = [_pct(o, e) for o, e in zip(obs_h, exp_h)]
        resid_pct = [r for r in resid_pct if r is not None]
        z, sigma = S.robust_z(row["deviationPct"] if row["deviationPct"] is not None else 0.0, resid_pct, center=False)
        row["test"] = "robust-z"
        row["statistic"] = (round(z, 3) if z is not None and abs(z) != float("inf") else (None if z is None else z))
        row["pValue"] = S.two_sided_normal_p(z) if z is not None else None
        if z is None:
            row["volume"] = "insufficient"
        elif sigma > 0:
            band_up = band_down = S.z_crit(profile.alpha) * sigma
        else:
            band_up = band_down = 0.0
    _set_decision_band(row, profile, band_up, band_down)
    row["flagged"] = _flag(row, profile)
    if len(days) >= 2:
        pairs = _daily_pairs(series, days, profile, chosen)
        _apply_pattern(row, pairs, resid_pct_hist, profile.alpha)
    # Would the runner-up have said something different?
    runner = sel["runnerUp"]
    if runner:
        alt_exp = sel["candidates"][runner]["expected"]
        alt_dev = _pct(observed, alt_exp)
        row["baseline"]["runnerUpExpected"] = alt_exp
        row["baseline"]["runnerUpDeviationPct"] = alt_dev
        row["baseline"]["disagree"] = _disagree(row["deviationPct"], alt_dev, profile.floor_pct)
    return row


def _disagree(dev: float | None, alt_dev: float | None, floor_pct: float) -> bool:
    """Would the runner-up baseline tell a different story — a different
    side of the noise floor, or the opposite sign (a −60 % under one pool
    that is +21 % under the other is exactly the case the answer must
    surface, not average away)?"""
    if dev is None or alt_dev is None:
        return False
    beyond = abs(dev) > floor_pct
    alt_beyond = abs(alt_dev) > floor_pct
    if beyond != alt_beyond:
        return True
    if beyond and alt_beyond and (dev > 0) != (alt_dev > 0):
        return True
    # Same side, both beyond the floor, but one says "a bit" and the other
    # "several times over" (+6 % vs +328 % on 1 Aug: last year's eve-of-
    # festival vs the ordinary-Saturday pool) — a different story too.
    big, small = max(abs(dev), abs(alt_dev)), min(abs(dev), abs(alt_dev))
    return big >= 4 * max(small, floor_pct) and big >= 3 * floor_pct


def _set_decision_band(row: dict[str, Any], profile: Profile, band_up: float | None, band_down: float | None) -> None:
    """baseline.noiseBandPct — the DECISION band: the |deviationPct| beyond
    which this row's test flags, on the row's own side of the expectation,
    never below the relative floor (a flag also needs |dev| > floor). The
    rule the answer may state as "normal range ±b %": a deviation inside it
    is never flagged, one outside it always is (bandExact says whether that
    holds for the row — false only when the BH adjustment across slices
    moved the decision). A binomial row also carries the baseline's backtest
    error, which its flag rule reads (see _flag)."""
    dev = row.get("deviationPct")
    side = band_down if (dev is not None and dev < 0) else band_up
    if side is None and (band_up is not None or band_down is not None):
        side = band_up if band_up is not None else band_down
    if side is None:
        row["baseline"]["noiseBandPct"] = None
        return
    band = max(float(side), profile.floor_pct)
    if row.get("test") == "binomial":
        err = row["baseline"].get("backtestErrorPct")
        if err is not None:
            band = max(band, float(err))
    row["baseline"]["noiseBandPct"] = band


def _flag(row: dict[str, Any], profile: Profile, p_key: str = "pValue") -> bool:
    p = row.get(p_key)
    if row.get("volume") != "ok" or p is None:
        return False
    if not (p < profile.alpha and S.relative_floor_ok(row.get("deviationPct"), profile.floor_pct)):
        return False
    if row.get("test") == "binomial":
        # A binomial test treats sessions as iid trials and knows nothing of
        # the rate's day-to-day variation; on 10,000 sessions a −7 % move is
        # "significant" even when the rate swings ±13 % week to week. The
        # chosen baseline's backtest error IS that variation — a rate is
        # flagged only beyond it (the robust-z and negative-binomial tests
        # already read the residual history for the same reason).
        err = row.get("baseline", {}).get("backtestErrorPct")
        dev = row.get("deviationPct")
        if err is not None and dev is not None and abs(dev) <= err:
            return False
    return True


def _band_holds(row: dict[str, Any]) -> bool | None:
    """flagged ⟺ |deviationPct| > noiseBandPct, for a tested row; None when
    the row carries no band to check."""
    band = row.get("baseline", {}).get("noiseBandPct")
    dev = row.get("deviationPct")
    if band is None or dev is None or row.get("volume") != "ok" or row.get("pValue") is None:
        return None
    return bool(row.get("flagged")) == (abs(dev) > band)


def _rate_candidate_history(name: str, num: Series, den: Series, windows: list[tuple[str, str]], rate_profile: Profile, pooled_k: float, pooled_n: float) -> tuple[list[float], list[float]]:
    """The CHOSEN rate candidate's own (observed, expected) backtest pairs,
    recomputed by name after `chosen` is known — a small duplicate of the
    per-candidate loop above (kept separate rather than folded in, so the
    `candidates` dict handed to `row["baseline"]["candidates"]` keeps its
    existing {expected, errorPct, points} shape). Feeds pattern_analysis's
    residual history; never read by the flag/p-value logic."""
    obs_h: list[float] = []
    exp_h: list[float] = []
    for ws, we in windows:
        wd = window_dates(ws, we)
        kk, nn = observed_sum(num, wd, 0.0) or 0.0, observed_sum(den, wd, 0.0) or 0.0
        if name == "pooled":
            if nn <= 0 or pooled_n - nn <= 0:
                continue
            obs_h.append(kk / nn)
            exp_h.append((pooled_k - kk) / (pooled_n - nn))
            continue
        hn, hd = candidate_expectation(name, num, wd, rate_profile), candidate_expectation(name, den, wd, rate_profile)
        if not nn or hn is None or hd is None or hd <= 0:
            continue
        obs_h.append(kk / nn)
        exp_h.append(hn / hd)
    return obs_h, exp_h


def test_rate_row(num: Series, den: Series, start: str, end: str, profile: Profile, siblings: list[tuple[float, float]] | None = None, parent_rate: float | None = None) -> dict[str, Any]:
    """rate: k of n against p0 (pooled over the comparable windows under the
    chosen baseline family), binomial, with the denominator floor and EB
    shrinkage toward the siblings when they are given."""
    days = window_dates(start, end)
    k = observed_sum(num, days, 0.0) or 0.0
    n = observed_sum(den, days, 0.0) or 0.0
    rate_profile = Profile(**{**profile.__dict__, "kind": "count"})
    # Candidate rates: each family's expectation on the numerator over the
    # denominator, backtested on the rate itself.
    windows = backtest_windows(start, end, profile)
    candidates: dict[str, dict[str, Any]] = {}
    for name in ("seasonal", "seasonal_excl", "seasonal_long", "trailing"):
        en = candidate_expectation(name, num, days, rate_profile)
        ed = candidate_expectation(name, den, days, rate_profile)
        if en is None or ed is None or ed <= 0:
            continue
        obs_h, exp_h = [], []
        for ws, we in windows:
            wd = window_dates(ws, we)
            kk, nn = observed_sum(num, wd, 0.0), observed_sum(den, wd, 0.0)
            hn, hd = candidate_expectation(name, num, wd, rate_profile), candidate_expectation(name, den, wd, rate_profile)
            if not nn or hn is None or hd is None or hd <= 0:
                continue
            obs_h.append(kk / nn)
            exp_h.append(hn / hd)
        candidates[name] = {"expected": en / ed, "errorPct": S.median_abs_pct_error(obs_h, exp_h), "points": len(obs_h)}
    # The pooled rate over the comparable windows — the classic p0.
    pk = pn = 0.0
    for ws, we in windows:
        wd = window_dates(ws, we)
        pk += observed_sum(num, wd, 0.0) or 0.0
        pn += observed_sum(den, wd, 0.0) or 0.0
    if pn > 0:
        # Its backtest: leave-one-out pooled rate against each window.
        obs_h, exp_h = [], []
        for ws, we in windows:
            wd = window_dates(ws, we)
            kk, nn = observed_sum(num, wd, 0.0) or 0.0, observed_sum(den, wd, 0.0) or 0.0
            if nn <= 0 or pn - nn <= 0:
                continue
            obs_h.append(kk / nn)
            exp_h.append((pk - kk) / (pn - nn))
        candidates["pooled"] = {"expected": pk / pn, "errorPct": S.median_abs_pct_error(obs_h, exp_h), "points": len(obs_h)}
    ranked = rank_candidates(candidates)
    row: dict[str, Any] = {
        "observed": (k / n) if n > 0 else None,
        "numerator": k,
        "denominator": n,
        "expected": None,
        "deviationPct": None,
        "test": "binomial",
        "statistic": None,
        "pValue": None,
        "direction": None,
        "volume": "ok",
        "flagged": False,
        "baseline": {"chosen": None, "runnerUp": None, "candidates": candidates, "disagree": False, "noiseBandPct": None},
        "pattern": None,
        "daysAnomalous": None,
        "consecutiveAnomalousDays": None,
        "driverDay": None,
        "driverDayShare": None,
        "hiddenSpikeDay": None,
        "concentration": None,
        "mixShiftSuspected": None,
        "mixShiftComponents": None,
    }
    if not ranked:
        row["volume"] = "insufficient"
        return row
    chosen, runner = ranked[0], (ranked[1] if len(ranked) > 1 else None)
    p0 = float(candidates[chosen]["expected"])
    row["baseline"].update({"chosen": chosen, "runnerUp": runner, "noiseBandPct": None, "backtestErrorPct": candidates[chosen]["errorPct"]})
    row["expected"] = p0
    if not S.sufficient_volume(n, p0, profile.min_denominator):
        row["volume"] = "insufficient"
        row["deviationPct"] = _pct(row["observed"], p0)
        row["direction"] = _direction(row["observed"], p0)
        return row
    if siblings:
        shrunk, strength = S.eb_shrink_rate(k, n, [s[0] for s in siblings], [s[1] for s in siblings], parent_rate)
        row["shrunkRate"] = shrunk
        row["priorStrength"] = strength
        quoted = shrunk
    else:
        quoted = row["observed"]
    row["deviationPct"] = _pct(quoted, p0)
    row["direction"] = _direction(quoted, p0)
    # The test reads the SAME rate the row quotes (the shrunk one when EB
    # shrinkage applied), so the decision band below is exact for the
    # deviation the reader sees.
    p0c = min(max(p0, 1e-9), 1 - 1e-9)
    n_int = int(round(n))
    k_tested = int(round(quoted * n)) if quoted is not None else int(round(k))
    row["pValue"] = S.binom_two_sided(k_tested, n_int, p0c)
    row["statistic"] = round((k_tested - n * p0) / max(1e-9, (n * p0 * (1 - p0)) ** 0.5), 3)
    _set_decision_band(row, profile, *S.binom_decision_band(n_int, p0c, profile.alpha))
    row["flagged"] = _flag(row, profile)
    if len(days) >= 2:
        chosen_obs_h, chosen_exp_h = _rate_candidate_history(chosen, num, den, windows, rate_profile, pk, pn)
        resid_pct_hist = [r for r in (_pct(o, e) for o, e in zip(chosen_obs_h, chosen_exp_h)) if r is not None]
        pairs = _daily_rate_pairs(num, den, days, p0)
        _apply_pattern(row, pairs, resid_pct_hist, profile.alpha)
    if runner:
        alt = float(candidates[runner]["expected"])
        alt_dev = _pct(quoted, alt)
        row["baseline"]["runnerUpExpected"] = alt
        row["baseline"]["runnerUpDeviationPct"] = alt_dev
        row["baseline"]["disagree"] = _disagree(row["deviationPct"], alt_dev, profile.floor_pct)
    return row


# ── Concentration (additive) / mix-vs-rate (ratio) — 16-Sep-2026 ─────────────
#
# A true Simpson's reversal cannot happen on an ADDITIVE metric (a sum): the
# network's move IS the sum of the slices' moves, so "the network rose while
# every slice fell" is arithmetically impossible. What CAN happen, and reads
# the same way to an owner, is concentration — the network moved because one
# or two slices carried it while most slices moved the other way. For a
# NON-additive ratio (a per-unit rate, e.g. avg bill value = net_sales ÷
# bills) the analogous question is mix vs rate: did the scope's average move
# because the SLICE MIX shifted (a higher-rate slice grew its share) or
# because slices' own rates changed? Both are advisory notes on the scope
# row only — neither ever touches a flag, a p-value or a verdict.


def _concentration_note(scope_row: dict[str, Any], slice_rows: list[dict[str, Any]], floor_pct: float, dimension: str | None) -> dict[str, Any] | None:
    """None unless the scope moved beyond its own floor AND most of the
    tested slices (more than half) moved the OTHER way while one or two
    slices in the scope's own direction account for the whole move (their
    |impact| sums to ≥100% of the scope's own |impact|). `dimension` — the
    slice dimension `slice_rows` were scanned on (store_id, category, …) —
    rides along on each driver so a caller can resolve a display name
    (store_id → store name) the same way every other slice sentence does;
    None when the caller has none to give (kept nullable so a slice_rows
    list stitched from several dimensions degrades to "no name lookup"
    rather than a wrong one)."""
    impact = scope_row.get("impact")
    if impact is None or impact == 0 or not S.relative_floor_ok(scope_row.get("deviationPct"), floor_pct):
        return None
    tested = [r for r in slice_rows if r.get("volume") == "ok" and r.get("impact") is not None]
    if len(tested) < 3:
        return None
    same_sign = [r for r in tested if (r["impact"] >= 0) == (impact >= 0)]
    opposite = [r for r in tested if (r["impact"] >= 0) != (impact >= 0)]
    if len(opposite) <= len(tested) / 2:
        return None  # not "most slices moved the other way"
    ranked = sorted(same_sign, key=lambda r: -abs(r["impact"]))
    drivers: list[dict[str, Any]] = []
    cum = 0.0
    total_abs = sum(abs(r["impact"]) for r in tested) or 1.0
    for r in ranked[:2]:
        cum += abs(r["impact"])
        drivers.append({"dimension": dimension, "key": r["key"], "impactShare": round(abs(r["impact"]) / total_abs, 4)})
        if cum >= abs(impact):
            break
    if not drivers or cum < abs(impact):
        return None
    return {
        "drivers": drivers,
        "oppositeCount": len(opposite),
        "totalTested": len(tested),
        "shareOfMove": round(cum / abs(impact), 4),
    }


def _mix_rate_note(groups: dict[str, dict[str, Series | None]], days: list[str], profile: Profile, floor_pct: float) -> dict[str, Any] | None:
    """RATIO kind only (a real numerator/denominator per slice — a plain
    "average" spec has no denominator series the gate can read today, see
    the 16-Sep report). An EXACT bridge, no residual term:

        share_i = w_i ÷ Σw   (w = the slice's denominator, e.g. bills)
        mixEffect  = Σ (share_now_i − share_base_i) · rate_base_i
        rateEffect = Σ share_now_i · (rate_now_i − rate_base_i)
        mixEffect + rateEffect ≡ rate_now(weighted) − rate_base(weighted)

    `rate_base` / `share_base` read the `trailing` candidate — the same
    28-day pool every other baseline candidate uses, chosen independently
    of whichever family the window's own test picked (this is a slice-mix
    decomposition, not a repeat of the window test)."""
    weight_profile = Profile(**{**profile.__dict__, "kind": "count"})
    rows: list[dict[str, float]] = []
    for g in groups.values():
        num_g, den_g = g.get("num") or {}, g.get("den") or {}
        w_now = observed_sum(den_g, days, 0.0) or 0.0
        n_now = observed_sum(num_g, days, 0.0) or 0.0
        w_base = candidate_expectation("trailing", den_g, days, weight_profile)
        n_base = candidate_expectation("trailing", num_g, days, weight_profile)
        if not w_now or not w_base or n_base is None:
            continue
        rows.append({"w_now": w_now, "r_now": n_now / w_now, "w_base": w_base, "r_base": n_base / w_base})
    if len(rows) < 2:
        return None
    total_w_now = sum(r["w_now"] for r in rows)
    total_w_base = sum(r["w_base"] for r in rows)
    if total_w_now <= 0 or total_w_base <= 0:
        return None
    rate_base_weighted = sum(r["w_base"] * r["r_base"] for r in rows) / total_w_base
    if rate_base_weighted == 0:
        return None
    mix_effect = rate_effect = 0.0
    for r in rows:
        share_now = r["w_now"] / total_w_now
        share_base = r["w_base"] / total_w_base
        mix_effect += (share_now - share_base) * r["r_base"]
        rate_effect += share_now * (r["r_now"] - r["r_base"])
    total_pct = (mix_effect + rate_effect) / rate_base_weighted * 100.0
    if not S.relative_floor_ok(total_pct, floor_pct):
        return None
    return {
        "suspected": abs(mix_effect) >= abs(rate_effect),
        "mixEffectPct": round(mix_effect / rate_base_weighted * 100.0, 2),
        "rateEffectPct": round(rate_effect / rate_base_weighted * 100.0, 2),
    }


# ── Levels ───────────────────────────────────────────────────────────────────


def _row_for(kind: str, value: Series | None, num: Series | None, den: Series | None, start: str, end: str, profile: Profile, siblings=None, parent_rate=None) -> dict[str, Any]:
    if kind == "rate":
        return test_rate_row(num or {}, den or {}, start, end, profile, siblings, parent_rate)
    if kind == "ratio":
        # The ratio's own daily series decides the row; each side is tested
        # as an amount so "the denominator grew" is visible.
        row = test_value_row(value or {}, start, end, Profile(**{**profile.__dict__, "kind": "average"}))
        comps = []
        for role, s in (("numerator", num), ("denominator", den)):
            if s:
                r = test_value_row(s, start, end, Profile(**{**profile.__dict__, "kind": "amount"}))
                comps.append({"role": role, "observed": r["observed"], "expected": r["expected"], "deviationPct": r["deviationPct"], "pValue": r["pValue"], "flagged": r["flagged"]})
        row["components"] = comps
        return row
    return test_value_row(value or {}, start, end, profile)


def evaluate(
    *,
    scope: dict[str, Series | None],
    groups: dict[str, dict[str, Series | None]] | None,
    start: str,
    end: str,
    profile: Profile,
    dimension: str | None = None,
) -> dict[str, Any]:
    """The pure core. `scope` / each group carry `value` (amount, count,
    average, ratio) and/or `num` + `den` (rate, ratio). Returns the scope
    row and the slice rows with BH-adjusted p-values, plus what the
    seasonality looked like in the data. `dimension` — the ONE slice
    dimension `groups` was scanned on (run_gate calls evaluate() once per
    dimension, so it is a single name, never a composite) — is optional and
    used only to tag each concentration driver so a caller can resolve a
    display name from the same (dimension, key) pair every other slice
    sentence in the gate uses."""
    kind = profile.kind
    days = window_dates(start, end)
    out: dict[str, Any] = {"window": {"start": start, "end": end, "n": len(days)}, "kind": kind, "rows": []}
    if kind == "level":
        out["scope"] = {"level": "scope", "test": "not-applicable", "volume": "ok", "flagged": False, "observed": None, "expected": None, "deviationPct": None, "pValue": None, "baseline": {"chosen": None}}
        return out
    scope_row = _row_for(kind, scope.get("value"), scope.get("num"), scope.get("den"), start, end, profile)
    scope_row["level"] = "scope"
    scope_row["shareOfTotal"] = 1.0
    scope_row["impact"] = _impact(kind, scope_row)
    scope_row["baseline"]["bandExact"] = _band_holds(scope_row)
    out["scope"] = scope_row
    base_series = scope.get("value") if kind != "rate" else scope.get("den")
    out["seasonality"] = {"declared": profile.seasonality, "weekdayStrength": S.weekday_strength(base_series or {}) if profile.seasonality in ("weekly", "business-day") else None}

    if not groups:
        return out
    # Share of the scope — the contribution filter that decides which VALUES
    # are tested. Group and scope are measured with the SAME candidate (the
    # trailing 28-day mean) on the same series (the value; the denominator
    # for a rate; the numerator for a ratio), so the shares of the groups add
    # up to ~1 whatever baseline the scope's own test chose.
    def _share_series(g: dict[str, Series | None]) -> tuple[Series, Profile]:
        if kind == "rate":
            return (g.get("den") or {}), Profile(**{**profile.__dict__, "kind": "count"})
        if kind == "ratio":
            return (g.get("num") or {}), Profile(**{**profile.__dict__, "kind": "amount"})
        return (g.get("value") or {}), profile

    scope_share_series, share_profile = _share_series(scope)
    scope_share_base = candidate_expectation("trailing", scope_share_series, days, share_profile)
    sib_pairs: list[tuple[float, float]] = []
    if kind == "rate":
        for g in groups.values():
            sib_pairs.append((observed_sum(g.get("num") or {}, days, 0.0) or 0.0, observed_sum(g.get("den") or {}, days, 0.0) or 0.0))
    rows: list[dict[str, Any]] = []
    for key, g in groups.items():
        group_series, _ = _share_series(g)
        share_base = candidate_expectation("trailing", group_series, days, share_profile)
        share = (share_base / scope_share_base) if (share_base is not None and scope_share_base) else None
        if not profile.additive and kind not in ("rate", "ratio"):
            share = None  # an average has no share of a total
        if share is not None and share < profile.share_floor:
            rows.append({"level": "slice", "key": key, "shareOfTotal": share, "volume": "below-share-floor", "flagged": False, "test": "not-tested", "observed": observed_stat(g.get("value") or {}, days, profile) if kind not in ("rate",) else None, "expected": None, "deviationPct": None, "pValue": None, "pAdj": None, "impact": None, "direction": None, "baseline": {"chosen": None}})
            continue
        row = _row_for(kind, g.get("value"), g.get("num"), g.get("den"), start, end, profile, siblings=sib_pairs if kind == "rate" else None, parent_rate=scope_row.get("expected") if kind == "rate" else None)
        row["level"] = "slice"
        row["key"] = key
        row["shareOfTotal"] = share
        row["impact"] = _impact(kind, row)
        rows.append(row)
    # BH across the tested slice rows.
    tested = [r for r in rows if r.get("pValue") is not None and r.get("volume") == "ok"]
    adj = S.bh_adjust([r["pValue"] for r in tested])
    for r, q in zip(tested, adj):
        r["pAdj"] = q
        r["flagged"] = _flag(r, profile, "pAdj")
        # The band is the UNADJUSTED decision band; BH can only withhold a
        # flag the raw test would have given, so bandExact is false exactly
        # when it did (the answer then says "beyond its band, not
        # significant after adjustment" rather than a contradiction).
        r["baseline"]["bandExact"] = _band_holds(r)
    for r in rows:
        r.setdefault("pAdj", None)
    rows.sort(key=lambda r: -(abs(r.get("impact") or 0.0)))
    out["rows"] = rows
    # Concentration (additive) / mix-vs-rate (ratio) — scope-row advisory
    # notes built from the slice rows above; never change a flag or verdict.
    if profile.additive:
        note = _concentration_note(scope_row, rows, profile.floor_pct, dimension)
        if note is not None:
            scope_row["concentration"] = note
    elif kind == "ratio":
        mix = _mix_rate_note(groups, days, profile, profile.floor_pct)
        if mix is not None:
            scope_row["mixShiftSuspected"] = mix["suspected"]
            scope_row["mixShiftComponents"] = {"mixEffectPct": mix["mixEffectPct"], "rateEffectPct": mix["rateEffectPct"]}
    return out


def _impact(kind: str, row: dict[str, Any]) -> float | None:
    """Observed − expected in the metric's own unit; for a rate, the
    numerator-unit gap (rate gap × denominator)."""
    o, e = row.get("observed"), row.get("expected")
    if o is None or e is None:
        return None
    if kind == "rate":
        n = row.get("denominator") or 0.0
        return (o - e) * n
    return o - e


# ── Fetch layer (main.py injects its executor) ───────────────────────────────


def _iso(v: Any) -> str:
    return str(v)[:10]


def _series_from_rows(rows: list[dict] | None, date_col: str, dims: list[str]) -> dict[str, Series]:
    """Grouped executor rows → {group key: {date: value}}; key "" when no dims."""
    out: dict[str, Series] = {}
    for r in rows or []:
        v = r.get("value")
        if v is None:
            continue
        key = " | ".join(str(r.get(d)) for d in dims) if dims else ""
        out.setdefault(key, {})[_iso(r.get(date_col))] = float(v)
    return out


def _strip(spec: dict) -> dict:
    return {k: v for k, v in spec.items() if k not in ("baselineWindow", "sameWeekdayWindowDays", "includeOccasionDays")}


def apply_regime(scope: dict[str, Series | None], start: str, end: str, profile: Profile, enabled: bool) -> dict[str, Any] | None:
    """Set the profile's regime floor and trend offer from the scope series; the regime found, if any."""
    regime = None
    if enabled and profile.additive and profile.seasonality != "monthly" and scope.get("value"):
        regime = locate_regime(scope["value"], start, profile, len(window_dates(start, end)))
        if regime and regime["applied"]:
            profile.history_floor = regime["start"]
        # A trend-following baseline is offered only where the history is one
        # regime: no shift at all, or a shift that has settled. Across a ramp
        # the "trend" is the ramp.
        profile.trend = regime is None or regime["applied"]
    return regime


def run_gate(
    payload: dict,
    *,
    run_simple: Callable[..., Any],
    latest_day: Callable[[str, Any], str | None],
    date_col_for: Callable[[str], str | None],
    resolve_window: Callable[[str, Any], tuple[str | None, str | None] | None],
    excluded_dates: set[str] | None = None,
    calendar: dict[str, dict] | None = None,
) -> dict[str, Any]:
    """POST /data/anomaly-gate. See the module docstring for the shape."""
    spec = payload.get("spec") or {}
    kind_in = (payload.get("profile") or {}).get("kind")
    profile = Profile.from_payload(payload.get("profile"), excluded_dates)
    filters = payload.get("filters") or []
    dims = [d for d in (payload.get("dimension") or []) if isinstance(d, str)]
    history_days = int(payload.get("historyDays") or 420)

    # Which specs carry the daily series.
    if spec.get("kind") == "ratio":
        num_spec, den_spec = _strip(spec["numerator"]), _strip(spec["denominator"])
        table = num_spec.get("table")
        value_spec = None
    elif spec.get("kind") == "simple":
        num_spec = den_spec = None
        value_spec = _strip(spec)
        table = value_spec.get("table")
    else:
        return {"status": "NOT_APPLICABLE", "reason": f"anomaly gate needs a simple or ratio spec, got {spec.get('kind')!r}"}
    if profile.kind == "level":
        return {"status": "NOT_APPLICABLE", "reason": "level metric — no movement to test"}
    date_col = date_col_for(table)
    if not date_col:
        return {"status": "NOT_APPLICABLE", "reason": f"table {table!r} has no date column"}

    latest = latest_day(table, None)
    if latest is None:
        return {"status": "NOT_APPLICABLE", "reason": "table has no dates"}
    win = resolve_window(latest, payload.get("dateRange") or {"lastNDays": 7})
    if not win or not win[0] or not win[1]:
        return {"status": "NOT_APPLICABLE", "reason": "window did not resolve to concrete dates"}
    start, end = win
    if end > latest:
        end = latest
    if start > end:
        return {"status": "NOT_APPLICABLE", "reason": "window lies after the last day on record"}
    hist_start = (Date.fromisoformat(start) - timedelta(days=history_days)).isoformat()
    fetch_range = {"start": hist_start, "end": end}

    def fetch(s: dict, group_dims: list[str]) -> dict[str, Series]:
        rows = run_simple(s, [date_col] + group_dims, filters, fetch_range)
        groups = _series_from_rows(rows, date_col, group_dims)
        # A dimension with hundreds of values (a session, a customer, an
        # order id) is not a slice — every group is below the share floor
        # and the table is unreadable. Refuse rather than test it.
        if group_dims and len(groups) > MAX_GROUPS:
            refused.append(f"{group_dims[0]} has {len(groups)} values over the window — not a slice dimension (max {MAX_GROUPS})")
            return {}
        return groups

    refused: list[str] = []

    # The scope series, then the grouped ones (one statement each).
    scope: dict[str, Series | None] = {}
    groups: dict[str, dict[str, Series | None]] = {}
    if value_spec is not None:
        scope["value"] = fetch(value_spec, []).get("", {})
        if dims:
            for key, s in fetch(value_spec, dims).items():
                groups.setdefault(key, {})["value"] = s
    else:
        scope["num"] = fetch(num_spec, []).get("", {})
        scope["den"] = fetch(den_spec, []).get("", {})
        if profile.kind == "ratio":
            scope["value"] = _ratio_series(scope["num"], scope["den"])
        if dims:
            gn, gd = fetch(num_spec, dims), fetch(den_spec, dims)
            for key in set(gn) | set(gd):
                g: dict[str, Series | None] = {"num": gn.get(key, {}), "den": gd.get(key, {})}
                if profile.kind == "ratio":
                    g["value"] = _ratio_series(g["num"], g["den"])
                groups[key] = g
    if refused:
        return {"status": "NOT_APPLICABLE", "reason": refused[0]}
    # Every call site (the per-slice loop in anomaly-gate.ts's runGateV2, and
    # this backtest/eval scripts' own calls) passes at most one dimension —
    # `dims[0]` is the concentration note's slice dimension when there is one.
    # REGIME-AWARE (payload `regimes`, additive metrics): where did this
    # series last change level, and has the new level run long enough to be
    # "normal"? Recomputed from the series on every call — nothing is stored,
    # so tomorrow's shift moves the regime by itself once it has settled. The
    # scope's regime applies to its slices too.
    regime = apply_regime(scope, start, end, profile, bool(payload.get("regimes")))
    result = evaluate(scope=scope, groups=groups or None, start=start, end=end, profile=profile, dimension=dims[0] if dims else None)
    result["status"] = "ok"
    if regime:
        result["regime"] = regime
    result["dimension"] = dims
    # The declared calendar for the question's window and for the same-length
    # window before it (the RCA engine's comparison) — the occasion a day
    # falls on is CONTEXT the answer may cite ("the comparison Saturday was
    # the Friendship Day peak"), never a cause of the move the gate measured.
    if calendar:
        days = window_dates(start, end)
        n = len(days)
        prior_days = window_dates((Date.fromisoformat(start) - timedelta(days=n)).isoformat(), (Date.fromisoformat(end) - timedelta(days=n)).isoformat())
        mark = lambda ds: [{"date": d, **calendar[d]} for d in ds if d in calendar]  # noqa: E731
        result["calendar"] = {"window": mark(days), "comparison": mark(prior_days)}
    result["meta"] = {"latest": latest, "historyFrom": hist_start, "excludedDates": len(profile.excluded), "kindRequested": kind_in}
    return result


def _ratio_series(num: Series, den: Series) -> Series:
    out: Series = {}
    for d, n in num.items():
        dv = den.get(d)
        if dv:
            out[d] = n / dv
    return out
