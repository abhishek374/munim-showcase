"""
Date-window resolution for the metric executor's dateRange grammar — the ONE
place a relative window becomes concrete dates (main.py's date filter and the
window it echoes back both come from here; callers never do date math).

    {"lastNDays": N}                        the latest N days on record
    {"lastNDays": N, "offsetPeriods": k}    the same N-day window, k whole periods back
    {"lastNDays": N, "offsetDays": d}       the same N-day window, d days back
                                            ({"lastNDays": 1, "offsetDays": 7} = same day last week)
    {"start": "YYYY-MM-DD", "end": "YYYY-MM-DD", "offsetDays": d}
                                            the explicit window, d days back
    {"mtd": true}                           month start -> latest (no offsets)
    {"calendarMonths": N}                   the N COMPLETE calendar months
                                            ending with the last complete month
                                            before `latest`
    {"calendarMonths": N, "offsetMonths": k}
                                            the same block of months, k months
                                            further back (the comparison window)

offsetPeriods and offsetDays add up when both are given. "latest" is the
table's latest date on record, never the wall clock.

Why calendarMonths exists (10-Sep): "last month" asked against a dataset whose
latest trading day is 2026-08-08 means JULY — the last month we hold complete
data for — not "1 to 31 August", which is a month that has barely started and
which the answer would narrate as if it were finished. Neither lastNDays (30
days is not a month) nor mtd (the CURRENT, partial month) could say it, so the
planner reached for an explicit {start, end} and got it wrong. The month
arithmetic lives here, anchored on the data edge, so nobody re-derives it.
"""

from __future__ import annotations

import calendar
import re
from datetime import date as Date, timedelta

_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ALLOWED_KEYS = {
    "lastNDays", "offsetPeriods", "offsetDays", "mtd", "start", "end",
    "calendarMonths", "offsetMonths",
}


class DateRangeError(ValueError):
    """A dateRange the grammar does not express — the caller turns it into a 400."""


def _int_field(dr: dict, key: str, *, minimum: int) -> int | None:
    v = dr.get(key)
    if v is None:
        return None
    if isinstance(v, bool):
        raise DateRangeError(f"dateRange.{key} must be an integer")
    if isinstance(v, str) and v.strip().isdigit():
        v = int(v)
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    if not isinstance(v, int):
        raise DateRangeError(f"dateRange.{key} must be an integer")
    if v < minimum:
        raise DateRangeError(f"dateRange.{key} must be >= {minimum}")
    return v


def _date_field(dr: dict, key: str) -> str | None:
    v = dr.get(key)
    if v is None:
        return None
    s = str(v)
    if not _ISO_DATE.match(s):
        raise DateRangeError(f"dateRange.{key} must be YYYY-MM-DD")
    try:
        Date.fromisoformat(s)  # rejects 2026-13-40
    except ValueError as e:
        raise DateRangeError(f"dateRange.{key} is not a real date: {s}") from e
    return s


def normalize_date_range(date_range) -> dict | None:
    """Validate a dateRange payload and return its clean form (None = no window)."""
    if date_range is None:
        return None
    if not isinstance(date_range, dict):
        raise DateRangeError("dateRange must be an object")
    unknown = sorted(set(date_range) - _ALLOWED_KEYS)
    if unknown:
        raise DateRangeError(f"dateRange has unknown key(s) {unknown}; allowed: {sorted(_ALLOWED_KEYS)}")
    out: dict = {}
    n = _int_field(date_range, "lastNDays", minimum=1)
    off_p = _int_field(date_range, "offsetPeriods", minimum=0)
    off_d = _int_field(date_range, "offsetDays", minimum=0)
    months = _int_field(date_range, "calendarMonths", minimum=1)
    off_m = _int_field(date_range, "offsetMonths", minimum=0)
    mtd = bool(date_range.get("mtd"))
    start = _date_field(date_range, "start")
    end = _date_field(date_range, "end")
    if start and end and start > end:
        raise DateRangeError("dateRange.start is after dateRange.end")
    if mtd and (n or start or end):
        raise DateRangeError("dateRange.mtd cannot be combined with lastNDays/start/end")
    if mtd and (off_p or off_d):
        raise DateRangeError("dateRange offsets need lastNDays or start/end, not mtd")
    # calendarMonths is a whole-month window; it cannot be mixed with a
    # day-grain window or with mtd (the CURRENT, partial month is the one
    # thing calendarMonths is defined not to include).
    if months and (n or start or end or mtd):
        raise DateRangeError("dateRange.calendarMonths cannot be combined with lastNDays/start/end/mtd")
    if months and (off_p or off_d):
        raise DateRangeError("dateRange.calendarMonths shifts back with offsetMonths, not offsetPeriods/offsetDays")
    if off_m and not months:
        raise DateRangeError("dateRange.offsetMonths needs calendarMonths")
    if off_p and not n:
        raise DateRangeError("dateRange.offsetPeriods needs lastNDays")
    if off_d and not (n or start or end):
        raise DateRangeError("dateRange.offsetDays needs lastNDays or start/end")
    if n and (start or end):
        raise DateRangeError("dateRange.lastNDays cannot be combined with start/end")
    if mtd:
        out["mtd"] = True
    if n:
        out["lastNDays"] = n
    if off_p:
        out["offsetPeriods"] = off_p
    if off_d:
        out["offsetDays"] = off_d
    if months:
        out["calendarMonths"] = months
    if off_m:
        out["offsetMonths"] = off_m
    if start:
        out["start"] = start
    if end:
        out["end"] = end
    return out or None


def shift_days(date_range: dict | None) -> int:
    """How many days back the window is shifted (offsetPeriods x N + offsetDays).
    A calendarMonths window shifts in MONTHS, which is not a fixed number of
    days, so this is 0 for it — read offsetMonths instead."""
    dr = normalize_date_range(date_range) or {}
    return int(dr.get("offsetPeriods", 0)) * int(dr.get("lastNDays", 0)) + int(dr.get("offsetDays", 0))


def _month_start(d: Date) -> Date:
    return d.replace(day=1)


def _month_end(d: Date) -> Date:
    return d.replace(day=calendar.monthrange(d.year, d.month)[1])


def _add_months(month_start: Date, k: int) -> Date:
    """`month_start` (day 1) moved k months (k may be negative), still day 1."""
    total = (month_start.year * 12 + month_start.month - 1) + k
    return Date(total // 12, total % 12 + 1, 1)


def last_complete_month(latest: Date) -> Date:
    """The first day of the last CALENDAR MONTH we hold complete data for.

    A month is complete when its last day is on record: latest 2026-07-31 makes
    July complete, latest 2026-08-08 does not make August complete, so "last
    month" on 2026-08-08 is July. This is the whole reason calendarMonths
    exists — see the module docstring."""
    if latest == _month_end(latest):
        return _month_start(latest)
    return _add_months(_month_start(latest), -1)


def _calendar_month_window(latest: Date, months: int, offset_months: int) -> tuple[str, str]:
    """The N complete calendar months ending at the last complete month,
    shifted back `offset_months` months. calendarMonths 3 on latest 2026-08-08
    is 2026-05-01 .. 2026-07-31; offsetMonths 3 makes it Feb .. Apr."""
    anchor = _add_months(last_complete_month(latest), -int(offset_months))
    start = _add_months(anchor, -(int(months) - 1))
    return (start.isoformat(), _month_end(anchor).isoformat())


def resolve_window(latest: str, date_range) -> tuple[str | None, str | None] | None:
    """The concrete (start, end) — inclusive ISO dates — a dateRange means,
    anchored on `latest` (the table's latest date on record). None when there
    is no window. An explicit start/end form keeps a missing side open (None)."""
    dr = normalize_date_range(date_range)
    if not dr:
        return None
    latest_d = Date.fromisoformat(str(latest)[:10])
    if dr.get("mtd"):
        return (latest_d.isoformat()[:8] + "01", latest_d.isoformat())
    if dr.get("calendarMonths"):
        return _calendar_month_window(latest_d, dr["calendarMonths"], dr.get("offsetMonths", 0))
    back = timedelta(days=shift_days(dr))
    n = dr.get("lastNDays")
    if n:
        end_d = latest_d - back
        start_d = end_d - timedelta(days=int(n) - 1)
        return (start_d.isoformat(), end_d.isoformat())
    start, end = dr.get("start"), dr.get("end")
    return (
        (Date.fromisoformat(start) - back).isoformat() if start else None,
        (Date.fromisoformat(end) - back).isoformat() if end else None,
    )


def window_meta(latest: str, date_range) -> dict | None:
    """The resolved window as the meta dict the executor echoes back to the
    api-server — `{start, end}` plus, when the window runs PAST the data edge,
    `truncatedToLatest: true` and the `latest` day it really stops at.

    Why a flag and not a clamp: the caller asked for 1-31 August and 1-31
    August is what the filter runs; rewriting the echoed `end` to 2026-08-08
    would hide that a whole month was requested. What must not happen is the
    ANSWER narrating 1-31 August as a finished month when the data stops on
    the 8th — so the fact travels as a flag the answer prompt has to disclose
    ("up to 2026-08-08"). mtd and calendarMonths never set it: mtd ends at
    `latest` by construction, and calendarMonths only ever names months that
    are complete."""
    window = resolve_window(latest, date_range)
    if not window:
        return None
    start, end = window
    meta: dict = {"start": start, "end": end}
    latest_iso = Date.fromisoformat(str(latest)[:10]).isoformat()
    if end is not None and end > latest_iso:
        meta["truncatedToLatest"] = True
        meta["latest"] = latest_iso
    return meta
