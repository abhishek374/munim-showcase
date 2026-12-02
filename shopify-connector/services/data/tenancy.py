"""Tenant-scoped storage paths — the ONLY place a data-service path is built.

Every file the service reads or writes lives under a `tenant=<id>` directory, and
the id is validated here so a crafted id can never escape it (`../other`). Nothing
else in the service joins path segments for tenant data.

Layout (DATA_DIR defaults to <repo>/data, git-ignored):
    raw/tenant=<id>/source=<src>/stream=<s>/dt=YYYY-MM-DD/run=<run_id>.parquet
    canonical/tenant=<id>/<table>.parquet
    manifest/tenant=<id>.json
    incidents/tenant=<id>.json      the data incident register (incidents.py)

Brand folders (Munim brand contract) live under MUNIM_BRANDS_ROOT, default
<DATA_DIR>/munim/brands, one folder per tenant id: <root>/<tenant_id>/.
    ledger/tenant=<id>/llm_usage.jsonl
"""
from __future__ import annotations

import os
import re
from pathlib import Path

_TENANT_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{1,62}$")
_SEGMENT = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,62}$")

DATA_DIR = Path(os.environ.get("DATA_DIR") or Path(__file__).resolve().parents[2] / "data")


BRANDS_ROOT = Path(os.environ.get("MUNIM_BRANDS_ROOT") or DATA_DIR / "munim" / "brands")


class TenantError(ValueError):
    """A tenant id (or path segment) that is not safe to put in a path."""


def check_tenant(tenant_id: str) -> str:
    if not isinstance(tenant_id, str) or not _TENANT_ID.match(tenant_id):
        raise TenantError("invalid tenant id")
    return tenant_id


def _seg(value: str, what: str) -> str:
    if not isinstance(value, str) or not _SEGMENT.match(value):
        raise TenantError(f"invalid {what}")
    return value


def raw_stream_dir(tenant_id: str, source: str, stream: str) -> Path:
    return DATA_DIR / "raw" / f"tenant={check_tenant(tenant_id)}" / f"source={_seg(source, 'source')}" / f"stream={_seg(stream, 'stream')}"


def canonical_path(tenant_id: str, table: str) -> Path:
    return DATA_DIR / "canonical" / f"tenant={check_tenant(tenant_id)}" / f"{_seg(table, 'table')}.parquet"


def manifest_path(tenant_id: str) -> Path:
    return DATA_DIR / "manifest" / f"tenant={check_tenant(tenant_id)}.json"


def incidents_path(tenant_id: str) -> Path:
    """The tenant's data incident register (incidents.py): one JSON file, like the manifest."""
    return DATA_DIR / "incidents" / f"tenant={check_tenant(tenant_id)}.json"


def munim_brands_root() -> Path:
    """Where the Munim exporter writes brand folders: $MUNIM_BRANDS_ROOT, else DATA_DIR/munim/brands."""
    env = os.environ.get("MUNIM_BRANDS_ROOT")
    return Path(env) if env else DATA_DIR / "munim" / "brands"


def tenant_paths(tenant_id: str) -> list[Path]:
    """Every file or folder that holds this tenant's data, existing or not: raw, canonical,
    the manifest (and its temp file), the Munim brand folder and the exporter's half-built
    or replaced copies of it. Exact names only, never a prefix glob that could reach another
    tenant (t_a must never touch t_ab). Tenant ids hold no '.', so `.<t>.` is exact."""
    t = check_tenant(tenant_id)
    m = manifest_path(t)
    brands = munim_brands_root()
    paths = [
        DATA_DIR / "raw" / f"tenant={t}",
        DATA_DIR / "canonical" / f"tenant={t}",
        m,
        m.with_suffix(".json.tmp"),
        incidents_path(t),
        incidents_path(t).with_suffix(".json.tmp"),
        brands / t,
        DATA_DIR / "ledger" / f"tenant={t}",
    ]
    if brands.is_dir():
        # models/munim/export.py builds `.<t>.tmp-<hex>` and parks the old copy at `.<t>.old-<hex>`.
        paths += [p for p in brands.iterdir() if p.name.startswith((f".{t}.tmp-", f".{t}.old-"))]
    return paths


def llm_ledger_path(tenant_id: str) -> Path:
    """Append-only JSONL of this tenant's LLM calls: model, tokens, cost (one row per call)."""
    return DATA_DIR / "ledger" / f"tenant={check_tenant(tenant_id)}" / "llm_usage.jsonl"


def sql_path(p: Path) -> str:
    """A path as a DuckDB string literal body (forward slashes, quotes escaped)."""
    return p.as_posix().replace("'", "''")


def brand_dir(tenant_id: str) -> Path:
    """The tenant's brand folder (owner_profile.json, business_context.md, uploads/)."""
    return BRANDS_ROOT / check_tenant(tenant_id)
