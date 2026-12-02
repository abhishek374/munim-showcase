"""Per-tenant manifest: what data this tenant holds, how fresh it is, how far it settles.

One JSON file per tenant (tenancy.manifest_path). Metrics anchor their date windows
on a table's `maxDate` here, and the page reads `status`/`lastPullAt` to say
"Shopify data is 2 days old" instead of showing a silent zero.
"""
from __future__ import annotations

import json
import os
import threading
from typing import Any

from tenancy import manifest_path

_lock = threading.Lock()


def read(tenant_id: str) -> dict[str, Any]:
    p = manifest_path(tenant_id)
    if not p.exists():
        return {"tenantId": tenant_id, "tables": {}, "accounts": {}}
    return json.loads(p.read_text(encoding="utf-8"))


def update(tenant_id: str, fn) -> dict[str, Any]:
    """Read-modify-write under a process lock, written atomically (temp + rename)."""
    with _lock:
        m = read(tenant_id)
        fn(m)
        p = manifest_path(tenant_id)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(m, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, p)
        return m


def table(tenant_id: str, name: str) -> dict[str, Any] | None:
    return read(tenant_id).get("tables", {}).get(name)
