"""
Anomaly gate v2 — the statistics, and nothing else.

Pure functions over Python lists / numpy arrays: no pandas, no FastAPI, no
data. `anomaly_gate.py` fetches series and calls these; `tests/
test_anomaly_stats.py` pins each one against known values.

Why no scipy: the data service runs in a 2 GB Fly VM whose memory has been
the recurring operational problem, and the four distributions the gate
needs — normal, Poisson, negative binomial, binomial — have closed-form
tails through `math.lgamma`, with a normal approximation above a few
thousand expected events where the exact sums would be slow. statsmodels
is not a dependency either. See .agents/specs/anomaly-gate-v2.md §5.

Domain-general by construction: every function takes numbers and returns
numbers. Nothing here knows what a store, a festival or a rupee is.
"""

from __future__ import annotations

import math
from datetime import date as Date, timedelta
from typing import Callable, Iterable, Sequence

import numpy as np

# ── Normal ───────────────────────────────────────────────────────────────────


def norm_sf(x: float) -> float:
    """P(Z > x) for a standard normal."""
    return 0.5 * math.erfc(x / math.sqrt(2.0))


def two_sided_normal_p(z: float) -> float:
    """Two-sided p-value for a standard-normal statistic."""
    if z is None or not math.isfinite(z):
        return 1.0
    return min(1.0, 2.0 * norm_sf(abs(z)))


# ── Robust z (amounts, averages, ratios) ─────────────────────────────────────

MAD_TO_SIGMA = 1.4826  # MAD → σ for a normal


def norm_isf(p: float) -> float:
    """Inverse survival function of the standard normal (z with P(Z > z) = p),
    by bisection on norm_sf — no scipy. 1e-9 precision is plenty."""
    if p <= 0:
        return float("inf")
    if p >= 1:
        return float("-inf")
    lo, hi = -40.0, 40.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if norm_sf(mid) > p:
            lo = mid
        else:
            hi = mid
        if hi - lo < 1e-9:
            break
    return (lo + hi) / 2


def z_crit(alpha: float) -> float:
    """The two-sided critical z for `alpha` (1.96 at 0.05): a robust-z test
    flags exactly when |z| > z_crit, so z_crit · σ IS the decision band."""
    return norm_isf(alpha / 2.0)


def robust_z(residual: float, history: Sequence[float], center: bool = True) -> tuple[float | None, float]:
    """(z, scale) of `residual` against the history of residuals, using the
    median / MAD (seasonal-ESD style). With fewer than 3 history points there
    is no spread to judge against → (None, 0). A zero MAD (a perfectly
    repeating history) falls back to the mean absolute deviation × 1.2533,
    and if that is zero too the residual is either 0 (z=0) or infinite.

    `center=False` measures the residual from zero rather than from the
    history's median — the gate uses it on PERCENT residuals so that the
    decision band (z_crit · scale) sits symmetrically around the baseline's
    own expectation and "flagged ⟺ |deviation| > band" holds exactly."""
    hist = [float(h) for h in history if h is not None and math.isfinite(float(h))]
    if len(hist) < 3:
        return None, 0.0
    arr = np.asarray(hist, dtype=float)
    med = float(np.median(arr))
    mad = float(np.median(np.abs(arr - med)))
    scale = MAD_TO_SIGMA * mad
    if scale == 0.0:
        scale = float(np.mean(np.abs(arr - med))) * 1.2533
    origin = med if center else 0.0
    if scale == 0.0:
        return (0.0 if residual == origin else math.copysign(float("inf"), residual - origin)), 0.0
    return (float(residual) - origin) / scale, scale


# ── Poisson / negative binomial (counts) ─────────────────────────────────────

_EXACT_LIMIT = 4000  # above this expected count the normal approximation is used


def _poisson_logpmf(k: int, lam: float) -> float:
    return k * math.log(lam) - lam - math.lgamma(k + 1)


def poisson_cdf(k: int, lam: float) -> float:
    """P(X ≤ k), X ~ Poisson(λ). Exact (log-space sum) for moderate λ."""
    if k < 0:
        return 0.0
    if lam <= 0:
        return 1.0
    if lam > _EXACT_LIMIT:
        # Normal approximation with continuity correction.
        return 1.0 - norm_sf((k + 0.5 - lam) / math.sqrt(lam))
    total = 0.0
    for i in range(0, int(k) + 1):
        total += math.exp(_poisson_logpmf(i, lam))
    return min(1.0, total)


def poisson_two_sided(k: int, lam: float) -> float:
    """Two-sided p-value for observing k under Poisson(λ): twice the smaller
    tail, capped at 1 — the conventional doubled-tail test."""
    if lam <= 0:
        return 1.0 if k == 0 else 0.0
    k = int(round(k))
    lower = poisson_cdf(k, lam)
    upper = 1.0 - poisson_cdf(k - 1, lam)
    return min(1.0, 2.0 * min(lower, upper))


def dispersion(observed: Sequence[float], expected: Sequence[float]) -> float | None:
    """Index of dispersion of a count history: a ROBUST variance of the
    residuals (obs − exp) ÷ mean(exp). 1 = Poisson; > 1 = overdispersed.
    Robust (MAD-based, like robust_z) rather than the sample variance: one
    event window in the history — a festival ramp, a campaign — otherwise
    inflates the variance a thousand-fold and the negative binomial tail
    swallows every real move (seen on the 14-Sep backtest: bills −54 % read
    "ok" under φ ≈ 3 000). None with fewer than 3 points."""
    pairs = [(float(o), float(e)) for o, e in zip(observed, expected) if o is not None and e is not None and e > 0]
    if len(pairs) < 3:
        return None
    resid = np.asarray([o - e for o, e in pairs], dtype=float)
    mean_exp = float(np.mean([e for _, e in pairs]))
    if mean_exp <= 0:
        return None
    med = float(np.median(resid))
    mad = float(np.median(np.abs(resid - med)))
    sigma = MAD_TO_SIGMA * mad
    if sigma == 0.0:
        sigma = float(np.mean(np.abs(resid - med))) * 1.2533
    return (sigma * sigma) / mean_exp


def _nb_logpmf(k: int, mu: float, r: float) -> float:
    # NB parameterised by mean μ and size r (var = μ + μ²/r).
    p = r / (r + mu)
    return math.lgamma(k + r) - math.lgamma(r) - math.lgamma(k + 1) + r * math.log(p) + k * math.log(1 - p)


def nb_cdf(k: int, mu: float, r: float) -> float:
    if k < 0:
        return 0.0
    if mu <= 0:
        return 1.0
    if mu > _EXACT_LIMIT:
        sd = math.sqrt(mu + mu * mu / r)
        return 1.0 - norm_sf((k + 0.5 - mu) / sd)
    total = 0.0
    for i in range(0, int(k) + 1):
        total += math.exp(_nb_logpmf(i, mu, r))
    return min(1.0, total)


def nb_two_sided(k: int, mu: float, r: float) -> float:
    """Two-sided p-value under a negative binomial with mean μ and size r."""
    if mu <= 0:
        return 1.0 if k == 0 else 0.0
    k = int(round(k))
    lower = nb_cdf(k, mu, r)
    upper = 1.0 - nb_cdf(k - 1, mu, r)
    return min(1.0, 2.0 * min(lower, upper))


def nb_size_from_dispersion(mu: float, phi: float) -> float:
    """Method-of-moments size r for var = φ·μ = μ + μ²/r → r = μ ÷ (φ − 1)."""
    if phi is None or phi <= 1.0:
        return float("inf")
    return mu / (phi - 1.0)


def count_test(k: float, expected: float, phi: float | None, overdispersed_at: float = 1.5) -> tuple[str, float]:
    """Pick Poisson or negative binomial from the history's dispersion and
    return (test name, two-sided p)."""
    if expected <= 0:
        return "poisson", (1.0 if k <= 0 else 0.0)
    if phi is not None and phi > overdispersed_at:
        r = nb_size_from_dispersion(expected, phi)
        return "neg-binomial", nb_two_sided(int(round(k)), expected, r)
    return "poisson", poisson_two_sided(int(round(k)), expected)


# ── Binomial (rates / proportions) ───────────────────────────────────────────


def _binom_logpmf(k: int, n: int, p: float) -> float:
    return math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1) + k * math.log(p) + (n - k) * math.log(1 - p)


def binom_cdf(k: int, n: int, p: float) -> float:
    if k < 0:
        return 0.0
    if k >= n:
        return 1.0
    if p <= 0:
        return 1.0
    if p >= 1:
        return 0.0
    if n > _EXACT_LIMIT:
        mu = n * p
        sd = math.sqrt(n * p * (1 - p))
        return 1.0 - norm_sf((k + 0.5 - mu) / sd)
    total = 0.0
    for i in range(0, int(k) + 1):
        total += math.exp(_binom_logpmf(i, n, p))
    return min(1.0, total)


def binom_two_sided(k: int, n: int, p0: float) -> float:
    """Two-sided exact binomial test (doubled smaller tail) of k successes in
    n trials against p0."""
    if n <= 0:
        return 1.0
    k = int(round(k))
    if p0 <= 0:
        return 1.0 if k == 0 else 0.0
    if p0 >= 1:
        return 1.0 if k == n else 0.0
    lower = binom_cdf(k, n, p0)
    upper = 1.0 - binom_cdf(k - 1, n, p0)
    return min(1.0, 2.0 * min(lower, upper))


def sufficient_volume(n: float, p0: float, min_denominator: int = 30, min_expected: float = 5.0) -> bool:
    """The denominator rule: a rate is judgeable only when n ≥ min_denominator
    and both n·p0 and n·(1−p0) reach min_expected — the standard adequacy
    condition, and the "percentage looks off but the count is too low" case."""
    if n is None or n < min_denominator:
        return False
    if p0 is None or p0 <= 0 or p0 >= 1:
        return n >= min_denominator
    return n * p0 >= min_expected and n * (1 - p0) >= min_expected


def eb_shrink_rate(k: float, n: float, sibling_ks: Sequence[float], sibling_ns: Sequence[float], parent_rate: float | None) -> tuple[float, float]:
    """Empirical-Bayes shrinkage of a slice's rate toward its siblings' pool.

    A Beta(α, β) prior is fitted by method of moments from the sibling rates
    (weighted by n); the posterior mean (k + α) ÷ (n + α + β) is the shrunk
    rate. Falls back to a weak prior around `parent_rate` (strength 20) when
    the siblings carry no spread. Returns (shrunk_rate, prior_strength)."""
    rates, weights = [], []
    for sk, sn in zip(sibling_ks, sibling_ns):
        if sn and sn > 0:
            rates.append(float(sk) / float(sn))
            weights.append(float(sn))
    if n is None or n <= 0:
        return (parent_rate if parent_rate is not None else 0.0), 0.0
    if len(rates) >= 2 and sum(weights) > 0:
        w = np.asarray(weights) / sum(weights)
        r = np.asarray(rates)
        m = float(np.sum(w * r))
        v = float(np.sum(w * (r - m) ** 2))
        if 0 < m < 1 and v > 0 and v < m * (1 - m):
            strength = m * (1 - m) / v - 1.0
            strength = max(1.0, min(strength, 1e4))
            alpha, beta = m * strength, (1 - m) * strength
            return (float(k) + alpha) / (float(n) + alpha + beta), strength
    m = parent_rate if parent_rate is not None and 0 < parent_rate < 1 else (float(k) / float(n) if n else 0.0)
    strength = 20.0
    alpha, beta = m * strength, (1 - m) * strength
    return (float(k) + alpha) / (float(n) + alpha + beta), strength


# ── Multiple comparisons ─────────────────────────────────────────────────────


# ── Decision bands: the deviation at which a test flips ─────────────────────
#
# The band the gate REPORTS must be the band the test USES — in the same units
# as deviationPct — so that "flagged ⟺ |deviation| > band" holds for the row.
# For robust-z it is z_crit · σ by construction. For the discrete tests the
# flip point is found by binary search on the count: the smallest k above the
# expectation (largest below) whose two-sided p is under alpha; the band sits
# half a count inside it so an integer observation is never on the line.


def _search_up(p_of: Callable[[int], float], lo: int, hi: int, alpha: float) -> int | None:
    """Smallest k in (lo, hi] with p_of(k) < alpha (p decreasing in k)."""
    if p_of(hi) >= alpha:
        return None
    lo, hi = lo, hi
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if p_of(mid) < alpha:
            hi = mid
        else:
            lo = mid
    return hi


def _search_down(p_of: Callable[[int], float], lo: int, hi: int, alpha: float) -> int | None:
    """Largest k in [lo, hi) with p_of(k) < alpha (p increasing in k)."""
    if lo < 0 or p_of(lo) >= alpha:
        return None
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if p_of(mid) < alpha:
            lo = mid
        else:
            hi = mid
    return lo


def count_decision_band(expected: float, phi: float | None, alpha: float) -> tuple[float | None, float | None]:
    """(band_up_pct, band_down_pct) for the Poisson / negative-binomial test:
    a count k flags upward exactly when (k − μ)/μ·100 > band_up, downward
    exactly when (μ − k)/μ·100 > band_down. None on a side that can never
    flag (a tiny μ has no room below)."""
    if expected is None or expected <= 0:
        return None, None
    mu = float(expected)

    def p_of(k: int) -> float:
        return count_test(k, mu, phi)[1]

    sd = math.sqrt(mu * max(1.0, phi or 1.0))
    top = int(math.ceil(mu + 12 * sd + 10))
    k_up = _search_up(p_of, int(math.floor(mu)), top, alpha)
    k_down = _search_down(p_of, 0, int(math.ceil(mu)), alpha)
    up = ((k_up - 0.5) - mu) / mu * 100.0 if k_up is not None else None
    down = (mu - (k_down + 0.5)) / mu * 100.0 if k_down is not None else None
    return up, down


def binom_decision_band(n: int, p0: float, alpha: float) -> tuple[float | None, float | None]:
    """(band_up_pct, band_down_pct) for the binomial test on k of n against
    p0, in percent of p0: a rate k/n flags upward exactly when
    (k/n − p0)/p0·100 > band_up (k an integer), downward when below."""
    if n is None or n <= 0 or p0 <= 0 or p0 >= 1:
        return None, None
    n = int(n)

    def p_of(k: int) -> float:
        return binom_two_sided(k, n, p0)

    mean = n * p0
    k_up = _search_up(p_of, int(math.floor(mean)), n, alpha)
    k_down = _search_down(p_of, 0, int(math.ceil(mean)), alpha)
    up = ((k_up - 0.5) / n - p0) / p0 * 100.0 if k_up is not None else None
    down = (p0 - (k_down + 0.5) / n) / p0 * 100.0 if k_down is not None else None
    return up, down


def bh_adjust(pvalues: Sequence[float | None]) -> list[float | None]:
    """Benjamini–Hochberg adjusted p-values (q-values), None passed through."""
    idx = [i for i, p in enumerate(pvalues) if p is not None]
    m = len(idx)
    out: list[float | None] = [None] * len(pvalues)
    if m == 0:
        return out
    order = sorted(idx, key=lambda i: pvalues[i])
    prev = 1.0
    for rank in range(m, 0, -1):
        i = order[rank - 1]
        q = min(prev, pvalues[i] * m / rank)
        out[i] = min(1.0, q)
        prev = out[i]
    return out


# ── Seasonal expectations over a daily series ────────────────────────────────


def seasonal_median_expectation(
    series: dict[str, float],
    window_days: Sequence[str],
    lookback_days: int,
    period: int,
    excluded: set[str] | None = None,
    fill_missing: float | None = 0.0,
) -> float | None:
    """Σ over the window of the median of the same-phase values (same weekday
    when period = 7) in the `lookback_days` before each day. Days in the
    window itself are never in a pool. `fill_missing` is the value a date
    with no row takes (0 for an additive series, None to skip it)."""
    total = 0.0
    any_day = False
    window_set = set(window_days)
    excluded = excluded or set()
    for d in window_days:
        day = Date.fromisoformat(d)
        pool: list[float] = []
        raw_pool: list[float] = []
        for back in range(period, lookback_days + 1, period):
            pd_ = (day - timedelta(days=back)).isoformat()
            if pd_ in window_set:
                continue
            v = series.get(pd_)
            if v is None:
                v = fill_missing
            if v is None:
                continue
            raw_pool.append(float(v))
            if pd_ not in excluded:
                pool.append(float(v))
        if len(pool) < 2 and len(raw_pool) >= 2:
            pool = raw_pool  # a thin pool after exclusion falls back to the raw pool
        if not pool:
            continue
        total += float(np.median(pool))
        any_day = True
    return total if any_day else None


def trailing_mean_expectation(series: dict[str, float], window_days: Sequence[str], lookback_days: int, fill_missing: float | None = 0.0) -> float | None:
    """Mean of the `lookback_days` before the window × window length."""
    if not window_days:
        return None
    first = Date.fromisoformat(min(window_days))
    vals: list[float] = []
    for back in range(1, lookback_days + 1):
        d = (first - timedelta(days=back)).isoformat()
        v = series.get(d)
        if v is None:
            v = fill_missing
        if v is not None:
            vals.append(float(v))
    if not vals:
        return None
    return float(np.mean(vals)) * len(window_days)


def last_year_expectation(series: dict[str, float], window_days: Sequence[str], shift_days: int = 364, fill_missing: float | None = None) -> float | None:
    """The same dates one seasonal year back (364 days keeps the weekday).
    A date with no row is a gap, not a zero: the candidate is undefined then
    (the default) — filling would make a short history look like a quiet year."""
    total = 0.0
    hit = 0
    for d in window_days:
        pd_ = (Date.fromisoformat(d) - timedelta(days=shift_days)).isoformat()
        v = series.get(pd_)
        if v is None:
            v = fill_missing
        if v is None:
            continue
        total += float(v)
        hit += 1
    return total if hit == len(window_days) and hit > 0 else None


def weekday_strength(series: dict[str, float], period: int = 7) -> float | None:
    """Share of variance explained by the phase-of-period means — 0 = no
    seasonality visible, → 1 = the week explains everything."""
    items = [(Date.fromisoformat(d).toordinal() % period, float(v)) for d, v in series.items() if v is not None]
    if len(items) < 2 * period:
        return None
    vals = np.asarray([v for _, v in items], dtype=float)
    total_var = float(np.var(vals))
    if total_var == 0:
        return 0.0
    groups: dict[int, list[float]] = {}
    for ph, v in items:
        groups.setdefault(ph, []).append(v)
    grand = float(np.mean(vals))
    between = sum(len(g) * (float(np.mean(g)) - grand) ** 2 for g in groups.values()) / len(vals)
    return max(0.0, min(1.0, between / total_var))


def median_abs_pct_error(observed: Sequence[float], expected: Sequence[float]) -> float | None:
    errs = [abs(o - e) / abs(e) for o, e in zip(observed, expected) if o is not None and e is not None and e != 0]
    if not errs:
        return None
    return float(np.median(errs)) * 100.0


def relative_floor_ok(deviation_pct: float | None, floor_pct: float) -> bool:
    """True when the deviation clears the noise floor (v1's 4 % lesson)."""
    return deviation_pct is not None and abs(deviation_pct) > floor_pct
