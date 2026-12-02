"""Shopify bulk operations: run one export, wait for it, stream the JSONL back nested.

A bulk export (bulkOperationRunQuery) is how a full-history backfill and a full catalog
are read without paging: Shopify runs the query asynchronously, free of the per-query
cost cap, and leaves a JSONL file at a signed URL. Nested connections come back
flattened, one object per line, with `__parentId` pointing at the parent's id; this
module puts the children back under the parent as `{"<field>": {"nodes": [...]}}`, the
same shape a paged query returns, so normalise never knows which path a record took.
"""
from __future__ import annotations

import json
from collections import OrderedDict
from typing import Any, Iterator

from ..base import ConnectorAccessDenied, ConnectorError, Creds
from . import queries
from .client import Transport

POLL_START_S = 1.0
POLL_MAX_S = 10.0
TIMEOUT_S = 3600.0
# Children follow their parent in Shopify's export (it is a depth-first walk). Parents
# are held back this many objects so a child can still find one that came a little
# earlier; a child whose parent left the window fails the export instead of landing an
# order without its lines.
REORDER_WINDOW = 2000


def run(transport: Transport, creds: Creds, query: str) -> Iterator[dict[str, Any]]:
    """Start a bulk query, poll until it finishes, then yield each JSONL object."""
    body = transport.execute(creds, queries.BULK_RUN, {"query": query})
    res = (body.get("data") or {}).get("bulkOperationRunQuery") or {}
    errors = res.get("userErrors") or []
    if errors:
        msg = "; ".join(str(e.get("message")) for e in errors)[:300]
        if any((e.get("code") or "").upper() == "ACCESS_DENIED" or "access" in str(e.get("message", "")).lower() for e in errors):
            raise ConnectorAccessDenied(f"Shopify refused the bulk export: {msg}")
        raise ConnectorError(f"Shopify refused the bulk export: {msg}")
    op = res.get("bulkOperation") or {}
    op_id = op.get("id")
    if not op_id:
        raise ConnectorError("Shopify did not start the bulk export")
    delay, waited = POLL_START_S, 0.0
    while True:
        st = ((transport.execute(creds, queries.BULK_STATUS, {"id": op_id}).get("data") or {}).get("bulkOperation")) or {}
        status = st.get("status")
        if status == "COMPLETED":
            if not st.get("url"):              # zero objects: Shopify leaves no file
                return
            for line in transport.download(st["url"]):
                yield json.loads(line)
            return
        if status in ("FAILED", "CANCELED", "CANCELING", "EXPIRED"):
            code = st.get("errorCode")
            if code == "ACCESS_DENIED":
                raise ConnectorAccessDenied("Shopify refused part of the bulk export (ACCESS_DENIED)")
            raise ConnectorError(f"Shopify's bulk export {str(status).lower()} ({code or 'no error code'})")
        if waited >= TIMEOUT_S:
            raise ConnectorError("Shopify's bulk export did not finish within an hour")
        transport.sleep(delay)
        waited += delay
        delay = min(delay * 2, POLL_MAX_S)


def nest(objects: Iterator[dict[str, Any]], children: dict[str, str]) -> Iterator[dict[str, Any]]:
    """Re-nest flattened JSONL. `children` maps a child id prefix (e.g.
    "gid://shopify/LineItem/") to the parent field it belongs in ("lineItems"). Every
    declared child field is present on every parent (empty when it had none)."""
    window: OrderedDict[str, dict] = OrderedDict()
    for obj in objects:
        parent_id = obj.pop("__parentId", None)
        if parent_id is None:
            for f in children.values():
                obj.setdefault(f, {"nodes": []})
                if isinstance(obj[f], dict) and "edges" in obj[f]:      # never returned, but be safe
                    obj[f] = {"nodes": [e.get("node") for e in obj[f]["edges"]]}
            window[obj["id"]] = obj
            if len(window) > REORDER_WINDOW:
                yield window.popitem(last=False)[1]
            continue
        field = next((f for p, f in children.items() if str(obj.get("id", "")).startswith(p)), None)
        if field is None:
            raise ConnectorError("Shopify's bulk export returned an object of an unexpected type")
        parent = window.get(parent_id)
        if parent is None:
            raise ConnectorError("Shopify's bulk export returned a child before or long after its parent")
        parent[field]["nodes"].append(obj)
    while window:
        yield window.popitem(last=False)[1]
