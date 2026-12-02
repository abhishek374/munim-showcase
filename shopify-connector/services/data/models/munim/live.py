"""The live slice: today's part day, published hourly beside the settled export.

docs/architecture/munim-export.md "Live (hourly)". The complete-day export (export.py) holds
shop-local days up to `freshness.last_day` and never a part day. The live slice adds the
hours after it, up to the last orders pull rounded DOWN to the hour, in two files Munim's live
surfaces read and nothing else does:

    v3/live_sales_hourly.parquet           native_sales_hourly's columns + store_id, one row per
                                           shop-local hour with a sale, from the midnight after
                                           last_day up to (not incl.) live.through
    v3/live_session_funnel_hourly.parquet  native_session_funnel_hourly's columns, the same
                                           span, up to the sessions' own through (only when the
                                           store grants sessions)

and `capabilities.json` → `freshness.live`:

    "live": { "version": 1, "day": "2026-10-02",           # the shop-local day the slice reaches
              "from": "2026-10-02T00:00:00+05:30",         # = data_through (the settled edge)
              "through": "2026-10-02T08:00:00+05:30",      # sales complete up to (not incl.)
              "pulled_at": "2026-10-02T03:23:09Z", "generated_at": "...Z",
              "tables": {"live_sales_hourly": 5, "live_session_funnel_hourly": null},
              "sources": {"shopify/orders": {"pulledAt", "through"}, "shopify/sessions": {...}} }

Rules:
- Same SQL as the settled tables (tables.order_lines_sql / sales_hourly_sql /
  session_hourly_sql): one computation. Live figures are provisional (refunds and
  cancellations still land); the settled day replaces them when the export reaches it.
- An hour is in the slice only when the pull happened after it ENDED, so a part hour is never
  shown as a whole one, and an hour with no row before `through` is a real zero. After
  `through` nothing is known: Munim shows it as "not synced yet", never ₹0.
- Nothing settled is touched: no other v3/ file, no derived step, no forecast, and Munim's
  data version moves only by these two files and capabilities.json.
- No hour after the settled edge (through <= data_through): the files are removed and
  `freshness.live` is dropped, so Munim shows exactly the settled export.

Files are replaced by name (temp + rename), never written into: a v3/ file may be a hard link
shared with an earlier export (export.py), which must not change.
"""
from __future__ import annotations

import json
import os
import secrets
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import manifest
from tenancy import check_tenant, sql_path

from . import export, runlog, tables

VERSION = 1
SALES = "live_sales_hourly"
SESSIONS = "live_session_funnel_hourly"
FILES = (SALES, SESSIONS)


class NotReady(ValueError):
    """No complete-day export to lay the live slice beside yet."""


def _parse(ts: str | None) -> datetime | None:
    return datetime.fromisoformat(ts.replace("Z", "+00:00")) if ts else None


def pulled_at(stream: dict) -> datetime | None:
    """The latest pull of a stream, regular or live."""
    times = [t for t in (_parse(stream.get("lastPullAt")), _parse(stream.get("lastLivePullAt"))) if t]
    return max(times) if times else None


def floor_hour(ts: datetime, zone: ZoneInfo) -> datetime:
    return ts.astimezone(zone).replace(minute=0, second=0, microsecond=0)


def _iso_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _replace(con, sql: str, path: Path) -> int:
    tmp = path.with_name(f".{path.name}.tmp-{secrets.token_hex(4)}")
    try:
        con.execute(f"COPY ({sql}) TO '{sql_path(tmp)}' (FORMAT parquet)")
        n = con.execute(f"SELECT count(*) FROM read_parquet('{sql_path(tmp)}')").fetchone()[0]
        os.replace(tmp, path)
        return n
    finally:
        tmp.unlink(missing_ok=True)


def _local(dt: datetime) -> str:
    """A shop-local wall time as a DuckDB TIMESTAMP literal (created_local is naive local)."""
    return tables._q(dt.replace(tzinfo=None).isoformat(sep=" "))


def build(tenant_id: str, brand_dir: Path, *, now: datetime | None = None) -> dict:
    """Write the live slice into `brand_dir`/v3 and `freshness.live` into capabilities.json.
    Returns the live block (None when there is no live hour)."""
    check_tenant(tenant_id)
    v3 = brand_dir / "v3"
    caps_path = brand_dir / "capabilities.json"
    if not v3.is_dir() or not caps_path.exists():
        raise NotReady(f"tenant {tenant_id} has no Munim export yet")
    caps = json.loads(caps_path.read_text(encoding="utf-8"))
    fresh = caps.get("freshness") or {}
    if not fresh.get("data_through") or not fresh.get("last_day"):
        raise NotReady(f"tenant {tenant_id}'s export has no freshness block")
    tz = fresh.get("timezone") or "UTC"
    zone = ZoneInfo(tz)
    start = datetime.fromisoformat(fresh["data_through"]).astimezone(zone)    # midnight after last_day
    m = manifest.read(tenant_id)
    streams = m.get("streams") or {}
    orders_at = pulled_at(streams.get("shopify/orders") or {})
    through = floor_hour(orders_at, zone) if orders_at else None

    block = None
    if through is not None and through > start:
        con, present = tables.open_tenant(tenant_id)
        try:
            con.execute(f"""CREATE TEMP TABLE ol AS {tables.order_lines_sql(
                tz, f"l.order_date >= {tables._q(start.date().isoformat())}")}""")
            con.execute(f"CREATE TEMP TABLE ol_x AS {tables.OL_X_SQL}")
            span = f"created_local >= {_local(start)} AND created_local < {_local(through)}"
            sales = _replace(con, f"""SELECT h.*, {tables._q(tables.STORE_ID)} AS store_id
                                      FROM ({tables.sales_hourly_sql('ol_x', span)}) h ORDER BY period_start""",
                             v3 / f"{SALES}.parquet")
            sources = {"shopify/orders": {"pulledAt": _iso_z(orders_at), "through": through.isoformat()}}
            sess_rows = None
            sess = streams.get("shopify/sessions") or {}
            sess_at = pulled_at(sess) if sess.get("status") != "skipped" else None
            if "sessions_hourly" in present and sess_at is not None:
                s_through = min(floor_hour(sess_at, zone), through)
                if s_through > start:
                    sess_rows = _replace(con, tables.session_hourly_sql(
                        tenant_id, f"hour_start_local >= {_local(start)} AND hour_start_local < {_local(s_through)}"),
                        v3 / f"{SESSIONS}.parquet")
                    sources["shopify/sessions"] = {"pulledAt": _iso_z(sess_at), "through": s_through.isoformat()}
            if sess_rows is None:
                (v3 / f"{SESSIONS}.parquet").unlink(missing_ok=True)
        finally:
            con.close()
        last_hour = through - timedelta(hours=1)
        block = {
            "version": VERSION,
            "day": last_hour.date().isoformat(),
            "from": start.isoformat(),
            "through": through.isoformat(),
            "pulled_at": _iso_z(orders_at),
            "generated_at": _iso_z(now or datetime.now(timezone.utc)),
            "tables": {SALES: sales, SESSIONS: sess_rows},
            "sources": sources,
        }
    else:
        for name in FILES:
            (v3 / f"{name}.parquet").unlink(missing_ok=True)

    fresh = dict(fresh)
    if block:
        fresh["live"] = block
    else:
        fresh.pop("live", None)
    ts = dict(fresh.get("table_sources") or {})
    ts.update({SALES: "shopify/orders", SESSIONS: "shopify/sessions"})
    fresh["table_sources"] = dict(sorted(ts.items()))
    caps["freshness"] = fresh
    export._json(caps_path, caps)
    return block


def publish(tenant_id: str, out_root: Path | str | None = None, *, now: datetime | None = None,
            trigger: str = "live") -> dict:
    """build() for the tenant's brand folder, logged in the run log (mode `live`)."""
    root = Path(out_root) if out_root else export.brands_root()
    brand_dir = root / tenant_id
    t0 = time.perf_counter()
    rec = runlog.record(run_id=runlog.new_run_id(), tenant=tenant_id, trigger=trigger, started_at=runlog.now_iso(),
                        mode="live", changed=[], derived={"ran": False, "tables": [], "seconds": None,
                                                         "status": "skipped", "error": None})
    with export._locks[tenant_id]:
        try:
            block = build(tenant_id, brand_dir, now=now)
        except Exception as e:
            rec.update(status="failed", stage="live", error=f"{type(e).__name__}: {e}"[:4000],
                       finished_at=runlog.now_iso(), seconds=round(time.perf_counter() - t0, 2))
            e.run_record = rec
            raise
    rec.update(status="ok", finished_at=runlog.now_iso(), seconds=round(time.perf_counter() - t0, 2),
               changed=[t for t in FILES if block and block["tables"].get(t) is not None],
               window={"from": block["from"], "to": block["through"]} if block else None,
               why=[f"live through {block['through']}" if block else "no hour after the settled export"])
    return {"tenantId": tenant_id, "path": str(brand_dir), "live": block, "run": rec,
            "seconds": round(time.perf_counter() - t0, 2)}


def live_day_hours(block: dict | None, day: str) -> int:
    """Whole hours of `day` the live slice covers (tests and docs: Munim's own reader is
    brand.Freshness)."""
    if not block:
        return 0
    through = datetime.fromisoformat(block["through"])
    d = date.fromisoformat(day)
    if d < through.date():
        return 24
    return through.hour if d == through.date() else 0
