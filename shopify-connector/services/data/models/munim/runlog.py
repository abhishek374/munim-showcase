"""The Munim export's run log: one JSON line per export / refresh, for debugging.

    <brand>/v3/.export/runs.jsonl     newest last, the last MAX_RUNS runs

`v3/.export/` is the exporter's own dot folder: Munim never reads it as a table and delivery
skips it. Each export builds a new `v3/` and swaps it in, so the log is copied into the new
folder before the swap (export.py), and a run that fails before the swap appends to the live
folder's log. A failed run always writes its record.

A record (all keys always present; null when not known):

    run_id, tenant, trigger (sync | manual | full), started_at, finished_at, seconds,
    status (ok | failed), error, stage (export | deliver | munim-build; where it failed),
    mode (full | incremental | no-change), full_reason, cutoff, why, window {from, to},
    changed (base tables whose bytes changed),
    tables: {table: {rows_before, rows_after, rows_replaced, min_date, max_date, bytes,
                     changed, kind (base | derived)}},
    derived: {ran, tables (the derived tables whose files changed), seconds, status, error};
             status "deferred" (+ note "derived: deferred to Munim") when Munim builds them
    delivery: {kind, status, error, files | uploaded, reload}
    munim_build: Munim's own derived build of this delivery (its GET /api/brand/refresh/<runId>:
             runId, status ok | failed | unknown, stage, changed, derived, seconds, error), or null

`rows_replaced`: the rows the run wrote anew: for a spliced day-grain table the rows dated on
or after the cutoff, for any other table whose file changed all its rows, else 0.
"""
from __future__ import annotations

import json
import os
import secrets
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import duck

from tenancy import sql_path

RUNS_FILE = "runs.jsonl"
MAX_RUNS = 500
STATE_DIR = ".export"           # = export.STATE_DIR (not imported: export imports this module)
# preferred row-date column per table; otherwise the first DATE / TIMESTAMP column
_DATE_COLUMNS = ("date", "order_date", "snapshot_date", "period_start", "refund_date", "visit_date",
                 "first_purchase_date", "month_start", "origin_date")


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def new_run_id() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)


def log_path(brand_dir: Path) -> Path:
    return Path(brand_dir) / "v3" / STATE_DIR / RUNS_FILE


def _files_by_table(v3: Path) -> dict[str, list[Path]]:
    """{table: its parquet files} for what Munim reads (top level + one partition level)."""
    out: dict[str, list[Path]] = {}
    if not v3.exists():
        return out
    for p in v3.iterdir():
        if p.name[0] in "._":
            continue
        if p.is_file() and p.suffix == ".parquet":
            out.setdefault(p.stem, []).append(p)
        elif p.is_dir():
            files = sorted(f for f in p.iterdir() if f.is_file() and f.suffix == ".parquet")
            if files:
                out[p.name] = files
    return out


def _same(a: list[Path], b: list[Path]) -> bool:
    """The same files: the same names and, per name, the same file (a hard link) or bytes."""
    if [p.name for p in a] != [p.name for p in b]:
        return False
    for x, y in zip(a, b):
        try:
            if os.path.samefile(x, y):
                continue
        except OSError:
            return False
        if x.stat().st_size != y.stat().st_size or x.read_bytes() != y.read_bytes():
            return False
    return True


def _stats(con, files: list[Path], *, since: str | None = None, since_column: str | None = None) -> dict:
    src = "read_parquet([" + ", ".join(f"'{sql_path(f)}'" for f in files) + "], union_by_name = true)"
    cols = con.execute(f"DESCRIBE SELECT * FROM {src}").fetchall()
    names = {c[0]: c[1] for c in cols}
    dcol = next((c for c in _DATE_COLUMNS if c in names), None) or next(
        (c[0] for c in cols if c[1] == "DATE" or c[1].startswith("TIMESTAMP")), None)
    q = "count(*)"
    if dcol:
        q += f', min("{dcol}")::DATE::VARCHAR, max("{dcol}")::DATE::VARCHAR'
    if since and since_column and since_column in names:
        q += f', count(*) FILTER (WHERE "{since_column}"::DATE >= DATE \'{since}\')'
    r = con.execute(f"SELECT {q} FROM {src}").fetchone()
    out = {"rows": r[0], "min_date": r[1] if dcol else None, "max_date": r[2] if dcol else None,
           "bytes": sum(f.stat().st_size for f in files)}
    if since and since_column and since_column in names:
        out["since_rows"] = r[-1]
    return out


def table_report(before_v3: Path | None, after_v3: Path, *, base: set[str], cutoff: str | None,
                 spliced: dict[str, str]) -> dict[str, dict]:
    """Per table of `after_v3`: rows before (in `before_v3`) and after, rows replaced, the date
    range, bytes, and whether its files changed. Unchanged tables are counted once."""
    before = _files_by_table(before_v3) if before_v3 else {}
    after = _files_by_table(after_v3)
    con = duck.connect()
    out: dict[str, dict] = {}
    try:
        for t in sorted(set(before) | set(after)):
            a, b = after.get(t), before.get(t)
            changed = not (a and b and _same(a, b))
            sa = _stats(con, a, since=cutoff, since_column=spliced.get(t)) if a else None
            sb = (sa if not changed else _stats(con, b)) if b else None
            if not changed:
                replaced = 0
            elif cutoff and b and sa and "since_rows" in sa:
                replaced = sa["since_rows"]
            else:
                replaced = sa["rows"] if sa else 0
            out[t] = {
                "kind": "base" if t in base else "derived",
                "rows_before": sb["rows"] if sb else None,
                "rows_after": sa["rows"] if sa else None,
                "rows_replaced": replaced,
                "min_date": sa["min_date"] if sa else None,
                "max_date": sa["max_date"] if sa else None,
                "bytes": sa["bytes"] if sa else 0,
                "changed": changed,
            }
    finally:
        con.close()
    return out


def record(**kw) -> dict:
    """A record with every key present (see the module docstring)."""
    rec = {k: None for k in ("run_id", "tenant", "trigger", "started_at", "finished_at", "seconds", "status",
                             "error", "stage", "mode", "full_reason", "cutoff", "why", "window", "changed",
                             "tables", "derived", "delivery", "munim_build")}
    rec.update(kw)
    return rec


def append(brand_dir: Path, rec: dict, *, max_runs: int = MAX_RUNS) -> Path:
    """Append one record, keeping the last `max_runs`; written to a temp file and replaced."""
    path = log_path(brand_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    lines = [ln for ln in lines if ln.strip()][-(max_runs - 1):] if max_runs > 1 else []
    lines.append(json.dumps(rec, ensure_ascii=False, default=str, separators=(",", ":")))
    tmp = path.with_name(f".{RUNS_FILE}.tmp-{secrets.token_hex(4)}")
    try:
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return path


def _when(iso) -> datetime | None:
    try:
        t = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def read(brand_dir: Path, limit: int = 20, before: str | None = None) -> list[dict]:
    """The last `limit` runs, newest first; with `before` (ISO), only runs that started before
    it (the refresh log's paging). A line that does not parse is skipped."""
    path = log_path(brand_dir)
    if not path.exists():
        return []
    cut = _when(before) if before else None
    out = []
    for ln in reversed(path.read_text(encoding="utf-8").splitlines()):
        if len(out) >= limit:
            break
        try:
            rec = json.loads(ln)
        except ValueError:
            continue
        if cut is not None:
            t = _when(rec.get("started_at"))
            if t is None or t >= cut:
                continue
        out.append(rec)
    return out


def carry_over(prev_v3: Path, new_v3: Path) -> None:
    """Copy the previous log into the v3/ about to be swapped in (a copy, never a link: the
    previous folder is removed after the swap)."""
    src = prev_v3 / STATE_DIR / RUNS_FILE
    if src.exists():
        dst = new_v3 / STATE_DIR / RUNS_FILE
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(src.read_bytes())
