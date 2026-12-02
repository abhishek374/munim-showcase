"""After a sync: re-export the tenant's Munim brand folder and deliver it.

The API calls POST /internal/munim/refresh (main.py) after a successful sync of a tenant that
has a Munim board (MUNIM_BOARDS). This runs the export (incremental unless a full rebuild is
due, export.py), then delivers the folder per MUNIM_DELIVERY and asks Munim to reload
(deliver.py). One refresh per tenant at a time: a second call while one runs is refused
(`Busy`), and the next sync's refresh picks the changes up.

Without a Munim checkout here (prod) the export writes the base tables only and Munim builds the
derived ones on install (export.py "Derived on Munim"); deliver.reload waits for that build and
the run record keeps its result (`munim_build`).

`live_refresh` is the hourly one (POST /internal/munim/live, live.py): today's part day only,
written beside the settled export, then the same delivery. It shares the per-tenant lock.
"""
from __future__ import annotations

import logging
import threading
from collections import defaultdict
from pathlib import Path

from tenancy import check_tenant

from . import deliver, export, live, runlog

log = logging.getLogger("data.munim")
_running: dict[str, threading.Lock] = defaultdict(threading.Lock)


class Busy(RuntimeError):
    pass


def _record_delivery(rec: dict, delivered: dict | None) -> None:
    """The delivery's outcome on the run record, with Munim's own derived build (deliver.reload
    waits for it) as `munim_build`: a failed Munim build fails the run (stage munim-build)."""
    rec["delivery"] = ({"kind": None, "status": "not configured", "error": None} if delivered is None
                       else {"status": "ok", "error": None, **delivered})
    build = ((delivered or {}).get("reload") or {}).get("build")
    if build is not None:
        rec["munim_build"] = build
        if build.get("status") == "failed":
            rec.update(status="failed", stage="munim-build",
                       error=f"Munim build failed: {build.get('error') or build.get('stage')}"[:4000])
    rec["finished_at"] = runlog.now_iso()


def refresh(tenant_id: str, *, full: bool = False, out_root: Path | None = None, trigger: str = "sync") -> dict:
    """Export, deliver, and append the run (export + delivery) to v3/.export/runs.jsonl
    (runlog.py); a failed export or delivery is logged as a failed run and re-raised."""
    check_tenant(tenant_id)
    lock = _running[tenant_id]
    if not lock.acquire(blocking=False):
        raise Busy("a Munim refresh for this store is already running")
    trigger = "full" if full else trigger
    brand_dir = Path(out_root or export.brands_root()) / tenant_id
    try:
        try:
            out = export.export_brand(tenant_id, out_root, full=full, trigger=trigger, log_run=False)
        except Exception as e:
            rec = getattr(e, "run_record", None) or runlog.record(
                run_id=runlog.new_run_id(), tenant=tenant_id, trigger=trigger, started_at=runlog.now_iso(),
                finished_at=runlog.now_iso(), status="failed", stage="export", error=f"{type(e).__name__}: {e}")
            if export.worth_logging(brand_dir, e):
                export._append_run(brand_dir, rec)
            raise
        rec = out["run"]
        try:
            delivered = deliver.deliver(tenant_id, Path(out["path"]))
        except Exception as e:
            rec.update(status="failed", stage="deliver", error=f"{type(e).__name__}: {e}"[:4000],
                       delivery={"kind": None, "status": "failed", "error": f"{type(e).__name__}: {e}"[:4000]},
                       finished_at=runlog.now_iso())
            export._append_run(brand_dir, rec)
            raise
        _record_delivery(rec, delivered)
        export._append_run(brand_dir, rec)
        summary = {k: out[k] for k in ("tenantId", "mode", "fullReason", "cutoff", "changed", "swapped", "seconds",
                                      "window")}
        summary["freshness"] = {k: out["freshness"].get(k) for k in ("data_through", "last_day", "last_sync_at")}
        summary["delivered"] = delivered
        summary["runId"] = rec["run_id"]
        log.info("munim refresh %s: %s from %s, changed %s, %ss; delivered %s", tenant_id, out["mode"],
                 out["cutoff"], ",".join(out["changed"]) or "nothing", out["seconds"].get("total"),
                 (delivered or {}).get("kind"))
        return summary
    finally:
        lock.release()


def live_refresh(tenant_id: str, *, out_root: Path | None = None) -> dict:
    """Publish the live slice (live.py), deliver, and log the run (mode `live`)."""
    check_tenant(tenant_id)
    lock = _running[tenant_id]
    if not lock.acquire(blocking=False):
        raise Busy("a Munim refresh for this store is already running")
    brand_dir = Path(out_root or export.brands_root()) / tenant_id
    try:
        try:
            out = live.publish(tenant_id, out_root)
        except live.NotReady:
            raise
        except Exception as e:
            rec = getattr(e, "run_record", None)
            if rec is not None and brand_dir.exists():
                export._append_run(brand_dir, rec)
            raise
        rec = out["run"]
        try:
            delivered = deliver.deliver(tenant_id, Path(out["path"]))
        except Exception as e:
            rec.update(status="failed", stage="deliver", error=f"{type(e).__name__}: {e}"[:4000],
                       delivery={"kind": None, "status": "failed", "error": f"{type(e).__name__}: {e}"[:4000]},
                       finished_at=runlog.now_iso())
            export._append_run(brand_dir, rec)
            raise
        _record_delivery(rec, delivered)
        export._append_run(brand_dir, rec)
        block = out["live"] or {}
        log.info("munim live %s: through %s, %s sales hours; delivered %s", tenant_id, block.get("through"),
                 (block.get("tables") or {}).get(live.SALES), (delivered or {}).get("kind"))
        return {"tenantId": tenant_id, "mode": "live", "live": out["live"], "seconds": out["seconds"],
                "delivered": delivered, "runId": rec["run_id"]}
    finally:
        lock.release()
