"""The query engine for the data service: DuckDB, in-process. There is no
second one.

Why this exists (docs/design/data-architecture-2026-09.md §2.3, §5.3): the
service's compute model used to be "decode the whole Parquet table into RAM,
then reduce", so resident memory scaled with table size x number of distinct
frames. Measured on the 3.3M-row `fact_web_event`, the same board questions
cost +627 MB RSS through pandas and +6-10 MB through DuckDB reading the SAME
Parquet file, at 5-10x the speed. This module is the seam: one process-wide
in-memory DuckDB connection and one place that resolves a v3 table name to a
SQL relation.

The pandas engine was retired on 8-Sep-2026, the day after the gates came
back clean (222/222 registry-grid calls identical, 192 builder frames
identical, all 48 catalog bodies byte-identical, whole-catalog peak RSS
2,284 MB -> 977 MB) and the last executor fallback was closed. What replaced
the two-engine comparison as the correctness gate is the committed goldens —
`scripts/goldens.py`, `tests/test_goldens.py`.

`METRIC_ENGINE` is still READ, and ignored, with one warning at startup. Not
out of sentiment: the value is set in fly.data-dev.toml and can be set as a
Fly secret, and a process that refuses to boot on an env var it no longer
understands turns a stale config into an outage during exactly the window
someone would be trying to roll back. It goes at the next release.

Design rules this module keeps:

* **duckdb is REQUIRED.** It was an optional import while a pandas path
  existed to degrade onto. Nothing degrades now, so a missing wheel is a
  failure at the first query with a clear message, not a silent half-service.
* **One relation resolver.** Every SQL builder asks `relation()` (or
  `parquet_source()` for a table it knows is a file) and nothing else knows
  how a table name becomes SQL. Phase 1 turns single files into
  `dt=`-partitioned folders plus a manifest — that is a change to this one
  function (and to v3.table_path / v3.table_files), not to any metric.
* **A fallback is a defect now, not a decision.** `note_fallback` still
  records (key, reason) once per reason, and `engine.fallbacks()` is
  asserted EMPTY by the guard tests: with no pandas body to fall back to, an
  entry here means a builder reached a degraded path that should have been
  deleted.
"""

from __future__ import annotations

import contextlib
import logging
import os
import threading
import time
from typing import Any

import pandas as pd

import brand as _brand
import v3

log = logging.getLogger("engine")

ENGINE_NAME = "duckdb"

_lock = threading.Lock()
_con = None
_con_failed = False
_fallbacks: "dict[tuple[str, str], int]" = {}
_fallback_lock = threading.Lock()


# ── Per-request query timeout (16-Sep-2026) ──────────────────────────────────
# DuckDB has no statement-level timeout to SET. What it has is
# `DuckDBPyConnection.interrupt()` — cancel whatever THAT connection object is
# currently running — and `run_sql` already opens a fresh `con.cursor()` per
# call (its own docstring: a DuckDB connection is not safe for concurrent
# execute(), so every call gets its own cursor). A cursor is a separate
# connection handle sharing the same database, so interrupting one can only
# ever cancel the query IT started — never a concurrent request's, verified
# with two threads racing a slow and a fast query on the same `con`. That is
# what makes a timer-driven interrupt safe to wire in here rather than
# something that has to reach into main.py's request handling.
_deadline = threading.local()


class QueryTimeout(RuntimeError):
    """A `run_sql` call was interrupted after exceeding its `time_budget`.

    Raised instead of leaving DuckDB's own `InterruptException` to reach the
    caller: that type is duckdb-internal and reads as a crash, not as "this
    query ran too long" — callers that want the friendly message (main.py's
    rawSpec dispatch) catch THIS.
    """


@contextlib.contextmanager
def time_budget(seconds: "float | None"):
    """Bound every `run_sql` call made in this call stack, ON THE CURRENT
    THREAD ONLY, to one shared wall-clock deadline — `seconds` from now.

    Thread-local rather than a parameter threaded through every SQL builder:
    a rawSpec compilation is several SEQUENTIAL DuckDB statements over one
    request (a join match-rate probe, the null-key stats probe, the grouped
    query itself) and a runaway one can be any of them, not only the last —
    a timeout on just the final SELECT would not catch a slow join probe.
    FastAPI runs each sync request handler on one worker thread from its
    threadpool for that handler's whole lifetime, so this cannot leak a
    deadline into a different request's queries, and nesting restores the
    outer deadline (or none) on exit rather than clearing it outright.

    A falsy `seconds` (0/None) is a no-op context — every `run_sql` call
    inside runs exactly as it did before this existed.
    """
    if not seconds:
        yield
        return
    prev = getattr(_deadline, "value", None)
    _deadline.value = time.monotonic() + seconds
    try:
        yield
    finally:
        _deadline.value = prev


# ── The flag that no longer decides anything ─────────────────────────────────
def warn_if_engine_pinned() -> None:
    """Say once, at startup, that METRIC_ENGINE is being ignored.

    Called from main.py's startup hook. Accepting-and-ignoring for one
    release is the deliberate choice over rejecting: the variable is set in
    fly.data-dev.toml today and may be a Fly secret on prod, and refusing to
    boot on it would turn a stale config into an outage in the window someone
    would be using to roll back. The warning is what gets it removed.
    """
    pinned = (os.getenv("METRIC_ENGINE") or "").strip().lower()
    if pinned and pinned != ENGINE_NAME:
        log.warning(
            "METRIC_ENGINE=%s is ignored — the pandas engine was retired on 8-Sep-2026 and this "
            "service runs on DuckDB only. Remove the variable from the Fly config/secrets; it "
            "stops being accepted at the next release.", pinned)


def duckdb_module():
    """The duckdb module, or None.

    Still lazy, no longer optional: while a pandas path existed this could
    return None and the service degraded onto it. Nothing degrades now, so a
    None here becomes a clear error at `connection()`, not a quiet second
    behaviour.
    """
    try:
        import duckdb  # noqa: PLC0415 — deliberate lazy import
        return duckdb
    except Exception:  # pragma: no cover - only on a deployment without the wheel
        return None


# ── The connection ───────────────────────────────────────────────────────────
def connection():
    """The process-wide in-memory DuckDB connection, or None.

    In-memory: nothing is persisted, the Parquet files on disk are the only
    state. `threads` and `memory_limit` are bounded because this process also
    holds the pandas frames and runs on a shared-cpu Fly machine — an
    unbounded DuckDB would happily spill the machine's whole RAM into a hash
    join and re-create the OOM this work exists to remove.
    """
    global _con, _con_failed
    if _con is not None or _con_failed:
        return _con
    with _lock:
        if _con is not None or _con_failed:
            return _con
        duckdb = duckdb_module()
        if duckdb is None:
            _con_failed = True
            return None
        try:
            con = duckdb.connect()
            threads = os.getenv("DUCKDB_THREADS")
            if threads:
                con.execute(f"SET threads={int(threads)}")
            con.execute("SET memory_limit=?", [os.getenv("DUCKDB_MEMORY_LIMIT", "1GB")])
            # Keep decoded Parquet metadata (footers, row-group stats) between
            # queries — the repeated-scan case this service is made of. Wrapped
            # because the pragma has been renamed across DuckDB majors and a
            # missing knob must never take the engine down.
            try:
                con.execute("PRAGMA enable_object_cache")
            except Exception:
                pass
            _con = con
        except Exception as e:  # pragma: no cover
            _con_failed = True
            log.error("DuckDB connection failed: %s — this service has no other engine", e)
        return _con


def run_sql(sql: str, params: "list | tuple | None" = None) -> pd.DataFrame:
    """Run one statement and return its result as a DataFrame.

    Values ALWAYS travel as `?` bindings — a filter value reaching the SQL
    text is how a metric spec becomes an injection.

    Inside a `time_budget(...)` context (main.py's rawSpec dispatch — see
    that function), this call is bounded to whatever is LEFT of the shared
    deadline: a background `threading.Timer` calls THIS call's own cursor's
    `interrupt()` if the remaining time elapses first, and `QueryTimeout` is
    raised in its place. Outside any `time_budget`, nothing here changes —
    the deadline lookup is a no-op thread-local read. (16-Sep-2026)
    """
    con = connection()
    if con is None:
        raise RuntimeError("DuckDB is not available")
    # A DuckDB connection is not thread-safe for concurrent execute(); FastAPI
    # runs sync handlers in a threadpool, so serialise on a cursor per call.
    cur = con.cursor()
    deadline = getattr(_deadline, "value", None)
    timer = None
    timed_out = False
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            cur.close()
            raise QueryTimeout("query budget was already exhausted before this statement could start")

        def _cancel() -> None:
            nonlocal timed_out
            timed_out = True
            try:
                cur.interrupt()
            except Exception:
                pass

        timer = threading.Timer(remaining, _cancel)
        timer.daemon = True
        timer.start()
    try:
        return cur.execute(sql, list(params or [])).df()
    except Exception as e:
        if timed_out:
            raise QueryTimeout("query interrupted after exceeding its time budget") from e
        raise
    finally:
        if timer is not None:
            timer.cancel()
        cur.close()


# ── Parquet source resolution — the ONE place a table becomes SQL ────────────
def parquet_source(table: str) -> "str | None":
    """The `read_parquet(...)` argument for a v3 table, already quoted for
    SQL — `'path'` for a single-file table, `['p1', 'p2', …]` for a
    partitioned one (v3.table_files; `sales_line/` since 9-Sep-2026) — or
    None when the table is not Parquet on disk (a v3.py derived table, or an
    unknown name).

    Windows paths go in as forward slashes — DuckDB accepts them on every
    platform and a backslash inside a single-quoted SQL string is a portability
    trap.

    Phase 1 (bucket layout, one folder per table, `manifest.json`) only
    changes what v3.table_files returns; every SQL builder asks this function
    alone, so the layout change lands in v3.py and nowhere else.
    """
    files = [p for p in v3.table_files(table) if p.suffix == ".parquet"]
    if not files:
        return None
    quoted = ["'" + p.as_posix().replace("'", "''") + "'" for p in files]
    return quoted[0] if len(quoted) == 1 else "[" + ", ".join(quoted) + "]"


def parquet_from(table: str) -> "str | None":
    """`read_parquet('...')` — the FROM clause for a Parquet-backed table."""
    src = parquet_source(table)
    return None if src is None else f"read_parquet({src})"


def quote_ident(name: str) -> str:
    return '"' + str(name).replace('"', '""') + '"'


# ── The scalar a metric returns ──────────────────────────────────────────────
def scalar_value(v):
    """A metric's aggregate result → a JSON-safe value, identically on BOTH
    call sites (`main._metric_num` and `metric_sql._num` both delegate here).

    * numpy/pandas number → plain float
    * NaN / NaT / None → None — a missing number must never read as 0
    * date or timestamp → its ISO string
    * anything else non-numeric (a text MAX) → its string form, not a 500

    The date case is why this lives in the seam rather than twice. `MAX` over a
    date column is a perfectly reasonable spec — "when was the most recently
    launched SKU?" is `{"aggregation": "MAX", "column": "launch_date"}` — and
    `float()` on the `datetime.date` / `pd.Timestamp` it returns raised
    TypeError, so the whole call 500'd on a plan that was never wrong (9-Sep).
    A 500 is also the one failure the executor's bounded retry cannot learn
    from: it is classified as infra, not plan (metric-tool.ts).

    A date comes back in the SAME form the rest of the service already uses
    for a day — the sliced ISO "YYYY-MM-DD" that `v3._V3Cache` normalises date
    columns to on load, `_metric_latest_day` returns and `metric_sql._day_expr`
    compiles to — so a date reads the same whichever column, engine or path
    produced it. A value carrying a real time-of-day keeps its full isoformat
    rather than silently losing it. Strings pass straight through: those
    normalised date columns are ALREADY sliced ISO strings, so a MAX over one
    arrives here as text and used to blow up on `float("2026-09-07")` too.
    """
    from datetime import date as _Date, datetime as _DateTime

    if v is None:
        return None
    if isinstance(v, str):
        return v
    if isinstance(v, _DateTime):        # datetime, pd.Timestamp, pd.NaT
        if pd.isna(v):
            return None
        midnight = (v.hour, v.minute, v.second, v.microsecond) == (0, 0, 0, 0)
        return v.date().isoformat() if midnight else v.isoformat()
    if isinstance(v, _Date):            # plain datetime.date
        return v.isoformat()
    if pd.isna(v):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        pass
    try:                                # numpy.datetime64 and friends
        return scalar_value(pd.Timestamp(v))
    except Exception:
        return str(v)


# ── Relations: EVERY v3 table becomes SQL, not just the file-backed ones ─────
# `parquet_source` covers every file in data/v3. What is left is v3.py's own
# derived tables — the four registered frames and `campaign_send` — which used
# to be the "table is not a single Parquet file" fallback, 190 of the 253
# executor fallbacks the 8-Sep grid recorded and the single reason the pandas
# path could not be deleted.
#
# A derived table becomes a REGISTERED view over the pandas frame v3 already
# builds, rather than a SQL re-definition, for one reason: the pandas frame IS
# the contract. Registering hands DuckDB exactly the frame pandas had, so the
# compiler's parity argument is unchanged for these tables.
#
# Until 8-Sep-2026 the thirteen CSV dimensions (dim_sku, dim_store, targets,
# business_targets…) came through here for the same reason, and the reason was
# sharper: `pd.read_csv` decides that a store_id column of "s1".."s11" is a
# string and that `is_current` is bool, `read_csv_auto` makes its own
# independently reasonable choices, and every one that differed would have been
# a changed answer with no test naming it. `scripts/csv_to_parquet.py` settled
# that by writing those exact frames out as Parquet — same values, same column
# order, same dtypes, and it refused to finish until DuckDB DESCRIBEd the new
# `read_parquet(...)` relation identically to the materialised frame, table by
# table. All thirteen passed, so they are read directly now and nothing is
# copied for them.
#
# The cost this does NOT pay: none of the remaining registered frames is a fact
# table. Every one is bounded by PANDAS_ROW_LIMIT below, so "register the frame"
# can never become "decode 3.3M rows to run one GROUP BY".
PANDAS_ROW_LIMIT = v3.PANDAS_ROW_LIMIT

_registered: "dict[str, tuple[Any, str]]" = _brand.scoped(dict)  # per brand
_register_lock = threading.RLock()

# One exception for one rule, raised from wherever the rule is reached:
# `v3._V3Cache.get` when a caller asks for the frame, `registered_view` below
# when a caller asks DuckDB to hold a copy of it.
TooLargeForPandas = v3.TableTooLargeForPandas


def brand_object_prefix(brand_id: str) -> str:
    """`v3__b<hex of the brand id>__` — the prefix of every DuckDB object of a
    brand. Hex keeps it ONE-TO-ONE: a sanitised id would map `t_a-b` and
    `t_a_b` (or ids containing `__`) onto the same name."""
    return "v3__b" + brand_id.encode("utf-8").hex() + "__"


def _view_name(table: str) -> str:
    """The DuckDB catalog name of a table's view/copy. The ONE in-memory DuckDB
    connection is shared by every brand (multi-brand), so a brand's objects
    carry its id, hex-encoded (brand_object_prefix) — two brands' `dim_sku`
    can never be the same catalog object. The demo keeps the legacy `v3_<table>`."""
    clean = "".join(c if (c.isalnum() or c == "_") else "_" for c in str(table))
    bid = _brand.current_id()
    if bid == _brand.DEMO_BRAND_ID:
        return "v3_" + clean
    return brand_object_prefix(bid) + clean


def registered_view(table: str) -> str:
    """The name of a DuckDB view over `table`'s pandas frame, registering (or
    re-registering, when the source changed) it first.

    Keyed on `v3.frame_signature` — a file's (size, mtime_ns) for a CSV, the
    derived memo key for a derived table — so a republished file is picked up
    on the next call and an unchanged one is registered once per process.
    """
    sig = v3.frame_signature(table)
    with _register_lock:
        hit = _registered.get(table)
        if hit is not None and hit[0] == sig:
            return hit[1]
        frame = v3.get_table(table)
        rows = len(frame)
        if rows >= PANDAS_ROW_LIMIT:
            raise TooLargeForPandas(
                f"v3 table {table!r} has {rows:,} rows, at or over the {PANDAS_ROW_LIMIT:,}-row limit "
                "for a pandas-backed relation — it must be read from its Parquet file"
            )
        con = connection()
        if con is None:
            raise RuntimeError("DuckDB is not available")
        name = _view_name(table)
        # MATERIALISE, don't `register` and leave it: `con.register` attaches
        # the frame to that connection's replacement scans only, and
        # `run_sql` runs every statement on a fresh `con.cursor()` (which it
        # must — a DuckDB connection is not safe for concurrent execute, and
        # FastAPI serves sync handlers from a threadpool). A cursor does not
        # inherit the parent's registrations, so a registered-only view is
        # invisible to every actual query. A CREATE TABLE lands in the shared
        # in-memory catalog, where every cursor can see it — and it is bounded
        # by PANDAS_ROW_LIMIT above, so the copy is a dimension, never a fact.
        tmp = name + "__src"
        con.register(tmp, frame)
        try:
            con.execute(f"CREATE OR REPLACE TABLE {quote_ident(name)} AS SELECT * FROM {quote_ident(tmp)}")
        finally:
            try:
                con.unregister(tmp)
            except Exception:
                pass
        _registered[table] = (sig, quote_ident(name))
        return quote_ident(name)


_sql_views: "dict[str, tuple[Any, str]]" = _brand.scoped(dict)  # per brand


def _drop_brand_objects(brand_id: "str | None") -> None:
    """A brand's state was dropped (brand.reset_cache: refresh or LRU eviction):
    drop its DuckDB copies and views too, so an evicted brand frees its memory."""
    con = _con
    if con is None or brand_id is None or brand_id == _brand.DEMO_BRAND_ID:
        return
    prefix = brand_object_prefix(brand_id)
    with _register_lock:
        try:
            rows = con.execute(
                "SELECT table_name, table_type FROM information_schema.tables WHERE starts_with(table_name, ?)",
                [prefix]).fetchall()
            for name, kind in rows:
                con.execute(f"DROP {'VIEW' if kind == 'VIEW' else 'TABLE'} IF EXISTS {quote_ident(name)}")
        except Exception as e:  # pragma: no cover — never fail a reset over a cleanup
            log.warning("engine: could not drop %s's objects: %s", brand_id, e)


_brand.on_reset(_drop_brand_objects)


def sql_view(table: str) -> "str | None":
    """The name of a DuckDB VIEW for a v3 table whose definition is SQL
    (v3.SQL_VIEWS), created on first use and recreated when its sources move.

    A view is not a materialisation: `campaign_send` never becomes 320,000
    rows anywhere, and a filtered aggregate over it is a scan of two Parquet
    files with the predicate pushed down.
    """
    entry = v3.SQL_VIEWS.get(table)
    if entry is None:
        return None
    sig = v3.frame_signature(table)
    with _register_lock:
        hit = _sql_views.get(table)
        if hit is not None and hit[0] == sig:
            return hit[1]
        con = connection()
        if con is None:
            raise RuntimeError("DuckDB is not available")
        name = quote_ident(_view_name(table))
        con.execute(f"CREATE OR REPLACE VIEW {name} AS {entry[0]()}")
        _sql_views[table] = (sig, name)
        return name


def relation(table: str) -> str:
    """The SQL relation for ANY v3 table — a `read_parquet(...)` for a file
    (which, since 8-Sep-2026, is every table in data/v3), a VIEW for a
    SQL-defined derived table, a materialised copy of the pandas frame for a
    small derived one. Raises for a table that is none of those (an unknown
    name) or one too large to hold in pandas."""
    if _is_upload(table):
        # A session upload (uploads.py, T11): a real table in the shared
        # catalog, readable only by the owner bound to this thread — raises
        # uploads.UploadError otherwise. Checked first so an `upload_` name
        # can never fall through to the v3 lookups below.
        import uploads  # noqa: PLC0415 — uploads imports engine

        return uploads.relation(table)
    src = parquet_from(table)
    if src is not None:
        return src
    view = sql_view(table)
    if view is not None:
        return view
    if not v3.has_table(table):
        raise RuntimeError(f"unknown v3 table {table!r}")
    return registered_view(table)


def relation_or_none(table: str) -> "str | None":
    """`relation`, or None when the table cannot be made into one."""
    try:
        return relation(table)
    except Exception as e:
        log.warning("engine: no SQL relation for %s (%s)", table, e)
        return None


def is_registered(table: str) -> bool:
    """True when `table` is served to SQL as a registered pandas frame rather
    than read from a Parquet file — the schema/dtype probes read the frame
    directly for these instead of a Parquet footer."""
    return (not _is_upload(table) and parquet_source(table) is None and v3.has_table(table)
            and table not in v3.SQL_VIEWS)


# ── Session uploads (uploads.py, T11 27-Sep-2026) ────────────────────────────
# An upload is a DuckDB table created from a pandas frame the api-server
# posted, living only in this process's catalog. engine.py knows three
# things about one: how to create and drop it under the same lock the
# registered views use (a DuckDB connection object is not safe for concurrent
# execute), that its staleness key is uploads' registration instant rather
# than a file signature, and that every other question (owner, expiry) is
# uploads.py's to answer.
def _is_upload(table) -> bool:
    return isinstance(table, str) and table.startswith("upload_")


def signature(table: str):
    """The staleness key the schema/null/dtype caches are keyed on — an
    upload's registration instant, any other table's v3.frame_signature."""
    if _is_upload(table):
        import uploads  # noqa: PLC0415

        return uploads.signature(table)
    return v3.frame_signature(table)


def create_table_from_frame(name: str, frame: pd.DataFrame, select: str = "*") -> None:
    """`CREATE OR REPLACE TABLE <name> AS SELECT <select> FROM <frame>` in the
    shared catalog — the same register / CREATE / unregister dance
    registered_view does, for the same reason (a cursor never sees a
    registration, every cursor sees a table)."""
    con = connection()
    if con is None:
        raise RuntimeError("DuckDB is not available")
    tmp = name + "__src"
    with _register_lock:
        con.register(tmp, frame)
        try:
            con.execute(f"CREATE OR REPLACE TABLE {quote_ident(name)} AS SELECT {select} FROM {quote_ident(tmp)}")
        finally:
            try:
                con.unregister(tmp)
            except Exception:
                pass


def drop_table(name: str) -> None:
    con = connection()
    if con is None:
        return
    with _register_lock:
        con.execute(f"DROP TABLE IF EXISTS {quote_ident(name)}")


def forget_table(table: str) -> None:
    """Evict every per-table cache entry — after an upload is created, replaced
    or dropped, so no schema of a previous table under that name survives."""
    for cache in (_schema_cache, _nullable_cache, _pandas_dtype_cache):
        cache.pop(table, None)


# ── Schema without loading the table ─────────────────────────────────────────
# Column names and types come from the Parquet footer, not from a decoded
# frame — asking pandas for `df.columns` would defeat the entire point.
_schema_cache: "dict[str, tuple[Any, dict[str, str]]]" = _brand.scoped(dict)  # per brand
_nullable_cache: "dict[str, tuple[Any, dict[str, bool]]]" = _brand.scoped(dict)  # per brand


def table_schema(table: str) -> "dict[str, str] | None":
    """{column: DuckDB type} for a v3 table, or None when it has no relation.

    A Parquet table's types come from the file's footer, a registered table's
    from the frame DuckDB was handed — either way no fact table is decoded to
    answer "does this column exist".
    """
    src = relation_or_none(table)
    if src is None:
        return None
    sig = signature(table)
    hit = _schema_cache.get(table)
    if hit is not None and hit[0] == sig:
        return hit[1]
    try:
        desc = run_sql(f"DESCRIBE SELECT * FROM {src}")
    except QueryTimeout:
        # A degrade-to-None here would surface as "no SQL relation for
        # table" — true of nothing, and it buries the actual cause. Let the
        # rawSpec dispatch's own except (main.py's _run_simple) turn this
        # into the "query took longer than Ns" message instead.
        raise
    except Exception as e:
        log.warning("DuckDB DESCRIBE failed for %s: %s", table, e)
        return None
    schema = dict(zip(desc["column_name"], desc["column_type"]))
    _schema_cache[table] = (sig, schema)
    return schema


_pandas_dtype_cache: "dict[str, tuple[Any, dict[str, str]]]" = _brand.scoped(dict)  # per brand


def pandas_dtypes(table: str) -> "dict[str, str]":
    """{column: the numpy/pandas dtype `pd.read_parquet` would produce}, read
    from the Parquet file's own pandas metadata — footer only, no data.

    This decides whether an integer dimension's keys come back as `1` or
    `1.0`. A BIGINT column with nulls is `float64` in pandas UNLESS the file's
    pandas metadata declares the nullable `Int64` (which is what
    `scripts/gen_*.py` writes for fact_web_event's payment_attempt_number,
    suggestions_shown and suggestion_clicked) — in which case the keys stay
    Python ints and a DOUBLE cast would be the thing that broke parity, not
    the thing that kept it. Measured, not assumed: the first parity run
    flagged exactly those three columns.
    """
    sig = signature(table)
    hit = _pandas_dtype_cache.get(table)
    if hit is not None and hit[0] == sig:
        return hit[1]
    files = v3.table_files(table)
    path = files[0] if files else None  # partitions share one schema: the first part speaks for all
    if path is None or path.suffix != ".parquet":
        # A registered table IS a pandas frame — its dtypes are not a claim
        # about what pandas would do, they are what pandas did.
        if not is_registered(table):
            return {}
        try:
            dtypes = {c: str(d) for c, d in v3.get_table(table).dtypes.items()}
        except Exception as e:
            log.warning("engine: could not read dtypes for %s: %s", table, e)
            return {}
        _pandas_dtype_cache[table] = (sig, dtypes)
        return dtypes
    out: dict[str, str] = {}
    try:
        import pyarrow.parquet as pq  # noqa: PLC0415

        meta = pq.read_schema(str(path)).pandas_metadata or {}
        for col in meta.get("columns") or []:
            name = col.get("name")
            if name:
                out[name] = str(col.get("numpy_type") or col.get("pandas_type") or "")
    except Exception as e:
        log.warning("engine: could not read pandas metadata for %s: %s", table, e)
        return {}
    _pandas_dtype_cache[table] = (sig, out)
    return out


def has_nulls(table: str, columns: "list[str]") -> "dict[str, bool]":
    """Which of `columns` contain at least one NULL anywhere in the table.

    Needed for exact parity, not as an optimisation: pandas decides an integer
    column's dtype at read time for the WHOLE table, so a BIGINT column with
    one null anywhere comes back float64 and its group keys serialise as 5.0,
    while DuckDB's stay 5. Cached per table signature; one column scan.
    """
    if not columns:
        return {}
    sig = signature(table)
    hit = _nullable_cache.get(table)
    known = hit[1] if hit is not None and hit[0] == sig else {}
    missing = [c for c in columns if c not in known]
    if missing:
        src = relation_or_none(table)
        if src is None:
            return {c: False for c in columns}
        sel = ", ".join(f"count(*) - count({quote_ident(c)}) AS {quote_ident(c)}" for c in missing)
        try:
            row = run_sql(f"SELECT {sel} FROM {src}").iloc[0]
            known = {**known, **{c: bool(row[c] > 0) for c in missing}}
            _nullable_cache[table] = (sig, known)
        except QueryTimeout:
            raise  # see table_schema's identical guard just above
        except Exception as e:
            log.warning("DuckDB null probe failed for %s: %s", table, e)
            return {c: False for c in columns}
    return {c: known.get(c, False) for c in columns}


# ── Fallback bookkeeping ─────────────────────────────────────────────────────
def note_fallback(key: str, reason: str) -> None:
    """Record that `key` reached a degraded path because of `reason`.

    This used to mean "ran on pandas instead", and was a legitimate, recorded
    decision. There is no pandas path any more, so an entry here is a defect:
    the guard tests assert `fallbacks()` is empty over a full catalog pass and
    the metric grid. Logged once per (key, reason) so a hot loop cannot spam.
    """
    with _fallback_lock:
        seen = (key, reason) in _fallbacks
        _fallbacks[(key, reason)] = _fallbacks.get((key, reason), 0) + 1
    if not seen:
        log.info("metric engine: %s falls back to pandas — %s", key, reason)


def fallbacks() -> "list[dict]":
    with _fallback_lock:
        return [{"key": k, "reason": r, "calls": n} for (k, r), n in sorted(_fallbacks.items())]


def reset_fallbacks() -> None:
    with _fallback_lock:
        _fallbacks.clear()


def status() -> dict:
    """What /health-style callers and the parity harness want to know."""
    duck = duckdb_module()
    return {
        "engine": ENGINE_NAME,
        "duckdbAvailable": duck is not None,
        "duckdbVersion": getattr(duck, "__version__", None),
        "connected": connection() is not None,
        "memoryLimit": os.getenv("DUCKDB_MEMORY_LIMIT", "1GB"),
        "threads": os.getenv("DUCKDB_THREADS"),
        "pandasRowLimit": PANDAS_ROW_LIMIT,
        "registeredTables": sorted(_registered),
        "sqlViews": sorted(_sql_views),
        # Empty is the contract: nothing has a pandas body to fall back to.
        "fallbacks": fallbacks(),
        "ignoredMetricEngine": (os.getenv("METRIC_ENGINE") or None),
    }
