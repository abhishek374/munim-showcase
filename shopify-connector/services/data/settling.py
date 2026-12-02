"""How long a stream's records keep changing, per tenant: one place, read by the sync (the
manifest's `settlingDays`), the Munim export (its incremental cutoff) and freshness
(`settling_from`, the "still settling" days).

    orders_settling_days(tenant)  ->  (days, source)

Precedence: the tenant's setting > a value derived from the store's own return policy > the
connector's default (Shopify orders: 15 days since 4-Oct-2026, was 60).

The window is a LABEL and the incremental export's first guess, never what makes a number
right: orders are pulled by `updated_at` (a late refund, cancellation or edit re-lands the
order whatever its date), and the export also rebuilds from the first month whose canonical
rows changed (export.fingerprints), so a change older than the window still reaches Munim
(tests/test_munim_refresh.py::test_a_late_refund_outside_the_settling_window_reaches_the_export).

Per-tenant settings: `tenant_settings.json` beside this file (versioned, like
models/munim/tenants.json), overlaid by the env var TENANT_SETTINGS (the same JSON, for a
deploy). Shape: {"<tenant_id>": {"settling_days": {"shopify/orders": 21}}}.

The store's return policy (`policy_settling_days`): the Shopify `shop_policies` stream
(scope `read_legal_policies`, a daily snapshot) lands canonical `return_rules` (structured
`returnWindowDays` from Admin API 2026-10, counted from delivery; -1 = unlimited) and
`shop_policies` (the free-text refund policy). The window is the structured one when there
is one, else the single number of days the refund policy states (connectors/shopify/policy.py;
anything ambiguous gives none). Orders then settle for that window plus
DELIVERY_ALLOWANCE_DAYS (the window starts at delivery, not at the order). No snapshot, no
scope, an unlimited or unreadable window: the default applies.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import duckdb
import duck

import tenancy

SETTINGS_FILE = Path(__file__).resolve().parent / "tenant_settings.json"
DEFAULTS = {"shopify/orders": 15}
MAX_DAYS = 400
# A return window counts from delivery; an Indian D2C order takes about a week to arrive.
DELIVERY_ALLOWANCE_DAYS = 7


def tenant_settings(tenant_id: str) -> dict:
    doc: dict = {}
    if SETTINGS_FILE.exists():
        doc = json.loads(SETTINGS_FILE.read_text(encoding="utf-8")) or {}
    env = os.environ.get("TENANT_SETTINGS")
    if env:
        over = json.loads(env)
        for t, cfg in over.items():
            doc[t] = {**(doc.get(t) or {}), **(cfg or {})}
    return doc.get(tenant_id) or {}


def _latest_snapshot(tenant_id: str, table: str, cols: str, where: str = "") -> list[tuple]:
    path = tenancy.canonical_path(tenant_id, table)
    if not path.exists():
        return []
    src = f"read_parquet('{tenancy.sql_path(path)}', hive_partitioning = false)"
    cond = f" AND {where}" if where else ""
    con = duck.connect()                   # its own connection: syncs run on several threads
    try:
        return con.execute(f"SELECT {cols} FROM {src} WHERE snapshot_date = (SELECT max(snapshot_date) FROM {src}){cond}").fetchall()
    finally:
        con.close()


def return_window(tenant_id: str) -> tuple[int | None, str | None]:
    """(days, how) from the store's latest policy snapshot; how is rules | policy_text."""
    from connectors.shopify import policy

    # Profiles with rules off (`returnRules` null) say nothing about a window: fall to the text.
    rules = _latest_snapshot(tenant_id, "return_rules", "return_window_days, can_accept_returns", "rules_on")
    if rules:
        accepting = [w for w, ok in rules if ok is not False]
        return policy.window_from_rules(accepting), "rules"
    texts = _latest_snapshot(tenant_id, "shop_policies", "body", "policy_type = 'REFUND_POLICY'")
    if texts:
        return policy.window_from_text(texts[0][0]), "policy_text"
    return None, None


def policy_settling_days(tenant_id: str, stream_key: str) -> int | None:
    """The window implied by the store's own return policy (module docstring), or None."""
    if stream_key != "shopify/orders":
        return None
    days, _ = return_window(tenant_id)
    if days is None:
        return None
    return min(days + DELIVERY_ALLOWANCE_DAYS, MAX_DAYS)


def settling_days(tenant_id: str, stream_key: str, default: int | None = None) -> tuple[int, str]:
    """(days, source) for one stream ("shopify/orders"); source is config | policy | default."""
    configured = (tenant_settings(tenant_id).get("settling_days") or {}).get(stream_key)
    if configured is not None:
        days = int(configured)
        if not 0 <= days <= MAX_DAYS:
            raise ValueError(f"{tenant_id}: settling_days[{stream_key}] = {days} is outside 0..{MAX_DAYS}")
        return days, "config"
    policy = policy_settling_days(tenant_id, stream_key)
    if policy is not None:
        return int(policy), "policy"
    base = DEFAULTS.get(stream_key, default)
    return int(base if base is not None else 0), "default"


def orders_settling_days(tenant_id: str) -> tuple[int, str]:
    return settling_days(tenant_id, "shopify/orders")
