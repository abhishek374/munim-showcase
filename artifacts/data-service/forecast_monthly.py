"""The monthly forecast — the rest of the year and the next 12 months, by month.

The daily engine (`forecast_engine.py`) forecasts 30 days. A plan needs more:
"how will the year close?", "what do the next 12 months look like?". This
module extends the SAME forecast, so the month figures and the daily tiles
never disagree:

  days 1..30   the daily engine's own forward path (reconciled, banded)
  day 31 on    a projection that keeps the engine's level and adds back the
               calendar the engine already reads:
                 level     the engine's 30-day path with the calendar taken out
                           (so the projection starts where the daily forecast
                           ends, not from a second level estimate)
                 occasions the joint (Prophet-like) factor regression of the
                           engine (`SeriesModel._stage_a`, mode "joint"),
                           refitted at the origin on a calendar that runs 13+
                           months ahead. Where the published calendar
                           (dim_date) stops, each day gets the average
                           occasion effect of its calendar month instead, and
                           the month is flagged `calendar_covered = false`.
                           The long calendar uses the engine's own columns: an
                           occasion the engine's window never names gets no
                           effect of its own (pooled occasion terms only).
                 weekday   the engine's weekday shape (James-Stein shrunk)
                 month     month-of-year residuals — only when the series has
                           `min_material_months` of material sales, each
                           shrunk by n / (n + k) for the n seasons it was seen.
                           A brand with a short history gets none.
                 trend     none by default: a damped trend lost to "no trend"
                           in the monthly backtest on both tenants (a brand's
                           step-up is not a slope to extend).
  months       days summed; the current month = actual to date + forecast.

Bands (80%): log-symmetric around the month's forecast part, with a width per
months-ahead from the rolling-origin MONTHLY backtest of this same function
(month-end origins, errors only from months that had ended by the origin),
never narrower than a floor that depends on how much history there is. A
brand with under a year of material sales gets the wide floor, and says so.

Channels (stores / web) are projected on their own and scaled so they sum to
the network every month (top-down, like the daily engine's stores).

numpy + pandas only, deterministic.
"""
from __future__ import annotations

import dataclasses
import math
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pandas as pd

import forecast_engine as fe

METHOD = "munim-monthly-projection"
MODEL_VERSION = "1.0.0"
MONTHS_AHEAD = 12
EXTEND_DAYS = 31 * (MONTHS_AHEAD + 2)
Z80 = 1.2815515655446004


@dataclass
class MConfig:
    level_days: int = 30                 # engine path days the projection level is read from
    month_effects: bool = True
    min_material_months: int = 12        # month-of-year residuals need a year of material sales
    month_shrink_k: float = 1.0
    ridge_month: float = 2.0
    trend: str = "none"                  # "none" | "damped"
    trend_window: int = 90
    trend_damp_month: float = 0.6
    floor_short: tuple = (0.15, 0.05)    # log sigma floor a + b * months_ahead, < min_material_months
    floor_long: tuple = (0.03, 0.008)
    sigma_min_errors: int = 4
    sigma_regime: float = 0.25           # errors count only from origins whose 28-day level was at
                                         # least this share of the level now (the same regime) ...
    sigma_lookback_days: int = 365       # ... and from origins in the year before


def channel_of(store_type: str) -> str:
    return "web" if str(store_type) == "online" else "stores"


def store_channels(data: Path, stores: list) -> dict:
    """store_id -> channel ('web' | 'stores') from dim_store's current rows."""
    p = Path(data) / "dim_store.parquet"
    out = {s: ("web" if s == "web" else "stores") for s in stores}
    if p.exists():
        ds = pd.read_parquet(p)
        if "is_current" in ds.columns:
            ds = ds[ds["is_current"].astype(bool)]
        if "store_type" in ds.columns:
            m = dict(zip(ds["store_id"].astype(str), ds["store_type"].astype(str)))
            out = {s: channel_of(m[s]) if s in m else out[s] for s in stores}
    return out


# ── the long calendar ────────────────────────────────────────────────────────
@dataclass
class LongCalendar:
    inp: fe.Inputs                 # the engine inputs with fut / cal extended
    covered: np.ndarray            # (len(fut),) the published calendar covers this day
    months: np.ndarray             # (len(fut),) calendar month 1..12
    cal_last: pd.Timestamp


def _engine_columns(cal: np.ndarray, names: list, groups: list, inp: fe.Inputs) -> np.ndarray:
    """The long calendar laid out on the ENGINE's columns (inp.cal_names, in its
    order), so the engine's fitted effects apply to it one for one.

    The engine builds one column set per occasion code its own window (history
    + H days) holds. dim_date past that window can name an occasion the window
    never does (a brand with a short history, a festival 2+ months out): its
    per-code columns are dropped here. The engine could not have estimated an
    effect of its own for it anyway (an occasion is estimated only once seen at
    material volume, `_stage_a`), so its own effect is zero; the pooled
    occasion terms (occ_*, major_*) still mark its days, exactly as the engine
    treats an occasion it has not seen within its own 30 days. Any other
    difference in the columns is a real mismatch and still raises."""
    pos = {n: j for j, n in enumerate(names)}
    engine = set(inp.cal_names)
    missing = [n for n in inp.cal_names if n not in pos]
    extra = [(n, g) for n, g in zip(names, groups) if n not in engine]
    if missing or any(not g.startswith("code:") for _, g in extra):
        raise RuntimeError("forecast_monthly: the long calendar's columns differ from the engine's "
                           f"(missing {missing}, extra {[n for n, _ in extra]})")
    return cal[:, [pos[n] for n in inp.cal_names]] if inp.cal_names else np.zeros((cal.shape[0], 0))


def long_calendar(data: Path, inp: fe.Inputs, extend_days: int = EXTEND_DAYS) -> LongCalendar:
    data = Path(data)
    dd = pd.read_parquet(data / "dim_date.parquet")
    fut = pd.date_range(inp.idx[0], inp.idx[-1] + pd.Timedelta(days=extend_days), freq="D")
    major = None
    if (data / "dim_occasion.parquet").exists():
        oc = pd.read_parquet(data / "dim_occasion.parquet")
        if "is_major" in oc.columns:
            major = set(oc.loc[oc["is_major"].astype(bool), "occasion_code"].astype(str))
    cal, names, groups = fe._calendar(dd, fut, inp.factors, major)
    cal = _engine_columns(cal, names, groups, inp)
    cal_last = fe._dates(dd["date"]).max()
    covered = (fut <= cal_last)
    linp = dataclasses.replace(inp, fut=fut, cal=cal)
    return LongCalendar(linp, np.asarray(covered), fut.month.to_numpy(), cal_last)


# ── one series, one origin ───────────────────────────────────────────────────
class Projector:
    """Projects one daily series past the engine's 30 days, at any origin."""

    def __init__(self, y: np.ndarray, lc: LongCalendar, cfg: "fe.Config | None" = None,
                 mcfg: "MConfig | None" = None):
        self.y = np.asarray(y, float)
        self.lc = lc
        self.cfg = cfg or fe.Config()
        self.mcfg = mcfg or MConfig()
        self.m = fe.SeriesModel(self.y, lc.inp, self.cfg)
        self.dow = lc.inp.fut.dayofweek.to_numpy()
        self.first = self.m.first

    def material_months(self, o: int) -> int:
        """Months (30-day blocks) since sales became material at origin o: the
        first day whose trailing 7-day mean reaches 5% of the last 28 days'."""
        y = self.y[:o + 1]
        recent = y[-28:].mean() if len(y) else 0.0
        if recent <= 0:
            return 0
        m7 = pd.Series(y).rolling(7, min_periods=1).mean().to_numpy()
        hit = np.flatnonzero(m7 >= 0.05 * recent)
        return int((len(y) - hit[0]) // 30) if len(hit) else 0

    def _month_effects(self, z: np.ndarray, wd: np.ndarray, o: int, c: float) -> np.ndarray:
        """(13,) month-of-year log residuals (index 1..12), zero when the series
        lacks `min_material_months`. Regression of the de-calendared log series
        on a smooth trend (hinges every 56 days) + month dummies, volume
        weighted, ridge on the months; each month shrunk by n / (n + k), n = the
        seasons it was seen at material volume."""
        mc = self.mcfg
        out = np.zeros(13)
        if not mc.month_effects or self.material_months(o) < mc.min_material_months:
            return out
        lo = self.first
        n = o + 1 - lo
        if n < 365:
            return out
        q = z[lo:o + 1] - wd[self.dow[lo:o + 1]]
        mon = self.lc.months[lo:o + 1]
        yv = self.y[lo:o + 1]
        lvl = pd.Series(yv).rolling(29, center=True, min_periods=8).median().to_numpy()
        vol = np.clip(np.nan_to_num(lvl) / max(float(np.nanmean(lvl[-28:])), 1e-9), 0, 1)
        t = np.arange(n, dtype=float)
        knots = np.arange(56, n - 28, 56, dtype=float)
        hinge = np.maximum(0.0, t[:, None] - knots[None, :]) / 28.0
        M = np.eye(13)[mon][:, 1:]                              # 12 month dummies
        X = np.column_stack([np.ones(n), t / 28.0, hinge, M])
        lam = np.r_[1e-6, 1e-6, np.full(len(knots), 1.0), np.full(12, mc.ridge_month)]
        w = np.where(np.isfinite(q), vol, 0.0)
        b = fe._wls(X, np.nan_to_num(q), w / max(w.mean(), 1e-12), lam)
        s = b[-12:] - b[-12:].mean()
        seen = np.zeros(12)
        for mm in range(1, 13):
            on = mon == mm
            if on.any():
                yrs = pd.DatetimeIndex(self.lc.inp.fut[lo:o + 1][on]).year
                seen[mm - 1] = sum(1 for yr in np.unique(yrs) if float(np.mean(vol[on][yrs == yr])) >= 0.3)
        s = s * seen / (seen + mc.month_shrink_k)
        out[1:] = s
        return out

    def project(self, o: int, path: np.ndarray, n_days: int) -> "dict | None":
        """Daily forecast for o+1 .. o+n_days made at origin o. The first H days
        are the engine's own path; the rest the projection. None when the
        engine had no path at this origin."""
        path = np.asarray(path, float)
        if not np.isfinite(path).all() or o + 1 - self.first < fe.MIN_HISTORY:
            return None
        H = len(path)
        recent = self.y[max(self.first, o - 27):o + 1]
        c = max(1.0, 0.05 * float(recent.mean()))
        bc, _ = self.m._stage_a(o, c, "joint")
        cal = self.lc.inp.cal
        ev = cal @ bc if len(bc) else np.zeros(len(cal))
        # past the published calendar: each day gets its calendar month's average
        # occasion effect over the days the calendar does cover
        unc = ~self.lc.covered
        if unc.any() and len(bc):
            cov = self.lc.covered
            for mm in range(1, 13):
                on_c = cov & (self.lc.months == mm)
                on_u = unc & (self.lc.months == mm)
                if on_u.any():
                    ev[on_u] = float(ev[on_c].mean()) if on_c.any() else 0.0
        z = np.log(self.y[:o + 1] + c) - ev[:o + 1]
        _, wd = self.m._local(z, o)
        s = self._month_effects(z, wd, o, c)
        tgt = np.arange(o + 1, o + 1 + n_days)
        if tgt[-1] >= len(cal):
            raise ValueError("forecast_monthly: projection runs past the long calendar")
        base = ev[tgt] + wd[self.dow[tgt]] + s[self.lc.months[tgt]]
        k = min(H, self.mcfg.level_days, n_days)
        a = float(np.log(np.mean((path[:k] + c) / np.exp(base[:k]))))
        g = np.zeros(n_days)
        if self.mcfg.trend == "damped" and n_days > H:
            m = min(self.mcfg.trend_window, o + 1 - self.first)
            zz = z[o + 1 - m:o + 1] - wd[self.dow[o + 1 - m:o + 1]]
            X = np.column_stack([np.ones(m), np.arange(-m + 1, 1, dtype=float)])
            slope = float(fe._wls(X, zz, fe._decay(m, m / 2.0), np.array([1e-6, 1e-6]))[1])
            j = np.arange(1, n_days - H + 1, dtype=float)
            g[H:] = slope * np.cumsum(self.mcfg.trend_damp_month ** (j / 30.0))
        F = np.exp(a + base + g) - c
        F[:min(H, n_days)] = path[:min(H, n_days)]
        return {"F": np.maximum(F, 0.0), "covered": self.lc.covered[tgt], "tgt": tgt}


# ── months ───────────────────────────────────────────────────────────────────
def _month_frame(idx_fut: pd.DatetimeIndex, tgt: np.ndarray, F: np.ndarray, covered: np.ndarray) -> pd.DataFrame:
    d = idx_fut[tgt]
    df = pd.DataFrame({"m": d.to_period("M"), "F": F, "cov": covered})
    return df.groupby("m").agg(F=("F", "sum"), n=("F", "size"), cov=("cov", "all"))


def _actual_months(idx: pd.DatetimeIndex, y: np.ndarray, upto: int) -> pd.Series:
    s = pd.Series(y[:upto + 1], idx[:upto + 1])
    return s.groupby(s.index.to_period("M")).sum()


@dataclass
class SeriesMonthly:
    name: str
    level: str
    proj: Projector
    path_of: "callable"            # origin index o -> (H,) path or None


@dataclass
class MonthlyResult:
    rows: pd.DataFrame
    backtest: pd.DataFrame
    sigma: dict                    # series -> (MONTHS_AHEAD + 1,) log sigma per months ahead
    notes: dict = field(default_factory=dict)


def _series(res: fe.Result, data: Path, lc: LongCalendar, mcfg: MConfig, meas: str = "net") -> "list[SeriesMonthly]":
    inp, org = res.inputs, res.origins
    o0 = int(org[0])

    def path_from(P):
        def f(o: int):
            i = o - o0
            if i < 0 or i >= len(org) or int(org[i]) != o:
                return None
            p = P[i]
            return p if np.isfinite(p).all() else None
        return f

    out = [SeriesMonthly("network", "network", Projector(res.actual[("NETWORK", meas)], lc, res.config, mcfg),
                         path_from(res.paths[("NETWORK", meas)]))]
    ch = store_channels(data, inp.stores)
    for c in sorted(set(ch.values())):
        members = [s for s in inp.stores if ch[s] == c]
        y = sum(res.actual[(s, meas)] for s in members)
        if float(np.sum(y)) <= 0:
            continue
        P = sum(np.nan_to_num(res.paths[(s, meas)]) for s in members)
        P = np.where(np.isfinite(res.paths[("NETWORK", meas)]), P, np.nan)
        out.append(SeriesMonthly(c, "channel", Projector(y, lc, res.config, mcfg), path_from(P)))
    return out


def _month_end_origins(idx: pd.DatetimeIndex, org: np.ndarray) -> np.ndarray:
    ends = np.flatnonzero((idx + pd.Timedelta(days=1)).day == 1)
    return ends[(ends >= org[0]) & (ends < len(idx) - 1)]


def _sigma(errs: pd.DataFrame, o: int, level: float, floor: tuple, mcfg: MConfig) -> np.ndarray:
    """(MONTHS_AHEAD + 1,) log sigma per months ahead from backtest errors whose
    target month had ended by origin o, made in the year before o at origins
    in the SAME REGIME — a 28-day level at least `sigma_regime` of the level
    now (`level`). An error made when a brand sold a twentieth of today's
    sales measures its growth, not the noise of its months now. Never below
    the floor; non-decreasing in months ahead."""
    min_n = mcfg.sigma_min_errors
    e = errs[(errs["target_end"] <= o) & (errs["lvl"] >= mcfg.sigma_regime * level)
             & (errs["origin"] >= o - mcfg.sigma_lookback_days)]
    sig = np.zeros(MONTHS_AHEAD + 1)
    for k in range(0, MONTHS_AHEAD + 1):
        fl = floor[0] + floor[1] * max(k, 1)
        kk = e[(e["k"] >= max(1, k - 1)) & (e["k"] <= k + 1)]["e"].to_numpy()
        emp = float(np.sqrt(np.mean(kk ** 2))) if len(kk) >= min_n else 0.0
        sig[k] = max(fl, emp)
    return np.maximum.accumulate(sig)


ORDER_RENAMES = {
    "actual_net_sales_inr": "actual_orders", "forecast_net_sales_inr": "forecast_orders",
    "expected_net_sales_inr": "expected_orders", "lower_80_net_sales_inr": "lower_80_orders",
    "upper_80_net_sales_inr": "upper_80_orders", "same_month_last_year_inr": "same_month_last_year_orders",
    "run_rate_inr": "run_rate_orders", "seasonal_naive_inr": "seasonal_naive_orders",
}


def run_all(res: fe.Result, data: Path, mcfg: "MConfig | None" = None, backtest: bool = True) -> MonthlyResult:
    """Net sales (`run`), plus orders the same way when the engine forecast
    orders (4-Oct-2026): the orders projection's columns (`*_orders`) are
    joined onto the net-sales rows of the same month and series, and onto the
    backtest rows of the same series, origin and month. The net-sales columns
    are exactly `run`'s."""
    net = run(res, data, mcfg, backtest)
    if not res.has_orders:
        return net
    o = run(res, data, mcfg, backtest, meas="orders")
    keep = [c for c in ORDER_RENAMES if c in o.rows.columns]
    rows = net.rows.merge(o.rows[["month", "series"] + keep].rename(columns=ORDER_RENAMES),
                          on=["month", "series"], how="left")
    bt = net.backtest
    if len(bt) and len(o.backtest):
        keep_b = [c for c in ORDER_RENAMES if c in o.backtest.columns]
        bt = bt.merge(o.backtest[["series", "origin_date", "month"] + keep_b].rename(columns=ORDER_RENAMES),
                      on=["series", "origin_date", "month"], how="left")
    notes = dict(net.notes)
    for k, v in o.notes.items():
        notes[f"{k}:orders"] = v
    sigma = dict(net.sigma)
    for k, v in o.sigma.items():
        sigma[f"{k}:orders"] = v
    return MonthlyResult(rows, bt, sigma, notes)


def run(res: fe.Result, data: Path, mcfg: "MConfig | None" = None, backtest: bool = True,
        meas: str = "net") -> MonthlyResult:
    """The monthly forecast of one measure (`net`, or `orders` when the engine
    has them). The output columns are named for net sales either way;
    `run_all` renames the orders ones."""
    mcfg = mcfg or MConfig()
    inp, org = res.inputs, res.origins
    idx, T = inp.idx, len(inp.idx)
    lc = long_calendar(data, inp)
    fut = lc.inp.fut
    series = _series(res, data, lc, mcfg, meas)
    last = T - 1
    last_day = idx[last]

    # ── rolling-origin monthly backtest (month-end origins) ──────────────────
    bt_rows, errs = [], {s.name: [] for s in series}
    complete_months = {p for p in pd.period_range(idx[0], idx[last], freq="M")
                       if p.start_time >= idx[0] and p.end_time.normalize() <= idx[last]}
    if backtest:
        for o in _month_end_origins(idx, org):
            o = int(o)
            for s in series:
                p = s.path_of(o)
                if p is None:
                    continue
                n = min(T - 1 - o, 31 * MONTHS_AHEAD + 31)
                if n < 28:
                    continue
                pr = s.proj.project(o, p, n)
                if pr is None:
                    continue
                mf = _month_frame(fut, pr["tgt"], pr["F"], pr["covered"])
                act = _actual_months(idx, s.proj.y, last)
                y = s.proj.y
                cs = np.concatenate([[0.0], np.cumsum(y)])
                rr = (cs[o + 1] - cs[max(0, o - 27)]) / min(28, o + 1)
                om = idx[o].to_period("M")
                for k, (mp, r) in enumerate(mf.iterrows(), start=1):
                    if k > MONTHS_AHEAD or r["n"] != mp.days_in_month:
                        continue
                    if mp.end_time.normalize() > last_day:
                        break
                    a = float(act.get(mp, 0.0))
                    sn = np.nan
                    ly = mp - 12
                    full = complete_months
                    if ly in full and all((om - j) in full and (om - 12 - j) in full for j in range(3)):
                        # same month last year x the last 3 months' growth over the year before
                        g_now = float(sum(act.get(om - j, 0.0) for j in range(3)))
                        g_ly = float(sum(act.get(om - 12 - j, 0.0) for j in range(3)))
                        if g_ly > 0 and act[ly] > 0:
                            sn = float(act[ly]) * g_now / g_ly
                    mm_o = s.proj.material_months(o)
                    bt_rows.append({"series": s.name, "level": s.level, "origin_date": idx[o].date(), "o_": o,
                                    "short_": mm_o < mcfg.min_material_months, "material_months": mm_o, "lvl_": rr,
                                    "month": str(mp), "months_ahead": k,
                                    "forecast_net_sales_inr": float(r["F"]), "actual_net_sales_inr": a,
                                    "run_rate_inr": rr * mp.days_in_month,
                                    "seasonal_naive_inr": sn,
                                    "calendar_covered": bool(r["cov"])})
                    cm = max(1.0, 0.05 * rr * mp.days_in_month)
                    errs[s.name].append({"origin": o, "k": k, "lvl": rr,
                                         "target_end": int(np.searchsorted(idx, mp.end_time.normalize())),
                                         "e": math.log((a + cm) / (float(r["F"]) + cm))})
    bt = pd.DataFrame(bt_rows)
    if len(bt):
        # each backtest month's band from the errors known at ITS origin (causal)
        lo_, hi_ = [], []
        cache: dict = {}
        for r in bt.itertuples(index=False):
            key = (r.series, r.o_, r.short_)
            if key not in cache:
                e = pd.DataFrame(errs[r.series], columns=["origin", "k", "lvl", "target_end", "e"])
                cache[key] = _sigma(e, r.o_, r.lvl_,
                                    mcfg.floor_short if r.short_ else mcfg.floor_long, mcfg)
            sg = cache[key][min(r.months_ahead, MONTHS_AHEAD)]
            lo_.append(r.forecast_net_sales_inr * math.exp(-Z80 * sg))
            hi_.append(r.forecast_net_sales_inr * math.exp(Z80 * sg))
        bt["lower_80_net_sales_inr"], bt["upper_80_net_sales_inr"] = lo_, hi_
        bt = bt.drop(columns=["o_", "short_", "lvl_"])
        bt["origin_date"] = bt["origin_date"].astype(str)

    # ── the published forecast, at the last day of sales ─────────────────────
    cur = (last_day + pd.Timedelta(days=1)).to_period("M")
    first_m = pd.Period(f"{cur.year}-01", "M")
    last_m = cur + MONTHS_AHEAD
    n_days = int((last_m.end_time.normalize() - last_day).days)
    rows, sigma, notes = [], {}, {}
    proj = {}
    for s in series:
        p = s.path_of(last)
        pr = s.proj.project(last, p, n_days) if p is not None else None
        if pr is None:
            continue
        proj[s.name] = pr
        mm = s.proj.material_months(last)
        floor = mcfg.floor_long if mm >= mcfg.min_material_months else mcfg.floor_short
        e = pd.DataFrame(errs[s.name], columns=["origin", "k", "lvl", "target_end", "e"])
        y = s.proj.y
        lvl_now = float(y[max(0, last - 27):last + 1].mean())
        sigma[s.name] = _sigma(e, last, lvl_now, floor, mcfg)
        notes[s.name] = {"material_months": mm, "short_history": mm < mcfg.min_material_months,
                         "backtest_errors": int(len(e)),
                         "band_errors": int(((e["lvl"] >= mcfg.sigma_regime * lvl_now)
                                             & (e["origin"] >= last - mcfg.sigma_lookback_days)).sum()),
                         "calendar_until": str(lc.cal_last.date())}
    # channels scaled so they sum to the network, month by month (forecast part only)
    net = proj.get("network")
    chans = [s for s in series if s.level == "channel" and s.name in proj]
    if net is not None and chans:
        mf_net = _month_frame(fut, net["tgt"], net["F"], net["covered"])["F"]
        mfs = {s.name: _month_frame(fut, proj[s.name]["tgt"], proj[s.name]["F"], proj[s.name]["covered"])["F"]
               for s in chans}
        tot = sum(mfs.values())
        scale = (mf_net / tot.where(tot > 0)).fillna(1.0)
        for s in chans:
            pr = proj[s.name]
            mp = fut[pr["tgt"]].to_period("M")
            pr["F"] = pr["F"] * scale.reindex(mp).to_numpy()
    for s in series:
        if s.name not in proj:
            continue
        pr = proj[s.name]
        mf = _month_frame(fut, pr["tgt"], pr["F"], pr["covered"])
        act = _actual_months(idx, s.proj.y, last)
        sig = sigma[s.name]
        for mp in pd.period_range(first_m, last_m, freq="M"):
            a = float(act.get(mp, 0.0))
            ndays = mp.days_in_month
            if mp in mf.index:
                f, nf, cov = float(mf.loc[mp, "F"]), int(mf.loc[mp, "n"]), bool(mf.loc[mp, "cov"])
            else:
                f, nf, cov = 0.0, 0, True
            k = (mp - cur).n
            if nf == 0:
                kind, lo, hi = "actual", a, a
            else:
                kind = "partial" if nf < ndays else "forecast"
                # the backtest's "k months ahead" is measured from a month END; the
                # published origin is usually mid-month, so read sigma at the lead
                # this month really has: its forecast days' midpoint, in months,
                # + 0.5 (Gemini review, 4-Oct-2026: k alone under-states the lead)
                mid = (mp.end_time.normalize() - last_day).days - nf / 2.0
                k_eff = min(max(mid / 30.4375 + 0.5, 0.0), float(MONTHS_AHEAD))
                sg = float(np.interp(k_eff, np.arange(MONTHS_AHEAD + 1), sig))
                if k == 0:
                    sg *= math.sqrt(nf / ndays)
                lo, hi = a + f * math.exp(-Z80 * sg), a + f * math.exp(Z80 * sg)
            ly = mp - 12
            rows.append({
                "month": str(mp), "month_start": mp.start_time.date(), "series": s.name, "level": s.level,
                "kind": kind, "months_ahead": int(k), "days_in_month": int(ndays),
                "days_actual": int(ndays - nf) if nf else int(min(ndays, (last_day - mp.start_time).days + 1)),
                "actual_net_sales_inr": round(a, 2), "forecast_net_sales_inr": round(f, 2),
                "expected_net_sales_inr": round(a + f, 2),
                "lower_80_net_sales_inr": round(lo, 2), "upper_80_net_sales_inr": round(hi, 2),
                "same_month_last_year_inr": round(float(act[ly]), 2) if ly in act.index else None,
                "calendar_covered": cov,
                "material_months": int(notes[s.name]["material_months"]),
                "origin_date": last_day.date(),
            })
    out = pd.DataFrame(rows)
    out["method"] = METHOD
    out["model_version"] = MODEL_VERSION
    return MonthlyResult(out, bt, sigma, notes)


def backtest_scores(bt: pd.DataFrame, series: str = "network", min_material: int = 0) -> pd.DataFrame:
    """WAPE / bias by months ahead for the projection and the two naive rules,
    over origins at least `min_material` months into material sales."""
    if bt.empty:
        return pd.DataFrame()
    b = bt[(bt["series"] == series) & (bt["material_months"] >= min_material)]
    rows = []
    for k, g in b.groupby("months_ahead"):
        a = g["actual_net_sales_inr"].to_numpy(float)
        sa = a.sum()
        r = {"months_ahead": int(k), "origins": int(len(g))}
        for name, col in (("engine", "forecast_net_sales_inr"), ("run_rate", "run_rate_inr"),
                          ("seasonal_naive", "seasonal_naive_inr")):
            f = g[col].to_numpy(float)
            ok = np.isfinite(f)
            r[name] = round(float(np.abs(f[ok] - a[ok]).sum() / a[ok].sum() * 100), 1) if ok.any() and a[ok].sum() > 0 else None
            if name == "engine":
                r["engine_bias"] = round(float((f - a).sum() / sa * 100), 1) if sa > 0 else None
        r["seasonal_naive_n"] = int(np.isfinite(g["seasonal_naive_inr"].to_numpy(float)).sum())
        if "lower_80_net_sales_inr" in g.columns:
            inside = (a >= g["lower_80_net_sales_inr"].to_numpy(float) - 1e-6) & \
                     (a <= g["upper_80_net_sales_inr"].to_numpy(float) + 1e-6)
            r["band"] = round(float(inside.mean() * 100), 1) if len(a) else None
        rows.append(r)
    return pd.DataFrame(rows)
