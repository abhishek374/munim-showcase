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
    {"mtd": true, "minDays": k}             "this month": month to date, or the last
                                            COMPLETE month when the current month has
                                            fewer than k days on record (window_meta
                                            says so: `shiftedFromMtd`)
    {"calendarMonths": N}                   the N COMPLETE calendar months
                                            ending with the last complete month
                                            before `latest`
    {"calendarMonths": N, "offsetMonths": k}
                                            the same block of months, k months
                                            further back (the comparison window)

offsetPeriods and offsetDays add up when both are given. "latest" is the
table's latest date on record, never the wall clock — moved forward to the
tenant's latest data day (`anchor_day`) when the table merely had nothing to
record on the last few days.

Why the tenant's data day and not the table's (5-Oct-2026, batch-1 a13):
fact_returns' last return was on 30 Sep while every other table ran to 1 Oct,
so "the last 30 days" of returns was 1-30 Sep and the answer called it the
last 30 days. A window is the N days ending on the LATEST DATA DAY of the
business (agg_trading_day's last day — /data/version's businessDate), the same
for every table of one answer. A table whose own latest day is AFTER that
(forecasts, a snapshot taken the next morning) keeps its own; a table more
than EDGE_LAG_MAX_DAYS behind is a stale source, not a quiet one, and keeps
its own too (its answer then says where its data stops).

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
    "lastNDays", "offsetPeriods", "offsetDays", "mtd", "minDays", "start", "end",
    "calendarMonths", "offsetMonths",
}

# A table this many days or fewer behind the tenant's latest data day is
# anchored on that day (nothing happened on its last days); further behind, it
# is a stale source and keeps its own latest day.
EDGE_LAG_MAX_DAYS = 14

# The provider of the tenant's latest data day — main.py installs one that
# reads /data/version's businessDate (agg_trading_day's last day, per brand).
# None (tests, scripts): every table anchors on its own latest day, as before.
_edge_provider = None


def set_data_edge_provider(fn) -> None:
    """Install (or clear, with None) the callable that returns the tenant's
    latest data day as an ISO string (or None when unknown)."""
    global _edge_provider
    _edge_provider = fn


def data_edge() -> "str | None":
    """The tenant's latest data day, or None when no provider is installed or
    it does not know."""
    if _edge_provider is None:
        return None
    try:
        v = _edge_provider()
    except Exception:
        return None
    return str(v)[:10] if v else None


def anchor_day(table_latest: "str | None", edge: "str | None" = None) -> "str | None":
    """The day a table's relative window ends on: the tenant's latest data day
    when the table's own latest day is before it by at most EDGE_LAG_MAX_DAYS,
    else the table's own latest day (see the module docstring)."""
    if table_latest is None:
        return None
    edge = edge if edge is not None else data_edge()
    t = str(table_latest)[:10]
    if not edge or not _ISO_DATE.match(t) or not _ISO_DATE.match(edge) or t >= edge:
        return table_latest
    lag = (Date.fromisoformat(edge) - Date.fromisoformat(t)).days
    return edge if lag <= EDGE_LAG_MAX_DAYS else table_latest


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
    min_days = _int_field(date_range, "minDays", minimum=1)
    if min_days and not mtd:
        raise DateRangeError("dateRange.minDays needs mtd")
    if min_days and min_days > 28:
        raise DateRangeError("dateRange.minDays must be <= 28")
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
    if min_days:
        out["minDays"] = min_days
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


def mtd_shifted(latest: "Date | str", date_range) -> bool:
    """True when an {"mtd": true, "minDays": k} window reads the last complete
    month because the current one has fewer than k days on record (f03: "this
    month" on 1 Oct is September, and the answer says why)."""
    dr = normalize_date_range(date_range) or {}
    if not dr.get("mtd") or not dr.get("minDays"):
        return False
    d = latest if isinstance(latest, Date) else Date.fromisoformat(str(latest)[:10])
    return d.day < int(dr["minDays"]) and d != _month_end(d)


def resolve_window(latest: str, date_range) -> tuple[str | None, str | None] | None:
    """The concrete (start, end) — inclusive ISO dates — a dateRange means,
    anchored on `latest` (the table's latest date on record). None when there
    is no window. An explicit start/end form keeps a missing side open (None)."""
    dr = normalize_date_range(date_range)
    if not dr:
        return None
    latest_d = Date.fromisoformat(str(latest)[:10])
    if dr.get("mtd"):
        if mtd_shifted(latest_d, dr):
            return _calendar_month_window(latest_d, 1, 0)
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


# The window a snapshot-table call with no dateRange runs over: the latest
# snapshot on record (resolve_window anchors lastNDays on the table's latest day).
LATEST_SNAPSHOT = {"lastNDays": 1}

# Calendar rollups metric_sql derives from a table's date column — grouping or
# filtering on one of these asks for a series across snapshot dates as surely
# as naming the date column itself does.
_DERIVED_DATE_DIMS = ("month", "week")


def snapshot_series_requested(date_col: str | None, series_columns) -> bool:
    """True when a call on a SNAPSHOT table puts the date on the call itself —
    the date column (or its derived `month`/`week`) as a dimension, a
    preAggregate groupBy or a filter — i.e. it asks for a series across
    snapshot dates and gets exactly that. `series_columns` is every column the
    call groups or filters by."""
    if not date_col:
        return False
    touched = set(series_columns or ())
    return date_col in touched or bool(touched.intersection(_DERIVED_DATE_DIMS))


def snapshot_date_range(date_range, *, date_col: str | None, series_columns) -> dict | None:
    """The dateRange a call on a SNAPSHOT table (layers.SNAPSHOTS) actually runs with.

    A snapshot table is semi-additive: sum across entities, never across
    snapshot dates. A call with no dateRange on one used to add every snapshot
    together — the latest-snapshot flag lived in the planner prompt and one
    dropped field (15-Sep: rawSpec.latestOnly, lost between the planner and the
    executor) read ₹76 Cr of dead stock off a ₹63 L truth. So the default is
    decided here, in code: no dateRange → the latest snapshot.

    An explicit dateRange is kept as the window, and main.py reads the LATEST
    snapshot inside it (latestOnly) rather than the sum of the snapshots in it
    — "last 7 days" is the latest snapshot, "same day last week" the snapshot
    7 days back, a calendar month its month-end snapshot. A series across
    snapshot dates has to be asked for with the date on the call
    (snapshot_series_requested)."""
    if date_range or not date_col or snapshot_series_requested(date_col, series_columns):
        return date_range
    return dict(LATEST_SNAPSHOT)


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
    if mtd_shifted(latest_iso, date_range):
        # "this month" read as the last complete month — the answer's window
        # line says why ("October has 1 day of data, so …")
        meta["shiftedFromMtd"] = {"month": latest_iso[:7], "days": Date.fromisoformat(latest_iso).day, "latest": latest_iso}
    if end is not None and end > latest_iso:
        meta["truncatedToLatest"] = True
        meta["latest"] = latest_iso
    return meta


# ── calendar-week readings (fix 2, 6-Oct-2026: PilotStore Ask r1 / s1) ─────────
#
# "Last week" and "this week" have two honest readings: the rolling 7 days
# ending on the latest data day (what {"lastNDays": 7} resolves to) and the
# calendar week, Monday to Sunday. On data to Thu 1 Oct 2026, "last week" is
# 25 Sep – 1 Oct rolling but 21 – 27 Sep as a calendar week (r1: +9.4% vs
# +15.0%), and "this week" is either the last 7 days or Mon 28 Sep – Thu 1 Oct,
# 4 days (s1: 681 vs 716 units rolling, 415 vs 700 calendar). The executor
# answers the rolling reading; these are the calendar windows it computes
# beside it (main.py, `weekReadings`), so the answer can say which reading it
# used and give the other. Anchored on the same latest data day, never the
# wall clock.

WEEK_READINGS = ("week_to_date", "last_full_week", "week_before_last")


def week_readings(latest: str, date_range) -> "list[dict]":
    """The Monday–Sunday windows beside a rolling 7-day window that ends on the
    latest data day ({"lastNDays": 7}, no offset): the week so far (absent when
    `latest` is a Sunday, i.e. the current week is complete), the last full
    week, and the full week before it. [] for any other dateRange — a shifted
    window is the comparison side, and its calendar twin is already here."""
    dr = normalize_date_range(date_range) or {}
    if set(dr) != {"lastNDays"} or dr["lastNDays"] != 7:
        return []
    last = Date.fromisoformat(str(latest)[:10])
    monday = last - timedelta(days=last.weekday())
    out: list[dict] = []
    if last.weekday() != 6:
        out.append({"reading": "week_to_date", "start": monday.isoformat(), "end": last.isoformat(),
                    "days": last.weekday() + 1})
        full_end = monday - timedelta(days=1)
    else:
        full_end = last
    for k, name in ((0, "last_full_week"), (1, "week_before_last")):
        end = full_end - timedelta(days=7 * k)
        out.append({"reading": name, "start": (end - timedelta(days=6)).isoformat(), "end": end.isoformat(), "days": 7})
    return out
