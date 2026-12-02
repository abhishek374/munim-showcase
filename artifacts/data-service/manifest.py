"""data/v3/manifest.json — the data plane's version vector.

Phase 1 step 1 of docs/design/data-architecture-2026-09.md (§5.3 "Storage",
§6): every table publishes its own version (content hash), row count, date
column and min/max date, plus the source's `settling_days` (§0 decision 2:
7 for every source). The service reads the manifest for its `dataVersion`
and exposes the per-table versions on `/data/version`, so a refresh becomes
a file publish (write the files, write the manifest) rather than a deploy,
and a consumer can key a cache on the version of the ONE table it read.

Design constraints, deliberately:

* The manifest is derived from the files, never hand-edited. The only
  writer is `scripts/build_manifest.py` (which calls `build` + `write`), run
  as the last step after any generator. `write` is atomic (temp file, then
  `os.replace`) — the same publish discipline the bucket layout will use.
* `dataVersion` computed FROM the manifest is byte-identical to the one
  computed by hashing the files directly (same inputs: `v3/<file>` +
  sha256 per file). Introducing, deleting or regenerating the manifest
  therefore never changes `dataVersion` on its own and never forces a full
  re-warm of the materialization cache. `manifest.json` itself is not a
  data file and is not part of the hash.
* Staleness is judged by file SIZE, not mtime: `git checkout` and `docker
  COPY` rewrite mtimes, so an mtime check would call every deployed image
  stale. A same-size, different-bytes edit is a generator bug (the manifest
  is the only publish path); `check()` reports what it can see and the
  caller falls back to hashing the disagreeing files.
* This module is import-light (stdlib + pyarrow + pandas only, no FastAPI,
  no `main`) so the generator scripts can use it without booting the app.
"""
from __future__ import annotations

import hashlib

import layers as _layers
import json
import os
import tempfile
from datetime import date as Date, datetime, timezone
from pathlib import Path

MANIFEST_NAME = "manifest.json"
SCHEMA_VERSION = 1

# §0 decision 2 (8-Sep-2026): 7 days for every source, events included,
# because the partition column is the record's own date and late arrivals
# carry dates several days back. Per-source overrides go here when a real
# source declares something else; the value is published per table so the
# refresh planner and the effective-version keys read it, never a constant.
SETTLING_DAYS_DEFAULT = 7
SETTLING_DAYS: dict[str, int] = {}

# Which source produced a table. Today everything is synthetic (the
# scripts/gen_*.py generators). Real sources (email report, dlt Shopify,
# Meta, POS, own DBs) register here as they land — the source name is what
# a reconciliation report is keyed on.
SOURCE_DEFAULT = "synthetic"
SOURCES: dict[str, str] = {}


def default_source(data_dir: Path) -> str:
    """The source a table without a SOURCES entry is labelled with. A brand
    folder's v3 (munim-brand-contract.md §1: `<brand>/v3` beside its
    `brand.json`) takes brand.json's `source` (e.g. "shopify"), however the
    builder was pointed at it (MUNIM_BRAND_DIR or DATA_V3_DIR). Anything else —
    the legacy data/v3 — stays SOURCE_DEFAULT."""
    bj = Path(data_dir).parent / "brand.json"
    if bj.is_file():
        try:
            src = json.loads(bj.read_text(encoding="utf-8")).get("source")
        except (OSError, ValueError):
            src = None
        if src:
            return str(src)
    return SOURCE_DEFAULT

# Date column per table when it is not literally "date"/"snapshot_date".
# Mirrors main.METRIC_DATE_COLUMNS for the tables both know about (a test
# pins the agreement); adds the tables that only need it for the manifest's
# min/max reporting. None = known date-less.
DATE_COLUMNS: dict[str, str | None] = {
    "agg_drop_status": "launch_date",
    "fact_order_line": "order_date",
    "fact_web_event": "event_date",
    "fact_site_probe_minute": "observed_at",
    "bridge_client_customer": "first_linked_at",
    "fact_returns": "return_date",
    "fact_price_change": "changed_at",
    "dim_campaign": "sent_date",
    "agg_campaign": "sent_date",
    "comms_send": "sent_date",
    "drop_daily": "as_of_date",
    "stock_movement": "event_date",
    "dim_customer": "first_purchase_date",
    "fact_web_event_item": None,  # child of fact_web_event, no date of its own
    "bridge_order_meta_ad": "attributed_date",
    "dim_meta_ad": "launch_date",
    "forecast_month": "month_start",           # the month forecast (forecast_monthly.py)
    "forecast_month_backtest": "origin_date",
}
_DATE_GUESSES = ("date", "snapshot_date")
# Parquet only since 8-Sep-2026 (`scripts/csv_to_parquet.py`): CSV is not a
# served format, so it is not a manifest format either. A stray CSV is not a
# table — `tests/test_manifest.py::test_v3_holds_no_csv` fails on one.
_DATA_SUFFIXES = (".parquet",)


def data_files(data_dir: Path) -> list[Path]:
    """The data files the manifest (and dataVersion) covers, sorted: every
    .parquet directly under data_dir, plus the .parquet parts of every
    partitioned table — a subdirectory `<table>/` whose name does not start
    with `_` or `.` (`_intermediate/` is the generators' scratch, never a
    table). One level only, and the same rule main._compute_data_version and
    v3.table_files scan with."""
    if not data_dir.exists():
        return []
    files = [p for p in data_dir.iterdir() if p.is_file() and p.suffix in _DATA_SUFFIXES]
    for d in data_dir.iterdir():
        if d.is_dir() and d.name[0] not in "_.":
            files += [p for p in d.iterdir() if p.is_file() and p.suffix in _DATA_SUFFIXES]
    return sorted(files)


def table_name(path: Path, data_dir: Path | None = None) -> str:
    """The table a data file belongs to: its stem, or for a partition
    (`<data_dir>/<table>/<part>.parquet`) the directory it sits in."""
    if data_dir is not None and path.parent != data_dir:
        return path.parent.name
    return path.stem


def rel_name(path: Path, data_dir: Path) -> str:
    """How a data file is named in the manifest and in dataVersion: its path
    relative to the data dir, POSIX-separated — `dim_store.parquet`, or
    `sales_line/sales_line_2026-08.parquet` for a partition."""
    return path.relative_to(data_dir).as_posix()


def entry_files(entry: dict) -> list[str]:
    """The manifest file names one table entry stands for: [file] for a
    single-file table, the partition files for a partitioned one."""
    parts = entry.get("partitions")
    if parts:
        return [p["file"] for p in parts]
    return [entry["file"]] if entry.get("file") else []


def date_column(table: str, columns: list[str]) -> str | None:
    if table in DATE_COLUMNS:
        col = DATE_COLUMNS[table]
        return col if col in columns else None
    for c in _DATE_GUESSES:
        if c in columns:
            return c
    return None


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _iso_date(value) -> str | None:
    if value is None:
        return None
    if isinstance(value, bytes):
        value = value.decode("utf-8", "replace")
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, Date):
        return value.isoformat()
    text = str(value)
    if hasattr(value, "isoformat"):
        text = value.isoformat()
    return text[:10] if len(text) >= 10 else text


def _parquet_entry(path: Path) -> dict:
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    pf = pq.ParquetFile(path)
    schema = pf.schema_arrow
    columns = [f.name for f in schema]
    table = table_name(path)
    col = date_column(table, columns)
    entry: dict = {"format": "parquet", "rows": int(pf.metadata.num_rows), "dateColumn": col,
                   "minDate": None, "maxDate": None}
    if col is None:
        return entry
    idx = schema.get_field_index(col)
    minima, maxima = [], []
    for rg in range(pf.metadata.num_row_groups):
        stats = pf.metadata.row_group(rg).column(idx).statistics
        if stats is None or not stats.has_min_max:
            minima, maxima = [], []
            break
        minima.append(stats.min)
        maxima.append(stats.max)
    if not maxima:
        # Writer omitted statistics (dictionary columns sometimes do): read
        # the one column and reduce — still a projected read, not the table.
        arr = pf.read(columns=[col]).column(0)
        if arr.length() == 0:
            return entry
        mm = pc.min_max(arr)
        minima, maxima = [mm["min"].as_py()], [mm["max"].as_py()]
    entry["minDate"] = _iso_date(min(minima))
    entry["maxDate"] = _iso_date(max(maxima))
    return entry


def build(data_dir: Path, generated_at: datetime | None = None) -> dict:
    """Scan data_dir and return the manifest dict (not written)."""
    tables: dict[str, dict] = {}
    by_table: dict[str, list[Path]] = {}
    source_default = default_source(data_dir)
    for path in data_files(data_dir):
        by_table.setdefault(table_name(path, data_dir), []).append(path)
    for table, paths in by_table.items():
        parts = []
        for path in paths:
            part = _parquet_entry(path)
            st = path.stat()
            part.update({"file": rel_name(path, data_dir), "bytes": int(st.st_size),
                         "sha256": sha256_file(path)})
            parts.append(part)
        if len(parts) == 1 and paths[0].parent == data_dir:
            entry = parts[0]
        else:
            # A partitioned table: one entry, one version, the parts listed.
            # `sha256` is the digest of the parts' digests in file order, so
            # the table version (and dataVersion, which hashes per part)
            # moves when any part does; rows/bytes are sums; the date span
            # is the union of the parts' spans.
            h = hashlib.sha256()
            for p in parts:
                h.update(f"{p['file']}\n{p['sha256']}\n".encode())
            dated = [p for p in parts if p.get("minDate")]
            entry = {
                "format": "parquet",
                "file": f"{table}/",
                "partitions": parts,
                "rows": sum(p["rows"] for p in parts),
                "bytes": sum(p["bytes"] for p in parts),
                "sha256": h.hexdigest(),
                "dateColumn": parts[0].get("dateColumn"),
                "minDate": min(p["minDate"] for p in dated) if dated else None,
                "maxDate": max(p["maxDate"] for p in dated) if dated else None,
            }
        entry.update({
            "source": SOURCES.get(table, source_default),
            "settlingDays": SETTLING_DAYS.get(table, SETTLING_DAYS_DEFAULT),
            # The data layer (layers.py): raw / intermediate / aggregate /
            # dimension, what the table is derived from, and how often it
            # refreshes — published per table so a consumer keying a cache or
            # choosing a source reads the declaration, never a constant.
            **_layers.describe(table),
        })
        tables[table] = entry
    when = generated_at or datetime.now(timezone.utc)
    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": when.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "settlingDaysDefault": SETTLING_DAYS_DEFAULT,
        "tables": tables,
    }
    manifest["version"] = version_of(manifest)
    return manifest


def version_of(manifest: dict) -> str:
    """Content version of the data plane: sha256 over (file name, sha256)
    per table in name order. Independent of generatedAt, so regenerating
    identical files yields the identical version."""
    h = hashlib.sha256()
    for name in sorted(manifest.get("tables", {})):
        entry = manifest["tables"][name]
        h.update(f"{entry['file']}\n{entry['sha256']}\n".encode())
    return h.hexdigest()[:32]


def write(data_dir: Path, manifest: dict) -> Path:
    """Atomic publish: write next to the target, then os.replace."""
    target = data_dir / MANIFEST_NAME
    text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    fd, tmp = tempfile.mkstemp(prefix=".manifest-", suffix=".tmp", dir=str(data_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return target


def load(data_dir: Path) -> dict | None:
    """The manifest as published, or None when absent/unreadable/wrong schema."""
    path = data_dir / MANIFEST_NAME
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != SCHEMA_VERSION:
        return None
    if not isinstance(manifest.get("tables"), dict):
        return None
    return manifest


def check(manifest: dict, data_dir: Path) -> dict[str, str]:
    """Cheap (stat-only) disagreement between the manifest and the files:
    {file name: reason}. Empty means the manifest describes exactly the
    data files present. Reasons: 'missing' (in manifest, not on disk),
    'unlisted' (on disk, not in manifest), 'size' (bytes differ)."""
    problems: dict[str, str] = {}
    on_disk = {rel_name(p, data_dir): p for p in data_files(data_dir)}
    listed: set[str] = set()
    for entry in manifest.get("tables", {}).values():
        # A partitioned entry is checked part by part; the directory itself
        # is not a file and is not listed.
        for part in (entry.get("partitions") or [entry]):
            name = part.get("file")
            listed.add(name)
            path = on_disk.get(name)
            if path is None:
                problems[name] = "missing"
            elif path.stat().st_size != part.get("bytes"):
                problems[name] = "size"
    for name in on_disk:
        if name not in listed:
            problems[name] = "unlisted"
    return problems


def is_current(data_dir: Path) -> bool:
    manifest = load(data_dir)
    return manifest is not None and not check(manifest, data_dir)
