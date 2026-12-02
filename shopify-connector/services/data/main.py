"""Data service: connectors, canonical models, the metric registry.

Internal only — the API is its sole caller. Connector credentials arrive per call
(decrypted by the API) and are never logged or stored here; when INTERNAL_TOKEN is
set every request must carry it in `x-internal-token`.
"""
from __future__ import annotations

import hmac
import logging
import os
from typing import Any

import envfile

envfile.load()

from fastapi import BackgroundTasks, FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

import deletion  # noqa: E402
import manifest  # noqa: E402
import metric_registry  # noqa: E402
import profile_context  # noqa: E402
import sync  # noqa: E402
from connectors.base import ConnectorAuthError, ConnectorError, Creds  # noqa: E402
from date_window import DateRangeError  # noqa: E402
from tenancy import TenantError, check_tenant  # noqa: E402

log = logging.getLogger("data")
# Our own info lines (profile prefill and research outcomes, context refreshes) reach the Fly
# log; without a handler Python drops everything below warning. Other libraries stay quiet.
if not log.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("[%(name)s] %(message)s"))
    log.addHandler(_h)
    log.setLevel(logging.INFO)
    log.propagate = False
app = FastAPI(title="munim-d2c data service")
INTERNAL_TOKEN = os.environ.get("INTERNAL_TOKEN") or ""


@app.middleware("http")
async def internal_only(request: Request, call_next):
    if INTERNAL_TOKEN and request.url.path != "/health":
        if not hmac.compare_digest(request.headers.get("x-internal-token", ""), INTERNAL_TOKEN):
            return JSONResponse({"error": "forbidden"}, status_code=403)
    return await call_next(request)


@app.exception_handler(ConnectorAuthError)
async def _auth(_: Request, e: ConnectorAuthError):
    return JSONResponse({"error": str(e), "code": "needs_reauth"}, status_code=401)


@app.exception_handler(ConnectorError)
async def _conn(_: Request, e: ConnectorError):
    return JSONResponse({"error": str(e), "code": "connector_error"}, status_code=422)


@app.exception_handler(TenantError)
@app.exception_handler(DateRangeError)
async def _bad(_: Request, e: Exception):
    return JSONResponse({"error": str(e), "code": "bad_request"}, status_code=400)


class CredsIn(BaseModel):
    accountRef: str
    secret: str = Field(repr=False)

    def creds(self) -> Creds:
        return Creds(account_ref=self.accountRef, secret=self.secret)


class PullIn(CredsIn):
    tenantId: str
    stream: str = "orders"
    cursor: str | None = None
    # the hourly light pull (sync.py "Live pulls"): the last ~day only; the cursor is not moved
    live: bool = False


class ContextRefreshIn(BaseModel):
    tenantId: str


class MetricIn(BaseModel):
    tenantId: str
    metric: str
    dateRange: dict[str, Any] | None = None
    dimensions: list[str] | None = None
    filters: list[dict[str, Any]] | None = None


@app.post("/internal/context/refresh", status_code=202)
def context_refresh(body: ContextRefreshIn, tasks: BackgroundTasks) -> dict[str, Any]:
    """After a Business profile save: merge owner_profile.json into business_context.md in
    the background. A no-op until the context builder is merged, or while the brand has no
    cached research (a save never starts a paid run)."""
    tenant = check_tenant(body.tenantId)
    tasks.add_task(profile_context.refresh, tenant)
    return {"queued": True, "builder": profile_context.builder_available()}


@app.post("/internal/context/prefill", status_code=202)
def context_prefill(body: ContextRefreshIn, tasks: BackgroundTasks) -> dict[str, Any]:
    """After a store's successful sync: draft the Business profile prefill in the background
    when the brand folder has none. Free rule-based draft by default; the paid research runs
    only with PROFILE_RESEARCH=llm and a Gemini key (profile_context.prefill)."""
    tenant = check_tenant(body.tenantId)
    tasks.add_task(profile_context.prefill, tenant)
    return {"queued": True, "builder": profile_context.builder_available(), "mode": profile_context.research_mode()}


@app.post("/internal/context/prefill/refresh")
def context_prefill_refresh(body: ContextRefreshIn, tasks: BackgroundTasks) -> dict[str, Any]:
    """An admin pressed "Refresh suggestions": a new paid research run in the background, at
    most once a day per brand. `status` says whether it started (profile_context)."""
    tenant = check_tenant(body.tenantId)
    status = profile_context.refresh_research_status(tenant)
    if status == "queued":
        tasks.add_task(profile_context.refresh_research, tenant)
    return {"status": status}


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/connectors/{source}/test")
def test_connection(source: str, body: CredsIn):
    connector = sync.CONNECTORS.get(source)
    if connector is None:
        return JSONResponse({"error": f"unknown source {source}"}, status_code=404)
    r = connector.test(body.creds())
    return {
        "ok": r.ok, "accountName": r.account_name, "accountRef": r.account_ref, "timezone": r.timezone,
        "currency": r.currency, "scopes": r.scopes, "missingScopes": r.missing_scopes, "error": r.error,
    }


@app.post("/connectors/{source}/streams")
def streams(source: str):
    """The streams a sync runs, in order (the API keeps one cursor per stream), with the
    cadence the API scheduler pulls each one at (`everyHours`)."""
    connector = sync.CONNECTORS.get(source)
    if connector is None:
        return JSONResponse({"error": f"unknown source {source}"}, status_code=404)
    return {"streams": [{"name": s.name, "mode": s.mode, "canonical": s.canonical, "everyHours": s.every_hours}
                        for s in connector.discover(Creds("", ""))]}


@app.post("/connectors/{source}/pull")
def pull(source: str, body: PullIn):
    check_tenant(body.tenantId)
    if source not in sync.CONNECTORS:
        return JSONResponse({"error": f"unknown source {source}"}, status_code=404)
    try:
        return sync.run_pull(body.tenantId, source, body.stream, body.creds(), body.cursor, live=body.live)
    except ValueError as e:
        return JSONResponse({"error": str(e), "code": "bad_request"}, status_code=400)
    except RuntimeError as e:
        return JSONResponse({"error": str(e), "code": "busy"}, status_code=409)


class TenantIn(BaseModel):
    tenantId: str


@app.post("/connectors/{source}/coverage")
def coverage(source: str, body: TenantIn):
    """What the tenant's manifest says about each stream of one source: its status
    (fresh | stale | skipped) and notes (why a stream or a field was not shared). The
    onboarding screens explain a skipped stream from this; nothing here is a number."""
    check_tenant(body.tenantId)
    if source not in sync.CONNECTORS:
        return JSONResponse({"error": f"unknown source {source}"}, status_code=404)
    m = manifest.read(body.tenantId)
    streams = m.get("streams") or {}
    prefix = f"{source}/"
    # The scopes the last sync saw granted (None before any sync): a permission the merchant
    # approved after connecting stops being a gap without reconnecting.
    granted = ((m.get("accounts") or {}).get(source) or {}).get("scopes")
    return {"scopes": granted, "streams": [
        {"name": key[len(prefix):], "status": s.get("status"), "notes": s.get("notes") or {},
         "lastAttemptAt": s.get("lastAttemptAt")}
        for key, s in sorted(streams.items()) if key.startswith(prefix)
    ]}


@app.post("/data/metric")
def metric(body: MetricIn):
    check_tenant(body.tenantId)
    out = metric_registry.run(body.metric, body.tenantId, date_range=body.dateRange,
                              dimensions=body.dimensions, filters=body.filters)
    if out["status"] == "unknown_metric":
        return JSONResponse(out, status_code=404)
    return out


# -- privacy deletion (Shopify compliance webhooks; the API's deletion jobs only) ---------
class RedactIn(BaseModel):
    tenantId: str
    customerIds: list[str]


@app.exception_handler(deletion.Busy)
async def _busy(_: Request, e: deletion.Busy):
    return JSONResponse({"error": str(e), "code": "busy"}, status_code=409)


@app.post("/tenants/delete")
def delete_tenant(body: TenantIn):
    """Remove every file of one tenant (raw, canonical, manifest, Munim brand folder) and
    say what was removed. Never touches another tenant's paths (tenancy.tenant_paths)."""
    return deletion.delete_tenant(body.tenantId)


@app.post("/tenants/redact-customers")
def redact_customers(body: RedactIn):
    """Remove these customers from the tenant's raw and canonical data (customers/redact)."""
    return deletion.redact_customers(body.tenantId, body.customerIds)


# -- Munim brand refresh (after a sync; the API's scheduler and Sync now) -----------------
class MunimRefreshIn(BaseModel):
    tenantId: str
    full: bool = False
    trigger: str = "sync"      # sync | manual (the run log's trigger; full=True logs "full")


@app.post("/internal/munim/refresh")
def munim_refresh(body: MunimRefreshIn):
    """Re-export the tenant's Munim brand folder (incremental unless a full rebuild is due or
    asked for) and deliver it (MUNIM_DELIVERY), then Munim reloads. Synchronous: the API's
    scheduler waits for it, which keeps a machine that sleeps when idle awake. 409 while one
    runs for the same store; 422 when the store has no synced orders yet."""
    from models.munim import refresh as munim_refresh_mod  # noqa: PLC0415 (imports DuckDB models)

    tenant = check_tenant(body.tenantId)
    try:
        return munim_refresh_mod.refresh(tenant, full=body.full,
                                         trigger=body.trigger if body.trigger in ("sync", "manual") else "sync")
    except munim_refresh_mod.Busy as e:
        return JSONResponse({"error": str(e), "code": "busy"}, status_code=409)
    except ValueError as e:               # no synced orders / no complete day yet
        return JSONResponse({"error": str(e), "code": "not_ready"}, status_code=422)


@app.post("/internal/munim/live")
def munim_live(body: TenantIn):
    """The hourly live refresh (models/munim/live.py): today's part day, up to the last
    orders pull rounded down to the hour, written beside the settled export (nothing settled
    is rebuilt), then delivered. 409 while a refresh of the same store runs; 422 before the
    store's first Munim export."""
    from models.munim import live as munim_live_mod, refresh as munim_refresh_mod  # noqa: PLC0415

    tenant = check_tenant(body.tenantId)
    try:
        return munim_refresh_mod.live_refresh(tenant)
    except munim_refresh_mod.Busy as e:
        return JSONResponse({"error": str(e), "code": "busy"}, status_code=409)
    except munim_live_mod.NotReady as e:
        return JSONResponse({"error": str(e), "code": "not_ready"}, status_code=422)


# -- the data incident register (incidents.py) ----------------------------------------------
class IncidentStatusIn(BaseModel):
    tenantId: str
    id: str
    status: str | None = None     # suspected | confirmed | explained | dismissed
    cause: str | None = None


@app.get("/internal/incidents")
def incidents_list(tenant: str):
    """The tenant's data incident register, every row (open, resolved, dismissed)."""
    import incidents  # noqa: PLC0415

    tenant = check_tenant(tenant)
    return {"tenantId": tenant, "incidents": incidents.read(tenant)}


@app.post("/internal/incidents/status")
def incidents_set_status(body: IncidentStatusIn):
    """A person's verdict on one incident of THIS tenant: status and/or cause, kept against every
    later detector run. 404 when the tenant has no incident with that id (another tenant's id
    included); 400 for an unknown status or nothing to set. The next Munim export carries it."""
    import incidents  # noqa: PLC0415

    tenant = check_tenant(body.tenantId)
    if body.status is None and body.cause is None:
        return JSONResponse({"error": "status or cause is required", "code": "bad_request"}, status_code=400)
    cause = body.cause.strip()[:300] if isinstance(body.cause, str) else None
    try:
        row = incidents.set_status(tenant, body.id, status=body.status, cause=cause)
    except ValueError as e:
        return JSONResponse({"error": str(e), "code": "bad_request"}, status_code=400)
    except KeyError:
        return JSONResponse({"error": "no such incident", "code": "not_found"}, status_code=404)
    return {"tenantId": tenant, "incident": row}


@app.get("/internal/munim/runs")
def munim_runs(tenant: str, limit: int = 20, before: str | None = None):
    """The tenant's last `limit` Munim export / refresh runs (v3/.export/runs.jsonl), newest
    first: mode, cutoff and why, per-table rows and dates, Munim's derived step, delivery.
    `before` (ISO): only runs that started before it (the refresh log's paging)."""
    from models.munim import export as munim_export, runlog  # noqa: PLC0415

    tenant = check_tenant(tenant)
    return {"tenantId": tenant, "runs": runlog.read(munim_export.brands_root() / tenant, max(1, min(limit, runlog.MAX_RUNS)),
                                            before=before)}
