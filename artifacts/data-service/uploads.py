"""Session-scoped upload tables (T11, 27-Sep-2026): an attached CSV/XLSX as a
DuckDB table the query engine can filter by, aggregate, and (one hop) join to.

The founder's words: "if I ask you to filter based on the list of SKUs in this
Excel file, you should be able to do it; if I want a list of accounts or pages,
you should be able to choose this CSV file as a database in the query engine."

What this module is
-------------------
* A registry of live upload tables — `upload_<12 hex>` → owner, file name,
  content hash, columns, row count, created/expires — and the DataFrame →
  DuckDB load behind it (`engine.create_table_from_frame`). Nothing here
  touches data/v3, the manifest or the data version: an upload is a real
  table in the ONE in-memory DuckDB catalog and nothing else.
* The owner check every reader goes through. `relation()` / `is_live()` /
  `resolve_upload()` answer only for the owner set on the current thread
  (`scoped_owner`, set by main.py's /data/metric and /data/v3/profile
  handlers for the request's lifetime — the same thread-local design as
  engine.time_budget, for the same reason: FastAPI runs a sync handler on
  one worker thread end to end, and threading an owner through every SQL
  builder's signature would touch thirty call sites to carry one string).
* Expiry. Default TTL 24 h, refreshed on every access, swept lazily on each
  uploads call and on each /data/metric call (`sweep`). Process restart
  loses every upload — documented; the API server re-registers on the next
  turn (same owner + same hash within TTL → the same table, `reused: true`).
* Sources (28-Sep-2026). The registry is THIS process's memory, and prod
  runs two machines: a table registered on one was "unknown upload table" on
  the other, which is why ASK_UPLOAD_TABLES came back off in prod within the
  hour. The api-server now keeps the parsed sheet as an object in the bucket
  and sends a short-lived signed link to it with every request that may
  touch an upload (header `x-upload-sources`); `ensure_sources` loads a
  table this machine does not hold from that link, through the same
  `register`, before the request is answered. A machine that was restarted,
  suspended or never saw the registration heals itself on first use.

What it deliberately is not: a loader. `v3.has_table` never claims an
upload (the universe is data/v3 and its derived tables); the allowlist for
an `upload_` name is THIS registry, checked with the owner.

Importable without FastAPI — the HTTP shapes (201/400/403/404/413) live in
main.py, which maps `UploadError.status` onto them.
"""
from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import logging
import math
import os
import re
import threading
import time
import urllib.request
from datetime import date as Date, datetime as DateTime, timezone
from typing import Any
from urllib.parse import urlsplit

import pandas as pd

import engine

PREFIX = "upload_"
NAME_RE = re.compile(r"^upload_[0-9a-f]{12}$")

MAX_ROWS = 50_000
MAX_COLUMNS = 64
MAX_CELLS = 1_000_000
DEFAULT_TTL_MINUTES = 24 * 60
MAX_TTL_MINUTES = 7 * 24 * 60
# A `valueFrom` subquery's DISTINCT count above this is refused (metric_sql
# `_filter_clause`): an IN-list of more than a few thousand keys is no longer
# "the SKUs in my sheet", it is a join, and the join grammar is the honest
# form for that.
VALUE_FROM_MAX_DISTINCT = 5_000

_lock = threading.RLock()
_registry: "dict[str, dict]" = {}
_owner = threading.local()


class UploadError(Exception):
    """A request about an upload table that cannot be honoured.

    `status` is the HTTP status main.py answers with: 400 (malformed body, or
    an `upload_` reference the metric path cannot resolve — a plan error the
    api-server's executor can retry from), 403 (someone else's table), 404
    (unknown or expired), 413 (over a size limit)."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _now() -> float:
    """Wall clock, as one seam so tests can move time (expiry)."""
    return time.time()


def is_upload_name(name) -> bool:
    return isinstance(name, str) and name.startswith(PREFIX)


def table_name(owner: str, content_hash: str) -> str:
    """Deterministic: the same file from the same owner is the same table, so
    a re-registration every turn is idempotent and a restart re-creates the
    name the api-server already holds. Another owner's identical file is a
    different table — the owner is in the digest."""
    digest = hashlib.sha256(f"{owner}\n{content_hash}".encode("utf-8")).hexdigest()
    return PREFIX + digest[:12]


# ── The request owner ────────────────────────────────────────────────────────
@contextlib.contextmanager
def scoped_owner(owner: "str | None"):
    """Bind `owner` to the current thread for the duration of one request."""
    prev = getattr(_owner, "value", None)
    _owner.value = owner
    try:
        yield
    finally:
        _owner.value = prev


def current_owner() -> "str | None":
    return getattr(_owner, "value", None)


# ── Registry ─────────────────────────────────────────────────────────────────
def _iso(ts: float) -> str:
    return DateTime.fromtimestamp(ts, tz=timezone.utc).replace(microsecond=0, tzinfo=None).isoformat() + "Z"


def _public(entry: dict, reused: bool = False) -> dict:
    return {
        "table": entry["table"],
        "owner": entry["owner"],
        "name": entry["name"],
        "hash": entry["hash"],
        "rowCount": entry["rowCount"],
        "columns": [dict(c) for c in entry["columns"]],
        "expiresAt": _iso(entry["expires"]),
        "reused": reused,
    }


def _drop(table: str) -> None:
    """Forget one table: registry entry, DuckDB table, engine caches."""
    _registry.pop(table, None)
    try:
        engine.drop_table(table)
    except Exception:
        pass
    engine.forget_table(table)


def sweep() -> int:
    """Drop every expired upload. Cheap when nothing is registered — it is
    called on every /data/metric request."""
    if not _registry:
        return 0
    now = _now()
    with _lock:
        dead = [t for t, e in _registry.items() if e["expires"] <= now]
        for t in dead:
            _drop(t)
    return len(dead)


def _live(table: str) -> "dict | None":
    """The registry entry if `table` exists and is unexpired (sweeping it
    otherwise). Refreshes the expiry: every access is a use."""
    with _lock:
        entry = _registry.get(table)
        if entry is None:
            return None
        if entry["expires"] <= _now():
            _drop(table)
            return None
        entry["expires"] = _now() + entry["ttlMinutes"] * 60
        return entry


def lookup(table: str, owner: "str | None") -> dict:
    """GET/DELETE/profile semantics: 404 unknown or expired, 403 wrong owner."""
    if not is_upload_name(table):
        raise UploadError(404, f"unknown upload table {table!r}")
    entry = _live(table)
    if entry is None:
        raise UploadError(404, f"unknown or expired upload table {table} — attach the file again")
    if not owner or entry["owner"] != owner:
        raise UploadError(403, f"upload table {table} belongs to another owner")
    return entry


def resolve_upload(table: str, owner: "str | None" = None) -> dict:
    """Metric-path semantics: ONE 400 for every way an `upload_` reference can
    fail to resolve (unknown, expired, another owner's), worded so the
    api-server's executor classifies it as a plan error and the answer can
    say what to do. `owner` defaults to the thread's scoped owner."""
    owner = current_owner() if owner is None else owner
    entry = _live(table) if is_upload_name(table) else None
    if entry is None or not owner or entry["owner"] != owner:
        raise UploadError(400, f"unknown upload table {table} — attach the file again")
    return entry


def is_live(table: str, owner: "str | None" = None) -> bool:
    if not is_upload_name(table):
        return False
    try:
        resolve_upload(table, owner)
        return True
    except UploadError:
        return False


def relation(table: str) -> str:
    """The SQL relation for a live upload the current owner may read — its
    quoted table name in the shared catalog. Raises UploadError otherwise
    (engine.relation delegates every `upload_` name here)."""
    resolve_upload(table)
    return engine.quote_ident(table)


def signature(table: str):
    """Staleness key for engine's schema/null caches: the registration instant,
    so a table re-created under the same name (same owner + hash after an
    expiry) never serves the previous copy's cached schema."""
    with _lock:
        entry = _registry.get(table)
    return ("upload", entry["created"]) if entry else None


def delete(table: str, owner: "str | None") -> None:
    lookup(table, owner)
    with _lock:
        _drop(table)


def describe(table: str, owner: "str | None") -> dict:
    return _public(lookup(table, owner), reused=True)


# ── Column names ─────────────────────────────────────────────────────────────
_IDENT_BAD = re.compile(r"[^A-Za-z0-9_]+")


def sanitise_columns(headers: list) -> list[str]:
    """The user's header text, made a safe identifier and de-duplicated.

    Case is kept ("SKU" stays "SKU" — it is what the person will name), runs
    of anything outside [A-Za-z0-9_] become one underscore, an empty or
    unnamed header becomes `col_<n>`, a leading digit gets `c_` in front, and
    duplicates — compared case-insensitively, because DuckDB identifiers are —
    get `_2`, `_3`, … The FINAL names are what the response reports and what
    every later reference must use."""
    out: list[str] = []
    seen: set[str] = set()
    for i, h in enumerate(headers):
        name = "" if h is None else str(h).strip()
        name = _IDENT_BAD.sub("_", name).strip("_")
        name = re.sub(r"_+", "_", name)
        if not name:
            name = f"col_{i + 1}"
        if name[0].isdigit():
            name = "c_" + name
        base, n = name, 1
        while name.lower() in seen:
            n += 1
            name = f"{base}_{n}"
        seen.add(name.lower())
        out.append(name)
    return out


# ── Type inference ───────────────────────────────────────────────────────────
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$")
_DMY_DATE_RE = re.compile(r"^\d{1,2}[/-]\d{1,2}[/-]\d{4}$")
_LEADING_ZERO_RE = re.compile(r"^[+-]?0\d")


def _is_missing(v) -> bool:
    if v is None:
        return True
    if isinstance(v, float) and math.isnan(v):
        return True
    if isinstance(v, str) and not v.strip():
        return True
    return False


def _numeric(values: list) -> "tuple[str, list] | None":
    """(DuckDB type, coerced values) when EVERY non-missing value is a number
    (a JSON number, or a string that parses as one — but never a zero-padded
    code like "0042", which is an identifier wearing digits)."""
    out: list = []
    integral = True
    for v in values:
        if _is_missing(v):
            out.append(None)
            continue
        if isinstance(v, bool):
            return None
        if isinstance(v, (int, float)):
            n = v
        elif isinstance(v, str):
            s = v.strip()
            if _LEADING_ZERO_RE.match(s) and not s.lstrip("+-").startswith("0."):
                return None
            try:
                n = float(s)
            except ValueError:
                return None
            if math.isnan(n) or math.isinf(n):
                return None
            if re.fullmatch(r"[+-]?\d+", s):
                n = int(s)
        else:
            return None
        if isinstance(n, float) and not n.is_integer():
            integral = False
        out.append(n)
    if integral and all(o is None or abs(o) < 2**63 for o in out):
        return "BIGINT", [None if o is None else int(o) for o in out]
    return "DOUBLE", [None if o is None else float(o) for o in out]


def _dates(values: list) -> "tuple[str, list] | None":
    """(DATE|TIMESTAMP, parsed values) when every non-missing value is an ISO
    date/datetime or a d/m/Y date (day first — this is an Indian retailer's
    sheet). Anything else stays text; a column of month names is a
    dimension, not a date axis."""
    parsed: list = []
    has_time = False
    for v in values:
        if _is_missing(v):
            parsed.append(None)
            continue
        if isinstance(v, (Date, DateTime)):
            ts = pd.Timestamp(v)
        elif isinstance(v, str):
            s = v.strip()
            if _ISO_DATE_RE.match(s):
                ts = pd.to_datetime(s, errors="coerce", utc=False)
            elif _DMY_DATE_RE.match(s):
                ts = pd.to_datetime(s, errors="coerce", dayfirst=True)
            else:
                return None
            if ts is pd.NaT or pd.isna(ts):
                return None
        else:
            return None
        if ts.tzinfo is not None:
            ts = ts.tz_convert(None)      # to naive UTC
        if ts != ts.normalize():
            has_time = True
        parsed.append(ts)
    return ("TIMESTAMP" if has_time else "DATE"), parsed


def _infer_frame(columns: list[str], rows: list) -> "tuple[pd.DataFrame, list[dict], list[str]]":
    """Per column: numeric if every value parses, else date if every value
    parses, else VARCHAR. Returns (frame, [{name,type}], SELECT expressions
    that cast each column to its inferred DuckDB type)."""
    frame: dict[str, Any] = {}
    types: list[dict] = []
    selects: list[str] = []
    for i, name in enumerate(columns):
        values = [r[i] for r in rows]
        q = engine.quote_ident(name)
        num = _numeric(values)
        if num is not None:
            t, vals = num
            frame[name] = pd.array(vals, dtype="Int64" if t == "BIGINT" else "Float64")
            selects.append(f"CAST({q} AS {t}) AS {q}")
            types.append({"name": name, "type": t})
            continue
        dt = _dates(values)
        if dt is not None:
            t, vals = dt
            frame[name] = pd.Series(vals, dtype="datetime64[us]")
            selects.append(f"CAST({q} AS {t}) AS {q}")
            types.append({"name": name, "type": t})
            continue
        frame[name] = pd.array([None if _is_missing(v) else str(v) for v in values], dtype="string")
        selects.append(f"CAST({q} AS VARCHAR) AS {q}")
        types.append({"name": name, "type": "VARCHAR"})
    return pd.DataFrame(frame, columns=list(columns)), types, selects


# ── Registration ─────────────────────────────────────────────────────────────
def register(owner, name, content_hash, columns, rows, ttl_minutes=None) -> dict:
    """Validate, infer, load. Returns the public shape (see main.py's route);
    raises UploadError(400|413)."""
    if not isinstance(owner, str) or not owner.strip():
        raise UploadError(400, "owner is required")
    if not isinstance(name, str) or not name.strip():
        raise UploadError(400, "name (the file name) is required")
    if not isinstance(content_hash, str) or not content_hash.strip():
        raise UploadError(400, "hash (the file's content hash) is required")
    if not isinstance(columns, list) or not columns:
        raise UploadError(400, "columns must be a non-empty list of header names")
    if not isinstance(rows, list) or not rows:
        raise UploadError(400, "rows must be a non-empty list of rows")
    if len(columns) > MAX_COLUMNS:
        raise UploadError(413, f"too many columns: {len(columns)} — the limit is {MAX_COLUMNS}")
    if len(rows) > MAX_ROWS:
        raise UploadError(413, f"too many rows: {len(rows):,} — the limit is {MAX_ROWS:,}")
    if len(rows) * len(columns) > MAX_CELLS:
        raise UploadError(
            413, f"too many cells: {len(rows) * len(columns):,} — the limit is {MAX_CELLS:,}")
    ttl = DEFAULT_TTL_MINUTES if ttl_minutes is None else ttl_minutes
    if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or ttl <= 0:
        raise UploadError(400, "ttlMinutes must be a positive number")
    ttl = min(int(ttl), MAX_TTL_MINUTES)
    width = len(columns)
    norm_rows: list = []
    for i, r in enumerate(rows):
        if not isinstance(r, list):
            raise UploadError(400, f"row {i + 1} is not a list of cells")
        if len(r) > width:
            raise UploadError(400, f"row {i + 1} has {len(r)} cells but there are {width} columns")
        norm_rows.append(list(r) + [None] * (width - len(r)))

    table = table_name(owner, content_hash)
    sweep()
    existing = _live(table)
    if existing is not None and existing["owner"] == owner:
        return _public(existing, reused=True)

    final_columns = sanitise_columns(columns)
    frame, types, selects = _infer_frame(final_columns, norm_rows)
    engine.create_table_from_frame(table, frame, ", ".join(selects))
    engine.forget_table(table)
    created = _now()
    entry = {
        "table": table,
        "owner": owner,
        "name": name.strip(),
        "hash": content_hash.strip(),
        "rowCount": len(norm_rows),
        "columns": types,
        "created": created,
        "expires": created + ttl * 60,
        "ttlMinutes": ttl,
    }
    with _lock:
        _registry[table] = entry
    return _public(entry, reused=False)


# ── Sources: load a table this machine does not hold ─────────────────────────
SOURCES_HEADER = "x-upload-sources"
MAX_SOURCES = 8
SOURCE_TIMEOUT_S = 10
# The registration body of a sheet at the row and cell limits is well under
# this; anything larger is not something the api-server wrote.
SOURCE_MAX_BYTES = 64 * 1024 * 1024
_LOOPBACK = ("127.0.0.1", "localhost", "::1")

_log = logging.getLogger("data-service.uploads")
_load_lock = threading.Lock()


def _allowed_hosts() -> list[str]:
    """UPLOAD_SOURCE_HOSTS — the bucket's host(s), comma-separated. Unset =
    nothing is fetched and a miss is the 400 it always was: this service
    never follows a link to a host nobody named."""
    return [h.strip().lower() for h in os.environ.get("UPLOAD_SOURCE_HOSTS", "").split(",") if h.strip()]


def host_allowed(url) -> bool:
    """https to a named host or a subdomain of one (a bucket-style host);
    plain http only to a loopback stand-in that is itself named."""
    if not isinstance(url, str):
        return False
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    if parts.scheme not in ("https", "http") or not host:
        return False
    if parts.scheme == "http" and host not in _LOOPBACK:
        return False
    return any(host == h or host.endswith("." + h) for h in _allowed_hosts())


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would leave the named host; refuse it."""

    def redirect_request(self, *args, **kwargs):
        return None


def _fetch_source(url: str) -> bytes:
    """GET the signed link. One seam, so tests need no network."""
    opener = urllib.request.build_opener(_NoRedirect)
    with opener.open(url, timeout=SOURCE_TIMEOUT_S) as r:
        data = r.read(SOURCE_MAX_BYTES + 1)
    if len(data) > SOURCE_MAX_BYTES:
        raise ValueError("source is larger than the limit")
    return data


def parse_sources(header) -> "list[tuple[str, str]]":
    """The header's (table, url) pairs — base64 of a JSON list of
    {"table", "url"}. Anything malformed is an empty list, never an error:
    the request then runs exactly as it would have without the header."""
    if not isinstance(header, str) or not header.strip():
        return []
    try:
        raw = header.strip()
        items = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
    except Exception:
        return []
    out: "list[tuple[str, str]]" = []
    for it in items if isinstance(items, list) else []:
        if isinstance(it, dict) and isinstance(it.get("table"), str) and isinstance(it.get("url"), str):
            if NAME_RE.match(it["table"]):
                out.append((it["table"], it["url"]))
    return out[:MAX_SOURCES]


def ensure_sources(header, owner: "str | None") -> list[str]:
    """Load every named table this machine does not hold, for `owner`.
    Returns the tables it loaded. Never raises: a link that is not allowed,
    cannot be read, or holds someone else's sheet leaves the table unknown,
    and the request answers as it did before there were sources."""
    if not owner:
        return []
    loaded: list[str] = []
    for table, url in parse_sources(header):
        with _lock:
            entry = _registry.get(table)
            if entry is not None and entry["expires"] > _now():
                continue
        if not host_allowed(url):
            _log.warning("upload source for %s refused: host not in UPLOAD_SOURCE_HOSTS", table)
            continue
        try:
            with _load_lock:
                if _live(table) is not None:
                    continue
                body = json.loads(_fetch_source(url))
                if not isinstance(body, dict) or body.get("owner") != owner:
                    _log.warning("upload source for %s refused: not this owner's sheet", table)
                    continue
                if table_name(owner, str(body.get("hash") or "").strip()) != table:
                    _log.warning("upload source for %s refused: the sheet is a different table", table)
                    continue
                register(owner, body.get("name"), body.get("hash"), body.get("columns"),
                         body.get("rows"), body.get("ttlMinutes"))
                loaded.append(table)
                _log.info("upload table %s loaded from its source", table)
        except Exception as e:  # noqa: BLE001 — the request must still be answered
            _log.warning("upload source for %s could not be loaded: %s", table, type(e).__name__)
    return loaded


def column_names(table: str) -> list[str]:
    with _lock:
        entry = _registry.get(table)
    return [c["name"] for c in (entry or {}).get("columns", [])]


def resolve_column(table: str, column) -> "str | None":
    """The upload's real column for a caller's spelling: exact first, then
    case-insensitive (DuckDB identifiers are), else None."""
    names = column_names(table)
    if column in names:
        return column
    if isinstance(column, str):
        low = {n.lower(): n for n in names}
        return low.get(column.strip().lower())
    return None


def _reset_for_tests() -> None:
    with _lock:
        for t in list(_registry):
            _drop(t)
