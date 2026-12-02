"""Build a brand's derived tables when d2c delivers its base tables only (d2c "derived on Munim").

d2c's exporter runs our scripts/build_derived.py itself when it has a Munim checkout (tests, dev
laptops). Its prod image has none, so there it delivers the BASE tables only, with
`current.json` saying `"derived": "munim"` and which v3 tables changed since the previous
delivery (d2c services/data/models/munim/deliver.py). The install (brand_install.py) then calls
`prepare()` on the new folder BEFORE it is swapped in:

1. carry over: our derived files from the live `v3/` are linked into the new one (every
   BUILDERS table and the `forecast_vintage/` history), except a table the delivery itself
   holds (`dim_sku`, `dim_customer`: d2c's base version, which our builders complete again);
2. plan: a FULL build when there is no record of the last install (`.munim/installed.json`),
   the derived code changed since (`code_version`), or a derived table is missing; a full build
   keeps only `forecast_vintage/` (append-only history no rebuild can recreate). Otherwise
   `--changed <tables>`: the tables whose delivered files differ from the last install's (our
   own record; d2c's `changed` is kept beside it in the status), `--rebuild dim_sku dim_customer`
   (their base version is back) and `--previous <live v3>` (a rebuilt table that comes out the
   same bytes does not propagate). An empty plan (the hourly live slice, a capabilities-only
   change) runs no builder: only the manifest is rewritten, in process;
3. build: `build_derived.py` in this service's own Python (sys.executable) over the new folder
   (DATA_V3_DIR set to it), the forecast and its vintage included;
4. capabilities: d2c wrote capabilities.json as if every derived table had rows, with
   `derived.metrics` holding each affected metric's parts; `reconcile_capabilities` recomposes
   them from the row counts the build wrote (d2c capabilities.compose, line for line).

Only then does the install swap `v3/` in (one rename) and replace the JSON files, so a reader
never sees a half-built folder. `.munim/` in the brand folder is ours: the install record and
`builds.jsonl` (the last 200 build results). The job runs in the background (main.py
POST /data/brand/install answers 202 with a run id), one per brand at a time; GET
/data/brand/build/{run_id} reports it.
"""
from __future__ import annotations

import contextvars
import hashlib
import importlib.util
import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

SERVICE = Path(__file__).resolve().parent
STATE_DIR = ".munim"
INSTALLED = "installed.json"
RUNS = "builds.jsonl"
MAX_RUNS = 200
VINTAGE = "forecast_vintage"
TIMEOUT_S = 1800
DEFERRED = "munim"


class Busy(RuntimeError):
    """A build for this brand is already running."""


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _builders():
    """scripts/build_derived.py as a module (its BUILDERS, sources_of, plan)."""
    mod = sys.modules.get("_munim_build_derived")
    if mod is None:
        spec = importlib.util.spec_from_file_location("_munim_build_derived", SERVICE / "scripts" / "build_derived.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules["_munim_build_derived"] = mod
        spec.loader.exec_module(mod)
    return mod


def derived_tables() -> list[str]:
    return list(_builders().BUILDERS)


def dual_tables() -> list[str]:
    """Tables a builder reads AND writes (dim_sku, dim_customer): d2c delivers their base version."""
    b = _builders()
    return [t for t in b.BUILDERS if t in b.sources_of(t)]


def code_version() -> str:
    """What our derived outputs depend on besides the data: a change means a full build."""
    h = hashlib.sha256()
    files = [SERVICE / "scripts" / "build_derived.py", SERVICE / "manifest.py", SERVICE / "layers.py",
             *SERVICE.glob("derived_*.py"), *SERVICE.glob("forecast_*.py"), *(SERVICE / "semantic").glob("*.sql")]
    for p in sorted(f for f in files if f.is_file()):
        h.update(p.name.encode())
        h.update(p.read_bytes())
    return h.hexdigest()[:16]


def _table(rel: str) -> str | None:
    """The v3 table of a delivered path `v3/<t>.parquet` or `v3/<t>/<file>`; None otherwise."""
    parts = rel.split("/")
    if parts[0] != "v3" or len(parts) < 2:
        return None
    return parts[1] if len(parts) > 2 else parts[1].rsplit(".", 1)[0]


def _link(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def carry_over(live_v3: Path, new_v3: Path, tables: list[str]) -> list[str]:
    """Link the live folder's files of `tables` (file or partition folder) into the new one,
    unless the new one already has that table. Returns the tables carried."""
    out = []
    if not live_v3.is_dir():
        return out
    for t in tables:
        f, d = live_v3 / f"{t}.parquet", live_v3 / t
        if (new_v3 / f"{t}.parquet").exists() or (new_v3 / t).exists():
            continue
        if f.is_file():
            _link(f, new_v3 / f.name)
            out.append(t)
        elif d.is_dir():
            for p in sorted(d.rglob("*")):
                if p.is_file() and not p.name.startswith("."):
                    _link(p, new_v3 / t / p.relative_to(d))
            out.append(t)
    return out


def _read_json(p: Path) -> dict | None:
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _write_json(p: Path, doc: dict) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp-{secrets.token_hex(4)}")
    try:
        tmp.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, p)
    finally:
        tmp.unlink(missing_ok=True)


def plan(brand_dir: Path, base: dict[str, str], d2c_changed: list[str] | None, *, code: str) -> dict:
    """{full, why, changed, rebuild} for a delivery whose v3 base files are `base` {rel: sha}."""
    rec = _read_json(brand_dir / STATE_DIR / INSTALLED)
    live = brand_dir / "v3"
    missing = [t for t in derived_tables() if t not in dual_tables()
               and not (live / f"{t}.parquet").exists() and not (live / t).is_dir()]
    why = None
    if rec is None:
        why = "no record of a previous install"
    elif rec.get("code") != code:
        why = "Munim's derived code changed"
    elif missing:
        why = "the live folder has no " + ", ".join(missing)
    if why:
        return {"full": True, "why": why, "changed": None, "rebuild": [], "d2cChanged": d2c_changed}
    before = rec.get("base") or {}
    changed = sorted({_table(r) for r in set(base) | set(before) if base.get(r) != before.get(r)} - {None})
    rebuild = [t for t in dual_tables() if any(_table(r) == t for r in base)]
    return {"full": False, "why": "incremental", "changed": changed, "rebuild": rebuild, "d2cChanged": d2c_changed}


def run_build_derived(v3: Path, p: dict, previous: Path | None) -> str:
    """scripts/build_derived.py over `v3` in this service's Python. Returns its report."""
    args = [sys.executable, "scripts/build_derived.py", "--dir", str(v3)]
    if not p["full"]:
        args += [a for t in p["changed"] for a in ("--changed", t)]
        args += [a for t in p["rebuild"] for a in ("--rebuild", t)]
        if previous is not None and previous.is_dir():
            args += ["--previous", str(previous)]
    env = {**os.environ, "DATA_V3_DIR": str(v3), "PYTHONIOENCODING": "utf-8"}
    env.pop("MUNIM_BRAND_DIR", None)
    proc = subprocess.run(args, cwd=SERVICE, env=env, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=TIMEOUT_S)
    if proc.returncode != 0:
        raise RuntimeError(f"build_derived.py exited {proc.returncode}: {(proc.stdout + proc.stderr)[-3000:]}")
    return proc.stdout


def table_rows(v3: Path, tables: list[str]) -> dict[str, int]:
    """Rows per table from the Parquet footers (a partition folder: summed); absent = 0."""
    import pyarrow.parquet as pq  # noqa: PLC0415

    out = {}
    for t in tables:
        f, d = v3 / f"{t}.parquet", v3 / t
        files = [f] if f.is_file() else sorted(d.glob("*.parquet")) if d.is_dir() else []
        out[t] = int(sum(pq.ParquetFile(x).metadata.num_rows for x in files))
    return out


# d2c capabilities.REASON_RULES / reason_of, line for line: the reason code of one unblocker
# clause, which the capability gate acts on (capability-gate.ts: raw columns are blocked only for
# a data reason, never for not_listed).
REASON_RULES = (
    ("Stock counts are not reliable", "data_quality"),
    ("Unit costs are entered for", "cost_missing"),
    ("days of orders", "history_short"),
    ("days of stock snapshots", "history_short"),
    ("checkout records", "data_quality"),
)


def reason_of(gap: str) -> str:
    for needle, code in REASON_RULES:
        if needle in gap:
            return code
    return "data_missing"


def compose(parts: dict, *, empty: set, has_forecast: bool) -> dict:
    """d2c capabilities.compose, line for line: a metric's status from its parts."""
    missing = [t for t in parts["sources"] if t in empty]
    gaps = (["The export has no " + ", ".join(missing)] if missing else []) + list(parts["pre"])
    if parts.get("forecast_gap") and not has_forecast:
        gaps.append(parts["forecast_gap"])
    gaps += parts["post"]
    if gaps:
        gaps = list(dict.fromkeys(gaps))
        return {"status": "no", "unblocker": "; ".join(gaps), "reason": reason_of(gaps[0]),
                "reasons": list(dict.fromkeys(reason_of(g) for g in gaps))}
    return dict(parts["ok"])


def reconcile_capabilities(doc: dict, rows: dict[str, int]) -> tuple[dict, list[str]]:
    """Finish a deferred capabilities.json (d2c capabilities.apply_derived) with the rows our
    build wrote. Returns (the document, the metrics whose status changed). A document that is
    not pending is returned as it is."""
    d = doc.get("derived") or {}
    if d.get("by") != DEFERRED or d.get("status") != "pending":
        return doc, []
    out = json.loads(json.dumps(doc))
    has_forecast = (rows.get(d.get("forecast_flag_table") or "") or 0) > 0
    out.setdefault("flags", {})["has_forecast"] = has_forecast
    empty = {t for t in d.get("tables") or [] if not rows.get(t)}
    moved = []
    for metric, parts in (d.get("metrics") or {}).items():
        new = compose(parts, empty=set(parts.get("empty_base") or []) | empty, has_forecast=has_forecast)
        if new != (out.get("metrics") or {}).get(metric):
            moved.append(metric)
        out.setdefault("metrics", {})[metric] = new
    out["derived"] = {"by": DEFERRED, "status": "built", "built_at": _now(),
                      "tables": {t: int(rows.get(t) or 0) for t in d.get("tables") or []}}
    return out, sorted(moved)


def prepare(brand_dir: Path, new_dir: Path, *, d2c_changed: list[str] | None, status: dict) -> dict:
    """The derived step for a deferred delivery assembled at `new_dir` (holding v3/ and the
    JSON files): carry over, plan, build, reconcile capabilities. Updates `status` as it goes."""
    t0 = time.perf_counter()
    new_v3, live_v3 = new_dir / "v3", brand_dir / "v3"
    code = code_version()
    base = {f"v3/{p.relative_to(new_v3).as_posix()}": _sha(p) for p in sorted(new_v3.rglob("*"))
            if p.is_file() and p.suffix == ".parquet"}
    p = plan(brand_dir, base, d2c_changed, code=code)
    status.update(stage="build", plan=p)
    keep = [VINTAGE] if p["full"] else [t for t in derived_tables() if t not in dual_tables()] + [VINTAGE]
    carried = carry_over(live_v3, new_v3, keep)
    builders = _builders()
    read = {s for t in builders.BUILDERS for s in builders.sources_of(t)}
    if not p["full"] and not read.intersection(p["changed"]):
        # nothing any builder reads changed (the live slice, capabilities, a table no builder
        # reads): every derived file stays as it is, the completed dim_sku / dim_customer too
        live_dual = [t for t in p["rebuild"] if (live_v3 / f"{t}.parquet").is_file()]
        for t in live_dual:
            (new_v3 / f"{t}.parquet").unlink(missing_ok=True)
        carried += carry_over(live_v3, new_v3, live_dual)
        p["rebuild"] = [t for t in p["rebuild"] if t not in live_dual]
    todo = [] if p["full"] else builders.plan(set(p["changed"]), set(p["rebuild"]))
    report = None
    if p["full"] or todo:
        report = run_build_derived(new_v3, p, live_v3)
    else:
        import manifest as _manifest  # noqa: PLC0415

        _manifest.write(new_v3, _manifest.build(new_v3))
    derived = {"ran": bool(report is not None), "full": p["full"], "builders": None if p["full"] else todo,
               "carried": carried, "seconds": round(time.perf_counter() - t0, 2),
               "report": (report or "")[-2000:] or None}
    status["derived"] = derived
    caps_path = new_dir / "capabilities.json"
    caps = _read_json(caps_path)
    moved: list[str] = []
    if caps is not None:
        tables = (caps.get("derived") or {}).get("tables") or []
        caps, moved = reconcile_capabilities(caps, table_rows(new_v3, tables))
        if (caps.get("derived") or {}).get("status") == "built":
            _write_json(caps_path, caps)
    status["capabilities"] = {"reconciled": bool(caps and (caps.get("derived") or {}).get("status") == "built"),
                              "changed": moved}
    return {"base": base, "code": code}


def _sha(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def record_install(brand_dir: Path, export_id: str | None, rec: dict) -> None:
    _write_json(brand_dir / STATE_DIR / INSTALLED, {"version": 1, "export_id": export_id, "installed_at": _now(),
                                                   "code": rec["code"], "base": rec["base"]})


# -- background jobs ----------------------------------------------------------------------------
_jobs: dict[str, dict] = {}
_running: dict[str, str] = {}          # brand dir -> run id
_guard = threading.Lock()


def _append_log(brand_dir: Path, status: dict) -> None:
    p = brand_dir / STATE_DIR / RUNS
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        lines = p.read_text(encoding="utf-8").splitlines() if p.exists() else []
        lines = (lines + [json.dumps(status, ensure_ascii=False)])[-MAX_RUNS:]
        _write_json_lines(p, lines)
    except OSError:
        pass


def _write_json_lines(p: Path, lines: list[str]) -> None:
    tmp = p.with_name(f".{p.name}.tmp-{secrets.token_hex(4)}")
    try:
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp, p)
    finally:
        tmp.unlink(missing_ok=True)


def start(brand_dir: Path, brand_id: str, export_id: str | None, work, *, d2c_changed=None) -> dict:
    """Run `work(status)` in the background for this brand; one at a time (Busy otherwise).
    The thread runs in a copy of the caller's context, so the request's brand (multi-brand)
    holds in it. Returns the status record (a copy)."""
    key = str(Path(brand_dir).resolve())
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)
    with _guard:
        if key in _running and _jobs.get(_running[key], {}).get("status") in ("queued", "running"):
            raise Busy(f"a build for {brand_id} is already running ({_running[key]})")
        status = {"runId": run_id, "brandId": brand_id, "exportId": export_id, "status": "running",
                  "stage": "fetch", "startedAt": _now(), "finishedAt": None, "seconds": None,
                  "plan": None, "derived": None, "capabilities": None, "install": None, "reload": None,
                  "error": None, "d2cChanged": d2c_changed,
                  # the machine holding this job (several data machines each hold a copy of the
                  # brand folder): the api-server pins its status calls to it
                  "machineId": os.getenv("FLY_MACHINE_ID")}
        _jobs[run_id] = status
        _running[key] = run_id
        if len(_jobs) > 500:
            for old in [r for r, s in _jobs.items() if s.get("status") not in ("queued", "running")][:100]:
                _jobs.pop(old, None)
    ctx = contextvars.copy_context()

    def run():
        t0 = time.perf_counter()
        try:
            work(status)
            status.update(status="ok", stage="done")
        except Exception as e:  # noqa: BLE001 - every failure is reported, the folder is untouched
            status.update(status="failed", error=f"{type(e).__name__}: {e}"[:4000])
            status["trace"] = traceback.format_exc()[-2000:]
        finally:
            status.update(finishedAt=_now(), seconds=round(time.perf_counter() - t0, 2))
            _append_log(Path(brand_dir), {k: v for k, v in status.items() if k not in ("trace", "notesDocs")})

    threading.Thread(target=ctx.run, args=(run,), name=f"brand-build-{brand_id}", daemon=True).start()
    return dict(status)


def get(run_id: str, brand_dir: Path | None = None) -> dict | None:
    """A run's status: this process's, else the brand's builds.jsonl (after a restart)."""
    s = _jobs.get(run_id)
    if s is not None:
        return dict(s)
    if brand_dir is not None:
        p = Path(brand_dir) / STATE_DIR / RUNS
        try:
            for line in reversed(p.read_text(encoding="utf-8").splitlines()):
                doc = json.loads(line)
                if doc.get("runId") == run_id:
                    return doc
        except (OSError, ValueError):
            return None
    return None
