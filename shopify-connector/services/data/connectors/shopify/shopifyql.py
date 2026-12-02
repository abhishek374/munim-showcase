"""Store visits from ShopifyQL's `sessions` dataset (Admin GraphQL `shopifyqlQuery`).

What was checked live on the dev test store (munim-rehearsal, API 2026-07, 1-Oct-2026):
- `shopifyqlQuery(query: String!)` exists and returns `ShopifyqlQueryResponse { parseErrors:
  [String!]!, tableData: ShopifyqlTableData { columns { name dataType displayName ... },
  rowMetadata, rows: JSON! } }` (introspection);
- without protected customer data LEVEL 2 the field is refused with ACCESS_DENIED even when
  `read_reports` is granted ("Required access: `read_reports` access scope. Also: Level 2
  access to Customer data including name, address, phone, and email fields"). The stream is
  then `skipped` with that reason, never failed and never zero.
What is from Shopify's documentation and the store audit only (not yet seen live): the
dataset's column and dimension names below, and `rows` being a list of objects keyed by
column name (a list of lists is accepted too).

Rules from the founder and the audit (.agents/memory/shopify-gokwik-domain.md):
- every query filters `human_or_bot_session = 'human'`; all sessions are read once more,
  unfiltered, only to report how many were bots;
- daily figures are pulled as days, never summed from hours (a session crossing an hour is
  counted in both);
- `sessions_that_completed_checkout` under-counts for GoKwik stores: conversion is orders ÷
  sessions, computed by the metric registry, not Shopify's `conversion_rate` (not read).

ShopifyQL has its own windowed budget (~1,000 points a minute; cost grows with the date range,
columns and dimensions). The client waits a THROTTLED out until `windowResetAt`; a window that
costs more than the whole budget is halved here (docs/architecture/connectors.md §11).

Partitions (one `_window` each; see connectors/base.py `window` mode; read newest first):
| partition | grain                                                    | query per        |
|-----------|----------------------------------------------------------|------------------|
| daily     | day                                (human)               | 31 days          |
| daily_all | day                                (humans + bots)       | 31 days          |
| hours     | day x hour (shop-local; was `hourly`)    (human)               | 7 days           |
| landing   | day x landing page x utm_* (5)     (human)               | day, top 1,000   |
| channel   | day x referrer x utm source/medium x device (human)      | day, top 1,000   |
| flags     | day x which steps a session took (6 yes/no flags) (human)| 7 days           |
| search    | day (search_conversions; no bot filter in that dataset)  | 31 days          |
| vitals    | day x device (web_performance: LCP / INP percentiles)    | 7 days           |
| visitors  | distinct visitors over the trailing VISITOR_WINDOWS days | one per window   |

Checked live on PilotStore's admin report editor (7-Oct-2026): the flags, search_conversions and
web_performance queries below are valid and return rows. Two facts from that check:
- the flags partition is the session-level funnel ShopifyQL keeps (viewed a product, searched,
  added to cart, ...), exact per combination, so any "sessions that did X and Y" is a sum;
- on a GoKwik store `session_completed_checkout` (and `num_orders` per session) sees almost no
  purchases (6 against ~145 orders on 1 Oct): a purchase-linked session rate is only trusted
  when Shopify's checkout records the sale (the exporter measures that, capabilities.py).
- `online_store_visitors` is a distinct count: days do not add up to a window, so the window
  figures are pulled as windows (visitors partition), and the day figure on the daily rows.

Hour labels are UTC instants, not shop-local hours (PilotStore, 9-Oct-2026): an IST store's
00:00 hour comes back as the previous day's 18:30 UTC. Re-bucketed into IST days, our stored
hours match the admin's day totals to 0.5%; taken as local they were 3% off and peaked at 6-17h.
A query for local days [lo, hi] therefore returns hours that, read naively, belong to lo - 1
(18:00-23:00); the latest run then "owned" lo - 1 with 6 of its 24 hours (30 Sep and 1 Oct
kept 898 and 821 of 6,564 and 7,549 sessions). Every time label is converted to the shop's
timezone (`_day_hour`), a row outside the days a query read is never landed, and a past day
that comes back with fewer hours than it has is noted (`sessions.hours.incomplete`). The
partition was renamed `hourly` -> `hours` so raw read the old way is ignored and the next
routine sync re-reads the full depth (connector.py `windows_read`).
"""
from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Iterator
from zoneinfo import ZoneInfo

from ..base import ConnectorAccessDenied, ConnectorCostError, ConnectorError, ConnectorStreamUnavailable, Creds

SHOPIFYQL = """
query ShopifyQL($q: String!) {
  shopifyqlQuery(query: $q) {
    parseErrors
    tableData { columns { name dataType } rows }
  }
}
"""

FUNNEL = ["sessions", "sessions_with_cart_additions", "sessions_that_reached_checkout",
          "sessions_that_completed_checkout"]
# Asked for, but dropped (and said so in the manifest) if Shopify does not accept them.
OPTIONAL = ["pageviews", "bounce_rate", "online_store_visitors"]
HUMAN = "human_or_bot_session = 'human'"
ROW_LIMIT = 1000

LANDING_DIMS = ["landing_page_type", "landing_page_path", "utm_source", "utm_medium", "utm_campaign",
                "utm_content", "utm_term"]
CHANNEL_DIMS = ["referrer_source", "referrer_domain", "utm_source", "utm_medium", "session_device_type"]
# Which steps a session took: each combination's sessions, so "viewed a product AND added to
# cart" is a sum over the rows with both flags (at most 64 combinations a day). ShopifyQL serves
# these dimensions from API 2026-10 (2026-07 answers "Column 'session_viewed_product' not found";
# PilotStore's prod sync, 7-Oct-2026 — the admin report editor runs the latest version).
FLAGS_VERSION = "2026-10"
FLAG_DIMS = ["session_viewed_product", "session_viewed_collection", "session_searched",
             "session_added_product_to_cart", "session_started_checkout", "session_completed_checkout"]
SEARCH_COLUMNS = ["sessions_with_searches", "search_sessions_with_clicks", "search_sessions_with_cart_additions",
                  "search_sessions_that_completed_checkout"]
VITALS_COLUMNS = ["page_loads", "lcp_p50_ms", "lcp_p75_ms", "lcp_p90_ms", "inp_p50_ms", "inp_p75_ms", "inp_p90_ms"]
# Trailing windows (days, ending the last whole day) whose distinct visitors are pulled whole.
VISITOR_WINDOWS = (7, 14, 28, 30, 90)


@dataclass(frozen=True)
class Partition:
    name: str
    max_days: int                  # how far back a backfill reads this partition
    chunk_days: int                # days per query
    timeseries: str | None = None  # "day" | "hour" | None (one query per day, grouped)
    dims: tuple[str, ...] = ()
    human_only: bool = True
    columns: tuple[str, ...] = tuple(FUNNEL)
    optional: tuple[str, ...] = tuple(OPTIONAL)
    core: bool = False             # a failure here fails the stream; others are skipped with a note
    dataset: str = "sessions"      # the ShopifyQL dataset (FROM)
    version: str | None = None     # Admin API version for this partition's query (None = pinned)


# Backfill depth: a year of day totals (24 queries); 90 days of hours (13 queries), 35 days of breakdowns (one
# query per day each), so a store's first sync stays a few minutes. History then grows by
# every pull: raw is never deleted.
PARTITIONS = [
    Partition("daily", max_days=365, chunk_days=31, timeseries="day", core=True),
    Partition("daily_all", max_days=365, chunk_days=31, timeseries="day", human_only=False,
              columns=("sessions",), optional=()),
    # `hours`, not `hourly`: raw under the old name holds UTC hours (module docstring) and is
    # ignored, so a store's next sync re-reads this partition's full depth with local hours.
    Partition("hours", max_days=90, chunk_days=7, timeseries="hour", optional=()),
    Partition("landing", max_days=35, chunk_days=1, dims=tuple(LANDING_DIMS), optional=()),
    Partition("channel", max_days=35, chunk_days=1, dims=tuple(CHANNEL_DIMS), optional=()),
    Partition("flags", max_days=90, chunk_days=7, timeseries="day", dims=tuple(FLAG_DIMS),
              columns=("sessions",), optional=(), version=FLAGS_VERSION),
    Partition("search", max_days=365, chunk_days=31, timeseries="day", human_only=False,
              columns=tuple(SEARCH_COLUMNS), optional=(), dataset="search_conversions"),
    Partition("vitals", max_days=90, chunk_days=7, timeseries="day", dims=("device_type",), human_only=False,
              columns=tuple(VITALS_COLUMNS), optional=(), dataset="web_performance"),
]


def build(p: Partition, columns: list[str], since: date, until: date) -> str:
    q = f"FROM {p.dataset} SHOW {', '.join(columns)}"
    if p.human_only:
        q += f" WHERE {HUMAN}"
    if p.dims:
        q += f" GROUP BY {', '.join(p.dims)}"
    if p.timeseries:
        q += f" TIMESERIES {p.timeseries}"
    q += f" SINCE {since.isoformat()} UNTIL {until.isoformat()}"
    if p.dims and not p.timeseries:
        # a day x dims breakdown can be long: keep the top rows (a timeseries one is bounded)
        q += f" ORDER BY sessions DESC LIMIT {ROW_LIMIT}"
    return q


def visitors_query(since: date, until: date) -> str:
    """Distinct human visitors over [since, until], one figure (never a sum of days)."""
    return f"FROM sessions SHOW online_store_visitors WHERE {HUMAN} SINCE {since.isoformat()} UNTIL {until.isoformat()}"


class ShopifyQLSyntaxError(ConnectorError):
    """ShopifyQL refused the query text (an unknown column or dimension, say). Its own
    class so the manifest's `lastError` tells it apart from a throttle or a refusal."""


ParseError = ShopifyQLSyntaxError   # the older name


class ShopifyQLTimeBudgetSpent(ConnectorError):
    """This run spent its time on the partitions before; the rest wait for the next run."""


# Three ways a ShopifyQL pull can fail, each reported distinctly (manifest `lastError` is
# the class name; the message goes to `lastErrorMessage` / the stream notes):
# - protected customer data refused -> ConnectorStreamUnavailable: stream `skipped`;
# - query text rejected             -> ShopifyQLSyntaxError (parseErrors);
# - budget                          -> ConnectorThrottled (waited out, then gave up) or
#                                      ConnectorCostError (one query costs more than the
#                                      whole budget: the window is halved and retried).


def run(transport, creds: Creds, query: str, version: str | None = None) -> list[dict[str, Any]]:
    """Execute one ShopifyQL query (on Admin API `version`, else the pinned one); rows as dicts
    keyed by column name."""
    try:
        body = transport.execute(creds, SHOPIFYQL, {"q": query}, **({"version": version} if version else {}))
    except ConnectorAccessDenied as e:
        raise ConnectorStreamUnavailable(
            "Shopify refused store visits (ShopifyQL): the app needs the read_reports scope and protected "
            f"customer data level 2 ({e})") from None
    res = (body.get("data") or {}).get("shopifyqlQuery") or {}
    errs = res.get("parseErrors") or []
    if errs:
        raise ShopifyQLSyntaxError("ShopifyQL rejected the query: " + "; ".join(str(x) for x in errs)[:300])
    table = res.get("tableData") or {}
    names = [c.get("name") for c in table.get("columns") or []]
    out = []
    for r in table.get("rows") or []:
        out.append(dict(zip(names, r)) if isinstance(r, list) else dict(r))
    return out


_LEADING_NUMBER = re.compile(r"^\s*(-?\d+(?:\.\d+)?)")


def _num(v: Any) -> float | None:
    """A number, also from a value with its unit ("804 milliseconds", as the report editor shows)."""
    if v is None or v == "":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        m = _LEADING_NUMBER.match(str(v))
        return float(m.group(1)) if m else None


def _flag(v: Any) -> bool | None:
    """A yes/no dimension value (true/false, Yes/No, 1/0)."""
    if v is None or v == "":
        return None
    if isinstance(v, bool):
        return v
    s = str(v).strip().lower()
    return True if s in ("true", "yes", "1") else False if s in ("false", "no", "0") else None


_HOUR = re.compile(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2})")


def _day_hour(v: Any, tz: ZoneInfo | None = None) -> tuple[str, int | None]:
    """(shop-local day, shop-local hour or None) of a ShopifyQL time label.

    A date alone ("2026-09-30") is already the shop's day. A timestamp is an instant: with an
    offset ("...+05:30", "...Z") it is converted; without one it is UTC, which is what Shopify
    returns (module docstring). Without `tz` the label is read as written (the older reading)."""
    s = str(v or "").strip()
    m = _HOUR.match(s)
    if not m:
        return s[:10], None
    if tz is None:
        return m.group(1), int(m.group(2))
    try:
        at = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return m.group(1), int(m.group(2))
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    local = at.astimezone(tz)
    return local.date().isoformat(), local.hour


def hours_in_day(day: date, tz: ZoneInfo) -> int:
    """Local hours in a shop day: 24, or 23 / 25 on a daylight-saving change."""
    start = datetime(day.year, day.month, day.day, tzinfo=tz)
    nxt = day + timedelta(days=1)
    end = datetime(nxt.year, nxt.month, nxt.day, tzinfo=tz)
    return round((end.astimezone(timezone.utc) - start.astimezone(timezone.utc)).total_seconds() / 3600)


@dataclass
class Pulled:
    records: list[dict] = field(default_factory=list)
    keys: list[tuple[str, str]] = field(default_factory=list)
    notes: dict[str, str] = field(default_factory=dict)


def _days(since: date, until: date, chunk: int) -> Iterator[tuple[date, date]]:
    d = since
    while d <= until:
        end = min(until, d + timedelta(days=chunk - 1))
        yield d, end
        d = end + timedelta(days=1)


def chunks(since: date, until: date, chunk: int) -> list[tuple[date, date]]:
    """The query windows, newest first: a backfill cut short (time budget, throttling)
    still has the recent days, which matter most."""
    return list(_days(since, until, chunk))[::-1]


def pull_partition(transport, creds: Creds, p: Partition, since: date, until: date, *,
                   deadline: float | None = None, clock=time.monotonic, tz: str | ZoneInfo = "UTC",
                   today: date | None = None) -> Iterator[Pulled]:
    """One Pulled per query: the rows of every day it covered plus a `_marker` per day, so
    the latest run that read a day owns it even when the day came back empty. Time labels are
    read in the shop's timezone `tz`; a row whose local day is outside the query's days is not
    landed (it would make this run own a day it did not read). For an hourly partition, a day
    before `today` (default: `until`) with fewer hours than it has is noted, never hidden.

    A window whose query costs more than ShopifyQL's whole budget (ConnectorCostError) is
    split in half and retried, down to one day. Past `deadline` (a `clock` reading) no new
    query starts: ShopifyQLTimeBudgetSpent, and the caller notes what was not read."""
    columns = list(p.columns) + list(p.optional)
    notes: dict[str, str] = {}
    zone = tz if isinstance(tz, ZoneInfo) else ZoneInfo(tz or "UTC")
    today = today or until
    start = max(since, until - timedelta(days=p.max_days - 1))
    todo = chunks(start, until, p.chunk_days)
    while todo:
        lo, hi = todo.pop(0)
        if deadline is not None and clock() > deadline:
            raise ShopifyQLTimeBudgetSpent(
                f"Not read this run (time budget spent): {p.name} {start.isoformat()}..{hi.isoformat()}; "
                "the next sync reads its recent days again")
        try:
            try:
                rows = run(transport, creds, build(p, columns, lo, hi), p.version)
            except ShopifyQLSyntaxError as e:
                dropped = [c for c in p.optional if c in columns]
                if not dropped:
                    raise
                # An optional column Shopify does not know: keep the funnel, say what is missing.
                columns = list(p.columns)
                notes[f"sessions.{p.name}"] = f"Not read (Shopify did not accept {', '.join(dropped)}): {e}"
                rows = run(transport, creds, build(p, columns, lo, hi), p.version)
        except ConnectorCostError:
            if lo == hi:
                raise
            # Too costly for the budget: two halves, newer first (keeps the newest-first order).
            mid = lo + timedelta(days=(hi - lo).days // 2)
            todo[:0] = [(mid + timedelta(days=1), hi), (lo, mid)]
            continue
        out = Pulled(notes=dict(notes))
        for day in _days(lo, hi, 1):
            d = day[0].isoformat()
            out.records.append({"_window": p.name, "_marker": True, "day": d})
            out.keys.append((f"{p.name}|marker", d))
        if p.dims and not p.timeseries and len(rows) >= ROW_LIMIT:
            out.notes[f"sessions.{p.name}.truncated"] = (
                f"Only the top {ROW_LIMIT} rows by sessions are kept on busy days (e.g. {lo.isoformat()}); "
                "the day totals in sessions_daily are complete")
        read = {d.isoformat() for d, _ in _days(lo, hi, 1)}
        outside = 0
        hours_seen: dict[str, set[int]] = {}
        for r in rows:
            if p.timeseries:
                # hours are instants (converted); a day label is the shop's day as written
                day, hour = _day_hour(r.get(p.timeseries), zone if p.timeseries == "hour" else None)
            else:
                day, hour = lo.isoformat(), None
            if not day:
                continue
            if day not in read:
                outside += 1
                continue
            if hour is not None:
                hours_seen.setdefault(day, set()).add(hour)
            rec: dict[str, Any] = {"_window": p.name, "day": day}
            if p.timeseries == "hour":
                rec["hour"] = hour
            for d in p.dims:
                v = r.get(d)
                rec[d] = _flag(v) if d in FLAG_DIMS else (None if v in (None, "") else str(v))
            for c in columns:
                rec[c] = _num(r.get(c))
            key = "|".join([p.name, day, "" if hour is None else f"{hour:02d}"] + [str(rec.get(d)) for d in p.dims])
            out.records.append(rec)
            out.keys.append((key, day))
        if outside:
            out.notes[f"sessions.{p.name}.outside"] = (
                f"{outside} row(s) Shopify returned outside the days asked for ({lo.isoformat()}..{hi.isoformat()}) "
                "were not kept")
        if p.timeseries == "hour":
            short = [f"{d} ({len(hours_seen.get(d, ()))} of {hours_in_day(date.fromisoformat(d), zone)} hours)"
                     for d in sorted(read) if date.fromisoformat(d) < today
                     and len(hours_seen.get(d, ())) < hours_in_day(date.fromisoformat(d), zone)]
            if short:
                out.notes[f"sessions.{p.name}.incomplete"] = (
                    "Shopify returned fewer hours than the day has for " + ", ".join(short[:5])
                    + (f" and {len(short) - 5} more" if len(short) > 5 else "") + "; the day totals are read separately")
        yield out


def pull_visitors(transport, creds: Creds, last: date) -> Pulled:
    """Distinct visitors over each trailing VISITOR_WINDOWS window ending `last` (a whole day):
    one record per window, keyed (window end, days), so the latest run owns that end day."""
    out = Pulled()
    end = last.isoformat()
    out.records.append({"_window": "visitors", "_marker": True, "day": end})
    out.keys.append(("visitors|marker", end))
    for n in VISITOR_WINDOWS:
        rows = run(transport, creds, visitors_query(last - timedelta(days=n - 1), last))
        v = _num(rows[0].get("online_store_visitors")) if rows else None
        out.records.append({"_window": "visitors", "day": end, "window_days": n, "online_store_visitors": v})
        out.keys.append((f"visitors|{end}|{n}", end))
    return out
