"""The shared pull pipeline: pull → land raw → rebuild canonical → manifest.

Source-agnostic: it only talks to a `Connector`. The API owns the cursor
(connector_state in Postgres) and advances it only from the `newCursor` this returns,
i.e. after the batch has landed and the manifest is written.

Modes (connectors/base.py `Mode`):
- incremental: the first pull is the stream's backfill (full history when the source
  allows it), later pulls re-read only `overlap_days` behind the cursor;
- full_refresh / snapshot: every pull reads everything; the cursor is just the pull time;
- window: pre-aggregated days the source restates (ShopifyQL sessions): the first pull reads
  `backfill_days`, later pulls re-read whole days from `cursor - overlap_days`; the cursor is
  the pull time and canonical keeps each day from the latest run that read it.

Live pulls (`live=True`, docs/architecture/munim-export.md "Live"): the hourly light pull of
LIVE_STREAMS (orders, sessions) for a store whose Munim board shows today as it happens. It
reads only the last LIVE_LOOKBACK (orders updated, or session days, since then), lands and
rebuilds canonical exactly like any pull, and leaves the regular bookkeeping alone: the
stream's cursor (`newCursor` is the one passed in), `lastPullAt`, `status` and coverage stay
the regular pull's, so the 6-hourly pull and the complete-day export behave as before. It
records `lastLivePullAt` / `lastLiveRunId` (or `lastLiveError`) on the stream instead. A stream
never pulled in full is not live-pulled (its backfill is the regular pull's job).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import tempfile
import threading
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import duck

import incident_detect
import manifest
import settling
from connectors.base import Connector, ConnectorError, ConnectorStreamUnavailable, Creds, StreamSpec
from connectors.shopify.connector import ShopifyConnector
from tenancy import canonical_path, check_tenant, raw_stream_dir, sql_path

CONNECTORS: dict[str, Connector] = {"shopify": ShopifyConnector()}
# An incremental stream lands in chunks of this many records, so a full-history
# backfill never holds the whole store in memory.
LAND_CHUNK = 5000
# The hourly light pull (live=True): these streams, re-reading this far back. 26 h covers the
# shop's whole local day (at most 24 h old) plus a margin for a late hourly run.
LIVE_STREAMS = ("orders", "sessions")
LIVE_LOOKBACK = timedelta(hours=26)

_tenant_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)


def _duck() -> duckdb.DuckDBPyConnection:
    # Capped like every connection (duck.py). It was 1 GB, more than prod's 2 GB machine had
    # free beside the API on 12-Nov-2026: a normalise pass took all memory and froze it.
    con = duck.connect()
    con.execute("SET preserve_insertion_order = false;")
    return con


def _parse_ts(v: str) -> datetime:
    return datetime.fromisoformat(v.replace("Z", "+00:00"))


def _spec(connector: Connector, creds: Creds, stream: str) -> StreamSpec:
    for s in connector.discover(creds):
        if s.name == stream:
            return s
    raise ValueError(f"unknown stream {stream!r}")


def land(tenant_id: str, source: str, stream: str, run_id: str, pulled_at: str,
         rows: list[tuple[str, str, dict]], *, part: int = 0, dt_of=None) -> int:
    """Append records to raw, one immutable parquet file per dt (the record's cursor
    date, or `dt_of(cursor)` when given) and chunk. Written to a temp file, then renamed."""
    by_dt: dict[str, list[dict]] = defaultdict(list)
    for source_id, cursor_value, payload in rows:
        dt = dt_of(cursor_value) if dt_of else cursor_value[:10]
        by_dt[dt].append({
            "_run_id": run_id, "_pulled_at": pulled_at, "_cursor_value": cursor_value,
            "source_id": source_id, "payload": json.dumps(payload, separators=(",", ":"), sort_keys=True),
        })
    base = raw_stream_dir(tenant_id, source, stream)
    name = f"run={run_id}" if part == 0 else f"run={run_id}-{part:04d}"
    con = _duck()
    try:
        for dt, recs in sorted(by_dt.items()):
            part_dir = base / f"dt={dt}"
            part_dir.mkdir(parents=True, exist_ok=True)
            final = part_dir / f"{name}.parquet"
            with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False, encoding="utf-8") as f:
                for r in recs:
                    f.write(json.dumps(r) + "\n")
                nd = Path(f.name)
            tmp = part_dir / f".{name}.parquet.tmp"
            try:
                con.execute(f"""
                    COPY (SELECT * FROM read_json('{sql_path(nd)}', format='newline_delimited',
                          columns={{'_run_id':'VARCHAR','_pulled_at':'VARCHAR','_cursor_value':'VARCHAR','source_id':'VARCHAR','payload':'VARCHAR'}}))
                    TO '{sql_path(tmp)}' (FORMAT parquet)
                """)
                os.replace(tmp, final)
            finally:
                nd.unlink(missing_ok=True)
    finally:
        con.close()
    return sum(len(v) for v in by_dt.values())


_FINAL_ORDER = re.compile(r"\s+ORDER\s+BY\s+([\w.,\s]+?)\s*$", re.IGNORECASE)


def split_final_order(select: str) -> tuple[str, str | None]:
    """(the query without its final ORDER BY, that ORDER BY's columns), or (query, None) when it
    has none. Only a last, plain column list counts (`a, t.b` or ALL); a qualified column keeps
    its bare name, which is what the query's output calls it."""
    m = _FINAL_ORDER.search(select)
    if not m:
        return select, None
    return select[:m.start()], ", ".join(c.strip().split(".")[-1] for c in m.group(1).split(","))


# Snapshot tables are dated by this column. Days before the newest one already built never
# change (a day's snapshot is the last run of that day), so they are kept, not re-parsed.
SNAPSHOT_DATE = "snapshot_date"
# A shop-local day spans two UTC dates (raw dt= is the UTC pull date), so the tail re-read
# starts this many dt days before the newest built day.
SNAPSHOT_DT_MARGIN_DAYS = 2


def _sig(select: str) -> str:
    """The query a table was built with (tenant, timezone and SQL), stored in its parquet: a
    snapshot table only appends new days while this is unchanged."""
    return hashlib.sha256(select.encode()).hexdigest()[:16]


def _built_sig(con, path: Path) -> str | None:
    try:
        row = con.execute(f"SELECT decode(value) FROM parquet_kv_metadata('{sql_path(path)}') "
                          f"WHERE decode(key) = 'normalise_sig'").fetchone()
    except Exception:
        return None
    return row[0] if row else None


def _snapshot_tail(con, raw_dir: Path, out: Path, select: str) -> tuple[str, list[Path]] | None:
    """(the newest day already built, the raw files that can hold it or later days), or None
    when the table must be built in full: no table yet, or built by a different query."""
    if not out.exists() or _built_sig(con, out) != _sig(select):
        return None
    newest = con.execute(f"SELECT max({SNAPSHOT_DATE})::VARCHAR FROM read_parquet('{sql_path(out)}', hive_partitioning = false)").fetchone()[0]
    if newest is None:
        return None
    first_dt = (date.fromisoformat(newest) - timedelta(days=SNAPSHOT_DT_MARGIN_DAYS)).isoformat()
    files = sorted(f for d in raw_dir.glob("dt=*") if d.name[3:] >= first_dt for f in d.glob("run=*.parquet"))
    return newest, files


def rebuild_canonical(tenant_id: str, source: str, stream: str, timezone_name: str, *, full: bool = False) -> dict[str, dict]:
    """Rebuild this stream's canonical tables from its raw (replayable; which raw rows count is
    the connector's normalise SQL, per the stream's mode). Returns per-table stats for the
    manifest, dated by each table's own date column.

    Snapshot streams (one copy of the catalogue a day: inventory, shipping rules, policies)
    re-parse only from their newest built day on and keep the older days as built, so the JSON
    work of a sync is the same on day 300 as on day 3. `full=True`, a missing table, or a
    changed query (new SQL, tenant timezone) rebuilds every day from raw."""
    connector = CONNECTORS[source]
    spec = next(s for s in connector.discover(Creds("", "")) if s.name == stream)
    raw_dir = raw_stream_dir(tenant_id, source, stream)
    if not any(raw_dir.glob("dt=*/run=*.parquet")):
        return {}
    con = _duck()
    stats: dict[str, dict] = {}

    def raw_view(files: list[Path] | None) -> None:
        # hive_partitioning off: the tenant=/source=/dt= directories are layout, not columns.
        # filename + file_row_number name each raw row, so normalise's `latest` can choose rows on
        # their keys and then read only the chosen payloads.
        src = (f"'{sql_path(raw_dir)}/dt=*/run=*.parquet'" if files is None
               else "[" + ", ".join(f"'{sql_path(f)}'" for f in files) + "]")
        con.execute(f"CREATE OR REPLACE VIEW raw_{stream} AS SELECT * FROM read_parquet({src}, "
                    f"hive_partitioning = false, filename = true, file_row_number = true)")

    try:
        raw_view(None)
        for table, select in connector.normalise(stream, tenant_id=tenant_id, timezone=timezone_name).items():
            if table.startswith("_"):                    # staging: parsed once, read by the tables after it
                con.execute(f"CREATE TEMP TABLE {table} AS {select}")
                continue
            out = canonical_path(tenant_id, table)
            out.parent.mkdir(parents=True, exist_ok=True)
            tmp = out.with_suffix(".parquet.tmp")
            body, order = split_final_order(select)
            meta = f"(FORMAT parquet, KV_METADATA {{normalise_sig: '{_sig(select)}'}})"
            tail = None
            if spec.mode == "snapshot" and not full and spec.date_columns.get(table) == SNAPSHOT_DATE:
                tail = _snapshot_tail(con, raw_dir, out, select)
            if tail is not None:
                newest, files = tail
                if files:
                    raw_view(files)
                    # The newest built day is re-read too: a later run that same day replaces it.
                    con.execute(f"""CREATE OR REPLACE TEMP TABLE _unsorted AS
                        SELECT * FROM read_parquet('{sql_path(out)}', hive_partitioning = false) WHERE {SNAPSHOT_DATE} < DATE '{newest}'
                        UNION ALL BY NAME
                        SELECT * FROM ({body}
                        ) WHERE {SNAPSHOT_DATE} >= DATE '{newest}'""")
                    raw_view(None)
                    sort = f" ORDER BY {order}" if order else ""
                    con.execute(f"COPY (SELECT * FROM _unsorted{sort}) TO '{sql_path(tmp)}' {meta}")
                    con.execute("DROP TABLE _unsorted")
                    os.replace(tmp, out)
                # no raw since the newest built day: the table is already current
            elif order:
                # Build the rows first, then sort them in a second step. Sorting while the JSON
                # is being read holds the read's buffers and the sort's together, which ran out of
                # the 512 MB cap on 90 days of inventory snapshots (13-Nov-2026); apart, each fits
                # and the table can spill to disk.
                con.execute(f"CREATE OR REPLACE TEMP TABLE _unsorted AS {body}")
                con.execute(f"COPY (SELECT * FROM _unsorted ORDER BY {order}) TO '{sql_path(tmp)}' {meta}")
                con.execute("DROP TABLE _unsorted")
                os.replace(tmp, out)
            else:
                con.execute(f"COPY ({select}) TO '{sql_path(tmp)}' {meta}")
                os.replace(tmp, out)
            # A later table of the same stream may read this one (orders sums order_lines).
            con.execute(f"CREATE OR REPLACE VIEW canonical_{table} AS SELECT * FROM read_parquet('{sql_path(out)}', hive_partitioning = false)")
            date_col = spec.date_columns.get(table)
            if date_col:
                rows, lo, hi = con.execute(
                    f'SELECT count(*), min("{date_col}")::VARCHAR, max("{date_col}")::VARCHAR FROM read_parquet(\'{sql_path(out)}\')'
                ).fetchone()
            else:
                rows, lo, hi = con.execute(f"SELECT count(*) FROM read_parquet('{sql_path(out)}')").fetchone()[0], None, None
            stats[table] = {"rows": rows, "minDate": lo, "maxDate": hi, "dateColumn": date_col}
    finally:
        con.close()
    return stats


def run_pull(tenant_id: str, source: str, stream: str, creds: Creds, cursor: str | None, *, now: datetime | None = None,
             live: bool = False) -> dict:
    check_tenant(tenant_id)
    connector = CONNECTORS.get(source)
    if connector is None:
        raise ValueError(f"unknown source {source!r}")
    lock = _tenant_locks[f"{tenant_id}/{source}/{stream}"]
    if not lock.acquire(blocking=False):
        raise RuntimeError("a sync for this source is already running")
    try:
        if live:
            return _run_live_pull(connector, tenant_id, source, stream, creds, cursor, now or datetime.now(timezone.utc))
        return _run_pull(connector, tenant_id, source, stream, creds, cursor, now or datetime.now(timezone.utc))
    finally:
        lock.release()


def _window(spec: StreamSpec, cursor: str | None, history_days: int | None, until: datetime) -> tuple[datetime | None, bool]:
    """(since, is_backfill). since=None reads everything the source holds."""
    if spec.mode not in ("incremental", "window"):
        return None, False
    if cursor:
        return _parse_ts(cursor) - timedelta(days=spec.overlap_days), False
    # Never claim coverage the source can't give: without read_all_orders Shopify
    # silently returns 60 days, so a longer window would show the rest as zero.
    limits = [d for d in (spec.backfill_days, history_days) if d]
    return (until - timedelta(days=min(limits)) if limits else None), True


def _windows_read(tenant_id: str, source: str, stream: str) -> dict[str, str]:
    """{partition (`_window`): the earliest day (cursor value) raw holds for it} for this tenant's
    window-mode stream. Every day a run reads lands a `_marker`, so the earliest day is the
    earliest day ever asked for, whether or not the source had rows that day."""
    raw_dir = raw_stream_dir(tenant_id, source, stream)
    if not any(raw_dir.glob("dt=*/run=*.parquet")):
        return {}
    con = _duck()
    try:
        rows = con.execute(f"""SELECT json_extract_string(payload, '$._window') w, min(_cursor_value)
                               FROM read_parquet('{sql_path(raw_dir)}/dt=*/run=*.parquet', hive_partitioning = false)
                               GROUP BY 1""").fetchall()
    finally:
        con.close()
    return {w: str(d) for w, d in rows if w and d}


def _run_pull(connector: Connector, tenant_id: str, source: str, stream: str, creds: Creds, cursor: str | None, now: datetime) -> dict:
    spec = _spec(connector, creds, stream)
    shop = connector.test(creds)
    tz = shop.timezone or "UTC"
    until = now
    run_id = now.strftime("%Y%m%dT%H%M%S") + "-" + secrets.token_hex(3)
    pulled_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    stream_key = f"{source}/{stream}"
    prev_stream = (manifest.read(tenant_id).get("streams") or {}).get(stream_key) or {}

    def _skipped(note_key: str, why: str, reason: str, extra: dict | None = None) -> dict:
        # Not an error: the store did not grant this stream. Say so; never show zeros.
        def _skip(m):
            m.setdefault("streams", {})[stream_key] = {
                **prev_stream, "mode": spec.mode, "status": "skipped", "lastAttemptAt": pulled_at,
                "notes": {note_key: why, **(extra or {})},
            }
        manifest.update(tenant_id, _skip)
        return {"runId": run_id, "source": source, "stream": stream, "since": None, "until": pulled_at,
                "recordsPulled": 0, "newCursor": cursor, "tables": {}, "skipped": reason}

    missing = [s for s in spec.scopes if s not in shop.scopes]
    if missing:
        # `access` is the plain-words reason "Needs attention" shows; `scopes` the bare names.
        words = getattr(connector, "SCOPE_NOTES", {})
        plain = " ".join(words.get(s) or f"Shopify has not granted the app the {s} permission." for s in missing)
        return _skipped("access", plain, f"missing scope(s): {', '.join(missing)}",
                        {"scopes": f"Not granted: {', '.join(missing)}"})

    # A payload change (spec.version) means old raw versions lack fields: re-backfill.
    if cursor and prev_stream.get("version", 1) != spec.version:
        cursor = None
    since, backfill = _window(spec, cursor, shop.history_days, until)

    if spec.mode in ("incremental", "window"):
        dt_of = None                     # incremental: the updated date; window: the record's day
    else:
        # full_refresh / snapshot: a record's "cursor" is when it was read; it lands
        # under the shop-local date it was read on (the snapshot date).
        local_day = now.astimezone(ZoneInfo(tz)).date().isoformat()
        dt_of = lambda _c: local_day  # noqa: E731

    notes: dict[str, str] = {}
    landed = 0
    max_cursor: str | None = None
    buf: list[tuple[str, str, dict]] = []
    part = 0
    try:
        # window mode: tell the connector which partitions raw already holds, so a partition
        # added since the first backfill reads its full depth (connectors/base.py `windows_read`)
        extra = {"windows_read": _windows_read(tenant_id, source, stream)} if spec.mode == "window" and cursor else {}
        for batch in connector.pull(creds, stream, since, until, **extra):
            notes.update(batch.notes)
            for (sid, cur), rec in zip(batch.keys, batch.records):
                if spec.mode in ("full_refresh", "snapshot"):
                    cur = pulled_at
                elif spec.mode == "incremental" and cur and (max_cursor is None or cur > max_cursor):
                    max_cursor = cur
                buf.append((sid, cur, rec))
            if spec.mode in ("incremental", "window") and len(buf) >= LAND_CHUNK:
                landed += land(tenant_id, source, stream, run_id, pulled_at, buf, part=part, dt_of=dt_of)
                part += 1
                buf = []
        # full_refresh / snapshot land once, at the end: a run that failed half way
        # never becomes "the latest run" with half the catalog.
        if buf:
            landed += land(tenant_id, source, stream, run_id, pulled_at, buf, part=part, dt_of=dt_of)
        stats = rebuild_canonical(tenant_id, source, stream, tz)
    except ConnectorStreamUnavailable as e:
        if landed:                       # refused part way: what landed stays; the stream is not fresh
            stats = rebuild_canonical(tenant_id, source, stream, tz)
        return _skipped("access", str(e), str(e))
    except Exception as e:
        # The class name says which kind of failure (ConnectorThrottled, ShopifyQLSyntaxError,
        # ConnectorCostError, ...); a ConnectorError's message is merchant-safe, so keep it too.
        detail = str(e)[:500] if isinstance(e, ConnectorError) else None

        def _stale(m):
            for table in spec.canonical:
                t = m.setdefault("tables", {}).setdefault(table, {})
                t.update({"status": "stale", "lastError": type(e).__name__, "lastAttemptAt": pulled_at})
            s = m.setdefault("streams", {}).setdefault(stream_key, {})
            s.update({"status": "stale", "lastError": type(e).__name__, "lastErrorMessage": detail,
                      "lastAttemptAt": pulled_at})
        manifest.update(tenant_id, _stale)
        raise

    if spec.mode == "incremental":
        # Nothing changed (or an empty store): everything up to `until` has been read.
        new_cursor = max(filter(None, [cursor, max_cursor]), default=None) or pulled_at
    else:
        new_cursor = pulled_at

    # per tenant: config > the store's return policy > the connector's default (settling.py)
    settle_days, settle_source = settling.settling_days(tenant_id, stream_key, spec.settling_days)

    def _write(m):
        m.setdefault("accounts", {})[source] = {
            "accountRef": shop.account_ref, "name": shop.account_name, "timezone": tz, "currency": shop.currency,
            "scopes": shop.scopes,
        }
        m.setdefault("streams", {})[stream_key] = {
            "mode": spec.mode, "version": spec.version, "status": "fresh", "lastError": None, "lastErrorMessage": None,
            "lastRunId": run_id, "lastPullAt": pulled_at, "lastAttemptAt": pulled_at,
            "settlingDays": settle_days, "settlingSource": settle_source, "overlapDays": spec.overlap_days if spec.mode in ("incremental", "window") else None,
            "everyHours": spec.every_hours,
            "lastWindow": {"since": since.strftime("%Y-%m-%dT%H:%M:%SZ") if since else None, "until": pulled_at},
            "notes": notes,
        }
        for table, s in stats.items():
            t = m.setdefault("tables", {}).setdefault(table, {})
            prev_cov = t.get("coverageStart")
            if spec.mode in ("full_refresh", "snapshot", "window"):
                # snapshots: history starts at the first one; window: whole days were read
                # from the table's first day (each partition has its own backfill depth)
                coverage = s.get("minDate")
            elif since is None:
                coverage = s.get("minDate")                 # full history: as far back as the data goes
            else:
                # First full local day the data covers (the window's first day is partial).
                coverage = (since.astimezone(ZoneInfo(tz)).date() + timedelta(days=1)).isoformat()
            if not backfill and prev_cov and coverage:
                coverage = min(prev_cov, coverage)
            t.update(s)
            t.update({
                "source": source, "stream": stream, "mode": spec.mode, "status": "fresh", "lastError": None,
                "lastRunId": run_id, "lastPullAt": pulled_at, "lastAttemptAt": pulled_at,
                "settlingDays": settle_days,
                "pullLookbackDays": spec.overlap_days if spec.mode in ("incremental", "window") else None,
                "coverageStart": coverage,
            })
    manifest.update(tenant_id, _write)
    # the data incident register (incident_detect.py): off unless DATA_INCIDENT_REGISTER is on
    incident_detect.after_sync(tenant_id, tables=list(stats), tz=tz, notes=notes, now=now)

    return {
        "runId": run_id, "source": source, "stream": stream,
        "since": since.strftime("%Y-%m-%dT%H:%M:%SZ") if since else None, "until": pulled_at,
        "recordsPulled": landed, "newCursor": new_cursor,
        "tables": stats, "notes": notes,
    }


def _run_live_pull(connector: Connector, tenant_id: str, source: str, stream: str, creds: Creds, cursor: str | None,
                   now: datetime) -> dict:
    """The hourly light pull (module docstring "Live pulls")."""
    if stream not in LIVE_STREAMS:
        raise ValueError(f"stream {stream!r} has no live pull")
    spec = _spec(connector, creds, stream)
    stream_key = f"{source}/{stream}"
    run_id = now.strftime("%Y%m%dT%H%M%S") + "-" + secrets.token_hex(3)
    pulled_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    prev_stream = (manifest.read(tenant_id).get("streams") or {}).get(stream_key) or {}

    def _skip(reason: str) -> dict:
        return {"runId": run_id, "source": source, "stream": stream, "since": None, "until": pulled_at,
                "recordsPulled": 0, "newCursor": cursor, "tables": {}, "skipped": reason, "live": True}

    # the regular pull owns the backfill and a payload-version re-backfill
    if not cursor or prev_stream.get("version", 1) != spec.version or not prev_stream.get("lastPullAt"):
        return _skip("not pulled in full yet")
    shop = connector.test(creds)
    tz = shop.timezone or "UTC"
    missing = [s for s in spec.scopes if s not in shop.scopes]
    if missing:
        return _skip(f"missing scope(s): {', '.join(missing)}")
    since = now - LIVE_LOOKBACK
    landed = 0
    buf: list[tuple[str, str, dict]] = []
    part = 0
    try:
        for batch in connector.pull(creds, stream, since, now):
            buf.extend(((sid, cur, rec) for (sid, cur), rec in zip(batch.keys, batch.records)))
            if len(buf) >= LAND_CHUNK:
                landed += land(tenant_id, source, stream, run_id, pulled_at, buf, part=part)
                part += 1
                buf = []
        if buf:
            landed += land(tenant_id, source, stream, run_id, pulled_at, buf, part=part)
        stats = rebuild_canonical(tenant_id, source, stream, tz)
    except Exception as e:
        detail = str(e)[:500] if isinstance(e, ConnectorError) else None

        def _failed(m):
            s = m.setdefault("streams", {}).setdefault(stream_key, {})
            s.update({"lastLiveAttemptAt": pulled_at, "lastLiveError": type(e).__name__,
                      "lastLiveErrorMessage": detail})
        manifest.update(tenant_id, _failed)
        raise

    def _write(m):
        s = m.setdefault("streams", {}).setdefault(stream_key, {})
        s.update({"lastLivePullAt": pulled_at, "lastLiveAttemptAt": pulled_at, "lastLiveRunId": run_id,
                  "lastLiveError": None, "lastLiveErrorMessage": None,
                  "lastLiveWindow": {"since": since.strftime("%Y-%m-%dT%H:%M:%SZ"), "until": pulled_at}})
        # the canonical files were rebuilt: their row counts and dates move; the pull times and
        # coverage stay the regular pull's
        for table, st in stats.items():
            m.setdefault("tables", {}).setdefault(table, {}).update(
                {k: st[k] for k in ("rows", "minDate", "maxDate", "dateColumn") if k in st})
    manifest.update(tenant_id, _write)
    return {
        "runId": run_id, "source": source, "stream": stream, "since": since.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "until": pulled_at, "recordsPulled": landed, "newCursor": cursor, "tables": stats, "notes": {}, "live": True,
    }
