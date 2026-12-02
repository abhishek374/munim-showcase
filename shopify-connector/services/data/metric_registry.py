"""The metric registry: the ONE place a business number is defined.

The page, Ask and any export call `run()`; nothing else computes a business figure.
Entry shape follows Munim's registry (reference/munim/.../metric_registry.py) with
`board` dropped. tenant_id is an implicit first argument and never comes from the LLM.

Capability gating (`needs`): every entry declares the source streams it reads, as
`{"source", "stream"}`. Before computing, `run()` checks the tenant's manifest; when a
source is not connected, or a stream has never synced or was not granted, the answer is
`not_computable` naming what is missing — never a 0. This is how the ~45 web-pixel
metrics a Munim board knows about stay honestly empty for a Shopify-only brand: they
need a stream that tenant does not have. Convention: docs/architecture/canonical-tables.md
("Capability gating") and the add-metric skill.
"""
from __future__ import annotations

import manifest
from metrics import sales, visits
from metrics.errors import MetricUnsupported
from metrics.sales import NotComputable

SOURCE_NAMES = {"shopify": "Shopify", "meta": "Meta Ads", "gokwik": "GoKwik"}
STREAM_NAMES = {
    ("shopify", "orders"): "Shopify orders",
    ("shopify", "products"): "Shopify products",
    ("shopify", "inventory_levels"): "Shopify inventory",
    ("shopify", "sessions"): "Shopify sessions (ShopifyQL)",
    ("shopify", "discounts"): "Shopify discounts",
    ("shopify", "shop_policies"): "Shopify store policies",
    ("shopify", "web_pixel_events"): "Shopify web pixel events",
}

REGISTRY: dict[str, dict] = {
    "net_sales": {
        "fn": sales.net_sales,
        "unit": "currency",
        "params": ["day"],                       # dimensions it honestly supports
        "inputs": ["orders", "order_lines"],
        "needs": [{"source": "shopify", "stream": "orders"}],
        "formula": sales.NET_SALES_FORMULA,
        "settling_days": sales.NET_SALES_SETTLING_DAYS,
        "surfaces": ["page:sales.net_sales_by_day"],
    },
    "turnover": {
        "fn": sales.turnover,
        "unit": "currency",
        "params": ["day"],
        "inputs": ["orders"],
        "needs": [{"source": "shopify", "stream": "orders"}],
        "formula": sales.TURNOVER_FORMULA,
        "settling_days": sales.TURNOVER_SETTLING_DAYS,
        "surfaces": ["agent-only"],
    },
    "refunds": {
        "fn": sales.refunds,
        "unit": "currency",
        "params": ["day"],
        "inputs": ["refunds"],
        "needs": [{"source": "shopify", "stream": "orders"}],
        "formula": sales.REFUNDS_FORMULA,
        "settling_days": sales.REFUNDS_SETTLING_DAYS,
        "surfaces": ["agent-only"],
    },
    # Store visits (ShopifyQL sessions, humans only). Munim web board: `sessions`,
    # `cart_sessions`, `website_conversion_rate` (as orders ÷ sessions), `cart_to_purchase_rate`.
    "sessions": {
        "fn": visits.sessions,
        "unit": "count",
        "params": ["day"],
        "inputs": ["sessions_daily"],
        "needs": [{"source": "shopify", "stream": "sessions"}],
        "formula": visits.SESSIONS_FORMULA,
        "settling_days": visits.SESSIONS_SETTLING_DAYS,
        "surfaces": ["agent-only"],
    },
    "cart_sessions": {
        "fn": visits.cart_sessions,
        "unit": "count",
        "params": ["day"],
        "inputs": ["sessions_daily"],
        "needs": [{"source": "shopify", "stream": "sessions"}],
        "formula": visits.CART_SESSIONS_FORMULA,
        "settling_days": visits.SESSIONS_SETTLING_DAYS,
        "surfaces": ["agent-only"],
    },
    "orders_per_session": {
        "fn": visits.orders_per_session,
        "unit": "%",
        "params": ["day"],
        "inputs": ["orders", "sessions_daily"],
        "needs": [{"source": "shopify", "stream": "sessions"}, {"source": "shopify", "stream": "orders"}],
        "formula": visits.ORDERS_PER_SESSION_FORMULA,
        "settling_days": visits.RATIO_SETTLING_DAYS,
        "surfaces": ["agent-only"],
    },
    "cart_to_order_rate": {
        "fn": visits.cart_to_order_rate,
        "unit": "%",
        "params": ["day"],
        "inputs": ["orders", "sessions_daily"],
        "needs": [{"source": "shopify", "stream": "sessions"}, {"source": "shopify", "stream": "orders"}],
        "formula": visits.CART_TO_ORDER_FORMULA,
        "settling_days": visits.RATIO_SETTLING_DAYS,
        "surfaces": ["agent-only"],
    },
}


def describe(metric: str) -> dict:
    e = REGISTRY[metric]
    return {k: v for k, v in e.items() if k != "fn"} | {"metric": metric}


def missing_need(tenant_id: str, needs: list[dict]) -> NotComputable | None:
    """The first declared need this tenant cannot meet, as a NotComputable, else None."""
    m = manifest.read(tenant_id)
    streams = m.get("streams") or {}
    tables = m.get("tables") or {}
    for need in needs:
        source, stream = need["source"], need["stream"]
        src = SOURCE_NAMES.get(source, source)
        label = STREAM_NAMES.get((source, stream), f"{src} {stream}")
        missing = {"source": source, "stream": stream}
        if source not in (m.get("accounts") or {}):
            return NotComputable(f"Connect {src} and run the first sync", missing)
        s = streams.get(f"{source}/{stream}")
        if s is None:
            # Manifests written before streams were recorded: a table from that stream counts.
            if any(t.get("source") == source and t.get("stream") == stream and t.get("maxDate") for t in tables.values()):
                continue
            return NotComputable(f"Needs {label}, which this store does not provide yet", missing)
        if s.get("status") == "skipped":
            notes = s.get("notes") or {}
            why = notes.get("scopes") or notes.get("access") or "not granted"
            return NotComputable(f"Needs {label}: {why}", missing)
    return None


def run(metric: str, tenant_id: str, *, date_range=None, dimensions=None, filters=None) -> dict:
    entry = REGISTRY.get(metric)
    if entry is None:
        return {"metric": metric, "status": "unknown_metric"}
    base = {"metric": metric, "unit": entry["unit"], "formula": entry["formula"]}
    try:
        gap = missing_need(tenant_id, entry.get("needs") or [])
        if gap is not None:
            raise gap
        result = entry["fn"](tenant_id, date_range=date_range, dimensions=dimensions, filters=filters)
    except NotComputable as e:
        out = base | {"status": "not_computable", "unblocker": e.unblocker}
        return out | ({"missing": e.missing} if e.missing else {})
    except MetricUnsupported as e:
        return base | {"status": "unsupported", "reason": str(e)}
    return base | {"status": "ok"} | result
