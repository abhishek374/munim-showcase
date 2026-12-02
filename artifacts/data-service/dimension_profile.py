"""How informative is one dimension for one metric, on this brand, lately?
(.agents/specs/rca-augmented-analytics.md §14.) Measured from the metric's own
daily series grouped by the dimension — the same executor path as every metric
call, so filters and joins mean what they mean everywhere else. No LLM.

`profile_series` is the pure core: {(date, key): value} → values, the top
value's share over the last 28 days, the day the column and its main value
begin, how much of a typical week-on-week change one value explains beyond the
rest (the unexpected difference RCA ranks by), and a verdict:

  single       one value
  identifier   too many values to be a slice (an order or customer id)
  dominant     one value is at least 90% — never a finding
  begins       the column has no values before a date inside the period
  switch       its main value first appears inside the period (a source change)
  informative  one value regularly explains >= 30% of a week's change beyond the rest
  weak         it does not
  unscored     under three week pairs to judge by

numpy + stdlib only.
"""
from __future__ import annotations

from datetime import date as Date, timedelta
from typing import Any

import numpy as np

SUPPORT_FLOOR = 0.02       # a value under this share of both weeks is too small to report
DOMINANT = 0.90            # a top value at or over this share makes the dimension uninformative
INFORMATIVE = 0.30         # typical unexpected share at or over this is "informative"
SPARSE = 0.10              # under this share of rows carrying a value, the dimension never leads
MAX_VALUES = 400           # more values than this is an identifier, not a slice
MAX_WEEKS = 12
BEGIN_GRACE_DAYS = 7       # a first value this soon after the period starts is not a "begins"
NONE_KEY = "(none)"


def unexpected(cur: dict[str, float], ref: dict[str, float]) -> list[tuple[str, float, float, float]]:
    """(key, ref, cur, unexpected) per key — AI.KEY_DRIVERS' unexpected difference —
    for keys at or over the support floor and under the dominant share (at 90%
    "the rest" is a handful of rows and a ratio against it is noise)."""
    C, P = sum(cur.values()), sum(ref.values())
    out: list[tuple[str, float, float, float]] = []
    if C <= 0 or P <= 0:
        return out
    for k in set(cur) | set(ref):
        c, p = cur.get(k, 0.0), ref.get(k, 0.0)
        share = max(c / C, p / P)
        if share < SUPPORT_FLOOR or share >= DOMINANT or P - p <= 0:
            continue
        out.append((k, p, c, c - p * ((C - c) / (P - p))))
    return sorted(out, key=lambda r: -abs(r[3]))


def profile_series(cells: dict[tuple[str, str], float], since: str, end: str, score_to: str | None = None) -> dict[str, Any]:
    """`cells` maps (ISO date, key) → value over [since, end]; a missing or empty
    key is NONE_KEY. Weeks are scored up to `score_to` (default `end`) — pass
    the day before the question's comparison window so the change being asked
    about does not grade the dimension that explains it."""
    last = Date.fromisoformat(end)
    recent_from = max(since, (last - timedelta(days=27)).isoformat())
    recent: dict[str, float] = {}
    first_seen: dict[str, str] = {}
    for (d, k), v in cells.items():
        if k != NONE_KEY and (k not in first_seen or d < first_seen[k]):
            first_seen[k] = d
        if d >= recent_from:
            recent[k] = recent.get(k, 0.0) + v
    named = sorted(((k, v) for k, v in recent.items() if k != NONE_KEY), key=lambda r: -r[1])
    total = sum(recent.values())
    out: dict[str, Any] = {
        "values": len(first_seen),
        "topValue": named[0][0] if named else None,
        "topShare": round(named[0][1] / total, 3) if named and total > 0 else None,
        "populatedShare": round(sum(v for _, v in named) / total, 3) if total > 0 else None,
        "populatedFrom": min(first_seen.values()) if first_seen else None,
        "topValueFrom": first_seen.get(named[0][0]) if named else None,
        "weeksScored": 0,
        "typicalUnexpectedShare": None,
    }

    # week pairs, newest first, each week ending 7 days before the last
    stop = Date.fromisoformat(score_to or end)
    start = Date.fromisoformat(since)
    weeks: list[dict[str, float]] = []
    w_end = stop
    while len(weeks) <= MAX_WEEKS and w_end - timedelta(days=6) >= start:
        lo, hi = (w_end - timedelta(days=6)).isoformat(), w_end.isoformat()
        wk: dict[str, float] = {}
        for (d, k), v in cells.items():
            if lo <= d <= hi:
                wk[k] = wk.get(k, 0.0) + v
        weeks.append(wk)
        w_end -= timedelta(days=7)
    ratios = []
    for cur, ref in zip(weeks, weeks[1:]):
        if not cur or not ref:
            continue
        movers = unexpected(cur, ref)
        if movers:
            delta = sum(cur.values()) - sum(ref.values())
            ratios.append(abs(movers[0][3]) / max(abs(delta), 0.05 * sum(ref.values())))
    out["weeksScored"] = len(ratios)
    if ratios:
        out["typicalUnexpectedShare"] = round(float(np.median(ratios)), 2)

    grace = (start + timedelta(days=BEGIN_GRACE_DAYS)).isoformat()
    if out["values"] == 0:
        verdict = "empty"
    elif out["values"] <= 1 and (out["populatedShare"] or 0) >= DOMINANT:
        verdict = "single"
    elif out["values"] > MAX_VALUES:
        verdict = "identifier"
    elif out["populatedFrom"] and out["populatedFrom"] > grace:
        verdict, out["since"] = "begins", out["populatedFrom"]
    elif out["topValueFrom"] and out["topValueFrom"] > grace and (out["topShare"] or 0) >= 0.5:
        verdict, out["since"] = "switch", out["topValueFrom"]
    elif (out["topShare"] or 0) >= DOMINANT:
        verdict = "dominant"
    elif (out["populatedShare"] or 0) < SPARSE:
        verdict = "weak"                     # too few rows carry a value for it to lead an investigation
    elif len(ratios) < 3:
        verdict = "unscored"
    else:
        verdict = "informative" if out["typicalUnexpectedShare"] >= INFORMATIVE else "weak"
    out["verdict"] = verdict
    return out


def run(payload: dict, *, run_simple, latest_day, date_col_for, resolve_window) -> dict[str, Any]:
    """POST /data/dimension-profile — one dimension of one simple, additive
    metric. Request: the gate's shape (spec, filters, dateRange, join) plus
    `dimension` (one name), `since` (ISO date, default 119 days before the
    window's end) and `scoreTo` (ISO date, default the window's end)."""
    spec = payload.get("spec") or {}
    dim = payload.get("dimension")
    kind = (payload.get("profile") or {}).get("kind")
    if spec.get("kind") != "simple" or kind not in ("amount", "count") or not isinstance(dim, str) or not dim:
        return {"status": "not-tested", "reason": "needs a simple amount / count metric and one dimension"}
    table = spec.get("table")
    date_col = date_col_for(table)
    latest = latest_day(table, None) if date_col else None
    if not date_col or latest is None:
        return {"status": "not-tested", "reason": f"table {table!r} has no dated rows"}
    win = resolve_window(latest, payload.get("dateRange") or {"lastNDays": 7})
    if not win or not win[1]:
        return {"status": "not-tested", "reason": "window did not resolve to concrete dates"}
    end = min(win[1], latest)
    floor = (Date.fromisoformat(end) - timedelta(days=119)).isoformat()
    since = max(str(payload.get("since") or floor)[:10], floor)
    clean = {k: v for k, v in spec.items() if k not in ("baselineWindow", "sameWeekdayWindowDays", "includeOccasionDays")}
    rows = run_simple(clean, [date_col, dim], payload.get("filters") or [], {"start": since, "end": end})
    cells: dict[tuple[str, str], float] = {}
    for r in rows or []:
        v = r.get("value")
        if v is None:
            continue
        k = r.get(dim)
        key = NONE_KEY if k is None or str(k) == "" else str(k)
        cell = (str(r.get(date_col))[:10], key)
        cells[cell] = cells.get(cell, 0.0) + float(v)
    # Rows with no value for the dimension: the executor drops a NULL group, so
    # they are the gap between the ungrouped total and the named values per day.
    named_by_day: dict[str, float] = {}
    for (d, k), v in cells.items():
        if k != NONE_KEY:
            named_by_day[d] = named_by_day.get(d, 0.0) + v
    for r in run_simple(clean, [date_col], payload.get("filters") or [], {"start": since, "end": end}) or []:
        v = r.get("value")
        if v is None:
            continue
        d = str(r.get(date_col))[:10]
        gap = float(v) - named_by_day.get(d, 0.0) - cells.get((d, NONE_KEY), 0.0)
        if gap > 1e-9:
            cells[(d, NONE_KEY)] = cells.get((d, NONE_KEY), 0.0) + gap
    if not cells:
        return {"status": "not-tested", "reason": "no rows in the period"}
    score_to = str(payload.get("scoreTo") or end)[:10]
    out = profile_series(cells, since, end, min(score_to, end))
    out.update({"status": "ok", "dimension": dim, "window": {"since": since, "end": end}})
    return out
