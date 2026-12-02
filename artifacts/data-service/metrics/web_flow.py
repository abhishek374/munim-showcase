"""
v4 Web Flow metric functions — the two genuinely algorithmic metrics from the
2026-08-31 Web Flow build that don't reduce to one aggregation:

  funnel_revenue_exposure  — cart-to-purchase rate gap vs trailing baseline,
                              by device_type/utm_source, turned into estimated
                              lost orders × network AOV. Mirrors the doc's
                              mart_funnel_leakage_hourly — computed on demand
                              from fact_web_event/fact_order_line, same
                              discipline as inventory.py's working-capital
                              ratios (re-run per slice, never divide summed
                              ratios).

  product_journey_role     — per-SKU role in a session's journey: entry
                              (first product viewed), cart_initiator (first
                              SKU added), direct_purchase, or substitute
                              (viewed/added in a session that purchased a
                              DIFFERENT sku). Journey ASSOCIATION only — never
                              claimed as causal influence, per the doc's own
                              caveat on "SKU appears in 18% of converting
                              sessions" vs "SKU caused 18% of conversions".
"""
from __future__ import annotations

import functools
import logging
import os
import sys
import threading
import time

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

import brand as _brand
import engine
import sql_reduce
import v3

from date_window import resolve_window
from metrics.errors import MetricUnsupported, guard_dims, guard_filters


# ── Shared-frame cache ──────────────────────────────────────────────────────
# A single board tile (Mobile Experience, Search, Payments...) is built from
# several THIN registry wrappers that each call the SAME underlying frame
# builder below (e.g. Mobile Experience's 4 columns each call
# _mobile_daily_series(filters) independently; Search's ~7 columns each call
# _search_funnel_frame(filters, date_range)) — every one of those calls
# re-scans/re-joins fact_web_event (3.5M+ rows) from scratch, which is why
# those two endpoints take 50-100s cold (see .agents/memory or the 2026-09-03
# performance investigation). Memoizing at THIS layer — the shared frame
# builders, not the public registry functions — collapses N identical calls
# within one request (or a burst of requests) into 1, for every caller
# (registry dispatch AND a v3 route calling the helper directly) without
# changing any function's public behaviour or touching the raw-table cache in
# v3.py.
#
# Dependency-keyed, not blind-TTL (4-Sep): every @_cached_frame builder below
# now declares sources=(<raw table names>,) — the v3 tables it (directly, or
# through a helper it calls) reads via v3.get_table(). Those table names fold
# into the cache key as tuple(id(v3.get_table(t)) for t in sources), the same
# idiom v3.py's _derived_get() already uses for sku_weekly_sales. v3.py's own
# raw-table cache (_V3Cache.get()) already reloads a table THE INSTANT its
# file's (size, mtime_ns) changes — no polling delay — so the moment a
# generator regenerates one of these sources, get_table(t) returns a frame
# with a NEW object id, the cache key changes, and the very next call
# recomputes. A dataVersion where nothing changed keeps returning the same
# id()s forever, so the cache never recomputes for no reason either — this
# is why a TTL guess was the wrong tool: it cannot distinguish "nothing
# changed" from "something changed" because it never actually looks.
# _FRAME_CACHE_TTL_SECONDS is kept only as a generous safety-net ceiling
# (originally 120s, raised 4-Sep past several materialization-burst false
# invalidations before the dependency key existed) — it now only protects
# against a builder whose `sources` was mis-declared or genuinely can't be
# pinned down (see e.g. any function below with no `sources=` at all), never
# the primary invalidation path for a correctly-declared one.
# Time-based expiry applies ONLY to an entry that is not keyed to its source
# file (no file_sources=): a bare or sources=-only builder. An entry with
# file_sources= is invalidated the moment the file's (size, mtime_ns) changes
# (see _frame_cache_sweep) and never by the clock - before 8-Sep the 30-minute
# timer also expired those, so the first request after a quiet half hour
# rebuilt every heavy frame (5-20s) for data that had not changed.
_FRAME_CACHE_TTL_SECONDS = 1800.0
# Resident-memory ceiling for the cache (7-Sep-2026 memory round). Entries are
# byte-counted on insert (see _frame_nbytes); when the total exceeds the
# budget the least-recently-USED entries go first. The budget must comfortably
# exceed one data version's warm set — ~1.2GB as counted after a full Web Flow
# board pass (29 entries; the count still charges shared arrow buffers and
# category indexes once per frame, so even that overstates real residency;
# see scripts/mem_probe.py and the attribution table in
# docs/features/metric-frame-caching.md) — or a materialization burst
# thrashes (measured at 1024MB: the base frame and the journeys frames were
# evicted and rebuilt INSIDE one board pass, /journeys 0.15s → 11s). It exists
# to bound Ask-driven variety (every distinct filters/date_range argument is
# its own entry), not to squeeze the board's own frames.
#
# The default was per-ENGINE for one day (8-Sep) — 3072 MB on pandas, 1024 on
# DuckDB — because the warm set was. With the pandas engine retired there is
# one warm set and one number. Measured over the nine board routes plus every
# shape a user reaches by clicking them (the journeys windows/segments/
# breakdowns and the product-opportunities windows):
#
#                     board pass     + clicks
#     pandas            988 MB        1293 MB     (retired)
#     duckdb            274 MB         575 MB
#
# 1024 MB is 1.8x the click set, and it is the very number that thrashed
# under pandas — worth saying why it does not now. What made 1024 too small
# was the single 347 MB `_web_event_base`, plus the 198 MB enriched funnel
# and the 108 MB item frame sitting on top of it; no route builds any of the
# three, and none of them exists any more. What is left is the journeys
# pipeline's own reduced frames (~450 MB across the three windows), which fit
# with 449 MB to spare for Ask-driven variety. An explicit
# WEB_FLOW_FRAME_CACHE_MB still wins.
FRAME_CACHE_DEFAULT_MB = 1024.0


def _frame_cache_budget_bytes() -> int:
    """The ceiling, resolved per call so a test's monkeypatch of the env is
    read at sweep time, not at import."""
    override = os.getenv("WEB_FLOW_FRAME_CACHE_MB")
    return int((float(override) if override else FRAME_CACHE_DEFAULT_MB) * 1024 * 1024)
_frame_cache: "dict[tuple, _FrameCacheEntry]" = _brand.scoped(dict)  # per brand
_frame_cache_lock = threading.Lock()
# key -> Event for a build in progress: a second caller asking for the SAME key
# while the first is still computing waits for that result instead of running
# its own duplicate build (a 4-way concurrent /rca burst after a data change
# used to run _net_sales_identity_calc 4x in parallel, 4x the peak memory).
_frame_inflight: "dict[tuple, threading.Event]" = _brand.scoped(dict)  # per brand
_log = logging.getLogger("web_flow.frame_cache")


def _parquet(table: str) -> str:
    """The `read_parquet(...)` argument for a fact this module reads, or a
    clear failure.

    Was `engine.parquet_source(table)` guarded by `if src is None: return None`
    — a None meaning "run the pandas body". The bodies are gone, so a missing
    file is a 500 that names the table rather than a second, quieter answer.
    """
    src = engine.parquet_source(table)
    if src is None:
        raise RuntimeError(f"web_flow: no Parquet file for {table!r}")
    return src


def _sql(what: str, query: str, params=None):
    """Run one statement, or fail loudly naming the builder.

    This replaced `_sql_fallback`, which existed to RECORD that a builder had
    quietly run pandas instead — invisible to every gate that compared the two
    engines' answers, because it made both engines run the same pandas code
    and the numbers agreed perfectly. (That is exactly how the first cut of
    `_quantile_metric_sql`, a bare `?` where DuckDB wanted `CAST(? AS DOUBLE)`,
    went through a clean 546-call registry run without executing a single
    statement.) With the pandas bodies deleted there is nothing to fall back
    to, so the failure mode that needed catching cannot happen: the statement
    is the answer or there is no answer.
    """
    try:
        return engine.run_sql(query, params)
    except MetricUnsupported:
        raise
    except Exception as e:
        _sql_failed(what, e)


def _sql_failed(what: str, exc: Exception):
    """The end of a statement that could not run. Never returns."""
    _log.error("web_flow: %s failed (%s)", what, exc)
    raise RuntimeError(f"web_flow: {what} failed: {exc}") from exc


class _FrameCacheEntry:
    __slots__ = ("built_at", "last_used", "nbytes", "value", "file_sources", "file_sigs")

    def __init__(self, value, now: float, file_sources: tuple, file_sigs: tuple):
        self.value = value
        self.built_at = now
        self.last_used = now
        self.nbytes = _frame_nbytes(value)
        self.file_sources = file_sources
        self.file_sigs = file_sigs


def _frame_nbytes(value) -> int:
    """Resident bytes of a cached value, for the budget. Non-object columns
    are memory_usage(deep=True) (exact for numeric/datetime/arrow/categorical
    storage). Object columns are counted as one pointer per row plus the
    bytes of their DISTINCT values — memory_usage(deep=True) charges every
    row the full size of the str it points at, which overstates a column of
    3.3M pointers to three shared strings ('new'/'returning'/'unknown') by
    ~7x (190MB vs 27MB) and would have the budget evicting frames that are
    not actually there. Still an overestimate where frames share arrays
    (a column selection of the base frame shares its arrow buffers and
    category indexes but is charged for them again) — the budget errs
    towards evicting early, never towards blowing through. Anything that is
    not a frame (a dict of scalars) counts as free."""
    try:
        if isinstance(value, pd.Series):
            value = value.to_frame()
        if not isinstance(value, pd.DataFrame):
            return 0
        total = int(value.index.memory_usage(deep=True))
        for col in value.columns:
            s = value[col]
            if s.dtype == object:
                total += len(s) * 8 + sum(sys.getsizeof(v) for v in pd.unique(s.dropna()))
            else:
                total += int(s.memory_usage(deep=True, index=False))
        return total
    except Exception:
        return 0


def _frame_share(value):
    """What a caller receives from the cache. A SHALLOW copy for a frame: a
    new DataFrame object over the same column arrays, so a caller that adds
    or replaces a column (`out["x"] = ...`) touches only its own copy (pandas
    installs the new column on the copy's block manager, never the shared
    one) while the 3.3M-row arrays themselves are not duplicated. Before
    7-Sep every hit was a full DEEP copy (a 500MB frame copied per call,
    several calls per request), the dominant transient of the /summary and
    /rca pass. The one thing a shallow copy does NOT protect against is an
    in-place PARTIAL write (`df.loc[mask, col] = v`, `inplace=True`) on the
    returned frame itself, which would write through to the cached arrays.
    No builder or caller in this file does that to a cached frame (the .loc
    writes in the journeys code all target frames they built themselves); a
    new call site that must mutate rows in place should .copy() first,
    exactly as v3.get_table()'s contract already says."""
    if isinstance(value, (pd.DataFrame, pd.Series)):
        return value.copy(deep=False)
    if hasattr(value, "copy"):
        return value.copy()
    return value


def _frame_cache_sweep(now: float, keep: "tuple | None" = None) -> None:
    """Evict, in order: entries whose declared file_sources have changed on
    disk (a regenerated table: the frame can never be served again, its key
    can never match), entries past the TTL, then the least-recently-used
    entries until the total is under budget. Called under _frame_cache_lock,
    on every insert. `keep` (the entry just inserted) is never evicted."""
    sig_cache: dict = {}

    def current_sig(t):
        if t not in sig_cache:
            sig_cache[t] = v3.table_signature(t)
        return sig_cache[t]

    stale = []
    for key, ent in _frame_cache.items():
        if key == keep:
            continue
        if not ent.file_sources and now - ent.built_at >= _FRAME_CACHE_TTL_SECONDS:
            stale.append(key)
            continue
        if ent.file_sources and any(current_sig(t) != s for t, s in zip(ent.file_sources, ent.file_sigs)):
            stale.append(key)
    for key in stale:
        _frame_cache.pop(key, None)
    budget = _frame_cache_budget_bytes()
    total = sum(e.nbytes for e in _frame_cache.values())
    if total <= budget:
        return
    by_lru = sorted(((e.last_used, k) for k, e in _frame_cache.items() if k != keep), key=lambda t: t[0])
    for _, key in by_lru:
        if total <= budget:
            break
        ent = _frame_cache.pop(key)
        total -= ent.nbytes
        _log.info("frame cache over budget: evicted %s (%.0f MB)", key[0], ent.nbytes / 1048576)


def frame_cache_status() -> dict:
    """Snapshot for diagnostics: entry count, resident bytes, budget, and the
    biggest entries."""
    with _frame_cache_lock:
        entries = sorted(((e.nbytes, k[0], k[1], k[2]) for k, e in _frame_cache.items()), key=lambda t: -t[0])
        return {
            "entries": len(entries),
            "bytes": sum(e[0] for e in entries),
            "budget_bytes": _frame_cache_budget_bytes(),
            "top": [{"fn": fn, "args": repr(a), "kwargs": repr(kw), "mb": round(nb / 1048576, 1)}
                    for nb, fn, a, kw in entries[:20]],
        }


def _cache_key_part(v):
    """Canonical, hashable form of a filters list / date_range dict / plain
    scalar for use as (part of) a cache key. None, [] and {} all key as ()
    — every builder reads its filters as `filters or []` and its date_range
    as `date_range or {}`, so the three are the same call; before 7-Sep
    `_error_session_frame(None, None)` and `_error_session_frame([], None)`
    were two separate 108MB entries holding identical frames."""
    if v is None:
        return ()
    if isinstance(v, dict):
        return tuple(sorted((k, _cache_key_part(x)) for k, x in v.items()))
    if isinstance(v, (list, tuple)):
        return tuple(_cache_key_part(x) for x in v)
    return v


def _cached_frame(fn=None, *, sources: tuple = (), file_sources: tuple = ()):
    """Memoize a DataFrame-building function by its exact arguments AND the
    identity of the v3 raw table(s) it reads, for at most
    _FRAME_CACHE_TTL_SECONDS. Every return is a SHALLOW copy (see
    _frame_share): of the freshly computed frame on a miss, of the cached
    frame on a hit, so a caller that adds/replaces columns on its result
    (e.g. `out["x"] = ...`) can never corrupt the shared cached copy for the
    next caller, without duplicating the underlying arrays per call. Only
    apply to functions whose arguments are all hashable-after-_cache_key_part
    (filters/date_range/scalars), never to a helper that takes a DataFrame
    argument.

    `sources` names every v3 table this function reads via v3.get_table(),
    directly, or one level down through a plain helper it calls (e.g.
    _opportunity_scored_frame declares dim_sku/inventory_snapshot because the
    helpers it calls read them). id(v3.get_table(t)) for each declared table
    folds into the cache key, so the key changes the instant v3.py's own
    raw-table cache reloads that table (a real file change, size/mtime, or a
    day rollover), matching v3.py's _derived_get() convention. Declaring
    `sources` wrong in the under-inclusive direction (missing a table it
    actually reads) is the one way this cache can go silently stale on real
    data change without noticing; get this right, not approximately right.
    A function called with no `sources` at all falls back to TTL-only
    invalidation; if one is ever added, leave a comment explaining why its
    dependency set can't be pinned down.

    `file_sources` is the same idea for a builder that reads its table
    DIRECTLY off disk (v3.table_path / a pyarrow read) instead of through
    v3.get_table(): every fact_web_event and fact_web_event_item reader in
    this file, since 7-Sep. Using `sources` there would force the FULL table
    into v3.py's cache just to read its id(), exactly the whole-table load
    the direct read exists to avoid; v3.table_signature(t) (a stat() on the
    file, no data read) is the key instead, matching _V3Cache's own
    staleness check (size, mtime_ns). Entries whose file_sources signature
    has changed are evicted on the next insert (see _frame_cache_sweep);
    with `sources`, the old frame lingers until TTL.

    Concurrency: one build per key at a time. A caller that finds the same
    key already being computed waits for that result (see _frame_inflight)
    rather than running a duplicate build.

    Usable as either @_cached_frame (no sources, TTL-only) or
    @_cached_frame(sources=("dim_sku",)) (dependency-keyed, sources
    resolved fresh from v3.get_table() on every call; a raw-table `.get()`
    is a cheap stat() on a hit, not a re-read), or
    @_cached_frame(file_sources=("fact_web_event",)) (dependency-keyed off the
    file's own (size, mtime_ns), never touching v3.get_table())."""

    def decorator(fn):
        @functools.wraps(fn)
        def wrapped(*args, **kwargs):
            file_sigs = tuple(v3.table_signature(t) for t in file_sources)
            key = (
                fn.__name__,
                tuple(_cache_key_part(a) for a in args),
                tuple(sorted((k, _cache_key_part(v)) for k, v in kwargs.items())),
                tuple(id(v3.get_table(t)) for t in sources),
                file_sigs,
            )
            while True:
                now = time.monotonic()
                with _frame_cache_lock:
                    ent = _frame_cache.get(key)
                    expired = (not file_sources) and now - ent.built_at >= _FRAME_CACHE_TTL_SECONDS if ent else False
                    if ent is not None and not expired:
                        ent.last_used = now
                        return _frame_share(ent.value)
                    pending = _frame_inflight.get(key)
                    if pending is None:
                        pending = threading.Event()
                        _frame_inflight[key] = pending
                        break
                # someone else is building this exact frame: wait, then
                # re-check (a failed build leaves no entry; the waiter builds)
                pending.wait()
            try:
                result = fn(*args, **kwargs)
            except BaseException:
                with _frame_cache_lock:
                    _frame_inflight.pop(key, None)
                pending.set()
                raise
            now = time.monotonic()
            with _frame_cache_lock:
                _frame_cache[key] = _FrameCacheEntry(result, now, tuple(file_sources), file_sigs)
                _frame_cache_sweep(now, keep=key)
                _frame_inflight.pop(key, None)
            pending.set()
            return _frame_share(result)

        return wrapped

    if fn is not None:
        return decorator(fn)
    return decorator


# ── Direct, narrow-column fact_web_event reads (5-Sep perf round 2) ─────────
# Search/Payments/Mobile/Product's frame builders below used to build off
# v3.get_table("fact_web_event") — the FULL 25-column, whole-tracked-window
# frame — then immediately narrow to a handful of columns and (usually) a
# trailing date window. That full decode is the dominant cost of each tile's
# FIRST build after a data-version change, the same wall Journeys hit first
# (see _read_fact_web_event_window/_journey_raw_frame further down). The
# helpers here generalize that fix: an arbitrary column list plus an
# explicit start date (rather than journeys' fixed day-count), read via
# pyarrow column projection + row-group date-predicate pushdown directly off
# the Parquet file, cached (file_sources-keyed, like _journey_raw_frame) so
# every caller asking for the SAME (columns, start) inside one data version
# shares ONE disk read, not N.
def _fact_web_event_latest_date() -> str:
    """Latest tracked fact_web_event.event_date as an ISO string, from
    Parquet row-group statistics only (_parquet_column_max) — never a
    full-column scan just to find 'today'.

    The old last resort was `v3.get_table("fact_web_event")` — decoding 3.3M
    rows to read one value, on a file whose footer had simply not carried the
    stats. A `max()` over the one column is the same answer without the frame.
    """
    path = v3.table_path("fact_web_event")
    latest = _parquet_column_max(path, "event_date") if path is not None and path.exists() else None
    if latest is not None:
        return str(latest)
    src = _parquet("fact_web_event")
    return str(_sql(
        "fact_web_event latest date",
        f"SELECT max(substr(CAST(event_date AS VARCHAR), 1, 10)) AS m FROM read_parquet({src})"
    )["m"].iloc[0])


# Column sets served from ONE shared frame (_web_event_base): the union of
# every fact_web_event read in this file, full-window or trailing-window.
# Before 7-Sep each distinct (column list, start date) was its own cached,
# separately-decoded copy of the rows (fifteen of them after a board pass,
# ~4.5GB with the object-dtype columns); now a caller gets a column SELECTION
# of the one base frame, row-sliced for a trailing window (pyarrow string
# buffers shared, the small categorical/numeric columns copied — tens of MB,
# not hundreds). A trailing-window slice is IDENTICAL to what a pyarrow
# filtered read of the same window produced — same rows, same categorical
# dictionaries: verified 7-Sep on every windowed column set in this file
# that pyarrow's row filter keeps the WHOLE FILE's dictionaries (a 45K-row
# 1-day window still carries all 793,280 session categories), so slicing
# changes nothing a groupby(observed=False) would see. A caller asking for a
# column outside this list still works (its own column-projected read,
# cached by column set and start) — but add the column here instead so it
# shares the base like everything else.
_WEB_EVENT_BASE_COLS = (
    "event_id", "event_name", "event_date", "occurred_at", "munim_session_id", "client_id",
    "device_type", "utm_source", "page_type", "browser", "os",
    "page_load_ms", "interaction_latency_ms", "had_error",
    "payment_attempt_number", "payment_gateway", "payment_method", "failure_reason",
    "search_query", "suggestions_shown", "suggestion_clicked", "order_id",
)


def _date_ge_mask(dates: pd.Series, start: str) -> np.ndarray:
    """Boolean row mask `dates >= start` (ISO strings) over a str-category
    event_date column without materialising 3.3M strings: compare the ~120
    categories, then take by code (a few ms). Falls back to a plain string
    compare for a non-categorical column (the v3.get_table() fallback path)."""
    if isinstance(dates.dtype, pd.CategoricalDtype):
        cat_ok = np.asarray(dates.cat.categories.astype(str) >= start)
        codes = dates.cat.codes.to_numpy()
        return (codes >= 0) & cat_ok[codes]
    return (dates.astype(str) >= start).to_numpy()


def _compact_web_event_table(table: "pa.Table") -> pd.DataFrame:
    """pyarrow → pandas for a fact_web_event / fact_web_event_item read, with
    the two columns that used to decode to one Python object PER ROW made
    compact — the core of the 7-Sep memory round:

      event_date  date32 → python datetime.date objects (134MB for 3.3M rows)
                  becomes a str CATEGORY of the ~120 distinct ISO dates (3MB).
                  Every reader in this file compares dates as strings via
                  `.astype(str)` — on a category that is a 120-element
                  conversion plus a take (0.6s, ~27MB of shared pointers)
                  instead of 3.3M str() calls (2.2s, ~200MB of new strings).
                  Deliberately UNORDERED: a stray direct `>=`/`.max()` on it
                  raises loudly instead of silently comparing codes — go via
                  `.astype(str)` (or _fact_web_event_latest_date) as every
                  existing reader does. Never use it as a groupby KEY
                  directly (a categorical key means observed=False adds every
                  unobserved date as an empty group); key on `.astype(str)`.
      event_id    utf8 → python str objects (194MB) becomes string[pyarrow]
                  (57MB, one contiguous buffer); merges on it are ~2x faster
                  than on object keys and never materialise per-row objects.
                  Both sides of every event_id merge in this file come
                  through here, so the key dtypes always match.

    Everything else is exactly what pd.read_parquet() already produced:
    dictionary columns → category (same categories, same order — those
    categorical dtypes drive groupby(observed=False) row sets, so they must
    not change), timestamps → datetime64[ns], nullable ints → Int64 via the
    file's own pandas metadata."""
    if "event_date" in table.schema.names:
        i = table.schema.get_field_index("event_date")
        col = table.column(i)
        if pa.types.is_date(col.type):
            table = table.set_column(i, "event_date", pc.dictionary_encode(pc.cast(col, pa.string())))
    df = table.to_pandas(types_mapper=lambda t: pd.StringDtype("pyarrow") if pa.types.is_string(t) else None)
    del table
    _release_arrow_pool()
    return df


# fact_web_event columns pandas reads back as a `category` from the Parquet
# file's own dictionary (see _compact_web_event_table). A DuckDB result set is
# plain VARCHAR, so a builder that swaps a pandas read for a SQL one would
# otherwise hand every downstream groupby an OBJECT column — eight bytes per
# row per column plus the strings, +62MB on the journeys window alone,
# measured 8-Sep — and would group in a different ORDER wherever the
# categorical dtype was what sorted the keys. `.astype("category")` in pandas
# sorts its categories, and these files' dictionaries are written sorted
# (scripts/gen_*.py `_categorize`), so the two agree.
_WEB_EVENT_CATEGORICAL = (
    "event_date", "event_name", "munim_session_id", "client_id",
    "device_type", "utm_source", "page_type", "browser", "os",
    "payment_gateway", "payment_method", "failure_reason", "search_query", "order_id",
)


def _compact_duck_frame(df: pd.DataFrame) -> pd.DataFrame:
    """Give a DuckDB result set the dtypes the pandas reader would have
    produced for the same fact_web_event columns, in place. event_id stays a
    single arrow string buffer rather than a category: it is unique per row,
    so a dictionary of it would be pure overhead — which is exactly the split
    _compact_web_event_table already makes.

    The dtype test is `is_string_dtype`, not `== object`: pandas 3 hands a
    DuckDB VARCHAR back as the new arrow-backed `str` dtype, which is neither
    object nor a category — one contiguous buffer holding 948,591 REPEATED
    session ids where the file's dictionary holds each once."""
    for col in df.columns:
        dtype = df[col].dtype
        if isinstance(dtype, pd.CategoricalDtype) or not pd.api.types.is_string_dtype(dtype):
            continue
        if col in _WEB_EVENT_CATEGORICAL:
            df[col] = df[col].astype("category")
        elif col == "event_id":
            df[col] = df[col].astype(pd.StringDtype("pyarrow"))
    return df


def _release_arrow_pool() -> None:
    """Hand pyarrow's freed pages back to the OS. pyarrow's default pool
    (mimalloc here and in the Linux wheels) keeps the pages a Parquet decode
    used after the buffers are released — ~370MB stayed resident after the
    base-frame build until this was called (958MB → 587MB RSS, measured
    7-Sep on the 3.3M-row file, nothing else changed). Called after every
    direct Parquet read in this file; a few ms, no effect on anything still
    allocated."""
    try:
        pa.default_memory_pool().release_unused()
    except Exception:
        pass


def _eq_filter(df: pd.DataFrame, filters) -> pd.DataFrame:
    """Equality/membership filter, shared by every metric in this file. 'op'
    is OPTIONAL — {column, value} with no 'op' (the plain REST shape a raw
    curl, a board tile, or a quick manual test is likely to send) means
    equality for a scalar value or membership for a list value, the same as
    spelling out 'op':'eq'/'in'. This used to silently NO-OP on a missing
    op — every caller's filters column existed and every guard_filters check
    passed, so the metric looked like it filtered and instead quietly
    returned the WHOLE unfiltered table (found live 3-Sep: a sku_id filter
    with no 'op' on product_opportunity_score returned all 25 flagged SKUs,
    not the one asked for). Exactly the bug class funnel_revenue_exposure's
    stage filter was fixed against — a filter this function can't honor must
    say so, never silently return data the caller will read as filtered. An
    EXPLICIT but unrecognised op still raises, rather than silently no-op'ing
    the same way."""
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        if op is None:
            op = "in" if isinstance(val, list) else "eq"
        if op == "eq":
            df = df[df[col] == val]
        elif op == "in":
            df = df[df[col].isin(val if isinstance(val, list) else [val])]
        else:
            raise MetricUnsupported(f"unsupported filter op {op!r} on column {col!r} (supported: eq, in)")
    return df


def _emit(df: pd.DataFrame, value_col: str, dimension):
    """SUM of value_col — per group, or over the whole frame with no
    dimension. For ADDITIVE values only: counts, ₹. A frame that holds one
    RATE per row must not come through here ungrouped, or grouped by anything
    coarser than its own grain — the answer is a sum of percentages
    (search_post_search_view_rate answered 9520.6 "%" for "all queries" until
    27-Sep-2026). A rate goes through _emit_ratio; a per-row reading with no
    total at all (a stage's rate, a gap in pp) through _emit_per_row."""
    if dimension:
        # observed=True: a dimension column that arrives as `category`
        # (search_query, from _compact_duck_frame) would otherwise be
        # expanded to the cartesian product of its levels with the OTHER
        # groupers, emitting a zero-valued row for every (query, diagnosis)
        # pair that never happened — 312 rows instead of 12 on the Web Flow
        # search tile, each query repeated once per problem diagnosis
        # (found 9-Sep-2026 by the goldens gate). The pandas default
        # (observed=False) is deprecated for exactly this reason.
        g = df.groupby(list(dimension), as_index=False, observed=True)[value_col].sum()
        return [{**{d: r[d] for d in dimension}, "value": float(r[value_col])} for _, r in g.iterrows()]
    return float(df[value_col].sum()) if len(df) else 0.0


def _emit_ratio(df: pd.DataFrame, num_col: str, den_col: str, dimension,
                scale: float = 100.0, drop_undefined: bool = False, metric: str = ""):
    """A rate over whatever rows are in scope: SUM(num_col) / SUM(den_col) ×
    scale, recomputed per group — or once over the whole frame with no
    dimension. The house rule (docs/BOARD-DESIGN-GUIDELINES.md): a window's
    ratio is windowed numerator / windowed denominator, never a sum or a mean
    of the rows' rates. Same discipline as _rate_rows, for a frame that
    already carries its counts.

    Grouped at the frame's own grain this is each row's own rate, to the bit
    (one row's num / den × scale is what the frame computed); grouped coarser,
    or not at all, it is the rate of the group — which is why the counts it
    divides are the ones the sibling count metrics return (search_query_
    sessions, sku_view_sessions), so a rate and its volume cannot disagree.

    A GROUP with a zero denominator has no rate: its row reads 0.0 by default
    (the convention _rate_rows and the sku_* rates already had, and what the
    board tables show), or is left out with drop_undefined
    (search_suggestion_ctr: never shown suggestions = no CTR). An UNGROUPED
    call has no row to leave out, so with nothing in the denominator it
    refuses — "0%" for a SKU nobody viewed would read as a measured rate."""
    if dimension:
        g = df.groupby(list(dimension), as_index=False, observed=True)[[num_col, den_col]].sum()
        g["value"] = g[num_col] / g[den_col].replace(0, np.nan) * scale
        g = g.dropna(subset=["value"]) if drop_undefined else g.fillna({"value": 0.0})
        return [{**{d: r[d] for d in dimension}, "value": float(r["value"])} for _, r in g.iterrows()]
    den = float(df[den_col].sum()) if len(df) else 0.0
    if not den:
        raise MetricUnsupported(
            f"{metric or 'this rate'} has no value for this slice: nothing in scope has any "
            f"{den_col.replace('_', ' ')} in the window, so there is no rate (not 0)"
        )
    return float(df[num_col].sum() / den * scale)


def _emit_per_row(df: pd.DataFrame, value_col: str, dimension, grain: str, metric: str):
    """For a value that exists once per `grain` row and has NO total across
    them: each payment-funnel stage's rate is over that stage's own
    denominator, a gap in percentage points is against that row's own
    benchmark. Grouped by the grain → the rows as they are. Ungrouped → the
    one row the filters left, else a refusal: which stage? which SKU? — the
    same answer _period_rows and search_query_diagnosis give, rather than a
    sum the caller would read as a rate. No row at all is a refusal too, not
    0.0: a gap of 0 means "exactly at its benchmark", which is a reading, and
    a SKU with no add-to-cart sessions has none."""
    dims = list(dimension or [])
    if dims:
        if grain not in dims:
            raise MetricUnsupported(f"{metric} is one value per {grain}: group by {grain!r}, not {dims!r} alone")
        return _emit(df, value_col, dims)
    if len(df) == 1:
        return float(df[value_col].iloc[0])
    if not len(df):
        raise MetricUnsupported(
            f"{metric} has no value for this slice: no {grain} in scope has one in the window (not 0)"
        )
    raise MetricUnsupported(
        f"{metric} is one value per {grain} and has no total across them: it needs "
        f"dimension=['{grain}'] or a filter on {grain} that selects exactly one"
    )


# ── fact_order_line, without decoding the table ──────────────────────────────
# The money side of every Web Flow counterfactual. It is a tenth the size of
# fact_web_event (620K rows, 89 MB by memory_usage(deep=True)), which is why
# it was not converted first — but v3.py's table cache is process-wide, so ONE
# caller that still asks for it keeps all 89 MB resident for the whole board
# pass. Every use of it in this file is one of four shapes, and all four are
# aggregates: totals over a date window, totals per date, the table's own
# maximum date, and net sales per online order.
def _fol_window_totals(start: str, end: "str | None" = None, end_exclusive: bool = False) -> dict:
    """`{rows, orders, netSales}` over an order_date window — the row count,
    the DISTINCT order_id count and the net_sales_inr sum every trailing-window
    AOV and orders-per-purchasing-session baseline in this file is built from.

    `rows` comes back as well as `orders` because the callers guard on
    `len(window)`, not on the distinct count: an empty window is 0.0 AOV, and
    inferring that from `orders == 0` would be a different test — equivalent
    on this data, but not the same claim."""
    src = _parquet("fact_order_line")
    where, params = ["order_date >= CAST(? AS DATE)"], [start]
    if end is not None:
        where.append(f"order_date {'<' if end_exclusive else '<='} CAST(? AS DATE)")
        params.append(end)
    row = _sql("fol window totals", f"""
        SELECT count(*) AS n,
               count(DISTINCT order_id) AS orders,
               CAST(coalesce(sum(net_sales_inr), 0) AS BIGINT) AS net
        FROM read_parquet({src}) WHERE {' AND '.join(where)}
    """, params).iloc[0]
    return {"rows": int(row["n"]), "orders": int(row["orders"]), "netSales": int(row["net"])}


def _fol_aov(totals: dict) -> float:
    """Baseline AOV from `_fol_window_totals` — net sales per DISTINCT order,
    0.0 over an empty window. One definition, five callers."""
    return float(totals["netSales"] / totals["orders"]) if totals["rows"] else 0.0


def _fol_daily_totals(start: "str | None" = None, as_of_hour: "int | None" = None) -> tuple:
    """`(orders per date, net sales per date)` as two Series indexed by ISO
    date string. `as_of_hour` caps each day at that clock hour inclusive (the
    cumulative intraday base); `start` drops earlier dates.

    A date with no orders is ABSENT from both, the way a groupby leaves it —
    which is what decides whether `_daily_kpi_series`' orders column comes back
    int64 or float64 after its reindex."""
    src = _parquet("fact_order_line")
    where, params = [], []
    if as_of_hour is not None:
        where.append("extract('hour' FROM order_created_at) <= ?")
        params.append(int(as_of_hour))
    if start is not None:
        where.append("order_date >= CAST(? AS DATE)")
        params.append(start)
    out = _sql("fol daily totals", f"""
        SELECT CAST(order_date AS VARCHAR) AS date,
               count(DISTINCT order_id) AS orders,
               CAST(sum(net_sales_inr) AS BIGINT) AS net
        FROM read_parquet({src})
        {'WHERE ' + ' AND '.join(where) if where else ''}
        GROUP BY 1 ORDER BY 1
    """, params).set_index("date")
    return (out.orders, out.net)


def _fol_latest_order_date() -> str:
    """fact_order_line's own maximum order_date as an ISO string — the anchor
    product_opportunity_score's AOV window ends at. Deliberately not
    fact_web_event's latest date: the two tables are generated together, but
    this is a claim about the money table, and reading it off the other one
    would be a coincidence dressed as a definition."""
    src = _parquet("fact_order_line")
    return str(_sql(
        "fol latest order date",
        f"SELECT CAST(max(order_date) AS VARCHAR) AS d FROM read_parquet({src})").iloc[0]["d"])


def _fol_online_order_sales() -> pd.Series:
    """Net sales per ONLINE order, indexed by order_id as a string — what a
    journeys session's purchase row is mapped through. Online only, as the
    pandas body already was: a session on the website cannot have produced a
    retail-channel order line."""
    src = _parquet("fact_order_line")
    return _sql("fol online order sales", f"""
        SELECT CAST(order_id AS VARCHAR) AS order_id,
               CAST(sum(net_sales_inr) AS BIGINT) AS net_sales_inr
        FROM read_parquet({src}) WHERE sales_channel = 'online' GROUP BY 1
    """).set_index("order_id").net_sales_inr


@_cached_frame(file_sources=("fact_order_line",))
def _fol_order_date_str() -> pd.Series:
    """fact_order_line.order_date as ISO strings, aligned to v3.get_table(
    "fact_order_line")'s own index — what every trailing-window AOV/orders
    baseline in this file compares against. order_date arrives from
    v3.get_table() as 620K python datetime.date objects, and each uncached
    metric that needs the baseline re-ran `.astype(str)` over them per call
    (0.39s, measured 7-Sep — four such calls on one /summary request). Built
    through a category so the result is 620K pointers to the ~540 distinct
    date strings (~5MB) rather than 620K fresh str objects (37MB); value-
    identical to `order_date.astype(str)` (`Series.equals` verified). Read-
    only for every caller (masks and groupby keys); never mutate it."""
    src = _parquet("fact_order_line")
    return _sql(
        "fol order dates",
        f"SELECT CAST(order_date AS VARCHAR) AS order_date FROM read_parquet({src})",
    ).order_date.astype("category").astype(str)


UNKNOWN_FIRST_SEEN_GRACE_DAYS = 7  # see _with_new_vs_returning
BASELINE_TRAILING_DAYS = 28  # see funnel_revenue_exposure — matches sameWeekdayWindowDays elsewhere


def _with_new_vs_returning(fwe: pd.DataFrame) -> pd.DataFrame:
    """Three values, not two — an anonymous client_id first seen right at the
    start of the tracked window could genuinely be new, or could be a
    long-time visitor whose earlier history predates the 120-day Pixel
    window; there is no way to tell those apart, so say so rather than
    silently calling it 'new'. Only client_ids first seen AFTER the grace
    period are confidently 'new' (tracking would have caught an earlier
    visit); everything in the grace window is 'unknown'. Derived from
    client_id alone — independent of whether the visitor is identified to a
    customer_id (bridge_client_customer covers only identified visitors)."""
    # shallow copy: the new column lands on this frame only (see _frame_share)
    fwe = fwe.copy(deep=False)
    first_seen = fwe.groupby("client_id").occurred_at.transform("min")
    window_start = fwe.occurred_at.min()
    grace_end = window_start + pd.Timedelta(days=UNKNOWN_FIRST_SEEN_GRACE_DAYS)
    code = np.select([fwe.occurred_at > first_seen, first_seen < grace_end], [1, 2], default=0)
    # object column of the same three strings, as before — but 3.3M pointers
    # to 3 shared str objects (27MB), not 3.3M freshly-allocated strs (190MB)
    fwe["new_vs_returning"] = np.array(["new", "returning", "unknown"], dtype=object)[code]
    return fwe


def _with_landing_page(fwe: pd.DataFrame) -> pd.DataFrame:
    """page_type is per-EVENT (a session touches several page_types across
    its funnel) — filtering funnel_revenue_exposure's events by raw page_type
    before computing session/stage counts breaks the funnel itself (the
    session_start row that anchors 'eligible sessions' has page_type='home',
    so a 'product' filter silently drops it and every stage reads zero; this
    shipped broken once, caught only by testing a real query against it).
    landing_page is the session's OWN first-touched page_type, constant across
    every row of that session — the correct, stable segment attribute, same
    shape as device_type/utm_source."""
    fwe = fwe.copy(deep=False)
    first_idx = fwe.groupby("munim_session_id").occurred_at.idxmin()
    # The same left-merge-on-session result as before (every row gets its
    # session's first page_type, as a categorical over page_type's own
    # categories) built through the categorical codes instead of a 3.3M-row
    # merge that re-copied every column: session code → landing page code,
    # taken per row. from_codes with page_type's categories keeps the dtype
    # identical, so a groupby on landing_page sees the same category set.
    pos = fwe.index.get_indexer(first_idx)
    sess_codes = fwe.munim_session_id.cat.codes.to_numpy()
    page_codes = fwe.page_type.cat.codes.to_numpy()
    per_session = np.full(len(fwe.munim_session_id.cat.categories), -1, dtype=np.int64)
    per_session[sess_codes[pos]] = page_codes[pos]
    fwe["landing_page"] = pd.Categorical.from_codes(per_session[sess_codes], categories=fwe.page_type.cat.categories)
    return fwe


# Funnel stage transitions, session-start through purchase. Each entry:
# (stage key, event_name that marks REACHING this stage). "eligible" sessions
# for a transition are the ACTUAL count that reached the previous stage — the
# funnel's own real base, not a target.
_STAGE_EVENTS = [
    ("session_to_view", "product_view"),
    ("view_to_cart", "add_to_cart"),
    ("cart_to_checkout", "checkout_start"),
    ("checkout_to_purchase", "purchase"),
]
_STAGE_KEYS = [s for s, _ in _STAGE_EVENTS]
# Every column funnel_revenue_exposure (and its two helpers) reads — see the
# memory note at its top.
_FUNNEL_COLS = ["event_id", "event_name", "event_date", "occurred_at", "munim_session_id",
                "client_id", "device_type", "utm_source", "page_type"]


def _funnel_counts(df: pd.DataFrame) -> dict:
    """Distinct-session count reaching each stage, plus total sessions —
    the funnel's own actuals, upstream count first, deepest stage last."""
    out = {"sessions": df.munim_session_id.nunique()}
    for key, event_name in _STAGE_EVENTS:
        out[key] = df[df.event_name == event_name].munim_session_id.nunique()
    return out


def _stage_rate(counts: dict, stage_key: str) -> float:
    idx = _STAGE_KEYS.index(stage_key)
    eligible = counts["sessions"] if idx == 0 else counts[_STAGE_KEYS[idx - 1]]
    reached = counts[stage_key]
    return (reached / eligible) if eligible else 0.0


# ── The session funnel, as one statement over fact_web_event ─────────────────
# `_enriched_funnel_events()` is the single biggest frame this board holds —
# 198 MB after one board pass, on top of the 347 MB `_web_event_base` it
# selects from — yet every number funnel_revenue_exposure and
# funnel_stage_table read out of it is a DISTINCT-SESSION COUNT over a date
# window, optionally per segment: five integers per group, a few dozen rows in
# the worst case. Under METRIC_ENGINE=duckdb the two whole-table derivations
# (new_vs_returning, a min-per-client_id; landing_page, the session's first
# page_type), the window and the counts all happen inside DuckDB, and the
# pandas tail — the counterfactual arithmetic, which is where the logic
# actually lives — is untouched and shared by both engines.
_FUNNEL_SEGMENTS = ("device_type", "utm_source", "new_vs_returning", "landing_page")
# The two segments that do not exist as columns in the file. Asking for either
# is what makes the enrichment CTEs worth their cost; funnel_stage_table asks
# for neither and gets a plain scan.
_FUNNEL_DERIVED_SEGMENTS = ("new_vs_returning", "landing_page")


def _funnel_sql_prefix(need_derived: bool) -> "str | None":
    """`(WITH-body, relation)` for the funnel's event source, or None when the
    engine is off or fact_web_event is not a readable Parquet file.

    `need_derived=False` is a bare projection of the file. `True` adds the two
    whole-table derivations `_with_new_vs_returning` / `_with_landing_page`
    compute in pandas, spelled the same way:

      new_vs_returning  'returning' once a client_id has been seen earlier,
                        else 'unknown' while the client's FIRST sighting falls
                        inside the grace window at the very start of the
                        tracked period (a visitor whose earlier history could
                        predate the Pixel window — see
                        UNKNOWN_FIRST_SEEN_GRACE_DAYS), else 'new'.
      landing_page      the session's own first-touched page_type, ties broken
                        by file row order — `groupby(...).occurred_at.idxmin()`
                        returns the FIRST minimum, so `file_row_number` here is
                        the same tie-break as the frame's index there.

    Neither derivation is windowed: pandas enriches the whole table and filters
    afterwards, so a 7-day window still sees a client's first sighting in April.
    """
    src = _parquet("fact_web_event")
    if not need_derived:
        return (
            f"""base AS (
                SELECT munim_session_id, event_name, device_type, utm_source,
                       CAST(event_date AS VARCHAR) AS ed
                FROM read_parquet({src})
            )""",
            "base",
        )
    return (
        f"""base AS (
            SELECT munim_session_id, event_name, device_type, utm_source, page_type,
                   client_id, occurred_at, CAST(event_date AS VARCHAR) AS ed,
                   file_row_number AS rn
            FROM read_parquet({src}, file_row_number=true)
        ),
        client_first AS (SELECT client_id, min(occurred_at) AS first_seen FROM base GROUP BY 1),
        tracked AS (SELECT min(occurred_at) AS window_start FROM base),
        landing AS (
            SELECT munim_session_id, page_type AS landing_page FROM (
                SELECT munim_session_id, page_type,
                       row_number() OVER (PARTITION BY munim_session_id ORDER BY occurred_at, rn) AS r
                FROM base
            ) WHERE r = 1
        ),
        enriched AS (
            SELECT b.ed AS ed, b.event_name AS event_name,
                   b.munim_session_id AS munim_session_id,
                   b.device_type AS device_type, b.utm_source AS utm_source,
                   l.landing_page AS landing_page,
                   CASE WHEN b.occurred_at > c.first_seen THEN 'returning'
                        WHEN c.first_seen < t.window_start
                             + INTERVAL {int(UNKNOWN_FIRST_SEEN_GRACE_DAYS)} DAY THEN 'unknown'
                        ELSE 'new' END AS new_vs_returning
            FROM base b
            JOIN client_first c ON b.client_id = c.client_id
            JOIN landing l ON b.munim_session_id = l.munim_session_id
            CROSS JOIN tracked t
        )""",
        "enriched",
    )


def _sql_eq_where(filters, prefix: str = "") -> tuple:
    """`_eq_filter`'s equality/membership semantics as a SQL fragment plus its
    `?` bindings — values NEVER reach the SQL text. Same rule as the pandas
    helper: a missing 'op' is `in` for a list value and `eq` for a scalar, and
    an explicit but unrecognised op raises rather than silently passing every
    row through."""
    parts, params = [], []
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        if op is None:
            op = "in" if isinstance(val, list) else "eq"
        if op == "eq":
            parts.append(f"{prefix}{engine.quote_ident(col)} = ?")
            params.append(val)
        elif op == "in":
            vals = val if isinstance(val, list) else [val]
            if not vals:
                parts.append("1 = 0")
                continue
            parts.append(f"{prefix}{engine.quote_ident(col)} IN ({', '.join('?' * len(vals))})")
            params.extend(vals)
        else:
            raise MetricUnsupported(f"unsupported filter op {op!r} on column {col!r} (supported: eq, in)")
    return (" AND ".join(parts), params)


def _funnel_counts_sql(start: str, end: str, seg_col, filters, end_exclusive: bool = False):
    """`_funnel_counts` for one date window, in DuckDB. Returns a dict of the
    five counts when `seg_col` is None, a {segment value: dict} mapping when it
    is not, or None to mean "run the pandas path".

    `end_exclusive` is the baseline window's `event_date < start` — the prior
    window ends the day BEFORE the actual window starts, and expressing that as
    a `<` rather than as start-minus-one-day keeps this identical to the pandas
    mask even if a date is missing from the data."""
    prefix = _funnel_sql_prefix(bool(seg_col in _FUNNEL_DERIVED_SEGMENTS
                                     or any(f.get("column") in _FUNNEL_DERIVED_SEGMENTS for f in (filters or []))))
    if prefix is None:
        return None
    body, rel = prefix
    where, params = ["ed >= ?", "ed < ?" if end_exclusive else "ed <= ?"], [start, end]
    frag, fparams = _sql_eq_where(filters)
    if frag:
        where.append(frag)
        params.extend(fparams)
    if seg_col:
        # pandas groups the segments through `.dropna().unique()`; SQL would
        # otherwise return a NULL group.
        where.append(f"{engine.quote_ident(seg_col)} IS NOT NULL")
    stage_cols = ",\n               ".join(
        f"count(DISTINCT munim_session_id) FILTER (WHERE event_name = '{name}') AS {key}"
        for key, name in _STAGE_EVENTS
    )
    group = f"{engine.quote_ident(seg_col)} AS seg," if seg_col else ""
    query = f"""
        WITH {body}
        SELECT {group}
               count(DISTINCT munim_session_id) AS sessions,
               {stage_cols}
        FROM {rel}
        WHERE {' AND '.join(where)}
        {'GROUP BY 1' if seg_col else ''}
    """
    try:
        out = engine.run_sql(query, params)
    except MetricUnsupported:
        raise
    except Exception as e:
        _sql_failed("funnel counts", e)
    keys = ["sessions", *_STAGE_KEYS]
    if not seg_col:
        row = out.iloc[0]
        return {k: int(row[k]) for k in keys}
    return {r["seg"]: {k: int(r[k]) for k in keys} for _, r in out.iterrows()}


_EMPTY_FUNNEL_COUNTS = {"sessions": 0, **{k: 0 for k in _STAGE_KEYS}}


def _funnel_bounds(latest: str, n: int) -> tuple:
    """(window start, baseline start) for an `n`-day window ending at `latest`.
    The baseline is a BOUNDED trailing window immediately before it, never
    'everything earlier' — see funnel_revenue_exposure."""
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    return start, (pd.Timestamp(start) - pd.Timedelta(days=BASELINE_TRAILING_DAYS)).date().isoformat()


def _funnel_counts_windows(n: int, seg_col, seg_filters, enriched: bool) -> tuple:
    """Everything the two funnel metrics need out of fact_web_event:
    `(start, baseline_start, recent, prior, prior_all)` where each of the last
    three is `_funnel_counts`' five-integer dict (a {segment: dict} mapping
    when `seg_col` is given).

    `prior_all` is the UNGROUPED baseline — orders-per-purchasing-session is a
    whole-window figure, never a per-segment one, and the segment FILTERS
    deliberately do not apply to the baseline either (that asymmetry is the
    pandas contract; see the note in the report).

    DuckDB answers this with two or three aggregate statements over
    `read_parquet` when the engine is on. The pandas branch is the code that
    was here before, reading the same frame it always read (`enriched` picks
    between the two-derivation frame funnel_revenue_exposure needs and the
    plain projection funnel_stage_table reads)."""
    latest = _fact_web_event_latest_date()
    start, baseline_start = _funnel_bounds(latest, n)
    recent = _funnel_counts_sql(start, latest, seg_col, seg_filters)
    prior = _funnel_counts_sql(baseline_start, start, seg_col, None, end_exclusive=True)
    prior_all = prior if not seg_col else _funnel_counts_sql(baseline_start, start, None, None,
                                                             end_exclusive=True)
    return start, baseline_start, recent, prior, prior_all


def funnel_revenue_exposure(dimension=None, filters=None, date_range=None):
    """Counterfactual, per-stage revenue exposure — how much of the sales
    miss traces to EACH funnel step, holding every other step at its own
    baseline rate:

      lost_sessions_at_stage = eligible_sessions(actual) × max(baseline_rate
                                - actual_rate, 0)
      lost_purchases = lost_sessions_at_stage × ∏(baseline rate of every
                       LATER stage through purchase) × baseline orders-per-
                       -purchasing-session
      revenue_exposure = lost_purchases × baseline AOV (fact_order_line's
                          online_aov — the SAME AOV source the L0 revenue
                          identity uses, never a different one)

    dimension=["stage"] ranks the four stages independently — this is an
    ESTIMATE OF RECOVERABLE EXPOSURE per stage, not additive: fixing stage A
    alone recovers roughly its own figure, but summing every stage's figure
    double-counts the same eventual purchase (each stage's counterfactual
    already assumes every OTHER stage is fine). Never sum this across stages
    for a single "total exposure" — use one stage's figure to explain roughly
    that much of the gap, or normalize (each stage's / sum of all stages') for
    a share-of-explained-gap read instead.

    dimension=["device_type"|"utm_source"|"new_vs_returning"] instead breaks
    down ONE stage by segment — pass a stage filter (column "stage") to pick
    which; defaults to checkout_to_purchase (the highest-stakes step) when
    none is given, matching this metric's original cart-to-purchase framing.
    """
    supported = {"device_type", "utm_source", "new_vs_returning", "landing_page", "stage"}
    dims = guard_dims(dimension, supported, "funnel_revenue_exposure")
    guard_filters(filters, supported, "funnel_revenue_exposure")
    by_stage = dims and dims[0] == "stage"
    seg_col = dims[0] if (dims and not by_stage) else None
    stage_filter = next((f["value"] for f in (filters or []) if f.get("column") == "stage"), None)
    seg_filters = [f for f in (filters or []) if f.get("column") != "stage"]

    n = int((date_range or {}).get("lastNDays") or 1)
    # The baseline is a bounded trailing window, not "everything before" — an
    # unbounded pool going back to day one of the 120-day Pixel window drifts
    # (early-window seasonality, one-off promo days) and stops being a fair
    # "expected" comparison. 28 days matches the sameWeekdayWindowDays
    # convention already used elsewhere in the semantic layer. The two
    # whole-table derivations behind new_vs_returning / landing_page are a
    # groupby+transform and a groupby+idxmin over 3.3M rows on the pandas path
    # (~8s of this metric's ~8.4s total, verified 2026-09-03) — which is why
    # they are cached there and computed inside DuckDB when the engine is on.
    start, baseline_window_start, recent, prior, prior_all = _funnel_counts_windows(
        n, seg_col, seg_filters, enriched=True)

    # AOV and orders-per-purchasing-session are baseline figures too — computed
    # over the SAME trailing window as everything else, never over fol's full
    # (much longer, pre-Pixel-inclusive) history, which would silently compare
    # a 7-day funnel window against a 540-day money average.
    baseline = _fol_window_totals(baseline_window_start, start, end_exclusive=True)
    aov = _fol_aov(baseline)
    # The deepest funnel stage IS "sessions that fired a purchase event", so
    # the baseline purchasing-session count is already one of the five numbers
    # the window returned — no second pass over the table to re-derive it.
    baseline_purchase_sessions = prior_all[_STAGE_KEYS[-1]]
    opps = (baseline["orders"] / baseline_purchase_sessions) if baseline_purchase_sessions else 1.0

    def exposure_for_stage(stage_key: str, r_counts: dict, p_counts: dict) -> float:
        actual_rate = _stage_rate(r_counts, stage_key)
        baseline_rate = _stage_rate(p_counts, stage_key)
        idx = _STAGE_KEYS.index(stage_key)
        eligible = r_counts["sessions"] if idx == 0 else r_counts[_STAGE_KEYS[idx - 1]]
        lost_at_stage = eligible * max(baseline_rate - actual_rate, 0.0)
        downstream = 1.0
        for later_key in _STAGE_KEYS[idx + 1:]:
            downstream *= _stage_rate(p_counts, later_key)
        lost_purchases = lost_at_stage * downstream * opps
        return lost_purchases * aov

    rows = []
    if by_stage:
        for stage_key in _STAGE_KEYS:
            rows.append({"stage": stage_key, "revenue_exposure_inr": exposure_for_stage(stage_key, recent, prior)})
        return _emit(pd.DataFrame(rows), "revenue_exposure_inr", dims)

    target_stage = stage_filter or "checkout_to_purchase"
    if target_stage not in _STAGE_KEYS:
        # An unrecognised stage must refuse, not silently fall back to a
        # DIFFERENT stage's number — that would return a plausible-looking
        # but wrong ₹ figure for whatever the caller actually asked about
        # (caught live: a typo'd stage value returned checkout_to_purchase's
        # number with no indication anything was substituted).
        raise MetricUnsupported(
            f"funnel_revenue_exposure: unknown stage {target_stage!r} (supported: {', '.join(_STAGE_KEYS)})"
        )
    groups = sorted(recent) if seg_col else [None]
    for g in groups:
        r_counts = recent[g] if seg_col else recent
        # A segment present in the window but absent from the baseline has no
        # baseline rate to fall short of, so its exposure is 0 — never a
        # KeyError and never the whole window's baseline stood in for it.
        p_counts = prior.get(g, _EMPTY_FUNNEL_COUNTS) if seg_col else prior
        row = {"revenue_exposure_inr": exposure_for_stage(target_stage, r_counts, p_counts)}
        if seg_col:
            row[seg_col] = g
        rows.append(row)
    return _emit(pd.DataFrame(rows), "revenue_exposure_inr", dims)


def funnel_stage_table(dimension=None, filters=None, date_range=None):
    """The RCA tile's L1 funnel-stage table, in full: for each of the 4
    session→purchase stages (session_to_view, view_to_cart, cart_to_checkout,
    checkout_to_purchase) — the actual rate, the baseline (trailing-28-day)
    rate, and the ₹ impact of the gap between them, NEGATIVE when the stage
    is underperforming its baseline and exactly 0 when it is at or above it.
    The impact figure is funnel_revenue_exposure's own per-stage counterfactual
    (eligible sessions × the rate gap × every later stage's baseline rate ×
    baseline orders-per-purchasing-session × baseline AOV), sign-flipped to
    read as a loss — see funnel_revenue_exposure's docstring for the full
    counterfactual and why the 4 stages' impacts are not additive. Same
    window discipline as net_sales_gap_contribution (date_range.lastNDays
    picks the actual window, default 7; baseline = the 28 days immediately
    before it) — call both with the SAME date_range so the RCA tile's L0 and
    L1 tables read one consistent period."""
    guard_dims(dimension, set(), "funnel_stage_table")
    # Five distinct-session counts per window and nothing else — one aggregate
    # over the Parquet file with the engine on, and on the pandas path
    # _FUNNEL_COLS via the cached, dependency-keyed pyarrow read (the same
    # frame _enriched_funnel_events reads, not a second independent
    # v3.get_table()[_FUNNEL_COLS] decode of the full table per call: this
    # was, with _net_sales_identity_calc's old uncached read, the RCA tile's
    # real remaining cost even after _enriched_funnel_events itself was
    # cached — called twice per /rca request, Yesterday and Last 7 days,
    # neither window sharing anything with the other).
    n = int((date_range or {}).get("lastNDays") or 7)
    start, baseline_start, r_counts, p_counts, _ = _funnel_counts_windows(n, None, None, enriched=False)

    baseline = _fol_window_totals(baseline_start, start, end_exclusive=True)
    aov = _fol_aov(baseline)
    baseline_purchase_sessions = p_counts[_STAGE_KEYS[-1]]
    opps = (baseline["orders"] / baseline_purchase_sessions) if baseline_purchase_sessions else 1.0

    rows = []
    for stage_key in _STAGE_KEYS:
        actual_rate = _stage_rate(r_counts, stage_key)
        baseline_rate = _stage_rate(p_counts, stage_key)
        idx = _STAGE_KEYS.index(stage_key)
        eligible = r_counts["sessions"] if idx == 0 else r_counts[_STAGE_KEYS[idx - 1]]
        lost_at_stage = eligible * max(baseline_rate - actual_rate, 0.0)
        downstream = 1.0
        for later_key in _STAGE_KEYS[idx + 1:]:
            downstream *= _stage_rate(p_counts, later_key)
        exposure = lost_at_stage * downstream * opps * aov
        rows.append({
            "stage": stage_key,
            "actualRatePct": actual_rate * 100,
            "baselineRatePct": baseline_rate * 100,
            "impactInr": -exposure,
        })
    return {"rows": rows}


def product_journey_role(dimension=None, filters=None, date_range=None):
    supported = {"sku_id", "role"}
    dims = guard_dims(dimension, supported, "product_journey_role")
    guard_filters(filters, supported, "product_journey_role")

    # The last of this file's whole-table pandas builders to move (8-Sep).
    # It joined all 2.2M item rows to all 3.3M event rows in pandas — the
    # 108 MB `_web_event_item_frame` plus the 347 MB `_web_event_base` — to
    # emit at most a few tens of thousands of (session, sku, role) rows.
    #
    # `first_per_session` was `sort_values(["munim_session_id",
    # "occurred_at", "line_sequence"]).groupby("munim_session_id").first()`;
    # row_number() over the same ordering is the same row — PLUS
    # `file_row_number`, which is not decoration. pandas' sort is stable, so
    # two item rows with the same (occurred_at, line_sequence) were broken by
    # the frame's own order, which for an inner merge is the left frame's,
    # which is the item file's. Without that last term DuckDB picked a
    # different winner on a tie and, worse, a different one per run: the
    # by-sku_id row moved 2437 -> 2432 -> 2428 -> 2435 across three
    # otherwise-identical calls (caught by the registry golden). The rest is
    # four
    # relations UNIONed: entry, cart_initiator, direct_purchase, and
    # substitute (an anti-join, `touched` minus `purchased`, restricted to
    # sessions that purchased at all — a session that never converted has no
    # substitute, only an unconverted cart).
    items = _parquet("fact_web_event_item")
    events = _parquet("fact_web_event")
    rows = _sql("product journey role", f"""
        WITH j AS (
            SELECT CAST(i.sku_id AS VARCHAR) AS sku_id, i.item_action AS item_action,
                   i.line_sequence AS line_sequence, i.file_row_number AS rn,
                   e.munim_session_id AS munim_session_id, e.occurred_at AS occurred_at
            FROM read_parquet({items}, file_row_number=true) i
            JOIN read_parquet({events}) e ON i.event_id = e.event_id
        ),
        firsts AS (
            SELECT munim_session_id, sku_id, item_action FROM (
                SELECT munim_session_id, sku_id, item_action,
                       row_number() OVER (PARTITION BY munim_session_id, item_action
                                          ORDER BY occurred_at, line_sequence, rn) AS r
                FROM j WHERE item_action IN ('viewed', 'added')
            ) WHERE r = 1
        ),
        purchased AS (
            SELECT DISTINCT munim_session_id, sku_id FROM j WHERE item_action = 'purchased'
        ),
        touched AS (
            SELECT DISTINCT munim_session_id, sku_id FROM j
            WHERE item_action IN ('viewed', 'added')
              AND munim_session_id IN (SELECT munim_session_id FROM purchased)
        )
        SELECT sku_id, 'entry' AS role FROM firsts WHERE item_action = 'viewed'
        UNION ALL
        SELECT sku_id, 'cart_initiator' AS role FROM firsts WHERE item_action = 'added'
        UNION ALL
        SELECT sku_id, 'direct_purchase' AS role FROM purchased
        UNION ALL
        SELECT t.sku_id, 'substitute' AS role FROM touched t
        LEFT JOIN purchased p
               ON p.munim_session_id = t.munim_session_id AND p.sku_id = t.sku_id
        WHERE p.sku_id IS NULL
    """)
    rows = _eq_filter(rows, filters)
    return _emit(rows.assign(sessions=1), "sessions", dims)


def product_stock_context(dimension=None, filters=None, date_range=None):
    """Was a SKU network-in-stock AT THE TIME each web event touched it — an
    AS-OF join (latest inventory_snapshot dated at or before the event's own
    date, per SKU), never the current/latest snapshot applied to every event
    regardless of when it happened. Joining today's stock onto a March
    product_view would silently claim "was out of stock when viewed" for a
    SKU that only went out of stock last week — this is what the as-of join
    is for. inventory_snapshot is physical-store grain; summed across stores
    for a network stock position, since PilotStore fulfils web orders from
    that shared pool, not a separate web-only warehouse.
    """
    supported = {"sku_id", "item_action", "stock_status"}
    dims = guard_dims(dimension, supported, "product_stock_context")
    guard_filters(filters, supported, "product_stock_context")

    # `pd.merge_asof(..., direction="backward")` is DuckDB's `ASOF LEFT JOIN`
    # with `>=` on the ordering key — the same "latest snapshot dated at or
    # before this event's day, per SKU" and the same LEFT semantics, so a SKU
    # with no snapshot at or before the event still produces a row (with a
    # NULL qty) and reads 'unknown'. Joining on VARCHAR sku_id for the same
    # reason the pandas version cast both sides to str: each Parquet file
    # carries its own dictionary (the item fact has 120 categories, the
    # snapshot 116) and merge_asof's `by` key demanded identical dtypes.
    items = _parquet("fact_web_event_item")
    events = _parquet("fact_web_event")
    inv = _parquet("inventory_snapshot")
    where, params = ["1 = 1"], []
    frag, fparams = _sql_eq_where(
        [f for f in (filters or []) if f.get("column") not in ("stock_status",)], prefix="j.")
    if frag:
        where.append(frag)
        params.extend(fparams)
    rows = _sql("product stock context", f"""
        WITH stock AS (
            SELECT CAST(sku_id AS VARCHAR) AS sku_id,
                   CAST(snapshot_date AS DATE) AS snapshot_date,
                   sum(qty_on_hand) AS qty_on_hand
            FROM read_parquet({inv}) GROUP BY 1, 2
        ),
        j AS (
            SELECT CAST(i.sku_id AS VARCHAR) AS sku_id, i.item_action AS item_action,
                   CAST(substr(CAST(e.event_date AS VARCHAR), 1, 10) AS DATE) AS event_date
            FROM read_parquet({items}) i
            JOIN read_parquet({events}) e ON i.event_id = e.event_id
        )
        SELECT j.sku_id AS sku_id, j.item_action AS item_action,
               CASE WHEN s.qty_on_hand IS NULL THEN 'unknown'
                    WHEN s.qty_on_hand > 0 THEN 'in_stock'
                    ELSE 'out_of_stock' END AS stock_status
        FROM j ASOF LEFT JOIN stock s
          ON j.sku_id = s.sku_id AND j.event_date >= s.snapshot_date
        WHERE {' AND '.join(where)}
    """, params)

    stock_status_filter = next((f["value"] for f in (filters or []) if f.get("column") == "stock_status"), None)
    if stock_status_filter:
        rows = rows[rows.stock_status == stock_status_filter]

    return _emit(rows.assign(touches=1), "touches", dims)


# ── Heartbeat KPI baselines + gap contribution ─────────────────────────────────
_KPI_KEYS = ("sessions", "orders", "website_conversion_rate", "online_aov", "net_sales")


def _kpi_session_daily_sql(as_of_hour: "int | None") -> "tuple | None":
    """`(sessions per date, purchasing sessions per date)` as two Series
    indexed by ISO date string, or None to mean "run the pandas path".
    `as_of_hour` caps each day at that clock hour INCLUSIVE, the cumulative
    intraday base `_hourly_cumulative_kpi_series` needs.

    Purchasing days with a zero are left out, the way a groupby over the
    purchase rows leaves them out — nothing downstream depends on it here
    (the ratio is float either way), but the two engines must hand the same
    tail the same thing or the next column added to this series will be the
    one that quietly changes dtype."""
    src = _parquet("fact_web_event")
    where = "WHERE extract('hour' FROM occurred_at) <= ?" if as_of_hour is not None else ""
    try:
        out = engine.run_sql(f"""
            SELECT CAST(event_date AS VARCHAR) AS date,
                   count(DISTINCT munim_session_id) AS sessions,
                   count(DISTINCT munim_session_id) FILTER (WHERE event_name = 'purchase') AS buy
            FROM read_parquet({src}) {where} GROUP BY 1 ORDER BY 1
        """, [] if as_of_hour is None else [int(as_of_hour)])
    except Exception as e:
        _sql_failed("kpi session daily series", e)
    out = out.set_index("date")
    return (out.sessions, out.buy[out.buy > 0])


@_cached_frame(file_sources=("fact_web_event", "fact_order_line"))
def _daily_kpi_series() -> pd.DataFrame:
    """One row per date (last 120 days — bounded by fact_web_event's own
    tracking window, so orders/AOV are read consistently with sessions/
    conversion rather than pulling from fol's longer pre-Pixel history), the
    four heartbeat KPIs actually observed that day. Shared by the baseline
    picker and the gap-contribution decomposition — one series, two callers."""
    daily = _kpi_session_daily_sql(None)
    sess, buy = daily
    start = sess.index.min()
    orders, net = _fol_daily_totals(start)

    idx = sorted(set(sess.index) | set(orders.index))
    out = pd.DataFrame(index=pd.Index(idx, name="date"))
    out["sessions"] = sess.reindex(idx).fillna(0)
    out["orders"] = orders.reindex(idx).fillna(0)
    out["website_conversion_rate"] = (buy.reindex(idx).fillna(0) / out["sessions"].replace(0, np.nan)) * 100
    out["online_aov"] = net.reindex(idx) / out["orders"].replace(0, np.nan)
    out["net_sales"] = net.reindex(idx).fillna(0)
    return out.reset_index()


@_cached_frame(file_sources=("fact_web_event", "fact_order_line"))
def _hourly_cumulative_kpi_series(as_of_hour: int) -> pd.DataFrame:
    """Same four heartbeat KPIs as _daily_kpi_series, but each date's value
    is CUMULATIVE from midnight through as_of_hour, not the full day. This is
    the correct base for a live intraday card — comparing a partial day's
    actual against a full-day baseline (or, worse, against a single HOUR
    BUCKET mislabeled as 'today so far', which is what the heartbeat's
    original 44-orders figure actually was) is the exact part-vs-whole
    mistake the board design law forbids. Caught only when the user noticed
    44 orders being judged against a 558 full-day baseline."""
    daily = _kpi_session_daily_sql(as_of_hour)
    sess, buy = daily
    start = sess.index.min()
    orders, net = _fol_daily_totals(start, as_of_hour)

    idx = sorted(set(sess.index) | set(orders.index))
    out = pd.DataFrame(index=pd.Index(idx, name="date"))
    out["sessions"] = sess.reindex(idx).fillna(0)
    out["orders"] = orders.reindex(idx).fillna(0)
    out["website_conversion_rate"] = (buy.reindex(idx).fillna(0) / out["sessions"].replace(0, np.nan)) * 100
    out["online_aov"] = net.reindex(idx) / out["orders"].replace(0, np.nan)
    out["net_sales"] = net.reindex(idx).fillna(0)
    return out.reset_index()


def _weekday_baseline(daily: pd.DataFrame, kpi: str, as_of: str, occurrences: int = 4) -> float | None:
    """Median of `kpi` over the same weekday, trailing `occurrences`
    occurrences strictly before as_of — the row-grammar convention
    (lib/board-grammar's d7 annotation) ported to a single scalar."""
    as_of_ts = pd.Timestamp(as_of)
    wd = as_of_ts.dayofweek
    d = pd.to_datetime(daily["date"])
    pool = daily[(d < as_of_ts) & (d.dt.dayofweek == wd)].sort_values("date").tail(occurrences)
    vals = pool[kpi].dropna()
    return float(vals.median()) if len(vals) else None


def _kpi_hour_filter(filters) -> tuple[str, int | None]:
    metric = next((f["value"] for f in (filters or []) if f.get("column") == "metric"), None)
    if metric not in _KPI_KEYS:
        raise MetricUnsupported(f"filters must name column 'metric' as one of {_KPI_KEYS}")
    hour = next((f["value"] for f in (filters or []) if f.get("column") == "hour"), None)
    if hour is not None:
        hour = int(hour)
        if not (0 <= hour <= 23):
            raise MetricUnsupported(f"filters column 'hour' must be 0-23, got {hour!r}")
    return metric, hour


def web_kpi_baseline(dimension=None, filters=None, date_range=None):
    """Weekday-matched baseline for one heartbeat KPI — pass
    filters=[{column:'metric', value:'sessions'|'orders'|'website_conversion_rate'|'online_aov'|'net_sales'}].
    Add {column:'hour', value:0-23} for an intraday card: the baseline then
    compares cumulative-through-that-hour on comparable weekdays, not the
    full day (a live 4pm reading must never be judged against a full-day
    figure — see _hourly_cumulative_kpi_series). as_of defaults to the latest
    tracked date; date_range.lastNDays shifts it back (as_of = latest -
    (lastNDays-1)) for a baseline as of an earlier day.
    """
    metric, hour = _kpi_hour_filter(filters)
    guard_dims(dimension, set(), "web_kpi_baseline")

    daily = _hourly_cumulative_kpi_series(hour) if hour is not None else _daily_kpi_series()
    latest = daily.date.max()
    n = int((date_range or {}).get("lastNDays") or 1)
    as_of = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    val = _weekday_baseline(daily, metric, as_of)
    return val if val is not None else 0.0


def _window_dates(daily: pd.DataFrame, date_range) -> tuple[str, str, int]:
    """(start, end, n) for the executor's dateRange grammar over a daily series:
    {lastNDays: n} ends at the latest date; offsetPeriods shifts back whole
    n-day periods, offsetDays shifts back days — the two add up, exactly as
    main.py resolves them for column metrics (the registry's own functions
    otherwise read lastNDays alone and silently ignore an offset)."""
    dr = date_range or {}
    latest = pd.Timestamp(daily.date.max())
    if dr.get("calendarMonths"):
        # A whole-month window is not expressible as an n-day offset, so it
        # goes through the one resolver rather than being approximated here.
        start_s, end_s = resolve_window(latest.date().isoformat(), dr)
        return (start_s, end_s,
                (pd.Timestamp(end_s) - pd.Timestamp(start_s)).days + 1)
    n = int(dr.get("lastNDays") or 7)
    back = int(dr.get("offsetPeriods") or 0) * n + int(dr.get("offsetDays") or 0)
    end = latest - pd.Timedelta(days=back)
    start = end - pd.Timedelta(days=n - 1)
    return start.date().isoformat(), end.date().isoformat(), n


def web_conversion_window(dimension=None, filters=None, date_range=None):
    """Website conversion over ONE window, in % — purchasing sessions ÷ sessions
    across the window's days (not a mean of daily rates, which would let a
    quiet day count as much as a busy one). Reads the same cached daily
    heartbeat series web_kpi_baseline reads, so it costs nothing per call and
    answers a whole {lastNDays, offsetPeriods, offsetDays} grammar — the shape
    the actions look-back scan needs (this window, the 28 days before it, and
    the four prior windows) where fact_web_event's COUNT_DISTINCT metric took
    tens of seconds per call and timed out under a ten-call batch (5-Sep)."""
    guard_dims(dimension, set(), "web_conversion_window")
    daily = _daily_kpi_series()
    start, end, _n = _window_dates(daily, date_range)
    d = daily.date.astype(str)
    win = daily[(d >= start) & (d <= end)]
    sessions = float(win.sessions.sum())
    if sessions <= 0:
        return None
    purchases = float((win.website_conversion_rate.fillna(0) / 100.0 * win.sessions).sum())
    return purchases / sessions * 100.0


def web_kpi_today_cumulative(dimension=None, filters=None, date_range=None):
    """The LATEST tracked date's cumulative-through-hour value of one
    heartbeat KPI — the 'today so far' actual to pair with
    web_kpi_baseline's same-hour weekday-matched comparison. Pass
    filters=[{column:'metric', value:...}, {column:'hour', value:0-23}]
    (hour required — this metric only exists for the intraday framing;
    for a full-day actual use the KPI's own plain metric, e.g.
    fact_order_line.orders, with no hour cut)."""
    metric, hour = _kpi_hour_filter(filters)
    if hour is None:
        raise MetricUnsupported(
            "web_kpi_today_cumulative requires filters column 'hour' (0-23) — "
            "for a full-day 'today' figure, use the KPI's own plain metric instead"
        )
    guard_dims(dimension, set(), "web_kpi_today_cumulative")
    daily = _hourly_cumulative_kpi_series(hour)
    latest = daily.date.max()
    row = daily[daily.date == latest]
    if not len(row) or pd.isna(row[metric].iloc[0]):
        return 0.0
    return float(row[metric].iloc[0])


_NET_SALES_IDENTITY_COLS = ["event_date", "munim_session_id", "event_name"]


def _net_sales_session_counts_sql(start: str, latest: str, baseline_start: str) -> "dict | None":
    """The four fact_web_event numbers the net-sales identity needs — sessions
    and purchasing sessions, in the actual window and in the trailing
    baseline — from one scan of the Parquet file, or None to mean "run the
    pandas path". The fact_order_line half stays in pandas: it is a different
    table, already narrow, and this is not the frame that costs 347 MB.

    Counted per WINDOW, never summed from per-day counts: a session that
    spans midnight is one session across the window and two across the days,
    and only the window figure is the denominator of a conversion rate."""
    src = _parquet("fact_web_event")
    actual, base = "ed >= ? AND ed <= ?", "ed < ? AND ed >= ?"
    try:
        row = engine.run_sql(f"""
            SELECT count(DISTINCT munim_session_id) FILTER (WHERE {actual}) AS s_a,
                   count(DISTINCT munim_session_id) FILTER (
                        WHERE event_name = 'purchase' AND {actual}) AS buy_a,
                   count(DISTINCT munim_session_id) FILTER (WHERE {base}) AS s_b,
                   count(DISTINCT munim_session_id) FILTER (
                        WHERE event_name = 'purchase' AND {base}) AS buy_b
            FROM (SELECT munim_session_id, event_name, CAST(event_date AS VARCHAR) AS ed
                  FROM read_parquet({src}))
        """, [start, latest, start, latest, start, baseline_start, start, baseline_start]).iloc[0]
    except Exception as e:
        _sql_failed("net sales session counts", e)
    return {"sA": int(row["s_a"]), "buyA": int(row["buy_a"]),
            "sB": int(row["s_b"]), "buyB": int(row["buy_b"])}


@_cached_frame(file_sources=("fact_web_event", "fact_order_line"))
def _net_sales_identity_calc(date_range) -> dict:
    """Shared computation behind net_sales_gap_contribution and
    net_sales_identity — ONE pass over fact_web_event/fact_order_line so the
    RCA tile's L0 identity table (raw actual/baseline per term) and its
    log-mean contribution split can never drift apart by being computed
    twice. See net_sales_gap_contribution's docstring for the window
    discipline (actual = lastNDays, baseline = the 28 days immediately
    before it, additive terms scaled to the same window length). Cached by
    date_range: the RCA tile calls this twice (Yesterday, Last 7 days), each
    a genuinely different window, but a REPEAT /rca call (or a burst of
    concurrent ones) shares the same two builds instead of re-running both
    from scratch — and the fact_web_event side of each build is this file's
    narrow 3-column pyarrow read, not v3.get_table()'s full ~25-column
    decode."""
    latest = _fact_web_event_latest_date()
    n = int((date_range or {}).get("lastNDays") or 7)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    baseline_start = (pd.Timestamp(start) - pd.Timedelta(days=BASELINE_TRAILING_DAYS)).date().isoformat()

    sess = _net_sales_session_counts_sql(start, latest, baseline_start)
    fol_window = _fol_window_totals(start, latest)
    s_a = sess["sA"]
    buy_a = sess["buyA"]
    o_a = fol_window["orders"]
    net_a = float(fol_window["netSales"])
    c_a = (buy_a / s_a) if s_a else 0.0
    opps_a = (o_a / buy_a) if buy_a else 0.0
    a_a = (net_a / o_a) if o_a else 0.0

    fol_baseline = _fol_window_totals(baseline_start, start, end_exclusive=True)
    # sessions is an ADDITIVE COUNT, not a rate — a 28-day baseline total is
    # not comparable to a 7-day actual total without scaling to the same
    # window length (caught live: this shipped once as a raw 28-day count
    # against a 7-day actual, producing a gap in the tens of lakhs instead of
    # a few lakh). c_b/opps_b/a_b are ratios and need no such scaling — a
    # rate computed over 28 days is already comparable to one over 7.
    baseline_days = (pd.Timestamp(start) - pd.Timestamp(baseline_start)).days
    s_b_raw = sess["sB"]
    s_b = s_b_raw * (n / baseline_days) if baseline_days else 0.0
    buy_b = sess["buyB"]
    o_b = fol_baseline["orders"]
    net_b = float(fol_baseline["netSales"])
    c_b = (buy_b / s_b_raw) if s_b_raw else 0.0
    opps_b = (o_b / buy_b) if buy_b else 1.0  # see orders_per_purchasing_session's own doc — expected ~1.0
    a_b = (net_b / o_b) if o_b else 0.0

    return divisia_identity({
        "sessions": (s_a, s_b),
        "website_conversion_rate": (c_a, c_b),
        "orders_per_purchasing_session": (opps_a, opps_b),
        "online_aov": (a_a, a_b),
    })


def divisia_identity(terms: "dict[str, tuple[float, float]]") -> dict:
    """The net-sales identity's totals and its log-mean (Divisia) split, from
    {term: (actual, baseline)} whose product is online net sales. Shared by the
    Pixel identity above and the Shopify-sessions one (metrics/shopify_sessions.py),
    so the split is ONE computation whichever terms feed it. Each term's
    contribution = gap × ln(actual/baseline) / ln(total_actual/total_baseline):
    the rows sum exactly to the gap; a term at or below 0 on either side, or a
    zero gap, contributes 0, never NaN."""
    total_actual, total_baseline = 1.0, 1.0
    for x_a, x_b in terms.values():  # left to right, as the identity is written
        total_actual *= x_a
        total_baseline *= x_b
    gap = total_actual - total_baseline
    log_total = np.log(total_actual / total_baseline) if total_actual > 0 and total_baseline > 0 else 0.0
    rows = []
    for term, (x_a, x_b) in terms.items():
        if abs(gap) < 1e-9 or log_total == 0 or x_a <= 0 or x_b <= 0:
            contribution = 0.0
        else:
            contribution = gap * (np.log(x_a / x_b) / log_total)
        rows.append({"term": term, "actual": x_a, "baseline": x_b, "contribution_inr": contribution})
    return {"rows": rows, "totalActual": total_actual, "totalBaseline": total_baseline, "gap": gap}


def net_sales_gap_contribution(dimension=None, filters=None, date_range=None):
    """Exact decomposition of the online_net_sales gap across its 4
    multiplicative terms — sessions, website_conversion_rate,
    orders_per_purchasing_session, online_aov — using a log-mean (Divisia)
    split: contribution_X = gap × ln(X_actual / X_baseline) / ln(total_actual
    / total_baseline). Sums EXACTLY to the total gap by construction (unlike
    a naive one-at-a-time swap, which leaves an unexplained interaction
    residual — that residual is what the RCA tile's 'Contribution' column
    used to show as a named gap before this existed). dimension=['term']
    returns all 4; a term with actual==baseline contributes exactly 0, never
    NaN.

    Window: actual = last N days (date_range.lastNDays, default 7); baseline
    = the 28 days PRECEDING that window, blended (totals over the whole
    baseline window, not a per-day median) — the SAME window discipline as
    funnel_revenue_exposure's stage ranking, on purpose: the RCA card's L0
    identity and its L1 stage table must read from ONE consistent period, or
    they contradict each other on screen (caught live: the L0 identity was
    defaulting to a single day while the stage table defaulted to 7 — a 12%-
    below-baseline day next to a '+₹4.1L above baseline' RCA card, both
    technically correct, both about different windows, reading as one board
    disagreeing with itself). Do not call this with a single-day window
    unless the L1 stage table is scoped to the exact same day.

    See net_sales_identity for the raw actual/baseline VALUE per term (this
    function returns only the ₹ contribution split) — both read the same
    underlying computation via _net_sales_identity_calc, so the two can never
    disagree.
    """
    guard_dims(dimension, {"term"}, "net_sales_gap_contribution")
    calc = _net_sales_identity_calc(date_range)
    return _emit(pd.DataFrame(calc["rows"]), "contribution_inr", dimension)


def net_sales_identity(dimension=None, filters=None, date_range=None):
    """The RCA tile's L0 identity table, in full: for each of the 4 terms
    (sessions, website_conversion_rate, orders_per_purchasing_session,
    online_aov) — the raw actual value, the raw baseline value, and its ₹
    contribution to the gap (net_sales_gap_contribution's own number, from
    the SAME computation — see _net_sales_identity_calc). Also carries the
    identity's own total (totalActual/totalBaseline/gap = online net sales
    baseline vs actual), the row the board prints above the 4 driver rows.
    Same window discipline as net_sales_gap_contribution: date_range.
    lastNDays picks the actual window (default 7), baseline is the 28 days
    immediately before it."""
    guard_dims(dimension, {"term"}, "net_sales_identity")
    return identity_payload(_net_sales_identity_calc(date_range))


def identity_payload(calc: dict) -> dict:
    """An identity calc as net_sales_identity returns it (camelCase rows) — shared
    with the Shopify-sessions identity so both shapes are one."""
    return {
        "totalActual": calc["totalActual"],
        "totalBaseline": calc["totalBaseline"],
        "gap": calc["gap"],
        "rows": [
            {
                "term": r["term"],
                "actual": r["actual"],
                "baseline": r["baseline"],
                "contributionInr": r["contribution_inr"],
            }
            for r in calc["rows"]
        ],
    }


# ── Site health percentiles ─────────────────────────────────────────────────────
_PERCENTILES = {"median": 0.5, "p75": 0.75, "p95": 0.95}


def site_probe_percentile(dimension=None, filters=None, date_range=None):
    """response_time_ms percentile, not the average — an average hides the
    worst mobile experiences behind a healthy median. Pass filters=[{column:
    'percentile', value:'median'|'p75'|'p95'}] (default 'p75'). dimension=
    ['probe_type'] breaks it down per probed page — comparing p75 across the
    4 rows is how you find the slowest endpoint, without a separate metric
    for it."""
    supported = {"probe_type"}
    dims = guard_dims(dimension, supported, "site_probe_percentile")
    guard_filters(filters, supported | {"percentile"}, "site_probe_percentile")
    pct_key = next((f["value"] for f in (filters or []) if f.get("column") == "percentile"), "p75")
    if pct_key not in _PERCENTILES:
        raise MetricUnsupported(f"site_probe_percentile: unknown percentile {pct_key!r} (supported: {', '.join(_PERCENTILES)})")
    q = _PERCENTILES[pct_key]

    seg_filters = [f for f in (filters or []) if f.get("column") != "percentile"]
    from_sql = _probe_quantile_sql(q, dims, seg_filters, date_range)
    return from_sql


# ── fact_site_probe_minute, without decoding it ──────────────────────────────
# 518,400 rows (one minute x 4 probes x 90 days) read by three registry
# functions and one route, all of which want an aggregate: a quantile, an
# availability rate, or the latest minute per probe. The window rule stays in
# Python — `_probe_window` is the contract, and re-deriving a date grammar in
# SQL is how the two engines start disagreeing about what "last 7 days" means.
def _probe_latest_day() -> "pd.Timestamp | None":
    """The calendar day of the newest probe minute — what every window in
    `_probe_window` is measured back from."""
    out = sql_reduce.frame("probe latest day", "fact_site_probe_minute", lambda p: (
        f"SELECT CAST(max(observed_at) AS DATE) AS d FROM read_parquet({p})", []))
    if out is None or not len(out) or out.iloc[0]["d"] is None:
        return None
    return pd.Timestamp(str(out.iloc[0]["d"])).normalize()


def _probe_window_bounds(date_range) -> "tuple | None":
    """`(start, end)` ISO day strings for a date_range, either bound possibly
    None — the same arithmetic `_probe_window` does on the decoded frame."""
    if not date_range:
        return (None, None)
    latest = _probe_latest_day()
    if latest is None:
        return None
    if date_range.get("mtd"):
        return (latest.replace(day=1).date().isoformat(), latest.date().isoformat())
    if date_range.get("calendarMonths"):
        # Whole-month windows come from the one resolver — see date_window.py.
        return resolve_window(latest.date().isoformat(), date_range)
    n = date_range.get("lastNDays")
    if n:
        off = int(date_range.get("offsetPeriods", 0) or 0)
        end_d = latest - pd.Timedelta(days=off * int(n))
        start_d = end_d - pd.Timedelta(days=int(n) - 1)
        return (start_d.date().isoformat(), end_d.date().isoformat())
    start, end = date_range.get("start"), date_range.get("end")
    return (pd.Timestamp(str(start)).normalize().date().isoformat() if start else None,
            pd.Timestamp(str(end)).normalize().date().isoformat() if end else None)


def _probe_sql_where(date_range, filters) -> "tuple | None":
    """`(where, params)` for a probe statement, or None to mean "run pandas"."""
    bounds = _probe_window_bounds(date_range)
    if bounds is None:
        return None
    start, end = bounds
    where, params = ["TRUE"], []
    if start is not None:
        where.append("CAST(observed_at AS DATE) >= CAST(? AS DATE)")
        params.append(start)
    if end is not None:
        where.append("CAST(observed_at AS DATE) <= CAST(? AS DATE)")
        params.append(end)
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        if col not in ("probe_type", "probe_url", "error_type"):
            return None  # a column this statement cannot honour — fail closed
        ident = engine.quote_ident(col)
        if op == "in":
            vals = val if isinstance(val, list) else [val]
            where.append(f"{ident} IN (" + ", ".join("?" for _ in vals) + ")")
            params.extend(vals)
        else:
            where.append(f"{ident} = ?")
            params.append(val)
    return (" AND ".join(where), params)


def _probe_quantile_sql(q: float, dims, filters, date_range):
    """The site_probe_percentile answer from SQL, or None. Same
    `quantile_cont` / `CAST(? AS DOUBLE)` contract as
    `_quantile_metric_sql` — see its docstring for why the cast is not
    optional and why a bare `?` silently fell back on every call."""
    src = _parquet("fact_site_probe_minute")
    built = _probe_sql_where(date_range, filters)
    if built is None:
        return None
    where, params = built
    cols = [engine.quote_ident(d) for d in (dims or [])]
    where = where + "".join(f" AND {c} IS NOT NULL" for c in cols)
    select = ", ".join([*cols, "count(*) AS n",
                        "quantile_cont(response_time_ms, CAST(? AS DOUBLE)) AS value"])
    group = (f"GROUP BY {', '.join(str(i + 1) for i in range(len(cols)))}"
             f" ORDER BY {', '.join(str(i + 1) for i in range(len(cols)))}") if cols else ""
    try:
        out = engine.run_sql(f"SELECT {select} FROM read_parquet({src}) WHERE {where} {group}",
                             [float(q), *params])
    except Exception as e:
        _sql_failed("site probe quantile", e)
    if not dims:
        row = out.iloc[0]
        return float(row["value"]) if int(row["n"]) else 0.0
    return [{**{d: r[d] for d in dims}, "value": float(r["value"])} for _, r in out.iterrows()]


def _probe_rate_rows_sql(dims, filters, date_range) -> "pd.DataFrame | None":
    """`_rate_rows`' own output shape for the availability rate — the columns
    the dims, `__num`, `__den` and `value`, so the emit tail is unchanged."""
    src = _parquet("fact_site_probe_minute")
    built = _probe_sql_where(date_range, filters)
    if built is None:
        return None
    where, params = built
    cols = [engine.quote_ident(d) for d in (dims or [])]
    select = ", ".join([*cols,
                        "CAST(coalesce(sum(CASE WHEN is_available = 1 THEN 1 ELSE 0 END), 0) AS DOUBLE) AS __num",
                        "CAST(count(*) AS DOUBLE) AS __den"])
    group = (f"GROUP BY {', '.join(str(i + 1) for i in range(len(cols)))}"
             f" ORDER BY {', '.join(str(i + 1) for i in range(len(cols)))}") if cols else ""
    try:
        out = engine.run_sql(f"SELECT {select} FROM read_parquet({src}) WHERE {where} {group}", params)
    except Exception as e:
        _sql_failed("site probe uptime rate", e)
    out["value"] = np.where(out["__den"] > 0, out["__num"] / out["__den"].replace(0, np.nan) * 100.0, 0.0)
    return out


def _probe_latest_minute() -> "pd.DataFrame | None":
    """The newest recorded minute per probe_type — the heartbeat read.
    `observed_at` is unique within a probe_type (one row per probe per
    minute), so the window function picks the same row `idxmax` does."""
    return sql_reduce.frame("probe latest minute", "fact_site_probe_minute", lambda p: (f"""
        SELECT probe_type, observed_at, is_available, response_time_ms, http_status
        FROM read_parquet({p})
        QUALIFY row_number() OVER (PARTITION BY probe_type ORDER BY observed_at DESC) = 1
        ORDER BY probe_type
    """, []))


def _probe_window(probe: pd.DataFrame, date_range) -> pd.DataFrame:
    """dateRange on fact_site_probe_minute's minute-grain observed_at, by
    CALENDAR DAY of the latest probe — the same contract main._metric_date_range
    gives simple/ratio specs ({lastNDays[, offsetPeriods]} | {mtd} | {start, end}),
    so site_probe_percentile windows exactly like site_uptime_pct on the same
    table. No date_range = the whole probe history. Added 2026-09-03 when the
    probe window grew from 14 to 90 days: before that this metric silently
    ignored date_range, and a 'last 24h' p75 quietly returned the whole-table
    quantile — tolerable over two weeks, wrong over a quarter."""
    if not date_range:
        return probe
    day = probe.observed_at.dt.normalize()
    latest = day.max()
    if date_range.get("mtd"):
        return probe[(day >= latest.replace(day=1)) & (day <= latest)]
    if date_range.get("calendarMonths"):
        # Whole-month windows come from the one resolver — see date_window.py.
        cm_start, cm_end = resolve_window(latest.date().isoformat(), date_range)
        return probe[(day >= pd.Timestamp(cm_start)) & (day <= pd.Timestamp(cm_end))]
    n = date_range.get("lastNDays")
    if n:
        off = int(date_range.get("offsetPeriods", 0) or 0)
        end_d = latest - pd.Timedelta(days=off * int(n))
        start_d = end_d - pd.Timedelta(days=int(n) - 1)
        return probe[(day >= start_d) & (day <= end_d)]
    start, end = date_range.get("start"), date_range.get("end")
    if start:
        probe = probe[day >= pd.Timestamp(str(start)).normalize()]
    if end:
        probe = probe[day <= pd.Timestamp(str(end)).normalize()]
    return probe


def site_health_now(dimension=None, filters=None, date_range=None):
    """The cheapest real 'is the site up right now' read: the LATEST minute
    recorded per probe_type in fact_site_probe_minute, is_available (http_status
    < 500) checked directly rather than a rolled-up uptime %, since the
    heartbeat tile needs a right-now verdict, not a trailing average that can
    read 'up' while the latest probe is actually failing. allUp is false the
    moment any probed page's latest minute is unavailable; downProbes names
    which. No date_range — always the single latest observed_at per
    probe_type, by construction."""
    guard_dims(dimension, set(), "site_health_now")
    latest = _probe_latest_minute()
    if latest is None or not len(latest):
        return {"allUp": None, "downProbes": [], "latestObservedAt": None, "latestResponseMs": None}
    down = latest[latest.is_available == 0]
    return {
        "allUp": bool(len(down) == 0),
        "downProbes": sorted(down.probe_type.tolist()),
        "latestObservedAt": latest.observed_at.max().isoformat(),
        "latestResponseMs": float(latest.response_time_ms.mean()),
    }


def site_probe_uptime(dimension=None, filters=None, date_range=None):
    """% of probe-minutes with is_available=1 — the SAME formula as the
    semantic layer's site_uptime_pct ratio metric (SUM(is_available)/COUNT(*)
    × 100), exposed here with a probe-type SCOPE so the Site Health board
    tile can read both its rows ('Site uptime' = every probe blended,
    'Checkout uptime' = the checkout probe alone) from one function instead
    of two independent computations. filters=[{column:'scope',
    value:'site'|'checkout'}], default 'site'. dimension=['probe_type']
    instead breaks uptime down per probe (ignores scope). Windowed exactly
    like site_probe_percentile (_probe_window): no date_range = the whole
    90-day probe log, {lastNDays:N}, {mtd:true}, or {start,end} for an
    explicit window (e.g. the prior calendar month)."""
    supported = {"probe_type"}
    dims = guard_dims(dimension, supported, "site_probe_uptime")
    guard_filters(filters, supported | {"scope"}, "site_probe_uptime")
    scope_filters = []
    if not dims:
        scope = next((f["value"] for f in (filters or []) if f.get("column") == "scope"), "site")
        if scope == "checkout":
            scope_filters = [{"column": "probe_type", "op": "eq", "value": "checkout"}]
        elif scope != "site":
            raise MetricUnsupported(f"site_probe_uptime: unknown scope {scope!r} (supported: site, checkout)")
    rows = _probe_rate_rows_sql(dims, scope_filters, date_range)
    return _emit(rows, "value", dims)


# ── Per-SKU opportunity funnel ───────────────────────────────────────────────────
_SKU_JOIN_COLS = ["sku_id", "item_action", "event_date", "munim_session_id", "occurred_at"]


@_cached_frame(file_sources=("fact_web_event", "fact_web_event_item"))
def _sku_event_join_latest() -> str:
    """Latest event_date in _sku_event_join() — the 'now' a lastNDays window
    here ends at. Exactly the value _sku_funnel_frame always used (the max
    over item-JOINED events, not fact_web_event's own footer max — the two
    coincide today but are not the same definition), computed once per data
    version instead of per call."""
    sql = _sku_join_sql()
    return str(_sql(
        "sku-join latest date",
        f"SELECT max(substr(CAST(e.event_date AS VARCHAR), 1, 10)) AS m FROM {sql['join']}"
    )["m"].iloc[0])


# ── The SKU funnel, as one statement over the two Parquet files ──────────────
# `_sku_event_join()` is the 2.2M x 3.3M merge every per-SKU window build reads
# (2.3s of a 3.4s build, and the reason `_web_event_item_frame` is resident at
# all). Under METRIC_ENGINE=duckdb the join, the date window and the four
# counts happen inside DuckDB and what comes back is one row per touched SKU —
# a few thousand rows — and the pandas tail (the dim_sku reindex, the rates,
# the per-category median) is unchanged.
def _sku_join_sql() -> dict:
    """The FROM clause for the item-to-event join. `file_row_number` carries
    fact_web_event_item's own row order, which is what a pandas inner merge
    preserved and what entry_sessions' tie-break depends on."""
    items = _parquet("fact_web_event_item")
    events = _parquet("fact_web_event")
    return {
        "join": (
            f"read_parquet({items}, file_row_number=true) i "
            f"JOIN read_parquet({events}) e ON i.event_id = e.event_id"
        )
    }


def _sku_funnel_counts_sql(start: str, end: str) -> "pd.DataFrame | None":
    """One row per SKU touched in [start, end]: entry_sessions, views, adds,
    purchases — the same four numbers `_sku_funnel_window_frame` derives in
    pandas, computed in DuckDB. None means "run the pandas path".

    entry_sessions reproduces `sort_values(["munim_session_id","occurred_at"])
    .groupby("munim_session_id").first()` exactly: pandas' lexsort is stable,
    so two viewed items on the SAME event (same occurred_at) are broken by
    original row order — `file_row_number` here, the left frame's order there.
    """
    sql = _sku_join_sql()
    if sql is None:
        return None
    query = f"""
        WITH j AS (
            SELECT i.sku_id AS sku_id, i.item_action AS item_action,
                   e.munim_session_id AS munim_session_id,
                   e.occurred_at AS occurred_at, i.file_row_number AS rn
            FROM {sql['join']}
            WHERE substr(CAST(e.event_date AS VARCHAR), 1, 10) BETWEEN ? AND ?
        ),
        ranked AS (
            SELECT sku_id, row_number() OVER (
                       PARTITION BY munim_session_id ORDER BY occurred_at, rn) AS r
            FROM j WHERE item_action = 'viewed'
        ),
        entry AS (SELECT sku_id, count(*) AS entry_sessions FROM ranked WHERE r = 1 GROUP BY 1),
        agg AS (
            SELECT sku_id,
                   count(DISTINCT munim_session_id) FILTER (WHERE item_action = 'viewed') AS views,
                   count(DISTINCT munim_session_id) FILTER (WHERE item_action = 'added') AS adds,
                   count(DISTINCT munim_session_id) FILTER (WHERE item_action = 'purchased') AS purchases
            FROM j GROUP BY 1
        )
        SELECT agg.sku_id AS sku_id,
               coalesce(entry.entry_sessions, 0) AS entry_sessions,
               agg.views AS views, agg.adds AS adds, agg.purchases AS purchases
        FROM agg LEFT JOIN entry ON agg.sku_id = entry.sku_id
    """
    try:
        return engine.run_sql(query, [start, end]).set_index("sku_id")
    except Exception as e:
        _sql_failed("SKU funnel window", e)


def _sku_funnel_frame(filters, date_range) -> pd.DataFrame:
    """Shared per-SKU computation for the four sku_* metrics below — one
    computation, four thin views, so 'entry sessions' and 'the SKU this rate
    belongs to' can never drift apart the way they would as four separate
    re-derivations. category_baseline = the SKU's OWN category's median
    cart-to-purchase rate (categories convert very differently from each
    other — a network-wide benchmark would misjudge a normally-slow category
    as universally underperforming).

    Cache key = the RESOLVED window (start, end), never the raw arguments:
    the sku_id/category filter is applied after aggregation on the per-SKU
    summary (see the body), so it must not fork the cache, and
    {lastNDays: 30} and product_opportunity_score's explicit {start, end}
    for the same 30 days must land on one entry — before 7-Sep each was its
    own 3.4s build (docs/features/metric-frame-caching.md, "The symptom",
    variant 2)."""
    dr = date_range or {}
    # Two window shapes: {lastNDays} — trailing, ending at 'latest' (every
    # existing caller) — or an explicit {start, end} that does NOT end at
    # 'latest'. product_opportunity_score needs the second shape for its
    # baseline window (the 28 days BEFORE its own evidence window, same
    # bounded-prior-window discipline funnel_revenue_exposure already uses) —
    # 'lastNDays' alone can't express "ending N days ago", only "ending now".
    if dr.get("start") and dr.get("end"):
        start, end = str(dr["start"]), str(dr["end"])
    else:
        n = int(dr.get("lastNDays") or 30)
        end = _sku_event_join_latest()
        start = (pd.Timestamp(end) - pd.Timedelta(days=n - 1)).date().isoformat()
    # Filter AFTER aggregation, on the per-SKU summary — safe because every
    # row's numbers were computed against the full population.
    return _eq_filter(_sku_funnel_window_frame(start, end), filters)


@_cached_frame(sources=("dim_sku",), file_sources=("fact_web_event", "fact_web_event_item"))
def _sku_funnel_window_frame(start: str, end: str) -> pd.DataFrame:
    """_sku_funnel_frame's cached body for one inclusive [start, end] window
    (ISO strings), unfiltered — every current SKU in dim_sku, touched or not.
    Reads the shared _sku_event_join(); the only per-window work is the date
    mask and the four small groupbys (~0.7s)."""
    sku = v3.get_table("dim_sku")
    sku = sku[sku.is_current][["sku_id", "category"]]

    counts = _sku_funnel_counts_sql(start, end)
    # Drop the zeros before handing them over. The pandas groupby this
    # replaced had NO ROW for a SKU nobody purchased; the SQL aggregate has
    # one, holding 0. The two are the same NUMBER after `_sku_funnel_rates`'
    # reindex-fillna(0), but not the same DTYPE — a missing key makes the
    # reindex introduce NaN and the column comes back float64, so pandas
    # served `purchases: 18.0` where DuckDB served `18` on the 7-day window
    # (caught by the builder fingerprint, 8-Sep). Same rows, different JSON.
    return _sku_funnel_rates(sku, *(counts[c][counts[c] > 0] for c in
                                    ("entry_sessions", "views", "adds", "purchases")))


def _sku_funnel_rates(sku, entry_sessions, views, adds, purchases) -> pd.DataFrame:
    """The last-mile shape both engines share: every current SKU (touched or
    not), its four counts, the two rates and the SKU's own category median.
    Kept as one function so the pandas and DuckDB paths cannot drift on the
    parts that are not the join."""
    out = sku.set_index("sku_id").copy()
    out["entry_sessions"] = entry_sessions.reindex(out.index).fillna(0)
    out["views"] = views.reindex(out.index).fillna(0)
    out["adds"] = adds.reindex(out.index).fillna(0)
    out["purchases"] = purchases.reindex(out.index).fillna(0)
    out["view_to_cart_rate"] = (out["adds"] / out["views"].replace(0, np.nan)) * 100
    out["cart_to_purchase_rate"] = (out["purchases"] / out["adds"].replace(0, np.nan)) * 100
    out["category_baseline_purchase_rate"] = out.groupby("category")["cart_to_purchase_rate"].transform("median")
    out["gap_vs_category_pp"] = out["cart_to_purchase_rate"] - out["category_baseline_purchase_rate"]
    return out.reset_index()


def sku_entry_sessions(dimension=None, filters=None, date_range=None):
    """COUNT of sessions where this SKU was the first product viewed —
    real first-touch by event timestamp, not a guess (see product_journey_role)."""
    guard_dims(dimension, {"sku_id", "category"}, "sku_entry_sessions")
    guard_filters(filters, {"sku_id", "category"}, "sku_entry_sessions")
    df = _sku_funnel_frame(filters, date_range)
    return _emit(df, "entry_sessions", dimension)


def sku_view_to_cart_rate(dimension=None, filters=None, date_range=None):
    """Product-view -> add-to-cart rate: adds / views × 100. Grouped by
    sku_id, each SKU's own rate. With no dimension, the rate of the SKUs in
    scope — SUM(adds) / SUM(views) × 100 over every SKU, one category's, or
    the one SKU the filter names — never the sum of their rates (see
    _emit_ratio). The counts are sku_view_sessions' own, from the same frame.
    Grouping is still sku_id only: 'by category' is not offered as a
    dimension, filter by category instead."""
    guard_dims(dimension, {"sku_id"}, "sku_view_to_cart_rate")
    guard_filters(filters, {"sku_id", "category"}, "sku_view_to_cart_rate")
    return _emit_ratio(_sku_funnel_frame(filters, date_range), "adds", "views", dimension,
                       metric="sku_view_to_cart_rate")


def sku_cart_to_purchase_rate(dimension=None, filters=None, date_range=None):
    """Add-to-cart -> purchase rate: purchases / adds × 100. Grouped by
    sku_id, each SKU's own rate; with no dimension, SUM(purchases) /
    SUM(adds) × 100 over the SKUs in scope — see sku_view_to_cart_rate."""
    guard_dims(dimension, {"sku_id"}, "sku_cart_to_purchase_rate")
    guard_filters(filters, {"sku_id", "category"}, "sku_cart_to_purchase_rate")
    return _emit_ratio(_sku_funnel_frame(filters, date_range), "purchases", "adds", dimension,
                       metric="sku_cart_to_purchase_rate")


def sku_purchase_rate_vs_category_gap(dimension=None, filters=None, date_range=None):
    """This SKU's cart-to-purchase rate minus its OWN category's median
    (not a network-wide benchmark — categories convert very differently).
    Positive = converting better than its category peers. One value per SKU
    and no total across SKUs (each gap is against that SKU's own category):
    dimension=['sku_id'], or a sku_id filter for one SKU's gap."""
    guard_dims(dimension, {"sku_id"}, "sku_purchase_rate_vs_category_gap")
    guard_filters(filters, {"sku_id", "category"}, "sku_purchase_rate_vs_category_gap")
    df = _sku_funnel_frame(filters, date_range).dropna(subset=["gap_vs_category_pp"])
    return _emit_per_row(df, "gap_vs_category_pp", dimension, "sku_id", "sku_purchase_rate_vs_category_gap")


def sku_view_sessions(dimension=None, filters=None, date_range=None):
    """COUNT of sessions that viewed this SKU in the window — the 'Views'
    column of the product snapshot, and the denominator sku_view_to_cart_rate
    already uses (same frame, so the two can never disagree). Session grain,
    not raw view events (fact_web_event_item.sku_views is the event count,
    and that table has no date column so it cannot be windowed). Additive —
    category rollup is honest here."""
    guard_dims(dimension, {"sku_id", "category"}, "sku_view_sessions")
    guard_filters(filters, {"sku_id", "category"}, "sku_view_sessions")
    return _emit(_sku_funnel_frame(filters, date_range), "views", dimension)


def sku_purchase_sessions(dimension=None, filters=None, date_range=None):
    """COUNT of sessions that purchased this SKU in the window (Pixel-observed,
    fact_web_event_item item_action='purchased') — the numerator
    sku_cart_to_purchase_rate uses, so the snapshot's 'Purchases' column and
    its rate column read from one computation. For the authoritative order
    count per SKU use fact_order_line.orders grouped by sku_id; for ₹ use
    sku_net_sales / online_net_sales — the ledger, not the Pixel."""
    guard_dims(dimension, {"sku_id", "category"}, "sku_purchase_sessions")
    guard_filters(filters, {"sku_id", "category"}, "sku_purchase_sessions")
    return _emit(_sku_funnel_frame(filters, date_range), "purchases", dimension)


# ── Product opportunities: multi-signal per SKU, ₹ counterfactual ──────────────
# 3-Sep redesign. The original (single formula per label, first-match-wins on
# ONE condition each) converged almost every top-₹ SKU on improve_page_price_
# offer, because that pattern's only gate was "views ≥ median" — a SIZE test,
# not a QUALITY test — and its ₹ scales with views, so any high-traffic SKU
# with a merely mediocre view→cart rate floated to the top for the SAME
# reason it had a lot of views. Business feedback (paraphrased): "almost
# everything gets the same label... it's logical if I define it that way, but
# it's not that convincing — I want to see multiple numbers agree, not one
# formula tripping."
#
# Fix: 4 INDEPENDENT signals per SKU, each a ratio vs its own honest
# benchmark (never a raw count, so absolute size stops being the reason a
# SKU looks bad):
#   views_trend   — evidence-window views/day ÷ this SKU's OWN views/day in
#                   the prior 28-day baseline window. A traffic-health signal:
#                   catches a SKU whose exposure itself has dropped, decoupled
#                   from its inherent size.
#   v2c_level     — evidence-window view→cart rate ÷ this SKU's own CATEGORY
#                   median view→cart (existing category-benchmark convention).
#   c2p_level     — evidence-window cart→purchase rate ÷ category median
#                   cart→purchase.
#   c2p_trend     — evidence-window cart→purchase rate ÷ this SKU's OWN rate
#                   in the prior 28-day baseline window. Catches a recent
#                   collapse even when the SKU still clears its category on a
#                   blended read (generalizes the old recover-only 7d-vs-30d
#                   check to every signal/period).
# A signal counts as "bad" only below its own threshold AND past its own
# evidence floor (too little data → excluded from the count, never counted
# as bad by default). investigate_checkout_friction, improve_page_price_offer
# and recover each require their OWN defining signal bad AND at least
# OPP_MIN_SIGNALS_BAD total signals bad — i.e. a second, independent
# corroborating problem, not just the one metric that happens to name the
# label. replenish (a stock fact, not a statistical inference) and promote
# (an upside case — converts fine, isn't seen — the opposite direction from
# "bad") are not gated the same way; see each pattern's own comment below.
#
# Every flagged row's full signal breakdown (index + bad/not-bad per signal)
# is queryable via dimension=['sku_id','signal'] — two SKUs sharing a label
# can show different underlying numbers instead of one opaque bucket.
_OPPORTUNITY_LABELS = ("replenish", "recover", "investigate_checkout_friction", "improve_page_price_offer", "promote")
_OPP_SIGNAL_KEYS = ("views_trend", "view_to_cart_level", "cart_to_purchase_level", "cart_to_purchase_trend", "signals_bad_count")
_OPP_SIGNAL_COLS = {
    "views_trend": "views_trend_index",
    "view_to_cart_level": "v2c_level_index",
    "cart_to_purchase_level": "c2p_level_index",
    "cart_to_purchase_trend": "c2p_trend_index",
    "signals_bad_count": "signals_bad",
}
# Thresholds — see product_opportunity_score's docstring for what each means.
# Every factor below was picked empirically against this catalogue's OWN
# index distribution (3-Sep, ~120 tracked SKUs) — flagging roughly the worst
# 15-20% on that signal, the same "look at the real spread, don't guess a
# round number" discipline OPP_LOW_V2C_FACTOR's original 0.5-not-0.75 comment
# already used. Re-check against the live population if the catalogue's
# composition changes materially (see the diagnostic approach in this
# function's own git history / the 3-Sep session notes).
OPP_LOW_FACTOR = 0.85            # "meaningfully bad" for cart→purchase (level AND trend, both measured as a RATIO to the benchmark) — under 0.85 is the worst ~15-20% on each
OPP_LOW_V2C_FACTOR = 0.65        # "meaningfully bad" for view→cart LEVEL — under 0.65 is the worst ~18%
OPP_LOW_VIEWS_TREND_FACTOR = 0.97  # "meaningfully bad" for the SKU's SHARE of total network traffic (see views_trend_index) — under 0.97 is the worst ~17%; NOT an absolute view-count trend, which stayed net-positive for every SKU here because the whole site was growing (a rising tide masking any real per-SKU signal) — see the section note
OPP_LOW_EXPOSURE_FACTOR = 0.5    # "low exposure" = entry_sessions under 0.5 × population median
OPP_MIN_ADDS_PER_30D = 20        # evidence floor for adds, scaled to the evidence window's length — see _scaled_floor
OPP_MIN_EVIDENCE_DAYS = 3        # a period selection never narrows the evidence window below this — see product_opportunity_score
OPP_BASELINE_MIN_VIEWS = 10      # evidence floor, baseline side, for the views-trend signal
OPP_BASELINE_MIN_ADDS = 10       # evidence floor, baseline side, for the cart→purchase-trend signal (matches the old 7d 'recover' floor)
OPP_MIN_SIGNALS_BAD = 2          # gate: at least this many of the 4 signals must independently agree — see the section note above


def _scaled_floor(per_30d: float, evidence_days: int) -> float:
    """An absolute evidence floor defined 'per 30 days' (OPP_MIN_ADDS_PER_30D),
    scaled to the evidence window actually in use — so a short 'yesterday'
    window doesn't inherit the full 30-day floor (which would refuse to flag
    almost anything) or drop the floor entirely (which would let a couple of
    stray adds pass as evidence). Floored at 3 regardless of window length."""
    return max(per_30d * evidence_days / 30.0, 3.0)


def _opportunity_windows(date_range) -> dict:
    """The evidence window (what gets ranked AND shown) plus its own trailing
    28-day baseline (BASELINE_TRAILING_DAYS — the same bounded-prior-window
    discipline every other exposure metric in this file uses), derived from
    date_range.lastNDays — the SAME convention sku_view_sessions already
    documents for the product performance snapshot's yesterday/7d/30d toggle
    (lastNDays = 1/7/30). This is what makes the period filter real: picking
    a period changes which rows/rates get computed, not just which ones get
    displayed. A literal 1-day window is exactly the noise this metric's
    original design refused to rank by — floored at OPP_MIN_EVIDENCE_DAYS so
    'yesterday' still means a real trailing window (3 days), never a raw
    single day's count. No date_range at all defaults to 30, unchanged from
    before this redesign."""
    latest = _fact_web_event_latest_date()
    n = max(int((date_range or {}).get("lastNDays") or 30), OPP_MIN_EVIDENCE_DAYS)
    evidence_end = latest
    evidence_start = (pd.Timestamp(evidence_end) - pd.Timedelta(days=n - 1)).date().isoformat()
    baseline_end = (pd.Timestamp(evidence_start) - pd.Timedelta(days=1)).date().isoformat()
    baseline_start = (pd.Timestamp(baseline_end) - pd.Timedelta(days=BASELINE_TRAILING_DAYS - 1)).date().isoformat()
    return {
        "evidence_days": n,
        "evidence": {"start": evidence_start, "end": evidence_end},
        "baseline": {"start": baseline_start, "end": baseline_end},
    }


def _network_stock_status_now() -> pd.Series:
    """sku_id → in_stock / out_of_stock / unknown at the LATEST inventory
    snapshot, network-wide (summed across stores — the pool web orders fulfil
    from, same convention as product_stock_context). This is deliberately the
    CURRENT position, not product_stock_context's as-of-the-view join: the
    'replenish' question is 'is it out of stock NOW, while demand is live',
    not 'was it out when someone looked in June'."""
    net = _network_stock_latest()
    return pd.Series(np.where(net > 0, "in_stock", "out_of_stock"), index=net.index)


# ── inventory_snapshot on the Web Flow path ─────────────────────────────────
# Two shapes, both aggregates: the network position on the newest snapshot day
# (the replenish question) and the network position per DAY (the as-of join
# behind product_stock_context). 748,440 rows become 126 and ~68,000, and the
# `sources=` declaration below stops loading the whole fact to compute a key.
def _network_stock_latest() -> pd.Series:
    """sku_id → network qty_on_hand at the newest snapshot day."""
    out = sql_reduce.frame("web flow network stock now", "inventory_snapshot", lambda inv: (f"""
        SELECT sku_id, CAST(sum(qty_on_hand) AS BIGINT) AS qty_on_hand
        FROM read_parquet({inv})
        WHERE snapshot_date = (SELECT max(snapshot_date) FROM read_parquet({inv}))
        GROUP BY 1 ORDER BY 1
    """, []))
    return out.set_index("sku_id").qty_on_hand


def product_opportunity_score(dimension=None, filters=None, date_range=None):
    """Product opportunities table — only SKUs with a REAL, multi-signal-
    corroborated mismatch, each classified into ONE pattern with an
    estimated ₹ opportunity. Most SKUs should not appear.

    PERIOD FILTER — date_range.lastNDays picks the evidence window (default
    30; 1 = 'yesterday', 7 = '7d', matching the product snapshot's own
    toggle convention) and RECOMPUTES both the ranking and every number
    shown against that window — see _opportunity_windows. A period never
    reduces to a literal single day (floored at OPP_MIN_EVIDENCE_DAYS = 3):
    ranking off one raw day is exactly what this metric's original design
    refused to do, and a period filter doesn't change that principle, only
    which bounded window it applies to. Every evidence window carries its
    OWN trailing 28-day baseline (immediately before it), used for the two
    trend signals below and recomputed per period — a 'yesterday' selection
    compares a 3-day evidence window against the 28 days before THAT window,
    not against the 28 days before today's 30-day default.

    MULTI-SIGNAL DESIGN — 4 independent signals per SKU, each a ratio vs its
    own benchmark (never a raw count, so a big SKU's inherently high volume
    stops being the reason it reads as bad):
      views_trend  = evidence SHARE of total network views ÷ this SKU's own
                     share in the baseline window — NOT an absolute views/day
                     trend (tried first; never fired here, because total
                     traffic grew ~20% window-over-window and lifted every
                     SKU's raw count regardless of whether it was genuinely
                     losing relative ground — see the section comment above
                     product_opportunity_score). Bad below
                     OPP_LOW_VIEWS_TREND_FACTOR (0.97 — this catalogue's
                     share-index spread is narrow, so the worst ~17% sits
                     just under 1.0, not at some round fraction like 0.7),
                     evidence floor OPP_BASELINE_MIN_VIEWS on the baseline
                     side.
      v2c_level    = evidence view→cart rate ÷ its own category's median
                     view→cart (same window). Bad below OPP_LOW_V2C_FACTOR
                     (0.65, empirically the worst ~18% of this catalogue),
                     evidence floor: evidence views ≥ population median.
      c2p_level    = evidence cart→purchase rate ÷ its own category's median
                     cart→purchase. Bad below OPP_LOW_FACTOR (0.85, the worst
                     ~15-20%), evidence floor: evidence adds ≥ the scaled
                     OPP_MIN_ADDS_PER_30D.
      c2p_trend    = evidence cart→purchase rate ÷ this SKU's own rate in the
                     baseline window. Bad below OPP_LOW_FACTOR (0.85),
                     evidence floor OPP_BASELINE_MIN_ADDS on the baseline
                     side.
    signals_bad = count of the 4 above that are bad (0-4). investigate_
    checkout_friction / improve_page_price_offer / recover each require
    their OWN defining signal bad AND signals_bad ≥ OPP_MIN_SIGNALS_BAD (2)
    — i.e. a second, independent signal must ALSO be off, not just the one
    that names the label. This is the direct fix for the old design
    converging almost everything on improve_page_price_offer: a mediocre
    view→cart rate alone, on a big-views SKU, no longer qualifies by itself.

    Patterns, checked in this precedence order (first match wins):
      replenish  — network out of stock at the latest snapshot (current, not
                   as-of) AND evidence views ≥ population median or evidence
                   adds ≥ median. A stock fact, not a statistical inference —
                   not gated by signals_bad. ₹ = evidence adds × max(own,
                   category) cart→purchase rate × AOV.
      recover    — c2p_trend bad AND signals_bad ≥ 2 AND evidence cart→
                   purchase still at/above its category median (a RECENT
                   dip, not a chronic underperformer — that's investigate_
                   checkout_friction below) AND baseline adds ≥
                   OPP_BASELINE_MIN_ADDS. ₹ = evidence adds × (baseline own
                   rate − evidence own rate) × AOV.
      investigate_checkout_friction — c2p_level bad AND signals_bad ≥ 2 AND
                   evidence adds ≥ the scaled floor. ₹ = evidence adds ×
                   (category − own cart→purchase) × AOV.
      improve_page_price_offer — v2c_level bad AND signals_bad ≥ 2 AND
                   evidence views ≥ population median. ₹ = evidence views ×
                   (category − own view→cart) × category cart→purchase ×
                   AOV.
      promote    — NEITHER v2c_level NOR c2p_level bad (converts fine — the
                   opposite direction from every pattern above) AND own
                   cart→purchase at/above category median AND entry_sessions
                   < 0.5 × population median AND evidence adds ≥ the scaled
                   floor. ₹ = (median entry − own entry) × own view→cart ×
                   own cart→purchase × AOV.
    Medians/benchmarks are computed over the EVIDENCE window's own
    population (SKUs with ≥ 1 view in it) — the period filter recomputes
    these too, not just the counts. AOV = fact_order_line over the trailing
    28 days ending at fact_order_line's own latest date (BASELINE_TRAILING_
    DAYS, unchanged by the period filter — a typical order value, not a
    per-SKU evidence figure). All ₹ figures are counterfactual ESTIMATES,
    comparable with each other, not guaranteed revenue.

    dimension=['sku_id'] → ₹ per flagged SKU; ['sku_id','opportunity'] carries
    the pattern label; ['opportunity'] → ₹ summed per pattern (indicative
    only — each SKU's figure is its own counterfactual). dimension=
    ['sku_id','signal'] (optionally with 'opportunity' alongside) → the
    per-signal breakdown instead of ₹: one row per flagged SKU × signal in
    _OPP_SIGNAL_KEYS, value = that signal's index (a ratio — below its
    threshold means bad) or, for 'signals_bad_count', the plain count (0-4).
    Filter by sku_id, category, opportunity (label), or signal (name).
    A SKU absent from the result cleared no threshold — that is the
    intended reading, not missing data. Grouping by sku_id also decorates
    each row with '_image' (dim_sku.image_path) and '_name' (sku_name) —
    see main.py's _DIM_DECORATIONS — so a board tile can show a thumbnail
    without a second lookup."""
    dims = guard_dims(dimension, {"sku_id", "opportunity", "category", "signal"}, "product_opportunity_score")
    guard_filters(filters, {"sku_id", "category", "opportunity", "signal"}, "product_opportunity_score")
    for f_ in (filters or []):
        if f_.get("column") == "opportunity":
            vals = f_["value"] if isinstance(f_["value"], list) else [f_["value"]]
            bad = [v for v in vals if v not in _OPPORTUNITY_LABELS]
            if bad:
                raise MetricUnsupported(
                    f"product_opportunity_score: unknown opportunity {bad[0]!r} (supported: {', '.join(_OPPORTUNITY_LABELS)})"
                )
        if f_.get("column") == "signal":
            vals = f_["value"] if isinstance(f_["value"], list) else [f_["value"]]
            bad = [v for v in vals if v not in _OPP_SIGNAL_KEYS]
            if bad:
                raise MetricUnsupported(
                    f"product_opportunity_score: unknown signal {bad[0]!r} (supported: {', '.join(_OPP_SIGNAL_KEYS)})"
                )

    out = _opportunity_scored_frame(date_range)
    non_signal_filters = [f for f in (filters or []) if f.get("column") != "signal"]
    out = _eq_filter(out, non_signal_filters)

    if dims and "signal" in dims:
        # A signal index is a RATIO against that SKU's own benchmark: one per
        # SKU, no total. Without sku_id in the grouping, the rows of several
        # SKUs would be summed — dimension=['signal'] answered views_trend
        # 21.8, which is 25 SKUs' indexes of about 0.9 added up. One SKU in
        # scope (a sku_id filter) is fine: the sum is over its own row.
        if "sku_id" not in dims and out.sku_id.nunique() > 1:
            raise MetricUnsupported(
                "product_opportunity_score: a signal index is one value per sku_id and has no total "
                "across them: it needs dimension=['sku_id','signal'] or a filter on sku_id that selects exactly one"
            )
        other_dims = [d for d in dims if d != "signal"]
        long_rows = [
            {**{d: r[d] for d in other_dims}, "signal": sig, "value": float(r[col])}
            for _, r in out.iterrows() for sig, col in _OPP_SIGNAL_COLS.items()
        ]
        long_df = pd.DataFrame(long_rows, columns=[*other_dims, "signal", "value"])
        signal_filter = next((f["value"] for f in (filters or []) if f.get("column") == "signal"), None)
        if signal_filter is not None:
            vals = signal_filter if isinstance(signal_filter, list) else [signal_filter]
            long_df = long_df[long_df.signal.isin(vals)]
        return _emit(long_df, "value", dims)

    return _emit(out, "opportunity_inr", dims)


@_cached_frame(sources=("dim_sku",),
               file_sources=("fact_web_event", "fact_web_event_item", "fact_order_line",
                             "inventory_snapshot"))
def _opportunity_scored_frame(date_range) -> pd.DataFrame:
    """The expensive, FILTER-INDEPENDENT body of product_opportunity_score —
    every SKU's 4 signals, classification and ₹ value, for the whole flagged
    population, keyed only by date_range. Split out so the ranked-list call
    (dimension=['sku_id','opportunity','category']) and the signal-breakdown
    call (dimension=['sku_id','signal']) a single request always makes
    together — and the Act Now summary's own 2 separate product_opportunity_
    score calls for one SKU — share ONE computation via _cached_frame instead
    of re-running this ~6s classification from scratch every time (verified
    2026-09: this, not _sku_funnel_frame, was the dominant cost once the
    frame-builders were cached — _sku_funnel_frame was already fast).

    sources: fact_web_event_item/fact_web_event/dim_sku come from
    _sku_funnel_frame (called twice below, for the evidence and baseline
    windows); inventory_snapshot from _network_stock_status_now();
    fact_order_line is read directly for the trailing AOV. Only dim_sku is a
    `sources=` entry — it is a 126-row CSV and there is no file signature to
    key on. Every fact is `file_sources=`: a `sources` entry folds
    `id(v3.get_table(t))` into the key, which would decode the whole table on
    a builder whose body never reads it (the 5GB incident's own mechanism, see
    tests/test_no_fact_table_in_pandas.py)."""
    win = _opportunity_windows(date_range)
    ev_days = win["evidence_days"]
    # Whole population first — every benchmark below is a population/category
    # median OVER THE EVIDENCE WINDOW, so the sku/category/opportunity/signal
    # filter is applied at the very end, on the finished per-SKU table.
    f_ev = _sku_funnel_frame(None, win["evidence"]).set_index("sku_id")
    f_bl = _sku_funnel_frame(None, win["baseline"]).set_index("sku_id").reindex(f_ev.index)
    pop = f_ev[f_ev.views > 0]
    med_views, med_adds, med_entry = float(pop.views.median()), float(pop.adds.median()), float(pop.entry_sessions.median())
    f_ev["category_v2c"] = f_ev.groupby("category")["view_to_cart_rate"].transform("median")
    stock = _network_stock_status_now()
    f_ev["stock_status"] = stock.reindex(f_ev.index).fillna("unknown")
    adds_floor = _scaled_floor(OPP_MIN_ADDS_PER_30D, ev_days)

    latest = _fol_latest_order_date()
    aov_start = (pd.Timestamp(latest) - pd.Timedelta(days=BASELINE_TRAILING_DAYS - 1)).date().isoformat()
    aov = _fol_aov(_fol_window_totals(aov_start))

    # ── The 4 independent signals, vectorised over every current SKU ───────
    # views_trend is this SKU's SHARE of total network views, evidence window
    # vs baseline — NOT an absolute views/day trend. An absolute trend was
    # tried first and never fired on this catalogue: total network traffic
    # grew ~20% window-over-window (site-wide, not SKU-specific), so every
    # SKU's raw view count rose too, even ones genuinely losing relative
    # ground — a rising tide hiding the one signal it exists to catch. Share
    # of total traffic cancels that out and isolates whether THIS SKU is
    # gaining or losing visibility relative to the rest of the catalogue.
    share_ev = f_ev.views / f_ev.views.sum()
    share_bl = f_bl.views / f_bl.views.sum()
    views_trend_index = share_ev / share_bl.replace(0, np.nan)
    flag_views_bad = (views_trend_index < OPP_LOW_VIEWS_TREND_FACTOR) & (f_bl.views >= OPP_BASELINE_MIN_VIEWS)

    v2c_level_index = f_ev.view_to_cart_rate / f_ev["category_v2c"].replace(0, np.nan)
    flag_v2c_bad = (v2c_level_index < OPP_LOW_V2C_FACTOR) & (f_ev.views >= med_views)

    c2p_level_index = f_ev.cart_to_purchase_rate / f_ev["category_baseline_purchase_rate"].replace(0, np.nan)
    flag_c2p_bad = (c2p_level_index < OPP_LOW_FACTOR) & (f_ev.adds >= adds_floor)

    c2p_trend_index = f_ev.cart_to_purchase_rate / f_bl.cart_to_purchase_rate.replace(0, np.nan)
    flag_c2p_trend_bad = (c2p_trend_index < OPP_LOW_FACTOR) & (f_bl.adds >= OPP_BASELINE_MIN_ADDS)

    signals_bad = (flag_views_bad.astype(int) + flag_v2c_bad.astype(int)
                   + flag_c2p_bad.astype(int) + flag_c2p_trend_bad.astype(int))

    rows = []
    for sku_id, r in f_ev.iterrows():
        v2c, c2p = r.view_to_cart_rate, r.cart_to_purchase_rate
        cat_c2p, cat_v2c = r.category_baseline_purchase_rate, r["category_v2c"]
        b = f_bl.loc[sku_id]
        n_bad = int(signals_bad.loc[sku_id])
        s_v2c_bad, s_c2p_bad = bool(flag_v2c_bad.loc[sku_id]), bool(flag_c2p_bad.loc[sku_id])
        s_c2p_trend_bad = bool(flag_c2p_trend_bad.loc[sku_id])
        label, value = None, 0.0
        if r.stock_status == "out_of_stock" and (r.views >= med_views or r.adds >= med_adds):
            label = "replenish"
            value = r.adds * max(c2p if pd.notna(c2p) else 0.0, cat_c2p if pd.notna(cat_c2p) else 0.0) / 100 * aov
        elif (s_c2p_trend_bad and n_bad >= OPP_MIN_SIGNALS_BAD and b.adds >= OPP_BASELINE_MIN_ADDS
              and pd.notna(c2p) and pd.notna(cat_c2p) and c2p >= cat_c2p and pd.notna(b.cart_to_purchase_rate)):
            label = "recover"
            value = r.adds * max(b.cart_to_purchase_rate - c2p, 0.0) / 100 * aov
        elif s_c2p_bad and n_bad >= OPP_MIN_SIGNALS_BAD and r.adds >= adds_floor:
            label = "investigate_checkout_friction"
            value = r.adds * (cat_c2p - c2p) / 100 * aov
        elif s_v2c_bad and n_bad >= OPP_MIN_SIGNALS_BAD and r.views >= med_views:
            label = "improve_page_price_offer"
            value = r.views * (cat_v2c - v2c) / 100 * (cat_c2p if pd.notna(cat_c2p) else 0.0) / 100 * aov
        elif (not s_v2c_bad and not s_c2p_bad and pd.notna(c2p) and pd.notna(cat_c2p) and c2p >= cat_c2p
              and r.adds >= adds_floor and r.entry_sessions < OPP_LOW_EXPOSURE_FACTOR * med_entry):
            label = "promote"
            value = (med_entry - r.entry_sessions) * (v2c if pd.notna(v2c) else 0.0) / 100 * c2p / 100 * aov
        if label is None:
            continue
        rows.append({
            "sku_id": sku_id, "category": r.category, "opportunity": label,
            "opportunity_inr": float(max(value, 0.0)),
            "signals_bad": n_bad,
            "views_trend_index": float(views_trend_index.loc[sku_id]) if pd.notna(views_trend_index.loc[sku_id]) else 0.0,
            "v2c_level_index": float(v2c_level_index.loc[sku_id]) if pd.notna(v2c_level_index.loc[sku_id]) else 0.0,
            "c2p_level_index": float(c2p_level_index.loc[sku_id]) if pd.notna(c2p_level_index.loc[sku_id]) else 0.0,
            "c2p_trend_index": float(c2p_trend_index.loc[sku_id]) if pd.notna(c2p_trend_index.loc[sku_id]) else 0.0,
        })
    return pd.DataFrame(rows, columns=["sku_id", "category", "opportunity", "opportunity_inr", "signals_bad",
                                        "views_trend_index", "v2c_level_index", "c2p_level_index", "c2p_trend_index"])


# ── Search — post-search BEHAVIOR + real SUGGESTION clicks (never results-page CTR) ──
# Mirrors gen_web_flow.py's ZERO_RESULT_QUERIES exactly — the generator has no
# other zero-result signal for these dummy searches, so this list IS the
# ground truth being read back, not a second guess at it.
# Two kinds of click claim, kept apart on purpose: search_suggestion_ctr reads
# the AUTOCOMPLETE impression/click columns the generator now writes on
# search_submitted rows (2026-09-03) — a real, narrow claim. A results-PAGE
# click-through is still not captured anywhere in this dataset, so the
# post-search rates below stay named for the behaviour they measure.
_ZERO_RESULT_QUERIES = {"airpods case", "phone charger", "laptop sleeve", "wireless mouse",
                        "sunglasses", "wallet men", "perfume", "watch strap"}


_SEARCH_COLS = ["event_date", "event_name", "munim_session_id", "search_query", "occurred_at",
                "suggestions_shown", "suggestion_clicked"]


def _search_funnel_frame(filters, date_range) -> pd.DataFrame:
    """Per-query search funnel using what a session actually did AFTER
    searching, not click data we don't have. Deliberately named
    'post_search_view_rate', never 'CTR' or 'result CTR' — without
    result-impression/click events, there is no way to prove the visitor
    clicked a SEARCH RESULT specifically vs navigated there another way;
    calling it CTR would claim evidence this dataset doesn't have.

    The search_query filter is applied AFTER aggregation on the per-query
    summary (see _search_funnel_window_frame), so it is deliberately not part
    of the cache key: one window frame serves every filter variant. Before
    7-Sep the Act Now summary built the same 30-day frame twice per request
    — once bare, once for its single query."""
    return _eq_filter(_search_funnel_window_frame(date_range), filters)


_POST_SEARCH_EVENTS = ("product_view", "add_to_cart", "purchase")
_SUGGESTION_COLS = ("suggestions_shown", "suggestion_clicked")


def _search_parts_pandas(window: pd.DataFrame) -> tuple:
    """`(agg, post, sugg)` for one already-sliced event window — the three
    groupby results every search frame is assembled from.

    `agg` is per-query searches/search_sessions/zero_result_searches. `post`
    and `sugg` map an event name / a suggestion column to a per-query session
    count, and a query with NONE of them is ABSENT from that Series rather
    than present with a zero — which is what makes the assembler's
    `reindex(...).fillna(0)` the thing that decides int64 vs float64. Both
    engines therefore have to leave the zeros out; see `_search_parts_sql`."""
    searches = window[window.event_name == "search_submitted"][
        ["munim_session_id", "search_query", "occurred_at", "suggestions_shown", "suggestion_clicked"]].copy()
    searches["is_zero_result"] = searches.search_query.isin(_ZERO_RESULT_QUERIES)

    later = window[window.event_name.isin(list(_POST_SEARCH_EVENTS))][
        ["munim_session_id", "event_name", "occurred_at"]].rename(columns={"occurred_at": "later_at"})
    merged = searches[["munim_session_id", "search_query", "occurred_at"]].merge(later, on="munim_session_id", how="left")
    merged = merged[merged.later_at.isna() | (merged.later_at > merged.occurred_at)]

    def post_search_sessions(event_name: str) -> pd.Series:
        sub = merged[merged.event_name == event_name].drop_duplicates(["search_query", "munim_session_id"])
        return sub.groupby("search_query").size()

    def suggestion_sessions(col: str) -> pd.Series:
        # session grain, like every other column here — a session that searched
        # the same query twice and saw suggestions both times counts once
        sub = searches[searches[col] == 1].drop_duplicates(["search_query", "munim_session_id"])
        return sub.groupby("search_query").size()

    agg = searches.groupby("search_query").agg(
        searches=("occurred_at", "count"),
        search_sessions=("munim_session_id", "nunique"),
        zero_result_searches=("is_zero_result", "sum"),
    ).reset_index().set_index("search_query")
    return (agg,
            {e: post_search_sessions(e) for e in _POST_SEARCH_EVENTS},
            {c: suggestion_sessions(c) for c in _SUGGESTION_COLS})


def _search_parts_sql(start: str, end: str, end_exclusive: bool) -> "tuple | None":
    """The same `(agg, post, sugg)` from one scan of the Parquet file, or None
    to mean "run the pandas path".

    The post-search test is `∃ a later event of this kind in the session,
    AFTER the search` — a merge on SESSION only, never on query, because
    product_view/add_to_cart/purchase rows carry no search_query at all. So
    `max(occurred_at) > min(search occurred_at)` per (session, event) against
    per (query, session) is the same existence test as the row-level join
    pandas does, at a fraction of its width: `∃ t2 > t` is `max(t2) > min(t)`.

    Zero rows are left OUT of `post` and `sugg`, matching a groupby — see
    `_search_parts_pandas`."""
    src = _parquet("fact_web_event")
    zero = sorted(_ZERO_RESULT_QUERIES)
    events = ", ".join("?" * len(_POST_SEARCH_EVENTS))
    try:
        out = engine.run_sql(f"""
            WITH win AS (
                SELECT munim_session_id, event_name, search_query, occurred_at,
                       suggestions_shown, suggestion_clicked
                FROM read_parquet({src})
                WHERE event_date >= CAST(? AS DATE)
                  AND event_date {'<' if end_exclusive else '<='} CAST(? AS DATE)
            ),
            s AS (SELECT * FROM win WHERE event_name = 'search_submitted'),
            qs AS (
                SELECT search_query, munim_session_id, min(occurred_at) AS first_search
                FROM s GROUP BY 1, 2
            ),
            later AS (
                SELECT munim_session_id, event_name, max(occurred_at) AS last_at
                FROM win WHERE event_name IN ({events}) GROUP BY 1, 2
            ),
            post AS (
                SELECT qs.search_query AS search_query, later.event_name AS event_name,
                       count(*) AS n
                FROM qs JOIN later USING (munim_session_id)
                WHERE later.last_at > qs.first_search
                GROUP BY 1, 2
            ),
            agg AS (
                SELECT search_query,
                       count(occurred_at) AS searches,
                       count(DISTINCT munim_session_id) AS search_sessions,
                       CAST(count(*) FILTER (
                            WHERE search_query IN ({', '.join('?' * len(zero))})) AS BIGINT)
                            AS zero_result_searches
                FROM s GROUP BY 1
            ),
            sugg AS (
                SELECT search_query,
                       count(DISTINCT munim_session_id) FILTER (WHERE suggestions_shown = 1)
                            AS suggestions_shown,
                       count(DISTINCT munim_session_id) FILTER (WHERE suggestion_clicked = 1)
                            AS suggestion_clicked
                FROM s GROUP BY 1
            )
            SELECT agg.search_query AS search_query, agg.searches AS searches,
                   agg.search_sessions AS search_sessions,
                   agg.zero_result_searches AS zero_result_searches,
                   sugg.suggestions_shown AS suggestions_shown,
                   sugg.suggestion_clicked AS suggestion_clicked,
                   {', '.join(f"coalesce(max(post.n) FILTER (WHERE post.event_name = ?), 0)"
                              f" AS {engine.quote_ident(e)}" for e in _POST_SEARCH_EVENTS)}
            FROM agg JOIN sugg USING (search_query)
                     LEFT JOIN post USING (search_query)
            GROUP BY 1, 2, 3, 4, 5, 6
            ORDER BY 1
        """, [start, end, *_POST_SEARCH_EVENTS, *zero, *_POST_SEARCH_EVENTS])
    except Exception as e:
        _sql_failed("search funnel parts", e)
    out = _compact_duck_frame(out).set_index("search_query")
    # Back to groupby shape: a query with no post-search views (or no
    # suggestion impressions) must be MISSING from that Series, not zero —
    # the assembler's reindex/fillna is what turns it into 0, and doing it on
    # the wrong side is what makes an int64 column come back float64.
    return (out[["searches", "search_sessions", "zero_result_searches"]],
            {e: out[e][out[e] > 0] for e in _POST_SEARCH_EVENTS},
            {c: out[c][out[c] > 0] for c in _SUGGESTION_COLS})


def _search_funnel_assemble(agg: pd.DataFrame, post: dict, sugg: dict) -> pd.DataFrame:
    """agg + the two session-count families → the per-query search funnel.
    The arithmetic lives here once, shared by both engines and by both
    windows, so a rate can never be defined twice."""
    out = agg
    out["post_search_view_sessions"] = post["product_view"].reindex(out.index).fillna(0)
    out["post_search_cart_sessions"] = post["add_to_cart"].reindex(out.index).fillna(0)
    out["post_search_purchase_sessions"] = post["purchase"].reindex(out.index).fillna(0)
    # Autocomplete impressions/clicks — REAL columns on search_submitted rows
    # (generator round 2026-09-03), not inferred from later behaviour.
    out["suggestion_shown_sessions"] = sugg["suggestions_shown"].reindex(out.index).fillna(0)
    out["suggestion_click_sessions"] = sugg["suggestion_clicked"].reindex(out.index).fillna(0)

    out["zero_result_rate_pct"] = out.zero_result_searches / out.searches * 100
    out["post_search_view_rate_pct"] = out.post_search_view_sessions / out.search_sessions * 100
    out["search_to_cart_rate_pct"] = out.post_search_cart_sessions / out.search_sessions * 100
    out["search_to_purchase_rate_pct"] = out.post_search_purchase_sessions / out.search_sessions * 100
    out["suggestion_ctr_pct"] = out.suggestion_click_sessions / out.suggestion_shown_sessions.replace(0, np.nan) * 100
    # post-search cart → purchase: of the sessions that carted after this
    # query, how many bought — the stage search_query_diagnosis reads to
    # separate a checkout problem from a search problem.
    out["post_search_cart_to_purchase_rate_pct"] = (
        out.post_search_purchase_sessions / out.post_search_cart_sessions.replace(0, np.nan) * 100)
    return out.reset_index()


@_cached_frame(file_sources=("fact_web_event",))
def _search_funnel_window_frame(date_range) -> pd.DataFrame:
    """_search_funnel_frame's cached, unfiltered body for one trailing
    lastNDays window ending at the latest tracked date."""
    latest = _fact_web_event_latest_date()
    n = int((date_range or {}).get("lastNDays") or 7)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    parts = _search_parts_sql(start, latest, end_exclusive=False)
    return _search_funnel_assemble(*parts)


def search_query_sessions(dimension=None, filters=None, date_range=None):
    """COUNT of distinct sessions that searched this query in the window —
    session grain, deduped (drop_duplicates on search_query ×
    munim_session_id, same convention _search_funnel_frame uses throughout).
    This IS the denominator search_to_cart_rate / search_to_purchase_rate /
    search_post_search_view_rate all divide by, so a query's volume figure
    and its rate figures can never drift apart. Additive — a category or
    'all queries' rollup would be honest, but only search_query is exposed
    for now since that's the only grouping the Search tile needs.
    date_range.lastNDays sets the window (default 7, same as the other
    search_* metrics)."""
    guard_dims(dimension, {"search_query"}, "search_query_sessions")
    guard_filters(filters, {"search_query"}, "search_query_sessions")
    df = _search_funnel_frame(filters, date_range)
    return _emit(df, "search_sessions", dimension)


def search_post_search_view_rate(dimension=None, filters=None, date_range=None):
    """% of a query's search SESSIONS where a product_view happened
    afterward in the same session. NOT a results-page click-through rate —
    see the section note; for the autocomplete click rate, which IS
    measured, use search_suggestion_ctr. With no dimension, the rate across
    the queries in scope: SUM(post-search view sessions) / SUM(search
    sessions) × 100 — the denominator is search_query_sessions' own
    ungrouped figure, so a session that searched two queries counts once
    under each, there as here."""
    guard_dims(dimension, {"search_query"}, "search_post_search_view_rate")
    guard_filters(filters, {"search_query"}, "search_post_search_view_rate")
    df = _search_funnel_frame(filters, date_range)
    return _emit_ratio(df, "post_search_view_sessions", "search_sessions", dimension,
                       metric="search_post_search_view_rate")


def search_to_cart_rate(dimension=None, filters=None, date_range=None):
    """% of a query's search sessions that added to cart afterward, same
    session. No dimension = the rate across the queries in scope, recomputed
    from the summed counts (see search_post_search_view_rate)."""
    guard_dims(dimension, {"search_query"}, "search_to_cart_rate")
    guard_filters(filters, {"search_query"}, "search_to_cart_rate")
    df = _search_funnel_frame(filters, date_range)
    return _emit_ratio(df, "post_search_cart_sessions", "search_sessions", dimension,
                       metric="search_to_cart_rate")


def search_to_purchase_rate(dimension=None, filters=None, date_range=None):
    """% of a query's search sessions that purchased afterward, same
    session. No dimension = the rate across the queries in scope, recomputed
    from the summed counts (see search_post_search_view_rate)."""
    guard_dims(dimension, {"search_query"}, "search_to_purchase_rate")
    guard_filters(filters, {"search_query"}, "search_to_purchase_rate")
    df = _search_funnel_frame(filters, date_range)
    return _emit_ratio(df, "post_search_purchase_sessions", "search_sessions", dimension,
                       metric="search_to_purchase_rate")


def _search_baseline_window(date_range) -> tuple:
    """`(start, baseline_start)` for search_revenue_exposure: the evidence
    window's own start, and the start of the trailing BASELINE_TRAILING_DAYS
    that end the day before it. Named so the parity harness can probe
    `_search_baseline_frame` on the pairs the metric actually resolves,
    rather than on invented dates."""
    latest = _fact_web_event_latest_date()
    n = int((date_range or {}).get("lastNDays") or 7)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    return (start, (pd.Timestamp(start) - pd.Timedelta(days=BASELINE_TRAILING_DAYS)).date().isoformat())


def search_revenue_exposure(dimension=None, filters=None, date_range=None):
    """Counterfactual, same discipline as funnel_revenue_exposure: this
    query's search-to-purchase rate gap vs a trailing 28-day baseline for the
    SAME query, × search sessions in the window, × baseline AOV. Positive
    only. ESTIMATE, not guaranteed lost revenue."""
    guard_dims(dimension, {"search_query"}, "search_revenue_exposure")
    guard_filters(filters, {"search_query"}, "search_revenue_exposure")
    start, baseline_start = _search_baseline_window(date_range)

    recent = _search_funnel_frame(filters, date_range).set_index("search_query")
    # Same fix as _search_funnel_frame: date-window only here, filter (by
    # search_query) AFTER _search_funnel_frame_for_window aggregates — that
    # window mixes search_submitted rows (which have a search_query) with
    # product_view/add_to_cart/purchase rows (which don't), so filtering
    # the raw rows first would wipe out every later-event row again.
    prior_raw = _search_baseline_frame(start, baseline_start)  # search_query is a column here
    prior = _eq_filter(prior_raw, filters).set_index("search_query").reindex(recent.index).fillna(0)

    aov = _fol_aov(_fol_window_totals(baseline_start, start, end_exclusive=True))

    rows = []
    for q in recent.index:
        actual_rate = float(recent.loc[q, "search_to_purchase_rate_pct"])
        baseline_rate = float(prior.loc[q, "search_to_purchase_rate_pct"])
        gap = max(baseline_rate - actual_rate, 0.0)
        lost_purchases = gap / 100 * float(recent.loc[q, "search_sessions"])
        rows.append({"search_query": q, "revenue_exposure_inr": lost_purchases * aov})
    return _emit(pd.DataFrame(rows), "revenue_exposure_inr", dimension)


@_cached_frame(file_sources=("fact_web_event",))
def _search_baseline_frame(start: str, baseline_start: str) -> pd.DataFrame:
    """search_revenue_exposure's trailing-baseline per-query funnel over
    [baseline_start, start) — the 28 days before the evidence window —
    UNFILTERED (the search_query filter is applied after, on this summary),
    so one build serves every filter/dimension variant. It was recomputed on
    every call (~0.9s, the entire warm cost of the metric, measured 7-Sep)
    although nothing in it varies with the filter or the dimension; the Act
    Now summary alone calls the metric twice per request with the same
    window. One base-frame slice (from baseline_start) rather than
    v3.get_table()'s full-table decode, as before."""
    parts = _search_parts_sql(baseline_start, start, end_exclusive=True)
    return _search_funnel_frame_for_window(parts).reset_index()


def _search_funnel_frame_for_window(parts: tuple) -> pd.DataFrame:
    """The three columns search_revenue_exposure's baseline needs, from the
    same `(agg, post, sugg)` `_search_funnel_window_frame` is built from — so
    the baseline window (which doesn't end at 'latest') reuses the identical
    definitions of search_sessions and post-search purchases rather than a
    second copy of them. Only the columns differ, never the arithmetic."""
    agg, post, _ = parts
    out = agg[["search_sessions"]]
    out["post_search_purchase_sessions"] = post["purchase"].reindex(out.index).fillna(0)
    out["search_to_purchase_rate_pct"] = out.post_search_purchase_sessions / out.search_sessions * 100
    return out


def search_suggestion_ctr(dimension=None, filters=None, date_range=None):
    """SUGGESTION (autocomplete) click-through: sessions that clicked a
    suggestion ÷ sessions that were shown suggestions × 100, per query — read
    from the suggestions_shown / suggestion_clicked columns on search_submitted
    rows. This is specifically the autocomplete dropdown; it says nothing about
    whether a RESULTS-PAGE listing was clicked (not captured in this dataset —
    see search_post_search_view_rate for the behavioural proxy). A query whose
    searches never showed suggestions has no CTR (dropped), not 0. With no
    dimension, the CTR across the queries in scope: SUM(sessions that
    clicked) / SUM(sessions shown suggestions) × 100."""
    guard_dims(dimension, {"search_query"}, "search_suggestion_ctr")
    guard_filters(filters, {"search_query"}, "search_suggestion_ctr")
    df = _search_funnel_frame(filters, date_range)
    return _emit_ratio(df, "suggestion_click_sessions", "suggestion_shown_sessions", dimension,
                       drop_undefined=True, metric="search_suggestion_ctr")


# search_query_diagnosis codes — the numeric value _emit carries; the label is
# the 'diagnosis' dimension. Order = the stage the funnel first breaks at.
_SEARCH_DIAGNOSIS = {
    0: "performing_well",
    1: "assortment_relevance_gap",          # zero-result rate high — nothing to show
    2: "suggestions_relevance_problem",     # results shown, suggestion CTR low
    3: "product_pricing_proposition_problem",  # suggestions clicked, search→cart low
    4: "checkout_payment_problem",          # carted fine, post-search cart→purchase low
    5: "insufficient_evidence",             # too few search sessions in the window to judge
}
_SEARCH_DIAGNOSIS_CODE = {v: k for k, v in _SEARCH_DIAGNOSIS.items()}
SEARCH_DIAGNOSIS_MIN_SESSIONS = 30       # evidence floor per query, per window
SEARCH_DIAGNOSIS_ZERO_RESULT_PCT = 50.0  # ≥ this share of zero-result searches → code 1
SEARCH_DIAGNOSIS_LOW_FACTOR = 0.75       # "low" = below 0.75 × the population median for that stage


@_cached_frame(file_sources=("fact_web_event",))  # via _search_funnel_frame(None, date_range)
def _search_diagnosis_frame(filters, date_range) -> pd.DataFrame:
    """Per-query classification, in the user's own stage order: the FIRST
    stage that fails names the problem. Thresholds are relative to the
    population of queries clearing the evidence floor in the SAME window (so
    'low' means low for this store, this week — not an external benchmark):

      zero_result_rate_pct ≥ 50                          → 1 assortment/relevance gap
      suggestion_ctr_pct < 0.75 × median                 → 2 suggestions/relevance problem
      search_to_cart_rate_pct < 0.75 × median            → 3 product/pricing/proposition
      post_search_cart_to_purchase_rate_pct < 0.75 × median → 4 checkout/payment, not search
      otherwise                                          → 0 performing well
      search_sessions < 30                               → 5 insufficient evidence

    Medians are computed BEFORE the search_query filter is applied — a
    single-query call must still be judged against the whole population,
    not against itself (filter-after-aggregate, same discipline as
    _search_funnel_frame)."""
    df = _search_funnel_frame(None, date_range)
    pool = df[df.search_sessions >= SEARCH_DIAGNOSIS_MIN_SESSIONS]
    med_ctr = float(pool.suggestion_ctr_pct.median()) if len(pool) else np.nan
    med_cart = float(pool.search_to_cart_rate_pct.median()) if len(pool) else np.nan
    med_c2p = float(pool.post_search_cart_to_purchase_rate_pct.median()) if len(pool) else np.nan
    f = SEARCH_DIAGNOSIS_LOW_FACTOR
    code = np.select(
        [
            df.search_sessions < SEARCH_DIAGNOSIS_MIN_SESSIONS,
            df.zero_result_rate_pct >= SEARCH_DIAGNOSIS_ZERO_RESULT_PCT,
            df.suggestion_ctr_pct < f * med_ctr,
            df.search_to_cart_rate_pct < f * med_cart,
            df.post_search_cart_to_purchase_rate_pct < f * med_c2p,
        ],
        [5, 1, 2, 3, 4],
        default=0,
    )
    df = df.assign(diagnosis_code=code.astype(int))
    df["diagnosis"] = df.diagnosis_code.map(_SEARCH_DIAGNOSIS)
    df["queries"] = 1
    diag_filter = [f_ for f_ in (filters or []) if f_.get("column") == "diagnosis"]
    for f_ in diag_filter:
        vals = f_["value"] if isinstance(f_["value"], list) else [f_["value"]]
        bad = [v for v in vals if v not in _SEARCH_DIAGNOSIS_CODE]
        if bad:
            raise MetricUnsupported(
                f"search_query_diagnosis: unknown diagnosis {bad[0]!r} (supported: {', '.join(_SEARCH_DIAGNOSIS.values())})"
            )
    return _eq_filter(df, filters)


def search_query_diagnosis(dimension=None, filters=None, date_range=None):
    """Per-query search diagnosis. dimension=['search_query'] (optionally with
    'diagnosis' alongside, to carry the label) returns the numeric CODE per
    query — 0 performing_well, 1 assortment_relevance_gap, 2
    suggestions_relevance_problem, 3 product_pricing_proposition_problem, 4
    checkout_payment_problem, 5 insufficient_evidence (see
    _search_diagnosis_frame for the exact rules). dimension=['diagnosis'] alone
    instead returns the COUNT of queries in each bucket (summing codes across
    queries would be meaningless, so the value switches to a count there).
    Filter by search_query and/or diagnosis (label). ₹ opportunity per query
    is search_revenue_exposure — not duplicated here."""
    dims = guard_dims(dimension, {"search_query", "diagnosis"}, "search_query_diagnosis")
    guard_filters(filters, {"search_query", "diagnosis"}, "search_query_diagnosis")
    df = _search_diagnosis_frame(filters, date_range)
    if "search_query" in dims:
        return _emit(df, "diagnosis_code", dims)
    if dims:  # ['diagnosis'] — a composition count
        return _emit(df, "queries", dims)
    if len(df) == 1:  # one query (filtered) — its code, not a sum of codes
        return float(df.diagnosis_code.iloc[0])
    raise MetricUnsupported(
        "search_query_diagnosis needs dimension=['search_query'] (code per query), "
        "dimension=['diagnosis'] (queries per bucket), or a single search_query filter"
    )


# ── Technical experience: browser/os, page load, interaction latency, errors ─────
# All read from fact_web_event's own nullable columns (2026-09-02 generator
# round) — browser/os are session-constant, page_load_ms is per event,
# interaction_latency_ms is only populated on add_to_cart/checkout_start/
# payment_attempt, had_error is a 0/1 int per event.
_TECH_SEGMENTS = {"device_type", "browser", "os", "utm_source"}
_TECH_COLS = ["event_name", "event_date", "munim_session_id", "device_type", "browser", "os",
              "utm_source", "page_type", "page_load_ms", "interaction_latency_ms", "had_error"]


def _event_window(fwe: pd.DataFrame, date_range, default_days: int | None = None) -> pd.DataFrame:
    """Trailing lastNDays window ending at the latest tracked date; no
    date_range and no default = the whole 120-day Pixel window. Callers pass
    a column-narrowed frame — every slice/assign below copies, and copying
    all ~18 columns of 3.5M rows is what ran the service out of memory."""
    ed = fwe.event_date.astype(str)
    n = (date_range or {}).get("lastNDays") or default_days
    if not n:
        return fwe
    latest = ed.max()
    start = (pd.Timestamp(latest) - pd.Timedelta(days=int(n) - 1)).date().isoformat()
    return fwe[(ed >= start) & (ed <= latest)]


def _percentile_key(filters, metric: str) -> float:
    pct_key = next((f["value"] for f in (filters or []) if f.get("column") == "percentile"), "p75")
    if pct_key not in _PERCENTILES:
        raise MetricUnsupported(f"{metric}: unknown percentile {pct_key!r} (supported: {', '.join(_PERCENTILES)})")
    return _PERCENTILES[pct_key]


def _fwe_sql_where(date_range, filters, extra: "str | None" = None) -> tuple:
    """`(where-clause, params)` for a trailing-lastNDays window plus
    `_eq_filter`'s own eq/in filters over fact_web_event — the SQL twin of
    `_windowed_web_event_frame` followed by `_eq_filter`.

    `<= latest` is deliberately not emitted: `latest` IS the table's maximum
    event_date, so the pandas mask's upper bound never excludes a row, and a
    bare `>=` is what lets the Parquet reader skip whole row groups."""
    parts, params = [], []
    n = (date_range or {}).get("lastNDays")
    if n:
        latest = _fact_web_event_latest_date()
        start = (pd.Timestamp(latest) - pd.Timedelta(days=int(n) - 1)).date().isoformat()
        parts.append("event_date >= CAST(? AS DATE)")
        params.append(start)
    frag, fparams = _sql_eq_where(filters)
    if frag:
        parts.append(frag)
        params.extend(fparams)
    if extra:
        parts.append(extra)
    return (" AND ".join(parts) or "1 = 1", params)


def _quantile_metric_sql(value_col: str, q: float, dims, filters, date_range, not_null: bool):
    """`_quantile_metric` as one aggregate over the Parquet file, or None to
    mean "run the pandas path".

    DuckDB's `quantile_cont` and pandas' `Series.quantile` agree BIT for bit
    on this data — verified 8-Sep over all 120 days of page_load_ms (p75) and
    interaction_latency_ms (median), max difference exactly 0.0 — which is
    what makes this safe for route bodies that ship the raw float.

    `not_null` reproduces the interaction-latency metric's pre-filter: pandas
    drops the null rows BEFORE grouping, so a segment with no measured latency
    is absent from the result rather than present with a null.

    `CAST(? AS DOUBLE)`, not a bare `?`: DuckDB binds an untyped parameter as
    VARCHAR and `quantile_cont(BIGINT, VARCHAR)` matches no overload, so the
    first cut of this helper raised on EVERY call and fell silently back to
    pandas — passing the parity gate by never running.

    The group columns get an `IS NOT NULL` the way `_funnel_counts_sql`'s
    segment does: a pandas groupby drops NaN keys, SQL would hand back a NULL
    group. None of the six declared segment columns carries a null today; the
    guard is the definition, not a patch for one that does."""
    src = _parquet("fact_web_event")
    cols = [engine.quote_ident(d) for d in (dims or [])]
    extra = [f"{engine.quote_ident(value_col)} IS NOT NULL"] if not_null else []
    extra.extend(f"{c} IS NOT NULL" for c in cols)
    where, params = _fwe_sql_where(date_range, filters, " AND ".join(extra) or None)
    select = ", ".join([*cols, "count(*) AS n",
                        f"quantile_cont({engine.quote_ident(value_col)}, CAST(? AS DOUBLE)) AS value"])
    group = (f"GROUP BY {', '.join(str(i + 1) for i in range(len(cols)))}"
             f" ORDER BY {', '.join(str(i + 1) for i in range(len(cols)))}") if cols else ""
    try:
        # The quantile binding goes FIRST: DuckDB numbers `?` by position in
        # the statement text, and this one sits in the SELECT list, ahead of
        # every WHERE-clause parameter.
        out = engine.run_sql(f"SELECT {select} FROM read_parquet({src}) WHERE {where} {group}",
                             [float(q), *params])
    except Exception as e:
        _sql_failed(f"{value_col} quantile", e)
    if not dims:
        row = out.iloc[0]
        return float(row["value"]) if int(row["n"]) else 0.0
    return [{**{d: r[d] for d in dims}, "value": float(r["value"])} for _, r in out.iterrows()]


def _quantile_metric(df: pd.DataFrame, value_col: str, q: float, dims):
    """Grouped/ungrouped quantile — same shape site_probe_percentile emits.
    A quantile is never summed, so this deliberately bypasses _emit."""
    if dims:
        g = df.groupby(list(dims))[value_col].quantile(q).reset_index()
        return [{**{d: r[d] for d in dims}, "value": float(r[value_col])} for _, r in g.iterrows()]
    return float(df[value_col].quantile(q)) if len(df) else 0.0


def _rate_rows(df: pd.DataFrame, dims, num_mask: pd.Series, scale: float = 100.0) -> pd.DataFrame:
    """One row per group: (rows where num_mask) / (rows in group) × scale —
    computed per group, never a sum of per-row rates (see the inventory.py
    working-capital note on re-running ratios per slice)."""
    d = df.assign(__num=num_mask.astype(float), __den=1.0)
    if dims:
        g = d.groupby(list(dims), as_index=False)[["__num", "__den"]].sum()
    else:
        g = pd.DataFrame({"__num": [d["__num"].sum()], "__den": [d["__den"].sum()]})
    g["value"] = np.where(g["__den"] > 0, g["__num"] / g["__den"].replace(0, np.nan) * scale, 0.0)
    return g


def mobile_page_load_percentile(dimension=None, filters=None, date_range=None):
    """page_load_ms QUANTILE (median/p75/p95 via filters=[{column:'percentile',
    value:...}], default p75) — never the average, same reason as
    site_probe_percentile. Covers every device unless filtered (the 'mobile_'
    prefix names the domain, not a baked-in device filter); dimension=['browser'|
    'os'|'device_type'|'utm_source'] finds the slowest segment by comparison.
    date_range.lastNDays narrows the window (default: whole tracked window)."""
    dims = guard_dims(dimension, _TECH_SEGMENTS | {"event_name", "page_type"}, "mobile_page_load_percentile")
    guard_filters(filters, _TECH_SEGMENTS | {"event_name", "page_type", "percentile"}, "mobile_page_load_percentile")
    q = _percentile_key(filters, "mobile_page_load_percentile")
    seg_filters = [f for f in (filters or []) if f.get("column") != "percentile"]
    from_sql = _quantile_metric_sql("page_load_ms", q, dims, seg_filters, date_range, not_null=False)
    return from_sql


def mobile_interaction_latency_percentile(dimension=None, filters=None, date_range=None):
    """interaction_latency_ms QUANTILE over the rows that carry it — the
    'did something happen when I tapped' moments (add_to_cart, checkout_start,
    payment_attempt); every other event is null here and is excluded, not
    read as 0. Same percentile filter / dimensions as mobile_page_load_percentile."""
    dims = guard_dims(dimension, _TECH_SEGMENTS | {"event_name"}, "mobile_interaction_latency_percentile")
    guard_filters(filters, _TECH_SEGMENTS | {"event_name", "percentile"}, "mobile_interaction_latency_percentile")
    q = _percentile_key(filters, "mobile_interaction_latency_percentile")
    seg_filters = [f for f in (filters or []) if f.get("column") != "percentile"]
    from_sql = _quantile_metric_sql("interaction_latency_ms", q, dims, seg_filters, date_range, not_null=True)
    return from_sql


_ERROR_SESSION_FIRST_COLS = ("event_date", "device_type", "browser", "os", "utm_source")


def _error_session_frame_sql(filters, date_range) -> "pd.DataFrame | None":
    """`_error_session_frame` as one GROUP BY over the Parquet file, or None
    to mean "run the pandas path".

    `arg_min(col, file_row_number)` is pandas' `("col", "first")` spelled
    exactly: the value on the session's FIRST row in file order. These
    attributes are session-constant (and a session never spans midnight in
    this dataset — see the pandas body), so `min()` would give the same
    answer today; reproducing the definition rather than the coincidence is
    what keeps the two engines from drifting if that ever stops being true.

    The had_error FILTER stays with the caller: pandas applies it AFTER the
    aggregation, on the session summary, and moving it into a HAVING would be
    the same answer by a different route for no gain."""
    src = _parquet("fact_web_event")
    seg_filters = [f for f in (filters or []) if f.get("column") != "had_error"]
    where, params = _fwe_sql_where(date_range, seg_filters)
    firsts = ",\n               ".join(
        f"arg_min({'CAST(event_date AS VARCHAR)' if c == 'event_date' else engine.quote_ident(c)}, rn)"
        f" AS {engine.quote_ident(c)}" for c in _ERROR_SESSION_FIRST_COLS)
    try:
        return _compact_duck_frame(engine.run_sql(f"""
            SELECT munim_session_id,
                   {firsts},
                   max(had_error) AS had_error,
                   CAST(max(CASE WHEN event_name = 'purchase' THEN 1 ELSE 0 END) AS BIGINT) AS purchased
            FROM (SELECT munim_session_id, event_date, device_type, browser, os, utm_source,
                         had_error, event_name, file_row_number AS rn
                  FROM read_parquet({src}, file_row_number=true) WHERE {where})
            GROUP BY 1
            ORDER BY 1
        """, params))
    except Exception as e:
        _sql_failed("error-session frame", e)


@_cached_frame(file_sources=("fact_web_event",))
def _error_session_frame(filters, date_range) -> pd.DataFrame:
    """One row per session: its constant segment attributes, had_error = 1 if
    ANY event in the session carried had_error=1, purchased = 1 if it fired a
    purchase event. Shared by the three error metrics below so 'a session with
    an error' means exactly one thing across all of them."""
    rows = _error_session_frame_sql(filters, date_range)
    return _eq_filter(rows, [f for f in (filters or []) if f.get("column") == "had_error"])


def mobile_error_session_rate(dimension=None, filters=None, date_range=None):
    """% of sessions with at least one had_error=1 event. Session grain, so a
    session with three failing taps counts once. Group by browser/os/device_type/
    utm_source to find where errors concentrate."""
    dims = guard_dims(dimension, _TECH_SEGMENTS, "mobile_error_session_rate")
    guard_filters(filters, _TECH_SEGMENTS, "mobile_error_session_rate")
    sess = _error_session_frame(filters, date_range)
    return _emit(_rate_rows(sess, dims, sess.had_error == 1), "value", dims)


def mobile_error_segment_conversion_rate(dimension=None, filters=None, date_range=None):
    """Conversion rate (purchasing sessions / sessions × 100) for sessions WITH
    an error vs WITHOUT — dimension=['had_error'] returns both rows (1 = had an
    error), or filters=[{column:'had_error', value:0|1}] picks one. ASSOCIATION
    only: a session that hit an error converted at this rate; nothing here
    proves the error caused the abandonment (same caveat product_journey_role
    carries)."""
    dims = guard_dims(dimension, _TECH_SEGMENTS | {"had_error"}, "mobile_error_segment_conversion_rate")
    guard_filters(filters, _TECH_SEGMENTS | {"had_error"}, "mobile_error_segment_conversion_rate")
    sess = _error_session_frame(filters, date_range)
    return _emit(_rate_rows(sess, dims, sess.purchased == 1), "value", dims)


def mobile_conversion_loss(dimension=None, filters=None, date_range=None):
    """conversion_rate(sessions WITHOUT an error) − conversion_rate(sessions
    WITH an error), in percentage points, per segment. Positive = error
    sessions convert worse. This is the 'conversion loss associated with poor
    experience' figure — an ASSOCIATION, computed per slice from the same
    session frame as mobile_error_segment_conversion_rate, never a difference
    of two separately-summed rates. Not a causal claim."""
    dims = guard_dims(dimension, _TECH_SEGMENTS, "mobile_conversion_loss")
    guard_filters(filters, _TECH_SEGMENTS, "mobile_conversion_loss")
    sess = _error_session_frame(filters, date_range)
    clean = _rate_rows(sess[sess.had_error == 0], dims, sess[sess.had_error == 0].purchased == 1)
    errored = _rate_rows(sess[sess.had_error == 1], dims, sess[sess.had_error == 1].purchased == 1)
    if dims:
        m = clean.merge(errored, on=list(dims), how="outer", suffixes=("_clean", "_err")).fillna({"value_clean": 0.0, "value_err": 0.0})
        m["value"] = m["value_clean"] - m["value_err"]
        return _emit(m, "value", dims)
    return float(clean["value"].iloc[0] - errored["value"].iloc[0])


# ── Payment funnel: gateway/method/failure reason, retries, exposure ─────────────
_PAYMENT_SEGMENTS = {"payment_gateway", "payment_method", "device_type", "browser", "os"}


_PAYMENT_ATTEMPT_COLS = ["event_id", "event_date", "munim_session_id", "payment_attempt_number",
                         "payment_gateway", "payment_method", "device_type", "browser", "os",
                         "occurred_at", "event_name", "failure_reason"]


def _payment_attempt_frame_sql(filters, date_range) -> "pd.DataFrame | None":
    """`_payment_attempt_frame` as one LEFT JOIN over the Parquet file, or
    None to mean "run the pandas path".

    `arg_min(failure_reason, rn)` is `drop_duplicates(["munim_session_id",
    "payment_attempt_number"])` spelled exactly — the reason on the FIRST
    purchase_failed row for that (session, attempt) in file order. The
    generator emits one per failed attempt, so the tie-break never fires
    today; reproducing the definition rather than the coincidence is what
    stops the two engines drifting if it ever does.

    `ORDER BY rn` because the pandas frame's row order IS the file's: a left
    merge keeps the left frame's order, and the left frame is a mask of the
    base frame. Nothing downstream reads that order — every consumer groups —
    but the builder fingerprint compares head and tail, and an order the two
    engines don't share is a difference waiting to surface in whatever reads
    the frame next.

    The segment filter is applied to the ATTEMPT rows after the join, where
    `_eq_filter` applies it, not to the window feeding the failure side."""
    src = _parquet("fact_web_event")
    seg_filters = [f for f in (filters or []) if f.get("column") != "failure_reason"]
    win_where, params = _fwe_sql_where(date_range, None)
    seg_frag, seg_params = _sql_eq_where(seg_filters, prefix="a.")
    try:
        out = engine.run_sql(f"""
            WITH win AS (
                SELECT event_id, CAST(event_date AS VARCHAR) AS event_date, munim_session_id,
                       payment_attempt_number, payment_gateway, payment_method,
                       device_type, browser, os, occurred_at, event_name, failure_reason,
                       file_row_number AS rn
                FROM read_parquet({src}, file_row_number=true) WHERE {win_where}
            ),
            failed AS (
                SELECT munim_session_id, payment_attempt_number,
                       arg_min(failure_reason, rn) AS failure_reason
                FROM win WHERE event_name = 'purchase_failed' GROUP BY 1, 2
            )
            SELECT a.event_id, a.event_date, a.munim_session_id, a.payment_attempt_number,
                   a.payment_gateway, a.payment_method, a.device_type, a.browser, a.os,
                   a.occurred_at, f.failure_reason,
                   CAST(CASE WHEN f.failure_reason IS NULL THEN 0 ELSE 1 END AS BIGINT) AS failed
            FROM win a
            LEFT JOIN failed f
                   ON a.munim_session_id = f.munim_session_id
                  AND a.payment_attempt_number IS NOT DISTINCT FROM f.payment_attempt_number
            WHERE a.event_name = 'payment_attempt'{' AND ' + seg_frag if seg_frag else ''}
            ORDER BY a.rn
        """, [*params, *seg_params])
    except Exception as e:
        _sql_failed("payment attempt frame", e)
    out = _compact_duck_frame(out)
    # The three columns _compact_duck_frame does not own: the file's pandas
    # metadata declares payment_attempt_number as the NULLABLE Int64 (see
    # engine.pandas_dtypes), occurred_at is datetime64[ns] out of the pyarrow
    # reader, and `failed` is `.astype(int)` of a bool.
    out["payment_attempt_number"] = out.payment_attempt_number.astype("Int64")
    out["occurred_at"] = out.occurred_at.astype("datetime64[ns]")
    out["failed"] = out.failed.astype("int64")
    return out


@_cached_frame(file_sources=("fact_web_event",))
def _payment_attempt_frame(filters, date_range) -> pd.DataFrame:
    """One row per payment ATTEMPT (payment_attempt event), with its outcome:
    failed = a purchase_failed event exists for the same session and
    payment_attempt_number (the generator emits exactly one per failed
    attempt), failure_reason from that event. Attempt grain, not session
    grain — a retrying session contributes two rows, and payment_method can
    differ between them (a retry may switch method); payment_gateway is
    constant per session."""
    from_sql = _payment_attempt_frame_sql(filters, date_range)
    return from_sql


def payment_failure_rate_by_segment(dimension=None, filters=None, date_range=None):
    """Failed payment attempts / all payment attempts × 100 (attempt grain).
    dimension=['payment_gateway'|'payment_method'|'device_type'|'browser'|'os']
    compares segments; dimension=['failure_reason'] splits the SAME overall
    failure rate by reason (each row = attempts failing for that reason / ALL
    attempts, so the rows sum to the overall rate — never 'share of failures',
    which would hide how many attempts failed at all). A failure_reason FILTER
    likewise keeps every attempt in the denominator."""
    dims = guard_dims(dimension, _PAYMENT_SEGMENTS | {"failure_reason"}, "payment_failure_rate_by_segment")
    guard_filters(filters, _PAYMENT_SEGMENTS | {"failure_reason"}, "payment_failure_rate_by_segment")
    j = _payment_attempt_frame(filters, date_range)
    reasons = next((f["value"] for f in (filters or []) if f.get("column") == "failure_reason"), None)
    num_mask = j.failed == 1
    if reasons is not None:
        num_mask &= j.failure_reason.isin(reasons if isinstance(reasons, list) else [reasons])
    if "failure_reason" in dims:
        other = [d for d in dims if d != "failure_reason"]
        den = j.groupby(other).size() if other else pd.Series({(): len(j)})
        num = j[num_mask].groupby(list(dims)).size().reset_index(name="__num")
        if other:
            num = num.merge(den.reset_index(name="__den"), on=other, how="left")
        else:
            num["__den"] = len(j)
        num["value"] = num["__num"] / num["__den"].replace(0, np.nan) * 100
        return _emit(num.fillna({"value": 0.0}), "value", dims)
    return _emit(_rate_rows(j, dims, num_mask), "value", dims)


def payment_revenue_exposure(dimension=None, filters=None, date_range=None):
    """Counterfactual for the payment_attempt → purchase step SPECIFICALLY, same
    discipline as funnel_revenue_exposure (whose checkout_to_purchase stage
    starts one step earlier, at checkout_start): sessions that attempted
    payment (actual) × max(baseline attempt-to-purchase rate − actual rate, 0)
    × baseline orders-per-purchasing-session × baseline AOV (fact_order_line,
    same trailing 28-day window). Positive only. An ESTIMATE of recoverable
    exposure, not guaranteed lost revenue. dimension=['payment_gateway'|
    'payment_method'|'device_type'] breaks it down per segment (each segment
    against ITS OWN baseline rate); a session is counted under every
    payment_method it attempted with, its purchase under the method that
    succeeded. date_range.lastNDays sets the window (default 1 day)."""
    dims = guard_dims(dimension, {"payment_gateway", "payment_method", "device_type"}, "payment_revenue_exposure")
    guard_filters(filters, {"payment_gateway", "payment_method", "device_type"}, "payment_revenue_exposure")
    seg = dims[0] if dims else None
    latest = _fact_web_event_latest_date()
    n = int((date_range or {}).get("lastNDays") or 1)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    baseline_start = (pd.Timestamp(start) - pd.Timedelta(days=BASELINE_TRAILING_DAYS)).date().isoformat()

    counts = _payment_exposure_counts_sql(seg, filters, start, latest, baseline_start)
    baseline = _fol_window_totals(baseline_start, start, end_exclusive=True)
    aov = _fol_aov(baseline)
    baseline_purchase_sessions = counts["baselinePurchaseSessions"]
    opps = (baseline["orders"] / baseline_purchase_sessions) if baseline_purchase_sessions else 1.0

    def rate(bought: int, attempted: int) -> float:
        return (bought / attempted) if attempted else 0.0

    rows = []
    for g, c in counts["groups"]:
        eligible = c["rAttempted"]
        lost_purchases = eligible * max(
            rate(c["pBought"], c["pAttempted"]) - rate(c["rBought"], eligible), 0.0) * opps
        row = {"revenue_exposure_inr": lost_purchases * aov}
        if seg:
            row[seg] = g
        rows.append(row)
    return _emit(pd.DataFrame(rows), "revenue_exposure_inr", dims)


# The four session counts payment_revenue_exposure's arithmetic runs on —
# attempted/bought in the actual window and in the trailing baseline, per
# segment group — kept as data so the counterfactual above is written ONCE and
# neither engine owns a copy of it. `groups` is a list of (value, counts) in
# the order the rows must come out; the ungrouped case is one (None, counts).


def _payment_exposure_counts_sql(seg, filters, start: str, latest: str,
                                 baseline_start: str) -> "dict | None":
    """The same four counts per group, from one scan of the Parquet file, or
    None to mean "run the pandas path".

    The rows are the groups seen in the RECENT window — `sorted(recent[seg]
    .dropna().unique())` — not every group in the baseline: a payment method
    nobody used this week has no exposure row, and adding one would invent a
    zero. That is the `HAVING`; the `ORDER BY` is the `sorted()`.

    `baselinePurchaseSessions` is deliberately NOT the sum of the groups' own
    baseline purchases: a session that purchased under two methods is one
    session network-wide and two group rows, and the orders-per-purchasing-
    session ratio is a network number."""
    src = _parquet("fact_web_event")
    where = ["event_name IN ('payment_attempt', 'purchase')",
             "event_date >= CAST(? AS DATE)", "event_date <= CAST(? AS DATE)"]
    params = [baseline_start, latest]
    frag, fparams = _sql_eq_where(filters)
    if frag:
        where.append(frag)
        params.extend(fparams)
    # `ed` once, as a column: the four FILTERs and the HAVING all need the
    # window test, and the Parquet reader still prunes on the DATE bound above.
    recent_win, recent_params = "ed >= ? AND ed <= ?", [start, latest]
    prior_win, prior_params = "ed < ? AND ed >= ?", [start, baseline_start]
    counts = f"""
        count(DISTINCT munim_session_id) FILTER (
            WHERE event_name = 'payment_attempt' AND {recent_win}) AS r_att,
        count(DISTINCT munim_session_id) FILTER (
            WHERE event_name = 'purchase' AND {recent_win}) AS r_buy,
        count(DISTINCT munim_session_id) FILTER (
            WHERE event_name = 'payment_attempt' AND {prior_win}) AS p_att,
        count(DISTINCT munim_session_id) FILTER (
            WHERE event_name = 'purchase' AND {prior_win}) AS p_buy"""
    # bindings in statement-text order: the four FILTERs, then the subquery's
    # own WHERE, then whatever the outer clauses add.
    count_params = [*recent_params, *recent_params, *prior_params, *prior_params]
    base = f"""FROM (SELECT munim_session_id, event_name,
                            {engine.quote_ident(seg) + ' AS seg,' if seg else ''}
                            CAST(event_date AS VARCHAR) AS ed
                     FROM read_parquet({src}) WHERE {' AND '.join(where)})"""
    try:
        if seg:
            rows = engine.run_sql(
                f"SELECT seg, {counts} {base} WHERE seg IS NOT NULL GROUP BY seg"
                f" HAVING count(*) FILTER (WHERE {recent_win}) > 0 ORDER BY seg",
                [*count_params, *params, *recent_params])
        else:
            rows = engine.run_sql(f"SELECT {counts} {base}", [*count_params, *params])
        prior_purchases = int(engine.run_sql(
            f"SELECT count(DISTINCT munim_session_id) AS n {base}"
            f" WHERE event_name = 'purchase' AND {prior_win}",
            [*params, *prior_params]).iloc[0]["n"])
    except Exception as e:
        _sql_failed("payment exposure counts", e)
    return {
        "groups": [(r["seg"] if seg else None,
                    {"rAttempted": int(r["r_att"]), "rBought": int(r["r_buy"]),
                     "pAttempted": int(r["p_att"]), "pBought": int(r["p_buy"])})
                   for _, r in rows.iterrows()],
        "baselinePurchaseSessions": prior_purchases,
    }


# ── Payment sub-funnel: checkout_start → payment_attempt → outcome ───────────────
# 2026-09-03: the Payments tile showed ONE blended number (payment_attempt_to_
# purchase_rate — retries counted as success) and the business owner asked for a
# genuine multi-stage funnel instead, each stage judged against its OWN
# baseline so the worst stage can be honestly highlighted (not a blended rate
# with the worst step buried inside it).
#
# fact_web_event's real event_name vocabulary for this flow is exactly:
# checkout_start, payment_attempt, purchase, purchase_failed — verified by
# reading data/v3/fact_web_event.parquet and gen_web_flow.py directly. There
# is NO separate "reached the gateway's page" or "entered card/payment
# details" event; payment_attempt is the single instrumented moment that
# bundles all three of those real-world steps together. Claiming two more
# checkpoints between checkout_start and payment_attempt would overclaim
# precision this tracking does not have, so this funnel does NOT invent a
# "gateway_page_reached" stage — it stays honest about what IS measured:
#
#   checkout_started              checkout_start event — the closest real
#                                  proxy for "clicked Pay Now"; there is no
#                                  earlier instrumented click.
#   payment_attempted             payment_attempt event, FIRST attempt only
#                                  (payment_attempt_number == 1) — "reached
#                                  the gateway and submitted payment details",
#                                  one session counted once regardless of a
#                                  later retry.
#   first_attempt_succeeded /
#   first_attempt_failed_technical /
#   first_attempt_failed_card_auth
#                                  mutually exclusive partition of
#                                  payment_attempted by the FIRST attempt's
#                                  outcome — a failed first attempt is
#                                  bucketed by failure_reason into "technical"
#                                  (gateway_timeout, network_error — plausibly
#                                  our/the gateway's side) vs "card_auth"
#                                  (card_declined, insufficient_funds,
#                                  otp_timeout — the shopper's bank/card). This
#                                  IS the "at least 4 columns" the business
#                                  owner asked for, built from a real column
#                                  (failure_reason) rather than an invented
#                                  checkpoint.
#   recovered_via_retry           of the first-attempt failures, sessions
#                                  that retried (payment_attempt_number == 2)
#                                  and that retry purchased — makes retry
#                                  behaviour visible instead of hiding it
#                                  inside the blended rate.
#   purchase_completed             first_attempt_succeeded + recovered_via_
#                                  retry — the SAME total
#                                  payment_attempt_to_purchase_rate_by_period
#                                  already counts as success, decomposed into
#                                  how sessions got there.
#
# Residual limitation worth telling the business owner: "reached the gateway
# page" and "gateway page failed to load" are indistinguishable in this data —
# both would show up as no payment_attempt event at all, same as a shopper who
# simply never clicked through. That gap is NOT fixed here; it would need a
# real new pixel event (e.g. a "gateway_loaded" beacon) to close.
_PAYMENT_FUNNEL_STAGES = [
    "checkout_started", "payment_attempted",
    "first_attempt_succeeded", "first_attempt_failed_technical", "first_attempt_failed_card_auth",
    "recovered_via_retry", "purchase_completed",
]
# Stages where a HIGHER rate is a WORSE outcome — performance_gap_pp is sign-
# flipped for these two so "most negative gap across every stage row" always
# means "the worst-performing stage", regardless of whether that stage's own
# healthy direction is up (success stages) or down (failure stages). This is
# what lets a caller find the worst stage with one sort, exactly the
# highlighting the business owner asked for instead of a single blended rate.
_PAYMENT_FUNNEL_BAD_STAGES = {"first_attempt_failed_technical", "first_attempt_failed_card_auth"}
# Partitions failure_reason's 5 real values (see FAILURE_REASON_WEIGHTS in
# gen_web_flow.py) into exactly these two buckets — every reason is in
# exactly one, so first_attempt_succeeded = payment_attempted minus both.
_FAILURE_TECHNICAL_REASONS = {"gateway_timeout", "network_error"}
_FAILURE_CARD_AUTH_REASONS = {"card_declined", "insufficient_funds", "otp_timeout"}
# Each stage's own denominator ("eligible" base for its rate) — see
# _payment_funnel_eligible. recovered_via_retry is the one exception (its
# base is the first-attempt failures, not payment_attempted), handled there.
_PAYMENT_FUNNEL_ELIGIBLE_OF = {
    "checkout_started": "checkout_started",
    "payment_attempted": "checkout_started",
    "first_attempt_succeeded": "payment_attempted",
    "first_attempt_failed_technical": "payment_attempted",
    "first_attempt_failed_card_auth": "payment_attempted",
    "purchase_completed": "payment_attempted",
}


def _payment_funnel_counts(fwe_window: pd.DataFrame) -> dict:
    """Session-grain counts for every _PAYMENT_FUNNEL_STAGES key, given an
    already date- and segment-filtered fact_web_event slice."""
    checkout_started = fwe_window[fwe_window.event_name == "checkout_start"].munim_session_id.nunique()
    attempts_1 = fwe_window[(fwe_window.event_name == "payment_attempt")
                            & (fwe_window.payment_attempt_number == 1)]
    payment_attempted = attempts_1.munim_session_id.nunique()

    failed = fwe_window[fwe_window.event_name == "purchase_failed"][
        ["munim_session_id", "payment_attempt_number", "failure_reason"]].drop_duplicates(
        ["munim_session_id", "payment_attempt_number"])
    first_failed = failed[failed.payment_attempt_number == 1]
    technical = first_failed[first_failed.failure_reason.isin(_FAILURE_TECHNICAL_REASONS)]
    card_auth = first_failed[first_failed.failure_reason.isin(_FAILURE_CARD_AUTH_REASONS)]
    first_attempt_failed_technical = technical.munim_session_id.nunique()
    first_attempt_failed_card_auth = card_auth.munim_session_id.nunique()

    purchased_sessions = set(fwe_window[fwe_window.event_name == "purchase"].munim_session_id)
    recovered_via_retry = len(set(first_failed.munim_session_id) & purchased_sessions)
    purchase_completed = len(purchased_sessions)

    return _payment_funnel_totals({
        "checkout_started": checkout_started,
        "payment_attempted": payment_attempted,
        "first_attempt_failed_technical": first_attempt_failed_technical,
        "first_attempt_failed_card_auth": first_attempt_failed_card_auth,
        "recovered_via_retry": recovered_via_retry,
        "purchase_completed": purchase_completed,
    })


def _payment_funnel_counts_sql(start: str, end: str, seg_filters, end_exclusive: bool) -> "dict | None":
    """`_payment_funnel_counts` for one date window, in DuckDB — the same
    seven session counts — or None to mean "run the pandas path".

    `ff` is `drop_duplicates(["munim_session_id", "payment_attempt_number"])`
    then `payment_attempt_number == 1`: one row per session whose FIRST
    payment attempt failed, carrying that attempt's reason from its first
    purchase_failed row in file order. Grouping by session under the
    attempt-1 filter is the same set the pandas pair-dedupe leaves behind.

    `first_attempt_succeeded` is not asked of SQL — it is a subtraction of
    three counts, and `_payment_funnel_totals` does it for both engines so a
    stage that is defined as a residual cannot come out differently depending
    on who computed it.

    `end_exclusive` is the baseline window's `event_date < start`, spelled as
    a `<` rather than start-minus-one-day so a missing date in the data cannot
    move the boundary — the same choice `_funnel_counts_sql` makes."""
    src = _parquet("fact_web_event")
    where = ["event_date >= CAST(? AS DATE)",
             ("event_date < CAST(? AS DATE)" if end_exclusive else "event_date <= CAST(? AS DATE)")]
    params = [start, end]
    frag, fparams = _sql_eq_where(seg_filters)
    if frag:
        where.append(frag)
        params.extend(fparams)
    tech = ", ".join("?" * len(_FAILURE_TECHNICAL_REASONS))
    card = ", ".join("?" * len(_FAILURE_CARD_AUTH_REASONS))
    try:
        row = engine.run_sql(f"""
            WITH win AS (
                SELECT munim_session_id, event_name, payment_attempt_number, failure_reason,
                       file_row_number AS rn
                FROM read_parquet({src}, file_row_number=true)
                WHERE {' AND '.join(where)}
            ),
            ff AS (
                SELECT munim_session_id, arg_min(failure_reason, rn) AS failure_reason
                FROM win WHERE event_name = 'purchase_failed' AND payment_attempt_number = 1
                GROUP BY 1
            ),
            bought AS (SELECT DISTINCT munim_session_id FROM win WHERE event_name = 'purchase')
            SELECT
                (SELECT count(DISTINCT munim_session_id) FROM win
                  WHERE event_name = 'checkout_start') AS checkout_started,
                (SELECT count(DISTINCT munim_session_id) FROM win
                  WHERE event_name = 'payment_attempt' AND payment_attempt_number = 1) AS payment_attempted,
                (SELECT count(*) FROM ff WHERE failure_reason IN ({tech})) AS first_attempt_failed_technical,
                (SELECT count(*) FROM ff WHERE failure_reason IN ({card})) AS first_attempt_failed_card_auth,
                (SELECT count(*) FROM ff SEMI JOIN bought USING (munim_session_id)) AS recovered_via_retry,
                (SELECT count(*) FROM bought) AS purchase_completed
        """, [*params, *sorted(_FAILURE_TECHNICAL_REASONS), *sorted(_FAILURE_CARD_AUTH_REASONS)]).iloc[0]
    except Exception as e:
        _sql_failed("payment funnel counts", e)
    return _payment_funnel_totals({k: int(row[k]) for k in (
        "checkout_started", "payment_attempted", "first_attempt_failed_technical",
        "first_attempt_failed_card_auth", "recovered_via_retry", "purchase_completed")})


def _payment_funnel_totals(counts: dict) -> dict:
    """first_attempt_succeeded — the one stage that is a RESIDUAL, not a count:
    the first attempts that did not land in either failure bucket. Shared by
    both engines so the residual cannot be derived two ways."""
    return {**counts, "first_attempt_succeeded": max(
        counts["payment_attempted"] - counts["first_attempt_failed_technical"]
        - counts["first_attempt_failed_card_auth"], 0)}


def _payment_funnel_eligible(counts: dict, stage: str) -> int:
    if stage == "recovered_via_retry":
        return counts["first_attempt_failed_technical"] + counts["first_attempt_failed_card_auth"]
    return counts[_PAYMENT_FUNNEL_ELIGIBLE_OF[stage]]


@_cached_frame(file_sources=("fact_web_event",))
def _payment_funnel_frame(filters, date_range) -> pd.DataFrame:
    """One row per _PAYMENT_FUNNEL_STAGES key: sessions (reached), eligible_
    sessions (that stage's own denominator), rate_pct = sessions/eligible×100,
    baseline_rate_pct = the SAME ratio over the trailing BASELINE_TRAILING_DAYS
    window immediately before the actual window (never a blended all-stages
    baseline — each stage is judged against its own history, matching
    funnel_revenue_exposure's discipline), performance_gap_pp = rate_pct −
    baseline_rate_pct, sign-flipped for the two failure-bucket stages (see
    _PAYMENT_FUNNEL_BAD_STAGES).

    payment_gateway/payment_method are deliberately NOT filterable here (same
    choice payment_attempt_to_purchase_rate_by_period already made): both are
    only ever recorded on payment_attempt/purchase/purchase_failed rows, never
    on checkout_start, so filtering the raw events by gateway BEFORE building
    the funnel would silently zero out checkout_started for every gateway
    filter (the exact _with_landing_page-class bug this file's other funnels
    were caught making). device_type/browser/os ARE present on every event
    row (session-constant, joined in generation) and are safe to filter early.
    Default window is 7 days (an RCA-table snapshot, same choice as
    net_sales_gap_contribution) — pass date_range.lastNDays to change it.
    """
    guard_filters(filters, {"device_type", "browser", "os", "stage"}, "payment_funnel_stage_frame")
    seg_filters = [f for f in (filters or []) if f.get("column") != "stage"]
    stage_filters = [f for f in (filters or []) if f.get("column") == "stage"]

    cols = ["event_name", "event_date", "munim_session_id", "payment_attempt_number", "failure_reason",
            "device_type", "browser", "os"]
    latest = _fact_web_event_latest_date()
    n = int((date_range or {}).get("lastNDays") or 7)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    baseline_start = (pd.Timestamp(start) - pd.Timedelta(days=BASELINE_TRAILING_DAYS)).date().isoformat()
    r_counts = _payment_funnel_counts_sql(start, latest, seg_filters, end_exclusive=False)
    p_counts = _payment_funnel_counts_sql(baseline_start, start, seg_filters, end_exclusive=True)
    rows = []
    for stage in _PAYMENT_FUNNEL_STAGES:
        reached = r_counts[stage]
        eligible = _payment_funnel_eligible(r_counts, stage)
        rate = (reached / eligible * 100) if eligible else 0.0
        b_eligible = _payment_funnel_eligible(p_counts, stage)
        baseline_rate = (p_counts[stage] / b_eligible * 100) if b_eligible else 0.0
        gap = rate - baseline_rate
        if stage in _PAYMENT_FUNNEL_BAD_STAGES:
            gap = -gap
        rows.append({
            "stage": stage, "sessions": float(reached), "eligible_sessions": float(eligible),
            "rate_pct": rate, "baseline_rate_pct": baseline_rate, "performance_gap_pp": gap,
        })
    return _eq_filter(pd.DataFrame(rows), stage_filters)


def payment_funnel_stage_sessions(dimension=None, filters=None, date_range=None):
    """Sessions REACHING each stage of the checkout_start → payment_attempt →
    outcome sub-funnel (see _payment_funnel_frame for the full stage
    definitions and the residual data-limitation note). dimension=['stage']
    for all 7 rows; filters=[{column:'stage', value:...}] narrows to one.
    NOT all-additive across stages — purchase_completed = first_attempt_
    succeeded + recovered_via_retry — so there is no 'total': with no
    dimension and no single-stage filter this refuses (_emit_per_row)."""
    dims = guard_dims(dimension, {"stage"}, "payment_funnel_stage_sessions")
    guard_filters(filters, {"device_type", "browser", "os", "stage"}, "payment_funnel_stage_sessions")
    df = _payment_funnel_frame(filters, date_range)
    return _emit_per_row(df, "sessions", dims, "stage", "payment_funnel_stage_sessions")


def payment_funnel_stage_rate(dimension=None, filters=None, date_range=None):
    """Each stage's own rate: sessions / that stage's own eligible base × 100
    (see _payment_funnel_eligible — payment_attempted is over checkout_started,
    the three first-attempt-outcome stages are over payment_attempted,
    recovered_via_retry is over first-attempt failures only). This is the
    per-stage rate that performance_gap_pp (payment_funnel_stage_gap) compares
    against its own trailing baseline. Seven stages, seven different
    denominators — no blended rate exists, so it needs dimension=['stage'] or
    a filter on one stage (_emit_per_row)."""
    dims = guard_dims(dimension, {"stage"}, "payment_funnel_stage_rate")
    guard_filters(filters, {"device_type", "browser", "os", "stage"}, "payment_funnel_stage_rate")
    df = _payment_funnel_frame(filters, date_range)
    return _emit_per_row(df, "rate_pct", dims, "stage", "payment_funnel_stage_rate")


def payment_funnel_stage_baseline_rate(dimension=None, filters=None, date_range=None):
    """The SAME rate as payment_funnel_stage_rate, computed over the trailing
    BASELINE_TRAILING_DAYS window immediately before the actual window — each
    stage's own history, never an all-stages blend. dimension=['stage'] or a
    filter on one stage, as payment_funnel_stage_rate."""
    dims = guard_dims(dimension, {"stage"}, "payment_funnel_stage_baseline_rate")
    guard_filters(filters, {"device_type", "browser", "os", "stage"}, "payment_funnel_stage_baseline_rate")
    df = _payment_funnel_frame(filters, date_range)
    return _emit_per_row(df, "baseline_rate_pct", dims, "stage", "payment_funnel_stage_baseline_rate")


def payment_funnel_stage_gap(dimension=None, filters=None, date_range=None):
    """rate_pct − baseline_rate_pct in percentage points, SIGN-FLIPPED for
    first_attempt_failed_technical / first_attempt_failed_card_auth so that,
    across every stage row, the MOST NEGATIVE value always identifies the
    worst-performing stage — regardless of whether that stage's healthy
    direction is up (checkout_started/payment_attempted/first_attempt_
    succeeded/recovered_via_retry/purchase_completed) or down (the two
    failure-bucket stages). dimension=['stage'] and sort ascending to find it;
    this is the mechanism for the 'highlight the worst stage, not a blended
    rate' framing the business owner asked for."""
    dims = guard_dims(dimension, {"stage"}, "payment_funnel_stage_gap")
    guard_filters(filters, {"device_type", "browser", "os", "stage"}, "payment_funnel_stage_gap")
    df = _payment_funnel_frame(filters, date_range)
    return _emit_per_row(df, "performance_gap_pp", dims, "stage", "payment_funnel_stage_gap")


# ── Period rows: yesterday / 7d avg / 30d avg / last month / current month ──────
# The L0 Daily Metrics tile's row shape (periods down, metrics across), ported
# to the Mobile Experience and Payments domains. Every period value is the
# MEAN OF DAILY VALUES from one daily series (the same discipline
# _daily_kpi_series' callers use) — never a differently-computed blended
# figure, so a '7d avg' row and the daily series it summarises can't disagree.
# The blended window rate is still available from the underlying metric with
# date_range.lastNDays (e.g. payment_failure_rate_by_segment) when that
# reading is wanted instead.
_PERIOD_KEYS = ("yesterday", "last_7d_avg", "last_30d_avg", "last_month_avg", "current_month_avg", "last_same_weekday")


def _period_mask(dates: pd.Series, period: str, as_of: pd.Timestamp) -> pd.Series:
    """Boolean mask over a date column for one period key, anchored at as_of
    (the latest tracked date = 'yesterday', the most recent COMPLETE day —
    the tracked window has no partial 'today'). last_same_weekday is the
    single prior occurrence of as_of's weekday (as_of − 7d), NOT
    _weekday_baseline's 4-occurrence median: the Payments tile wants the
    actual last-Saturday figure as a reference row."""
    d = pd.to_datetime(dates)
    if period == "yesterday":
        return d == as_of
    if period == "last_7d_avg":
        return (d > as_of - pd.Timedelta(days=7)) & (d <= as_of)
    if period == "last_30d_avg":
        return (d > as_of - pd.Timedelta(days=30)) & (d <= as_of)
    if period == "last_month_avg":
        prev = as_of.replace(day=1) - pd.Timedelta(days=1)
        return (d.dt.year == prev.year) & (d.dt.month == prev.month)
    if period == "current_month_avg":
        return (d.dt.year == as_of.year) & (d.dt.month == as_of.month)
    if period == "last_same_weekday":
        return d == as_of - pd.Timedelta(days=7)
    raise MetricUnsupported(f"unknown period {period!r} (supported: {', '.join(_PERIOD_KEYS)})")


def _period_rows(daily: pd.DataFrame, value_col: str, dims, filters, metric: str, date_range,
                 periods=_PERIOD_KEYS):
    """Turn a daily series (one row per date [× group columns]) into period
    rows. 'period' must be a dimension or a filter — with neither there is no
    honest single number to return (which period?), so refuse rather than
    pick one. date_range.lastNDays shifts the anchor back (as_of = latest −
    (lastNDays−1)), the web_kpi_baseline convention, for a tile as of an
    earlier day. Days with no value (NaN — e.g. no errored sessions that day)
    are excluded from the mean, never read as 0."""
    dims = list(dims or [])
    period_filter = next((f["value"] for f in (filters or []) if f.get("column") == "period"), None)
    if "period" not in dims and period_filter is None:
        raise MetricUnsupported(
            f"{metric} needs dimension=['period'] or filters=[{{column:'period', value:...}}] "
            f"(periods: {', '.join(periods)})"
        )
    wanted = list(periods)
    if period_filter is not None:
        wanted = period_filter if isinstance(period_filter, list) else [period_filter]
        bad = [p for p in wanted if p not in periods]
        if bad:
            raise MetricUnsupported(f"{metric}: unknown period {bad[0]!r} (supported: {', '.join(periods)})")
    if dims and "period" not in dims and len(set(wanted)) > 1:
        # Grouped by something else (payment_gateway) with several periods
        # filtered in: each group's rows would be one per period, summed.
        raise MetricUnsupported(
            f"{metric}: {len(set(wanted))} periods and no 'period' in the grouping would add their values "
            f"together: group by 'period' as well, or filter to one period"
        )
    latest = pd.Timestamp(str(daily.date.max()))
    n = int((date_range or {}).get("lastNDays") or 1)
    as_of = latest - pd.Timedelta(days=n - 1)
    group_cols = [c for c in daily.columns if c not in ("date", value_col)]
    rows = []
    for p in wanted:
        sub = daily[_period_mask(daily.date, p, as_of)]
        if group_cols:
            g = sub.groupby(group_cols)[value_col].mean().reset_index()
            for _, r in g.iterrows():
                rows.append({"period": p, **{c: r[c] for c in group_cols}, "value": float(r[value_col])})
        else:
            rows.append({"period": p, "value": float(sub[value_col].mean()) if len(sub) else np.nan})
    out = pd.DataFrame(rows, columns=["period", *group_cols, "value"]).dropna(subset=["value"])
    if dims:
        return _emit(out, "value", dims)
    if len(out) == 1:
        return float(out["value"].iloc[0])
    raise MetricUnsupported(f"{metric}: a single period filter is needed for an ungrouped value")


# ── Mobile experience by period ────────────────────────────────────────────────
def _mobile_daily_quantiles_sql(filters) -> "tuple | None":
    """`(page_load p75 per day, interaction-latency median per day)` as two
    Series indexed by ISO date string — the halves of `_mobile_daily_series`
    that otherwise need every page_load_ms and interaction_latency_ms value in
    the 120-day window resident in pandas. None means "run the pandas path".

    Two separate statements, not one: the latency median is over the rows that
    CARRY a latency (pandas drops the nulls before grouping), so a day with no
    measured interaction must be absent from that series, not present with a
    null — while the p75 series' index is what defines the output's days."""
    src = _parquet("fact_web_event")
    where, params = _fwe_sql_where(None, filters)
    try:
        load = engine.run_sql(
            f"""SELECT CAST(event_date AS VARCHAR) AS date,
                       quantile_cont(page_load_ms, 0.75) AS value
                FROM read_parquet({src}) WHERE {where} GROUP BY 1 ORDER BY 1""", list(params))
        lat = engine.run_sql(
            f"""SELECT CAST(event_date AS VARCHAR) AS date,
                       quantile_cont(interaction_latency_ms, 0.5) AS value
                FROM read_parquet({src})
                WHERE {where} AND interaction_latency_ms IS NOT NULL
                GROUP BY 1 ORDER BY 1""", list(params))
    except Exception as e:
        _sql_failed("mobile daily quantiles", e)
    return (load.set_index("date").value, lat.set_index("date").value)


@_cached_frame(file_sources=("fact_web_event",))
def _mobile_daily_series(filters) -> pd.DataFrame:
    """One row per date: error_session_rate_pct, page_load_p75_ms,
    interaction_latency_median_ms, conversion_loss_pp — each the SAME
    computation mobile_error_session_rate / mobile_page_load_percentile /
    mobile_interaction_latency_percentile / mobile_conversion_loss do for a
    window, re-run per calendar day: the session frame is _error_session_frame
    itself (sliced by its own event_date), the quantiles are per-day groupby
    quantiles over the same _TECH_COLS frame. Vectorised by date rather than
    120 re-filter passes — identical numbers, minutes faster. Segment filters
    (device_type/browser/os/utm_source) apply before everything, so a
    mobile-only series is filters=[{column:'device_type', value:'mobile'}]."""
    load_p75, lat_med = _mobile_daily_quantiles_sql(filters)

    sess = _error_session_frame(filters, None)
    sday = sess.event_date.astype(str)
    err_rate = sess.had_error.groupby(sday).mean() * 100
    conv_clean = sess[sess.had_error == 0].purchased.groupby(sday[sess.had_error == 0]).mean() * 100
    conv_err = sess[sess.had_error == 1].purchased.groupby(sday[sess.had_error == 1]).mean() * 100

    idx = sorted(set(load_p75.index))
    out = pd.DataFrame({"date": idx})
    out["error_session_rate_pct"] = err_rate.reindex(idx).to_numpy()
    out["page_load_p75_ms"] = load_p75.reindex(idx).to_numpy()
    out["interaction_latency_median_ms"] = lat_med.reindex(idx).to_numpy()
    out["conversion_loss_pp"] = (conv_clean.reindex(idx) - conv_err.reindex(idx)).to_numpy()
    return out


def _mobile_period_metric(value_col: str, name: str, dimension, filters, date_range):
    guard_dims(dimension, {"period"}, name)
    guard_filters(filters, _TECH_SEGMENTS | {"period"}, name)
    seg_filters = [f for f in (filters or []) if f.get("column") != "period"]
    daily = _mobile_daily_series(seg_filters)[["date", value_col]]
    return _period_rows(daily, value_col, dimension, filters, name, date_range)


def mobile_error_session_rate_by_period(dimension=None, filters=None, date_range=None):
    """mobile_error_session_rate as period rows — dimension=['period'] returns
    yesterday / last_7d_avg / last_30d_avg / last_month_avg / current_month_avg /
    last_same_weekday, each the mean of that period's DAILY error-session rates.
    Filter by device_type/browser/os/utm_source for one segment (period is
    the only grouping)."""
    return _mobile_period_metric("error_session_rate_pct", "mobile_error_session_rate_by_period", dimension, filters, date_range)


def mobile_page_load_p75_by_period(dimension=None, filters=None, date_range=None):
    """page_load_ms p75 as period rows — mean of the DAILY p75 over each
    period (a mean of daily p75s, never an average load time). Same periods
    and filters as mobile_error_session_rate_by_period."""
    return _mobile_period_metric("page_load_p75_ms", "mobile_page_load_p75_by_period", dimension, filters, date_range)


def mobile_interaction_latency_median_by_period(dimension=None, filters=None, date_range=None):
    """interaction_latency_ms median (add_to_cart/checkout_start/payment_attempt
    rows only) as period rows — mean of the DAILY medians. Same periods and
    filters as mobile_error_session_rate_by_period."""
    return _mobile_period_metric("interaction_latency_median_ms", "mobile_interaction_latency_median_by_period", dimension, filters, date_range)


def mobile_conversion_loss_by_period(dimension=None, filters=None, date_range=None):
    """mobile_conversion_loss (clean-session conversion − errored-session
    conversion, pp) as period rows — mean of the DAILY gaps; a day with no
    errored sessions has no gap and is left out, not read as 0. Association,
    not causation, exactly as the window metric. Same periods and filters."""
    return _mobile_period_metric("conversion_loss_pp", "mobile_conversion_loss_by_period", dimension, filters, date_range)


# ── Payments by period ──────────────────────────────────────────────────────────
@_cached_frame(file_sources=("fact_web_event",))  # via _payment_attempt_frame(filters, None)
def _payment_failure_daily_series(filters, by_gateway: bool) -> pd.DataFrame:
    """Attempt-grain daily failure rate from _payment_attempt_frame (the
    same frame payment_failure_rate_by_segment reads), per date — and per
    payment_gateway when the caller groups by it, so each gateway's row is
    ITS OWN failure rate, never blended with the others."""
    j = _payment_attempt_frame(filters, None)
    # key on the date STRINGS, not the (categorical) event_date column — a
    # categorical key would add every unobserved date as an empty group
    day = j.event_date.astype(str).rename("event_date")
    keys = [day, "payment_gateway"] if by_gateway else [day]
    g = j.groupby(keys).failed.mean().reset_index()
    g["failure_rate_pct"] = g.failed * 100
    out = g.drop(columns=["failed"]).rename(columns={"event_date": "date"})
    out["date"] = out.date.astype(str)
    return out


def _payment_stage_daily_sql(filters, num_event: str, den_event: str,
                             value_col: str) -> "pd.DataFrame | None":
    """`_payment_stage_daily_series` as one GROUP BY over the Parquet file, or
    None to mean "run the pandas path".

    `HAVING count(...) FILTER (den) > 0` is `idx = sorted(set(den.index))`: the
    DAYS of this series are the days somebody reached the denominator event,
    not every day in the window and not the days somebody purchased. A day
    with a numerator and no denominator does not exist here — and would divide
    by zero if it did, which is why the pandas body reindexes onto den's
    index rather than onto the union."""
    src = _parquet("fact_web_event")
    where, params = _fwe_sql_where(None, filters, "event_name IN (?, ?)")
    try:
        out = engine.run_sql(f"""
            SELECT CAST(event_date AS VARCHAR) AS date,
                   count(DISTINCT munim_session_id) FILTER (WHERE event_name = ?) AS num,
                   count(DISTINCT munim_session_id) FILTER (WHERE event_name = ?) AS den
            FROM read_parquet({src}) WHERE {where}
            GROUP BY 1 HAVING den > 0 ORDER BY 1
        """,  # positional bindings: the two SELECT filters come before the WHERE's
              [num_event, den_event, *params, num_event, den_event])
    except Exception as e:
        _sql_failed("payment stage daily series", e)
    return pd.DataFrame({"date": out.date,
                         value_col: (out.num / out.den * 100).to_numpy()})


@_cached_frame(file_sources=("fact_web_event",))
def _payment_stage_daily_series(filters, num_event: str, den_event: str, value_col: str) -> pd.DataFrame:
    """Session-grain daily stage rate: sessions with num_event / sessions with
    den_event × 100 per date — the same definition as the schema's
    payment_success_rate (purchase/payment_attempt) and
    checkout_to_purchase_rate (purchase/checkout_start) ratio specs."""
    from_sql = _payment_stage_daily_sql(filters, num_event, den_event, value_col)
    return from_sql


def payment_failure_rate_by_period(dimension=None, filters=None, date_range=None):
    """payment_failure_rate_by_segment (attempt grain) as period rows.
    dimension=['period','payment_gateway'] gives each gateway's OWN daily
    failure rate averaged over each period — Razorpay / PayU / Stripe /
    CCAvenue side by side, no 'all gateways' blend (a gateway compared
    against an average that includes itself is a weak comparison).
    dimension=['period'] alone is the overall attempt-grain rate. Filters:
    payment_gateway/payment_method/device_type/browser/os, and period."""
    dims = guard_dims(dimension, {"period", "payment_gateway"}, "payment_failure_rate_by_period")
    guard_filters(filters, _PAYMENT_SEGMENTS | {"period"}, "payment_failure_rate_by_period")
    seg_filters = [f for f in (filters or []) if f.get("column") != "period"]
    daily = _payment_failure_daily_series(seg_filters, by_gateway="payment_gateway" in dims)
    return _period_rows(daily, "failure_rate_pct", dims, filters, "payment_failure_rate_by_period", date_range)


def payment_attempt_to_purchase_rate_by_period(dimension=None, filters=None, date_range=None):
    """Sessions that purchased / sessions that attempted payment × 100
    (session grain — a retry that succeeds counts as a success, same as
    payment_success_rate), as period rows via dimension=['period']. OVERALL
    across gateways by design (not per gateway, for now); filter by
    device_type/browser/os if a segment is wanted."""
    dims = guard_dims(dimension, {"period"}, "payment_attempt_to_purchase_rate_by_period")
    guard_filters(filters, {"device_type", "browser", "os", "period"}, "payment_attempt_to_purchase_rate_by_period")
    seg_filters = [f for f in (filters or []) if f.get("column") != "period"]
    daily = _payment_stage_daily_series(seg_filters, "purchase", "payment_attempt", "attempt_to_purchase_rate_pct")
    return _period_rows(daily, "attempt_to_purchase_rate_pct", dims, filters, "payment_attempt_to_purchase_rate_by_period", date_range)


def checkout_to_purchase_rate_by_period(dimension=None, filters=None, date_range=None):
    """Sessions that purchased / sessions that reached checkout_start × 100
    (the schema's checkout_to_purchase_rate), as period rows via
    dimension=['period']. Overall across gateways; device_type/browser/os
    filters only."""
    dims = guard_dims(dimension, {"period"}, "checkout_to_purchase_rate_by_period")
    guard_filters(filters, {"device_type", "browser", "os", "period"}, "checkout_to_purchase_rate_by_period")
    seg_filters = [f for f in (filters or []) if f.get("column") != "period"]
    daily = _payment_stage_daily_series(seg_filters, "purchase", "checkout_start", "checkout_to_purchase_rate_pct")
    return _period_rows(daily, "checkout_to_purchase_rate_pct", dims, filters, "checkout_to_purchase_rate_by_period", date_range)


# ── web-flow:journeys — stage paths, segments, compare, "around this event" ──
#
# One frame, every number. _journey_events(days) is the window's event rows
# sorted ONCE by session then logical order with prev/next event (shift
# within session); _journey_steps collapses that into stage steps
# (consecutive duplicate stages fold into one); _journey_sessions is one row
# per session with its full stage path, whether it purchased, its online net
# sales (fact_order_line via the purchase row's order_id) and its
# session-constant properties (device_type, utm_source). The registry
# functions (journey_path_sessions / journey_stage_transitions /
# journey_event_purchase_rate / journey_event_reach) and the
# /web-flow/journeys route's payload (journeys_payload) all read these three,
# so the Sankey on the tile and "what are the dominant journeys" in Ask can
# never disagree.
#
# SEGMENT = the set of sessions containing ALL of 1–3 chosen events (AND).
# The funnel is then frozen to that cohort — every node, link, path, hot
# SKU and outcome recomputes over cohort sessions only — and, in compare
# mode, the same block is built for the REST (sessions without the segment)
# so A vs B reads over the same window with both sample sizes shown.
#
# Computed on fact_web_event directly, never on the native_* hourly mirrors —
# a session spanning two hour buckets is counted twice there (39% of sessions
# do, measured 5-Sep).
#
# ORDER WITHIN A SESSION — a named gap, not a choice. Measured 5-Sep-2026 on
# the 28-day window: occurred_at does NOT sequence a session's events. Each
# event carries a random minute within the session's hour (search_submitted
# is always :01), so session_start precedes the first product_view in only
# 26% of sessions, checkout_start precedes payment_attempt in 49%, and
# payment_attempt precedes purchase in 50% — coin flips. Sorting by the clock
# produced "product → land → product → exit" as the #2 journey, which is a
# timestamp artefact, not a shopper. So events are ordered by the funnel's
# LOGICAL rank (_JOURNEY_EVENT_RANK below, with payment_attempt_number
# sequencing a retry's attempt #1 → failed → attempt #2 → outcome), the clock
# breaking ties only. Consequences, stated on the card: every path is a
# monotone walk down the funnel (which stages a session REACHED is real; the
# order between them is imposed), revisit loops — back to browsing after
# adding to cart — cannot be seen, and "time from event to purchase" is not
# measurable (it would be the difference of two random minutes) until the
# Pixel stamps events in sequence.
#
# The event → stage mapping is derived from the 9 distinct event_name values
# that exist in fact_web_event (listed 5-Sep-2026 with value_counts(), not
# guessed): session_start, product_view, search_submitted, add_to_cart,
# remove_from_cart, checkout_start, payment_attempt, purchase,
# purchase_failed. There is no collection/browse event — session_start is the
# only page_type=home row — so "discover" is search alone. remove_from_cart
# stays in the cart stage (the shopper is still at the cart); payment_attempt
# and purchase_failed stay in checkout (a failed attempt is still inside the
# checkout, and ~15% of paying sessions retry from there).
#
# DERIVED EVENTS. The raw names carry no banner / wishlist / suggestion-click
# event, but the columns do: suggestion_clicked on search_submitted rows,
# had_error on any row, payment_attempt_number / failure_reason on payment
# rows. _DERIVED_EVENTS names those as segment-able events — each is a mask
# over real columns (never a guess), flagged derived:true with its definition
# in availableEvents so the dropdown can say what it is. Reach on the 7-day
# window (5-Sep): search_suggestion_click 7.0%, client_error 9.3%,
# search_without_suggestions 2.2%, payment_retry 1.3%,
# payment_failed_card_auth 1.3%, payment_failed_technical 0.7%.
_JOURNEY_STAGE_OF = {
    "session_start": "land",
    "search_submitted": "search",
    "product_view": "product",
    "add_to_cart": "cart",
    "remove_from_cart": "cart",
    "checkout_start": "checkout",
    "payment_attempt": "checkout",
    "purchase_failed": "checkout",
    "purchase": "purchase",
}
JOURNEY_STAGES = ("land", "search", "product", "cart", "checkout", "purchase")
JOURNEY_EXIT = "exit"
JOURNEY_WINDOWS = (7, 14, 28)
JOURNEY_MAX_DAYS = max(JOURNEY_WINDOWS)  # the one window every journeys frame is BUILT at; see _journey_raw_frame.
JOURNEY_MAX_SEGMENT_EVENTS = 3
JOURNEY_BREAKDOWNS = ("device_type", "utm_source")
# Logical order of events inside a session (see ORDER WITHIN A SESSION above).
_JOURNEY_EVENT_RANK = {
    "session_start": 0,
    "search_submitted": 1,
    "product_view": 2,
    "add_to_cart": 3,
    "remove_from_cart": 4,
    "checkout_start": 5,
    "payment_attempt": 6,
    "purchase_failed": 7,
    "purchase": 8,
}
_JOURNEY_RAW_COLS = ["event_id", "event_name", "event_date", "occurred_at", "munim_session_id",
                     "order_id", "payment_attempt_number", "suggestions_shown", "suggestion_clicked",
                     "had_error", "failure_reason", "device_type", "utm_source", "page_type"]
_PATH_SEP = " → "

# name → (stage or None when it spans stages, definition, mask over _journey_events)
_DERIVED_EVENTS = {
    "search_suggestion_click": (
        "search",
        "search_submitted rows with suggestion_clicked = 1 — the shopper clicked an autocomplete suggestion",
        lambda w: (w.event_name == "search_submitted") & (w.suggestion_clicked == 1),
    ),
    "search_without_suggestions": (
        "search",
        "search_submitted rows with suggestions_shown = 0 — the search box offered nothing",
        lambda w: (w.event_name == "search_submitted") & (w.suggestions_shown == 0),
    ),
    "client_error": (
        None,
        "any event with had_error = 1 — a client-side error fired on that page",
        lambda w: w.had_error == 1,
    ),
    "payment_retry": (
        "checkout",
        "payment_attempt with payment_attempt_number = 2 — a second attempt after a failed first",
        lambda w: (w.event_name == "payment_attempt") & (w.payment_attempt_number == 2),
    ),
    "payment_failed_technical": (
        "checkout",
        "purchase_failed with failure_reason gateway_timeout or network_error",
        lambda w: (w.event_name == "purchase_failed") & w.failure_reason.isin(["gateway_timeout", "network_error"]),
    ),
    "payment_failed_card_auth": (
        "checkout",
        "purchase_failed with failure_reason card_declined, insufficient_funds or otp_timeout",
        lambda w: (w.event_name == "purchase_failed") & w.failure_reason.isin(["card_declined", "insufficient_funds", "otp_timeout"]),
    ),
}
JOURNEY_EVENT_NAMES = tuple(_JOURNEY_STAGE_OF) + tuple(_DERIVED_EVENTS)
# Bit position of each event name in the compact per-session table's
# event_mask (_journey_session_compact) — ~15 events comfortably fits an
# int64. Lets "sessions containing event X" (_sessions_with_event, _segment,
# journeys_payload's availableEvents counts) become one bitwise AND over the
# per-session table instead of a scan of the event-level frame per event.
JOURNEY_EVENT_BIT = {name: i for i, name in enumerate(JOURNEY_EVENT_NAMES)}


def journey_event_stage(event: str) -> str | None:
    """Stage an event (raw or derived) belongs to; None for a derived event
    that spans stages (client_error)."""
    if event in _JOURNEY_STAGE_OF:
        return _JOURNEY_STAGE_OF[event]
    if event in _DERIVED_EVENTS:
        return _DERIVED_EVENTS[event][0]
    return None


def collapse_stage_path(event_names) -> tuple[str, ...]:
    """PURE: an ordered event-name sequence → its stage path. Consecutive
    duplicate stages collapse into one (product_view, product_view,
    add_to_cart, product_view → product, cart, product); an event with no
    stage is dropped. The vectorised twin of this lives in _journey_steps
    (groupby-shift); this is the readable reference the unit test pins."""
    out: list[str] = []
    for e in event_names:
        s = _JOURNEY_STAGE_OF.get(e)
        if s is None or (out and out[-1] == s):
            continue
        out.append(s)
    return tuple(out)


def segment_sessions(event_sets: list[set]) -> set:
    """PURE: the cohort — sessions containing ALL of the chosen events (AND).
    An empty selection is no segment (empty set here; callers treat 'no
    events' as 'everyone' before reaching this)."""
    if not event_sets:
        return set()
    out = set(event_sets[0])
    for s in event_sets[1:]:
        out &= set(s)
    return out


def step_funnel(open_sessions: set, events: list[tuple[str, str | None, set]], stage_sets: dict[str, set]) -> list[dict]:
    """PURE: the ordered step funnel open → [each chosen event] → the stages
    strictly AFTER the deepest chosen event's stage (cart, checkout,
    purchase) → with sessions, step-to-step % and % of open. A session counts
    at a step when it contains every earlier step's event/stage — set
    containment, not clock order (see ORDER WITHIN A SESSION). Stage names in
    `stage_sets` are JOURNEY_STAGES; an event with stage None (spans stages)
    keeps every later stage step."""
    steps: list[dict] = []
    cum = set(open_sessions)
    n_open = len(cum)

    def push(step: str, label: str, kind: str):
        prev = steps[-1]["sessions"] if steps else None
        n = len(cum)
        steps.append({
            "step": step,
            "label": label,
            "kind": kind,
            "sessions": n,
            "stepPct": (n / prev * 100) if prev else None,
            "ofOpenPct": (n / n_open * 100) if n_open else None,
        })

    push("open", "Open", "stage")
    deepest = -1
    for name, stage, sessions in events:
        cum &= set(sessions)
        push(name, name, "event")
        if stage is not None:
            deepest = max(deepest, JOURNEY_STAGES.index(stage))
    for stage in ("cart", "checkout", "purchase"):
        if JOURNEY_STAGES.index(stage) <= deepest:
            continue
        cum &= set(stage_sets.get(stage, set()))
        push(stage, stage, "stage")
    return steps


def _journey_days(date_range) -> int:
    n = int((date_range or {}).get("lastNDays") or 7)
    if n not in JOURNEY_WINDOWS:
        raise MetricUnsupported(
            f"journeys support lastNDays ∈ {list(JOURNEY_WINDOWS)} only, got {n}"
        )
    return n


def _check_events(events, metric: str) -> list[str]:
    out: list[str] = []
    for ev in events or []:
        for part in str(ev).split(","):
            part = part.strip()
            if not part:
                continue
            if part not in JOURNEY_EVENT_NAMES:
                raise MetricUnsupported(
                    f"{metric}: unknown event {part!r} (known: {', '.join(JOURNEY_EVENT_NAMES)})"
                )
            if part not in out:
                out.append(part)
    if len(out) > JOURNEY_MAX_SEGMENT_EVENTS:
        raise MetricUnsupported(f"{metric}: a segment is at most {JOURNEY_MAX_SEGMENT_EVENTS} events, got {len(out)}")
    return out


def _journey_event_filter(filters, metric: str) -> list[str]:
    """The segment's events from filters — one or more {column:'event'}
    entries, each a name or a comma-separated list; AND semantics."""
    guard_filters(filters, {"event"}, metric)
    return _check_events([f.get("value") for f in (filters or []) if f.get("column") == "event"], metric)


def _parquet_column_max(path, column: str):
    """Latest value of a date-typed Parquet column, read from its ROW-GROUP
    STATISTICS ONLY — no data rows touched, just the footer. Same technique
    main.py's _compute_data_version() already uses to find agg_trading_day's
    businessDate; ported here so 'what's the latest tracked event_date'
    never costs a column scan of a 3.3M-row table. Returns None (never a
    wrong answer) if the file is unreadable or any row group lacks stats for
    this column — the caller must fall back to a full, always-correct read."""
    try:
        pf = pq.ParquetFile(path)
    except Exception:
        return None
    idx = pf.schema_arrow.get_field_index(column)
    if idx < 0:
        return None
    best = None
    for i in range(pf.num_row_groups):
        stats = pf.metadata.row_group(i).column(idx).statistics
        if stats is None or stats.max is None:
            return None
        if best is None or stats.max > best:
            best = stats.max
    return best


def _journey_raw_sql(days: int) -> "pd.DataFrame | None":
    """The journeys window read straight out of the Parquet file by DuckDB —
    14 columns, the trailing `days` days — or None to mean "run the pandas
    path".

    This is the whole point of the conversion for this tile: the pandas
    reader below asks `_web_event_frame` for the same window, which builds
    the FULL 22-column, 3.3M-row `_web_event_base` (347 MB) and slices it,
    so the Journeys tile alone was enough to keep that frame resident for the
    process lifetime. DuckDB reads the 28 days it actually needs.

    Row order is deliberately unconstrained: `_journey_events_max` sorts by
    (session, attempt, rank, occurred_at, event_id) and event_id is unique in
    this table (3,339,877 of 3,339,877 — checked 8-Sep), so that sort is a
    TOTAL order and nothing downstream can see what order the rows arrived
    in. Adding an ORDER BY here would be a 780K-row sort for no answer.

    The date bound is compiled as a real DATE comparison rather than a string
    one so row groups outside the window are skipped by the Parquet reader.
    Safe here, unlike a spec filter: the value is this module's own resolved
    window bound, never a caller's."""
    src = _parquet("fact_web_event")
    latest = _fact_web_event_latest_date()
    start = (pd.Timestamp(latest) - pd.Timedelta(days=days - 1)).date().isoformat()
    cols = ", ".join(
        "CAST(event_date AS VARCHAR) AS event_date" if c == "event_date" else engine.quote_ident(c)
        for c in _JOURNEY_RAW_COLS
    )
    try:
        window = engine.run_sql(
            f"SELECT {cols} FROM read_parquet({src}) WHERE event_date >= CAST(? AS DATE)", [start]
        )
    except Exception as e:
        _sql_failed("journeys window", e)
    return _compact_duck_frame(window)


def _journey_raw_frame() -> pd.DataFrame:
    """fact_web_event's own trailing JOURNEY_MAX_DAYS (28-day) window, narrow
    columns, read by DuckDB. NOT cached itself (7-Sep): its only consumer is
    _journey_events_max, which IS cached and reads this exactly once per data
    version — keeping the raw window around as well was ~130MB resident for a
    frame nothing would ever read again. Every journeys frame below
    (_journey_events_max, _journey_steps_max, _journey_session_compact) is
    built from the sorted/shifted _journey_events_max — no journeys code path
    re-reads the raw table for a smaller `days`."""
    return _journey_raw_sql(JOURNEY_MAX_DAYS)


@_cached_frame(file_sources=("fact_web_event",))
def _journey_events_max() -> pd.DataFrame:
    """The heavy, ONE-TIME build: _journey_raw_frame()'s 28-day window sorted
    by (session, payment attempt number, logical event rank, time, event_id)
    — see ORDER WITHIN A SESSION above for why the rank leads and the clock
    only breaks ties — with stage, prev_event and next_event via shift()
    within session, no per-session Python loop. Before 5-Sep this sort/shift
    ran fresh for EACH of the 3 possible `days` values (7/14/28) since the old
    _journey_events(days) was keyed on days directly; it now runs once per
    data version, and _journey_events(days) below is a cheap filter of this
    frame for every window smaller than the max."""
    w = _journey_raw_frame()
    w = w.assign(
        munim_session_id=w.munim_session_id.astype(str),
        event_name=w.event_name.astype(str),
        attempt=w.payment_attempt_number.fillna(0).astype(int),
    )
    w["rank"] = w.event_name.map(_JOURNEY_EVENT_RANK).fillna(99).astype(int)
    w = w.sort_values(["munim_session_id", "attempt", "rank", "occurred_at", "event_id"], kind="stable")
    w["stage"] = w.event_name.map(_JOURNEY_STAGE_OF)
    # prev/next are read over RUNS of the same event, not raw rows: a session
    # that added three items is one product_view → add_to_cart → checkout
    # story, not "add_to_cart is what comes before add_to_cart" (which was the
    # #2 'before' row for add_to_cart before this — true, and useless).
    # run_start marks the first row of each run; prev/next are NaN elsewhere.
    sid = w.groupby("munim_session_id", sort=False)
    w["run_start"] = w.event_name != sid.event_name.shift()
    g = w[w.run_start].groupby("munim_session_id", sort=False).event_name
    w["prev_event"] = g.shift()
    w["next_event"] = g.shift(-1)
    return w.drop(columns=["attempt", "rank"]).reset_index(drop=True)


@_cached_frame(file_sources=("fact_web_event",))
def _journey_events(days: int) -> pd.DataFrame:
    """_journey_events_max() filtered to the trailing `days`-day window — a
    boolean mask over an already-sorted/shifted frame, not a rebuild. Exact:
    every session's events fall on ONE calendar day (verified 5-Sep over the
    full 120-day table: 0 of 793,280 sessions span >1 event_date), so cutting
    by event_date here can never split a session the max-window build already
    walked whole."""
    if days >= JOURNEY_MAX_DAYS:
        return _journey_events_max()
    ev = _journey_events_max()
    ed = ev.event_date.astype(str)
    latest = ed.max()
    start = (pd.Timestamp(latest) - pd.Timedelta(days=days - 1)).date().isoformat()
    return ev[(ed >= start) & (ed <= latest)]


@_cached_frame(file_sources=("fact_web_event",))
def _journey_steps_max() -> pd.DataFrame:
    """Collapsed stage steps over the full _journey_events_max(): one row per
    (session, stage visit) in order, with the stage it moved to next — 'exit'
    when the session ended anywhere but purchase, NaN after a purchase (the
    terminal stage). With the logical ordering every walk is monotone down
    the funnel, so a session has at most one visit per stage; the collapse
    still runs generically so a sequenced Pixel would simply start showing
    loops here without a code change. Built once; _journey_steps(days)
    filters it."""
    ev = _journey_events_max()
    ev = ev[ev.stage.notna()]
    prev_stage = ev.groupby("munim_session_id", sort=False).stage.shift()
    steps = ev.loc[ev.stage != prev_stage, ["munim_session_id", "stage"]].copy()
    steps["next_stage"] = steps.groupby("munim_session_id", sort=False).stage.shift(-1)
    ended = steps.next_stage.isna() & (steps.stage != "purchase")
    steps.loc[ended, "next_stage"] = JOURNEY_EXIT
    return steps.reset_index(drop=True)


@_cached_frame(file_sources=("fact_web_event",))
def _journey_steps(days: int) -> pd.DataFrame:
    """_journey_steps_max() restricted to the sessions _journey_events(days)
    keeps — see _journey_events for why a session-level date cut is exact."""
    if days >= JOURNEY_MAX_DAYS:
        return _journey_steps_max()
    keep = set(_journey_events(days).munim_session_id.unique())
    steps = _journey_steps_max()
    return steps[steps.munim_session_id.isin(keep)]


def _session_event_bitmask(ev: pd.DataFrame) -> pd.Series:
    """Per-session bitmask over JOURNEY_EVENT_NAMES (bit i = JOURNEY_EVENT_BIT
    of that name) — bit i set iff the session has that event (raw or derived)
    anywhere in `ev`. Built ONCE per _journey_session_compact() call so every
    later 'sessions containing event X' check is a single bitwise AND over
    the compact table, never another scan of the event-level frame."""
    ids = ev.munim_session_id.unique()
    out = pd.Series(0, index=pd.Index(ids, name="munim_session_id"), dtype=np.int64)
    for name in JOURNEY_EVENT_NAMES:
        hits = ev.loc[_event_mask(ev, name), "munim_session_id"].unique()
        if len(hits):
            bit = np.int64(1) << JOURNEY_EVENT_BIT[name]
            out.loc[hits] = out.loc[hits] | bit
    return out


def _session_cart_sku_ids(days: int = None) -> pd.Series:
    """Distinct add_to_cart sku_ids per session, as a tuple — computed ONCE at
    compact-table build time (the same fact_web_event_item merge `_hot_skus`
    used to redo on every request), so a request only explodes an
    already-built per-session list.

    One join over the two Parquet files. The pandas body this replaced pulled
    the WHOLE 2.2M-row `_web_event_item_frame` (108 MB, resident for the
    process lifetime) to keep one (session, sku) pair per cart-add in a
    28-day window — a few hundred thousand short strings.

    `min(file_row_number)` is fact_web_event_item's own row order, which is
    the order the pandas merge + drop_duplicates leaves each session's SKUs
    in. Nothing downstream reads that order (`_hot_skus` explodes and
    re-groups), but reproducing it costs one ORDER BY on an already-reduced
    result and removes a whole class of "why is this list different" later."""
    days = JOURNEY_MAX_DAYS if days is None else days
    items = _parquet("fact_web_event_item")
    events = _parquet("fact_web_event")
    latest = _fact_web_event_latest_date()
    start = (pd.Timestamp(latest) - pd.Timedelta(days=days - 1)).date().isoformat()
    pairs = _sql(
        "journeys cart SKUs",
        f"""
            SELECT e.munim_session_id AS munim_session_id, i.sku_id AS sku_id,
                   min(i.file_row_number) AS rn
            FROM read_parquet({items}, file_row_number=true) i
            JOIN read_parquet({events}) e ON i.event_id = e.event_id
            WHERE i.item_action = 'added' AND e.event_name = 'add_to_cart'
              AND e.event_date >= CAST(? AS DATE)
            GROUP BY 1, 2
            ORDER BY 1, 3
            """,
        [start],
    )
    return pairs.groupby("munim_session_id", sort=True).sku_id.apply(tuple)


@_cached_frame(file_sources=("fact_web_event", "fact_order_line", "fact_web_event_item"))
def _journey_session_compact() -> pd.DataFrame:
    """THE compact per-session table (2026-09-05 performance rework) — one
    row per session, built ONCE per data version at JOURNEY_MAX_DAYS (28
    days) from _journey_events_max()/_journey_steps_max() (already sorted and
    collapsed — see their own docstrings), fact_order_line and
    fact_web_event_item. Every journeys request (any days ∈ JOURNEY_WINDOWS,
    any events/compare/breakdown combination) then filters or groups THIS
    table — no request re-reads or re-sequences fact_web_event again.

    Columns: munim_session_id; date (the session's own calendar day — see
    _journey_events for why a session-level cut is exact); device_type,
    utm_source, landing_page (first page_type in LOGICAL funnel order — see
    ORDER WITHIN A SESSION, not raw occurred_at); path (collapsed stage path,
    ending 'exit' unless purchased); purchased, net_sales_inr (fact_order_line
    net sales via the purchase row's order_id, 0 when it didn't buy);
    event_mask (bitmask over JOURNEY_EVENT_NAMES via JOURNEY_EVENT_BIT);
    cart_sku_ids (tuple of distinct add_to_cart sku_ids)."""
    ev = _journey_events_max()
    steps = _journey_steps_max()

    path = steps.groupby("munim_session_id", sort=False).stage.agg(_PATH_SEP.join)
    exited = set(steps.loc[steps.next_stage == JOURNEY_EXIT, "munim_session_id"])
    purchased = set(steps.loc[steps.stage == "purchase", "munim_session_id"])
    out = pd.DataFrame({"munim_session_id": path.index.astype(str), "path": path.values})
    out.loc[out.munim_session_id.isin(exited), "path"] = out.path + _PATH_SEP + JOURNEY_EXIT
    out["purchased"] = out.munim_session_id.isin(purchased)

    buys = ev.loc[ev.event_name == "purchase", ["munim_session_id", "order_id"]].dropna()
    buys = buys.assign(order_id=buys.order_id.astype(str)).drop_duplicates()
    buys["net_sales_inr"] = buys.order_id.map(_fol_online_order_sales()).fillna(0.0)
    per_session = buys.groupby("munim_session_id").net_sales_inr.sum()
    out["net_sales_inr"] = out.munim_session_id.map(per_session).fillna(0.0).astype(float)

    props = ev.groupby("munim_session_id", sort=False)[[*JOURNEY_BREAKDOWNS, "page_type", "event_date"]].first()
    for col in JOURNEY_BREAKDOWNS:
        out[col] = out.munim_session_id.map(props[col].astype(str))
    out["landing_page"] = out.munim_session_id.map(props["page_type"])
    out["date"] = out.munim_session_id.map(props["event_date"].astype(str))

    bitmask = _session_event_bitmask(ev)
    out["event_mask"] = out.munim_session_id.map(bitmask).fillna(0).astype(np.int64)

    sku_ids = _session_cart_sku_ids()
    empty: tuple = ()
    out["cart_sku_ids"] = out.munim_session_id.map(sku_ids)
    out["cart_sku_ids"] = out["cart_sku_ids"].apply(lambda v: v if isinstance(v, tuple) else empty)

    return out.reset_index(drop=True)


@_cached_frame(file_sources=("fact_web_event", "fact_order_line", "fact_web_event_item"))
def _journey_sessions(days: int) -> pd.DataFrame:
    """_journey_session_compact() filtered to `days` by the session's own
    date — one row per session: path, purchased, net_sales_inr, device_type,
    utm_source, landing_page, event_mask, cart_sku_ids (see
    _journey_session_compact for the full column list)."""
    compact = _journey_session_compact()
    if days >= JOURNEY_MAX_DAYS:
        return compact
    latest = compact.date.max()
    start = (pd.Timestamp(latest) - pd.Timedelta(days=days - 1)).date().isoformat()
    return compact[(compact.date >= start) & (compact.date <= latest)]


def _event_mask(ev: pd.DataFrame, event: str) -> pd.Series:
    if event in _JOURNEY_STAGE_OF:
        return ev.event_name == event
    return _DERIVED_EVENTS[event][2](ev)


def _sessions_with_event(days: int, event: str) -> set:
    """Session ids containing `event` (raw or derived) in the window — a
    single bitwise AND over _journey_sessions(days)'s event_mask column, not
    a scan of the event-level frame."""
    bit = 1 << JOURNEY_EVENT_BIT[event]
    sessions = _journey_sessions(days)
    return set(sessions.loc[(sessions.event_mask & bit) != 0, "munim_session_id"])


def _segment(days: int, events: list[str]) -> set | None:
    """The cohort for a segment, or None for 'everyone' — AND across the
    chosen events via one combined bitmask compare over _journey_sessions
    (days), the vectorised twin of segment_sessions (the pure reference the
    unit test pins — see collapse_stage_path/_journey_steps for the same
    pattern)."""
    if not events:
        return None
    need = 0
    for e in events:
        need |= 1 << JOURNEY_EVENT_BIT[e]
    sessions = _journey_sessions(days)
    hit = (sessions.event_mask & need) == need
    return set(sessions.loc[hit, "munim_session_id"])


def _scope(days: int, keep: set | None, invert: bool = False):
    """(sessions frame, steps frame) restricted to `keep` — or to its
    complement when invert — the single place a cohort is applied."""
    sessions = _journey_sessions(days)
    steps = _journey_steps(days)
    if keep is None:
        return sessions, steps
    s_in = sessions.munim_session_id.isin(keep)
    t_in = steps.munim_session_id.isin(keep)
    if invert:
        s_in, t_in = ~s_in, ~t_in
    return sessions[s_in], steps[t_in]


def _path_counts(sessions: pd.DataFrame) -> pd.Series:
    return sessions.groupby("path").size().sort_values(ascending=False)


def _transition_counts(steps: pd.DataFrame) -> pd.DataFrame:
    """Distinct sessions per (from_stage, to_stage) — a session that loops
    product → cart twice is one session on that link, not two."""
    t = steps.dropna(subset=["next_stage"]).drop_duplicates(["munim_session_id", "stage", "next_stage"])
    out = t.groupby(["stage", "next_stage"]).size().reset_index(name="sessions")
    return out.rename(columns={"stage": "from_stage", "next_stage": "to_stage"})


def journey_path_sessions(dimension=None, filters=None, date_range=None):
    """Sessions per full stage path (dimension=['path']), the top 20 by
    sessions — 'what are the dominant journeys'. No dimension = sessions in
    scope. filters=[{column:'event', value:<event or 'a,b'>}] (up to 3,
    AND) restricts to the segment: sessions containing ALL of them.
    date_range.lastNDays ∈ {7, 14, 28}."""
    dims = guard_dims(dimension, {"path"}, "journey_path_sessions")
    events = _journey_event_filter(filters, "journey_path_sessions")
    days = _journey_days(date_range)
    sessions, _ = _scope(days, _segment(days, events))
    if not dims:
        return float(len(sessions))
    counts = _path_counts(sessions).head(20)
    return [{"path": p, "value": float(n)} for p, n in counts.items()]


def journey_stage_transitions(dimension=None, filters=None, date_range=None):
    """Distinct sessions per stage → next-stage step (dimension=['from_stage',
    'to_stage'] — the Sankey's links; 'exit' is the to_stage of a session that
    ended without purchasing). Same segment filter and windows as
    journey_path_sessions."""
    dims = guard_dims(dimension, {"from_stage", "to_stage"}, "journey_stage_transitions")
    events = _journey_event_filter(filters, "journey_stage_transitions")
    days = _journey_days(date_range)
    _, steps = _scope(days, _segment(days, events))
    t = _transition_counts(steps)
    if not dims:
        return float(t.sessions.sum())
    g = t.groupby(dims, as_index=False).sessions.sum().sort_values("sessions", ascending=False)
    return [{**{d: r[d] for d in dims}, "value": float(r["sessions"])} for _, r in g.iterrows()]


def journey_event_purchase_rate(dimension=None, filters=None, date_range=None):
    """Purchase rate (% of sessions with a Pixel purchase) of sessions WITH
    the segment vs WITHOUT it — filters=[{column:'event', value:...}] (up to
    3, AND) is required; dimension=['contains_event'] splits into 'with' /
    'without' rows, no dimension returns the 'with' rate. An association
    between the event(s) and buying, never a causal lift."""
    dims = guard_dims(dimension, {"contains_event"}, "journey_event_purchase_rate")
    events = _journey_event_filter(filters, "journey_event_purchase_rate")
    if not events:
        raise MetricUnsupported("journey_event_purchase_rate needs filters=[{column:'event', value:<event_name>}]")
    days = _journey_days(date_range)
    sessions = _journey_sessions(days)
    has = sessions.munim_session_id.isin(_segment(days, events))
    rates = {"with": _purchase_rate(sessions[has]), "without": _purchase_rate(sessions[~has])}
    if not dims:
        return rates["with"]
    return [{"contains_event": k, "value": v} for k, v in rates.items()]


def journey_event_reach(dimension=None, filters=None, date_range=None):
    """Reach: sessions containing ALL of the segment's events ÷ all sessions
    in the window × 100. filters=[{column:'event', value:...}] (up to 3,
    AND) is required; no dimensions. Same 7/14/28-day windows."""
    guard_dims(dimension, set(), "journey_event_reach")
    events = _journey_event_filter(filters, "journey_event_reach")
    if not events:
        raise MetricUnsupported("journey_event_reach needs filters=[{column:'event', value:<event_name>}]")
    days = _journey_days(date_range)
    n = len(_journey_sessions(days))
    return float(len(_segment(days, events)) / n * 100) if n else None


def _purchase_rate(sessions: pd.DataFrame) -> float | None:
    n = len(sessions)
    return float(sessions.purchased.sum() / n * 100) if n else None


def _outcome(sessions: pd.DataFrame) -> dict:
    n = int(len(sessions))
    return {
        "sessions": n,
        "purchaseSessions": int(sessions.purchased.sum()),
        "purchaseRatePct": _purchase_rate(sessions),
        "netSalesInr": float(sessions.net_sales_inr.sum()),
        "netSalesPerSessionInr": float(sessions.net_sales_inr.sum() / n) if n else None,
    }


def _around_event(days: int, event: str, all_sessions: pd.DataFrame, limit: int = 5) -> dict:
    """What immediately precedes / follows `event`, as distinct sessions per
    neighbouring event, read over runs (see _journey_events: three
    add_to_carts in a row are one run, so the event's neighbours are what
    came before the first and after the last). A first-of-session event has
    '(session start)' before it; a last-of-session one '(left the site)'
    after. For a derived event the rows are the matching subset of its raw
    event's run starts."""
    ev = _journey_events(days)
    hits = ev[_event_mask(ev, event) & ev.run_start]

    def neighbours(col: str, blank: str) -> list[dict]:
        side = hits[["munim_session_id", col]].copy()
        side[col] = side[col].fillna(blank)
        c = side.drop_duplicates().groupby(col).size().sort_values(ascending=False).head(limit)
        return [
            {"event": e, "stage": _JOURNEY_STAGE_OF.get(e), "sessions": int(n)}
            for e, n in c.items()
        ]

    with_event = _sessions_with_event(days, event)
    has = all_sessions.munim_session_id.isin(with_event)
    return {
        "event": event,
        "stage": journey_event_stage(event),
        "sessions": int(has.sum()),
        "sharePct": float(has.sum() / len(all_sessions) * 100) if len(all_sessions) else None,
        "before": neighbours("prev_event", "(session start)"),
        "after": neighbours("next_event", "(left the site)"),
        "purchaseRateWithPct": _purchase_rate(all_sessions[has]),
        "purchaseRateWithoutPct": _purchase_rate(all_sessions[~has]),
    }


def _hot_skus(scope_sessions: pd.DataFrame, top: int) -> list[dict]:
    """Top SKUs by distinct cart-add sessions in scope, with share of all
    (session, sku) cart-adds. Reads scope_sessions' own cart_sku_ids column
    (built once at _journey_session_compact() time) — no merge with
    fact_web_event_item at request time, unlike before 5-Sep. Rows carry
    sku_id for the route to decorate."""
    has_adds = scope_sessions.cart_sku_ids.map(len) > 0
    pairs = scope_sessions.loc[has_adds, ["munim_session_id", "cart_sku_ids"]]
    if not len(pairs):
        return []
    exploded = pairs.explode("cart_sku_ids").rename(columns={"cart_sku_ids": "sku_id"})
    total = int(len(exploded))
    per_sku = exploded.groupby("sku_id").size().sort_values(ascending=False).head(top)
    return [
        {"sku_id": s, "cartSessions": int(n), "sharePct": float(n / total * 100) if total else None}
        for s, n in per_sku.items()
    ]


def _funnel_block(label: str, sessions: pd.DataFrame, steps: pd.DataFrame, n_all: int, top: int) -> dict:
    """Everything the Sankey and its tables draw for one set of sessions."""
    n = int(len(sessions))
    stage_sessions = steps.drop_duplicates(["munim_session_id", "stage"]).groupby("stage").size()
    return {
        "label": label,
        "sessions": n,
        "shareOfAllPct": float(n / n_all * 100) if n_all else None,
        "nodes": [
            {
                "stage": s,
                "sessions": int(stage_sessions.get(s, 0)),
                "sharePct": float(stage_sessions.get(s, 0) / n * 100) if n else None,
            }
            for s in JOURNEY_STAGES
        ],
        "links": [
            {"from": r.from_stage, "to": r.to_stage, "sessions": int(r.sessions)}
            for r in _transition_counts(steps).sort_values("sessions", ascending=False).itertuples()
        ],
        "topPaths": [
            {"path": p.split(_PATH_SEP), "sessions": int(c), "sharePct": float(c / n * 100) if n else None}
            for p, c in _path_counts(sessions).head(top).items()
        ],
        "hotSkus": _hot_skus(sessions, top) if n else [],
        "outcome": _outcome(sessions),
    }


def _event_stats(days: int, events: list[str], all_sessions: pd.DataFrame, cohort: set, steps_all: pd.DataFrame) -> dict:
    """Mixpanel-style stats for the chosen event(s): reach, open → event,
    event → purchase, full-funnel conversion with vs without + lift ratio,
    net sales per session with vs without, the step funnel, and the
    neighbours of each chosen event."""
    n_all = len(all_sessions)
    has = all_sessions.munim_session_id.isin(cohort)
    with_df, without_df = all_sessions[has], all_sessions[~has]
    ev = _journey_events(days)
    opened = set(ev.loc[ev.event_name == "session_start", "munim_session_id"].unique())
    conv_with, conv_without = _purchase_rate(with_df), _purchase_rate(without_df)
    stage_sets = {s: set(steps_all.loc[steps_all.stage == s, "munim_session_id"]) for s in ("cart", "checkout", "purchase")}
    return {
        "events": events,
        "sessions": int(len(with_df)),
        "reachPct": float(len(with_df) / n_all * 100) if n_all else None,
        "openToEventPct": float(len(cohort & opened) / len(opened) * 100) if opened else None,
        "eventToPurchasePct": conv_with,
        "conversionWithPct": conv_with,
        "conversionWithoutPct": conv_without,
        "liftRatio": (conv_with / conv_without) if conv_with is not None and conv_without else None,
        "netSalesPerSessionWithInr": float(with_df.net_sales_inr.mean()) if len(with_df) else None,
        "netSalesPerSessionWithoutInr": float(without_df.net_sales_inr.mean()) if len(without_df) else None,
        # Not a missing feature — a named gap. occurred_at is a random minute
        # within the session's hour here, so event → purchase minutes would
        # be the difference of two random numbers (see ORDER WITHIN A SESSION).
        "medianMinutesToPurchase": None,
        "timeToPurchaseNote": "not measurable: this dataset's timestamps are not sequenced within a session",
        "stepFunnel": step_funnel(
            opened,
            [(e, journey_event_stage(e), _sessions_with_event(days, e)) for e in events],
            stage_sets,
        ),
        "around": [_around_event(days, e, all_sessions) for e in events],
    }


def _breakdown(prop: str, sessions: pd.DataFrame, steps: pd.DataFrame) -> list[dict]:
    """The scope's funnel by a session-constant property — per value:
    sessions, purchase rate, net sales per session, share reaching each stage."""
    if prop not in JOURNEY_BREAKDOWNS:
        raise MetricUnsupported(f"breakdown must be one of {list(JOURNEY_BREAKDOWNS)}")
    reached = steps.drop_duplicates(["munim_session_id", "stage"])
    prop_of = sessions.set_index("munim_session_id")[prop]
    reached = reached.assign(value=reached.munim_session_id.map(prop_of))
    per_stage = reached.groupby(["value", "stage"]).size()
    rows = []
    for value, grp in sessions.groupby(prop):
        n = int(len(grp))
        rows.append({
            "value": str(value),
            "sessions": n,
            "purchaseRatePct": _purchase_rate(grp),
            "netSalesPerSessionInr": float(grp.net_sales_inr.mean()) if n else None,
            "stageSharePct": {s: float(per_stage.get((value, s), 0) / n * 100) if n else None for s in JOURNEY_STAGES},
        })
    rows.sort(key=lambda r: r["sessions"], reverse=True)
    return rows


def journeys_payload(days: int, events: list[str], top: int, compare: bool = False, breakdown: str | None = None) -> dict:
    """Everything the Journeys tile draws, from the same frames the registry
    functions read. `events` (≤3, AND) defines the segment: `segment` is the
    cohort's funnel block, `rest` (compare=True) the complement's, `all` the
    unsegmented window's — always present. `eventStats` is the Mixpanel-style
    panel for the chosen events; `breakdown` (device_type | utm_source) cuts
    the scope's funnel by that property."""
    if days not in JOURNEY_WINDOWS:
        raise MetricUnsupported(f"days must be one of {list(JOURNEY_WINDOWS)}")
    events = _check_events(events, "journeys")

    all_sessions, steps_all = _scope(days, None)
    n_all = int(len(all_sessions))
    cohort = _segment(days, events)

    blocks = {"all": _funnel_block("Everyone", all_sessions, steps_all, n_all, top)}
    scope_sessions, scope_steps = all_sessions, steps_all
    if cohort is not None:
        seg_sessions, seg_steps = _scope(days, cohort)
        blocks["segment"] = _funnel_block("Segment", seg_sessions, seg_steps, n_all, top)
        scope_sessions, scope_steps = seg_sessions, seg_steps
        if compare:
            rest_sessions, rest_steps = _scope(days, cohort, invert=True)
            blocks["rest"] = _funnel_block("Everyone else", rest_sessions, rest_steps, n_all, top)

    # Per-event session counts straight off all_sessions' event_mask — a
    # bitwise AND per event name, not the event-level scan
    # (ev.loc[_event_mask(ev, e), ...].nunique()) this used before 5-Sep.
    available = []
    for e in JOURNEY_EVENT_NAMES:
        derived = e in _DERIVED_EVENTS
        bit = 1 << JOURNEY_EVENT_BIT[e]
        available.append({
            "event": e,
            "stage": journey_event_stage(e),
            "sessions": int(((all_sessions.event_mask & bit) != 0).sum()),
            "derived": derived,
            "definition": _DERIVED_EVENTS[e][1] if derived else None,
        })
    available.sort(key=lambda r: r["sessions"], reverse=True)

    # windowStart/latestDate from all_sessions' own `date` column — exactly
    # the event-level min/max would give (every session's events fall on ONE
    # calendar day, so session dates and event dates cover the same range —
    # see _journey_events), with no need to fetch the event-level frame here.
    return {
        "days": days,
        "events": events,
        "compare": bool(compare and cohort is not None),
        "windowStart": str(all_sessions.date.min()) if len(all_sessions) else None,
        "latestDate": str(all_sessions.date.max()) if len(all_sessions) else None,
        "stages": list(JOURNEY_STAGES),
        "all": blocks["all"],
        "segment": blocks.get("segment"),
        "rest": blocks.get("rest"),
        "eventStats": _event_stats(days, events, all_sessions, cohort, steps_all) if cohort is not None else None,
        "breakdown": {"property": breakdown, "rows": _breakdown(breakdown, scope_sessions, scope_steps)} if breakdown else None,
        "availableEvents": available,
    }


# ── Startup warm-up ─────────────────────────────────────────────────────────
def warm_board_frames() -> None:
    """Build the Web Flow board's heavy shared frames once, at startup, with
    the SAME arguments the real endpoints call — so the warm build's cache key
    is the one requests hit (main._warm_web_flow_cache's rationale: the first
    build after a data-version change was blowing past the deployed dev
    service's ~45-60s upstream timeout on a small Fly VM).

    Engine-aware since 8-Sep. A builder that has been converted to SQL has no
    3.3M-row frame to warm under METRIC_ENGINE=duckdb — calling it here would
    build exactly the frame the engine exists to avoid, and hold it for the
    process lifetime. Each `if not duck` below names the builder that moved;
    converting the next one means moving its line into that branch."""
    _search_funnel_frame(None, {"lastNDays": 7})
    _payment_attempt_frame(None, None)
    _payment_funnel_frame(None, {"lastNDays": 7})
    _error_session_frame(None, None)
    _sku_funnel_frame(None, {"lastNDays": 30})


def warm_journey_frames() -> None:
    """The Journeys tile's compact per-session table — the one build (~10s on
    a developer laptop) every /journeys request is then a sub-second filter
    over. Separate from warm_board_frames so main.py keeps running the two
    SEQUENTIALLY (building both at once put the boot-time RSS peak ~1.4GB
    above the settled figure, and it is the peak that OOM-kills a Fly VM)."""
    _journey_session_compact()
