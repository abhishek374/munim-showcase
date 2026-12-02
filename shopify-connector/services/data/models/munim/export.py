"""Export one tenant's canonical Shopify tables as a Munim brand folder.

    cd services/data
    python -m models.munim.export --tenant t_pilot --out <brands root>
    python -m models.munim.export --tenant t_pilot --full      # force a full rebuild

Writes `<root>/<tenant>/` (contract: .agents/specs/munim-brand-contract.md §1):

    v3/                 Munim's base tables (tables.py), then the agg_* tables, the derived
                        dim_customer and manifest.json from Munim's own scripts/build_derived.py
    v3/.export/         this exporter's state for the next incremental run (Munim reads no
                        dot entry: manifest.data_files and v3.table_files skip them)
    brand.json          identity, plus `reviewed_questions` (presets.py) when the tenant has a
                        reviewed preset list
    capabilities.json   what the data can feed (capabilities.py), and since 4-Oct-2026 how
                        fresh it is (`freshness`, freshness.py)
    data_incidents.json the tenant's open and recently resolved data incidents
                        (incidents_file.py), only while DATA_INCIDENT_REGISTER is on

`<root>` is --out, else $MUNIM_BRANDS_ROOT, else DATA_DIR/munim/brands. The exporter owns
ONLY those entries. Everything else in the brand folder (semantic_overlay*.json,
business_context*.md, owner_profile.json, uploads/, business_targets.json,
profile_prefill.json, .context/, ...) belongs to other workstreams and is never moved,
deleted or rewritten. `v3/` is built in `<root>/.<tenant>.tmp-<hex>/v3` and swapped in by
rename (the old one goes to `<root>/.<tenant>.old-<hex>/v3`, then is removed); the two JSON
files are written to a temp file and replaced, so Munim never reads a half-written export.

Incremental (docs/architecture/munim-export.md "Refresh"): a re-export rebuilds only the days
that can still change and keeps the rest of the previous export.
- The cutoff: the first day of the orders settling window behind the previous export's last
  day (15 days by default, per tenant in settling.py), moved earlier to the first month whose
  canonical rows changed since the previous export (a row fingerprint per month), the order
  date of a refund that entered the window, and the first sale or snapshot of a variant whose cost, launch or stock item changed.
- The day-grain tables (tables.INCREMENTAL_TABLES) keep the previous rows before the cutoff;
  `sales_line` (one file per month) rewrites only the months from the cutoff's month. The
  other base tables are small and rebuilt whole.
- The new `v3/` starts as hard links to the previous one; a base file replaces its link only
  when its bytes changed. Munim's build_derived.py then runs with `--changed <those tables>`,
  so only the derived tables that read them are rebuilt (the forecast skips a run in which no
  sale, SKU or calendar row moved). A run in which nothing changed leaves `v3/` untouched.
- A full rebuild runs the first time, on `--full`, and whenever the export code, DuckDB, the
  timezone, the window's first day or the derived step changed. (No weekly one since
  4-Oct-2026: the incremental result is tested equal to a full one.) A full rebuild keeps
  Munim's `forecast_vintage/` (the forecasts published so far, append-only history that no
  rebuild can recreate).
The incremental result equals a full export (tests/test_munim_refresh.py).

Munim is never imported: build_derived.py runs as a subprocess with Munim's own Python
($MUNIM_PYTHON, else Munim's artifacts/data-service/.venv) from $MUNIM_REPO (else the
sibling checkout `../Analytics Platform/Munim`), with DATA_V3_DIR pointing at the new folder.

Derived on Munim (4-Oct-2026): where no Munim checkout and Python are found (d2c's prod image
has neither), the export writes the BASE tables only and Munim builds the derived ones when it
installs the delivery (Munim brand_build.py: `build_derived.py --changed` in its own data
service, swapped in whole). `run_derived="auto"` (the default) picks local when Munim is found,
else "munim"; True insists on local (MunimNotFound otherwise), False skips the step. In "munim"
mode the state records `derived: "munim"` (switching modes is a full rebuild), the run log says
`derived: deferred to Munim`, the delivery's current.json names the base tables that changed,
and capabilities.json is written for Munim to finish (capabilities.build `derived_by`).
`refresh.py` runs this after a sync and delivers the folder (deliver.py). Every run appends one
record to `v3/.export/runs.jsonl` (runlog.py), a failed one too.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import duckdb
import duck

import manifest
import settling as settling_mod
import tenancy
from metrics.sales import ORDER_FILTER
from tenancy import check_tenant, sql_path

import incident_detect

from . import capabilities, contract, freshness, incidents_file, presets, runlog, tables, targets

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
TENANTS_FILE = HERE / "tenants.json"
OWNED = ("v3", "brand.json", "capabilities.json", incidents_file.FILE)   # the only entries the exporter writes

STATE_DIR = ".export"            # inside v3/; a dot entry, so never a Munim table
STATE_FILE = "state.json"
VARIANT_FP = "variant_fp.parquet"
STATE_VERSION = 1
# Base tables that Munim's build_derived.py ALSO rewrites (it completes columns). An
# incremental run puts the base version back before build_derived runs their builders again,
# so they read exactly what a full run reads.
DUAL = ("dim_sku", "dim_customer")
# Munim's derived history: appended by its build_derived.py (one file per forecast origin) and
# never rebuilt from the base tables, so a full rebuild carries it over from the previous v3/.
KEEP_ON_FULL = ("forecast_vintage",)
DEFERRED = "munim"               # run_derived: Munim builds the derived tables on install
DEFERRED_NOTE = "derived: deferred to Munim"

_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)


class MunimNotFound(RuntimeError):
    """Munim's data service (and its Python) could not be located to run build_derived.py."""


class BuildDerivedFailed(RuntimeError):
    pass


def brands_root() -> Path:
    env = os.environ.get("MUNIM_BRANDS_ROOT")
    return Path(env) if env else tenancy.DATA_DIR / "munim" / "brands"


def tenant_config(tenant_id: str) -> dict:
    """Per-tenant export settings (models/munim/tenants.json). `stock_reliable` defaults to
    false: Shopify stock is often placeholder, and the Inventory board must not pretend."""
    cfg = json.loads(TENANTS_FILE.read_text(encoding="utf-8")) if TENANTS_FILE.exists() else {}
    return {"stock_reliable": False, **(cfg.get(tenant_id) or {})}


def resolve_derived(run_derived) -> bool | str:
    """True (local build_derived), False (none) or "munim" (deferred to Munim's install)."""
    if run_derived in (True, False, DEFERRED):
        return run_derived
    if run_derived not in (None, "auto"):
        raise ValueError(f"run_derived must be True, False, 'auto' or {DEFERRED!r}")
    try:
        munim_data_service()
        return True
    except MunimNotFound:
        return DEFERRED


def munim_data_service() -> tuple[Path, Path]:
    """(Munim's artifacts/data-service dir, the python to run it with)."""
    # Public snapshot: Munim is the repository this folder sits in (REPO = shopify-connector/).
    repo = Path(os.environ["MUNIM_REPO"]) if os.environ.get("MUNIM_REPO") else REPO.parent
    service = repo / "artifacts" / "data-service"
    if not (service / "scripts" / "build_derived.py").exists():
        raise MunimNotFound(f"Munim's scripts/build_derived.py not found under {repo}; set MUNIM_REPO")
    if os.environ.get("MUNIM_PYTHON"):
        py = Path(os.environ["MUNIM_PYTHON"])
    else:
        venv = service / ".venv"
        py = venv / "Scripts" / "python.exe" if os.name == "nt" else venv / "bin" / "python"
    if not py.exists():
        py = Path(sys.executable)  # public snapshot: no Munim venv, use this interpreter
    return service, py


def run_build_derived(v3_dir: Path, *, changed: list[str] | None = None, rebuild: list[str] | None = None,
                      previous: Path | None = None) -> str:
    """Munim's own aggregate build over the folder. Returns its report. With `changed`, only
    the builders those tables reach run (Munim's `--changed`); a Munim without that option
    gets a full build instead, which gives the same files."""
    service, py = munim_data_service()
    env = {**os.environ, "DATA_V3_DIR": str(v3_dir), "PYTHONIOENCODING": "utf-8"}
    base = [str(py), "scripts/build_derived.py", "--dir", str(v3_dir)]
    args = list(base)
    if changed is not None:
        args += [a for t in changed for a in ("--changed", t)]
        args += [a for t in rebuild or () for a in ("--rebuild", t)]
        if previous is not None:
            args += ["--previous", str(previous)]

    def run(argv):
        return subprocess.run(argv, cwd=service, env=env, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=1800)

    proc = run(args)
    if changed is not None and proc.returncode == 2 and "unrecognized arguments" in proc.stderr:
        proc = run(base)                   # an older Munim: everything, which is still right
    if proc.returncode != 0:
        raise BuildDerivedFailed(f"build_derived.py exited {proc.returncode}:\n{(proc.stdout + proc.stderr)[-4000:]}")
    return proc.stdout


def brand_doc(tenant_id: str, m: dict, cfg: dict) -> dict:
    acct = (m.get("accounts") or {}).get("shopify") or {}
    name = cfg.get("display_name") or acct.get("name") or tenant_id
    # The shop's public primary domain (https URL). The connector does not read Shopify's
    # `shop.primaryDomain` yet, so this is the manifest's value if a later pull records one,
    # else tenants.json, else null.
    website = acct.get("website") or acct.get("primaryDomain") or cfg.get("website")
    if website and not str(website).startswith(("http://", "https://")):
        website = f"https://{website}"
    doc = {
        "version": 1, "brand_id": tenant_id, "display_name": name, "short_name": cfg.get("short_name") or name,
        "description": cfg.get("description") or "", "logo_url": cfg.get("logo_url"),
        "currency": acct.get("currency") or "INR", "timezone": acct.get("timezone") or "UTC",
        "source": "shopify", "shop_domain": acct.get("accountRef"), "website": website or None,
        "stores": [{"id": tables.STORE_ID, "name": "Online store", "type": "online"}],
    }
    # Eval-judged EXACT presets (presets.reviewed.json); Munim shows only these when present.
    reviewed = presets.reviewed_questions(tenant_id)
    if reviewed:
        doc["reviewed_questions"] = reviewed
    return doc


def _json(path: Path, doc: dict) -> None:
    """Atomic: a temp file beside the target, then replace."""
    tmp = path.with_name(f".{path.name}.tmp-{secrets.token_hex(4)}")
    try:
        tmp.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


# -- incremental bookkeeping ------------------------------------------------------------------
def _write_incidents(tenant_id: str, final: Path, now: datetime) -> None:
    """data_incidents.json beside capabilities.json (incidents_file.py), only while
    DATA_INCIDENT_REGISTER is on; with it off the brand folder is exactly what it was."""
    if incident_detect.enabled():
        _json(final / incidents_file.FILE, incidents_file.build(tenant_id, now=now))


def code_version() -> str:
    """What a previous export must have been built with for its rows to be reused: this
    package's code and data files, the registry's order filter and the DuckDB version (its
    row hash feeds the fingerprints)."""
    h = hashlib.sha256()
    for p in sorted([HERE / "tables.py", HERE / "export.py", *(HERE / "data").glob("*.csv")]):
        h.update(p.name.encode())
        h.update(p.read_bytes())
    h.update(ORDER_FILTER.encode())
    h.update(duckdb.__version__.encode())
    return h.hexdigest()[:16]


def _sha(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def data_files(v3: Path) -> dict[str, Path]:
    """{relative POSIX path: file} for the parquet files Munim reads: top level, plus one
    level of partition folders (not `_`/`.`), the same rule as Munim's manifest.data_files."""
    if not v3.exists():
        return {}
    out = {p.name: p for p in v3.iterdir() if p.is_file() and p.suffix == ".parquet"}
    for d in v3.iterdir():
        if d.is_dir() and d.name[0] not in "_.":
            out.update({f"{d.name}/{p.name}": p for p in d.iterdir() if p.is_file() and p.suffix == ".parquet"})
    return out


def _table_of(rel: str) -> str:
    return rel.split("/", 1)[0] if "/" in rel else rel[: -len(".parquet")]


def _link_tree(src: Path, dst: Path) -> None:
    """dst = src as hard links (a copy where links are not possible), without the state
    folder. A later write REPLACES a name (temp file + rename), never writes into a linked
    file, so the previous export is never modified."""
    for p in src.rglob("*"):
        rel = p.relative_to(src)
        if rel.parts[0] == STATE_DIR:
            continue
        target = dst / rel
        if p.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(p, target)
        except OSError:
            shutil.copy2(p, target)


def read_state(v3: Path) -> dict | None:
    p = v3 / STATE_DIR / STATE_FILE
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return doc if doc.get("version") == STATE_VERSION else None


def fingerprints(con, start: str, end: str) -> dict[str, dict[str, list[int]]]:
    """Per canonical table, per month of its row date: [rows, XOR of row hashes]. A month
    whose fingerprint moved holds a changed, added or deleted row (an edit, a refund, a
    cancellation, a redaction), whatever its date and whatever the settling window says."""
    S, E = tables._q(start), tables._q(end)
    sqls = {
        "orders": f"SELECT order_date AS d, hash(o) AS h FROM c_orders o WHERE order_date BETWEEN {S} AND {E}",
        "order_lines": f"SELECT order_date AS d, hash(l) AS h FROM c_order_lines l WHERE order_date BETWEEN {S} AND {E}",
        "refund_lines": f"SELECT order_date AS d, hash(r) AS h FROM c_refund_lines r WHERE order_date BETWEEN {S} AND {E}",
        "return_lines": f"""SELECT o.order_date AS d, hash(r) AS h FROM c_return_lines r
                            JOIN (SELECT order_id, any_value(order_date) AS order_date FROM c_orders GROUP BY 1) o
                            USING (order_id) WHERE o.order_date BETWEEN {S} AND {E}""",
        "inventory_level_snapshot": f"SELECT snapshot_date AS d, hash(s) AS h FROM c_inventory_level_snapshot s "
                                    f"WHERE snapshot_date >= {S}",
    }
    out: dict[str, dict[str, list[int]]] = {}
    for name, sql in sqls.items():
        rows = con.execute(f"SELECT strftime(d, '%Y-%m'), count(*), bit_xor(h) FROM ({sql}) GROUP BY 1").fetchall()
        out[name] = {m: [int(n), int(x)] for m, n, x in rows}
    return out


def _variant_fp_sql() -> str:
    # what the day-grain rows read from the catalogue: unit cost (cogs, stock value), the
    # variant's stock item (the snapshot join) and its launch inputs (days since last sale of
    # a never-sold SKU)
    return """SELECT v.variant_id, hash(v.unit_cost, v.inventory_item_id, v.created_at, p.published_at) AS h
              FROM c_variants v LEFT JOIN c_products p USING (product_id)"""


def _first_day(month: str) -> str:
    return f"{month}-01"


def incremental_cutoff(con, prev: dict, prev_v3: Path, *, start: str, end: str, settling_days: int) -> tuple[str, list[str]]:
    """The first day an incremental export must rebuild, and why (each candidate named)."""
    prev_end = prev["window"]["to"]
    why: list[tuple[str, str]] = []
    settle = (date.fromisoformat(prev_end) - timedelta(days=max(settling_days, 1) - 1)).isoformat()
    why.append((settle, f"settling window ({settling_days} days)"))
    if end > prev_end:
        why.append(((date.fromisoformat(prev_end) + timedelta(days=1)).isoformat(), "new days"))
    now_fp = fingerprints(con, start, end)
    for table, months in now_fp.items():
        before = (prev.get("fingerprints") or {}).get(table) or {}
        moved = sorted(m for m in set(months) | set(before) if months.get(m) != before.get(m))
        if moved:
            why.append((_first_day(moved[0]), f"{table} changed from {moved[0]}"))
    # a refund dated after the previous export's last day now counts on its (older) order
    r = con.execute(f"""SELECT min(order_date)::VARCHAR FROM c_refund_lines
                        WHERE refund_date > {tables._q(prev_end)} AND refund_date <= {tables._q(end)}""").fetchone()[0]
    if r:
        why.append((r, "refund entered the window"))
    fp = prev_v3 / STATE_DIR / VARIANT_FP
    if fp.exists():
        con.execute(f"""CREATE OR REPLACE TEMP TABLE _changed_variants AS
            WITH n AS ({_variant_fp_sql()}), p AS (SELECT * FROM read_parquet('{sql_path(fp)}'))
            SELECT variant_id FROM n FULL JOIN p USING (variant_id) WHERE n.h IS DISTINCT FROM p.h""")
        lines = con.execute(f"""SELECT min(order_date)::VARCHAR FROM c_order_lines
                                WHERE variant_id IN (SELECT variant_id FROM _changed_variants)
                                  AND order_date BETWEEN {tables._q(start)} AND {tables._q(end)}""").fetchone()[0]
        prev_inv = prev_v3 / "inventory_snapshot.parquet"
        snaps = con.execute(f"""SELECT min(snapshot_date)::VARCHAR FROM read_parquet('{sql_path(prev_inv)}')
                                WHERE sku_id IN (SELECT variant_id FROM _changed_variants)""").fetchone()[0] \
            if prev_inv.exists() else None
        snaps_now = con.execute("""SELECT min(s.snapshot_date)::VARCHAR FROM c_inventory_level_snapshot s
                                   JOIN c_variants v USING (inventory_item_id)
                                   WHERE v.variant_id IN (SELECT variant_id FROM _changed_variants)""").fetchone()[0]
        for d, label in ((lines, "variant cost or launch changed (sales)"),
                         (snaps, "variant changed (stock)"), (snaps_now, "variant changed (stock)")):
            if d:
                why.append((d, label))
    else:
        why.append((start, "no variant fingerprint"))
    cutoff = max(start, min(d for d, _ in why))
    return cutoff, [f"{d} {label}" for d, label in sorted(why)]


def _full_reason(prev: dict | None, *, code: str, tz: str, start: str, end: str, run_derived: bool,
                 force: bool) -> str | None:
    if force:
        return "asked for"
    if prev is None:
        return "no previous export state"
    if prev.get("code") != code:
        return "export code changed"
    if prev.get("tz") != tz:
        return "timezone changed"
    if prev.get("derived") != run_derived:
        return "derived step changed"
    if (prev.get("window") or {}).get("from") != start:
        return "window start moved"
    if end < (prev.get("window") or {}).get("to", end):
        return "window end moved back"
    return None


def inputs_key(tenant_id: str, *, code: str, tz: str, window: tuple[str, str], cfg: dict, run_derived: bool,
               target_rows) -> str:
    """Everything an export reads, as one hash: the canonical files (size and mtime: a sync
    rewrites them, and so do a deletion or a customer redaction, which carry no run id), the
    window, the code, the tenant settings and the targets upload. The same key as the last
    export means there is nothing to rebuild."""
    h = hashlib.sha256()
    canon = tenancy.canonical_path(tenant_id, "orders").parent
    for p in sorted(canon.glob("*.parquet")) if canon.exists() else ():
        st = p.stat()
        h.update(f"{p.name}:{st.st_size}:{st.st_mtime_ns};".encode())
    h.update(json.dumps([code, tz, list(window), cfg, run_derived, [list(r) for r in target_rows or []]],
                        sort_keys=True, default=str).encode())
    return h.hexdigest()[:24]


def _count(v3: Path, table: str) -> int:
    srcs = contract.table_sources(v3)
    if table not in srcs:
        return 0
    con = duck.connect()
    try:
        return con.execute(f"SELECT count(*) FROM {srcs[table]}").fetchone()[0]
    finally:
        con.close()


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


# -- the export -------------------------------------------------------------------------------
def export_brand(tenant_id: str, out_root: Path | str | None = None, *, run_derived: bool | str = "auto",
                 stock_reliable: bool | None = None, now: datetime | None = None,
                 full: bool = False, incremental: bool = True, trigger: str | None = None,
                 log_run: bool = True) -> dict:
    """Build `<root>/<tenant_id>/` from this tenant's canonical tables only. Returns a summary
    (path, window, mode, cutoff, changed tables, rows per table, build_derived report,
    seconds per phase, and `run`: this run's log record). `incremental=False` is a full rebuild
    that keeps no state shortcuts (the reference the tests compare against); `full=True` is the
    on-demand rebuild. With `log_run` the record is appended to v3/.export/runs.jsonl (refresh.py
    passes False and appends it with the delivery's outcome); a failure appends a failed record
    and re-raises with it as the exception's `run_record`."""
    check_tenant(tenant_id)
    root = Path(out_root) if out_root else brands_root()
    trigger = trigger or ("full" if full else "manual")
    run_derived = resolve_derived(run_derived)
    t0 = time.perf_counter()
    progress: dict = {}
    rec = runlog.record(run_id=runlog.new_run_id(), tenant=tenant_id, trigger=trigger, started_at=runlog.now_iso())
    with _locks[tenant_id]:
        try:
            out = _export(tenant_id, root, run_derived=run_derived, stock_reliable=stock_reliable,
                          now=now, full=full or not incremental, progress=progress)
        except Exception as e:
            rec.update(_run_fields(progress), status="failed", stage="export",
                       error=f"{type(e).__name__}: {e}"[:4000], finished_at=runlog.now_iso(),
                       seconds=round(time.perf_counter() - t0, 2))
            e.run_record = rec
            if log_run and worth_logging(root / tenant_id, e):
                _append_run(root / tenant_id, rec)
            raise
    rec.update(_run_fields(progress), status="ok", finished_at=runlog.now_iso(),
               seconds=round(time.perf_counter() - t0, 2))
    out["run"] = rec
    if log_run:
        _append_run(root / tenant_id, rec)
    return out


def _run_fields(progress: dict) -> dict:
    mode = progress.get("mode")
    return {"mode": "no-change" if mode == "unchanged" else mode, "full_reason": progress.get("fullReason"),
            "cutoff": progress.get("cutoff"), "why": progress.get("why"), "window": progress.get("window"),
            "changed": progress.get("changed"), "tables": progress.get("tables"), "derived": progress.get("derived")}


def worth_logging(brand_dir: Path, e: Exception) -> bool:
    """A failed run is logged, except a store with no synced orders yet and no brand folder
    (ValueError before anything was built): the log never creates a folder for it."""
    return brand_dir.exists() or not isinstance(e, ValueError)


def _append_run(brand_dir: Path, rec: dict) -> None:
    """The run log never fails an export: a write error is logged and dropped."""
    try:
        runlog.append(brand_dir, rec)
    except OSError as e:                   # pragma: no cover - disk trouble
        print(f"munim run log not written: {e}", file=sys.stderr)


def _table_report(before: Path | None, after: Path, base: set[str], cutoff: str | None, spliced: bool) -> dict:
    cols = {t: re.sub(r"^CAST\((\w+) AS DATE\)$", r"\1", e) for t, e in tables.INCREMENTAL_TABLES.items()}
    cols["sales_line"] = "date"
    try:
        return runlog.table_report(before, after, base=base, cutoff=cutoff if spliced else None,
                                   spliced=cols if spliced else {})
    except Exception as e:                 # the log must not fail the export
        return {"_error": f"{type(e).__name__}: {e}"}


def _export(tenant_id, root: Path, *, run_derived, stock_reliable, now, full, progress: dict) -> dict:
    t0 = time.perf_counter()
    now = now or datetime.now(timezone.utc)
    root.mkdir(parents=True, exist_ok=True)
    cfg = tenant_config(tenant_id)
    if stock_reliable is not None:
        cfg["stock_reliable"] = stock_reliable
    m = manifest.read(tenant_id)
    tz = ((m.get("accounts") or {}).get("shopify") or {}).get("timezone") or "UTC"
    start, end = tables.export_window(tenant_id, m)
    progress["window"] = {"from": start, "to": end}
    # per tenant: config > return policy > 15 days (settling.py); the same days the sync labels
    settling, _ = settling_mod.orders_settling_days(tenant_id)
    code = code_version()

    # The exporter owns only OWNED inside the brand folder; nothing else there is touched.
    final = root / tenant_id
    prev_v3 = final / "v3"
    prev = read_state(prev_v3) if prev_v3.exists() else None
    reason = _full_reason(prev, code=code, tz=tz, start=start, end=end, run_derived=run_derived, force=full)
    progress.update(mode="full" if reason else "incremental", fullReason=reason)
    # The owner's targets upload (owner_profile.json files.targets_file): read, never moved.
    # business_targets.json is Munim's KPI-floor overrides, not sales targets: not read here.
    target_rows, targets_file, targets_error = targets.from_brand(final)
    key = inputs_key(tenant_id, code=code, tz=tz, window=(start, end), cfg=cfg, run_derived=run_derived,
                     target_rows=target_rows)
    if reason is None and prev.get("inputs") == key:
        # nothing an export reads has moved since the last one: v3/ stays as it is; only the
        # freshness (the pull times) and brand.json are written again
        counts = {t: _count(prev_v3, t) for t in sorted({_table_of(r) for r in prev["base"]})}
        progress.update(mode="unchanged", why=["inputs unchanged"], changed=[],
                        tables=_table_report(prev_v3, prev_v3, set(counts), None, False),
                        derived=_deferred_block() if run_derived == DEFERRED else
                        {"ran": False, "tables": [], "seconds": None, "status": "skipped", "error": None})
        caps = capabilities.build(tenant_id, prev_v3, stock_reliable=bool(cfg["stock_reliable"]), tables=counts,
                                  generated_at=now, targets_file=targets_file, targets_parse_error=targets_error,
                                  derived_by=DEFERRED if run_derived == DEFERRED else None)
        caps["freshness"] = freshness.build(m, window=(start, end), tz=tz, generated_at=now,
                                           settling_days=settling)
        _json(final / "brand.json", brand_doc(tenant_id, m, cfg))
        _json(final / "capabilities.json", caps)
        _write_incidents(tenant_id, final, now)
        secs = round(time.perf_counter() - t0, 2)
        return {"tenantId": tenant_id, "path": str(final), "window": {"from": start, "to": end},
                "mode": "unchanged", "fullReason": None, "cutoff": None, "why": ["inputs unchanged"], "changed": [],
                "swapped": False, "tables": counts, "buildDerived": None, "derivedChanged": None,
                "seconds": {"total": secs}, "freshness": caps["freshness"]}
    tmp = root / f".{tenant_id}.tmp-{secrets.token_hex(4)}"
    old = root / f".{tenant_id}.old-{secrets.token_hex(4)}"
    v3 = tmp / "v3"
    staging = tmp / "base"
    v3.mkdir(parents=True)
    staging.mkdir()
    timings: dict[str, float] = {}
    swapped = False
    try:
        con, present = tables.open_tenant(tenant_id)
        try:
            cutoff, why = None, []
            if reason is None:
                cutoff, why = incremental_cutoff(con, prev, prev_v3, start=start, end=end, settling_days=settling)
                if cutoff <= start:
                    reason, cutoff = "the changes reach the first day", None
            progress.update(mode="incremental" if cutoff else "full", fullReason=reason, cutoff=cutoff,
                            why=why or [reason])
            splice = tables.Splice(cutoff, prev_v3) if cutoff else None
            tables.build_base(con, staging, tenant_id=tenant_id, tz=tz, start=start, end=end, present=present,
                              targets=target_rows, splice=splice)
            fps = fingerprints(con, start, end)
            state_dir = v3 / STATE_DIR
            state_dir.mkdir()
            con.execute(f"COPY ({_variant_fp_sql()} ORDER BY 1) TO '{sql_path(state_dir / VARIANT_FP)}' (FORMAT parquet)")
        finally:
            con.close()
        timings["base"] = time.perf_counter() - t0

        # -- assemble: the previous export as links, then the base files that changed ------
        new_base = data_files(staging)
        prev_base: dict[str, str] = (prev or {}).get("base") or {}
        base_sha: dict[str, str] = {}
        changed: set[str] = set()
        if splice:
            _link_tree(prev_v3, v3)
            for rel, sha in prev_base.items():   # sales_line months before the cutoff: kept as they are
                if rel not in new_base and _table_of(rel) == "sales_line" and rel < f"sales_line/sales_line_{splice.since_month}":
                    if (v3 / rel).exists():
                        base_sha[rel] = sha
                        continue
                if rel not in new_base:       # a base file the new build no longer writes
                    (v3 / rel).unlink(missing_ok=True)
                    changed.add(_table_of(rel))
        for rel, path in new_base.items():
            sha = _sha(path)
            base_sha[rel] = sha
            if splice and prev_base.get(rel) == sha and (v3 / rel).exists():
                continue                      # same bytes: keep the previous file (its link)
            changed.add(_table_of(rel))
            (v3 / rel).parent.mkdir(parents=True, exist_ok=True)
            os.replace(path, v3 / rel)

        report = None
        derived_plan = None
        progress["changed"] = sorted(changed)
        progress["derived"] = {"ran": False, "tables": [], "seconds": None,
                               "status": "skipped" if run_derived else "off", "error": None}
        if run_derived == DEFERRED:
            progress["derived"] = _deferred_block()
        elif run_derived and (not splice or changed):
            t1 = time.perf_counter()
            progress["derived"].update(ran=True, status="running")
            if splice:
                # the dual tables go back to their BASE version so their builders (and any
                # builder before them) read exactly what a full run reads
                for t in DUAL:
                    src = staging / f"{t}.parquet"
                    if src.exists():
                        os.replace(src, v3 / f"{t}.parquet")
                derived_plan = sorted(changed)
            try:
                if splice:
                    report = run_build_derived(v3, changed=derived_plan,
                                               rebuild=[t for t in DUAL if t in present_tables(v3)], previous=prev_v3)
                else:
                    for keep in KEEP_ON_FULL:          # history, not a rebuildable table
                        if (prev_v3 / keep).is_dir():
                            _link_tree(prev_v3 / keep, v3 / keep)
                    report = run_build_derived(v3)
            except Exception as e:
                progress["derived"].update(status="failed", error=f"{type(e).__name__}: {e}"[-4000:],
                                           seconds=round(time.perf_counter() - t1, 2))
                raise
            timings["derived"] = time.perf_counter() - t1
            progress["derived"].update(status="ok", seconds=round(timings["derived"], 2))

        new_state = {
            "version": STATE_VERSION, "code": code, "tz": tz, "derived": run_derived, "inputs": key,
            "window": {"from": start, "to": end},
            "exportedAt": _iso(now),
            "lastFullAt": _iso(now) if not splice else prev.get("lastFullAt"),
            "mode": "incremental" if splice else "full", "cutoff": cutoff, "why": why or [reason],
            "changed": sorted(changed),
            "base": dict(sorted(base_sha.items())),
            "fingerprints": fps,
        }
        _json(state_dir / STATE_FILE, new_state)

        final.mkdir(parents=True, exist_ok=True)
        if splice and not changed:
            # nothing Munim reads moved: keep the live v3/ (and Munim's data version) as it is,
            # and only carry the new state over
            dst = prev_v3 / STATE_DIR
            dst.mkdir(exist_ok=True)
            for f in state_dir.iterdir():
                os.replace(f, dst / f.name)
            live = prev_v3
            progress["tables"] = _table_report(prev_v3, prev_v3, {_table_of(r) for r in base_sha}, cutoff, False)
        else:
            progress["tables"] = _table_report(prev_v3 if prev_v3.exists() else None, v3,
                                               {_table_of(r) for r in base_sha}, cutoff, bool(splice))
            if run_derived != DEFERRED:
                progress["derived"]["tables"] = sorted(t for t, v in progress["tables"].items()
                                                       if isinstance(v, dict) and v["kind"] == "derived" and v["changed"])
            runlog.carry_over(prev_v3, v3)     # the run log lives on in the new v3/
            moved = prev_v3.exists()
            if moved:
                old.mkdir()
                os.replace(prev_v3, old / "v3")
            try:
                os.replace(v3, final / "v3")
            except BaseException:
                if moved:                      # put the previous export back rather than lose it
                    os.replace(old / "v3", final / "v3")
                raise
            swapped = True
            live = final / "v3"

        # rows per BASE table, counted in the live folder (an incremental build wrote only part)
        counts = {t: _count(live, t) for t in sorted({_table_of(r) for r in base_sha})}
        caps = capabilities.build(tenant_id, live, stock_reliable=bool(cfg["stock_reliable"]), tables=counts,
                                  generated_at=now, targets_file=targets_file,
                                  targets_parse_error=targets_error,
                                  derived_by=DEFERRED if run_derived == DEFERRED else None)
        caps["freshness"] = freshness.build(m, window=(start, end), tz=tz, generated_at=now,
                                           settling_days=settling)
        _json(final / "brand.json", brand_doc(tenant_id, m, cfg))
        _json(final / "capabilities.json", caps)
        _write_incidents(tenant_id, final, now)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        shutil.rmtree(old, ignore_errors=True)
    timings["total"] = time.perf_counter() - t0
    return {"tenantId": tenant_id, "path": str(final), "window": {"from": start, "to": end},
            "mode": "incremental" if splice else "full", "fullReason": reason, "cutoff": cutoff, "why": why,
            "changed": sorted(changed), "swapped": swapped, "tables": counts, "buildDerived": report,
            "derivedChanged": derived_plan, "seconds": {k: round(v, 2) for k, v in timings.items()},
            "freshness": caps["freshness"]}


def _deferred_block() -> dict:
    return {"ran": False, "tables": [], "seconds": None, "status": "deferred", "by": DEFERRED, "error": None,
            "note": DEFERRED_NOTE}


def present_tables(v3: Path) -> set[str]:
    return {_table_of(r) for r in data_files(v3)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--out", type=Path, help="brands root (default $MUNIM_BRANDS_ROOT or DATA_DIR/munim/brands)")
    ap.add_argument("--no-derived", action="store_true", help="skip Munim's build_derived.py")
    ap.add_argument("--derived-on-munim", action="store_true",
                    help="base tables only: Munim builds the derived ones when it installs the delivery")
    ap.add_argument("--full", action="store_true", help="rebuild everything (else incremental when possible)")
    args = ap.parse_args(argv)
    mode = False if args.no_derived else DEFERRED if args.derived_on_munim else "auto"
    out = export_brand(args.tenant, args.out, run_derived=mode, full=args.full)
    for t, n in sorted(out["tables"].items()):
        print(f"  {t:32s} {n:>9,d} rows")
    if out["buildDerived"]:
        print(out["buildDerived"])
    mode = out["mode"] + (f" ({out['fullReason']})" if out["mode"] == "full" else f" from {out['cutoff']}")
    print(f"{mode}; changed: {', '.join(out['changed']) or 'nothing'}; seconds: {out['seconds']}")
    print(f"wrote {out['path']} ({out['window']['from']} .. {out['window']['to']}) at "
          f"{datetime.now(timezone.utc):%Y-%m-%dT%H:%M:%SZ}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
