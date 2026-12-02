"""An earlier state of a tenant's synced data, for the incremental-export tests.

`snapshot_before(src_data_dir, dst_data_dir, tenant, at)` writes into `dst` the canonical
tables and manifest as a sync at `at` would have left them: the orders created by then (as
they are now: the earlier version of an edited order is not kept), their lines, the refunds
and returns dated up to that day, the shop's other tables as they are, and the orders
stream's pull time and last date moved back. Refunds dated after `at` on older orders are
the late changes an incremental export must still pick up. Optional `cost_bump`
changes one variant's unit cost in the earlier state, so a re-export sees a cost edit.
"""
from __future__ import annotations

import json
import shutil
from datetime import datetime
from pathlib import Path

import duckdb


def _p(path: Path) -> str:
    return str(path).replace("\\", "/").replace("'", "''")


def snapshot_before(src: Path, dst: Path, tenant: str, at: datetime, *, cost_bump: str | None = None) -> None:
    sc = src / "canonical" / f"tenant={tenant}"
    dc = dst / "canonical" / f"tenant={tenant}"
    dc.mkdir(parents=True, exist_ok=True)
    ts = at.isoformat()
    day = at.date().isoformat()
    con = duckdb.connect()
    con.execute(f"""CREATE VIEW kept AS SELECT order_id FROM read_parquet('{_p(sc / 'orders.parquet')}', hive_partitioning = false)
                    WHERE created_at <= TIMESTAMPTZ '{ts}'""")
    by_order = {"orders", "order_lines", "order_discounts", "shipping_lines"}
    dated = {"refunds": "refund_date", "refund_lines": "refund_date", "returns": "return_date",
             "return_lines": "return_date"}
    for f in sorted(sc.glob("*.parquet")):
        name = f.stem
        src_sql = f"read_parquet('{_p(f)}', hive_partitioning = false)"
        if name in by_order:
            sql = f"SELECT * FROM {src_sql} WHERE order_id IN (SELECT order_id FROM kept)"
        elif name in dated:
            sql = (f"SELECT * FROM {src_sql} WHERE order_id IN (SELECT order_id FROM kept) "
                   f"AND ({dated[name]} IS NULL OR {dated[name]} <= DATE '{day}')")
        elif name == "variants" and cost_bump:
            sql = (f"SELECT * REPLACE (CASE WHEN variant_id = '{cost_bump}' THEN unit_cost + 1 ELSE unit_cost END "
                   f"AS unit_cost) FROM {src_sql}")
        else:
            shutil.copy2(f, dc / f.name)
            continue
        con.execute(f"COPY ({sql}) TO '{_p(dc / f.name)}' (FORMAT parquet)")
    con.close()
    m = json.loads((src / "manifest" / f"tenant={tenant}.json").read_text(encoding="utf-8"))
    pulled = at.astimezone().strftime("%Y-%m-%dT%H:%M:%SZ") if at.tzinfo is None else \
        at.astimezone(__import__("datetime").timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    m["streams"]["shopify/orders"]["lastPullAt"] = pulled
    for t in ("orders", "order_lines"):
        if t in m["tables"]:
            m["tables"][t]["maxDate"] = min(m["tables"][t]["maxDate"], day)
            m["tables"][t]["lastPullAt"] = pulled
    (dst / "manifest").mkdir(parents=True, exist_ok=True)
    (dst / "manifest" / f"tenant={tenant}.json").write_text(json.dumps(m, indent=2, sort_keys=True), encoding="utf-8")
