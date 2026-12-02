"""Level-shift detection on one daily series — the "when did it change?" half
of RCA (.agents/specs/rca-augmented-analytics.md §3).

The fit is the forecast engine's (`forecast_engine.SeriesModel._scan_shift`):
a step plus a common slope in logs, scanned over every split; the best split
must move the level by >= `min_ratio` and explain enough variance
(F >= `min_f`), and the days after it must still sit at the new level — a
spike that ended is not a shift, and steady growth is a slope, not a shift.
Here it is a pure function applied by binary segmentation, so a series can
carry several shifts; shifts close together in the same direction are one
RAMP with a start and an end.

numpy + math only (the data service's 2 GB VM; see anomaly_stats.py).
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Sequence

import numpy as np


@dataclass(frozen=True)
class Config:
    min_ratio: float = 1.5      # the level must move by at least this factor
    min_f: float = 36.0         # F statistic of the step over the residual
    min_seg: int = 7            # days required either side of a split
    max_shifts: int = 4
    merge_days: int = 14        # same-direction shifts closer than this are one ramp
    slope_from: int = 28        # segments shorter than this are fitted without a slope
    hold: float = 0.5           # share of the step the following days must keep


def _best_split(z: np.ndarray, cfg: Config) -> "tuple[int, float, float] | None":
    """Best split index k (first day of the later side), the step d in logs
    and its F — or None when the segment is too short."""
    n = len(z)
    if n < 2 * cfg.min_seg + 1:
        return None
    t = np.arange(n, dtype=float)
    cols = [np.ones(n)] + ([t] if n >= cfg.slope_from else [])
    X = np.column_stack(cols)
    Q, _ = np.linalg.qr(X)
    ez = z - Q @ (Q.T @ z)
    taus = np.arange(cfg.min_seg, n - cfg.min_seg + 1)
    S = (t[:, None] >= taus[None, :]).astype(float)
    ES = S - Q @ (Q.T @ S)
    ss = np.einsum("ij,ij->j", ES, ES)
    num = ES.T @ ez
    red = np.where(ss > 1e-12, num ** 2 / np.maximum(ss, 1e-12), 0.0)
    k = int(np.argmax(red))
    dof = n - X.shape[1] - 1
    sse = float(ez @ ez) - float(red[k])
    f = float(red[k]) / max(sse / max(dof, 1), 1e-12)
    d = float(num[k] / max(ss[k], 1e-12))
    return int(taus[k]), d, f


def _splits(z: np.ndarray, lo: int, hi: int, cfg: Config, out: list[tuple[int, float, float]]) -> None:
    """Binary segmentation of z[lo:hi]; accepted splits are appended as
    (absolute index, step in logs, F)."""
    if len(out) >= cfg.max_shifts:
        return
    seg = z[lo:hi]
    best = _best_split(seg, cfg)
    if best is None:
        return
    k, d, f = best
    if abs(d) < math.log(cfg.min_ratio) or f < cfg.min_f:
        return
    # persistence: the week after the split, and the end of the segment, keep
    # at least `hold` of the step against the days before it
    before = seg[:k].mean()
    week = seg[k:k + cfg.min_seg].mean()
    tail = seg[-cfg.min_seg:].mean()
    sign = 1.0 if d > 0 else -1.0
    if (week - before) * sign < cfg.hold * abs(d) or (tail - before) * sign < cfg.hold * abs(d):
        return
    out.append((lo + k, d, f))
    _splits(z, lo, lo + k, cfg, out)
    _splits(z, lo + k, hi, cfg, out)


def detect(dates: Sequence[str], values: Sequence[float], cfg: "Config | None" = None) -> dict[str, Any]:
    """Shifts and regimes of one daily series.

    `dates` are ISO days in order, `values` the metric per day (>= 0). Returns
    {status, shifts: [{start, end, ratio, f, levelBefore, levelAfter}],
     regimes: [{start, end, days, mean}]}. `start` is the first day of the
    move and `end` the first day at the settled level (equal for a clean step).
    """
    cfg = cfg or Config()
    y = np.asarray(values, dtype=float)
    n = len(y)
    if n < 2 * cfg.min_seg + 1:
        return {"status": "insufficient-history", "shifts": [], "regimes": []}
    if np.any(~np.isfinite(y)) or np.any(y < 0):
        return {"status": "not-tested", "shifts": [], "regimes": []}
    pos = y[y > 0]
    c = float(np.median(pos)) * 0.05 if len(pos) else 1.0     # keeps zeros finite, small against the level
    z = np.log(y + max(c, 1e-9))

    found: list[tuple[int, float, float]] = []
    _splits(z, 0, n, cfg, found)
    found.sort()

    # merge same-direction shifts that are close together into one ramp
    ramps: list[dict[str, Any]] = []
    for idx, d, f in found:
        last = ramps[-1] if ramps else None
        if last and idx - last["end_i"] < cfg.merge_days and (d > 0) == (last["d"] > 0):
            last["end_i"], last["d"], last["f"] = idx, last["d"] + d, max(last["f"], f)
        else:
            ramps.append({"start_i": idx, "end_i": idx, "d": d, "f": f})

    # regimes are the settled stretches between ramps
    bounds: list[tuple[int, int]] = []
    cur = 0
    for r in ramps:
        bounds.append((cur, r["start_i"]))
        cur = r["end_i"]
    bounds.append((cur, n))
    regimes = [
        {"start": dates[a], "end": dates[b - 1], "days": b - a, "mean": float(y[a:b].mean())}
        for a, b in bounds if b > a
    ]
    shifts = []
    for i, r in enumerate(ramps):
        a0, a1 = bounds[i]
        b0, b1 = bounds[i + 1]
        before = float(y[max(a0, a1 - 28):a1].mean()) if a1 > a0 else float("nan")
        after = float(y[b0:min(b1, b0 + 28)].mean()) if b1 > b0 else float("nan")
        shifts.append({
            "start": dates[r["start_i"]],
            "end": dates[r["end_i"]],
            "ratio": after / before if before > 0 else None,
            "f": r["f"],
            "levelBefore": before,
            "levelAfter": after,
        })
    return {"status": "ok", "shifts": shifts, "regimes": regimes}


def run(
    payload: dict,
    *,
    run_simple,
    latest_day,
    date_col_for,
    resolve_window,
    excluded_dates: "set[str] | None" = None,
) -> dict[str, Any]:
    """POST /data/change-points — the daily series of a simple, additive spec
    over `lookbackDays` ending at the request window's end, then `detect`.
    The series is fetched exactly as the anomaly gate fetches it, so filters
    and joins mean what they mean everywhere else."""
    from datetime import date as Date, timedelta

    spec = payload.get("spec") or {}
    kind = (payload.get("profile") or {}).get("kind")
    if spec.get("kind") != "simple" or kind not in ("amount", "count"):
        return {"status": "not-tested", "reason": "level shifts are tested on simple amount / count metrics only", "shifts": [], "regimes": []}
    table = spec.get("table")
    date_col = date_col_for(table)
    if not date_col:
        return {"status": "not-tested", "reason": f"table {table!r} has no date column", "shifts": [], "regimes": []}
    latest = latest_day(table, None)
    if latest is None:
        return {"status": "insufficient-history", "shifts": [], "regimes": []}
    win = resolve_window(latest, payload.get("dateRange") or {"lastNDays": 7})
    if not win or not win[1]:
        return {"status": "not-tested", "reason": "window did not resolve to concrete dates", "shifts": [], "regimes": []}
    end = min(win[1], latest)
    lookback = max(21, min(int(payload.get("lookbackDays") or 112), 400))
    start = (Date.fromisoformat(end) - timedelta(days=lookback - 1)).isoformat()
    clean = {k: v for k, v in spec.items() if k not in ("baselineWindow", "sameWeekdayWindowDays", "includeOccasionDays")}
    rows = run_simple(clean, [date_col], payload.get("filters") or [], {"start": start, "end": end})
    series = {str(r.get(date_col))[:10]: float(r["value"]) for r in rows or [] if r.get("value") is not None}
    if not series:
        return {"status": "insufficient-history", "shifts": [], "regimes": []}
    first = max(start, min(series))                      # no leading zeros before the data begins
    excluded = excluded_dates or set()
    days, vals = [], []
    d = Date.fromisoformat(first)
    last = Date.fromisoformat(end)
    while d <= last:
        iso = d.isoformat()
        if iso not in excluded:
            days.append(iso)
            vals.append(series.get(iso, 0.0))            # additive: a day with no rows sold nothing
        d += timedelta(days=1)
    out = detect(days, vals, None)
    out["window"] = {"start": first, "end": end}
    return out
