"""Deleting data on Shopify's privacy requests. The API's deletion jobs are the only caller
(main.py `/tenants/delete`, `/tenants/redact-customers`, behind the internal token).

- `delete_tenant`: everything held for one tenant (shop/redact, or 30 days after an
  uninstall): raw, canonical, the manifest, the Munim brand folder.
- `redact_customers`: one store's customers (customers/redact): their rows leave the raw
  customers stream, `customer` is removed from their orders' raw payloads, and the
  canonical tables of both streams are rebuilt from the redacted raw. In the Munim brand
  folder only the exported tables (`v3/`) are removed, for the exporter to rebuild from the
  redacted canonical; the owner-entered files beside them stay.

Every path comes from tenancy.tenant_paths / raw_stream_dir, so another tenant's files are
never in reach. A sync of the tenant in flight makes this refuse (Busy) rather than race it.
"""
from __future__ import annotations

import contextlib
import os
import re
import shutil
from pathlib import Path

import manifest
import sync
import tenancy
from tenancy import check_tenant, raw_stream_dir, sql_path

_CUSTOMER_ID = re.compile(r"^\d{1,20}$")
_GID = re.compile(r"^gid://shopify/Customer/(\d{1,20})$")


class Busy(RuntimeError):
    """A sync of this tenant is running; the caller retries later."""


@contextlib.contextmanager
def _tenant_quiet(tenant_id: str):
    """Hold every sync lock of this tenant (sync.run_pull takes one per source/stream)."""
    held = []
    try:
        for key, lock in list(sync._tenant_locks.items()):
            if key.startswith(f"{tenant_id}/"):
                if not lock.acquire(blocking=False):
                    raise Busy("a sync of this tenant is running")
                held.append(lock)
        yield
    finally:
        for lock in held:
            lock.release()


def _measure(p: Path) -> tuple[int, int]:
    if p.is_file():
        return 1, p.stat().st_size
    files = [f for f in p.rglob("*") if f.is_file()]
    return len(files), sum(f.stat().st_size for f in files)


def _label(p: Path) -> str:
    """The path relative to the data root (a brand folder outside it: munim/brands/<name>)."""
    try:
        return p.relative_to(tenancy.DATA_DIR).as_posix()
    except ValueError:
        return f"munim/brands/{p.name}"


def _remove(p: Path) -> dict | None:
    if not p.exists():
        return None
    files, size = _measure(p)
    if p.is_dir():
        shutil.rmtree(p)
    else:
        p.unlink()
    return {"path": _label(p), "files": files, "bytes": size}


def delete_tenant(tenant_id: str) -> dict:
    """Remove every file this tenant has. Returns what was removed (paths relative to the
    data root, file counts and bytes); an empty list when nothing was held."""
    check_tenant(tenant_id)
    with _tenant_quiet(tenant_id):
        deleted = [d for d in (_remove(p) for p in tenancy.tenant_paths(tenant_id)) if d]
    return {"tenantId": tenant_id, "deleted": deleted}


def _customer_ids(values: list) -> list[str]:
    out = []
    for v in values:
        s = str(v).strip()
        m = _GID.match(s)
        s = m.group(1) if m else s
        if not _CUSTOMER_ID.match(s):
            raise tenancy.TenantError("invalid customer id")
        out.append(s)
    return sorted(set(out))


def _rewrite(files: list[Path], match_sql: str, select_sql: str) -> tuple[int, int]:
    """For each raw parquet with a row matching `match_sql`, write `select_sql` (FROM t) in
    its place. Returns (rows matched, files rewritten)."""
    con = sync._duck()
    matched = rewritten = 0
    try:
        for f in files:
            src = f"read_parquet('{sql_path(f)}', hive_partitioning = false)"
            n = con.execute(f"SELECT count(*) FROM {src} t WHERE {match_sql}").fetchone()[0]
            if not n:
                continue
            matched += n
            kept = select_sql.replace("{src}", src)
            left = con.execute(f"SELECT count(*) FROM ({kept})").fetchone()[0]
            if left == 0:
                f.unlink()
            else:
                tmp = f.with_name(f".{f.name}.tmp")
                con.execute(f"COPY ({kept}) TO '{sql_path(tmp)}' (FORMAT parquet)")
                os.replace(tmp, f)
            rewritten += 1
    finally:
        con.close()
    return matched, rewritten


def redact_customers(tenant_id: str, customer_ids: list) -> dict:
    check_tenant(tenant_id)
    ids = _customer_ids(customer_ids)
    if not ids:
        return {"tenantId": tenant_id, "customers": 0, "customerRows": 0, "orderRows": 0, "filesRewritten": 0,
                "canonicalRebuilt": [], "munimV3Removed": []}
    in_list = ", ".join(f"'{i}'" for i in ids)
    cols = "_run_id, _pulled_at, _cursor_value, source_id"
    with _tenant_quiet(tenant_id):
        cust_files = sorted(raw_stream_dir(tenant_id, "shopify", "customers").glob("dt=*/run=*.parquet"))
        cust_match = (f"(regexp_extract(t.source_id, '(\\d+)$') IN ({in_list}) "
                      f"OR json_extract_string(t.payload, '$.legacyResourceId') IN ({in_list}))")
        cust_rows, cust_files_n = _rewrite(cust_files, cust_match, f"SELECT * FROM {{src}} t WHERE NOT {cust_match}")

        order_files = sorted(raw_stream_dir(tenant_id, "shopify", "orders").glob("dt=*/run=*.parquet"))
        order_match = f"regexp_extract(json_extract_string(t.payload, '$.customer.id'), '(\\d+)$') IN ({in_list})"
        order_rows, order_files_n = _rewrite(
            order_files, order_match,
            f"SELECT {cols}, CASE WHEN {order_match} THEN json_merge_patch(t.payload, '{{\"customer\":null}}')::VARCHAR "
            f"ELSE t.payload END AS payload FROM {{src}} t")

        tz = ((manifest.read(tenant_id).get("accounts") or {}).get("shopify") or {}).get("timezone") or "UTC"
        rebuilt: list[str] = []
        stats: dict[str, dict] = {}
        for stream, touched in (("orders", order_rows), ("customers", cust_rows)):
            if touched:
                s = sync.rebuild_canonical(tenant_id, "shopify", stream, tz)
                if not s:   # no raw left at all: the old canonical tables must not outlive it
                    spec = sync._spec(sync.CONNECTORS["shopify"], sync.Creds("", ""), stream)
                    for table in spec.canonical:
                        _remove(tenancy.canonical_path(tenant_id, table))
                        s[table] = {"rows": 0, "minDate": None, "maxDate": None}
                stats.update(s)
                rebuilt += sorted(s)
        if stats:
            def _rows(m):
                for table, st in stats.items():
                    m.setdefault("tables", {}).setdefault(table, {}).update(
                        {k: st[k] for k in ("rows", "minDate", "maxDate")})
            manifest.update(tenant_id, _rows)
        # Only the exported tables (v3/) can hold a customer id. The rest of the brand folder
        # is owner-entered (owner_profile.json, uploads/, business_context.md,
        # semantic_overlay.json, business_targets.json) and the exporter does not rebuild it,
        # so it stays. The exporter is not re-run here: export_brand swaps the whole folder
        # and carries over only two of those files.
        brands = tenancy.munim_brands_root()
        v3 = [d for d in (_remove(p / "v3") for p in tenancy.tenant_paths(tenant_id) if p.parent == brands) if d]
    return {"tenantId": tenant_id, "customers": len(ids), "customerRows": cust_rows, "orderRows": order_rows,
            "filesRewritten": cust_files_n + order_files_n, "canonicalRebuilt": rebuilt,
            "munimV3Removed": [d["path"] for d in v3]}
